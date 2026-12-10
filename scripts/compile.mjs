#!/usr/bin/env node
/**
 * Compiles all Solidity contracts in contracts/ using solc (EVM target: shanghai per Aevum Testnet spec)
 * and writes clean ABI + bytecode artifacts to artifacts/<ContractName>.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const CONTRACTS_DIR = path.join(ROOT, "contracts");
const ARTIFACTS_DIR = path.join(ROOT, "artifacts");

export function compileContracts({ silent = false } = {}) {
  const solFiles = fs
    .readdirSync(CONTRACTS_DIR)
    .filter((f) => f.endsWith(".sol"))
    .sort();

  const sources = {};
  for (const file of solFiles) {
    sources[file] = {
      content: fs.readFileSync(path.join(CONTRACTS_DIR, file), "utf8"),
    };
  }

  const input = {
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "shanghai",
      optimizer: {
        enabled: true,
        runs: 200,
      },
      outputSelection: {
        "*": {
          "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "metadata"],
        },
      },
    },
  };

  const rawOutput = solc.compile(JSON.stringify(input));
  const output = JSON.parse(rawOutput);

  const errors = (output.errors || []).filter((e) => e.severity === "error");
  const warnings = (output.errors || []).filter((e) => e.severity !== "error");

  if (!silent && warnings.length > 0) {
    for (const w of warnings) {
      console.warn(`[solc warning] ${w.formattedMessage}`);
    }
  }

  if (errors.length > 0) {
    for (const e of errors) {
      console.error(`[solc error] ${e.formattedMessage}`);
    }
    throw new Error(`Solidity compilation failed with ${errors.length} error(s).`);
  }

  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const compiled = {};

  for (const [fileName, contracts] of Object.entries(output.contracts || {})) {
    for (const [contractName, data] of Object.entries(contracts)) {
      const bytecode = data.evm?.bytecode?.object || "";
      if (!bytecode) continue; // skip pure interfaces
      const artifact = {
        contractName,
        sourceName: fileName,
        compilerVersion: solc.version(),
        evmVersion: "shanghai",
        abi: data.abi,
        bytecode: bytecode.startsWith("0x") ? bytecode : `0x${bytecode}`,
        deployedBytecode: data.evm?.deployedBytecode?.object
          ? `0x${data.evm.deployedBytecode.object}`
          : "0x",
      };
      fs.writeFileSync(
        path.join(ARTIFACTS_DIR, `${contractName}.json`),
        JSON.stringify(artifact, null, 2) + "\n",
        "utf8"
      );
      compiled[contractName] = artifact;
      if (!silent) {
        const sizeBytes = bytecode.length / 2;
        console.log(`[compiled] ${contractName} (${fileName}) — initcode ${sizeBytes} bytes`);
      }
    }
  }

  return compiled;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  compileContracts();
}

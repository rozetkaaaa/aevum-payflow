/**
 * Minimal real-EVM execution harness built on @ethereumjs/evm + ethers v6.
 * Executes actual compiled Solidity bytecode with deterministic block timestamps,
 * decoded Solidity custom errors, and parsed event logs.
 */
import { createEVM } from "@ethereumjs/evm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { Interface, AbiCoder } from "ethers";
import solc from "solc";

export class LocalEvm {
  constructor(evm, initialTimestamp = 1_765_000_000n) {
    this.evm = evm;
    this.timestamp = BigInt(initialTimestamp);
    this.blockNumber = 1000n;
    this.nonceMap = new Map();
  }

  static async create(initialTimestamp = 1_765_000_000n, chainId = 44005) {
    const common = createCustomCommon(
      { chainId },
      Mainnet,
      { hardfork: Hardfork.Shanghai }
    );
    const evm = await createEVM({ common });
    return new LocalEvm(evm, initialTimestamp);
  }

  advanceTime(seconds) {
    this.timestamp += BigInt(seconds);
    this.blockNumber += 1n;
  }

  _block() {
    const ts = this.timestamp;
    const num = this.blockNumber;
    return {
      header: {
        timestamp: ts,
        number: num,
        coinbase: createAddressFromString("0x0000000000000000000000000000000000000000"),
        difficulty: 0n,
        prevRandao: new Uint8Array(32),
        gasLimit: 30_000_000n,
        baseFeePerGas: 0n,
        getBlobGasPrice: () => 0n,
      },
    };
  }

  async deploy(artifact, args = [], from = "0x1000000000000000000000000000000000000001") {
    const iface = new Interface(artifact.abi);
    const ctorFragment = iface.deploy;
    const encodedArgs =
      ctorFragment && ctorFragment.inputs.length > 0
        ? AbiCoder.defaultAbiCoder().encode(ctorFragment.inputs, args).slice(2)
        : "";
    const initCodeHex = artifact.bytecode.startsWith("0x")
      ? `${artifact.bytecode}${encodedArgs}`
      : `0x${artifact.bytecode}${encodedArgs}`;

    const caller = createAddressFromString(from);
    const res = await this.evm.runCall({
      caller,
      origin: caller,
      data: hexToBytes(initCodeHex),
      gasLimit: 15_000_000n,
      block: this._block(),
    });

    if (res.execResult.exceptionError) {
      const reason = decodeRevert(iface, res.execResult.returnValue);
      throw new Error(`Deploy failed (${artifact.contractName}): ${reason}`);
    }

    const address = res.createdAddress.toString();
    return new EvmContract(this, address, iface);
  }

  async send(to, iface, fnName, args, from, extraIfaces = []) {
    const dataHex = iface.encodeFunctionData(fnName, args);
    const caller = createAddressFromString(from);
    const res = await this.evm.runCall({
      caller,
      origin: caller,
      to: createAddressFromString(to),
      data: hexToBytes(dataHex),
      gasLimit: 10_000_000n,
      block: this._block(),
    });

    if (res.execResult.exceptionError) {
      const reason = decodeRevert(iface, res.execResult.returnValue, extraIfaces);
      const err = new Error(`EVM Revert in ${fnName}: ${reason}`);
      err.revertReason = reason;
      err.rawReturn = bytesToHex(res.execResult.returnValue);
      throw err;
    }

    const rawReturn = bytesToHex(res.execResult.returnValue);
    let decoded = null;
    try {
      const frag = iface.getFunction(fnName);
      if (frag && frag.outputs && frag.outputs.length > 0 && rawReturn !== "0x") {
        const parsed = iface.decodeFunctionResult(fnName, rawReturn);
        decoded = parsed.length === 1 ? parsed[0] : parsed;
      }
    } catch {
      decoded = rawReturn;
    }

    const events = [];
    for (const log of res.execResult.logs || []) {
      const [addrBytes, topicsBytes, dataBytes] = log;
      const logObj = {
        address: bytesToHex(addrBytes),
        topics: topicsBytes.map((t) => bytesToHex(t)),
        data: bytesToHex(dataBytes),
      };
      for (const candidate of [iface, ...extraIfaces]) {
        try {
          const parsedLog = candidate.parseLog(logObj);
          if (parsedLog) {
            events.push({ name: parsedLog.name, args: parsedLog.args, address: logObj.address });
            break;
          }
        } catch {
          // ignore non-matching interface
        }
      }
    }

    const dataBytes = hexToBytes(dataHex);
    let calldataGas = 0n;
    for (const b of dataBytes) {
      calldataGas += b === 0 ? 4n : 16n;
    }
    const intrinsicGas = 21_000n + calldataGas;

    return {
      result: decoded,
      gasUsed: res.execResult.executionGasUsed,
      calldataBytes: dataBytes.length,
      calldataGas,
      intrinsicGas,
      totalTxGas: res.execResult.executionGasUsed + intrinsicGas,
      events,
    };
  }

  async call(to, iface, fnName, args, from = "0x1000000000000000000000000000000000000001") {
    const dataHex = iface.encodeFunctionData(fnName, args);
    const caller = createAddressFromString(from);
    const res = await this.evm.runCall({
      caller,
      origin: caller,
      to: createAddressFromString(to),
      data: hexToBytes(dataHex),
      isStatic: true,
      gasLimit: 5_000_000n,
      block: this._block(),
    });

    if (res.execResult.exceptionError) {
      const reason = decodeRevert(iface, res.execResult.returnValue);
      const err = new Error(`Static call revert in ${fnName}: ${reason}`);
      err.revertReason = reason;
      throw err;
    }

    const rawReturn = bytesToHex(res.execResult.returnValue);
    const parsed = iface.decodeFunctionResult(fnName, rawReturn);
    return parsed.length === 1 ? parsed[0] : parsed;
  }
}

export class EvmContract {
  constructor(evm, address, iface) {
    this.evm = evm;
    this.address = address;
    this.iface = iface;
  }

  send(fnName, args, from, extraIfaces = []) {
    return this.evm.send(this.address, this.iface, fnName, args, from, extraIfaces);
  }

  call(fnName, args = [], from) {
    return this.evm.call(this.address, this.iface, fnName, args, from);
  }
}

export function compileInlineSolidity(sourceName, sourceCode) {
  const input = {
    language: "Solidity",
    sources: { [sourceName]: { content: sourceCode } },
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors || []).filter((e) => e.severity === "error");
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  }
  const out = {};
  for (const [name, data] of Object.entries(output.contracts[sourceName])) {
    out[name] = {
      contractName: name,
      abi: data.abi,
      bytecode: `0x${data.evm.bytecode.object}`,
    };
  }
  return out;
}

function decodeRevert(iface, returnBytes, extraIfaces = []) {
  if (!returnBytes || returnBytes.length === 0) return "EmptyRevert";
  const hex = bytesToHex(returnBytes);
  for (const candidate of [iface, ...extraIfaces]) {
    try {
      const err = candidate.parseError(hex);
      if (err) {
        return err.args.length > 0 ? `${err.name}(${err.args.join(",")})` : err.name;
      }
    } catch {
      // try next
    }
  }
  if (hex.startsWith("0x08c379a0")) {
    try {
      const [msg] = AbiCoder.defaultAbiCoder().decode(["string"], "0x" + hex.slice(10));
      return `Error(${msg})`;
    } catch {
      return hex;
    }
  }
  return hex;
}

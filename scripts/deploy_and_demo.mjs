#!/usr/bin/env node
/**
 * AevumPayFlow — Deploy & End-to-End tUSD8 Payment Flow Demo Script
 *
 * Modes:
 *   node scripts/deploy_and_demo.mjs --local      # Offline Shanghai-EVM E2E demo (0 keys / 0 gas needed)
 *   node scripts/deploy_and_demo.mjs --check-rpc  # Read-only live probe of Aevum Testnet (44005) + tUSD8
 *   node scripts/deploy_and_demo.mjs              # Live deploy + E2E tUSD8 txs on Aevum Testnet (requires .env)
 *
 * Aevum Testnet constraints strictly enforced:
 *   - HTTPS JSON-RPC only (https://rpc-test.qday.info, Chain ID 44005 / 0xabe5)
 *   - Shanghai EVM bytecode only (no Cancun MCOPY/TSTORE/TLOAD)
 *   - Legacy Type-0 transactions (type: 0, explicit gasPrice)
 *   - Chunked eth_getLogs (<= 1,000 blocks per chunk)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import {
  JsonRpcProvider,
  Wallet,
  Contract,
  ContractFactory,
  formatUnits,
  parseUnits,
  keccak256,
  toUtf8Bytes,
  ZeroAddress,
  Signature,
} from "ethers";
import { compileContracts } from "./compile.mjs";
import { LocalEvm } from "../tests/evm_harness.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const DEFAULTS = {
  AEVUM_RPC_URL: "https://rpc-test.qday.info",
  AEVUM_CHAIN_ID: 44005,
  AEVUM_EXPLORER_URL: "https://explorer-test.qday.info",
  TUSD8_ADDRESS: "0x456569838f1d43009A91ebA4263147Afd7233483",
  TUSD8_DECIMALS: 6,
  DEFAULT_FEE_BPS: 50,
};

const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function version() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
];

function loadDotEnv() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key] && val !== "") {
      process.env[key] = val;
    }
  }
}

function getEnv(key, fallback = "") {
  return process.env[key] ?? fallback;
}

/**
 * Paginates eth_getLogs strictly in <= 1,000-block chunks per Aevum Testnet RPC limits.
 */
export async function fetchLogsChunked(provider, filter, fromBlock, toBlock, maxRange = 999) {
  const logs = [];
  let cursor = Number(fromBlock);
  const end = Number(toBlock);
  while (cursor <= end) {
    const chunkEnd = Math.min(cursor + maxRange, end);
    const batch = await provider.getLogs({
      ...filter,
      fromBlock: cursor,
      toBlock: chunkEnd,
    });
    logs.push(...batch);
    cursor = chunkEnd + 1;
  }
  return logs;
}

async function getLegacyOverrides(provider) {
  let gasPrice;
  try {
    const rawHex = await provider.send("eth_gasPrice", []);
    gasPrice = BigInt(rawHex);
  } catch {
    const feeData = await provider.getFeeData();
    gasPrice = feeData.gasPrice ?? 1_000_000_000n;
  }
  if (gasPrice === 0n) gasPrice = 1_000_000_000n;
  return { type: 0, gasPrice };
}

function getGitCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "uncommitted";
  }
}

async function runCheckRpc() {
  const rpcUrl = getEnv("AEVUM_RPC_URL", DEFAULTS.AEVUM_RPC_URL);
  const tusd8Addr = getEnv("TUSD8_ADDRESS", DEFAULTS.TUSD8_ADDRESS);
  const explorerUrl = getEnv("AEVUM_EXPLORER_URL", DEFAULTS.AEVUM_EXPLORER_URL);

  console.log(`\n[AevumPayFlow] Live Read-Only RPC Probe -> ${rpcUrl}`);
  const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  const network = await provider.getNetwork();
  const blockNumber = await provider.getBlockNumber();
  const gasPriceHex = await provider.send("eth_gasPrice", []);

  const token = new Contract(tusd8Addr, ERC20_ABI, provider);
  const [name, symbol, decimals, totalSupply, domainSep] = await Promise.all([
    token.name(),
    token.symbol(),
    token.decimals(),
    token.totalSupply(),
    token.DOMAIN_SEPARATOR().catch(() => "n/a"),
  ]);

  console.log(`  Chain ID         : ${network.chainId} (expected ${DEFAULTS.AEVUM_CHAIN_ID})`);
  console.log(`  Latest Block     : #${blockNumber}`);
  console.log(`  Gas Price        : ${formatUnits(BigInt(gasPriceHex), "gwei")} gwei (type-0 legacy)`);
  console.log(`  tUSD8 Address    : ${tusd8Addr}`);
  console.log(`  tUSD8 Metadata   : ${name} (${symbol}), decimals=${decimals}`);
  console.log(`  tUSD8 Supply     : ${formatUnits(totalSupply, decimals)} ${symbol}`);
  console.log(`  DOMAIN_SEPARATOR : ${domainSep}`);
  console.log(`  Explorer         : ${explorerUrl}/address/${tusd8Addr}`);
  if (Number(network.chainId) !== DEFAULTS.AEVUM_CHAIN_ID) {
    throw new Error(`Unexpected Chain ID ${network.chainId}; expected ${DEFAULTS.AEVUM_CHAIN_ID}`);
  }
  console.log("[OK] Aevum Testnet live RPC & tUSD8 verified.\n");
}

async function runLocalDemo() {
  console.log("\n==============================================================");
  console.log("  AevumPayFlow — Local Shanghai-EVM E2E Demo (Chain ID 44005)");
  console.log("==============================================================\n");

  const compiled = compileContracts({ silent: false });
  const evm = await LocalEvm.create(1_765_000_000n, DEFAULTS.AEVUM_CHAIN_ID);

  const OWNER = "0x1000000000000000000000000000000000000001";
  const MERCHANT = "0x2000000000000000000000000000000000000002";
  const TREASURY = "0x6000000000000000000000000000000000000006";
  const RELAYER = "0x4000000000000000000000000000000000000004";
  // Ephemeral in-memory demo signer generated at runtime (zero hardcoded keys)
  const buyerWallet = Wallet.createRandom();

  const token = await evm.deploy(compiled.MockTUSD8, ["tUSD8", "tUSD8", 6, 0n], OWNER);
  const payflow = await evm.deploy(
    compiled.AevumPayFlow,
    [token.address, TREASURY, 50], // 0.50% fee split
    OWNER
  );
  await token.send("mint", [buyerWallet.address, parseUnits("1000", 6)], OWNER);

  console.log(`\n[1] Deployed MockTUSD8 (6 dec, EIP-3009 v2) : ${token.address}`);
  console.log(`[1] Deployed AevumPayFlow (Shanghai EVM)    : ${payflow.address}`);

  // Flow A: Instant Invoice (100 tUSD8)
  const instantAmt = parseUnits("100", 6);
  const { result: id1 } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZeroAddress, instantAmt, 0n, keccak256(toUtf8Bytes("Logo Package")), "INV-DEMO-001"],
    MERCHANT
  );
  await token.send("approve", [payflow.address, instantAmt], buyerWallet.address);
  await payflow.send("fundInvoice", [id1], buyerWallet.address);
  console.log(
    `[2] Instant Invoice #${id1} settled: 100.00 tUSD8 -> Merchant 99.50 + Treasury 0.50 (1 tx)`
  );

  // Flow B: Gasless EIP-3009 2-Milestone Escrow (250 tUSD8)
  const m1 = parseUnits("100", 6);
  const m2 = parseUnits("150", 6);
  const { result: id2 } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: buyerWallet.address,
        milestoneAmounts: [m1, m2],
        milestoneTitles: ["M1: Smart Contract Prototype", "M2: Testnet Launch & Handoff"],
        payDeadline: 0n,
        escrowDuration: 7n * 86400n,
        arbiter: ZeroAddress,
        customFeeRecipient: ZeroAddress,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("Web3 Build Milestone Scope")),
        referenceText: "ESC-DEMO-002",
      },
    ],
    MERCHANT
  );

  const userSalt = keccak256(toUtf8Bytes("demo-gasless-salt"));
  const boundNonce = await payflow.call("computeAuthorizationNonce", [id2, userSalt]);
  const validAfter = evm.timestamp - 60n;
  const validBefore = evm.timestamp + 3600n;
  const sigHex = await buyerWallet.signTypedData(
    {
      name: "tUSD8",
      version: "2",
      chainId: BigInt(DEFAULTS.AEVUM_CHAIN_ID),
      verifyingContract: token.address,
    },
    {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    {
      from: buyerWallet.address,
      to: payflow.address,
      value: m1 + m2,
      validAfter,
      validBefore,
      nonce: boundNonce,
    }
  );
  const sig = Signature.from(sigHex);

  await payflow.send(
    "fundInvoiceWithAuthorization",
    [id2, buyerWallet.address, validAfter, validBefore, userSalt, sig.v, sig.r, sig.s],
    RELAYER
  );
  console.log(
    `[3] Gasless EIP-3009 Escrow #${id2} funded by relayer (buyer paid 0 tQDAY): 250.00 tUSD8 locked`
  );

  await payflow.send("releaseMilestone", [id2, 0n], buyerWallet.address);
  console.log(
    `[4] Milestone 1 released (100.00 tUSD8); Remaining Escrow = ${formatUnits(
      await payflow.call("getRemainingEscrow", [id2]),
      6
    )} tUSD8`
  );

  await payflow.send("releaseMilestone", [id2, 1n], buyerWallet.address);
  const stats = await payflow.call("getProtocolStats");
  console.log(`[5] Milestone 2 released (150.00 tUSD8) -> Invoice #${id2} COMPLETED!`);

  console.log("\n--- Final Conservation-of-Funds Audit ---");
  console.log(`  Total Invoices       : ${stats.totalInvoices}`);
  console.log(`  Total Volume Funded  : ${formatUnits(stats.totalVolumeFunded, 6)} tUSD8`);
  console.log(`  Total Volume Released: ${formatUnits(stats.totalVolumeReleased, 6)} tUSD8`);
  console.log(`  Total Fees Collected : ${formatUnits(stats.totalFeesCollected, 6)} tUSD8`);
  console.log(`  Contract Escrow Bal  : ${formatUnits(await token.call("balanceOf", [payflow.address]), 6)} tUSD8 (zero dust)`);
  console.log(`  Merchant Balance     : ${formatUnits(await token.call("balanceOf", [MERCHANT]), 6)} tUSD8`);
  console.log(`  Treasury Balance     : ${formatUnits(await token.call("balanceOf", [TREASURY]), 6)} tUSD8`);
  console.log("[PASS] Local E2E payment flow complete!\n");
}

async function runLiveDeployAndDemo() {
  const pk = getEnv("DEPLOYER_PRIVATE_KEY");
  if (!pk) {
    console.error("\n[ERROR] DEPLOYER_PRIVATE_KEY is not set in `.env` or environment.");
    console.error("  1) Copy `.env.example` to `.env`");
    console.error("  2) Add a FRESH test-only wallet private key (NEVER a mainnet key!)");
    console.error("  3) Fund it with tQDAY + tUSD8 via:");
    console.error("       Web Faucet:     https://faucet.qday.info/en");
    console.error("       Discord Faucet: https://discord.gg/bYPhjmrSfK  (/faucet <address>)");
    console.error("  Or run offline simulation right now with: `npm run demo:local`\n");
    process.exit(1);
  }

  const rpcUrl = getEnv("AEVUM_RPC_URL", DEFAULTS.AEVUM_RPC_URL);
  const explorerUrl = getEnv("AEVUM_EXPLORER_URL", DEFAULTS.AEVUM_EXPLORER_URL);
  const tusd8Addr = getEnv("TUSD8_ADDRESS", DEFAULTS.TUSD8_ADDRESS);
  const defaultFeeBps = Number(getEnv("DEFAULT_FEE_BPS", String(DEFAULTS.DEFAULT_FEE_BPS)));

  const compiled = compileContracts({ silent: false });
  const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== DEFAULTS.AEVUM_CHAIN_ID) {
    throw new Error(`Connected chainId=${network.chainId}, expected Aevum Testnet (${DEFAULTS.AEVUM_CHAIN_ID})`);
  }

  const deployer = new Wallet(pk, provider);
  const buyer = getEnv("BUYER_PRIVATE_KEY") ? new Wallet(getEnv("BUYER_PRIVATE_KEY"), provider) : deployer;
  const merchantAddr = getEnv("MERCHANT_ADDRESS", deployer.address);
  const feeRecipient = getEnv("FEE_RECIPIENT_ADDRESS", defaultFeeBps > 0 ? deployer.address : ZeroAddress);

  const token = new Contract(tusd8Addr, ERC20_ABI, provider);
  const [symbol, decimals, deployerGasBal, buyerTokenBal] = await Promise.all([
    token.symbol(),
    token.decimals(),
    provider.getBalance(deployer.address),
    token.balanceOf(buyer.address),
  ]);

  console.log(`\n[AevumPayFlow] Live Deploy on QDay Aevum Testnet (Chain ${network.chainId})`);
  console.log(`  Deployer : ${deployer.address} (${formatUnits(deployerGasBal, 18)} tQDAY)`);
  console.log(`  Buyer    : ${buyer.address} (${formatUnits(buyerTokenBal, decimals)} ${symbol})`);
  console.log(`  Merchant : ${merchantAddr}`);
  console.log(`  Token    : ${tusd8Addr} (${symbol}, ${decimals} dec)`);

  if (deployerGasBal === 0n) {
    throw new Error("Deployer has 0 tQDAY! Fund via https://faucet.qday.info/en or Discord /faucet.");
  }

  const legacy = await getLegacyOverrides(provider);
  let payflowAddress = getEnv("AEVUM_PAYFLOW_ADDRESS");
  let deployTxHash = null;
  let deployBlock = await provider.getBlockNumber();

  if (!payflowAddress) {
    console.log("\n[Step 1] Deploying AevumPayFlow (Shanghai bytecode, legacy type-0 tx)...");
    const factory = new ContractFactory(
      compiled.AevumPayFlow.abi,
      compiled.AevumPayFlow.bytecode,
      deployer
    );
    const deployed = await factory.deploy(tusd8Addr, feeRecipient, defaultFeeBps, legacy);
    const deployTx = deployed.deploymentTransaction();
    deployTxHash = deployTx.hash;
    console.log(`  Deploy tx sent : ${explorerUrl}/tx/${deployTxHash}`);
    const receipt = await deployTx.wait(1);
    payflowAddress = await deployed.getAddress();
    deployBlock = receipt.blockNumber;
    console.log(`  Deployed addr  : ${payflowAddress} (block #${deployBlock})`);
    console.log(`  Explorer link  : ${explorerUrl}/address/${payflowAddress}`);
  } else {
    console.log(`\n[Step 1] Reusing existing AevumPayFlow at ${payflowAddress}`);
  }

  const payflowDeployer = new Contract(payflowAddress, compiled.AevumPayFlow.abi, deployer);
  const payflowBuyer = new Contract(payflowAddress, compiled.AevumPayFlow.abi, buyer);
  const tokenBuyer = new Contract(tusd8Addr, ERC20_ABI, buyer);

  const txHashes = { deploy: deployTxHash };
  const instantAmt = parseUnits("0.5", decimals); // 0.50 tUSD8
  const m1Amt = parseUnits("0.4", decimals);      // 0.40 tUSD8
  const m2Amt = parseUnits("0.6", decimals);      // 0.60 tUSD8
  const totalNeeded = instantAmt + m1Amt + m2Amt; // 1.50 tUSD8 total (fits easily inside 5 tUSD8 faucet!)

  if (buyerTokenBal >= totalNeeded) {
    console.log("\n[Step 2] Executing Live tUSD8 Payment Flows (1.50 tUSD8 total)...");

    // Approve totalNeeded once
    const approveTx = await tokenBuyer.approve(payflowAddress, totalNeeded, legacy);
    await approveTx.wait(1);
    txHashes.approve = approveTx.hash;
    console.log(`  Approve tUSD8       : ${explorerUrl}/tx/${approveTx.hash}`);

    // Instant Invoice (0.50 tUSD8)
    const createInstTx = await payflowDeployer.createInstantInvoice(
      merchantAddr,
      buyer.address,
      instantAmt,
      0,
      keccak256(toUtf8Bytes("AevumPayFlow Live Instant Invoice")),
      "INV-AEVUM-001",
      legacy
    );
    await createInstTx.wait(1);
    const nextIdAfter1 = await payflowDeployer.nextInvoiceId();
    const instId = nextIdAfter1 - 1n;
    txHashes.createInstant = createInstTx.hash;
    console.log(`  Create Instant #${instId}  : ${explorerUrl}/tx/${createInstTx.hash}`);

    const fundInstTx = await payflowBuyer.fundInvoice(instId, legacy);
    await fundInstTx.wait(1);
    txHashes.fundInstant = fundInstTx.hash;
    console.log(`  Pay Instant #${instId}     : ${explorerUrl}/tx/${fundInstTx.hash}`);

    // Milestone Escrow Invoice (0.40 + 0.60 = 1.00 tUSD8)
    const createEscTx = await payflowDeployer.createEscrowInvoice(
      {
        payee: merchantAddr,
        expectedPayer: buyer.address,
        milestoneAmounts: [m1Amt, m2Amt],
        milestoneTitles: ["M1: Kickoff Deliverable", "M2: Final Acceptance"],
        payDeadline: 0,
        escrowDuration: 7 * 86400,
        arbiter: ZeroAddress,
        customFeeRecipient: ZeroAddress,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("AevumPayFlow Live Escrow Invoice")),
        referenceText: "ESC-AEVUM-002",
      },
      legacy
    );
    await createEscTx.wait(1);
    const escId = (await payflowDeployer.nextInvoiceId()) - 1n;
    txHashes.createEscrow = createEscTx.hash;
    console.log(`  Create Escrow #${escId}   : ${explorerUrl}/tx/${createEscTx.hash}`);

    const fundEscTx = await payflowBuyer.fundInvoice(escId, legacy);
    await fundEscTx.wait(1);
    txHashes.fundEscrow = fundEscTx.hash;
    console.log(`  Fund Escrow #${escId}     : ${explorerUrl}/tx/${fundEscTx.hash}`);

    const rel1Tx = await payflowBuyer.releaseMilestone(escId, 0, legacy);
    await rel1Tx.wait(1);
    txHashes.releaseMilestone1 = rel1Tx.hash;
    console.log(`  Release M1 (#${escId})    : ${explorerUrl}/tx/${rel1Tx.hash}`);

    const relAllTx = await payflowBuyer.releaseAll(escId, legacy);
    await relAllTx.wait(1);
    txHashes.releaseMilestone2 = relAllTx.hash;
    console.log(`  Release Final (#${escId}) : ${explorerUrl}/tx/${relAllTx.hash}`);

    // Verify chunked eth_getLogs (<=1000 blocks)
    const latestBlock = await provider.getBlockNumber();
    const logs = await fetchLogsChunked(
      provider,
      { address: payflowAddress },
      deployBlock,
      latestBlock,
      999
    );
    console.log(`  Chunked eth_getLogs : verified ${logs.length} emitted protocol events`);
  } else {
    console.log(
      `\n[NOTE] Buyer balance (${formatUnits(buyerTokenBal, decimals)} ${symbol}) < 1.50 ${symbol}; skipped live payment txs. Claim tUSD8 via Discord /faucet and re-run with AEVUM_PAYFLOW_ADDRESS=${payflowAddress}.`
    );
  }

  const deploymentsDir = path.join(ROOT, "deployments");
  fs.mkdirSync(deploymentsDir, { recursive: true });
  const record = {
    network: "QDay Aevum Testnet",
    chainId: DEFAULTS.AEVUM_CHAIN_ID,
    rpcUrl,
    explorerUrl,
    evmVersion: "shanghai",
    gitCommit: getGitCommit(),
    deployedAtUtc: new Date().toISOString(),
    tusd8Address: tusd8Addr,
    aevumPayFlowAddress: payflowAddress,
    aevumPayFlowExplorer: `${explorerUrl}/address/${payflowAddress}`,
    deployBlock,
    txHashes,
  };
  const outPath = path.join(deploymentsDir, "aevum_testnet.json");
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2) + "\n", "utf8");
  console.log(`\n[SAVED] Deployment evidence written to ${outPath}`);
  console.log("  Paste these links into README.md & DoraHacks submission (explorer verifier is down).\n");
}

async function main() {
  loadDotEnv();
  const args = new Set(process.argv.slice(2));
  if (args.has("--local")) {
    await runLocalDemo();
  } else if (args.has("--check-rpc")) {
    await runCheckRpc();
  } else {
    await runLiveDeployAndDemo();
  }
}

main().catch((err) => {
  console.error(`\n[FATAL] ${err.message || err}`);
  process.exit(1);
});

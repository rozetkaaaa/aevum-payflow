/**
 * Deterministic 120-Run Stateful Fuzzing, Formal Invariant Verification,
 * Shanghai EVM Bytecode Disassembler Audit & Full Gas Benchmark Suite
 * for AevumPayFlow.sol (QDay Aevum Testnet, Chain ID 44005).
 */
import assert from "node:assert/strict";
import { keccak256, toUtf8Bytes, Wallet, Signature } from "ethers";
import { LocalEvm } from "./evm_harness.mjs";

export const AEVUM_CHAIN_ID = 44005n;
export const DECIMALS = 6n;
export const UNIT = 10n ** DECIMALS;
export const BPS_DENOMINATOR = 10_000n;
export const MAX_FEE_BPS = 500n;
export const MAX_MILESTONES = 10;
export const MAX_ESCROW_DURATION = 365n * 86400n;
export const FUZZ_SEED = 0xae044005; // Deterministic CI seed (2919514117)

export const ZERO = "0x0000000000000000000000000000000000000000";

const usd = (n) => BigInt(n) * UNIT;

/**
 * Deterministic Mulberry32 PRNG for 100% reproducible fuzzing in CI.
 */
export function createSeededRng(seed = FUZZ_SEED) {
  let state = seed >>> 0;
  function nextU32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  }
  return {
    nextU32,
    nextFloat() {
      return nextU32() / 4294967296;
    },
    int(min, max) {
      if (max <= min) return min;
      return min + (nextU32() % (max - min + 1));
    },
    bigint(min, max) {
      const span = max - min + 1n;
      if (span <= 1n) return min;
      const hi = BigInt(nextU32());
      const lo = BigInt(nextU32());
      const r64 = (hi << 32n) | lo;
      return min + (r64 % span);
    },
    pick(arr) {
      return arr[nextU32() % arr.length];
    },
    chance(prob) {
      return this.nextFloat() < prob;
    },
    shuffle(arr) {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = nextU32() % (i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
  };
}

/**
 * Disassembles EVM bytecode instruction-by-instruction (skipping PUSH1..PUSH32 immediate operands)
 * and checks for any Cancun-era opcodes forbidden on QDay Aevum's Shanghai EVM.
 */
export function scanCancunOpcodes(hexBytecode, { stripCborMetadata = false } = {}) {
  const clean = hexBytecode.replace(/^0x/i, "");
  let bytes = Buffer.from(clean, "hex");
  const fullSizeBytes = bytes.length;
  let strippedMetadataBytes = 0;

  if (stripCborMetadata && bytes.length > 4) {
    const metaLen = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
    if (metaLen > 0 && metaLen < 160 && bytes.length > metaLen + 2) {
      const start = bytes.length - 2 - metaLen;
      // Solidity appends CBOR map (0xa2 / 0xa1) metadata suffix
      if (bytes[start] === 0xa2 || bytes[start] === 0xa1) {
        strippedMetadataBytes = bytes.length - start;
        bytes = bytes.subarray(0, start);
      }
    }
  }

  const CANCUN_OPS = new Map([
    [0x49, "BLOBHASH"],
    [0x4a, "BLOBBASEFEE"],
    [0x5c, "TLOAD"],
    [0x5d, "TSTORE"],
    [0x5e, "MCOPY"],
  ]);

  const hits = [];
  let instructionsScanned = 0;
  for (let pc = 0; pc < bytes.length; pc++) {
    const op = bytes[pc];
    instructionsScanned++;
    if (op >= 0x60 && op <= 0x7f) {
      pc += op - 0x5f; // skip PUSH1..PUSH32 immediate bytes
      continue;
    }
    if (CANCUN_OPS.has(op)) {
      hits.push({ pc, opcode: `0x${op.toString(16)}`, name: CANCUN_OPS.get(op) });
    }
  }
  return {
    fullSizeBytes,
    codeSizeBytes: bytes.length,
    strippedMetadataBytes,
    instructionsScanned,
    hits,
  };
}

export function auditShanghaiBytecode(payflowArtifact, mockTokenArtifact) {
  const pfInit = scanCancunOpcodes(payflowArtifact.bytecode, { stripCborMetadata: true });
  const pfRuntime = scanCancunOpcodes(payflowArtifact.deployedBytecode, { stripCborMetadata: true });
  const mockInit = scanCancunOpcodes(mockTokenArtifact.bytecode, { stripCborMetadata: true });
  const mockRuntime = scanCancunOpcodes(mockTokenArtifact.deployedBytecode, { stripCborMetadata: true });

  const EIP170_LIMIT = 24_576;
  const EIP3860_LIMIT = 49_152;

  return {
    evm_version: payflowArtifact.evmVersion,
    compiler_version: payflowArtifact.compilerVersion,
    checked_cancun_opcodes: [
      { opcode: "0x49", mnemonic: "BLOBHASH" },
      { opcode: "0x4a", mnemonic: "BLOBBASEFEE" },
      { opcode: "0x5c", mnemonic: "TLOAD" },
      { opcode: "0x5d", mnemonic: "TSTORE" },
      { opcode: "0x5e", mnemonic: "MCOPY" },
    ],
    eip170_runtime_limit_bytes: EIP170_LIMIT,
    eip3860_initcode_limit_bytes: EIP3860_LIMIT,
    shanghai_evm_compliant:
      payflowArtifact.evmVersion === "shanghai" &&
      mockTokenArtifact.evmVersion === "shanghai" &&
      pfInit.hits.length === 0 &&
      pfRuntime.hits.length === 0 &&
      mockInit.hits.length === 0 &&
      mockRuntime.hits.length === 0 &&
      pfRuntime.fullSizeBytes < EIP170_LIMIT &&
      pfInit.fullSizeBytes < EIP3860_LIMIT,
    contracts: {
      AevumPayFlow: {
        initcode_bytes: pfInit.fullSizeBytes,
        runtime_bytes: pfRuntime.fullSizeBytes,
        runtime_code_without_cbor_bytes: pfRuntime.codeSizeBytes,
        cbor_metadata_bytes: pfRuntime.strippedMetadataBytes,
        eip170_utilization_pct: Number(((pfRuntime.fullSizeBytes / EIP170_LIMIT) * 100).toFixed(2)),
        eip170_pass: pfRuntime.fullSizeBytes < EIP170_LIMIT,
        eip3860_pass: pfInit.fullSizeBytes < EIP3860_LIMIT,
        initcode_instructions_scanned: pfInit.instructionsScanned,
        runtime_instructions_scanned: pfRuntime.instructionsScanned,
        cancun_opcode_hits_initcode: pfInit.hits.length,
        cancun_opcode_hits_runtime: pfRuntime.hits.length,
      },
      MockTUSD8: {
        initcode_bytes: mockInit.fullSizeBytes,
        runtime_bytes: mockRuntime.fullSizeBytes,
        runtime_code_without_cbor_bytes: mockRuntime.codeSizeBytes,
        cbor_metadata_bytes: mockRuntime.strippedMetadataBytes,
        eip170_utilization_pct: Number(((mockRuntime.fullSizeBytes / EIP170_LIMIT) * 100).toFixed(2)),
        eip170_pass: mockRuntime.fullSizeBytes < EIP170_LIMIT,
        eip3860_pass: mockInit.fullSizeBytes < EIP3860_LIMIT,
        initcode_instructions_scanned: mockInit.instructionsScanned,
        runtime_instructions_scanned: mockRuntime.instructionsScanned,
        cancun_opcode_hits_initcode: mockInit.hits.length,
        cancun_opcode_hits_runtime: mockRuntime.hits.length,
      },
    },
  };
}

function computeSplit(gross, feeBps) {
  if (feeBps === 0n || gross === 0n) return { net: gross, fee: 0n };
  const fee = (gross * feeBps) / BPS_DENOMINATOR;
  return { net: gross - fee, fee };
}

async function signPermit({ wallet, tokenAddress, spender, value, nonce, deadline, chainId = AEVUM_CHAIN_ID, version = "2" }) {
  const sigHex = await wallet.signTypedData(
    { name: "tUSD8", version, chainId, verifyingContract: tokenAddress },
    {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    { owner: wallet.address, spender, value, nonce, deadline }
  );
  return Signature.from(sigHex);
}

async function signEip3009({ wallet, tokenAddress, to, value, validAfter, validBefore, nonce, chainId = AEVUM_CHAIN_ID, version = "2" }) {
  const sigHex = await wallet.signTypedData(
    { name: "tUSD8", version, chainId, verifyingContract: tokenAddress },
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
    { from: wallet.address, to, value, validAfter, validBefore, nonce }
  );
  return Signature.from(sigHex);
}

/**
 * Executes 120+ deterministic randomized stateful fuzzing runs on a shared Shanghai EVM
 * instance with multiple concurrently active escrows, interleaved governance fee updates,
 * EIP-2612 permits, EIP-3009 gasless relays, partial releases, releaseAll, disputes,
 * timeout refunds, merchant refunds, cancellations, and adversarial non-custodial probes.
 * Asserts EVERY hard security invariant after EVERY single state-changing transaction.
 */
export async function runStatefulFuzzCampaign({
  payflowArtifact,
  mockTokenArtifact,
  seed = FUZZ_SEED,
  numRuns = 120,
}) {
  const t0 = Date.now();
  const rng = createSeededRng(seed);

  const OWNER = "0x1000000000000000000000000000000000000001";
  const MERCHANTS = [
    "0x2000000000000000000000000000000000000001",
    "0x2000000000000000000000000000000000000002",
    "0x2000000000000000000000000000000000000003",
  ];
  const ARBITERS = [
    "0x5000000000000000000000000000000000000001",
    "0x5000000000000000000000000000000000000002",
  ];
  const TREASURIES = [
    "0x6000000000000000000000000000000000000001",
    "0x6000000000000000000000000000000000000002",
    "0x6000000000000000000000000000000000000003",
  ];
  const RELAYER = "0x7000000000000000000000000000000000000001";
  const STRANGER = "0x8000000000000000000000000000000000000001";

  // Deterministic ephemeral test-only signers (derived from seed string, zero hardcoded keys)
  const BUYER_WALLETS = [0, 1, 2].map(
    (idx) => new Wallet(keccak256(toUtf8Bytes(`aevum-payflow-ci-fuzz-buyer-${seed}-${idx}`)))
  );
  const ALL_PARTICIPANTS = [
    OWNER,
    ...MERCHANTS,
    ...BUYER_WALLETS.map((w) => w.address),
    ...ARBITERS,
    ...TREASURIES,
    RELAYER,
    STRANGER,
  ];

  const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
  const token = await evm.deploy(mockTokenArtifact, ["tUSD8", "tUSD8", 6, 0n], OWNER);
  let currentDefaultFeeBps = 50n;
  let currentDefaultFeeRecipient = TREASURIES[0];
  const payflow = await evm.deploy(
    payflowArtifact,
    [token.address, currentDefaultFeeRecipient, Number(currentDefaultFeeBps)],
    OWNER
  );

  // Fund each buyer with 50,000,000 tUSD8
  const INITIAL_BUYER_MINT = usd(50_000_000);
  let totalSupplyModel = 0n;
  for (const w of BUYER_WALLETS) {
    await token.send("mint", [w.address, INITIAL_BUYER_MINT], OWNER);
    totalSupplyModel += INITIAL_BUYER_MINT;
  }

  // Ghost accounting model
  const invoices = new Map();
  const activeEscrowIds = new Set();
  let totalVolumeFundedModel = 0n;
  let totalVolumeReleasedModel = 0n;
  let totalVolumeRefundedModel = 0n;
  let totalFeesCollectedModel = 0n;
  let totalTransactions = 0;
  let totalInvariantAssertions = 0;

  const scenarioCounts = {
    instant_invoices: 0,
    escrow_invoices: 0,
    funded_standard: 0,
    funded_eip2612_permit: 0,
    funded_eip3009_gasless: 0,
    partial_milestone_releases: 0,
    release_all_calls: 0,
    timeout_refunds: 0,
    merchant_refunds: 0,
    disputes_raised: 0,
    disputes_resolved: 0,
    cancellations: 0,
    fee_config_mutations: 0,
    owner_custody_probes: 0,
    eip3009_hijack_probes: 0,
    micro_1wei_invoices: 0,
    max_10_milestone_escrows: 0,
  };

  function pickAmount() {
    const bucket = rng.int(0, 9);
    if (bucket === 0) return 1n; // 1 wei micro-invoice (0.000001 tUSD8)
    if (bucket === 1) return BigInt(rng.int(2, 999)); // sub-cent micro-amounts
    if (bucket === 2) return BigInt(rng.pick([17, 97, 997, 10_007, 333_333, 100_000_007, 333_333_333])); // prime/odd dust stress
    if (bucket <= 7) return rng.bigint(1n * UNIT, 2_500n * UNIT) + BigInt(rng.int(0, 999_999));
    return rng.bigint(5_000n * UNIT, 100_000n * UNIT) + BigInt(rng.int(1, 999_999));
  }

  async function assertAllInvariants(touchedId, tag) {
    totalTransactions++;
    let checks = 0;

    // 1. Global protocol stats parity
    const stats = await payflow.call("getProtocolStats");
    assert.equal(stats.totalInvoices, BigInt(invoices.size), `[${tag}] totalInvoices mismatch`);
    assert.equal(stats.totalVolumeFunded, totalVolumeFundedModel, `[${tag}] totalVolumeFunded mismatch`);
    assert.equal(stats.totalVolumeReleased, totalVolumeReleasedModel, `[${tag}] totalVolumeReleased mismatch`);
    assert.equal(stats.totalVolumeRefunded, totalVolumeRefundedModel, `[${tag}] totalVolumeRefunded mismatch`);
    assert.equal(stats.totalFeesCollected, totalFeesCollectedModel, `[${tag}] totalFeesCollected mismatch`);
    const expectedActive = totalVolumeFundedModel - totalVolumeReleasedModel - totalVolumeRefundedModel;
    assert.equal(stats.activeEscrowBalance, expectedActive, `[${tag}] activeEscrowBalance identity failed`);
    checks += 6;

    // 2. Exact Vault Solvency & Zero Trapped Dust
    const contractBal = await token.call("balanceOf", [payflow.address]);
    assert.equal(contractBal, stats.activeEscrowBalance, `[${tag}] Dust trapped in contract! bal=${contractBal} active=${stats.activeEscrowBalance}`);
    checks += 1;

    // 3. Active escrow sum equality
    let sumActiveRem = 0n;
    for (const activeId of activeEscrowIds) {
      const rem = await payflow.call("getRemainingEscrow", [activeId]);
      const ghost = invoices.get(activeId);
      assert.equal(rem, ghost.totalAmount - ghost.releasedAmount - ghost.refundedAmount, `[${tag}] active remaining mismatch #${activeId}`);
      sumActiveRem += rem;
      checks += 1;
    }
    assert.equal(sumActiveRem, stats.activeEscrowBalance, `[${tag}] sum(activeEscrows) != activeEscrowBalance`);
    checks += 1;

    // 4. Total ERC-20 supply conservation + Merchant/Treasury exactness
    let sumAll = contractBal;
    let sumMerchants = 0n;
    let sumTreasuries = 0n;
    for (const addr of ALL_PARTICIPANTS) {
      const b = await token.call("balanceOf", [addr]);
      sumAll += b;
      if (MERCHANTS.includes(addr)) sumMerchants += b;
      if (TREASURIES.includes(addr)) sumTreasuries += b;
    }
    const onChainSupply = await token.call("totalSupply");
    assert.equal(sumAll, totalSupplyModel, `[${tag}] Token conservation broken! sumAll=${sumAll} supply=${totalSupplyModel}`);
    assert.equal(onChainSupply, totalSupplyModel, `[${tag}] totalSupply mutated unexpectedly`);
    assert.equal(sumTreasuries, stats.totalFeesCollected, `[${tag}] Treasury balances != totalFeesCollected`);
    assert.equal(sumMerchants + sumTreasuries, stats.totalVolumeReleased, `[${tag}] Merchant+Treasury != totalVolumeReleased`);
    assert.equal(await token.call("balanceOf", [OWNER]), 0n, `[${tag}] Non-custodial violation: owner holds tokens!`);
    checks += 5;

    // 5. Per-invoice conservation, fee snapshot immutability, ceiling & arbiter independence
    if (touchedId !== null && invoices.has(touchedId)) {
      const ghost = invoices.get(touchedId);
      const inv = await payflow.call("getInvoice", [touchedId]);
      assert.equal(inv.status, ghost.status, `[${tag}] status mismatch #${touchedId}`);
      assert.equal(inv.feeBps, ghost.feeBps, `[${tag}] feeBps snapshot mutated #${touchedId}`);
      assert.equal(inv.feeRecipient.toLowerCase(), ghost.feeRecipient.toLowerCase(), `[${tag}] feeRecipient snapshot mutated #${touchedId}`);
      assert.ok(inv.feeBps <= MAX_FEE_BPS, `[${tag}] feeBps > 500 #${touchedId}`);
      assert.equal(inv.releasedAmount, ghost.releasedAmount, `[${tag}] releasedAmount mismatch #${touchedId}`);
      assert.equal(inv.refundedAmount, ghost.refundedAmount, `[${tag}] refundedAmount mismatch #${touchedId}`);
      const rem = await payflow.call("getRemainingEscrow", [touchedId]);
      if (inv.status === 2n || inv.status === 3n) {
        // COMPLETED or REFUNDED
        assert.equal(inv.releasedAmount + inv.refundedAmount, inv.totalAmount, `[${tag}] terminal conservation failed #${touchedId}`);
        assert.equal(rem, 0n, `[${tag}] terminal remaining != 0 #${touchedId}`);
      } else if (inv.status === 0n || inv.status === 4n) {
        // OPEN or CANCELLED
        assert.equal(inv.releasedAmount, 0n, `[${tag}] unfunded released != 0 #${touchedId}`);
        assert.equal(inv.refundedAmount, 0n, `[${tag}] unfunded refunded != 0 #${touchedId}`);
        assert.equal(rem, 0n, `[${tag}] unfunded remaining != 0 #${touchedId}`);
      } else {
        // FUNDED or DISPUTED
        assert.equal(inv.releasedAmount + inv.refundedAmount + rem, inv.totalAmount, `[${tag}] active conservation failed #${touchedId}`);
      }
      if (inv.arbiter.toLowerCase() !== ZERO) {
        assert.notEqual(inv.arbiter.toLowerCase(), inv.payee.toLowerCase(), `[${tag}] arbiter == payee`);
        if (inv.payer.toLowerCase() !== ZERO) {
          assert.notEqual(inv.arbiter.toLowerCase(), inv.payer.toLowerCase(), `[${tag}] arbiter == payer`);
        }
      }
      checks += 10;
    }

    totalInvariantAssertions += checks;
  }

  async function fundWithSelectedMethod(id, ghost, buyerWallet, method, copycatOpenId) {
    const amount = ghost.totalAmount;
    if (method === "eip2612") {
      const nonce = await token.call("nonces", [buyerWallet.address]);
      const deadline = evm.timestamp + 3600n;
      const sig = await signPermit({
        wallet: buyerWallet,
        tokenAddress: token.address,
        spender: payflow.address,
        value: amount,
        nonce,
        deadline,
      });
      await payflow.send("fundInvoiceWithPermit", [id, deadline, sig.v, sig.r, sig.s], buyerWallet.address, [token.iface]);
      scenarioCounts.funded_eip2612_permit++;
    } else if (method === "eip3009") {
      const salt = keccak256(toUtf8Bytes(`fuzz-salt-${seed}-${id}`));
      const boundNonce = await payflow.call("computeAuthorizationNonce", [id, salt]);
      const validAfter = evm.timestamp - 10n;
      const validBefore = evm.timestamp + 3600n;
      const sig = await signEip3009({
        wallet: buyerWallet,
        tokenAddress: token.address,
        to: payflow.address,
        value: amount,
        validAfter,
        validBefore,
        nonce: boundNonce,
      });

      // Periodic anti-hijack cross-invoice replay probe
      if (copycatOpenId !== null && copycatOpenId !== id) {
        await assert.rejects(
          () =>
            payflow.send(
              "fundInvoiceWithAuthorization",
              [copycatOpenId, buyerWallet.address, validAfter, validBefore, salt, sig.v, sig.r, sig.s],
              RELAYER,
              [token.iface]
            ),
          (err) => err.revertReason === "InvalidSignature" || err.revertReason === "Unauthorized"
        );
        scenarioCounts.eip3009_hijack_probes++;
        totalInvariantAssertions += 1;
      }

      await payflow.send(
        "fundInvoiceWithAuthorization",
        [id, buyerWallet.address, validAfter, validBefore, salt, sig.v, sig.r, sig.s],
        RELAYER,
        [token.iface]
      );
      scenarioCounts.funded_eip3009_gasless++;

      // Replay of exact same signature MUST fail
      await assert.rejects(
        () =>
          payflow.send(
            "fundInvoiceWithAuthorization",
            [id, buyerWallet.address, validAfter, validBefore, salt, sig.v, sig.r, sig.s],
            RELAYER,
            [token.iface]
          ),
        (err) => err.revertReason.startsWith("InvalidStatus")
      );
      totalInvariantAssertions += 1;
    } else {
      await token.send("approve", [payflow.address, amount], buyerWallet.address);
      await payflow.send("fundInvoice", [id], buyerWallet.address, [token.iface]);
      scenarioCounts.funded_standard++;
    }

    ghost.payer = buyerWallet.address;
    totalVolumeFundedModel += amount;
    if (ghost.mode === 0n) {
      // INSTANT -> COMPLETED
      const { fee } = computeSplit(amount, ghost.feeBps);
      ghost.status = 2n;
      ghost.releasedAmount = amount;
      totalVolumeReleasedModel += amount;
      totalFeesCollectedModel += fee;
    } else {
      ghost.status = 1n; // FUNDED
      ghost.escrowExpiry = evm.timestamp + ghost.escrowDuration;
      activeEscrowIds.add(id);
    }
    await assertAllInvariants(id, `fund-${method}-#${id}`);
  }

  async function probeNonCustodialOwner(activeId) {
    const balBefore = await token.call("balanceOf", [payflow.address]);
    await assert.rejects(() => payflow.send("releaseMilestone", [activeId, 0n], OWNER));
    await assert.rejects(() => payflow.send("releaseAll", [activeId], OWNER));
    await assert.rejects(() => payflow.send("refundExpired", [activeId], OWNER));
    await assert.rejects(() => payflow.send("merchantRefund", [activeId], OWNER));
    await assert.rejects(() => payflow.send("cancelInvoice", [activeId], OWNER));
    await assert.rejects(() => payflow.send("raiseDispute", [activeId, "owner hijack"], OWNER));
    await assert.rejects(() => payflow.send("resolveDispute", [activeId, 5000], OWNER));
    const balAfter = await token.call("balanceOf", [payflow.address]);
    assert.equal(balAfter, balBefore, "Owner custody probe changed vault balance!");
    scenarioCounts.owner_custody_probes++;
    totalInvariantAssertions += 8;
  }

  async function progressOrFinishEscrow(id, forceFinish = false) {
    const ghost = invoices.get(id);
    if (!ghost || (ghost.status !== 1n && ghost.status !== 5n)) return;

    // If currently FUNDED, optionally release some random subset of milestones first
    if (ghost.status === 1n) {
      const unreleased = [];
      for (let i = 0; i < ghost.milestones.length; i++) {
        if (!ghost.milestones[i].released) unreleased.push(i);
      }

      const maxPartial = forceFinish ? unreleased.length : Math.min(unreleased.length, rng.int(0, 3));
      const doPartial = unreleased.length > 1 && rng.chance(0.65) ? rng.int(1, Math.max(1, maxPartial - 1)) : 0;
      const order = rng.shuffle(unreleased).slice(0, doPartial);

      for (const idx of order) {
        await payflow.send("releaseMilestone", [id, BigInt(idx)], ghost.payer);
        const gross = ghost.milestones[idx].amount;
        const { fee } = computeSplit(gross, ghost.feeBps);
        ghost.milestones[idx].released = true;
        ghost.releasedAmount += gross;
        totalVolumeReleasedModel += gross;
        totalFeesCollectedModel += fee;
        scenarioCounts.partial_milestone_releases++;
        if (ghost.releasedAmount + ghost.refundedAmount === ghost.totalAmount) {
          ghost.status = 2n; // COMPLETED
          activeEscrowIds.delete(id);
        }
        await assertAllInvariants(id, `releaseMs-#${id}[${idx}]`);
        if (ghost.status !== 1n) return;
      }

      if (!forceFinish && activeEscrowIds.size < 6 && rng.chance(0.35)) {
        // Keep this escrow concurrently active in vault while other invoices run!
        return;
      }

      // Choose terminal path for remaining unreleased balance
      const roll = rng.int(0, 99);
      if (roll < 35) {
        // releaseAll remaining milestones
        await payflow.send("releaseAll", [id], ghost.payer);
        for (const ms of ghost.milestones) {
          if (!ms.released) {
            const { fee } = computeSplit(ms.amount, ghost.feeBps);
            ms.released = true;
            ghost.releasedAmount += ms.amount;
            totalVolumeReleasedModel += ms.amount;
            totalFeesCollectedModel += fee;
          }
        }
        ghost.status = 2n;
        activeEscrowIds.delete(id);
        scenarioCounts.release_all_calls++;
        await assertAllInvariants(id, `releaseAll-#${id}`);
      } else if (roll < 62 && ghost.arbiter !== ZERO) {
        // Dispute + Arbiter split resolution (or merchant voluntary refund while disputed)
        const disputer = rng.chance(0.5) ? ghost.payer : ghost.payee;
        await payflow.send("raiseDispute", [id, `fuzz-dispute-${id}`], disputer);
        ghost.status = 5n; // DISPUTED
        scenarioCounts.disputes_raised++;
        await assertAllInvariants(id, `raiseDispute-#${id}`);

        if (rng.chance(0.15)) {
          // Merchant voluntarily refunds while DISPUTED
          const rem = ghost.totalAmount - ghost.releasedAmount - ghost.refundedAmount;
          await payflow.send("merchantRefund", [id], ghost.payee);
          ghost.refundedAmount += rem;
          ghost.status = 3n; // REFUNDED
          totalVolumeRefundedModel += rem;
          activeEscrowIds.delete(id);
          scenarioCounts.merchant_refunds++;
          await assertAllInvariants(id, `merchantRefundDisputed-#${id}`);
        } else {
          const splitChoices = [0, 1, 2500, 3333, 5000, 6667, 9999, 10000, rng.int(0, 10000)];
          const payeeBps = BigInt(rng.pick(splitChoices));
          const rem = ghost.totalAmount - ghost.releasedAmount - ghost.refundedAmount;
          const payeeGross = (rem * payeeBps) / BPS_DENOMINATOR;
          const payerRefund = rem - payeeGross;
          const { fee } = computeSplit(payeeGross, ghost.feeBps);

          await payflow.send("resolveDispute", [id, Number(payeeBps)], ghost.arbiter);
          ghost.releasedAmount += payeeGross;
          ghost.refundedAmount += payerRefund;
          ghost.status = payeeGross === 0n ? 3n : 2n;
          totalVolumeReleasedModel += payeeGross;
          totalVolumeRefundedModel += payerRefund;
          totalFeesCollectedModel += fee;
          activeEscrowIds.delete(id);
          scenarioCounts.disputes_resolved++;
          await assertAllInvariants(id, `resolveDispute-#${id}-bps${payeeBps}`);
        }
      } else if (roll < 82) {
        // Buyer timeout refund (advance clock past escrowExpiry)
        if (evm.timestamp < ghost.escrowExpiry) {
          evm.advanceTime(ghost.escrowExpiry - evm.timestamp + BigInt(rng.int(0, 120)));
        }
        const rem = ghost.totalAmount - ghost.releasedAmount - ghost.refundedAmount;
        await payflow.send("refundExpired", [id], ghost.payer);
        ghost.refundedAmount += rem;
        ghost.status = 3n; // REFUNDED
        totalVolumeRefundedModel += rem;
        activeEscrowIds.delete(id);
        scenarioCounts.timeout_refunds++;
        await assertAllInvariants(id, `refundExpired-#${id}`);
      } else {
        // Merchant voluntary refund
        const rem = ghost.totalAmount - ghost.releasedAmount - ghost.refundedAmount;
        await payflow.send("merchantRefund", [id], ghost.payee);
        ghost.refundedAmount += rem;
        ghost.status = 3n; // REFUNDED
        totalVolumeRefundedModel += rem;
        activeEscrowIds.delete(id);
        scenarioCounts.merchant_refunds++;
        await assertAllInvariants(id, `merchantRefund-#${id}`);
      }
    } else if (ghost.status === 5n) {
      // Finish an already-disputed escrow
      const payeeBps = BigInt(rng.int(0, 10000));
      const rem = ghost.totalAmount - ghost.releasedAmount - ghost.refundedAmount;
      const payeeGross = (rem * payeeBps) / BPS_DENOMINATOR;
      const payerRefund = rem - payeeGross;
      const { fee } = computeSplit(payeeGross, ghost.feeBps);
      await payflow.send("resolveDispute", [id, Number(payeeBps)], ghost.arbiter);
      ghost.releasedAmount += payeeGross;
      ghost.refundedAmount += payerRefund;
      ghost.status = payeeGross === 0n ? 3n : 2n;
      totalVolumeReleasedModel += payeeGross;
      totalVolumeRefundedModel += payerRefund;
      totalFeesCollectedModel += fee;
      activeEscrowIds.delete(id);
      scenarioCounts.disputes_resolved++;
      await assertAllInvariants(id, `resolveDisputeDrain-#${id}`);
    }
  }

  // Create one standing open attacker copycat invoice so every EIP-3009 gasless run
  // actively probes cross-invoice anti-hijack signature replay protection!
  const { result: decoyHijackId } = await payflow.send(
    "createInstantInvoice",
    [STRANGER, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("decoy-hijack")), "DECOY-HIJACK"],
    STRANGER
  );
  invoices.set(decoyHijackId, {
    id: decoyHijackId,
    mode: 0n,
    payee: STRANGER,
    expectedPayer: ZERO,
    payer: ZERO,
    arbiter: ZERO,
    feeRecipient: currentDefaultFeeRecipient,
    feeBps: currentDefaultFeeBps,
    totalAmount: usd(100),
    releasedAmount: 0n,
    refundedAmount: 0n,
    status: 0n,
    milestones: [],
    escrowDuration: 0n,
    escrowExpiry: 0n,
    payDeadline: 0n,
  });
  await assertAllInvariants(decoyHijackId, "createDecoyHijack");

  let lastOpenInvoiceId = decoyHijackId;

  for (let run = 1; run <= numRuns; run++) {
    // Periodic governance default fee mutation (testing snapshot immutability!)
    if (run % 8 === 0) {
      const nextBps = BigInt(rng.pick([0, 1, 25, 50, 100, 250, 499, 500, rng.int(0, 500)]));
      const nextRec = nextBps === 0n && rng.chance(0.5) ? ZERO : rng.pick(TREASURIES);
      await payflow.send("setDefaultFeeConfig", [nextRec, Number(nextBps)], OWNER);
      currentDefaultFeeBps = nextBps;
      currentDefaultFeeRecipient = nextRec;
      scenarioCounts.fee_config_mutations++;
      await assertAllInvariants(null, `setDefaultFeeConfig-run${run}-bps${nextBps}`);
    }

    // Periodic non-custodial owner probe against a live active escrow
    if (run % 10 === 0 && activeEscrowIds.size > 0) {
      const targetActive = Array.from(activeEscrowIds)[0];
      await probeNonCustodialOwner(targetActive);
    }

    // Periodically progress a random previously-active escrow
    if (activeEscrowIds.size >= 4 && rng.chance(0.5)) {
      const pickActive = rng.pick(Array.from(activeEscrowIds));
      await progressOrFinishEscrow(pickActive, false);
    }

    const payee = rng.pick(MERCHANTS);
    const buyerWallet = rng.pick(BUYER_WALLETS);
    const pinnedPayer = rng.chance(0.6) ? buyerWallet.address : ZERO;
    const hasDeadline = rng.chance(0.4);
    const payDeadline = hasDeadline ? evm.timestamp + BigInt(rng.int(300, 86400)) : 0n;
    const memoHash = keccak256(toUtf8Bytes(`fuzz-memo-${seed}-${run}`));

    // Guarantee coverage of 1-wei micro invoices and 10-milestone escrows alongside randomized modes
    const forceMicro = run % 20 === 1;
    const forceMax10 = run % 20 === 2;
    const isInstant = !forceMax10 && (run % 4 === 0);

    if (isInstant) {
      const amount = forceMicro ? 1n : pickAmount();
      if (amount === 1n) scenarioCounts.micro_1wei_invoices++;
      const { result: id } = await payflow.send(
        "createInstantInvoice",
        [payee, pinnedPayer, amount, payDeadline, memoHash, `FUZZ-INST-${run}`],
        payee
      );
      const ghost = {
        id,
        mode: 0n,
        payee,
        expectedPayer: pinnedPayer,
        payer: ZERO,
        arbiter: ZERO,
        feeRecipient: currentDefaultFeeRecipient,
        feeBps: currentDefaultFeeBps,
        totalAmount: amount,
        releasedAmount: 0n,
        refundedAmount: 0n,
        status: 0n, // OPEN
        milestones: [],
        escrowDuration: 0n,
        escrowExpiry: 0n,
        payDeadline,
      };
      invoices.set(id, ghost);
      scenarioCounts.instant_invoices++;
      await assertAllInvariants(id, `createInstant-#${id}`);

      if (rng.chance(0.18)) {
        // Cancel unfunded invoice
        await payflow.send("cancelInvoice", [id], payee);
        ghost.status = 4n; // CANCELLED
        scenarioCounts.cancellations++;
        await assertAllInvariants(id, `cancelInstant-#${id}`);
      } else {
        const method = rng.pick(["standard", "eip2612", "eip3009"]);
        await fundWithSelectedMethod(id, ghost, buyerWallet, method, lastOpenInvoiceId);
      }
      lastOpenInvoiceId = ghost.status === 0n ? id : lastOpenInvoiceId;
    } else {
      const msCount = forceMax10 ? MAX_MILESTONES : rng.int(1, MAX_MILESTONES);
      if (msCount === MAX_MILESTONES) scenarioCounts.max_10_milestone_escrows++;
      const milestoneAmounts = [];
      const milestoneTitles = [];
      let total = 0n;
      for (let m = 0; m < msCount; m++) {
        const amt = forceMicro ? 1n : pickAmount();
        milestoneAmounts.push(amt);
        milestoneTitles.push(`M${m + 1}-R${run}`);
        total += amt;
      }
      if (total === 1n) scenarioCounts.micro_1wei_invoices++;

      const escrowDuration = BigInt(rng.pick([1, 60, 3600, 86400, 7 * 86400, Number(MAX_ESCROW_DURATION)]));
      const arbiter = rng.chance(0.6) ? rng.pick(ARBITERS) : ZERO;
      const useCustomFee = rng.chance(0.45);
      let customFeeBps = 0;
      let customFeeRecipient = ZERO;
      let expectedFeeBps = currentDefaultFeeBps;
      let expectedFeeRecipient = currentDefaultFeeRecipient;
      if (useCustomFee) {
        const cBps = rng.pick([0, 1, 33, 125, 350, 500, rng.int(0, 500)]);
        customFeeBps = cBps;
        customFeeRecipient = rng.pick(TREASURIES);
        expectedFeeBps = BigInt(cBps);
        expectedFeeRecipient = customFeeRecipient;
      }

      const { result: id } = await payflow.send(
        "createEscrowInvoice",
        [
          {
            payee,
            expectedPayer: pinnedPayer,
            milestoneAmounts,
            milestoneTitles,
            payDeadline,
            escrowDuration,
            arbiter,
            customFeeRecipient,
            customFeeBps,
            memoHash,
            referenceText: `FUZZ-ESC-${run}`,
          },
        ],
        payee
      );

      const ghost = {
        id,
        mode: 1n,
        payee,
        expectedPayer: pinnedPayer,
        payer: ZERO,
        arbiter,
        feeRecipient: expectedFeeRecipient,
        feeBps: expectedFeeBps,
        totalAmount: total,
        releasedAmount: 0n,
        refundedAmount: 0n,
        status: 0n, // OPEN
        milestones: milestoneAmounts.map((a) => ({ amount: a, released: false })),
        escrowDuration,
        escrowExpiry: 0n,
        payDeadline,
      };
      invoices.set(id, ghost);
      scenarioCounts.escrow_invoices++;
      await assertAllInvariants(id, `createEscrow-#${id}`);

      if (rng.chance(0.12)) {
        await payflow.send("cancelInvoice", [id], payee);
        ghost.status = 4n; // CANCELLED
        scenarioCounts.cancellations++;
        await assertAllInvariants(id, `cancelEscrow-#${id}`);
      } else {
        const method = rng.pick(["standard", "eip2612", "eip3009"]);
        await fundWithSelectedMethod(id, ghost, buyerWallet, method, lastOpenInvoiceId);
        await progressOrFinishEscrow(id, false);
      }
      if (ghost.status === 0n) lastOpenInvoiceId = id;
    }
  }

  // Drain all remaining concurrently active escrows to terminal states
  for (const activeId of Array.from(activeEscrowIds)) {
    await progressOrFinishEscrow(activeId, true);
  }

  // Cancel the standing decoy invoice so zero open invoices remain
  await payflow.send("cancelInvoice", [decoyHijackId], STRANGER);
  invoices.get(decoyHijackId).status = 4n;
  await assertAllInvariants(decoyHijackId, "cancelDecoyHijack");

  // Final exhaustive audit across ALL 120 created invoices
  assert.equal(activeEscrowIds.size, 0, "All active escrows should be drained");
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n, "Final vault balance MUST be exactly 0 (zero dust!)");
  for (const [id, ghost] of invoices.entries()) {
    const inv = await payflow.call("getInvoice", [id]);
    assert.equal(inv.feeBps, ghost.feeBps, `Final fee snapshot mismatch #${id}`);
    assert.equal(inv.feeRecipient.toLowerCase(), ghost.feeRecipient.toLowerCase(), `Final feeRec snapshot mismatch #${id}`);
    if (inv.status === 2n || inv.status === 3n) {
      assert.equal(inv.releasedAmount + inv.refundedAmount, inv.totalAmount, `Final conservation failed #${id}`);
    }
    totalInvariantAssertions += 3;
  }

  return {
    seed,
    seed_hex: `0x${seed.toString(16)}`,
    prng: "mulberry32",
    deterministic: true,
    total_fuzz_runs: numRuns,
    total_invoices_created: invoices.size,
    total_evm_transactions: totalTransactions,
    total_invariant_assertions: totalInvariantAssertions,
    final_contract_dust_wei: "0",
    total_volume_funded_base_units: totalVolumeFundedModel.toString(),
    total_volume_released_base_units: totalVolumeReleasedModel.toString(),
    total_volume_refunded_base_units: totalVolumeRefundedModel.toString(),
    total_fees_collected_base_units: totalFeesCollectedModel.toString(),
    scenario_counts: scenarioCounts,
    duration_ms: Date.now() - t0,
    failures: 0,
  };
}

/**
 * Benchmarks exact Shanghai EVM execution gas, calldata intrinsic gas, and estimated
 * tQDAY cost at 1.0 gwei across EVERY core entrypoint of AevumPayFlow.sol.
 */
export async function runGasBenchmarks({ payflowArtifact, mockTokenArtifact }) {
  const OWNER = "0x1000000000000000000000000000000000000001";
  const MERCHANT = "0x2000000000000000000000000000000000000002";
  const BUYER = "0x3000000000000000000000000000000000000003";
  const RELAYER = "0x4000000000000000000000000000000000000004";
  const ARBITER = "0x5000000000000000000000000000000000000005";
  const TREASURY = "0x6000000000000000000000000000000000000006";

  const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
  const token = await evm.deploy(mockTokenArtifact, ["tUSD8", "tUSD8", 6, 0n], OWNER);
  const payflow = await evm.deploy(payflowArtifact, [token.address, TREASURY, 50], OWNER);
  await token.send("mint", [BUYER, usd(100_000)], OWNER);

  const entries = [];
  const byKey = {};

  function record(key, entrypoint, scenario, tx, gasPayer, buyerGasNote) {
    const execGas = Number(tx.gasUsed);
    const calldataBytes = Number(tx.calldataBytes);
    const calldataGas = Number(tx.calldataGas);
    const intrinsicGas = Number(tx.intrinsicGas);
    const estTxGasPlus21k = execGas + 21_000;
    const exactTotalTxGas = Number(tx.totalTxGas);
    const cost1GweiPlus21k = (estTxGasPlus21k * 1e-9).toFixed(6);
    const cost1GweiExact = (exactTotalTxGas * 1e-9).toFixed(6);

    const item = {
      key,
      entrypoint,
      scenario,
      execution_gas: execGas,
      calldata_bytes: calldataBytes,
      calldata_gas: calldataGas,
      intrinsic_gas: intrinsicGas,
      estimated_total_tx_gas_plus_21k: estTxGasPlus21k,
      exact_total_tx_gas: exactTotalTxGas,
      cost_tqday_at_1_gwei: cost1GweiExact,
      cost_tqday_at_1_gwei_plus_21k: cost1GweiPlus21k,
      gas_payer: gasPayer,
      buyer_gas_tqday: buyerGasNote,
    };
    entries.push(item);
    byKey[key] = item;
  }

  // 1. createInstantInvoice + fundInvoice (INSTANT)
  const txCreateInst = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("bench-inst")), "BENCH-INST-1"],
    MERCHANT
  );
  record("createInstantInvoice", "createInstantInvoice", "Instant invoice creation (cold)", txCreateInst, "Merchant", "0");

  await token.send("approve", [payflow.address, usd(100)], BUYER);
  const txFundInst = await payflow.send("fundInvoice", [txCreateInst.result], BUYER);
  record("fundInvoice_instant", "fundInvoice", "Instant payment + fee split (cold payout)", txFundInst, "Buyer", `${(Number(txFundInst.totalTxGas) * 1e-9).toFixed(6)}`);

  // 2. createEscrowInvoice (1 milestone)
  const txCreateEsc1 = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(250)],
        milestoneTitles: ["M1: Full Delivery"],
        payDeadline: 0n,
        escrowDuration: 7n * 86400n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-esc-1")),
        referenceText: "BENCH-ESC-1MS",
      },
    ],
    MERCHANT
  );
  record("createEscrowInvoice_1ms", "createEscrowInvoice", "1-milestone escrow", txCreateEsc1, "Merchant", "0");

  // 3. createEscrowInvoice (3 milestones + arbiter) + fundInvoice (ESCROW) + releaseMilestone + releaseAll
  const txCreateEsc3 = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(300), usd(400), usd(300)],
        milestoneTitles: ["M1: Spec", "M2: Build", "M3: Launch"],
        payDeadline: 0n,
        escrowDuration: 7n * 86400n,
        arbiter: ARBITER,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-escrow-3")),
        referenceText: "BENCH-ESC-3MS",
      },
    ],
    MERCHANT
  );
  record("createEscrowInvoice_3ms", "createEscrowInvoice", "3-milestone escrow + arbiter", txCreateEsc3, "Merchant", "0");

  await token.send("approve", [payflow.address, usd(1000)], BUYER);
  const txFundEsc = await payflow.send("fundInvoice", [txCreateEsc3.result], BUYER);
  record("fundInvoice_escrow", "fundInvoice", "Escrow vault lock (standard approve+fund)", txFundEsc, "Buyer", `${(Number(txFundEsc.totalTxGas) * 1e-9).toFixed(6)}`);

  const txRel1 = await payflow.send("releaseMilestone", [txCreateEsc3.result, 0n], BUYER);
  record("releaseMilestone", "releaseMilestone", "Release 1 milestone tranche + fee split", txRel1, "Buyer", `${(Number(txRel1.totalTxGas) * 1e-9).toFixed(6)}`);

  const txRelAll2 = await payflow.send("releaseAll", [txCreateEsc3.result], BUYER);
  record("releaseAll_2rem", "releaseAll", "Release 2 remaining milestones in 1 tx", txRelAll2, "Buyer", `${(Number(txRelAll2.totalTxGas) * 1e-9).toFixed(6)}`);

  // 4. createEscrowInvoice (10 milestones max) + releaseAll (10 tranches)
  const tenAmounts = Array.from({ length: 10 }, () => usd(100));
  const tenTitles = Array.from({ length: 10 }, (_, i) => `M${i + 1}: Sprint ${i + 1}`);
  const txCreateEsc10 = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: tenAmounts,
        milestoneTitles: tenTitles,
        payDeadline: 0n,
        escrowDuration: 30n * 86400n,
        arbiter: ARBITER,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-esc-10")),
        referenceText: "BENCH-ESC-10MS",
      },
    ],
    MERCHANT
  );
  record("createEscrowInvoice_10ms", "createEscrowInvoice", "10-milestone max escrow + arbiter", txCreateEsc10, "Merchant", "0");
  await token.send("approve", [payflow.address, usd(1000)], BUYER);
  await payflow.send("fundInvoice", [txCreateEsc10.result], BUYER);
  const txRelAll10 = await payflow.send("releaseAll", [txCreateEsc10.result], BUYER);
  record("releaseAll_10ms", "releaseAll", "Release all 10 milestones in 1 tx", txRelAll10, "Buyer", `${(Number(txRelAll10.totalTxGas) * 1e-9).toFixed(6)}`);

  // 5. fundInvoiceWithPermit (EIP-2612) — INSTANT & ESCROW
  const permitSigner = new Wallet(keccak256(toUtf8Bytes("aevum-gas-bench-permit-signer")));
  await token.send("mint", [permitSigner.address, usd(500)], OWNER);

  const { result: permitInstId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, permitSigner.address, usd(100), 0n, keccak256(toUtf8Bytes("bench-permit-inst")), "BENCH-PERMIT-1"],
    MERCHANT
  );
  const pNonce1 = await token.call("nonces", [permitSigner.address]);
  const pDeadline1 = evm.timestamp + 3600n;
  const pSig1 = await signPermit({
    wallet: permitSigner,
    tokenAddress: token.address,
    spender: payflow.address,
    value: usd(100),
    nonce: pNonce1,
    deadline: pDeadline1,
  });
  const txPermitInst = await payflow.send(
    "fundInvoiceWithPermit",
    [permitInstId, pDeadline1, pSig1.v, pSig1.r, pSig1.s],
    permitSigner.address
  );
  record("fundInvoiceWithPermit_instant", "fundInvoiceWithPermit", "EIP-2612 1-tx permit + instant settlement", txPermitInst, "Buyer", `${(Number(txPermitInst.totalTxGas) * 1e-9).toFixed(6)}`);

  const { result: permitEscId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: permitSigner.address,
        milestoneAmounts: [usd(150), usd(150)],
        milestoneTitles: ["Phase 1", "Phase 2"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-permit-esc")),
        referenceText: "BENCH-PERMIT-ESC",
      },
    ],
    MERCHANT
  );
  const pNonce2 = await token.call("nonces", [permitSigner.address]);
  const pSig2 = await signPermit({
    wallet: permitSigner,
    tokenAddress: token.address,
    spender: payflow.address,
    value: usd(300),
    nonce: pNonce2,
    deadline: pDeadline1,
  });
  const txPermitEsc = await payflow.send(
    "fundInvoiceWithPermit",
    [permitEscId, pDeadline1, pSig2.v, pSig2.r, pSig2.s],
    permitSigner.address
  );
  record("fundInvoiceWithPermit_escrow", "fundInvoiceWithPermit", "EIP-2612 1-tx permit + escrow lock", txPermitEsc, "Buyer", `${(Number(txPermitEsc.totalTxGas) * 1e-9).toFixed(6)}`);

  // 6. fundInvoiceWithAuthorization (EIP-3009 Gasless Relay) — INSTANT & ESCROW
  const gaslessSigner = new Wallet(keccak256(toUtf8Bytes("aevum-gas-bench-eip3009-signer")));
  await token.send("mint", [gaslessSigner.address, usd(600)], OWNER);

  const { result: authInstId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, gaslessSigner.address, usd(200), 0n, keccak256(toUtf8Bytes("bench-3009-inst")), "BENCH-3009-1"],
    MERCHANT
  );
  const salt1 = keccak256(toUtf8Bytes("bench-salt-1"));
  const nonce1 = await payflow.call("computeAuthorizationNonce", [authInstId, salt1]);
  const validAfter = evm.timestamp - 10n;
  const validBefore = evm.timestamp + 3600n;
  const aSig1 = await signEip3009({
    wallet: gaslessSigner,
    tokenAddress: token.address,
    to: payflow.address,
    value: usd(200),
    validAfter,
    validBefore,
    nonce: nonce1,
  });
  const tx3009Inst = await payflow.send(
    "fundInvoiceWithAuthorization",
    [authInstId, gaslessSigner.address, validAfter, validBefore, salt1, aSig1.v, aSig1.r, aSig1.s],
    RELAYER
  );
  record("fundInvoiceWithAuthorization_instant", "fundInvoiceWithAuthorization", "EIP-3009 gasless relay + instant settlement", tx3009Inst, "Relayer / Merchant", "0.000000 ($0 tQDAY)");

  const { result: authEscId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: gaslessSigner.address,
        milestoneAmounts: [usd(100), usd(200)],
        milestoneTitles: ["Draft", "Final"],
        payDeadline: 0n,
        escrowDuration: 7200n,
        arbiter: ARBITER,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-3009-esc")),
        referenceText: "BENCH-3009-ESC",
      },
    ],
    MERCHANT
  );
  const salt2 = keccak256(toUtf8Bytes("bench-salt-2"));
  const nonce2 = await payflow.call("computeAuthorizationNonce", [authEscId, salt2]);
  const aSig2 = await signEip3009({
    wallet: gaslessSigner,
    tokenAddress: token.address,
    to: payflow.address,
    value: usd(300),
    validAfter,
    validBefore,
    nonce: nonce2,
  });
  const tx3009Esc = await payflow.send(
    "fundInvoiceWithAuthorization",
    [authEscId, gaslessSigner.address, validAfter, validBefore, salt2, aSig2.v, aSig2.r, aSig2.s],
    RELAYER
  );
  record("fundInvoiceWithAuthorization_escrow", "fundInvoiceWithAuthorization", "EIP-3009 gasless relay + escrow vault lock", tx3009Esc, "Relayer / Merchant", "0.000000 ($0 tQDAY)");

  // 7. cancelInvoice
  const { result: cancelId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, usd(50), 0n, keccak256(toUtf8Bytes("bench-cancel")), "BENCH-CANCEL"],
    MERCHANT
  );
  const txCancel = await payflow.send("cancelInvoice", [cancelId], MERCHANT);
  record("cancelInvoice", "cancelInvoice", "Cancel unfunded open invoice", txCancel, "Merchant", "0");

  // 8. refundExpired (claimExpiredRefund)
  const { result: expId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(200)],
        milestoneTitles: ["Deliverable"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-exp")),
        referenceText: "BENCH-EXP",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, usd(200)], BUYER);
  await payflow.send("fundInvoice", [expId], BUYER);
  evm.advanceTime(3601n);
  const txRefundExp = await payflow.send("refundExpired", [expId], BUYER);
  record("refundExpired", "refundExpired", "Buyer timeout fee-free refund after escrowExpiry", txRefundExp, "Buyer", `${(Number(txRefundExp.totalTxGas) * 1e-9).toFixed(6)}`);

  // 9. raiseDispute + resolveDispute
  const { result: dispId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(200)],
        milestoneTitles: ["Audit"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ARBITER,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-disp")),
        referenceText: "BENCH-DISP",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, usd(200)], BUYER);
  await payflow.send("fundInvoice", [dispId], BUYER);
  const txRaise = await payflow.send("raiseDispute", [dispId, "Scope mismatch"], MERCHANT);
  record("raiseDispute", "raiseDispute", "Freeze funded escrow for arbiter resolution", txRaise, "Buyer / Merchant", "0");
  const txResolve = await payflow.send("resolveDispute", [dispId, 6000], ARBITER);
  record("resolveDispute", "resolveDispute", "Arbiter 60/40 split + fee + buyer refund", txResolve, "Arbiter", "0");

  // 10. merchantRefund
  const { result: mrefId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(100)],
        milestoneTitles: ["Retainer"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("bench-mref")),
        referenceText: "BENCH-MREF",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, usd(100)], BUYER);
  await payflow.send("fundInvoice", [mrefId], BUYER);
  const txMref = await payflow.send("merchantRefund", [mrefId], MERCHANT);
  record("merchantRefund", "merchantRefund", "Merchant voluntary fee-free escrow refund", txMref, "Merchant", "0");

  // 11. Governance (future invoices only)
  const txFeeCfg = await payflow.send("setDefaultFeeConfig", [TREASURY, 100], OWNER);
  record("setDefaultFeeConfig", "setDefaultFeeConfig", "Update default fee bps for future invoices only", txFeeCfg, "Owner", "0");

  const txOwn = await payflow.send("transferOwnership", [RELAYER], OWNER);
  record("transferOwnership", "transferOwnership", "Transfer non-custodial governance owner", txOwn, "Owner", "0");

  return {
    gas_price_gwei: 1.0,
    tx_type: "Legacy Type-0 (0x0)",
    chain_id: Number(AEVUM_CHAIN_ID),
    evm_version: "shanghai",
    entries,
    by_key: byKey,
  };
}

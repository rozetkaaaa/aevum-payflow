import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { keccak256, toUtf8Bytes, Wallet, Signature } from "ethers";
import { compileContracts } from "../scripts/compile.mjs";
import { LocalEvm, compileInlineSolidity } from "./evm_harness.mjs";
import {
  FUZZ_SEED,
  auditShanghaiBytecode,
  runStatefulFuzzCampaign,
  runGasBenchmarks,
} from "./fuzz_invariants.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const compiled = compileContracts({ silent: true });
const PAYFLOW_ARTIFACT = compiled.AevumPayFlow;
const MOCK_TOKEN_ARTIFACT = compiled.MockTUSD8;

const OWNER = "0x1000000000000000000000000000000000000001";
const MERCHANT = "0x2000000000000000000000000000000000000002";
const BUYER = "0x3000000000000000000000000000000000000003";
const STRANGER = "0x4000000000000000000000000000000000000004";
const ARBITER = "0x5000000000000000000000000000000000000005";
const TREASURY = "0x6000000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";

// Verified live Aevum Testnet tUSD8 constants (SPECS.md):
// Chain ID = 44005, decimals = 6, name = "tUSD8", symbol = "tUSD8", EIP-712 version = "2"
const AEVUM_CHAIN_ID = 44005n;
const DECIMALS = 6n;
const UNIT = 10n ** DECIMALS;
const usd = (n) => BigInt(n) * UNIT;

async function setupFixture({ feeBps = 50, tokenDecimals = 6 } = {}) {
  const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
  const token = await evm.deploy(
    MOCK_TOKEN_ARTIFACT,
    ["tUSD8", "tUSD8", tokenDecimals, 0n],
    OWNER
  );
  const payflow = await evm.deploy(
    PAYFLOW_ARTIFACT,
    [token.address, feeBps > 0 ? TREASURY : ZERO, feeBps],
    OWNER
  );
  await token.send("mint", [BUYER, usd(100_000)], OWNER);
  return { evm, token, payflow };
}

test("1. Instant Invoice — atomic settlement with 0.50% protocol fee split & exact fund conservation", async () => {
  const { token, payflow } = await setupFixture({ feeBps: 50 }); // 0.50%
  const amount = usd(1000);
  const memoHash = keccak256(toUtf8Bytes("Design Sprint #42"));

  const createTx = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, amount, 0n, memoHash, "INV-2026-001"],
    MERCHANT
  );
  const invoiceId = createTx.result;
  assert.equal(invoiceId, 1n);
  assert.equal(createTx.events[0].name, "InvoiceCreated");

  await token.send("approve", [payflow.address, amount], BUYER);
  const fundTx = await payflow.send("fundInvoice", [invoiceId], BUYER, [token.iface]);

  const expectedFee = (amount * 50n) / 10_000n; // 5 tUSD8
  const expectedNet = amount - expectedFee; // 995 tUSD8

  assert.equal(await token.call("balanceOf", [MERCHANT]), expectedNet);
  assert.equal(await token.call("balanceOf", [TREASURY]), expectedFee);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);

  const inv = await payflow.call("getInvoice", [invoiceId]);
  assert.equal(inv.status, 2n); // COMPLETED
  assert.equal(inv.releasedAmount, amount);
  assert.equal(inv.payer.toLowerCase(), BUYER.toLowerCase());

  const stats = await payflow.call("getProtocolStats");
  assert.equal(stats.totalInvoices, 1n);
  assert.equal(stats.totalVolumeFunded, amount);
  assert.equal(stats.totalVolumeReleased, amount);
  assert.equal(stats.totalFeesCollected, expectedFee);
  assert.equal(stats.activeEscrowBalance, 0n);

  assert.ok(fundTx.events.some((e) => e.name === "InstantSettled"));
  assert.ok(fundTx.events.some((e) => e.name === "InvoiceCompleted"));
});

test("2. Pinned expectedPayer enforcement & payment deadline expiration", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 0 });
  const deadline = evm.timestamp + 3600n;
  const amount = usd(250);

  const { result: id } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, BUYER, amount, deadline, keccak256(toUtf8Bytes("pinned")), "INV-PINNED"],
    MERCHANT
  );

  // Stranger cannot pay a pinned invoice
  await token.send("mint", [STRANGER, amount], OWNER);
  await token.send("approve", [payflow.address, amount], STRANGER);
  await assert.rejects(
    () => payflow.send("fundInvoice", [id], STRANGER),
    (err) => err.revertReason === "Unauthorized"
  );

  // After payDeadline, even pinned buyer cannot pay
  evm.advanceTime(3601n);
  await token.send("approve", [payflow.address, amount], BUYER);
  await assert.rejects(
    () => payflow.send("fundInvoice", [id], BUYER),
    (err) => err.revertReason === "PaymentDeadlineExpired"
  );
});

test("3. Multi-Milestone Escrow — partial releases, releaseAll, duplicate guard & zero dust", async () => {
  const { token, payflow } = await setupFixture({ feeBps: 100 }); // 1.00%
  // Odd amounts to test rounding dust invariant
  const m1 = 333_333_333n;
  const m2 = 333_333_333n;
  const m3 = 333_333_334n;
  const total = m1 + m2 + m3; // 10.00000000 tUSD8

  const { result: id } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [m1, m2, m3],
        milestoneTitles: ["M1: Architecture", "M2: Core Build", "M3: Launch"],
        payDeadline: 0n,
        escrowDuration: 7n * 86400n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("escrow-scope-v1")),
        referenceText: "ESC-2026-010",
      },
    ],
    MERCHANT
  );

  await token.send("approve", [payflow.address, total], BUYER);
  await payflow.send("fundInvoice", [id], BUYER);

  assert.equal(await token.call("balanceOf", [payflow.address]), total);
  assert.equal(await payflow.call("getRemainingEscrow", [id]), total);

  // Non-payer cannot release
  await assert.rejects(
    () => payflow.send("releaseMilestone", [id, 0n], MERCHANT),
    (err) => err.revertReason === "Unauthorized"
  );

  // Release M1
  await payflow.send("releaseMilestone", [id, 0n], BUYER);
  assert.equal(await payflow.call("getRemainingEscrow", [id]), m2 + m3);

  // Cannot release M1 twice
  await assert.rejects(
    () => payflow.send("releaseMilestone", [id, 0n], BUYER),
    (err) => err.revertReason === "MilestoneAlreadyReleased"
  );

  // Out-of-bounds milestone reverts
  await assert.rejects(
    () => payflow.send("releaseMilestone", [id, 9n], BUYER),
    (err) => err.revertReason === "MilestoneOutOfBounds"
  );

  // Release all remaining milestones (M2 + M3) in one tx
  await payflow.send("releaseAll", [id], BUYER);

  const inv = await payflow.call("getInvoice", [id]);
  assert.equal(inv.status, 2n); // COMPLETED
  assert.equal(inv.releasedAmount, total);

  // Exact conservation of funds: merchant + treasury == total, contract == 0
  const merchantBal = await token.call("balanceOf", [MERCHANT]);
  const treasuryBal = await token.call("balanceOf", [TREASURY]);
  assert.equal(merchantBal + treasuryBal, total);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);

  const milestones = await payflow.call("getMilestones", [id]);
  assert.equal(milestones.length, 3);
  assert.ok(milestones.every((m) => m.released === true));
});

test("4. Buyer Timeout Refund after partial milestone release", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 50 });
  const m1 = usd(400);
  const m2 = usd(600);
  const total = m1 + m2;

  const { result: id } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: ZERO,
        milestoneAmounts: [m1, m2],
        milestoneTitles: ["Kickoff", "Final Delivery"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("timeout-test")),
        referenceText: "ESC-TIMEOUT",
      },
    ],
    MERCHANT
  );

  await token.send("approve", [payflow.address, total], BUYER);
  await payflow.send("fundInvoice", [id], BUYER);

  // Buyer releases M1 (400), merchant disappears before M2 (600)
  await payflow.send("releaseMilestone", [id, 0n], BUYER);

  // Premature refund MUST revert
  await assert.rejects(
    () => payflow.send("refundExpired", [id], BUYER),
    (err) => err.revertReason === "EscrowNotExpired"
  );

  // Advance past 3600s escrowDuration
  evm.advanceTime(3600n);
  const buyerBefore = await token.call("balanceOf", [BUYER]);
  await payflow.send("refundExpired", [id], BUYER);
  const buyerAfter = await token.call("balanceOf", [BUYER]);

  // Buyer recovers full 600 tUSD8 fee-free
  assert.equal(buyerAfter - buyerBefore, m2);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);

  const inv = await payflow.call("getInvoice", [id]);
  assert.equal(inv.status, 3n); // REFUNDED
  assert.equal(inv.releasedAmount + inv.refundedAmount, total);
});

test("5. Merchant Voluntary Refund & Invoice Cancellation", async () => {
  const { token, payflow } = await setupFixture({ feeBps: 100 });
  const amt = usd(500);

  // Open invoice cancellation
  const { result: idCancel } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, amt, 0n, keccak256(toUtf8Bytes("cancel")), "INV-CANCEL"],
    MERCHANT
  );
  await assert.rejects(
    () => payflow.send("cancelInvoice", [idCancel], BUYER),
    (err) => err.revertReason === "Unauthorized"
  );
  await payflow.send("cancelInvoice", [idCancel], MERCHANT);
  await token.send("approve", [payflow.address, amt], BUYER);
  await assert.rejects(
    () => payflow.send("fundInvoice", [idCancel], BUYER),
    (err) => err.revertReason.startsWith("InvalidStatus")
  );

  // Funded escrow voluntary merchant refund
  const { result: idRef } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [amt],
        milestoneTitles: ["Full Retainer"],
        payDeadline: 0n,
        escrowDuration: 86400n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("merchant-refund")),
        referenceText: "ESC-MREF",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, amt], BUYER);
  const buyerStart = await token.call("balanceOf", [BUYER]);
  await payflow.send("fundInvoice", [idRef], BUYER);
  await payflow.send("merchantRefund", [idRef], MERCHANT);

  assert.equal(await token.call("balanceOf", [BUYER]), buyerStart);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);
  const inv = await payflow.call("getInvoice", [idRef]);
  assert.equal(inv.status, 3n); // REFUNDED
});

test("6. Arbiter Dispute Resolution — freezes unilateral timeout & splits cleanly with zero dust", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 200 }); // 2.00%
  const total = 100_000_007n; // prime-like wei amount to test split + fee rounding

  // Arbiter cannot equal payee
  await assert.rejects(
    () =>
      payflow.send(
        "createEscrowInvoice",
        [
          {
            payee: MERCHANT,
            expectedPayer: BUYER,
            milestoneAmounts: [total],
            milestoneTitles: ["Deliverable"],
            payDeadline: 0n,
            escrowDuration: 3600n,
            arbiter: MERCHANT,
            customFeeRecipient: ZERO,
            customFeeBps: 0,
            memoHash: keccak256(toUtf8Bytes("bad")),
            referenceText: "BAD-ARB",
          },
        ],
        MERCHANT
      ),
    (err) => err.revertReason === "InvalidArbiter"
  );

  const { result: id } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [total],
        milestoneTitles: ["Full Audit"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ARBITER,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("dispute-case")),
        referenceText: "ESC-DISP",
      },
    ],
    MERCHANT
  );

  await token.send("approve", [payflow.address, total], BUYER);
  const buyerBefore = await token.call("balanceOf", [BUYER]);
  await payflow.send("fundInvoice", [id], BUYER);

  // Merchant raises dispute before timeout
  await payflow.send("raiseDispute", [id, "Scope delivered; buyer unresponsive"], MERCHANT);

  // Even after timeout passes, unilateral buyer refund is frozen while DISPUTED
  evm.advanceTime(4000n);
  await assert.rejects(
    () => payflow.send("refundExpired", [id], BUYER),
    (err) => err.revertReason.startsWith("InvalidStatus")
  );

  // Non-arbiter cannot resolve
  await assert.rejects(
    () => payflow.send("resolveDispute", [id, 5000], MERCHANT),
    (err) => err.revertReason === "Unauthorized"
  );

  // Arbiter resolves 60% to payee, 40% back to buyer
  await payflow.send("resolveDispute", [id, 6000], ARBITER);

  const buyerReturned = (await token.call("balanceOf", [BUYER])) - (buyerBefore - total);
  const merchantGot = await token.call("balanceOf", [MERCHANT]);
  const treasuryGot = await token.call("balanceOf", [TREASURY]);

  // Zero-dust conservation invariant
  assert.equal(buyerReturned + merchantGot + treasuryGot, total);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);

  const inv = await payflow.call("getInvoice", [id]);
  assert.equal(inv.status, 2n); // COMPLETED
});

test("7. EIP-2612 Single-Transaction fundInvoiceWithPermit", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 0 });
  // Ephemeral in-memory test wallet generated at runtime (zero hardcoded private keys)
  const testSigner = Wallet.createRandom();
  const amt = usd(75);
  await token.send("mint", [testSigner.address, amt], OWNER);

  const { result: id } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, testSigner.address, amt, 0n, keccak256(toUtf8Bytes("permit")), "INV-PERMIT"],
    MERCHANT
  );

  const nonce = await token.call("nonces", [testSigner.address]);
  const deadline = evm.timestamp + 3600n;
  const sigHex = await testSigner.signTypedData(
    {
      name: "tUSD8",
      version: "2",
      chainId: AEVUM_CHAIN_ID,
      verifyingContract: token.address,
    },
    {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    {
      owner: testSigner.address,
      spender: payflow.address,
      value: amt,
      nonce,
      deadline,
    }
  );
  const sig = Signature.from(sigHex);

  await payflow.send(
    "fundInvoiceWithPermit",
    [id, deadline, sig.v, sig.r, sig.s],
    testSigner.address
  );

  assert.equal(await token.call("balanceOf", [MERCHANT]), amt);
  assert.equal(await token.call("balanceOf", [testSigner.address]), 0n);
});

test("8. Governance Isolation — updating default fee NEVER retroactively alters existing invoices", async () => {
  const { token, payflow } = await setupFixture({ feeBps: 50 });
  const amt = usd(1000);

  const { result: id1 } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, amt, 0n, keccak256(toUtf8Bytes("old-fee")), "INV-OLD"],
    MERCHANT
  );

  // Reject fee > MAX_FEE_BPS (500)
  await assert.rejects(
    () => payflow.send("setDefaultFeeConfig", [TREASURY, 501], OWNER),
    (err) => err.revertReason === "InvalidFeeConfig"
  );

  // Owner raises default fee to 5.00% (500 bps)
  await payflow.send("setDefaultFeeConfig", [TREASURY, 500], OWNER);

  // Existing invoice #1 MUST still settle at its snapshotted 0.50% (5 tUSD8, not 50 tUSD8)
  await token.send("approve", [payflow.address, amt], BUYER);
  await payflow.send("fundInvoice", [id1], BUYER);
  assert.equal(await token.call("balanceOf", [TREASURY]), usd(5));
  assert.equal(await token.call("balanceOf", [MERCHANT]), usd(995));
});

test("9. Security Defense — Reentrancy Attack, Fee-On-Transfer Rejection, and Void-Return Stablecoin", async () => {
  const adversarial = compileInlineSolidity(
    "AdversarialTokens.sol",
    `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IPayFlow {
    function fundInvoice(uint256 id) external;
}

contract ReentrantToken {
    mapping(address => uint256) public balanceOf;
    address public target;
    uint256 public attackInvoiceId;
    bool public armed;

    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function arm(address _target, uint256 _id) external { target = _target; attackInvoiceId = _id; armed = true; }

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
        if (armed) {
            armed = false;
            IPayFlow(target).fundInvoice(attackInvoiceId);
        }
        return true;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}

contract FeeOnTransferToken {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        uint256 fee = amt / 100;
        balanceOf[from] -= amt;
        balanceOf[to] += (amt - fee);
        return true;
    }
    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}

contract VoidReturnToken {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function transferFrom(address from, address to, uint256 amt) external {
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
    }
    function transfer(address to, uint256 amt) external {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
    }
}
`
  );

  // (a) Reentrancy attack MUST fail cleanly
  {
    const evm = await LocalEvm.create();
    const badTok = await evm.deploy(adversarial.ReentrantToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [badTok.address, ZERO, 0], OWNER);
    await badTok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id1 } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("r1")), "R1"],
      MERCHANT
    );
    const { result: id2 } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("r2")), "R2"],
      MERCHANT
    );
    await badTok.send("arm", [pf.address, id2], OWNER);
    await assert.rejects(
      () => pf.send("fundInvoice", [id1], BUYER),
      (err) => err.revertReason === "TokenTransferFailed"
    );
  }

  // (b) Fee-on-transfer token underfunding MUST revert UnexpectedTransferAmount
  {
    const evm = await LocalEvm.create();
    const fotTok = await evm.deploy(adversarial.FeeOnTransferToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [fotTok.address, ZERO, 0], OWNER);
    await fotTok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("fot")), "FOT"],
      MERCHANT
    );
    await assert.rejects(
      () => pf.send("fundInvoice", [id], BUYER),
      (err) => err.revertReason.startsWith("UnexpectedTransferAmount")
    );
  }

  // (c) Void-return stablecoin (USDT style) MUST work cleanly
  {
    const evm = await LocalEvm.create();
    const voidTok = await evm.deploy(adversarial.VoidReturnToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [voidTok.address, ZERO, 0], OWNER);
    await voidTok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("void")), "VOID"],
      MERCHANT
    );
    await pf.send("fundInvoice", [id], BUYER);
    assert.equal(await voidTok.call("balanceOf", [MERCHANT]), usd(100));
  }
});

test("10. EIP-3009 Gasless Payment (Aevum tUSD8 native) & Anti-Hijack Nonce Binding", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 50 });
  const gaslessBuyer = Wallet.createRandom();
  const RELAYER = STRANGER;
  const amt = usd(200);
  await token.send("mint", [gaslessBuyer.address, amt], OWNER);

  // Legitimate merchant escrow invoice (#1)
  const { result: legitId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: gaslessBuyer.address,
        milestoneAmounts: [usd(80), usd(120)],
        milestoneTitles: ["Draft", "Final"],
        payDeadline: 0n,
        escrowDuration: 7200n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("gasless-escrow")),
        referenceText: "ESC-GASLESS-01",
      },
    ],
    MERCHANT
  );

  // Attacker creates copycat invoice (#2) for the exact same amount
  const { result: attackerId } = await payflow.send(
    "createInstantInvoice",
    [STRANGER, ZERO, amt, 0n, keccak256(toUtf8Bytes("hijack")), "HIJACK"],
    STRANGER
  );

  const userSalt = keccak256(toUtf8Bytes("unique-client-salt-1"));
  const boundNonce = await payflow.call("computeAuthorizationNonce", [legitId, userSalt]);
  const validAfter = evm.timestamp - 10n;
  const validBefore = evm.timestamp + 3600n;

  const sigHex = await gaslessBuyer.signTypedData(
    {
      name: "tUSD8",
      version: "2",
      chainId: AEVUM_CHAIN_ID,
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
      from: gaslessBuyer.address,
      to: payflow.address,
      value: amt,
      validAfter,
      validBefore,
      nonce: boundNonce,
    }
  );
  const sig = Signature.from(sigHex);

  // Anti-hijack test: attacker tries to replay buyer's EIP-3009 signature against attacker's invoice #2 -> MUST REVERT!
  await assert.rejects(
    () =>
      payflow.send(
        "fundInvoiceWithAuthorization",
        [attackerId, gaslessBuyer.address, validAfter, validBefore, userSalt, sig.v, sig.r, sig.s],
        RELAYER,
        [token.iface]
      ),
    (err) => err.revertReason === "InvalidSignature"
  );

  // Relayer submits gasless payment for legit invoice #1 (buyer spends ZERO tQDAY gas!)
  const relayTx = await payflow.send(
    "fundInvoiceWithAuthorization",
    [legitId, gaslessBuyer.address, validAfter, validBefore, userSalt, sig.v, sig.r, sig.s],
    RELAYER,
    [token.iface]
  );
  assert.ok(relayTx.events.some((e) => e.name === "GaslessPaymentRelayed"));
  assert.equal(await token.call("balanceOf", [payflow.address]), amt);

  // Critical invariant: inv.payer MUST be gaslessBuyer (NOT relayer!)
  const inv = await payflow.call("getInvoice", [legitId]);
  assert.equal(inv.payer.toLowerCase(), gaslessBuyer.address.toLowerCase());

  // Relayer cannot release milestones; only gaslessBuyer can!
  await assert.rejects(
    () => payflow.send("releaseMilestone", [legitId, 0n], RELAYER),
    (err) => err.revertReason === "Unauthorized"
  );
  await payflow.send("releaseAll", [legitId], gaslessBuyer.address);
  assert.equal(await token.call("balanceOf", [MERCHANT]), usd(199)); // 200 - 0.5% fee
  assert.equal(await token.call("balanceOf", [TREASURY]), usd(1));
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);
});

test("11. Web3 dApp (web/index.html) — JS syntax & byte-for-byte ABI encoder/decoder parity with ethers + EVM", async () => {
  const htmlPath = path.resolve(__dirname, "../web/index.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "web/index.html must contain an inline <script> block");
  const scriptBody = scriptMatch[1];

  // Validate pure JS syntax of the entire script block
  assert.doesNotThrow(() => new vm.Script(scriptBody));

  // Extract SEL + ABI definitions and verify byte-for-byte parity against ethers.Interface + live EVM return bytes
  const abiSliceMatch = scriptBody.match(/(const ZERO_ADDR[\s\S]*?const ABI = \{[\s\S]*?\n    \};)/);
  assert.ok(abiSliceMatch, "Could not locate ABI block in web/index.html");
  const ctx = vm.createContext({ TextEncoder, TextDecoder, BigInt, Math, Number, String, Array, Uint8Array, Error, parseInt });
  vm.runInContext(abiSliceMatch[1] + "\nthis.__ABI = ABI; this.__SEL = SEL;", ctx);
  const { __ABI: webAbi } = ctx;

  const { token, payflow } = await setupFixture({ feeBps: 50 });
  const memoHash = keccak256(toUtf8Bytes("UI parity check"));

  // (a) createInstantInvoice calldata parity
  const webInstData = webAbi.encodeCreateInstantInvoice(
    MERCHANT,
    BUYER,
    usd(125),
    1_765_050_000n,
    memoHash,
    "INV-WEB-001"
  );
  const ethersInstData = payflow.iface.encodeFunctionData("createInstantInvoice", [
    MERCHANT,
    BUYER,
    usd(125),
    1_765_050_000n,
    memoHash,
    "INV-WEB-001",
  ]);
  assert.equal(webInstData.toLowerCase(), ethersInstData.toLowerCase());

  // (b) createEscrowInvoice calldata parity
  const escrowArgs = {
    payee: MERCHANT,
    expectedPayer: BUYER,
    milestoneAmounts: [usd(40), usd(60)],
    milestoneTitles: ["M1: Prototype", "M2: Launch"],
    payDeadline: 1_765_050_000n,
    escrowDuration: 86400n,
    arbiter: ARBITER,
    customFeeRecipient: TREASURY,
    customFeeBps: 50,
    memoHash,
    referenceText: "ESC-WEB-002",
  };
  const webEscData = webAbi.encodeCreateEscrowInvoice(escrowArgs);
  const ethersEscData = payflow.iface.encodeFunctionData("createEscrowInvoice", [escrowArgs]);
  assert.equal(webEscData.toLowerCase(), ethersEscData.toLowerCase());

  // (c) raiseDispute calldata parity
  assert.equal(
    webAbi.encodeRaiseDispute(2, "Scope mismatch").toLowerCase(),
    payflow.iface.encodeFunctionData("raiseDispute", [2n, "Scope mismatch"]).toLowerCase()
  );

  // (d) Live EVM decode parity: execute escrow creation, fetch raw hex from EVM, decode via webAbi
  const { result: escId } = await payflow.send("createEscrowInvoice", [escrowArgs], MERCHANT);
  await token.send("approve", [payflow.address, usd(100)], BUYER);
  await payflow.send("fundInvoice", [escId], BUYER);

  const rawInvHex = payflow.iface.encodeFunctionResult("getInvoice", [
    await payflow.call("getInvoice", [escId]),
  ]);
  const decodedInv = webAbi.decodeInvoice(rawInvHex);
  assert.equal(decodedInv.id, 1);
  assert.equal(decodedInv.referenceText, "ESC-WEB-002");
  assert.equal(decodedInv.totalAmount, usd(100));
  assert.equal(decodedInv.status, 1); // FUNDED
  assert.equal(decodedInv.mode, 1); // ESCROW

  const rawMsHex = payflow.iface.encodeFunctionResult("getMilestones", [
    await payflow.call("getMilestones", [escId]),
  ]);
  const decodedMs = webAbi.decodeMilestones(rawMsHex);
  assert.equal(decodedMs.length, 2);
  assert.equal(decodedMs[0].title, "M1: Prototype");
  assert.equal(decodedMs[1].amount, usd(60));
  assert.equal(decodedMs[1].released, false);

  const rawStatsHex = payflow.iface.encodeFunctionResult("getProtocolStats", [
    await payflow.call("getProtocolStats"),
  ]);
  const decodedStats = webAbi.decodeStats(rawStatsHex);
  assert.equal(decodedStats.totalInvoices, 1);
  assert.equal(decodedStats.activeEscrowBalance, usd(100));
});

function scanCancunOpcodes(hexBytecode, { stripCborMetadata = false } = {}) {
  const clean = hexBytecode.replace(/^0x/i, "");
  let bytes = Buffer.from(clean, "hex");
  if (stripCborMetadata && bytes.length > 4) {
    const metaLen = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
    if (metaLen > 0 && metaLen < 160 && bytes.length > metaLen + 2) {
      const start = bytes.length - 2 - metaLen;
      // Solidity appends CBOR map (0xa2 / 0xa1) metadata suffix
      if (bytes[start] === 0xa2 || bytes[start] === 0xa1) {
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
  for (let pc = 0; pc < bytes.length; pc++) {
    const op = bytes[pc];
    if (op >= 0x60 && op <= 0x7f) {
      pc += op - 0x5f; // skip PUSH1..PUSH32 immediate bytes
      continue;
    }
    if (CANCUN_OPS.has(op)) {
      hits.push({ pc, opcode: `0x${op.toString(16)}`, name: CANCUN_OPS.get(op) });
    }
  }
  return { codeSizeBytes: bytes.length, hits };
}

test("12. Shanghai EVM Bytecode Audit — 0 Cancun opcodes & EIP-170 runtime size check", () => {
  assert.equal(PAYFLOW_ARTIFACT.evmVersion, "shanghai");
  assert.equal(MOCK_TOKEN_ARTIFACT.evmVersion, "shanghai");

  const pfRuntime = scanCancunOpcodes(PAYFLOW_ARTIFACT.deployedBytecode, { stripCborMetadata: true });
  const mockRuntime = scanCancunOpcodes(MOCK_TOKEN_ARTIFACT.deployedBytecode, { stripCborMetadata: true });
  // Initcode embeds constructor + runtime bytecode + trailing CBOR IPFS metadata suffix;
  // strip trailing CBOR metadata so random IPFS hash bytes are not mistaken for opcodes.
  const pfInit = scanCancunOpcodes(PAYFLOW_ARTIFACT.bytecode, { stripCborMetadata: true });
  const mockInit = scanCancunOpcodes(MOCK_TOKEN_ARTIFACT.bytecode, { stripCborMetadata: true });

  assert.equal(pfRuntime.hits.length, 0, `Found Cancun opcodes in AevumPayFlow runtime: ${JSON.stringify(pfRuntime.hits)}`);
  assert.equal(mockRuntime.hits.length, 0, `Found Cancun opcodes in MockTUSD8 runtime: ${JSON.stringify(mockRuntime.hits)}`);
  assert.equal(pfInit.hits.length, 0, `Found Cancun opcodes in AevumPayFlow initcode: ${JSON.stringify(pfInit.hits)}`);
  assert.equal(mockInit.hits.length, 0, `Found Cancun opcodes in MockTUSD8 initcode: ${JSON.stringify(mockInit.hits)}`);

  // EIP-170 contract size limit = 24,576 bytes
  const pfFullDeployedBytes = PAYFLOW_ARTIFACT.deployedBytecode.replace(/^0x/, "").length / 2;
  assert.ok(pfFullDeployedBytes < 24_576, `AevumPayFlow runtime ${pfFullDeployedBytes}B exceeds EIP-170 24,576B limit`);
});

test("13. Gas Benchmarks — Per-function Shanghai EVM execution gas envelope (Chain 44005)", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 50 });
  const benchmarks = {};

  // 1. createInstantInvoice + fundInvoice (INSTANT)
  const txCreateInst = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("bench-inst")), "BENCH-INST-1"],
    MERCHANT
  );
  benchmarks.createInstantInvoice = txCreateInst.gasUsed;
  await token.send("approve", [payflow.address, usd(100)], BUYER);
  const txFundInst = await payflow.send("fundInvoice", [txCreateInst.result], BUYER);
  benchmarks.fundInvoice_instant = txFundInst.gasUsed;

  // 2. createEscrowInvoice (3 milestones) + fundInvoice (ESCROW) + releaseMilestone + releaseAll
  const txCreateEsc = await payflow.send(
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
        memoHash: keccak256(toUtf8Bytes("bench-escrow")),
        referenceText: "BENCH-ESC-1",
      },
    ],
    MERCHANT
  );
  benchmarks.createEscrowInvoice_3ms = txCreateEsc.gasUsed;
  await token.send("approve", [payflow.address, usd(1000)], BUYER);
  const txFundEsc = await payflow.send("fundInvoice", [txCreateEsc.result], BUYER);
  benchmarks.fundInvoice_escrow = txFundEsc.gasUsed;
  const txRel1 = await payflow.send("releaseMilestone", [txCreateEsc.result, 0n], BUYER);
  benchmarks.releaseMilestone = txRel1.gasUsed;
  const txRelAll = await payflow.send("releaseAll", [txCreateEsc.result], BUYER);
  benchmarks.releaseAll_2rem = txRelAll.gasUsed;

  // 3. fundInvoiceWithPermit (EIP-2612)
  const permitSigner = Wallet.createRandom();
  await token.send("mint", [permitSigner.address, usd(100)], OWNER);
  const { result: permitId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, permitSigner.address, usd(100), 0n, keccak256(toUtf8Bytes("bench-permit")), "BENCH-PERMIT"],
    MERCHANT
  );
  const pNonce = await token.call("nonces", [permitSigner.address]);
  const pDeadline = evm.timestamp + 3600n;
  const pSig = Signature.from(
    await permitSigner.signTypedData(
      { name: "tUSD8", version: "2", chainId: AEVUM_CHAIN_ID, verifyingContract: token.address },
      {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      { owner: permitSigner.address, spender: payflow.address, value: usd(100), nonce: pNonce, deadline: pDeadline }
    )
  );
  const txPermit = await payflow.send(
    "fundInvoiceWithPermit",
    [permitId, pDeadline, pSig.v, pSig.r, pSig.s],
    permitSigner.address
  );
  benchmarks.fundInvoiceWithPermit = txPermit.gasUsed;

  // 4. fundInvoiceWithAuthorization (EIP-3009 gasless relay)
  const gaslessSigner = Wallet.createRandom();
  await token.send("mint", [gaslessSigner.address, usd(200)], OWNER);
  const { result: authId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, gaslessSigner.address, usd(200), 0n, keccak256(toUtf8Bytes("bench-3009")), "BENCH-3009"],
    MERCHANT
  );
  const salt = keccak256(toUtf8Bytes("bench-salt"));
  const boundNonce = await payflow.call("computeAuthorizationNonce", [authId, salt]);
  const validAfter = evm.timestamp - 10n;
  const validBefore = evm.timestamp + 3600n;
  const aSig = Signature.from(
    await gaslessSigner.signTypedData(
      { name: "tUSD8", version: "2", chainId: AEVUM_CHAIN_ID, verifyingContract: token.address },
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
      { from: gaslessSigner.address, to: payflow.address, value: usd(200), validAfter, validBefore, nonce: boundNonce }
    )
  );
  const tx3009 = await payflow.send(
    "fundInvoiceWithAuthorization",
    [authId, gaslessSigner.address, validAfter, validBefore, salt, aSig.v, aSig.r, aSig.s],
    STRANGER
  );
  benchmarks.fundInvoiceWithAuthorization_instant = tx3009.gasUsed;

  // 5. cancelInvoice
  const { result: cancelId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, ZERO, usd(50), 0n, keccak256(toUtf8Bytes("bench-cancel")), "BENCH-CANCEL"],
    MERCHANT
  );
  benchmarks.cancelInvoice = (await payflow.send("cancelInvoice", [cancelId], MERCHANT)).gasUsed;

  // 6. refundExpired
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
  benchmarks.refundExpired = (await payflow.send("refundExpired", [expId], BUYER)).gasUsed;

  // 7. raiseDispute + resolveDispute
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
  benchmarks.raiseDispute = (await payflow.send("raiseDispute", [dispId, "Scope mismatch"], MERCHANT)).gasUsed;
  benchmarks.resolveDispute = (await payflow.send("resolveDispute", [dispId, 6000], ARBITER)).gasUsed;

  // 8. merchantRefund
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
  benchmarks.merchantRefund = (await payflow.send("merchantRefund", [mrefId], MERCHANT)).gasUsed;

  if (process.env.PRINT_GAS === "1") {
    console.log("GAS_BENCHMARKS=" + JSON.stringify(benchmarks, (_, v) => (typeof v === "bigint" ? Number(v) : v)));
  }

  // Assert tight Shanghai-EVM execution gas envelopes on every core entrypoint
  assert.ok(benchmarks.createInstantInvoice < 260_000n, `createInstantInvoice=${benchmarks.createInstantInvoice}`);
  assert.ok(benchmarks.createEscrowInvoice_3ms < 520_000n, `createEscrowInvoice_3ms=${benchmarks.createEscrowInvoice_3ms}`);
  assert.ok(benchmarks.fundInvoice_instant < 280_000n, `fundInvoice_instant=${benchmarks.fundInvoice_instant}`);
  assert.ok(benchmarks.fundInvoice_escrow < 220_000n, `fundInvoice_escrow=${benchmarks.fundInvoice_escrow}`);
  assert.ok(benchmarks.fundInvoiceWithPermit < 300_000n, `fundInvoiceWithPermit=${benchmarks.fundInvoiceWithPermit}`);
  assert.ok(benchmarks.fundInvoiceWithAuthorization_instant < 300_000n, `fundInvoiceWithAuthorization=${benchmarks.fundInvoiceWithAuthorization_instant}`);
  assert.ok(benchmarks.releaseMilestone < 160_000n, `releaseMilestone=${benchmarks.releaseMilestone}`);
  assert.ok(benchmarks.releaseAll_2rem < 200_000n, `releaseAll_2rem=${benchmarks.releaseAll_2rem}`);
  assert.ok(benchmarks.refundExpired < 120_000n, `refundExpired=${benchmarks.refundExpired}`);
  assert.ok(benchmarks.merchantRefund < 120_000n, `merchantRefund=${benchmarks.merchantRefund}`);
  assert.ok(benchmarks.cancelInvoice < 65_000n, `cancelInvoice=${benchmarks.cancelInvoice}`);
  assert.ok(benchmarks.raiseDispute < 75_000n, `raiseDispute=${benchmarks.raiseDispute}`);
  assert.ok(benchmarks.resolveDispute < 160_000n, `resolveDispute=${benchmarks.resolveDispute}`);
});

test("14. Stateful Fuzzing & Formal Invariants — 120 Deterministic Randomized Runs (Zero Dust, Non-Custodial, Fee Snapshot)", async () => {
  const report = await runStatefulFuzzCampaign({
    payflowArtifact: PAYFLOW_ARTIFACT,
    mockTokenArtifact: MOCK_TOKEN_ARTIFACT,
    seed: FUZZ_SEED,
    numRuns: 120,
  });

  assert.equal(report.deterministic, true);
  assert.equal(report.total_fuzz_runs, 120);
  assert.equal(report.failures, 0);
  assert.equal(report.final_contract_dust_wei, "0");
  assert.ok(report.total_evm_transactions >= 350, `Expected >=350 txns, got ${report.total_evm_transactions}`);
  assert.ok(report.total_invariant_assertions >= 5_000, `Expected >=5000 invariant checks, got ${report.total_invariant_assertions}`);
  assert.ok(report.scenario_counts.instant_invoices >= 15);
  assert.ok(report.scenario_counts.escrow_invoices >= 60);
  assert.ok(report.scenario_counts.funded_eip2612_permit >= 15);
  assert.ok(report.scenario_counts.funded_eip3009_gasless >= 15);
  assert.ok(report.scenario_counts.partial_milestone_releases >= 20);
  assert.ok(report.scenario_counts.disputes_resolved >= 5);
  assert.ok(report.scenario_counts.timeout_refunds >= 5);
  assert.ok(report.scenario_counts.cancellations >= 5);
  assert.ok(report.scenario_counts.fee_config_mutations >= 10);
  assert.ok(report.scenario_counts.owner_custody_probes >= 5);
  assert.ok(report.scenario_counts.eip3009_hijack_probes >= 15);
  assert.ok(report.scenario_counts.micro_1wei_invoices >= 3);
  assert.ok(report.scenario_counts.max_10_milestone_escrows >= 5);
});

test("15. OWASP SC05 Deep Reentrancy Matrix — Payout, Refund, Dispute, Permit & EIP-3009 Callbacks Blocked", async () => {
  const adversarial = compileInlineSolidity(
    "DeepReentrancyTokens.sol",
    `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IPayFlowReenter {
    function fundInvoice(uint256 id) external;
    function releaseMilestone(uint256 id, uint256 idx) external;
    function releaseAll(uint256 id) external;
    function refundExpired(uint256 id) external;
    function resolveDispute(uint256 id, uint16 payeeBps) external;
}

contract MultiVectorReentrantToken {
    mapping(address => uint256) public balanceOf;
    address public target;
    uint256 public attackId;
    uint8 public mode; // 1=releaseMilestone, 2=releaseAll, 3=refundExpired, 4=resolveDispute, 5=permit->fund, 6=eip3009->fund
    bool public armed;
    bool public reenterReverted;

    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }

    function arm(address _target, uint256 _id, uint8 _mode) external {
        target = _target;
        attackId = _id;
        mode = _mode;
        armed = true;
        reenterReverted = false;
    }

    function _attemptReenter() internal {
        if (!armed) return;
        armed = false;
        if (mode == 1) {
            IPayFlowReenter(target).releaseMilestone(attackId, 1);
        } else if (mode == 2) {
            IPayFlowReenter(target).releaseAll(attackId);
        } else if (mode == 3) {
            IPayFlowReenter(target).refundExpired(attackId);
        } else if (mode == 4) {
            IPayFlowReenter(target).resolveDispute(attackId, 5000);
        } else if (mode == 5 || mode == 6) {
            IPayFlowReenter(target).fundInvoice(attackId);
        }
    }

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
        return true;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        if (armed && mode >= 1 && mode <= 4) {
            _attemptReenter();
        }
        return true;
    }

    function permit(address, address, uint256, uint256, uint8, bytes32, bytes32) external {
        if (armed && mode == 5) {
            _attemptReenter();
        }
    }

    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256,
        uint256,
        bytes32,
        uint8,
        bytes32,
        bytes32
    ) external {
        balanceOf[from] -= value;
        balanceOf[to] += value;
        if (armed && mode == 6) {
            _attemptReenter();
        }
    }
}
`
  );

  // (a) Reentrancy on releaseMilestone transfer callback -> blocked by nonReentrant
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const tok = await evm.deploy(adversarial.MultiVectorReentrantToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [tok.address, TREASURY, 50], OWNER);
    await tok.send("mint", [BUYER, usd(1000)], OWNER);
    const { result: id } = await pf.send(
      "createEscrowInvoice",
      [
        {
          payee: MERCHANT,
          expectedPayer: BUYER,
          milestoneAmounts: [usd(100), usd(100)],
          milestoneTitles: ["M1", "M2"],
          payDeadline: 0n,
          escrowDuration: 3600n,
          arbiter: ARBITER,
          customFeeRecipient: ZERO,
          customFeeBps: 0,
          memoHash: keccak256(toUtf8Bytes("reenter-rel")),
          referenceText: "REENTER-REL",
        },
      ],
      MERCHANT
    );
    await pf.send("fundInvoice", [id], BUYER);
    await tok.send("arm", [pf.address, id, 1], OWNER);
    await assert.rejects(
      () => pf.send("releaseMilestone", [id, 0n], BUYER),
      (err) => err.revertReason === "TokenTransferFailed"
    );
    // Also test reenter into releaseAll
    await tok.send("arm", [pf.address, id, 2], OWNER);
    await assert.rejects(
      () => pf.send("releaseMilestone", [id, 0n], BUYER),
      (err) => err.revertReason === "TokenTransferFailed"
    );
    assert.equal(await tok.call("balanceOf", [pf.address]), usd(200));
  }

  // (b) Reentrancy on refundExpired transfer callback -> blocked
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const tok = await evm.deploy(adversarial.MultiVectorReentrantToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [tok.address, ZERO, 0], OWNER);
    await tok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id } = await pf.send(
      "createEscrowInvoice",
      [
        {
          payee: MERCHANT,
          expectedPayer: BUYER,
          milestoneAmounts: [usd(100)],
          milestoneTitles: ["M1"],
          payDeadline: 0n,
          escrowDuration: 60n,
          arbiter: ZERO,
          customFeeRecipient: ZERO,
          customFeeBps: 0,
          memoHash: keccak256(toUtf8Bytes("reenter-ref")),
          referenceText: "REENTER-REF",
        },
      ],
      MERCHANT
    );
    await pf.send("fundInvoice", [id], BUYER);
    evm.advanceTime(61n);
    await tok.send("arm", [pf.address, id, 3], OWNER);
    await assert.rejects(
      () => pf.send("refundExpired", [id], BUYER),
      (err) => err.revertReason === "TokenTransferFailed"
    );
    assert.equal(await tok.call("balanceOf", [pf.address]), usd(100));
  }

  // (c) Reentrancy on resolveDispute transfer callback -> blocked
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const tok = await evm.deploy(adversarial.MultiVectorReentrantToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [tok.address, TREASURY, 100], OWNER);
    await tok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id } = await pf.send(
      "createEscrowInvoice",
      [
        {
          payee: MERCHANT,
          expectedPayer: BUYER,
          milestoneAmounts: [usd(100)],
          milestoneTitles: ["M1"],
          payDeadline: 0n,
          escrowDuration: 3600n,
          arbiter: ARBITER,
          customFeeRecipient: ZERO,
          customFeeBps: 0,
          memoHash: keccak256(toUtf8Bytes("reenter-disp")),
          referenceText: "REENTER-DISP",
        },
      ],
      MERCHANT
    );
    await pf.send("fundInvoice", [id], BUYER);
    await pf.send("raiseDispute", [id, "conflict"], BUYER);
    await tok.send("arm", [pf.address, id, 4], OWNER);
    await assert.rejects(
      () => pf.send("resolveDispute", [id, 5000], ARBITER),
      (err) => err.revertReason === "TokenTransferFailed"
    );
    assert.equal(await tok.call("balanceOf", [pf.address]), usd(100));
  }

  // (d) Reentrancy on fundInvoiceWithPermit (permit callback) -> ReentrancyDetected
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const tok = await evm.deploy(adversarial.MultiVectorReentrantToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [tok.address, ZERO, 0], OWNER);
    await tok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id1 } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("p1")), "P1"],
      MERCHANT
    );
    const { result: id2 } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("p2")), "P2"],
      MERCHANT
    );
    await tok.send("arm", [pf.address, id2, 5], OWNER);
    await assert.rejects(
      () => pf.send("fundInvoiceWithPermit", [id1, evm.timestamp + 3600n, 27, keccak256(toUtf8Bytes("r")), keccak256(toUtf8Bytes("s"))], BUYER),
      (err) => err.revertReason === "ReentrancyDetected"
    );
  }

  // (e) Reentrancy on fundInvoiceWithAuthorization (EIP-3009 callback) -> ReentrancyDetected
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const tok = await evm.deploy(adversarial.MultiVectorReentrantToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [tok.address, ZERO, 0], OWNER);
    await tok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id1 } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("a1")), "A1"],
      MERCHANT
    );
    const { result: id2 } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("a2")), "A2"],
      MERCHANT
    );
    await tok.send("arm", [pf.address, id2, 6], OWNER);
    await assert.rejects(
      () =>
        pf.send(
          "fundInvoiceWithAuthorization",
          [id1, BUYER, 0n, evm.timestamp + 3600n, keccak256(toUtf8Bytes("salt")), 27, keccak256(toUtf8Bytes("r")), keccak256(toUtf8Bytes("s"))],
          STRANGER
        ),
      (err) => err.revertReason === "ReentrancyDetected"
    );
  }
});

test("16. OWASP SC04 Adversarial ERC-20 Suite — Fee-on-Transfer EIP-3009, False-Return Rejection & Direct Transfer Solvency", async () => {
  const adversarial = compileInlineSolidity(
    "AdversarialSC04Tokens.sol",
    `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract FeeOnTransfer3009Token {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256,
        uint256,
        bytes32,
        uint8,
        bytes32,
        bytes32
    ) external {
        uint256 tax = value / 100 + 1;
        balanceOf[from] -= value;
        balanceOf[to] += (value - tax);
    }
    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}

contract FalseReturnToken {
    mapping(address => uint256) public balanceOf;
    bool public failTransfer;
    function mint(address to, uint256 amt) external { balanceOf[to] += amt; }
    function setFailTransfer(bool v) external { failTransfer = v; }
    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        if (!failTransfer) {
            balanceOf[from] -= amt;
            balanceOf[to] += amt;
            return true;
        }
        return false;
    }
    function transfer(address to, uint256 amt) external returns (bool) {
        if (failTransfer) return false;
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}
`
  );

  // (a) Fee-on-transfer underfunding on EIP-3009 receiveWithAuthorization MUST revert UnexpectedTransferAmount
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const fot3009 = await evm.deploy(adversarial.FeeOnTransfer3009Token, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [fot3009.address, ZERO, 0], OWNER);
    await fot3009.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id } = await pf.send(
      "createInstantInvoice",
      [MERCHANT, ZERO, usd(100), 0n, keccak256(toUtf8Bytes("fot3009")), "FOT-3009"],
      MERCHANT
    );
    await assert.rejects(
      () =>
        pf.send(
          "fundInvoiceWithAuthorization",
          [id, BUYER, 0n, evm.timestamp + 3600n, keccak256(toUtf8Bytes("s")), 27, keccak256(toUtf8Bytes("r")), keccak256(toUtf8Bytes("s2"))],
          STRANGER
        ),
      (err) => err.revertReason.startsWith("UnexpectedTransferAmount")
    );
  }

  // (b) False-returning transferFrom AND false-returning transfer MUST revert TokenTransferFailed
  {
    const evm = await LocalEvm.create(1_765_000_000n, Number(AEVUM_CHAIN_ID));
    const falseTok = await evm.deploy(adversarial.FalseReturnToken, [], OWNER);
    const pf = await evm.deploy(PAYFLOW_ARTIFACT, [falseTok.address, ZERO, 0], OWNER);
    await falseTok.send("mint", [BUYER, usd(500)], OWNER);
    const { result: id } = await pf.send(
      "createEscrowInvoice",
      [
        {
          payee: MERCHANT,
          expectedPayer: BUYER,
          milestoneAmounts: [usd(100)],
          milestoneTitles: ["M1"],
          payDeadline: 0n,
          escrowDuration: 3600n,
          arbiter: ZERO,
          customFeeRecipient: ZERO,
          customFeeBps: 0,
          memoHash: keccak256(toUtf8Bytes("false-ret")),
          referenceText: "FALSE-RET",
        },
      ],
      MERCHANT
    );

    await falseTok.send("setFailTransfer", [true], OWNER);
    await assert.rejects(
      () => pf.send("fundInvoice", [id], BUYER),
      (err) => err.revertReason === "TokenTransferFailed"
    );

    await falseTok.send("setFailTransfer", [false], OWNER);
    await pf.send("fundInvoice", [id], BUYER);

    await falseTok.send("setFailTransfer", [true], OWNER);
    await assert.rejects(
      () => pf.send("releaseMilestone", [id, 0n], BUYER),
      (err) => err.revertReason === "TokenTransferFailed"
    );
  }

  // (c) Accidental direct token.transfer(payflow, x) never corrupts escrow accounting or solvency
  {
    const { token, payflow } = await setupFixture({ feeBps: 50 });
    await token.send("transfer", [payflow.address, usd(77)], BUYER);
    const { result: id } = await payflow.send(
      "createEscrowInvoice",
      [
        {
          payee: MERCHANT,
          expectedPayer: BUYER,
          milestoneAmounts: [usd(100)],
          milestoneTitles: ["M1"],
          payDeadline: 0n,
          escrowDuration: 3600n,
          arbiter: ZERO,
          customFeeRecipient: ZERO,
          customFeeBps: 0,
          memoHash: keccak256(toUtf8Bytes("accidental")),
          referenceText: "ACCIDENTAL",
        },
      ],
      MERCHANT
    );
    await token.send("approve", [payflow.address, usd(100)], BUYER);
    await payflow.send("fundInvoice", [id], BUYER);
    const statsBefore = await payflow.call("getProtocolStats");
    assert.equal(statsBefore.activeEscrowBalance, usd(100));
    assert.equal(await token.call("balanceOf", [payflow.address]), usd(177));
    await payflow.send("releaseMilestone", [id, 0n], BUYER);
    const statsAfter = await payflow.call("getProtocolStats");
    assert.equal(statsAfter.activeEscrowBalance, 0n);
    assert.equal(await token.call("balanceOf", [payflow.address]), usd(77));
  }
});

test("17. EIP-3009 Deep Domain Binding, Nonce Replay & Validity Window Boundary Audit", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 50 });
  const signer = new Wallet(keccak256(toUtf8Bytes("aevum-eip3009-audit-signer")));
  const amt = usd(150);
  await token.send("mint", [signer.address, usd(1000)], OWNER);

  const { result: id } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, signer.address, amt, 0n, keccak256(toUtf8Bytes("3009-deep")), "INV-3009-DEEP"],
    MERCHANT
  );

  const salt = keccak256(toUtf8Bytes("deep-salt-1"));
  const boundNonce = await payflow.call("computeAuthorizationNonce", [id, salt]);
  const validAfter = evm.timestamp + 100n;
  const validBefore = evm.timestamp + 500n;

  const signWithDomain = async (domainOverrides = {}, msgOverrides = {}) => {
    const hex = await signer.signTypedData(
      {
        name: "tUSD8",
        version: "2",
        chainId: AEVUM_CHAIN_ID,
        verifyingContract: token.address,
        ...domainOverrides,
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
        from: signer.address,
        to: payflow.address,
        value: amt,
        validAfter,
        validBefore,
        nonce: boundNonce,
        ...msgOverrides,
      }
    );
    return Signature.from(hex);
  };

  // (a) from == ZERO reverts ZeroAddress
  const goodSig = await signWithDomain();
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, ZERO, validAfter, validBefore, salt, goodSig.v, goodSig.r, goodSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "ZeroAddress"
  );

  // (b) Before validAfter (and exact boundary timestamp == validAfter) -> AuthorizationNotYetValid
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, goodSig.v, goodSig.r, goodSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "AuthorizationNotYetValid"
  );
  evm.advanceTime(100n); // now timestamp == validAfter
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, goodSig.v, goodSig.r, goodSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "AuthorizationNotYetValid"
  );

  // Advance 1s into valid window (validAfter < timestamp < validBefore)
  evm.advanceTime(1n);

  // (c) Wrong EIP-712 chainId (e.g. Ethereum mainnet 1n instead of Aevum 44005n) -> InvalidSignature
  const wrongChainSig = await signWithDomain({ chainId: 1n });
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, wrongChainSig.v, wrongChainSig.r, wrongChainSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "InvalidSignature"
  );

  // (d) Wrong EIP-712 version ("1" instead of Aevum tUSD8 "2") -> InvalidSignature
  const wrongVersionSig = await signWithDomain({ version: "1" });
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, wrongVersionSig.v, wrongVersionSig.r, wrongVersionSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "InvalidSignature"
  );

  // (e) Wrong verifyingContract -> InvalidSignature
  const wrongContractSig = await signWithDomain({ verifyingContract: payflow.address });
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, wrongContractSig.v, wrongContractSig.r, wrongContractSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "InvalidSignature"
  );

  // (f) Mutated userSalt -> recomputes different boundNonce -> InvalidSignature
  const wrongSalt = keccak256(toUtf8Bytes("mutated-salt"));
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, wrongSalt, goodSig.v, goodSig.r, goodSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "InvalidSignature"
  );

  // (g) Valid signature succeeds inside window, and replay MUST revert
  await payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, goodSig.v, goodSig.r, goodSig.s], STRANGER, [token.iface]);
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [id, signer.address, validAfter, validBefore, salt, goodSig.v, goodSig.r, goodSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason.startsWith("InvalidStatus")
  );
  assert.equal(await token.call("authorizationState", [signer.address, boundNonce]), true);

  // (h) Exact validBefore boundary (timestamp == validBefore) -> AuthorizationExpired
  const { result: idExp } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, signer.address, amt, 0n, keccak256(toUtf8Bytes("3009-exp")), "INV-3009-EXP"],
    MERCHANT
  );
  const expSalt = keccak256(toUtf8Bytes("exp-salt"));
  const expNonce = await payflow.call("computeAuthorizationNonce", [idExp, expSalt]);
  const expValidAfter = evm.timestamp - 10n;
  const expValidBefore = evm.timestamp + 200n;
  const expSig = await signWithDomain({}, { validAfter: expValidAfter, validBefore: expValidBefore, nonce: expNonce });
  evm.advanceTime(200n); // exact timestamp == expValidBefore
  await assert.rejects(
    () => payflow.send("fundInvoiceWithAuthorization", [idExp, signer.address, expValidAfter, expValidBefore, expSalt, expSig.v, expSig.r, expSig.s], STRANGER, [token.iface]),
    (err) => err.revertReason === "AuthorizationExpired"
  );
});

test("18. EIP-2612 Permit Domain Binding, Exact Deadline Boundary, Replay & Front-Run Recovery", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 0 });
  const signer = new Wallet(keccak256(toUtf8Bytes("aevum-eip2612-audit-signer")));
  const amt = usd(100);
  await token.send("mint", [signer.address, usd(500)], OWNER);

  const makePermitSig = async (nonce, deadline, domainOverrides = {}, msgOverrides = {}) => {
    const hex = await signer.signTypedData(
      {
        name: "tUSD8",
        version: "2",
        chainId: AEVUM_CHAIN_ID,
        verifyingContract: token.address,
        ...domainOverrides,
      },
      {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      {
        owner: signer.address,
        spender: payflow.address,
        value: amt,
        nonce,
        deadline,
        ...msgOverrides,
      }
    );
    return Signature.from(hex);
  };

  const { result: id1 } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, signer.address, amt, 0n, keccak256(toUtf8Bytes("p-domain")), "INV-P-DOM"],
    MERCHANT
  );

  const nonce0 = await token.call("nonces", [signer.address]);
  const deadline1 = evm.timestamp + 600n;

  // Wrong chainId / version / verifyingContract / spender / value -> InvalidSignature
  for (const [dOv, mOv] of [
    [{ chainId: 1n }, {}],
    [{ version: "1" }, {}],
    [{ verifyingContract: payflow.address }, {}],
    [{}, { spender: STRANGER }],
    [{}, { value: amt + 1n }],
  ]) {
    const badSig = await makePermitSig(nonce0, deadline1, dOv, mOv);
    await assert.rejects(
      () => payflow.send("fundInvoiceWithPermit", [id1, deadline1, badSig.v, badSig.r, badSig.s], signer.address, [token.iface]),
      (err) => err.revertReason === "InvalidSignature"
    );
  }

  // Exact boundary: block.timestamp == deadline SUCCEEDS
  const exactSig = await makePermitSig(nonce0, deadline1);
  evm.advanceTime(600n); // exact timestamp == deadline1
  await payflow.send("fundInvoiceWithPermit", [id1, deadline1, exactSig.v, exactSig.r, exactSig.s], signer.address, [token.iface]);
  assert.equal(await token.call("balanceOf", [MERCHANT]), amt);

  // Replay of nonce0 OR expired deadline (timestamp == deadline + 1) -> reverts
  const { result: id2 } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, signer.address, amt, 0n, keccak256(toUtf8Bytes("p-exp")), "INV-P-EXP"],
    MERCHANT
  );
  await assert.rejects(
    () => payflow.send("fundInvoiceWithPermit", [id2, deadline1, exactSig.v, exactSig.r, exactSig.s], signer.address, [token.iface]),
    (err) => err.revertReason === "InvalidSignature"
  );

  const nonce1 = await token.call("nonces", [signer.address]);
  const deadline2 = evm.timestamp + 100n;
  const expSig = await makePermitSig(nonce1, deadline2);
  evm.advanceTime(101n); // 1 second past deadline2
  await assert.rejects(
    () => payflow.send("fundInvoiceWithPermit", [id2, deadline2, expSig.v, expSig.r, expSig.s], signer.address, [token.iface]),
    (err) => err.revertReason === "PermitExpired"
  );

  // Permit front-running recovery: attacker submits permit() first on token -> fundInvoiceWithPermit reverts,
  // but allowance is set so buyer's fallback fundInvoice() succeeds cleanly with ZERO fund loss!
  const deadline3 = evm.timestamp + 600n;
  const frontRunSig = await makePermitSig(nonce1, deadline3);
  await token.send("permit", [signer.address, payflow.address, amt, deadline3, frontRunSig.v, frontRunSig.r, frontRunSig.s], STRANGER);
  await assert.rejects(
    () => payflow.send("fundInvoiceWithPermit", [id2, deadline3, frontRunSig.v, frontRunSig.r, frontRunSig.s], signer.address, [token.iface]),
    (err) => err.revertReason === "InvalidSignature"
  );
  await payflow.send("fundInvoice", [id2], signer.address, [token.iface]);
  assert.equal(await token.call("balanceOf", [MERCHANT]), amt * 2n);
});

test("19. Extreme Edge Cases — 1 wei Micro-Invoices, Max 10 Milestones, Exact payDeadline/escrowExpiry & $1B Whale Math", async () => {
  const { evm, token, payflow } = await setupFixture({ feeBps: 500 }); // Max 5.00% fee

  // (a) 1 wei micro-invoice (0.000001 tUSD8) instant settlement at 500 bps -> 0 fee, 1 wei to merchant, 0 dust
  const { result: microInstId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, BUYER, 1n, 0n, keccak256(toUtf8Bytes("micro-1wei")), "MICRO-1WEI"],
    MERCHANT
  );
  await token.send("approve", [payflow.address, 1n], BUYER);
  await payflow.send("fundInvoice", [microInstId], BUYER);
  assert.equal(await token.call("balanceOf", [MERCHANT]), 1n);
  assert.equal(await token.call("balanceOf", [TREASURY]), 0n);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);

  // (b) 1 wei escrow dispute split across extreme bps boundaries (0, 1, 5000, 9999, 10000) -> ZERO dust every time
  for (const bps of [0, 1, 5000, 9999, 10_000]) {
    const { result: microDispId } = await payflow.send(
      "createEscrowInvoice",
      [
        {
          payee: MERCHANT,
          expectedPayer: BUYER,
          milestoneAmounts: [1n],
          milestoneTitles: ["1 wei"],
          payDeadline: 0n,
          escrowDuration: 60n,
          arbiter: ARBITER,
          customFeeRecipient: TREASURY,
          customFeeBps: 500,
          memoHash: keccak256(toUtf8Bytes(`micro-disp-${bps}`)),
          referenceText: `MICRO-DISP-${bps}`,
        },
      ],
      MERCHANT
    );
    await token.send("approve", [payflow.address, 1n], BUYER);
    await payflow.send("fundInvoice", [microDispId], BUYER);
    await payflow.send("raiseDispute", [microDispId, "1 wei test"], BUYER);
    await payflow.send("resolveDispute", [microDispId, bps], ARBITER);
    const inv = await payflow.call("getInvoice", [microDispId]);
    assert.equal(inv.releasedAmount + inv.refundedAmount, 1n);
    assert.equal(await token.call("balanceOf", [payflow.address]), 0n);
  }

  // (c) Max 10 milestones boundary: 0, 11, mismatched length, and 0-amount milestone MUST revert; 10 milestones SUCCEEDS
  await assert.rejects(
    () =>
      payflow.send(
        "createEscrowInvoice",
        [
          {
            payee: MERCHANT,
            expectedPayer: BUYER,
            milestoneAmounts: [],
            milestoneTitles: [],
            payDeadline: 0n,
            escrowDuration: 3600n,
            arbiter: ZERO,
            customFeeRecipient: ZERO,
            customFeeBps: 0,
            memoHash: keccak256(toUtf8Bytes("0ms")),
            referenceText: "0MS",
          },
        ],
        MERCHANT
      ),
    (err) => err.revertReason === "InvalidMilestones"
  );
  await assert.rejects(
    () =>
      payflow.send(
        "createEscrowInvoice",
        [
          {
            payee: MERCHANT,
            expectedPayer: BUYER,
            milestoneAmounts: Array.from({ length: 11 }, () => 1n),
            milestoneTitles: Array.from({ length: 11 }, (_, i) => `M${i + 1}`),
            payDeadline: 0n,
            escrowDuration: 3600n,
            arbiter: ZERO,
            customFeeRecipient: ZERO,
            customFeeBps: 0,
            memoHash: keccak256(toUtf8Bytes("11ms")),
            referenceText: "11MS",
          },
        ],
        MERCHANT
      ),
    (err) => err.revertReason === "InvalidMilestones"
  );
  await assert.rejects(
    () =>
      payflow.send(
        "createEscrowInvoice",
        [
          {
            payee: MERCHANT,
            expectedPayer: BUYER,
            milestoneAmounts: [1n, 2n],
            milestoneTitles: ["Only one title"],
            payDeadline: 0n,
            escrowDuration: 3600n,
            arbiter: ZERO,
            customFeeRecipient: ZERO,
            customFeeBps: 0,
            memoHash: keccak256(toUtf8Bytes("mismatch")),
            referenceText: "MISMATCH",
          },
        ],
        MERCHANT
      ),
    (err) => err.revertReason === "InvalidMilestones"
  );
  await assert.rejects(
    () =>
      payflow.send(
        "createEscrowInvoice",
        [
          {
            payee: MERCHANT,
            expectedPayer: BUYER,
            milestoneAmounts: [100n, 0n],
            milestoneTitles: ["M1", "Zero"],
            payDeadline: 0n,
            escrowDuration: 3600n,
            arbiter: ZERO,
            customFeeRecipient: ZERO,
            customFeeBps: 0,
            memoHash: keccak256(toUtf8Bytes("zero-amt")),
            referenceText: "ZERO-AMT",
          },
        ],
        MERCHANT
      ),
    (err) => err.revertReason === "InvalidAmount"
  );

  const tenMicroAmounts = [1n, 2n, 3n, 19n, 20n, 21n, 99n, 100n, 997n, 10_007n];
  const tenTotal = tenMicroAmounts.reduce((a, b) => a + b, 0n);
  const { result: max10Id } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: tenMicroAmounts,
        milestoneTitles: tenMicroAmounts.map((_, i) => `M${i + 1}`),
        payDeadline: 0n,
        escrowDuration: 365n * 86400n, // Exact MAX_ESCROW_DURATION boundary
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("max-10ms")),
        referenceText: "MAX-10MS",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, tenTotal], BUYER);
  await payflow.send("fundInvoice", [max10Id], BUYER);
  // Release out-of-order: index 9, 0, 5, then releaseAll remaining 7
  await payflow.send("releaseMilestone", [max10Id, 9n], BUYER);
  await payflow.send("releaseMilestone", [max10Id, 0n], BUYER);
  await payflow.send("releaseMilestone", [max10Id, 5n], BUYER);
  await payflow.send("releaseAll", [max10Id], BUYER);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);
  const inv10 = await payflow.call("getInvoice", [max10Id]);
  assert.equal(inv10.releasedAmount, tenTotal);
  assert.equal(inv10.status, 2n);

  // (d) Exact payDeadline boundary: timestamp == payDeadline SUCCEEDS, timestamp == payDeadline + 1 REVERTS
  await assert.rejects(
    () => payflow.send("createInstantInvoice", [MERCHANT, BUYER, usd(10), evm.timestamp, keccak256(toUtf8Bytes("bad-dl")), "BAD-DL"], MERCHANT),
    (err) => err.revertReason === "InvalidDeadline"
  );
  const exactDeadline = evm.timestamp + 100n;
  const { result: dlOkId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, BUYER, usd(10), exactDeadline, keccak256(toUtf8Bytes("dl-ok")), "DL-OK"],
    MERCHANT
  );
  const { result: dlFailId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, BUYER, usd(10), exactDeadline, keccak256(toUtf8Bytes("dl-fail")), "DL-FAIL"],
    MERCHANT
  );
  evm.advanceTime(100n); // exact timestamp == exactDeadline -> MUST SUCCEED
  await token.send("approve", [payflow.address, usd(20)], BUYER);
  await payflow.send("fundInvoice", [dlOkId], BUYER);
  evm.advanceTime(1n); // timestamp == exactDeadline + 1 -> MUST REVERT
  await assert.rejects(
    () => payflow.send("fundInvoice", [dlFailId], BUYER),
    (err) => err.revertReason === "PaymentDeadlineExpired"
  );

  // (e) Exact escrowExpiry boundary: duration 0 & 365d+1 revert; refund at expiry-1 reverts; refund at exact expiry SUCCEEDS
  for (const badDur of [0n, 365n * 86400n + 1n]) {
    await assert.rejects(
      () =>
        payflow.send(
          "createEscrowInvoice",
          [
            {
              payee: MERCHANT,
              expectedPayer: BUYER,
              milestoneAmounts: [usd(10)],
              milestoneTitles: ["M1"],
              payDeadline: 0n,
              escrowDuration: badDur,
              arbiter: ZERO,
              customFeeRecipient: ZERO,
              customFeeBps: 0,
              memoHash: keccak256(toUtf8Bytes("bad-dur")),
              referenceText: "BAD-DUR",
            },
          ],
          MERCHANT
        ),
      (err) => err.revertReason === "InvalidDeadline"
    );
  }
  const { result: expBoundId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(50)],
        milestoneTitles: ["Boundary"],
        payDeadline: 0n,
        escrowDuration: 500n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("exp-bound")),
        referenceText: "EXP-BOUND",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, usd(50)], BUYER);
  await payflow.send("fundInvoice", [expBoundId], BUYER);
  evm.advanceTime(499n); // exact escrowExpiry - 1 -> MUST REVERT
  await assert.rejects(
    () => payflow.send("refundExpired", [expBoundId], BUYER),
    (err) => err.revertReason === "EscrowNotExpired"
  );
  evm.advanceTime(1n); // exact escrowExpiry -> MUST SUCCEED
  await payflow.send("refundExpired", [expBoundId], BUYER);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);

  // (f) Whale $1B tUSD8 + prime amount arithmetic at 500 bps -> zero overflow, zero dust
  const whalePrime = 999_999_999_999_989n; // ~$999.999M tUSD8 (6 decimals)
  await token.send("mint", [BUYER, whalePrime], OWNER);
  await token.send("approve", [payflow.address, whalePrime], BUYER);
  const { result: whaleId } = await payflow.send(
    "createInstantInvoice",
    [MERCHANT, BUYER, whalePrime, 0n, keccak256(toUtf8Bytes("whale")), "WHALE-1B"],
    MERCHANT
  );
  const mBefore = await token.call("balanceOf", [MERCHANT]);
  const tBefore = await token.call("balanceOf", [TREASURY]);
  await payflow.send("fundInvoice", [whaleId], BUYER);
  const mDelta = (await token.call("balanceOf", [MERCHANT])) - mBefore;
  const tDelta = (await token.call("balanceOf", [TREASURY])) - tBefore;
  assert.equal(mDelta + tDelta, whalePrime);
  assert.equal(await token.call("balanceOf", [payflow.address]), 0n);
});

test("20. OWASP SC01 Non-Custodial Access Control & Governance Boundary Matrix", async () => {
  const { token, payflow } = await setupFixture({ feeBps: 50 });

  // Non-owner cannot mutate governance
  await assert.rejects(
    () => payflow.send("setDefaultFeeConfig", [TREASURY, 100], STRANGER),
    (err) => err.revertReason === "Unauthorized"
  );
  await assert.rejects(
    () => payflow.send("transferOwnership", [STRANGER], STRANGER),
    (err) => err.revertReason === "Unauthorized"
  );

  // Owner cannot transfer ownership to ZERO or set invalid fee configs
  await assert.rejects(
    () => payflow.send("transferOwnership", [ZERO], OWNER),
    (err) => err.revertReason === "ZeroAddress"
  );
  await assert.rejects(
    () => payflow.send("setDefaultFeeConfig", [ZERO, 1], OWNER),
    (err) => err.revertReason === "InvalidFeeConfig"
  );
  await assert.rejects(
    () => payflow.send("setDefaultFeeConfig", [TREASURY, 501], OWNER),
    (err) => err.revertReason === "InvalidFeeConfig"
  );

  // Non-existent invoice reverts InvoiceNotFound
  await assert.rejects(
    () => payflow.call("getInvoice", [9999n]),
    (err) => err.revertReason === "InvoiceNotFound"
  );

  // Open escrow where arbiter tries to fund as payer MUST revert InvalidArbiter
  const { result: arbEscId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: ZERO,
        milestoneAmounts: [usd(100)],
        milestoneTitles: ["M1"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ARBITER,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("arb-self")),
        referenceText: "ARB-SELF",
      },
    ],
    MERCHANT
  );
  await token.send("mint", [ARBITER, usd(100)], OWNER);
  await token.send("approve", [payflow.address, usd(100)], ARBITER);
  await assert.rejects(
    () => payflow.send("fundInvoice", [arbEscId], ARBITER),
    (err) => err.revertReason === "InvalidArbiter"
  );

  // Fund validly as BUYER, then verify OWNER has zero custody power and invalid dispute bps reverts
  await token.send("approve", [payflow.address, usd(100)], BUYER);
  await payflow.send("fundInvoice", [arbEscId], BUYER);
  await assert.rejects(() => payflow.send("releaseMilestone", [arbEscId, 0n], OWNER), (err) => err.revertReason === "Unauthorized");
  await assert.rejects(() => payflow.send("releaseAll", [arbEscId], OWNER), (err) => err.revertReason === "Unauthorized");
  await assert.rejects(() => payflow.send("refundExpired", [arbEscId], OWNER), (err) => err.revertReason === "Unauthorized");
  await assert.rejects(() => payflow.send("merchantRefund", [arbEscId], OWNER), (err) => err.revertReason === "Unauthorized");
  await assert.rejects(() => payflow.send("raiseDispute", [arbEscId, "owner"], OWNER), (err) => err.revertReason === "Unauthorized");

  await payflow.send("raiseDispute", [arbEscId, "valid"], BUYER);
  await assert.rejects(
    () => payflow.send("resolveDispute", [arbEscId, 10_001], ARBITER),
    (err) => err.revertReason === "InvalidBps"
  );

  // Escrow without arbiter cannot raise dispute
  const { result: noArbId } = await payflow.send(
    "createEscrowInvoice",
    [
      {
        payee: MERCHANT,
        expectedPayer: BUYER,
        milestoneAmounts: [usd(50)],
        milestoneTitles: ["Trustless"],
        payDeadline: 0n,
        escrowDuration: 3600n,
        arbiter: ZERO,
        customFeeRecipient: ZERO,
        customFeeBps: 0,
        memoHash: keccak256(toUtf8Bytes("no-arb")),
        referenceText: "NO-ARB",
      },
    ],
    MERCHANT
  );
  await token.send("approve", [payflow.address, usd(50)], BUYER);
  await payflow.send("fundInvoice", [noArbId], BUYER);
  await assert.rejects(
    () => payflow.send("raiseDispute", [noArbId, "no arbiter"], BUYER),
    (err) => err.revertReason === "NoArbiterConfigured"
  );
});

test("21. Full 20-Entrypoint Shanghai EVM Gas & EIP-170/EIP-3860 Bytecode Audit Consistency", async () => {
  const bytecodeAudit = auditShanghaiBytecode(PAYFLOW_ARTIFACT, MOCK_TOKEN_ARTIFACT);
  assert.equal(bytecodeAudit.shanghai_evm_compliant, true);
  assert.equal(bytecodeAudit.contracts.AevumPayFlow.cancun_opcode_hits_initcode, 0);
  assert.equal(bytecodeAudit.contracts.AevumPayFlow.cancun_opcode_hits_runtime, 0);
  assert.equal(bytecodeAudit.contracts.AevumPayFlow.eip170_pass, true);
  assert.equal(bytecodeAudit.contracts.AevumPayFlow.eip3860_pass, true);

  const gas = await runGasBenchmarks({
    payflowArtifact: PAYFLOW_ARTIFACT,
    mockTokenArtifact: MOCK_TOKEN_ARTIFACT,
  });
  assert.equal(gas.entries.length, 20);
  assert.ok(gas.by_key.createEscrowInvoice_10ms.execution_gas < 850_000);
  assert.ok(gas.by_key.releaseAll_10ms.execution_gas < 320_000);
  assert.equal(gas.by_key.fundInvoiceWithAuthorization_instant.buyer_gas_tqday, "0.000000 ($0 tQDAY)");
  assert.equal(gas.by_key.fundInvoiceWithAuthorization_escrow.buyer_gas_tqday, "0.000000 ($0 tQDAY)");
});

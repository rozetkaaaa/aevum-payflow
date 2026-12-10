# AevumPayFlow — Security Audit, OWASP Top 10 Matrix, 120-Run Fuzz Proof & Gas Reference

> **Contract**: [`contracts/AevumPayFlow.sol`](contracts/AevumPayFlow.sol) (`pragma solidity ^0.8.20`, zero external dependencies)  
> **Compiler & Target**: `solc 0.8.28+commit.7893614a` · Optimizer `200` runs · `evmVersion: "shanghai"`  
> **Target Network**: QDay Aevum Testnet (`Chain ID 44005` / `0xabe5`) · Legacy Type-0 (`1.0 gwei`) · Settlement Asset: `tUSD8` (`0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals, EIP-2612 + EIP-3009 `version = "2"`)  
> **Verification Suite**: `npm test` — **21/21** real Shanghai-EVM tests PASS (`tests/aevum_payflow.test.mjs`) · **120** deterministic stateful fuzz runs (`410` EVM txns, **`11,345`** invariant assertions, `0` failures, `0` wei dust)  
> **Machine-Readable Audit Artifact**: [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json) (reproducible via `node tests/export_gas_and_invariant_report.mjs`)

| Audit Summary Metric | Verified Result |
| :--- | :--- |
| **Critical / High / Medium Findings** | **`0` Critical · `0` High · `0` Medium** (`3` Low / Informational hardening notes) |
| **Shanghai EVM Compliance** | **`0` Cancun Opcodes** (`0x49`/`0x4a`/`0x5c`/`0x5d`/`0x5e`) across `21,580` scanned instructions |
| **EIP-170 & EIP-3860 Size Limits** | Runtime `15,435 B` (`62.81%` of `24,576 B`) · Initcode `15,879 B` (`32.31%` of `49,152 B`) |
| **Deterministic Stateful Fuzzing** | **`120` runs** (`Mulberry32`, seed `0xae044005`) · `410` txns · **`11,345` invariant checks** · **`0` dust** |
| **OWASP Smart Contract Top 10** | **`10/10` Mitigated or Architecturally Immune** (`SC01`–`SC10`) |

---

## 1. Shanghai EVM Bytecode & Opcode Compliance (`0` Cancun Opcodes)

QDay Aevum Testnet (`44005`) executes **Shanghai EVM** and rejects Cancun opcodes (`BLOBHASH`, `BLOBBASEFEE`, `TLOAD`, `TSTORE`, `MCOPY`) at runtime with `invalid opcode`.

- **Compilation Enforcement**: `scripts/compile.mjs` and `tests/evm_harness.mjs` pin `evmVersion: "shanghai"` and strictly exclude EIP-1153 transient-storage libraries (`ReentrancyGuardTransient` is never used).
- **Automated Opcode Disassembler Audit** (`Tests 12 & 21`, `scanCancunOpcodes` in `tests/fuzz_invariants.mjs`): Walks both initcode and deployed runtime bytecode instruction-by-instruction, skipping `PUSH1`–`PUSH32` (`0x60`–`0x7f`) immediate operands and stripping Solidity's trailing 53-byte CBOR IPFS metadata suffix (`0xa2`/`0xa1`).

| Contract | Initcode Size (EIP-3860 `<49,152 B`) | Deployed Runtime Size (EIP-170 `<24,576 B`) | Instructions Scanned (Init / Runtime) | Cancun Opcodes (`0x49`/`0x4a`/`0x5c`/`0x5d`/`0x5e`) |
| :--- | :---: | :---: | :---: | :---: |
| `AevumPayFlow` | `15,879 B` (PASS) | `15,435 B` (`62.81%`, PASS) | `10,950` / `10,630` | **`0` / `0` (verified)** |
| `MockTUSD8` | `4,683 B` (PASS) | `3,573 B` (`14.54%`, PASS) | `3,094` / `2,314` | **`0` / `0` (verified)** |

---

## 2. Consensys Best Practices & OWASP Smart Contract Top 10 Audit Table

| OWASP ID | Vulnerability Class | Status | Protocol Control & Implementation | Automated Test Proof |
| :---: | :--- | :---: | :--- | :--- |
| **`SC01`** | **Access Control Vulnerabilities** | **PASS** | Strict role gating (`payer`, `payee`, `arbiter`, `onlyOwner`). Strictly **non-custodial**: `owner` has zero withdraw, freeze, pause, upgrade, or redirect functions. Arbiter self-dealing (`arbiter == payee` or `arbiter == payer`) is rejected at both creation and funding. | `Tests 2, 5, 6, 8, 10, 14, 20` |
| **`SC02`** | **Price Oracle Manipulation** | **Immune (N/A)** | Zero external price oracles or AMM spot reads; all invoices are denominated and settled 1:1 in native `tUSD8` (`6` decimals). | Architecture Review |
| **`SC03`** | **Logic Errors & Rounding Dust** | **PASS** | Complement arithmetic (`netAmount = gross - feeAmount`, `payerRefund = remaining - payeeGross`) guarantees `0` wei dust for every integer amount from `1 wei` (`0.000001 tUSD8`) to `$1B` prime amounts across instant settlements, 1–10 milestones, and `0..10000` bps arbiter splits. | `Tests 1, 3, 6, 14, 19` |
| **`SC04`** | **Lack of Input Validation & Fee-on-Transfer Insolvency** | **PASS** | Validates `amount > 0`, `1 <= milestones <= 10`, `feeBps <= 500`, `0 < escrowDuration <= 365 days`, non-zero addresses, and exact deadlines. `_safePullExact` & `_safeReceiveExactWithAuthorization` verify `afterBal - beforeBal == amount`, reverting `UnexpectedTransferAmount` on any fee-on-transfer token. | `Tests 9b, 9c, 16, 19, 20` |
| **`SC05`** | **Reentrancy Attacks** | **PASS** | Strict Checks-Effects-Interactions (CEI) ordering plus Shanghai-safe persistent storage `nonReentrant` lock (`_NOT_ENTERED = 1`, `_ENTERED = 2`, zero `TLOAD`/`TSTORE`) on all 8 value-moving functions (`fundInvoice`, `fundInvoiceWithPermit`, `fundInvoiceWithAuthorization`, `releaseMilestone`, `releaseAll`, `refundExpired`, `merchantRefund`, `resolveDispute`). | `Tests 9a, 15` *(all 6 callback vectors blocked)* |
| **`SC06`** | **Unchecked External Calls** | **PASS** | Low-level `.call(...)` wrapper verifies `ok && (data.length == 0 || abi.decode(data, (bool)))`, rejecting `false`-returning ERC-20s (`TokenTransferFailed`) while safely supporting void-returning stablecoins. | `Tests 9b, 9c, 16` |
| **`SC07`** | **Flash Loan Attacks** | **Immune (N/A)** | Zero pooled liquidity shares, voting power, or balance-ratio pricing; per-invoice accounting is isolated from accidental direct token transfers (`token.balanceOf(payflow) >= activeEscrowBalance`). | `Test 16c` |
| **`SC08`** | **Integer Overflow & Underflow** | **PASS** | Solidity `^0.8.20` checked arithmetic everywhere (`0` `unchecked` blocks in `AevumPayFlow.sol`), tested up to `999,999,999,999,989` base units (`~$1B tUSD8`) at max `500 bps` fee. | `Tests 14, 19f` |
| **`SC09`** | **Insecure Randomness / Replay & Signature Hijack** | **PASS** | Zero on-chain randomness. EIP-3009 nonce binds `(address(this), block.chainid, invoiceId, inv.payee, inv.totalAmount, userSalt)` on-chain; EIP-2612 enforces `tUSD8` EIP-712 domain (`chainId = 44005`, `version = "2"`, `verifyingContract`). | `Tests 7, 10, 14, 17, 18` |
| **`SC10`** | **Denial of Service (DoS) & Unbounded Loops** | **PASS** | `MAX_MILESTONES` hard-capped at `10` (worst-case `releaseAll` for 10 tranches uses `282,248` exec gas / `303,452` total tx gas). Pull-based timeout refunds (`refundExpired`) and `merchantRefund` prevent griefing; permit front-run recovers cleanly via `fundInvoice` or gasless EIP-3009. | `Tests 18, 19c, 21` |

---

## 3. 120-Run Deterministic Stateful Fuzzing & Formal Invariant Proof

Executed on real compiled `AevumPayFlow.sol` Shanghai bytecode via `@ethereumjs/evm` (`Hardfork.Shanghai`, `Chain ID 44005`) in `Test 14` (`tests/fuzz_invariants.mjs`):

- **PRNG & Reproducibility**: Deterministic `Mulberry32` seeded with `0xae044005` (`2919514117`) — 100% bit-for-bit reproducible in CI.
- **Multi-Actor Concurrent Vault Simulation**: 3 Merchants, 3 real EIP-712 signing Buyers, 2 Arbiters, 3 Fee Treasuries, Relayer, Owner, and Stranger sharing one live `AevumPayFlow` vault with up to `6` concurrently active escrows and interleaved governance `setDefaultFeeConfig` mutations (`0..500` bps).
- **Scale & Exact Conservation Result**:
  - **`120` stateful fuzz runs** (`121` invoices incl. standing attacker copycat decoy) · **`410` real Shanghai-EVM transactions** · **`11,345` formal invariant assertions** · **`0` failures**
  - **Total Volume Funded**: `4,613,630,181,716` base units (`4,613,630.181716 tUSD8`)
  - **Total Volume Released**: `2,101,382,811,465` base units (`2,101,382.811465 tUSD8`, incl. `41,109.937079 tUSD8` fees)
  - **Total Volume Refunded**: `2,512,247,370,251` base units (`2,512,247.370251 tUSD8`)
  - **Exact Check**: `2,101,382,811,465 + 2,512,247,370,251 == 4,613,630,181,716` · **Final Contract Balance / Dust = `0` wei**!

### Scenario Coverage Breakdown (`seed = 0xae044005`)

| Fuzzed Operation / Adversarial Probe | Executions in 120-Run Campaign | Pass Rate |
| :--- | ---: | :---: |
| Instant Invoices Created (`0..500` bps fees) | `30` | `100%` |
| Multi-Milestone Escrows Created (`1..10` tranches, `1s..365d` durations) | `90` | `100%` |
| Standard ERC-20 `fundInvoice` | `31` | `100%` |
| EIP-2612 Single-Tx `fundInvoiceWithPermit` | `33` | `100%` |
| EIP-3009 Gasless Relayed `fundInvoiceWithAuthorization` | `35` | `100%` |
| Partial `releaseMilestone` (randomized out-of-order indices) | `65` | `100%` |
| Batch `releaseAll` (remaining tranches in 1 tx) | `24` | `100%` |
| Buyer Timeout `refundExpired` (full & after partial release) | `21` | `100%` |
| Merchant Voluntary `merchantRefund` (while `FUNDED` & while `DISPUTED`) | `25` | `100%` |
| Arbiter `raiseDispute` / `resolveDispute` (`0..10000` bps splits) | `12` / `6` | `100%` |
| Unfunded `cancelInvoice` | `21` | `100%` |
| Mid-Flight `setDefaultFeeConfig` Mutations (snapshot immutability stress) | `15` | `100%` |
| Adversarial `owner` Custody Probes (`7` functions × `12` rounds = `84` attacks) | `12` (`84` tx reverts) | `100%` blocked |
| Live Cross-Invoice EIP-3009 Signature Hijack Replay Probes | `35` | `100%` blocked |
| Extreme `1 wei` Micro-Invoices (`0.000001 tUSD8`) | `6` | `100%` (`0` dust) |
| Max `10`-Milestone Escrows (`MAX_MILESTONES`) | `17` | `100%` |

### Formal Protocol Invariants Asserted After Every Single Transaction

| ID | Formal Invariant | Status |
| :---: | :--- | :---: |
| **`INV-01`** | **Per-Invoice Conservation (Zero Dust)**: For every terminal invoice (`COMPLETED` / `REFUNDED`), `inv.releasedAmount + inv.refundedAmount == inv.totalAmount` and `getRemainingEscrow(id) == 0`. | **PASS** *(every tx)* |
| **`INV-02`** | **Global Vault Solvency & Supply Conservation**: `token.balanceOf(payflow) == stats.activeEscrowBalance == totalVolumeFunded - totalVolumeReleased - totalVolumeRefunded == sum(getRemainingEscrow(active))`, and `sum(all balances) == token.totalSupply()`. | **PASS** *(every tx)* |
| **`INV-03`** | **Strictly Non-Custodial Governance**: `owner` holds `0` escrowed tokens and every attempt by `owner` to call `releaseMilestone`, `releaseAll`, `refundExpired`, `merchantRefund`, `cancelInvoice`, `raiseDispute`, or `resolveDispute` reverts cleanly. | **PASS** *(`12` rounds / `84` attacks)* |
| **`INV-04`** | **Fee Snapshot Immutability & 5% Hard Cap**: `setDefaultFeeConfig` never alters any existing invoice's `feeBps` or `feeRecipient`; `inv.feeBps <= MAX_FEE_BPS (500)` universally. | **PASS** *(`15` live mutations)* |
| **`INV-05`** | **Anti-Hijack Domain-Bound EIP-3009 & EIP-2612**: `boundNonce` binds `(contract, 44005, invoiceId, payee, amount, salt)`; cross-invoice replay, wrong chainId/version/contract/salt, and expired windows revert; `inv.payer == signer` (never relayer). | **PASS** *(`35` live hijack probes + `Tests 17–18`)* |
| **`INV-06`** | **Arbiter Independence & Monotonic State Machine**: Whenever `inv.arbiter != address(0)`, `inv.arbiter != inv.payee && inv.arbiter != inv.payer`; terminal states (`COMPLETED`, `REFUNDED`, `CANCELLED`) never transition again. | **PASS** *(every tx)* |

### Extreme Edge-Case & Boundary Verification Matrix (`Tests 17, 18, 19, 20`)

| Boundary / Edge Case | Expected Behavior | Verified Result |
| :--- | :--- | :---: |
| `1 wei` (`0.000001 tUSD8`) instant & escrow @ `500 bps` fee | `fee = 0`, `net = 1`, `0` dust trapped | **PASS** (`Test 19a`) |
| `1 wei` dispute split @ `0, 1, 5000, 9999, 10000` bps | Exact complement (`released + refunded == 1`, `0` dust) | **PASS** (`Test 19b`) |
| `0` milestones, `11` milestones, mismatched arrays, `0`-amount milestone | Reverts `InvalidMilestones` / `InvalidAmount` | **PASS** (`Test 19c`) |
| Max `10` milestones (`MAX_MILESTONES = 10`) out-of-order + `releaseAll` | Succeeds cleanly with `0` dust | **PASS** (`Test 19c`) |
| `payDeadline == block.timestamp` at creation | Reverts `InvalidDeadline` | **PASS** (`Test 19d`) |
| Funding at exact `block.timestamp == payDeadline` vs `payDeadline + 1` | Exact boundary **SUCCEEDS**; `+1s` reverts `PaymentDeadlineExpired` | **PASS** (`Test 19d`) |
| `escrowDuration == 0` and `365 days + 1` vs exact `365 days` | `0` & `365d+1` revert `InvalidDeadline`; `365d` **SUCCEEDS** | **PASS** (`Test 19c,e`) |
| `refundExpired` at `escrowExpiry - 1` vs exact `escrowExpiry` | `-1s` reverts `EscrowNotExpired`; exact boundary **SUCCEEDS** | **PASS** (`Test 19e`) |
| Whale `$999.999M` prime (`999,999,999,999,989` base units) @ `500 bps` | Zero overflow, exact `net + fee == gross`, `0` dust | **PASS** (`Test 19f`) |
| EIP-3009 `timestamp == validAfter` & `timestamp == validBefore` | Reverts `AuthorizationNotYetValid` / `AuthorizationExpired` | **PASS** (`Test 17b,h`) |
| EIP-2612 `timestamp == permitDeadline` vs `permitDeadline + 1` | Exact boundary **SUCCEEDS**; `+1s` reverts `PermitExpired` | **PASS** (`Test 18`) |

---

## 4. Core Cryptographic & Accounting Safeguards

### 4.1 Checks-Effects-Interactions (CEI) + Shanghai-Safe `ReentrancyGuard`
- Uses persistent storage lock slots (`_NOT_ENTERED = 1`, `_ENTERED = 2`), keeping warm gas low while guaranteeing zero EIP-1153 `TLOAD`/`TSTORE` opcodes.
- Applied via `nonReentrant` on all 8 value-moving entrypoints; all storage updates and events execute **before** external ERC-20 calls.
- Adversarially tested across **6 distinct callback reentrancy vectors** (`Tests 9a & 15`): `transferFrom` callback during `fundInvoice`, `transfer` callbacks during `releaseMilestone` (`-> releaseMilestone` & `-> releaseAll`), `refundExpired`, `resolveDispute`, `permit` callback during `fundInvoiceWithPermit`, and `receiveWithAuthorization` callback during `fundInvoiceWithAuthorization`.

### 4.2 Anti-Hijack Deterministic EIP-3009 Nonce Binding & EIP-2612 Domain Binding
Standard EIP-3009 `receiveWithAuthorization` lets a relayer submit a buyer's signed authorization on-chain so buyers pay **`$0 tQDAY` gas**. Without binding the nonce to a specific invoice, a mempool observer could hijack the buyer's signature and submit it to pay an attacker's copycat invoice of the same amount.

`AevumPayFlow.fundInvoiceWithAuthorization` enforces deterministic nonce derivation on-chain:
```solidity
bytes32 boundNonce = keccak256(
    abi.encode(
        address(this),  // binds to this exact AevumPayFlow deployment
        block.chainid,  // binds to QDay Aevum (44005) — blocks cross-chain replay
        invoiceId,      // binds to one exact invoice ID
        inv.payee,      // binds to the intended merchant wallet
        inv.totalAmount,// binds to the exact tUSD8 base-unit amount
        userSalt        // per-signature client entropy
    )
);
```
- Any replay against a different `invoiceId`, different `payee`, different `amount`, mutated `userSalt`, wrong `chainId`, wrong `verifyingContract`, or wrong EIP-712 `version` (`"1"` vs Aevum `tUSD8` `"2"`) reverts `InvalidSignature` (`Tests 10, 14, 17`).
- The actual EIP-3009 signer `from` (NEVER `msg.sender` relayer) is recorded as `inv.payer`, preserving exclusive buyer milestone-release and timeout-refund authority.

### 4.3 Zero Rounding Dust & Exact Conservation of Funds Proof
For any gross payout `G >= 0` and snapshotted fee rate `f <= 500` (`5.00%`):
```solidity
feeAmount = (G * f) / 10_000;
netAmount = G - feeAmount;
```
- Since `netAmount` is defined as the exact integer complement `G - feeAmount`, `netAmount + feeAmount == G` holds identically for **every** integer `G >= 0`.
- In `resolveDispute(invoiceId, payeeBps)`:
  - `payeeGross = (remaining * payeeBps) / 10_000`
  - `payerRefund = remaining - payeeGross`
  - `(payeeNet, feeAmount) = _computeSplit(payeeGross, inv.feeBps)`
  - Therefore `payeeNet + feeAmount + payerRefund == payeeGross + (remaining - payeeGross) == remaining` with **exact `0` wei dust** retained by the contract.

---

## 5. Threat Model Summary

| # | Threat / Attack Vector | Protocol Defense | Automated Test Proof |
| :-: | :--- | :--- | :--- |
| 1 | **Admin Rug-Pull / Custody Abuse** | Strictly non-custodial: `owner` has zero withdraw, pause, seize, or redirect powers. | `Tests 8, 14, 20` |
| 2 | **Retroactive Fee Hiking** | `feeBps` (`<= 500`) and `feeRecipient` are snapshotted per invoice at creation time. | `Tests 8, 14` |
| 3 | **EIP-3009 Mempool Signature Hijack** | On-chain `computeAuthorizationNonce` binds `(contract, 44005, id, payee, amount, salt)`. | `Tests 10, 14, 17` |
| 4 | **Relayer Privilege Escalation** | `fundInvoiceWithAuthorization` sets `inv.payer = from` (signer), never `msg.sender`. | `Tests 10, 14` |
| 5 | **ERC-20 / Permit / EIP-3009 Reentrancy** | CEI ordering + Shanghai-safe storage `nonReentrant` across all 8 value-moving functions. | `Tests 9a, 15` |
| 6 | **Fee-On-Transfer Escrow Insolvency** | Balance-delta check `afterBal - beforeBal == amount` reverts `UnexpectedTransferAmount`. | `Tests 9b, 16a` |
| 7 | **Merchant Ghosting / Stalled Delivery** | Deterministic `escrowExpiry = fundedAt + escrowDuration`; buyer reclaims via `refundExpired`. | `Tests 4, 14, 19e` |
| 8 | **Timeout Griefing During Active Dispute** | `raiseDispute` sets `DISPUTED`, freezing `refundExpired` until `arbiter` resolves (or merchant refunds). | `Tests 6, 14` |
| 9 | **Self-Dealing Arbiter Collusion** | Rejects `arbiter == payee`, `arbiter == expectedPayer`, and `arbiter == payer` (`InvalidArbiter`). | `Tests 6, 14, 20` |
| 10 | **Double-Pay / Double-Release / Replay** | Strict state machine + per-milestone `released` flag + monotonic `nextInvoiceId` + token nonce tracking. | `Tests 2, 3, 5, 17, 18` |

---

## 6. Verified 20-Entrypoint Gas Benchmarks (Shanghai EVM · Chain `44005` · `1.0 gwei`)

Measured directly on `@ethereumjs/evm` (`Hardfork.Shanghai`, `solc 0.8.28`, optimizer `200` runs) via `node tests/export_gas_and_invariant_report.mjs` and verified in `Tests 13 & 21` (exact figures mirrored in [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json)). Total tx gas includes `21,000` intrinsic base gas + exact EIP-2028 calldata byte gas (`4` gas/zero byte, `16` gas/non-zero byte) priced at Aevum Testnet's live **`1.0 gwei`** Legacy Type-0 gas price.

| Entrypoint & Scenario | Execution Gas | Calldata (`B`) | Exact Total Tx Gas | Est. Cost @ `1.0 gwei` | Gas Payer | Buyer Gas (`tQDAY`) |
| :--- | ---: | ---: | ---: | ---: | :---: | :---: |
| `createInstantInvoice` *(cold)* | `235,430` | `260` | `258,130` | `0.000258 tQDAY` | Merchant | `0` |
| `createEscrowInvoice` *(1 milestone)* | `306,145` | `644` | `330,789` | `0.000331 tQDAY` | Merchant | `0` |
| `createEscrowInvoice` *(3 milestones + arbiter)* | `424,009` | `900` | `449,929` | `0.000450 tQDAY` | Merchant | `0` |
| `createEscrowInvoice` *(10 milestones max + arbiter)* | `763,936` | `1,796` | `795,096` | `0.000795 tQDAY` | Merchant | `0` |
| `fundInvoice` *(INSTANT, cold payout + fee)* | `246,905` | `36` | `268,109` | `0.000268 tQDAY` | Buyer | `0.000268` |
| `fundInvoice` *(ESCROW vault lock)* | `77,900` | `36` | `99,104` | `0.000099 tQDAY` | Buyer | `0.000099` |
| `fundInvoiceWithPermit` *(EIP-2612 INSTANT)* | `187,953` | `164` | `210,497` | `0.000210 tQDAY` | Buyer | `0.000210` |
| `fundInvoiceWithPermit` *(EIP-2612 ESCROW)* | `105,657` | `164` | `128,201` | `0.000128 tQDAY` | Buyer | `0.000128` |
| **`fundInvoiceWithAuthorization`** *(EIP-3009 INSTANT)* | **`146,186`** | **`260`** | **`169,786`** | **`0.000170 tQDAY`** | **Relayer** | **`0.000000 ($0)`** |
| **`fundInvoiceWithAuthorization`** *(EIP-3009 ESCROW)* | **`88,555`** | **`260`** | **`112,143`** | **`0.000112 tQDAY`** | **Relayer** | **`0.000000 ($0)`** |
| `releaseMilestone` *(1 tranche + fee split)* | `59,360` | `68` | `80,692` | `0.000081 tQDAY` | Buyer | `0.000081` |
| `releaseAll` *(2 remaining tranches)* | `62,867` | `36` | `84,071` | `0.000084 tQDAY` | Buyer | `0.000084` |
| `releaseAll` *(all 10 tranches in 1 tx)* | `282,248` | `36` | `303,452` | `0.000303 tQDAY` | Buyer | `0.000303` |
| `refundExpired` *(timeout fee-free refund)* | `55,077` | `36` | `76,281` | `0.000076 tQDAY` | Buyer | `0.000076` |
| `merchantRefund` *(voluntary fee-free refund)* | `33,086` | `36` | `54,290` | `0.000054 tQDAY` | Merchant | `0` |
| `cancelInvoice` *(unfunded open invoice)* | `2,794` | `36` | `23,998` | `0.000024 tQDAY` | Merchant | `0` |
| `raiseDispute` *(freeze escrow for arbiter)* | `9,157` | `132` | `30,937` | `0.000031 tQDAY` | Buyer / Merchant | `0` |
| `resolveDispute` *(60/40 split + fee + refund)* | `60,083` | `68` | `81,427` | `0.000081 tQDAY` | Arbiter | `0` |
| `setDefaultFeeConfig` *(future invoices only)* | `2,451` | `68` | `23,807` | `0.000024 tQDAY` | Owner | `0` |
| `transferOwnership` *(non-custodial owner)* | `2,386` | `36` | `23,602` | `0.000024 tQDAY` | Owner | `0` |

---

## 7. Audit Findings & Production Hardening Notes

A line-by-line review of all `923` lines of `contracts/AevumPayFlow.sol` found **zero Critical, zero High, and zero Medium vulnerabilities**, plus three transparent **Low / Informational** design boundaries:

1. **[Info-01] EIP-2612 Permit Front-Running DoS Recovery**: On public mempools, a griefer can front-run `tUSD8.permit(...)` directly using the buyer's signed permit parameters, causing `fundInvoiceWithPermit` to revert `InvalidSignature` due to the incremented nonce. **Zero funds can be stolen or locked**: the buyer's allowance is already set on `tUSD8`, so calling `fundInvoice(invoiceId)` immediately settles the invoice (`Test 18`), and the default gasless **EIP-3009 `fundInvoiceWithAuthorization`** path is completely immune because `tUSD8.receiveWithAuthorization` enforces `msg.sender == address(AevumPayFlow)`.
2. **[Info-02] Single-Step `transferOwnership`**: Governance `owner` can only update `defaultFeeConfig` for future invoices (capped `<= 5%`, zero access to existing escrows). Adopting 2-step `pendingOwner` / `acceptOwnership` is recommended for a future v2 release to prevent accidental typo transfers.
3. **[Info-03] Non-Rebasing Token Assumption & Accidental Direct Transfers**: Engineered for QDay Aevum `tUSD8` (`6` decimals, non-rebasing). Fee-on-transfer tokens are rejected on ingress (`Tests 9b, 16a`). Direct `tUSD8.transfer(payflow, x)` outside `fundInvoice*` is unattributed and does not alter any invoice's accounting (`Test 16c`); similarly, configuring `feeRecipient == address(this)` should be avoided by operational convention.

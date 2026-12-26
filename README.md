# AevumPayFlow — Non-Custodial `tUSD8` Checkout & Milestone Escrow Protocol

> **Built by [Aslan Gomma](https://rozetkaaaa.github.io/studio-previews/portfolio/?lang=en)** · Aevum Builder Challenge #1 (QDay Network) · Track: **Invoice Payments**  
> **Live Checkout dApp**: [https://rozetkaaaa.github.io/aevum-payflow/](https://rozetkaaaa.github.io/aevum-payflow/) · **Portfolio**: [Engineering Portfolio](https://rozetkaaaa.github.io/studio-previews/portfolio/?lang=en)  
> **1080p Demo Video (`mandatoryVideoLink`)**: [Watch Direct MP4 (GitHub Pages)](https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4) · [Raw MP4](https://raw.githubusercontent.com/rozetkaaaa/aevum-payflow/main/demo/aevum_demo_video.mp4) · [Repo File (`demo/aevum_demo_video.mp4`)](https://github.com/rozetkaaaa/aevum-payflow/blob/main/demo/aevum_demo_video.mp4)  
> **Security Audit & 120-Run Fuzz Proof**: [`SECURITY.md`](SECURITY.md) · [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json) · License: **MIT**

**AevumPayFlow** is a standalone, zero-dependency Solidity `^0.8.20` stablecoin settlement protocol and institutional-grade single-file Web3 checkout dApp engineered natively for **QDay Aevum Testnet (Chain ID `44005` / `0xabe5`)** and its native **`tUSD8`** stablecoin (`6` decimals, EIP-2612 `permit`, and EIP-3009 `receiveWithAuthorization` `version = "2"`).

It solves the two core blockers in Web3 B2B & freelance stablecoin commerce:
1. **Counterparty trust gap** — buyers fear paying 100% upfront without delivery; merchants fear working without locked funds.
2. **Checkout & gas friction** — buyers holding `tUSD8` should never fail checkout simply because they lack `tQDAY` native gas or get trapped in two-step `approve` + `pay` flows, nor risk sending funds to a spoofed address.

---

## Core Payment Flows & Upgraded Checkout dApp (`web/index.html`)

| Capability | On-Chain / UI Entrypoint | How It Works |
| :--- | :--- | :--- |
| **1. Instant Invoice Checkout** | `createInstantInvoice` + `fundInvoice` | Merchant issues a shareable deep link (`?invoice=<id>`) + SVG QR. Exact `tUSD8` settles atomically with optional snapshotted fee split (hard-capped `<= 5.00%`). |
| **2. Multi-Milestone Escrow (1–10 Tranches)** | `createEscrowInvoice` + `releaseMilestone` / `releaseAll` | Buyer locks `tUSD8` across 1–10 named deliverables (e.g., 30% / 40% / 30%). Visual milestone tracker releases tranches individually or via batch `releaseAll` with **0 wei rounding dust**. |
| **3. Gasless EIP-3009 Checkout (`$0 tQDAY`)** | `computeAuthorizationNonce` + `fundInvoiceWithAuthorization` | Native Aevum `tUSD8` EIP-3009 `receiveWithAuthorization` (`version = "2"`). Buyer signs one typed message (**`$0 tQDAY` buyer gas**); relayer settles on-chain while buyer retains exclusive `payer` release/refund rights. |
| **4. Single-Tx EIP-2612 Permit** | `fundInvoiceWithPermit` | Combines ERC-20 `permit()` + invoice funding into a single Legacy Type-0 transaction. |
| **5. Confirmation of Payee (CoP) Guard** | `web/index.html` (`#copModal`) | Pure-JS Keccak-256 + EIP-55 checksum verification + 6-point pre-payment attestation lock (payee address, exact 6-dec `tUSD8` + raw units, snapshotted fee bps, escrow expiry/arbiter, payer scope, `memoHash`) + live Solidity-identical anti-hijack bound nonce preview. |
| **6. Timeout Refund & Arbiter Split** | `refundExpired`, `merchantRefund`, `raiseDispute`, `resolveDispute` | Deterministic `escrowExpiry` lets buyers reclaim unreleased `tUSD8` fee-free if delivery stalls; optional neutral `arbiter` handles `0–100%` (`0..10000` bps) dispute splits with zero dust. |
| **7. Live Paginated Event Feed (`<=1,000` Blocks)** | `web/index.html` (`Load Older (+1,000 Blocks)`) | Queries `https://rpc-test.qday.info` via HTTPS JSON-RPC strictly adhering to Aevum's `eth_getLogs <= 1,000`-block cap, with live chunk telemetry and graceful offline sandbox fallback. |
| **8. Cryptographic Settlement Receipts** | `web/index.html` Receipt Modal | 1-click **Print / Save PDF**, **Download HTML**, and **Download JSON Receipt** containing tx hash, `explorer-test.qday.info` link, `memoHash`, Keccak-256 `receiptIntegrityHash`, SVG QR, and zero-dust conservation proof. |

---

## Payment & Escrow Architecture

```mermaid
flowchart LR
    M["Merchant / Freelancer"] -->|"1. createInstantInvoice / createEscrowInvoice"| PF["AevumPayFlow.sol (Shanghai EVM, 0 Cancun Ops)"]
    M -.->|"Shareable ?invoice=ID + SVG QR"| B["Buyer / Client"]
    B -->|"2. 6-Point CoP Pre-Payment Guard (EIP-55 + memoHash)"| UI["Checkout dApp (web/index.html, 0 CDN)"]
    UI -->|"3a. Gasless EIP-3009 v2 Sig ($0 tQDAY)"| R["Relayer / Merchant"]
    R -->|"fundInvoiceWithAuthorization (boundNonce)"| PF
    UI -->|"3b. EIP-2612 Permit / Standard ERC-20 (Type-0 Tx)"| PF
    PF <-->|"Exact Balance-Delta Pull & Zero-Dust Transfer"| T["Aevum tUSD8 (0x4565...3483, 6 dec)"]
    B -->|"4a. releaseMilestone / releaseAll"| PF
    B -->|"4b. refundExpired (after escrowExpiry)"| PF
    A["Optional Neutral Arbiter"] -->|"4c. resolveDispute (0..10000 bps split)"| PF
    PF -->|"Net tUSD8 Payout"| M
    PF -->|"Snapshotted Fee (<=5%)"| F["Fee / Referrer Treasury"]
    PF -->|"Fee-Free Timeout / Voluntary / Split Refund"| B
    PF -.->|"Chunked eth_getLogs (<=1,000 blocks)"| FEED["Live Paginated Event Feed"]
    PF -.->|"PDF / HTML / Cryptographic JSON Receipt"| REC["Audit Trail & Explorer Proof"]
```

---

## Live Aevum Testnet Verification (`Chain ID 44005`)

Verified live via `node scripts/deploy_and_demo.mjs --check-rpc` against `https://rpc-test.qday.info` (Dec 10, 2026):

| Parameter | Live Verified Value | Enforced In |
| :--- | :--- | :--- |
| **Network** | QDay Aevum Testnet | `web/index.html` (`wallet_addEthereumChain`), `scripts/deploy_and_demo.mjs` |
| **Chain ID** | **`44005`** (`0xabe5`) | Live `eth_chainId` verified |
| **Verified Head Block** | **`#5,348,467`** | Live `eth_blockNumber` verified (Dec 10, 2026) |
| **HTTPS RPC** | `https://rpc-test.qday.info` *(HTTPS only, zero WebSocket)* | `.env.example`, `deploy_and_demo.mjs`, `web/index.html` |
| **Gas Price / Tx Type** | **`1.0 gwei`** · **Legacy Type-0 (`type: 0`)** | Explicit `gasPrice` on every write transaction |
| **EVM Target & Size** | **`shanghai`** · **`0` Cancun opcodes** (`15,435 B` = `62.81%` of `24,576 B` EIP-170) | `scripts/compile.mjs`, `Tests 12 & 21`, `GAS_AND_INVARIANT_REPORT.json` |
| **`tUSD8` Contract** | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) | `tUSD8` (`6` decimals, live supply `3,227,400.0 tUSD8`, EIP-712 `version = "2"`) |
| **`tUSD8` `DOMAIN_SEPARATOR`** | `0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022` | Live `eth_call` verified |
| **`eth_getLogs` Limit** | Strictly **`<= 1,000`** blocks per request | `fetchLogsChunked()` + interactive `Load Older (+1,000 Blocks)` feed |

---

## Verified 20-Entrypoint Gas Benchmarks (Shanghai EVM · `1.0 gwei`)

Measured directly on real compiled `AevumPayFlow.sol` bytecode in `@ethereumjs/evm` (`Hardfork.Shanghai`, `solc 0.8.28`, optimizer `200` runs) and exported to [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json). Exact total tx gas includes `21,000` intrinsic base gas + exact EIP-2028 calldata byte gas priced at Aevum Testnet's **`1.0 gwei`** Legacy Type-0 gas price:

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

## 120-Run Stateful Fuzzing, Shanghai Opcode Proof & Security Audit

Full threat model, OWASP Smart Contract Top 10 (`SC01`–`SC10`) matrix, and boundary verification live in [`SECURITY.md`](SECURITY.md) and [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json):

- **21/21 Real Shanghai-EVM Tests PASS (`npm test`)**: Unit, adversarial security, 6-vector reentrancy matrix, fee-on-transfer & false-return ERC-20 tests, EIP-3009/EIP-2612 domain & window boundary audits, `$1B` whale & `1 wei` micro-invoice edge cases, `web/index.html` byte-for-byte ABI parity, opcode scan, and 20-entrypoint gas report.
- **120-Run Deterministic Stateful Fuzzing (`Mulberry32`, seed `0xae044005`)**:
  - **`120`** multi-actor stateful runs (`30` instant + `90` escrows across 1–10 milestones, `0..500` bps fees) · **`410`** real Shanghai-EVM transactions · **`11,345`** invariant assertions · **`0` failures**.
  - **Exact Conservation (`0` wei dust)**: `4,613,630.181716 tUSD8` funded = `2,101,382.811465 tUSD8` released + `2,512,247.370251 tUSD8` refunded -> **`0` wei dust**.
  - **Adversarial Stress Probes**: `12` owner custody probe rounds (`84` attacks 100% blocked), `15` mid-flight fee-snapshot mutations, `35` cross-invoice EIP-3009 anti-hijack replay probes (`100%` reverted), `6` `1 wei` micro-invoices, and `17` max 10-milestone escrows.
- **Zero Cancun Opcodes (`shanghai` EVM Verified)**: Disassembler scans `21,580` instructions in `AevumPayFlow` (`15,879 B` initcode / `15,435 B` runtime = `62.81%` EIP-170) and `5,408` instructions in `MockTUSD8` (`3,573 B` runtime) -> **`0` hits** on `0x49 BLOBHASH`, `0x4a BLOBBASEFEE`, `0x5c TLOAD`, `0x5d TSTORE`, `0x5e MCOPY`.
- **OWASP Smart Contract Top 10**: `10/10` Mitigated or Architecturally Immune (`0` Critical, `0` High, `0` Medium findings).

---

## 100-Point DoraHacks Rubric Alignment

| Judging Criterion | Weight | How AevumPayFlow Maximizes Every Point |
| :--- | :---: | :--- |
| **1. Innovation & Originality** | **20 pts** | Combines Instant Checkout + Multi-Milestone Escrow + **Anti-Hijack Domain-Bound EIP-3009 Gasless Checkout (`$0 tQDAY`)** + pure-JS **Confirmation of Payee (CoP)** pre-payment guard engineered specifically for Aevum `tUSD8` (`version = "2"`). |
| **2. User Experience & Presentation** | **15 pts** | Single-file zero-CDN checkout dApp (`web/index.html`, live on GitHub Pages) with Obsidian-Emerald Dark & Porcelain Light themes, 6-point CoP modal, 3-rail switcher (`EIP-3009` / `EIP-2612` / `ERC-20`), milestone progress tracker, live paginated event feed, cryptographic PDF/HTML/JSON receipts, and `0px` mobile overflow at `390x844`. |
| **3. Technical Quality & Platform Integration** | **15 pts** | Zero QDay Aevum deployment friction: `evmVersion: "shanghai"` (`0` Cancun opcodes), Legacy Type-0 (`1.0 gwei`), HTTPS-only `https://rpc-test.qday.info`, `eth_getLogs <= 1,000`-block chunking, `tUSD8` `6` decimals & `version = "2"`. **21/21** Shanghai-EVM tests + **120** stateful fuzz runs PASS. |
| **4. Real-World Utility** | **15 pts** | Production-ready today for global freelancers, Web3 agencies, and B2B merchants billing in `tUSD8` with shareable `?invoice=` payment links, SVG QRs, milestone protection, and auditable receipts. |
| **5. Safety, Trust & Controls** | **15 pts** | Dedicated [`SECURITY.md`](SECURITY.md) & [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json): strictly non-custodial (`0` admin custody), Shanghai-safe storage `ReentrancyGuard`, exact balance-delta guard, snapshotted fees (`<=5%`), anti-hijack EIP-3009 nonces, buyer timeout refunds, and formal `0` wei dust proof. |
| **6. Clear, Well-Structured Demo** | **10 pts** | Full HD `1920x1080` narrated walkthrough video ([`demo/aevum_demo_video.mp4`](https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4)) + live GitHub Pages dApp + offline simulator fallback + tight 3-minute Demo Day script in [`DORAHACKS_SUBMISSION.md`](DORAHACKS_SUBMISSION.md). |
| **7. Documentation** | **10 pts** | Complete `README.md`, `SECURITY.md`, `DORAHACKS_SUBMISSION.md`, `GAS_AND_INVARIANT_REPORT.json`, Mermaid architecture diagram, 20-entrypoint gas table, `.env.example`, and MIT `LICENSE`. |

---

## Mandatory Demo Video (`1080p` Full HD)

- **Watch Directly in Browser (GitHub Pages)**: [https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4](https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4)
- **Direct Raw MP4 Download**: [https://raw.githubusercontent.com/rozetkaaaa/aevum-payflow/main/demo/aevum_demo_video.mp4](https://raw.githubusercontent.com/rozetkaaaa/aevum-payflow/main/demo/aevum_demo_video.mp4)
- **Repository Artifact**: [`demo/aevum_demo_video.mp4`](https://github.com/rozetkaaaa/aevum-payflow/blob/main/demo/aevum_demo_video.mp4) *(Verified `1920x1080`, `30fps`, `112.10s`, `17.41 MB`, H.264 `yuv420p` + AAC `48kHz` stereo — reproducible via `scripts/record_demo_video.py`)*

---

## Quickstart

### 1. Install, Compile (Shanghai EVM) & Run Full 21-Test + 120-Run Fuzz Suite
```bash
npm install
npm run compile
npm test
```
Re-export the machine-readable gas & invariant report:
```bash
node tests/export_gas_and_invariant_report.mjs
```

### 2. Run Offline Local Shanghai-EVM Demo (`0` Keys / `0` Gas)
```bash
npm run demo:local
```

### 3. Verify Live Aevum Testnet RPC & `tUSD8` (Read-Only, `0` Keys)
```bash
node scripts/deploy_and_demo.mjs --check-rpc
```

### 4. Deploy & Execute Live `tUSD8` Transactions on Aevum Testnet (`44005`)
```bash
cp .env.example .env
# Add DEPLOYER_PRIVATE_KEY (fresh test-only wallet funded via https://faucet.qday.info/en or Discord /faucet)
npm run deploy
```
Deploys `AevumPayFlow` with Shanghai bytecode via Legacy Type-0 transactions, executes live Instant (`0.50 tUSD8`) + 2-Milestone Escrow (`0.40 + 0.60 tUSD8`) flows, verifies `<=1,000`-block chunked `eth_getLogs`, and writes explorer evidence to `deployments/aevum_testnet.json`.

### 5. Launch the Single-File Checkout dApp
Open the live deployment at **[https://rozetkaaaa.github.io/aevum-payflow/](https://rozetkaaaa.github.io/aevum-payflow/)** or open [`web/index.html`](web/index.html) locally in any browser (zero build step, zero external CDN dependencies).

---

## Repository Structure

```text
aevum_payflow/
├── contracts/
│   ├── AevumPayFlow.sol                 # Core non-custodial instant invoice + milestone escrow + EIP-3009/2612
│   └── MockTUSD8.sol                    # Local 6-dec ERC-20 + EIP-2612 + EIP-3009 (version "2") test mirror
├── scripts/
│   ├── compile.mjs                      # Standalone solc 0.8.28 compiler (evmVersion: "shanghai")
│   ├── deploy_and_demo.mjs              # --local, --check-rpc, and live Aevum Testnet Type-0 deploy + E2E demo
│   └── record_demo_video.py             # Reproducible 1080p Playwright + FFmpeg demo video generator
├── tests/
│   ├── evm_harness.mjs                  # Real Shanghai-EVM execution harness (@ethereumjs/evm + ethers v6)
│   ├── fuzz_invariants.mjs              # 120-run Mulberry32 stateful fuzz engine + Shanghai opcode scanner
│   ├── export_gas_and_invariant_report.mjs # Reproducible JSON gas & invariant report exporter
│   └── aevum_payflow.test.mjs           # 21 unit, security, fuzz, boundary, UI ABI parity, opcode & gas tests
├── web/
│   └── index.html                       # Single-file Checkout dApp (CoP guard, 3-rail pay, paginated feed, receipts)
├── docs/
│   ├── index.html                       # GitHub Pages mirror of web/index.html
│   └── demo/aevum_demo_video.mp4        # GitHub Pages streaming 1080p demo video
├── demo/
│   └── aevum_demo_video.mp4             # Mandatory Full HD 1080p walkthrough video for DoraHacks
├── GAS_AND_INVARIANT_REPORT.json        # Machine-readable 20-entrypoint gas + 120-run fuzz + opcode report
├── SECURITY.md                          # Senior-auditor OWASP Top 10, 120-run fuzz proof, threat model & gas ref
├── DORAHACKS_SUBMISSION.md              # Ready-to-paste DoraHacks BUIDL pack + 100-pt rubric + Demo Day script
├── .env.example                         # Clean environment template (zero hardcoded keys)
├── LICENSE                              # MIT License
└── package.json
```

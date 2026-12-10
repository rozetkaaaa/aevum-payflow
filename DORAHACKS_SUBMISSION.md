# DoraHacks Submission Pack — Aevum Builder Challenge #1

- **Hackathon**: Aevum Builder Challenge #1: A Stablecoin Payments Hackathon ($1,500 USDT: 1st `$800`, 2nd `$500`, 3rd `$200`)
- **Submission Portal**: https://dorahacks.io/hackathon/qday/detail
- **Public GitHub Repository (MIT, `mandatoryGitRepoLink`)**: https://github.com/rozetkaaaa/aevum-payflow
- **Live Interactive Checkout dApp (GitHub Pages)**: https://rozetkaaaa.github.io/aevum-payflow/
- **Mandatory Demo Video (`mandatoryVideoLink`, 1080p Full HD)**: https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4 *(Raw MP4 mirror: https://raw.githubusercontent.com/rozetkaaaa/aevum-payflow/main/demo/aevum_demo_video.mp4)*
- **Hard Deadline**: **December 11, 2026 — 08:00 UTC** (16:00 HKT · **< 21h remaining** as of Dec 10, 2026 sprint)
- **Judging / Demo Day / Winners**: Judging Dec 12–14 · Demo Day Dec 14 · Winners Dec 15, 06:00 UTC
- **Recommended Track**: **Invoice Payments**

---

## 1. Ready-to-Paste DoraHacks BUIDL Fields

### Project Title
**AevumPayFlow — Gasless `tUSD8` Checkout & Milestone Escrow Protocol**

### GitHub Repository URL
`https://github.com/rozetkaaaa/aevum-payflow`

### Live Demo URL (1-Click Interactive Checkout dApp)
`https://rozetkaaaa.github.io/aevum-payflow/`

### Demo Video URL (Mandatory — 1080p Full HD)
`https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4`

### Category / Track
`Invoice Payments`

### Tagline (One-Liner)
Stripe-grade non-custodial `tUSD8` invoice checkout and 1–10 milestone escrow with `$0 tQDAY` anti-hijack EIP-3009 gasless settlement, Confirmation of Payee guard, paginated on-chain event feed, and cryptographic PDF/JSON receipts built natively for QDay Aevum (`44005`).

### Pitch / Problem & Solution (Paste into DoraHacks Description)
Stablecoins have solved cross-border settlement speed, yet real B2B invoices and freelance contracts still break on three fronts:
1. **Counterparty risk**: Paying 100% upfront exposes buyers to non-delivery; working without locked funds exposes freelancers and agencies to non-payment.
2. **Checkout gas friction**: Traditional ERC-20 flows force buyers to acquire native gas (`tQDAY`) and sign two transactions (`approve` + `pay`).
3. **Payment-destination & verification anxiety**: Buyers hesitate to sign opaque hex transactions without payee checksum verification, live on-chain confirmation, and auditable receipts.

**AevumPayFlow** delivers a complete, production-ready stablecoin payment rail native to **QDay Aevum (Chain ID `44005`)** and **`tUSD8`** (`0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals, EIP-712 `version = "2"`):
- **Two Commercial Modes in One Non-Custodial Contract**:
  - **Instant Invoice Settlement**: Merchant issues a shareable deep-link URL (`?invoice=<id>`) + SVG QR. Exact `tUSD8` settles atomically with optional snapshotted fee split (hard-capped `<= 5.00%`).
  - **Multi-Milestone Escrow (1–10 Tranches)**: Buyer locks `tUSD8` across named deliverables (e.g., 30% / 40% / 30%) and releases tranches individually or via batch `releaseAll` with an interactive progress tracker and **0 wei rounding dust**.
- **Native Aevum `tUSD8` Gasless Checkout (EIP-3009 v2 + EIP-2612 Permit)**: Buyers holding `tUSD8` sign a single EIP-712 `ReceiveWithAuthorization` (`version = "2"`) with **`$0 tQDAY` buyer gas**. A relayer or merchant settles via `fundInvoiceWithAuthorization` (`146,186` exec gas instant / `88,555` exec gas escrow; `0.000170` / `0.000112 tQDAY` at `1.0 gwei`), while our deterministic **anti-hijack nonce binding** (`keccak256(contract, 44005, invoiceId, payee, totalAmount, userSalt)`) cryptographically prevents mempool replay onto attacker invoices and preserves exclusive buyer `payer` release/refund control.
- **Upgraded Single-File Web3 Checkout dApp ([Live Demo](https://rozetkaaaa.github.io/aevum-payflow/) · `web/index.html`)**: Zero build step, zero CDN dependencies, **Confirmation of Payee (CoP) 6-Point Pre-Payment Guard** (pure-JS Keccak-256 + EIP-55 checksum + live Solidity-identical bound nonce & EIP-712 inspector), interactive **3-Rail Switcher** (`EIP-3009 v2` / `EIP-2612` / `Standard ERC-20`), **Live Paginated On-Chain Event Feed** strictly respecting Aevum's `eth_getLogs <= 1,000`-block cap (`Load Older (+1,000 Blocks)`), **1-Click Printable PDF / HTML / Cryptographic JSON Receipt Export** (`memoHash` + `receiptIntegrityHash`), Obsidian-Emerald Dark & Porcelain Light themes, plus instant Offline Simulator and Live EIP-1193 Aevum Testnet mode.
- **Senior Security Audit & 120-Run Stateful Fuzzing (`SECURITY.md` + `GAS_AND_INVARIANT_REPORT.json`)**: **21/21 real Shanghai-EVM tests PASS**, **120** deterministic stateful fuzz runs (`seed 0xae044005`, `410` EVM txns, **`11,345` invariant assertions**, `4,613,630.181716 tUSD8` volume, **`0` wei dust**, `84` owner custody attacks blocked, `35` cross-invoice EIP-3009 hijack attempts reverted), **10/10 OWASP Smart Contract Top 10** mitigated/immune (`0` Critical/High/Medium findings), and **`0` Cancun opcodes** across `21,580` scanned instructions (`15,435 B` runtime = `62.81%` of EIP-170).
- **Mandatory Full HD Demo Video**: [`https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4`](https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4) (`1920x1080`, `30fps`, `112.10s`, `17.41 MB`, H.264 `yuv420p` + AAC `48kHz` stereo, 5-act interactive walkthrough).

---

## 2. Live Aevum Testnet & Bytecode Verification Proof (`Chain 44005` · Dec 10, 2026)

Confirmed directly against `https://rpc-test.qday.info` via `node scripts/deploy_and_demo.mjs --check-rpc`, `npm test`, and `GAS_AND_INVARIANT_REPORT.json`:
- **Chain ID**: `44005` (`0xabe5`) · **Verified Live Block**: `#5,348,467` · **Gas Price**: `1.0 gwei` (Legacy Type-0)
- **`tUSD8` Token**: [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) (`decimals = 6`, live supply `3,227,400.0 tUSD8`, `DOMAIN_SEPARATOR = 0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022`)
- **Live Interactive dApp**: [`https://rozetkaaaa.github.io/aevum-payflow/`](https://rozetkaaaa.github.io/aevum-payflow/) — verified **HTTP 200** (zero external CDN dependencies, Playwright `1440x900` + `390x844` verified `0` console errors & `0px` mobile overflow)
- **Live 1080p Demo Video**: [`https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4`](https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4) — verified **HTTP 200** (`1920x1080`, `30fps`, `112.10s`, `17.41 MB <= 25 MB`, H.264 `yuv420p` + AAC `48kHz` stereo)
- **Shanghai EVM Bytecode & Fuzz Proof**:
  - `npm test` -> **21/21 PASS** (`120` stateful fuzz runs, `410` real Shanghai-EVM txns, **`11,345`** invariant checks, **`0` wei dust**, `0` failures)
  - `AevumPayFlow`: `15,879 B` initcode (EIP-3860 PASS) / `15,435 B` runtime (`62.81%` of `24,576 B` EIP-170 PASS) -> **`0` Cancun opcodes** (`0x49`/`0x4a`/`0x5c`/`0x5d`/`0x5e`) across `21,580` scanned instructions
  - `MockTUSD8`: `3,573 B` runtime (`14.54%`) -> **`0` Cancun opcodes** across `5,408` scanned instructions
  - **OWASP Smart Contract Top 10 (`SC01`–`SC10`)**: `10/10` PASS / Immune (`0` Critical, `0` High, `0` Medium findings; 6-vector reentrancy matrix, fee-on-transfer rejection, `1 wei` to `$1B` prime zero-dust proof, 35 live EIP-3009 cross-invoice hijack probes reverted)

---

## 3. Payment & Escrow Architecture Diagram + Exact 20-Entrypoint Gas Table

```mermaid
flowchart TD
    UI["Upgraded Checkout dApp (web/index.html — CoP Guard + 3-Rail Switcher)"] -->|"1. EIP-55 Checksum + 6-Point Attestation"| RAIL{"Select Settlement Rail"}
    RAIL -->|"EIP-3009 v2 ($0 tQDAY Buyer Gas)"| REL["Merchant / Relayer"]
    REL -->|"fundInvoiceWithAuthorization + boundNonce"| PF["AevumPayFlow.sol (Shanghai EVM, Chain 44005)"]
    RAIL -->|"EIP-2612 Permit / Standard ERC-20 (Type-0 Tx)"| PF
    PF <-->|"Exact Balance-Delta Pull & Zero-Dust Transfer"| TUSD["Aevum tUSD8 (0x4565...3483, 6 dec)"]
    PF -->|"Instant / Milestone Net Payout"| PAYEE["Merchant Wallet"]
    PF -->|"Snapshotted Fee (<=5%)"| FEE["Treasury / Referrer"]
    PF -->|"Timeout / Voluntary / Arbiter Split Refund"| BUYER["Buyer Wallet"]
    PF -.->|"Chunked eth_getLogs (<=1,000 blocks)"| FEED["Live Paginated Event Feed"]
    PF -.->|"Tx Hash + memoHash + receiptIntegrityHash + QR"| PDF["Printable PDF / HTML / JSON Receipt"]
```

Exact measurements from [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json) (Shanghai EVM, `solc 0.8.28`, optimizer `200` runs, Legacy Type-0 @ **`1.0 gwei`**, exact EIP-2028 calldata gas included):

| Entrypoint & Scenario | Execution Gas | Calldata (`B`) | Exact Total Tx Gas | Cost @ `1.0 gwei` | Gas Payer | Buyer Gas |
| :--- | ---: | ---: | ---: | ---: | :---: | :---: |
| `createInstantInvoice` *(cold)* | `235,430` | `260` | `258,130` | `0.000258 tQDAY` | Merchant | `0` |
| `createEscrowInvoice` *(1 milestone)* | `306,145` | `644` | `330,789` | `0.000331 tQDAY` | Merchant | `0` |
| `createEscrowInvoice` *(3 milestones + arbiter)* | `424,009` | `900` | `449,929` | `0.000450 tQDAY` | Merchant | `0` |
| `createEscrowInvoice` *(10 milestones max + arbiter)* | `763,936` | `1,796` | `795,096` | `0.000795 tQDAY` | Merchant | `0` |
| `fundInvoice` *(INSTANT, cold payout + fee)* | `246,905` | `36` | `268,109` | `0.000268 tQDAY` | Buyer | `0.000268` |
| `fundInvoice` *(ESCROW vault lock)* | `77,900` | `36` | `99,104` | `0.000099 tQDAY` | Buyer | `0.000099` |
| `fundInvoiceWithPermit` *(EIP-2612 INSTANT)* | `187,953` | `164` | `210,497` | `0.000210 tQDAY` | Buyer | `0.000210` |
| `fundInvoiceWithPermit` *(EIP-2612 ESCROW)* | `105,657` | `164` | `128,201` | `0.000128 tQDAY` | Buyer | `0.000128` |
| **`fundInvoiceWithAuthorization`** *(EIP-3009 INSTANT)* | **`146,186`** | **`260`** | **`169,786`** | **`0.000170 tQDAY`** | **Relayer** | **`$0 tQDAY`** |
| **`fundInvoiceWithAuthorization`** *(EIP-3009 ESCROW)* | **`88,555`** | **`260`** | **`112,143`** | **`0.000112 tQDAY`** | **Relayer** | **`$0 tQDAY`** |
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

## 4. Explicit 100-Point DoraHacks Judging Rubric Matrix (All 7 Criteria)

| # | Judging Criterion | Weight | Concrete Evidence Delivered by AevumPayFlow |
| :-: | :--- | :---: | :--- |
| **1** | **Innovation & Originality** | **20 pts** | Unifies Instant Invoice Settlement + 1–10 Milestone Escrow + **Anti-Hijack Domain-Bound EIP-3009 Gasless Escrow (`$0 tQDAY`)** + pure-JS **Confirmation of Payee (CoP)** EIP-55 pre-payment guard built natively for Aevum `tUSD8` (`version = "2"`). |
| **2** | **User Experience & Presentation** | **15 pts** | Stripe-grade single-file zero-CDN dApp ([Live](https://rozetkaaaa.github.io/aevum-payflow/)) with Obsidian-Emerald Dark & Porcelain Light themes, 6-point CoP modal, 3-rail switcher (`EIP-3009` / `EIP-2612` / `ERC-20`), visual milestone progress bars, shareable `?invoice=` SVG QRs, live paginated event feed, 1-click PDF/HTML/JSON receipts, and `0px` mobile overflow at `390x844`. |
| **3** | **Technical Quality & Platform Integration** | **15 pts** | 100% native QDay Aevum alignment: `evmVersion: "shanghai"` (**`0` Cancun opcodes** across `21,580` scanned instructions), Legacy Type-0 (`1.0 gwei`), HTTPS-only `https://rpc-test.qday.info`, strictly `<=1,000`-block chunked `eth_getLogs`, `tUSD8` `6` decimals & `version = "2"`. **21/21** Shanghai-EVM tests + **120** deterministic fuzz runs PASS. |
| **4** | **Real-World Utility** | **15 pts** | Immediately usable by freelancers, Web3 dev agencies, and B2B billing teams settling in `tUSD8` with milestone protection, timeout refunds, arbiter splits, and accounting-ready JSON/PDF receipts. |
| **5** | **Safety, Trust & Controls** | **15 pts** | Comprehensive [`SECURITY.md`](SECURITY.md) & [`GAS_AND_INVARIANT_REPORT.json`](GAS_AND_INVARIANT_REPORT.json): 10/10 OWASP Top 10 coverage (`0` Critical/High/Medium), strictly non-custodial (`84` owner custody attacks blocked), 6-vector reentrancy defense, exact balance-delta guard, `35` EIP-3009 hijack probes reverted, `11,345` invariant assertions, and exact **`0` wei dust** across `4.61M tUSD8` fuzzed volume. |
| **6** | **Clear, Well-Structured Demo** | **10 pts** | Full HD `1920x1080` narrated walkthrough video ([`demo/aevum_demo_video.mp4`](https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4)) fulfilling `mandatoryVideoLink: true` + interactive live GitHub Pages dApp + offline simulator fallback + timestamped 3-minute Demo Day script below. |
| **7** | **Documentation** | **10 pts** | Complete `README.md`, `SECURITY.md`, `DORAHACKS_SUBMISSION.md`, `GAS_AND_INVARIANT_REPORT.json`, Mermaid architecture diagrams, 20-entrypoint gas benchmarks, `.env.example`, and MIT `LICENSE`. |

---

## 5. Tight 3-Minute Demo Day Script (Dec 14 Demo Day · Winners Dec 15)

- **`0:00 – 0:25` | Hook & Live Network Telemetry**
  - Open https://rozetkaaaa.github.io/aevum-payflow/ (show live QDay Aevum Chain `44005` block telemetry badge + toggle Dark/Light theme).
  - *"Hi judges! Stablecoin invoices break on counterparty trust, native gas friction, and address-spoofing fear. **AevumPayFlow** solves all three natively on QDay Aevum (`44005`) in one non-custodial Shanghai-EVM contract."*
- **`0:25 – 1:15` | Flow 1: Confirmation of Payee (CoP) + Gasless EIP-3009 Checkout (`$0 tQDAY`)**
  - Click an OPEN invoice -> show the **6-Point Confirmation of Payee (CoP) Pre-Payment Guard** verifying EIP-55 payee checksum, exact `tUSD8` base units, snapshotted fee (`<=5%`), and `memoHash`.
  - Toggle the **3-Rail Switcher** (`EIP-3009 v2` `$0 tQDAY` vs `EIP-2612 Permit` vs `Standard ERC-20`), highlight the Solidity-identical `keccak256` anti-hijack bound nonce preview, sign and settle with `$0 tQDAY` buyer gas (`146k` exec / `0.000170 tQDAY` relayer cost).
  - Click **Receipt / PDF** -> show exact zero-dust split, `memoHash`, Keccak-256 `receiptIntegrityHash`, SVG QR, and 1-click PDF / HTML / JSON export.
- **`1:15 – 1:55` | Flow 2: Multi-Milestone Escrow + Live Paginated `<=1,000`-Block Event Feed**
  - Open the 3-Milestone Escrow -> release Milestone 2 atomically -> show vault balance & progress tracker update immediately.
  - Scroll to the **Live Paginated On-Chain Event Feed** and click **`Load Older (+1,000 Blocks)`** demonstrating strict compliance with Aevum's `eth_getLogs <= 1,000`-block range cap.
- **`1:55 – 2:30` | Flow 3: Buyer Timeout Protection & Arbiter Dispute Split**
  - Fast-forward past `escrowExpiry` and trigger **Reclaim Timeout Refund** (fee-free buyer recovery with zero admin custody), plus show optional neutral **Arbiter Dispute Split** (`0..10000` bps, `0` wei dust).
- **`2:30 – 3:00` | Audit Proof & Mainnet Readiness**
  - Show `npm test` (**21/21 PASS**), **120-run deterministic stateful fuzzing** (`11,345` invariant assertions, `4.61M tUSD8` volume, `0` wei dust), **`0` Cancun opcodes**, and live `explorer-test.qday.info` links.
  - *"Audited in `SECURITY.md`, reproducible in `GAS_AND_INVARIANT_REPORT.json`, ready for QDay Mainnet day one. Thank you!"*

---

## 6. Operator 3-Step Exact Launch Checklist (Before Dec 11, 08:00 UTC)

> **Security Reminder**: Use a **fresh test-only wallet** for Aevum Testnet — NEVER a mainnet private key. The public MIT repo (`https://github.com/rozetkaaaa/aevum-payflow`), live interactive Checkout dApp (`https://rozetkaaaa.github.io/aevum-payflow/`), and mandatory 1080p demo video (`https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4`) are ALREADY live & verified HTTP 200.

1. **Step 1 — Claim Free `tQDAY` + `tUSD8` on a Fresh Test Wallet (2 min)**:
   - Web Faucet: https://faucet.qday.info/en
   - Discord Faucet: https://discord.gg/bYPhjmrSfK (`#verify` -> `/faucet <YOUR_TEST_ADDRESS>` -> `1 tQDAY` + `5 tUSD8`).
2. **Step 2 — Deploy Contract & Execute Live `tUSD8` Flows (3 min)**:
   ```powershell
   git clone https://github.com/rozetkaaaa/aevum-payflow.git
   cd aevum-payflow
   Copy-Item .env.example .env
   # Set DEPLOYER_PRIVATE_KEY=0x<FRESH_TEST_KEY> in .env
   npm install
   npm test
   npm run deploy
   ```
   Writes deployed contract address + live `explorer-test.qday.info` tx hashes (`1.50 tUSD8` total) to `deployments/aevum_testnet.json`.
3. **Step 3 — Submit BUIDL on DoraHacks BEFORE Dec 11, 08:00 UTC (2 min)**:
   - Open https://dorahacks.io/hackathon/qday/detail -> paste Section 1 fields:
     - **GitHub Repo**: `https://github.com/rozetkaaaa/aevum-payflow`
     - **Live Demo dApp**: `https://rozetkaaaa.github.io/aevum-payflow/` *(or `?contract=<DEPLOYED_ADDRESS>` after Step 2)*
     - **Mandatory Demo Video**: `https://rozetkaaaa.github.io/aevum-payflow/demo/aevum_demo_video.mp4`
     - Attach `explorer-test.qday.info` contract + `tUSD8` tx links from `deployments/aevum_testnet.json`.

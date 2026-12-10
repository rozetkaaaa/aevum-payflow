// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title Minimal ERC-20 & EIP-2612 Permit Interfaces (zero external dependencies)
interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function decimals() external view returns (uint8);
    function symbol() external view returns (string memory);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IERC20PermitMinimal {
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

interface IERC3009Minimal {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/**
 * @title AevumPayFlow
 * @notice Non-custodial ERC-20 (tUSD8) Instant Invoice & Milestone Escrow Settlement Protocol.
 * @dev Built cleanly from scratch with zero external dependencies for Aevum Builder Challenge #1.
 *
 * Security Invariants:
 *  - Strictly non-custodial: contract owner CANNOT withdraw, freeze, or redirect escrowed funds.
 *  - Snapshot fee terms: protocol fee bps & recipient are locked per-invoice at creation time (capped <= 5%).
 *  - Exact conservation of funds: for every settled/refunded invoice, releasedAmount + refundedAmount == totalAmount
 *    with zero rounding dust retained by the contract.
 *  - Checks-Effects-Interactions + ReentrancyGuard on all value-moving entrypoints.
 *  - Safe ERC-20 transfers compatible with both standard bool-returning and void-returning stablecoins,
 *    plus exact balance-delta verification on funding to reject fee-on-transfer underfunding.
 */
contract AevumPayFlow {
    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------

    uint16 public constant BPS_DENOMINATOR = 10_000;
    uint16 public constant MAX_FEE_BPS = 500; // Hard cap: 5.00%
    uint8 public constant MAX_MILESTONES = 10;
    uint64 public constant MAX_ESCROW_DURATION = 365 days;

    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    enum PaymentMode {
        INSTANT,
        ESCROW
    }

    enum Status {
        OPEN,
        FUNDED,
        COMPLETED,
        REFUNDED,
        CANCELLED,
        DISPUTED
    }

    struct Milestone {
        uint256 amount;
        bool released;
        string title;
    }

    struct EscrowParams {
        address payee;
        address expectedPayer;
        uint256[] milestoneAmounts;
        string[] milestoneTitles;
        uint64 payDeadline;
        uint64 escrowDuration;
        address arbiter;
        address customFeeRecipient;
        uint16 customFeeBps;
        bytes32 memoHash;
        string referenceText;
    }

    struct Invoice {
        uint256 id;
        address payee;
        address expectedPayer; // address(0) = open shareable payment link
        address payer;         // populated once funded
        address arbiter;       // optional address(0) = pure trustless timeout escrow
        address feeRecipient;  // snapshotted at creation
        uint256 totalAmount;
        uint256 releasedAmount;
        uint256 refundedAmount;
        uint64 createdAt;
        uint64 payDeadline;    // 0 = no funding deadline
        uint64 escrowDuration; // seconds after funding before buyer can reclaim unreleased funds
        uint64 fundedAt;
        uint64 escrowExpiry;   // fundedAt + escrowDuration
        uint16 feeBps;         // snapshotted at creation (<= MAX_FEE_BPS)
        PaymentMode mode;
        Status status;
        bytes32 memoHash;      // keccak256 of off-chain invoice JSON / receipt metadata
        string referenceText;  // human-readable reference e.g. "INV-2026-001"
    }

    struct ProtocolStats {
        uint256 totalInvoices;
        uint256 totalVolumeFunded;
        uint256 totalVolumeReleased;
        uint256 totalVolumeRefunded;
        uint256 totalFeesCollected;
        uint256 activeEscrowBalance;
    }

    // -------------------------------------------------------------------------
    // State Variables
    // -------------------------------------------------------------------------

    IERC20Minimal public immutable token;
    address public owner;
    address public defaultFeeRecipient;
    uint16 public defaultFeeBps;

    uint256 private _reentrancyStatus;
    uint256 public nextInvoiceId;

    uint256 public totalVolumeFunded;
    uint256 public totalVolumeReleased;
    uint256 public totalVolumeRefunded;
    uint256 public totalFeesCollected;

    mapping(uint256 => Invoice) private _invoices;
    mapping(uint256 => Milestone[]) private _milestones;
    mapping(address => uint256[]) private _payeeInvoices;
    mapping(address => uint256[]) private _payerInvoices;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event InvoiceCreated(
        uint256 indexed invoiceId,
        address indexed payee,
        address indexed expectedPayer,
        PaymentMode mode,
        uint256 totalAmount,
        uint256 milestoneCount,
        uint64 payDeadline,
        uint64 escrowDuration,
        address arbiter,
        uint16 feeBps,
        bytes32 memoHash,
        string referenceText
    );

    event InvoiceFunded(
        uint256 indexed invoiceId,
        address indexed payer,
        address indexed payee,
        uint256 amount,
        PaymentMode mode,
        uint64 escrowExpiry
    );

    event GaslessPaymentRelayed(
        uint256 indexed invoiceId,
        address indexed payer,
        address indexed relayer,
        bytes32 authNonce
    );

    event InstantSettled(
        uint256 indexed invoiceId,
        address indexed payer,
        address indexed payee,
        uint256 grossAmount,
        uint256 netToPayee,
        uint256 feeAmount
    );

    event MilestoneReleased(
        uint256 indexed invoiceId,
        uint256 indexed milestoneIndex,
        address indexed payee,
        uint256 grossAmount,
        uint256 netToPayee,
        uint256 feeAmount
    );

    event InvoiceCompleted(
        uint256 indexed invoiceId,
        uint256 totalReleased
    );

    event InvoiceRefunded(
        uint256 indexed invoiceId,
        address indexed payer,
        uint256 refundedAmount,
        bool byMerchant
    );

    event InvoiceCancelled(
        uint256 indexed invoiceId,
        address indexed payee
    );

    event DisputeRaised(
        uint256 indexed invoiceId,
        address indexed raisedBy,
        address indexed arbiter,
        string reason
    );

    event DisputeResolved(
        uint256 indexed invoiceId,
        address indexed arbiter,
        uint16 payeeBps,
        uint256 payeeNet,
        uint256 payerRefund,
        uint256 feeAmount
    );

    event DefaultFeeConfigUpdated(address indexed feeRecipient, uint16 feeBps);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------

    error ZeroAddress();
    error InvalidAmount();
    error InvalidFeeConfig();
    error InvalidMilestones();
    error InvalidDeadline();
    error InvalidArbiter();
    error InvoiceNotFound();
    error InvalidStatus(Status current, Status expected);
    error Unauthorized();
    error PaymentDeadlineExpired();
    error EscrowNotExpired();
    error MilestoneAlreadyReleased();
    error MilestoneOutOfBounds();
    error NothingToReleaseOrRefund();
    error NoArbiterConfigured();
    error InvalidBps();
    error ReentrancyDetected();
    error TokenTransferFailed();
    error UnexpectedTransferAmount(uint256 expected, uint256 actual);

    // -------------------------------------------------------------------------
    // Modifiers
    // -------------------------------------------------------------------------

    modifier nonReentrant() {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyDetected();
        _reentrancyStatus = _ENTERED;
        _;
        _reentrancyStatus = _NOT_ENTERED;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    /// @param token_ Address of the settlement ERC-20 stablecoin (e.g., Aevum tUSD8).
    /// @param defaultFeeRecipient_ Optional default protocol/platform fee recipient.
    /// @param defaultFeeBps_ Default protocol fee in basis points (0..500; 100 = 1.00%).
    constructor(
        address token_,
        address defaultFeeRecipient_,
        uint16 defaultFeeBps_
    ) {
        if (token_ == address(0)) revert ZeroAddress();
        if (defaultFeeBps_ > MAX_FEE_BPS) revert InvalidFeeConfig();
        if (defaultFeeBps_ > 0 && defaultFeeRecipient_ == address(0)) revert InvalidFeeConfig();

        token = IERC20Minimal(token_);
        owner = msg.sender;
        defaultFeeRecipient = defaultFeeRecipient_;
        defaultFeeBps = defaultFeeBps_;
        _reentrancyStatus = _NOT_ENTERED;
        nextInvoiceId = 1;
    }

    // -------------------------------------------------------------------------
    // Invoice Creation
    // -------------------------------------------------------------------------

    /**
     * @notice Create an instant-settlement stablecoin invoice.
     * @param payee Receiver of funds (pass address(0) to default to msg.sender).
     * @param expectedPayer Optional pinned payer (address(0) for open shareable link).
     * @param amount Total tUSD8 base units due.
     * @param payDeadline Unix timestamp after which payment is rejected (0 = never expires).
     * @param memoHash Hash of off-chain invoice line items / receipt payload.
     * @param referenceText Short human-readable invoice code or label.
     * @return invoiceId Newly created sequential invoice ID.
     */
    function createInstantInvoice(
        address payee,
        address expectedPayer,
        uint256 amount,
        uint64 payDeadline,
        bytes32 memoHash,
        string calldata referenceText
    ) external returns (uint256 invoiceId) {
        address resolvedPayee = payee == address(0) ? msg.sender : payee;
        if (amount == 0) revert InvalidAmount();
        if (payDeadline != 0 && payDeadline <= block.timestamp) revert InvalidDeadline();

        uint16 feeBps = defaultFeeBps;
        address feeRec = defaultFeeRecipient;
        if (feeBps > MAX_FEE_BPS) revert InvalidFeeConfig();
        if (feeBps > 0 && feeRec == address(0)) revert InvalidFeeConfig();

        invoiceId = nextInvoiceId++;
        Invoice storage inv = _invoices[invoiceId];
        inv.id = invoiceId;
        inv.payee = resolvedPayee;
        inv.expectedPayer = expectedPayer;
        inv.feeRecipient = feeRec;
        inv.totalAmount = amount;
        inv.createdAt = uint64(block.timestamp);
        inv.payDeadline = payDeadline;
        inv.feeBps = feeBps;
        inv.mode = PaymentMode.INSTANT;
        inv.status = Status.OPEN;
        inv.memoHash = memoHash;
        inv.referenceText = referenceText;

        _payeeInvoices[resolvedPayee].push(invoiceId);
        _emitInvoiceCreated(invoiceId, 0);
    }

    /**
     * @notice Create a non-custodial milestone escrow invoice.
     * @param p Structured escrow parameters (1..10 milestones, deadlines, optional arbiter & custom fee split).
     */
    function createEscrowInvoice(EscrowParams calldata p) external returns (uint256 invoiceId) {
        uint256 count = p.milestoneAmounts.length;
        if (count == 0 || count > MAX_MILESTONES || count != p.milestoneTitles.length) {
            revert InvalidMilestones();
        }
        if (p.payDeadline != 0 && p.payDeadline <= block.timestamp) revert InvalidDeadline();
        if (p.escrowDuration == 0 || p.escrowDuration > MAX_ESCROW_DURATION) {
            revert InvalidDeadline();
        }

        address resolvedPayee = p.payee == address(0) ? msg.sender : p.payee;
        if (p.arbiter != address(0)) {
            if (p.arbiter == resolvedPayee || (p.expectedPayer != address(0) && p.arbiter == p.expectedPayer)) {
                revert InvalidArbiter();
            }
        }

        address feeRec = p.customFeeRecipient;
        uint16 feeBps = p.customFeeBps;
        if (feeRec == address(0) && feeBps == 0) {
            feeRec = defaultFeeRecipient;
            feeBps = defaultFeeBps;
        }
        if (feeBps > MAX_FEE_BPS) revert InvalidFeeConfig();
        if (feeBps > 0 && feeRec == address(0)) revert InvalidFeeConfig();

        uint256 sum = 0;
        for (uint256 i = 0; i < count; i++) {
            uint256 amt = p.milestoneAmounts[i];
            if (amt == 0) revert InvalidAmount();
            sum += amt;
        }

        invoiceId = nextInvoiceId++;
        Invoice storage inv = _invoices[invoiceId];
        inv.id = invoiceId;
        inv.payee = resolvedPayee;
        inv.expectedPayer = p.expectedPayer;
        inv.arbiter = p.arbiter;
        inv.feeRecipient = feeRec;
        inv.totalAmount = sum;
        inv.createdAt = uint64(block.timestamp);
        inv.payDeadline = p.payDeadline;
        inv.escrowDuration = p.escrowDuration;
        inv.feeBps = feeBps;
        inv.mode = PaymentMode.ESCROW;
        inv.status = Status.OPEN;
        inv.memoHash = p.memoHash;
        inv.referenceText = p.referenceText;

        Milestone[] storage msList = _milestones[invoiceId];
        for (uint256 i = 0; i < count; i++) {
            msList.push(
                Milestone({
                    amount: p.milestoneAmounts[i],
                    released: false,
                    title: p.milestoneTitles[i]
                })
            );
        }

        _payeeInvoices[resolvedPayee].push(invoiceId);
        _emitInvoiceCreated(invoiceId, count);
    }

    function _emitInvoiceCreated(uint256 invoiceId, uint256 milestoneCount) internal {
        Invoice storage inv = _invoices[invoiceId];
        emit InvoiceCreated(
            invoiceId,
            inv.payee,
            inv.expectedPayer,
            inv.mode,
            inv.totalAmount,
            milestoneCount,
            inv.payDeadline,
            inv.escrowDuration,
            inv.arbiter,
            inv.feeBps,
            inv.memoHash,
            inv.referenceText
        );
    }

    // -------------------------------------------------------------------------
    // Funding & Instant Settlement
    // -------------------------------------------------------------------------

    /**
     * @notice Fund an OPEN invoice with tUSD8 (requires prior ERC-20 approve).
     *         If mode == INSTANT, settles immediately to payee (+ optional fee split).
     *         If mode == ESCROW, locks tUSD8 in non-custodial escrow until milestones release or timeout.
     */
    function fundInvoice(uint256 invoiceId) external nonReentrant {
        _fundInvoice(invoiceId, msg.sender, false, 0, 0, bytes32(0), 0, bytes32(0), bytes32(0));
    }

    /**
     * @notice Single-transaction EIP-2612 permit + fund for tokens supporting permit() (like Aevum tUSD8).
     */
    function fundInvoiceWithPermit(
        uint256 invoiceId,
        uint256 permitDeadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        IERC20PermitMinimal(address(token)).permit(
            msg.sender,
            address(this),
            inv.totalAmount,
            permitDeadline,
            v,
            r,
            s
        );
        _fundInvoice(invoiceId, msg.sender, false, 0, 0, bytes32(0), 0, bytes32(0), bytes32(0));
    }

    /**
     * @notice Gasless EIP-3009 invoice payment (supported natively by Aevum tUSD8!).
     *         Any relayer (or the merchant) can submit the buyer's signed ReceiveWithAuthorization
     *         so buyers holding tUSD8 need ZERO tQDAY gas to pay or fund escrow.
     * @dev Anti-hijack protection: the EIP-3009 `nonce` MUST equal
     *      `computeAuthorizationNonce(invoiceId, userSalt)`, cryptographically binding the
     *      signature to this contract, chainId (44005), invoiceId, payee, and exact totalAmount.
     *      The actual signer `from` is recorded as `inv.payer` (retaining release/refund rights).
     */
    function fundInvoiceWithAuthorization(
        uint256 invoiceId,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 userSalt,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        if (from == address(0)) revert ZeroAddress();
        bytes32 boundNonce = computeAuthorizationNonce(invoiceId, userSalt);
        _fundInvoice(invoiceId, from, true, validAfter, validBefore, boundNonce, v, r, s);
        emit GaslessPaymentRelayed(invoiceId, from, msg.sender, boundNonce);
    }

    /**
     * @notice Deterministic EIP-3009 nonce binding a buyer's gasless authorization to one exact invoice.
     */
    function computeAuthorizationNonce(uint256 invoiceId, bytes32 userSalt)
        public
        view
        returns (bytes32)
    {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        return keccak256(
            abi.encode(
                address(this),
                block.chainid,
                invoiceId,
                inv.payee,
                inv.totalAmount,
                userSalt
            )
        );
    }

    function _fundInvoice(
        uint256 invoiceId,
        address payer,
        bool useEip3009,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 authNonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) internal {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.OPEN) revert InvalidStatus(inv.status, Status.OPEN);
        if (inv.payDeadline != 0 && block.timestamp > inv.payDeadline) {
            revert PaymentDeadlineExpired();
        }
        if (inv.expectedPayer != address(0) && payer != inv.expectedPayer) {
            revert Unauthorized();
        }
        if (inv.arbiter != address(0) && payer == inv.arbiter) {
            revert InvalidArbiter();
        }

        uint256 amount = inv.totalAmount;
        inv.payer = payer;
        inv.fundedAt = uint64(block.timestamp);
        _payerInvoices[payer].push(invoiceId);
        totalVolumeFunded += amount;

        if (inv.mode == PaymentMode.INSTANT) {
            inv.status = Status.COMPLETED;
            inv.releasedAmount = amount;

            (uint256 netAmount, uint256 feeAmount) = _computeSplit(amount, inv.feeBps);
            totalVolumeReleased += amount;
            totalFeesCollected += feeAmount;

            emit InvoiceFunded(invoiceId, payer, inv.payee, amount, PaymentMode.INSTANT, 0);
            emit InstantSettled(invoiceId, payer, inv.payee, amount, netAmount, feeAmount);
            emit InvoiceCompleted(invoiceId, amount);

            if (useEip3009) {
                _safeReceiveExactWithAuthorization(payer, amount, validAfter, validBefore, authNonce, v, r, s);
            } else {
                _safePullExact(payer, amount);
            }
            _safeTransfer(inv.payee, netAmount);
            if (feeAmount > 0) {
                _safeTransfer(inv.feeRecipient, feeAmount);
            }
        } else {
            uint64 expiry = uint64(block.timestamp) + inv.escrowDuration;
            inv.escrowExpiry = expiry;
            inv.status = Status.FUNDED;

            emit InvoiceFunded(invoiceId, payer, inv.payee, amount, PaymentMode.ESCROW, expiry);

            if (useEip3009) {
                _safeReceiveExactWithAuthorization(payer, amount, validAfter, validBefore, authNonce, v, r, s);
            } else {
                _safePullExact(payer, amount);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Escrow Release, Refunds, Cancellation & Dispute Resolution
    // -------------------------------------------------------------------------

    /**
     * @notice Buyer releases a specific milestone tranche to the payee.
     */
    function releaseMilestone(uint256 invoiceId, uint256 milestoneIndex) external nonReentrant {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.FUNDED) revert InvalidStatus(inv.status, Status.FUNDED);
        if (msg.sender != inv.payer) revert Unauthorized();

        Milestone[] storage list = _milestones[invoiceId];
        if (milestoneIndex >= list.length) revert MilestoneOutOfBounds();

        Milestone storage ms = list[milestoneIndex];
        if (ms.released) revert MilestoneAlreadyReleased();

        uint256 gross = ms.amount;
        ms.released = true;
        inv.releasedAmount += gross;

        (uint256 netAmount, uint256 feeAmount) = _computeSplit(gross, inv.feeBps);
        totalVolumeReleased += gross;
        totalFeesCollected += feeAmount;

        bool finished = (inv.releasedAmount + inv.refundedAmount == inv.totalAmount);
        if (finished) {
            inv.status = Status.COMPLETED;
        }

        emit MilestoneReleased(invoiceId, milestoneIndex, inv.payee, gross, netAmount, feeAmount);
        if (finished) {
            emit InvoiceCompleted(invoiceId, inv.releasedAmount);
        }

        _safeTransfer(inv.payee, netAmount);
        if (feeAmount > 0) {
            _safeTransfer(inv.feeRecipient, feeAmount);
        }
    }

    /**
     * @notice Buyer releases ALL remaining unreleased milestones in a single transaction.
     */
    function releaseAll(uint256 invoiceId) external nonReentrant {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.FUNDED) revert InvalidStatus(inv.status, Status.FUNDED);
        if (msg.sender != inv.payer) revert Unauthorized();

        Milestone[] storage list = _milestones[invoiceId];
        uint256 totalGross = 0;
        uint256 totalNet = 0;
        uint256 totalFee = 0;

        for (uint256 i = 0; i < list.length; i++) {
            if (!list[i].released) {
                uint256 gross = list[i].amount;
                list[i].released = true;
                (uint256 netAmount, uint256 feeAmount) = _computeSplit(gross, inv.feeBps);
                totalGross += gross;
                totalNet += netAmount;
                totalFee += feeAmount;
                emit MilestoneReleased(invoiceId, i, inv.payee, gross, netAmount, feeAmount);
            }
        }

        if (totalGross == 0) revert NothingToReleaseOrRefund();

        inv.releasedAmount += totalGross;
        inv.status = Status.COMPLETED;
        totalVolumeReleased += totalGross;
        totalFeesCollected += totalFee;

        emit InvoiceCompleted(invoiceId, inv.releasedAmount);

        _safeTransfer(inv.payee, totalNet);
        if (totalFee > 0) {
            _safeTransfer(inv.feeRecipient, totalFee);
        }
    }

    /**
     * @notice Buyer reclaims all unreleased escrowed tUSD8 after escrowExpiry timeout.
     */
    function refundExpired(uint256 invoiceId) external nonReentrant {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.FUNDED) revert InvalidStatus(inv.status, Status.FUNDED);
        if (msg.sender != inv.payer) revert Unauthorized();
        if (block.timestamp < inv.escrowExpiry) revert EscrowNotExpired();

        uint256 remaining = inv.totalAmount - inv.releasedAmount - inv.refundedAmount;
        if (remaining == 0) revert NothingToReleaseOrRefund();

        inv.refundedAmount += remaining;
        inv.status = Status.REFUNDED;
        totalVolumeRefunded += remaining;

        emit InvoiceRefunded(invoiceId, inv.payer, remaining, false);

        _safeTransfer(inv.payer, remaining);
    }

    /**
     * @notice Payee voluntarily refunds all unreleased escrowed tUSD8 back to buyer (fee-free).
     */
    function merchantRefund(uint256 invoiceId) external nonReentrant {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.FUNDED && inv.status != Status.DISPUTED) {
            revert InvalidStatus(inv.status, Status.FUNDED);
        }
        if (msg.sender != inv.payee) revert Unauthorized();

        uint256 remaining = inv.totalAmount - inv.releasedAmount - inv.refundedAmount;
        if (remaining == 0) revert NothingToReleaseOrRefund();

        inv.refundedAmount += remaining;
        inv.status = Status.REFUNDED;
        totalVolumeRefunded += remaining;

        emit InvoiceRefunded(invoiceId, inv.payer, remaining, true);

        _safeTransfer(inv.payer, remaining);
    }

    /**
     * @notice Payee cancels an unfunded OPEN invoice so it can no longer be paid.
     */
    function cancelInvoice(uint256 invoiceId) external {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.OPEN) revert InvalidStatus(inv.status, Status.OPEN);
        if (msg.sender != inv.payee) revert Unauthorized();

        inv.status = Status.CANCELLED;
        emit InvoiceCancelled(invoiceId, inv.payee);
    }

    /**
     * @notice Either payer or payee raises a dispute on a FUNDED escrow when an arbiter is configured.
     *         Freezes unilateral timeout refund until arbiter resolves (or payee voluntarily refunds).
     */
    function raiseDispute(uint256 invoiceId, string calldata reason) external {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.FUNDED) revert InvalidStatus(inv.status, Status.FUNDED);
        if (inv.arbiter == address(0)) revert NoArbiterConfigured();
        if (msg.sender != inv.payer && msg.sender != inv.payee) revert Unauthorized();

        uint256 remaining = inv.totalAmount - inv.releasedAmount - inv.refundedAmount;
        if (remaining == 0) revert NothingToReleaseOrRefund();

        inv.status = Status.DISPUTED;
        emit DisputeRaised(invoiceId, msg.sender, inv.arbiter, reason);
    }

    /**
     * @notice Configured arbiter splits remaining unreleased escrow between payee and payer.
     * @param payeeBps Share of remaining funds awarded to payee (0 = 100% buyer refund, 10000 = 100% payee).
     */
    function resolveDispute(uint256 invoiceId, uint16 payeeBps) external nonReentrant {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.DISPUTED) revert InvalidStatus(inv.status, Status.DISPUTED);
        if (msg.sender != inv.arbiter) revert Unauthorized();
        if (payeeBps > BPS_DENOMINATOR) revert InvalidBps();

        uint256 remaining = inv.totalAmount - inv.releasedAmount - inv.refundedAmount;
        if (remaining == 0) revert NothingToReleaseOrRefund();

        uint256 payeeGross = (remaining * payeeBps) / BPS_DENOMINATOR;
        uint256 payerRefund = remaining - payeeGross;

        (uint256 payeeNet, uint256 feeAmount) = _computeSplit(payeeGross, inv.feeBps);

        inv.releasedAmount += payeeGross;
        inv.refundedAmount += payerRefund;
        inv.status = payeeGross == 0 ? Status.REFUNDED : Status.COMPLETED;

        totalVolumeReleased += payeeGross;
        totalVolumeRefunded += payerRefund;
        totalFeesCollected += feeAmount;

        emit DisputeResolved(invoiceId, msg.sender, payeeBps, payeeNet, payerRefund, feeAmount);

        if (payeeNet > 0) {
            _safeTransfer(inv.payee, payeeNet);
        }
        if (feeAmount > 0) {
            _safeTransfer(inv.feeRecipient, feeAmount);
        }
        if (payerRefund > 0) {
            _safeTransfer(inv.payer, payerRefund);
        }
    }

    // -------------------------------------------------------------------------
    // Governance (Future Invoices Only — Never Affects Existing Escrows)
    // -------------------------------------------------------------------------

    function setDefaultFeeConfig(address newRecipient, uint16 newFeeBps) external onlyOwner {
        if (newFeeBps > MAX_FEE_BPS) revert InvalidFeeConfig();
        if (newFeeBps > 0 && newRecipient == address(0)) revert InvalidFeeConfig();
        defaultFeeRecipient = newRecipient;
        defaultFeeBps = newFeeBps;
        emit DefaultFeeConfigUpdated(newRecipient, newFeeBps);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        address prev = owner;
        owner = newOwner;
        emit OwnershipTransferred(prev, newOwner);
    }

    // -------------------------------------------------------------------------
    // Read / View Helpers
    // -------------------------------------------------------------------------

    function getInvoice(uint256 invoiceId) external view returns (Invoice memory) {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        return inv;
    }

    function getMilestones(uint256 invoiceId) external view returns (Milestone[] memory) {
        _getInvoiceStorage(invoiceId);
        return _milestones[invoiceId];
    }

    function getRemainingEscrow(uint256 invoiceId) external view returns (uint256) {
        Invoice storage inv = _getInvoiceStorage(invoiceId);
        if (inv.status != Status.FUNDED && inv.status != Status.DISPUTED) {
            return 0;
        }
        return inv.totalAmount - inv.releasedAmount - inv.refundedAmount;
    }

    function getInvoicesByPayee(address payee) external view returns (uint256[] memory) {
        return _payeeInvoices[payee];
    }

    function getInvoicesByPayer(address payer) external view returns (uint256[] memory) {
        return _payerInvoices[payer];
    }

    function getProtocolStats() external view returns (ProtocolStats memory) {
        uint256 active = totalVolumeFunded - totalVolumeReleased - totalVolumeRefunded;
        return ProtocolStats({
            totalInvoices: nextInvoiceId - 1,
            totalVolumeFunded: totalVolumeFunded,
            totalVolumeReleased: totalVolumeReleased,
            totalVolumeRefunded: totalVolumeRefunded,
            totalFeesCollected: totalFeesCollected,
            activeEscrowBalance: active
        });
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------

    function _getInvoiceStorage(uint256 invoiceId) internal view returns (Invoice storage inv) {
        inv = _invoices[invoiceId];
        if (inv.id == 0) revert InvoiceNotFound();
    }

    function _computeSplit(uint256 gross, uint16 feeBps)
        internal
        pure
        returns (uint256 netAmount, uint256 feeAmount)
    {
        if (feeBps == 0 || gross == 0) {
            return (gross, 0);
        }
        feeAmount = (gross * feeBps) / BPS_DENOMINATOR;
        netAmount = gross - feeAmount;
    }

    function _safePullExact(address from, uint256 amount) internal {
        uint256 beforeBal = token.balanceOf(address(this));
        (bool ok, bytes memory data) = address(token).call(
            abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, address(this), amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) {
            revert TokenTransferFailed();
        }
        uint256 afterBal = token.balanceOf(address(this));
        uint256 received = afterBal - beforeBal;
        if (received != amount) {
            revert UnexpectedTransferAmount(amount, received);
        }
    }

    function _safeReceiveExactWithAuthorization(
        address from,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 authNonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) internal {
        uint256 beforeBal = token.balanceOf(address(this));
        IERC3009Minimal(address(token)).receiveWithAuthorization(
            from,
            address(this),
            amount,
            validAfter,
            validBefore,
            authNonce,
            v,
            r,
            s
        );
        uint256 afterBal = token.balanceOf(address(this));
        uint256 received = afterBal - beforeBal;
        if (received != amount) {
            revert UnexpectedTransferAmount(amount, received);
        }
    }

    function _safeTransfer(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory data) = address(token).call(
            abi.encodeWithSelector(IERC20Minimal.transfer.selector, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) {
            revert TokenTransferFailed();
        }
    }
}

const mongoose = require("mongoose");

const billLotItemSchema = new mongoose.Schema(
  {
    lotId: { type: String, default: "" },
    lotNo: { type: String, default: "" },
    designNo: { type: String, default: "" },
    suitComponent: { type: String, default: "main" },
    isRework: { type: Boolean, default: false },
    quantity: { type: Number, default: 0 },
    rate: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    preBillRate: { type: Number, default: null },
    preBillAmount: { type: Number, default: null },
    preBillStatus: { type: String, default: null },
    preBillChildStatus: { type: String, default: null },
    note: { type: String, default: "" },
  },
  { _id: false },
);

const unpaidPreviousBillSchema = new mongoose.Schema(
  {
    billNo: { type: String, default: "" },
    amount: { type: Number, default: 0 },
    note: { type: String, default: "" },
  },
  { _id: false },
);

const billPaymentReceivedSchema = new mongoose.Schema(
  {
    paymentId: { type: String, default: "" },
    date: { type: String, default: "" },
    amount: { type: Number, default: 0 },
    note: { type: String, default: "" },
  },
  { _id: false },
);

const billDeductionSchema = new mongoose.Schema(
  {
    title: { type: String, default: "" },
    amount: { type: Number, default: 0 },
  },
  { _id: false },
);

const postBillSettlementSchema = new mongoose.Schema(
  {
    paymentId: { type: String, default: "" },
    date: { type: String, default: "" },
    amount: { type: Number, default: 0 },
    kind: { type: String, enum: ["cash", "claim"], default: "cash" },
    note: { type: String, default: "" },
  },
  { _id: false },
);

const billAuditEntrySchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    action: {
      type: String,
      enum: ["created", "updated", "post_bill_settlement", "cascade_recalc"],
      default: "updated",
    },
    actorName: { type: String, default: "" },
    summary: { type: String, default: "" },
    oldGrandTotal: { type: Number, default: null },
    newGrandTotal: { type: Number, default: null },
    oldCurrentTotal: { type: Number, default: null },
    newCurrentTotal: { type: Number, default: null },
  },
  { _id: false },
);

const ownerBillSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    businessOwnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BusinessOwner",
      required: true,
      index: true,
    },
    bookNo: {
      type: Number,
      default: 1,
      min: 1,
    },
    billNo: {
      type: Number,
      required: true,
      min: 1,
    },
    date: {
      type: String, // YYYY-MM-DD
      required: true,
    },
    ownerName: {
      type: String,
      default: "",
    },
    // Array of lot items included in this bill
    lots: [billLotItemSchema],
    currentBillTotal: {
      type: Number,
      default: 0,
    },
    // Unsettled previous bills included (e.g. Bill #71 = ₨1,642,416)
    unpaidPreviousBills: [unpaidPreviousBillSchema],
    unpaidPreviousBillsTotal: {
      type: Number,
      default: 0,
    },
    // Sabqa Baqaya brought forward from last bill
    sabqaBaqaya: {
      type: Number,
      default: 0,
    },
    grossTotal: {
      type: Number,
      default: 0,
    },
    // Online or cash payments received
    paymentsReceived: [billPaymentReceivedSchema],
    totalPaymentsReceived: {
      type: Number,
      default: 0,
    },
    subTotalAfterPayments: {
      type: Number,
      default: 0,
    },
    // Deductions / Katotiyan (Dhaga, Kapra cut, Discount, etc.)
    deductions: [billDeductionSchema],
    totalDeductions: {
      type: Number,
      default: 0,
    },
    // Original Issued Net Payable before any post-bill cash/claim settlements
    issuedNetPayable: {
      type: Number,
      default: null,
    },
    // Post-bill settlements (cash/claims applied directly against this finalized bill)
    postBillSettlements: {
      type: [postBillSettlementSchema],
      default: [],
    },
    totalPostBillCash: {
      type: Number,
      default: 0,
    },
    totalPostBillClaims: {
      type: Number,
      default: 0,
    },
    totalPostBillSettled: {
      type: Number,
      default: 0,
    },
    // Final Closing Grand Total Baqaya carried forward to the next bill
    grandTotalBaqaya: {
      type: Number,
      required: true,
      default: 0,
    },
    status: {
      type: String,
      enum: ["draft", "finalized"],
      default: "finalized",
    },
    notes: {
      type: String,
      default: "",
    },
    // Lightweight edit / settlement audit history (newest entries capped at 50)
    auditLog: {
      type: [billAuditEntrySchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

ownerBillSchema.index(
  { userId: 1, businessOwnerId: 1, bookNo: 1, billNo: 1 },
  { unique: true }
);
ownerBillSchema.index({ userId: 1, "lots.lotId": 1 });
ownerBillSchema.index({ userId: 1, "paymentsReceived.paymentId": 1 });
ownerBillSchema.index({ userId: 1, "postBillSettlements.paymentId": 1 });
ownerBillSchema.index({ userId: 1, bookNo: -1, billNo: -1, createdAt: -1 });

module.exports = mongoose.model("OwnerBill", ownerBillSchema);

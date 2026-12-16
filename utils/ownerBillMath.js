const { toIsoDateString } = require("./dateHelpers");

const toSafeNum = (val) => {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Pure sanitization + accounting calculation for an OwnerBill payload.
 * Guarantees zero double-deduction between `paymentsReceived` and `postBillSettlements`,
 * and preserves backwards compatibility when `postBillSettlements` is omitted or empty.
 */
const sanitizeBillPayload = (body = {}) => {
  const bookNo = Math.max(1, Math.floor(toSafeNum(body.bookNo || 1)));
  const billNo = Math.max(1, Math.floor(toSafeNum(body.billNo || 1)));
  const date =
    String(body.date || "").trim() || toIsoDateString(new Date());
  const ownerName = String(body.ownerName || "").trim();
  const notes = String(body.notes || "");
  const status = body.status === "draft" ? "draft" : "finalized";

  const lots = (Array.isArray(body.lots) ? body.lots : []).map((l) => {
    const qty = Math.max(0, toSafeNum(l?.quantity));
    const rate = Math.max(0, toSafeNum(l?.rate));
    const amount = Math.max(0, toSafeNum(l?.amount));
    return {
      lotId: String(l?.lotId || "").trim(),
      lotNo: String(l?.lotNo || l?.lotNumber || "").trim(),
      designNo: String(l?.designNo || "").trim(),
      suitComponent: String(l?.suitComponent || "main").trim(),
      isRework: Boolean(l?.isRework),
      quantity: qty,
      rate,
      amount,
      ...(l?.preBillRate != null ? { preBillRate: toSafeNum(l.preBillRate) } : {}),
      ...(l?.preBillAmount != null ? { preBillAmount: toSafeNum(l.preBillAmount) } : {}),
      ...(l?.preBillStatus ? { preBillStatus: String(l.preBillStatus).trim().toLowerCase() } : {}),
      ...(l?.preBillChildStatus
        ? { preBillChildStatus: String(l.preBillChildStatus).trim().toLowerCase() }
        : {}),
      note: String(l?.note || ""),
    };
  });

  const unpaidPreviousBills = (
    Array.isArray(body.unpaidPreviousBills) ? body.unpaidPreviousBills : []
  ).map((b) => ({
    billNo: String(b?.billNo || "").trim(),
    amount: Math.max(0, toSafeNum(b?.amount)),
    note: String(b?.note || ""),
  }));

  const paymentsReceived = (
    Array.isArray(body.paymentsReceived) ? body.paymentsReceived : []
  ).map((p) => ({
    paymentId: String(p?.paymentId || "").trim(),
    date: String(p?.date || "").trim() || date,
    amount: Math.max(0, toSafeNum(p?.amount)),
    note: String(p?.note || "Online / Cash received"),
  }));

  const inBillPayIds = new Set(
    paymentsReceived.map((p) => p.paymentId).filter(Boolean),
  );
  const seenPostPayIds = new Set();

  const postBillSettlements = [];
  for (const s of Array.isArray(body.postBillSettlements) ? body.postBillSettlements : []) {
    const amount = Math.max(0, toSafeNum(s?.amount));
    if (amount <= 0) continue;
    const kind =
      String(s?.kind || "cash").trim().toLowerCase() === "claim" ? "claim" : "cash";
    const paymentId = kind === "claim" ? "" : String(s?.paymentId || "").trim();
    if (paymentId) {
      if (inBillPayIds.has(paymentId) || seenPostPayIds.has(paymentId)) {
        continue;
      }
      seenPostPayIds.add(paymentId);
    }
    postBillSettlements.push({
      paymentId,
      date: String(s?.date || "").trim() || date,
      amount,
      kind,
      note: String(s?.note || "").trim(),
    });
  }

  const deductions = (
    Array.isArray(body.deductions) ? body.deductions : []
  ).map((d) => ({
    title: String(d?.title || "Katoti").trim(),
    amount: Math.max(0, toSafeNum(d?.amount)),
  }));

  const sabqaBaqaya = toSafeNum(body.sabqaBaqaya);
  const currentBillTotal = lots.reduce((sum, l) => sum + l.amount, 0);
  const unpaidPreviousBillsTotal = unpaidPreviousBills.reduce(
    (sum, b) => sum + b.amount,
    0,
  );
  const grossTotal = currentBillTotal + unpaidPreviousBillsTotal + sabqaBaqaya;
  const totalPaymentsReceived = paymentsReceived.reduce(
    (sum, p) => sum + p.amount,
    0,
  );
  const subTotalAfterPayments = grossTotal - totalPaymentsReceived;
  const totalDeductions = deductions.reduce((sum, d) => sum + d.amount, 0);
  const issuedNetPayable = subTotalAfterPayments - totalDeductions;

  const totalPostBillCash = postBillSettlements
    .filter((s) => s.kind !== "claim")
    .reduce((sum, s) => sum + s.amount, 0);
  const totalPostBillClaims = postBillSettlements
    .filter((s) => s.kind === "claim")
    .reduce((sum, s) => sum + s.amount, 0);
  const totalPostBillSettled = totalPostBillCash + totalPostBillClaims;
  const grandTotalBaqaya = issuedNetPayable - totalPostBillSettled;

  return {
    bookNo,
    billNo,
    date,
    ownerName,
    lots,
    currentBillTotal,
    unpaidPreviousBills,
    unpaidPreviousBillsTotal,
    sabqaBaqaya,
    grossTotal,
    paymentsReceived,
    totalPaymentsReceived,
    subTotalAfterPayments,
    deductions,
    totalDeductions,
    issuedNetPayable,
    postBillSettlements,
    totalPostBillCash,
    totalPostBillClaims,
    totalPostBillSettled,
    grandTotalBaqaya,
    notes,
    status,
  };
};

/**
 * Recompute cascaded totals for a subsequent finalized bill when its `sabqaBaqaya` changes,
 * preserving its own `paymentsReceived`, `deductions`, and `postBillSettlements`.
 */
const computeCascadeNextBillTotals = (billObj = {}, nextNewSabqa = 0) => {
  const sabqa = toSafeNum(nextNewSabqa);
  const nextGross =
    toSafeNum(billObj.currentBillTotal) +
    toSafeNum(billObj.unpaidPreviousBillsTotal) +
    sabqa;
  const nextSub = nextGross - toSafeNum(billObj.totalPaymentsReceived);
  const nextIssuedNet = nextSub - toSafeNum(billObj.totalDeductions);
  const postSettled =
    billObj.totalPostBillSettled != null
      ? toSafeNum(billObj.totalPostBillSettled)
      : (Array.isArray(billObj.postBillSettlements) ? billObj.postBillSettlements : [])
          .reduce((sum, s) => sum + Math.max(0, toSafeNum(s?.amount)), 0);
  const nextGrand = nextIssuedNet - postSettled;

  return {
    sabqaBaqaya: sabqa,
    grossTotal: nextGross,
    subTotalAfterPayments: nextSub,
    issuedNetPayable: nextIssuedNet,
    grandTotalBaqaya: nextGrand,
  };
};

module.exports = {
  toSafeNum,
  sanitizeBillPayload,
  computeCascadeNextBillTotals,
};

const Payment = require("../models/Payment");

/**
 * Resolve `hasReceipt` presence flags for a list of Payment rows without scanning
 * `receipt` on rows that already carry a boolean `hasReceipt` flag.
 * Backfills legacy unflagged rows in the background (best-effort, non-blocking).
 */
async function resolvePaymentReceiptFlags(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return new Set();

  const missingFlag = rows.filter((d) => typeof d?.hasReceipt !== "boolean");
  if (missingFlag.length === 0) return new Set();

  const missingIds = missingFlag.map((d) => d._id);
  const withSlip = await Payment.find({
    _id: { $in: missingIds },
    receipt: { $exists: true, $nin: ["", null] },
  })
    .select("_id")
    .lean();

  const slipIds = new Set(withSlip.map((d) => String(d._id)));
  const hasTrueIds = [];
  const hasFalseIds = [];

  for (const row of missingFlag) {
    if (slipIds.has(String(row._id))) {
      hasTrueIds.push(row._id);
    } else {
      hasFalseIds.push(row._id);
    }
  }

  const backfillOps = [];
  if (hasTrueIds.length > 0) {
    backfillOps.push(
      Payment.updateMany(
        { _id: { $in: hasTrueIds } },
        { $set: { hasReceipt: true } },
      ),
    );
  }
  if (hasFalseIds.length > 0) {
    backfillOps.push(
      Payment.updateMany(
        { _id: { $in: hasFalseIds } },
        { $set: { hasReceipt: false } },
      ),
    );
  }
  if (backfillOps.length > 0) {
    Promise.all(backfillOps).catch(() => {});
  }

  return slipIds;
}

module.exports = {
  resolvePaymentReceiptFlags,
};

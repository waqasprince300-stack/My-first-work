const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const OwnerBill = require("../models/OwnerBill");
const BusinessOwner = require("../models/BusinessOwner");
const Payment = require("../models/Payment");
const GhausiaLot = require("../models/GhausiaLot");
const PartyLedger = require("../models/PartyLedger");
const { getDataOwnerId, requireAdminUser } = require("../utils/access");
const { emitOrgChange } = require("../utils/realtime");
const { toDateOrNow, toIsoDateString, parseDateValue } = require("../utils/dateHelpers");
const {
  toSafeNum,
  sanitizeBillPayload,
  computeCascadeNextBillTotals,
} = require("../utils/ownerBillMath");
const {
  buildBillCreatedAudit,
  buildBillUpdatedAudit,
  buildPostBillSettlementAudit,
  buildCascadeRecalcAudit,
} = require("../utils/ownerBillAudit");

const normalize = (doc) => {
  const obj = typeof doc?.toObject === "function" ? doc.toObject() : doc;
  return { ...obj, id: obj._id.toString() };
};

const applyAuditLogUpdate = (updateSet, existingAuditLog, entry) => {
  if (!entry) return { $set: updateSet };
  if (Array.isArray(existingAuditLog)) {
    return {
      $set: updateSet,
      $push: { auditLog: { $each: [entry], $slice: -50 } },
    };
  }
  return { $set: { ...updateSet, auditLog: [entry] } };
};

const isValidObjectId = (val) =>
  typeof val === "string"
    ? /^[0-9a-fA-F]{24}$/.test(val.trim())
    : mongoose.Types.ObjectId.isValid(val);

/** Serialize OwnerBill mutations per userId so concurrent tabs/retries never interleave settlements or chain cascades. */
const ownerBillLocks = new Map();
const recentSettlementFingerprints = new Map();

async function withOwnerBillLock(userId, fn) {
  const key = String(userId || "anon");
  const prev = ownerBillLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => current, () => current);
  ownerBillLocks.set(key, chain);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (ownerBillLocks.get(key) === chain) {
      ownerBillLocks.delete(key);
    }
  }
}

const formatLotLinkedKey = (item) => {
  const base = String(item?.lotNo || item?.lotNumber || "").trim();
  if (!base) return "";
  let key = base;
  if (
    item?.suitComponent === "dupatta" &&
    !key.endsWith("-D") &&
    !key.endsWith("(D)")
  ) {
    key = `${key}-D`;
  }
  if (item?.isRework && !/\(rework\)\s*$/i.test(key)) {
    key = `${key} (Rework)`;
  }
  return key;
};

// Bill payload sanitization & cascade math live in ../utils/ownerBillMath.js

const bizScopeFilter = (bizId) => (bizId ? { businessOwnerId: bizId } : {});

const buildSingleLotFilter = (item, userId, bizId) => {
  const singleId = String(item?.lotId || "").trim();
  if (isValidObjectId(singleId)) {
    return {
      userId,
      _id: new mongoose.Types.ObjectId(singleId),
      ...bizScopeFilter(bizId),
    };
  }
  const singleNo = String(item?.lotNo || item?.lotNumber || "").trim();
  if (!singleNo) return null;
  const comp = String(item?.suitComponent || "main").trim();
  return {
    userId,
    $and: [
      bizScopeFilter(bizId),
      { $or: [{ lotNo: singleNo }, { lotNumber: singleNo }] },
      { suitComponent: comp === "dupatta" ? "dupatta" : { $ne: "dupatta" } },
      { isRework: item?.isRework ? true : { $ne: true } },
      { status: { $in: ["received back", "pending"] } },
    ],
  };
};

const normalizeLotStatus = (val) =>
  String(val || "")
    .trim()
    .toLowerCase();

/**
 * Mark lots included in a finalized OwnerBill as `completed` (including combined Rs 0
 * dupatta child lots linked via `linkedLotId` so they don't remain stuck in Billable).
 * Returns resolved `_id`s and updates `item.isRework` / `preBillRate` / `preBillAmount` / `preBillStatus`.
 */
async function markIncludedLotsForBill(bill, userId, bizId, now) {
  let modifiedLotsCount = 0;
  const protectedObjectIds = [];
  let billLotsMutated = false;

  const billItems = Array.isArray(bill.lots) ? bill.lots : [];
  if (billItems.length === 0) {
    return { modifiedLotsCount, protectedObjectIds };
  }

  // Batch-fetch target lots in parallel instead of 1-by-1 serial round-trips
  const itemQueries = billItems.map((item) => ({
    item,
    lotQuery: buildSingleLotFilter(item, userId, bizId),
  }));
  const validPairs = itemQueries.filter((x) => Boolean(x.lotQuery));
  if (validPairs.length === 0) {
    return { modifiedLotsCount, protectedObjectIds };
  }

  const targetLotsPerItem = await Promise.all(
    validPairs.map(({ lotQuery }) =>
      GhausiaLot.find(lotQuery).select(
        "_id status rate billAmount receivedBackDate completionApprovedAt suitComponent linkedLotId isRework ownerBillId",
      ),
    ),
  );

  // Collect all potential combined dupatta child IDs and fetch them in 1 single query
  const candidateChildIds = [];
  for (const targetLots of targetLotsPerItem) {
    for (const tLot of targetLots || []) {
      if (tLot.suitComponent !== "dupatta" && tLot.linkedLotId) {
        candidateChildIds.push(tLot.linkedLotId);
      }
    }
  }
  const childMap = new Map();
  if (candidateChildIds.length > 0 && typeof GhausiaLot.find === "function") {
    const children = await GhausiaLot.find({
      _id: { $in: candidateChildIds },
      userId,
      suitComponent: "dupatta",
    }).select(
      "_id status partyId ownerBillId ownerBillingChoice billAmount receivedBackDate completionApprovedAt",
    );
    for (const c of children || []) {
      childMap.set(String(c._id), c);
    }
  }

  const lotBulkOps = [];
  const ledgerBulkOps = [];

  for (let idx = 0; idx < validPairs.length; idx += 1) {
    const { item } = validPairs[idx];
    const targetLots = targetLotsPerItem[idx] || [];

    for (const tLot of targetLots) {
      protectedObjectIds.push(tLot._id);
      if (item.preBillRate == null && String(tLot.ownerBillId || "") !== String(bill._id)) {
        item.preBillRate = Number(tLot.rate ?? 0);
        item.preBillAmount = Number(tLot.billAmount ?? 0);
        item.preBillStatus = normalizeLotStatus(tLot.status) || "received back";
        item.isRework = Boolean(tLot.isRework);
        billLotsMutated = true;
      } else {
        if (item.preBillStatus == null && String(tLot.ownerBillId || "") !== String(bill._id)) {
          item.preBillStatus = normalizeLotStatus(tLot.status) || "received back";
          billLotsMutated = true;
        }
        if (Boolean(item.isRework) !== Boolean(tLot.isRework)) {
          item.isRework = Boolean(tLot.isRework);
          billLotsMutated = true;
        }
      }

      const itemRate = Number(item.rate || 0);
      const itemAmount = Number(item.amount || 0);
      const setPatch = {
        status: "completed",
        ownerBillId: bill._id,
        billedInBillNo: bill.billNo,
        billedInBookNo: bill.bookNo,
      };
      if (!tLot.completionApprovedAt) {
        setPatch.completionApprovedAt = now;
      }
      if (!tLot.receivedBackDate) {
        setPatch.receivedBackDate = toDateOrNow(bill.date);
      }
      if (itemRate > 0) setPatch.rate = itemRate;
      if (itemAmount > 0) {
        setPatch.billAmount = itemAmount;
        setPatch.totalAmount = itemAmount;
      }

      lotBulkOps.push({
        updateOne: {
          filter: { _id: tLot._id },
          update: { $set: setPatch },
        },
      });
      ledgerBulkOps.push({
        updateMany: {
          filter: { userId, lotId: String(tLot._id) },
          update: {
            $set: {
              status: "completed",
              ...(setPatch.billAmount !== undefined ? { billAmount: setPatch.billAmount } : {}),
              ...(setPatch.receivedBackDate ? { completeDate: setPatch.receivedBackDate } : {}),
            },
          },
        },
      });

      if (tLot.suitComponent !== "dupatta" && tLot.linkedLotId) {
        const child = childMap.get(String(tLot.linkedLotId));
        const childStatus = normalizeLotStatus(child?.status);
        const isCombinedChild =
          child &&
          (child.ownerBillingChoice === "combined" ||
            (child.ownerBillingChoice !== "separate" && Number(child.billAmount || 0) === 0));
        const childEligibleToComplete =
          ["received back", "completed"].includes(childStatus) ||
          (childStatus === "pending" && !String(child?.partyId || "").trim());
        if (isCombinedChild && childEligibleToComplete) {
          if (item.preBillChildStatus == null && String(child.ownerBillId || "") !== String(bill._id)) {
            item.preBillChildStatus = childStatus || "received back";
            billLotsMutated = true;
          }
          protectedObjectIds.push(child._id);
          const childPatch = {
            status: "completed",
            ownerBillId: bill._id,
            billedInBillNo: bill.billNo,
            billedInBookNo: bill.bookNo,
          };
          if (!child.completionApprovedAt) childPatch.completionApprovedAt = now;
          if (!child.receivedBackDate) childPatch.receivedBackDate = toDateOrNow(bill.date);

          lotBulkOps.push({
            updateOne: {
              filter: { _id: child._id },
              update: { $set: childPatch },
            },
          });
          ledgerBulkOps.push({
            updateMany: {
              filter: { userId, lotId: String(child._id) },
              update: {
                $set: {
                  status: "completed",
                  ...(childPatch.receivedBackDate ? { completeDate: childPatch.receivedBackDate } : {}),
                },
              },
            },
          });
        }
      }
    }
  }

  if (lotBulkOps.length > 0) {
    if (typeof GhausiaLot.bulkWrite === "function") {
      const [lotRes] = await Promise.all([
        GhausiaLot.bulkWrite(lotBulkOps, { ordered: false }),
        ledgerBulkOps.length > 0 && typeof PartyLedger.bulkWrite === "function"
          ? PartyLedger.bulkWrite(ledgerBulkOps, { ordered: false })
          : Promise.resolve(),
      ]);
      modifiedLotsCount += lotRes?.modifiedCount || 0;
    } else {
      for (const op of lotBulkOps) {
        const uRes = await GhausiaLot.updateOne(op.updateOne.filter, op.updateOne.update);
        modifiedLotsCount += uRes?.modifiedCount || 0;
      }
      for (const op of ledgerBulkOps) {
        await PartyLedger.updateMany(op.updateMany.filter, op.updateMany.update);
      }
    }
  }

  if (billLotsMutated) {
    await OwnerBill.updateOne({ _id: bill._id }, { $set: { lots: bill.lots } });
  }

  return { modifiedLotsCount, protectedObjectIds };
}

/** Restore pre-bill rate/billAmount/status on lots removed from or unlinked by deleting an OwnerBill. */
async function restoreRevertedLotsFromBill(queryFilter, bill, userId) {
  const prevByLotId = new Map();
  const prevChildStatusByMainId = new Map();
  for (const item of bill?.lots || []) {
    if (item?.lotId) {
      if (item.preBillAmount != null || item.preBillStatus) {
        prevByLotId.set(String(item.lotId), {
          rate: item.preBillRate != null ? Number(item.preBillRate) : null,
          billAmount: item.preBillAmount != null ? Number(item.preBillAmount) : null,
          status: item.preBillStatus ? normalizeLotStatus(item.preBillStatus) : null,
        });
      }
      if (item.preBillChildStatus) {
        prevChildStatusByMainId.set(
          String(item.lotId),
          normalizeLotStatus(item.preBillChildStatus),
        );
      }
    }
  }

  const affectedLots = await GhausiaLot.find(queryFilter)
    .select("_id suitComponent linkedLotId")
    .lean();
  if (!Array.isArray(affectedLots) || affectedLots.length === 0) return;

  const lotOps = [];
  const ledgerOps = [];
  for (const l of affectedLots) {
    const prev = prevByLotId.get(String(l._id));
    const childPrevStatus =
      l.suitComponent === "dupatta" && l.linkedLotId
        ? prevChildStatusByMainId.get(String(l.linkedLotId))
        : null;
    const restoredStatus = prev?.status || childPrevStatus || "received back";
    const clearedOnRevert = ["pending", "dispatched", "in progress", "rejected"].includes(
      restoredStatus,
    );
    const lotSet = {
      status: restoredStatus,
      ownerBillId: null,
      billedInBillNo: null,
      billedInBookNo: null,
      ...(prev?.rate != null ? { rate: prev.rate } : {}),
      ...(prev?.billAmount != null
        ? { billAmount: prev.billAmount, totalAmount: prev.billAmount }
        : {}),
      ...(clearedOnRevert
        ? {
            completionApprovedAt: null,
            receivedBackDate: null,
            pendingReviewSubmittedAt: null,
            ...(restoredStatus === "pending" ? { dispatchedAt: null, dispatchDate: null } : {}),
          }
        : {}),
    };

    lotOps.push({
      updateOne: {
        filter: { _id: l._id },
        update: { $set: lotSet },
      },
    });
    ledgerOps.push({
      updateMany: {
        filter: { userId, lotId: String(l._id) },
        update: {
          $set: {
            status: restoredStatus,
            ...(prev?.billAmount != null ? { billAmount: prev.billAmount } : {}),
            ...(clearedOnRevert ? { completeDate: null } : {}),
          },
        },
      },
    });
  }

  if (typeof GhausiaLot.bulkWrite === "function" && typeof PartyLedger.bulkWrite === "function") {
    await Promise.all([
      GhausiaLot.bulkWrite(lotOps, { ordered: false }),
      PartyLedger.bulkWrite(ledgerOps, { ordered: false }),
    ]);
  } else {
    for (const op of lotOps) {
      await GhausiaLot.updateOne(op.updateOne.filter, op.updateOne.update);
    }
    for (const op of ledgerOps) {
      await PartyLedger.updateMany(op.updateMany.filter, op.updateMany.update);
    }
  }
}

function sendBillSaveError(res, error, fallbackMessage) {
  if (error && error.code === 11000) {
    return res.status(409).json({
      message:
        "Yeh Bill number aur Book number pehle se database mein mojood hai!",
    });
  }
  const statusCode =
    error?.name === "ValidationError" || error?.name === "CastError"
      ? 400
      : 500;
  return res
    .status(statusCode)
    .json({ message: fallbackMessage, error: error?.message || "Unknown error" });
}

/** Upsert the Tally marker Payment for a finalized OwnerBill (atomic upsert prevents duplicate Tally rows). */
async function upsertBillTallyPayment({ userId, bizId, bill, prevBill = null }) {
  const postSettled = toSafeNum(bill.totalPostBillSettled);
  const issuedNet =
    bill.issuedNetPayable != null
      ? toSafeNum(bill.issuedNetPayable)
      : toSafeNum(bill.grandTotalBaqaya) + postSettled;
  const tallyNote =
    postSettled > 0
      ? `Bill Book ${bill.bookNo} - Bill #${bill.billNo} Finalized (Issued: Rs ${issuedNet.toLocaleString()}, Settled: -Rs ${postSettled.toLocaleString()}, Baqaya: Rs ${Number(bill.grandTotalBaqaya || 0).toLocaleString()})`
      : `Bill Book ${bill.bookNo} - Bill #${bill.billNo} Finalized (Baqaya: Rs ${Number(bill.grandTotalBaqaya || 0).toLocaleString()})`;
  const matchOr = [{ ownerBillId: bill._id }];
  if (prevBill) {
    matchOr.push({
      linkedLot: `Bill #${prevBill.billNo}`,
      $or: [
        { billedInBookNo: prevBill.bookNo },
        { billedInBookNo: null },
      ],
    });
  }
  await Payment.findOneAndUpdate(
    {
      userId,
      businessOwnerId: bizId,
      type: "Tally",
      $or: matchOr,
    },
    {
      $set: {
        userId,
        businessOwnerId: bizId,
        type: "Tally",
        amount: Number(bill.grandTotalBaqaya || 0),
        party: "Owner",
        date: bill.date,
        ownerBillId: bill._id,
        billedInBillNo: bill.billNo,
        billedInBookNo: bill.bookNo,
        linkedLot: `Bill #${bill.billNo}`,
        note: tallyNote,
      },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true },
  );
}

/**
 * Batch-sync per-lot `Paid -> Owner` settlement rows for all positive-amount lots in a finalized OwnerBill
 * using 1 batch read + parallel/bulk writes instead of 3N serial round-trips.
 */
async function syncAllBillLotPaidSettlementPayments({ userId, bizId, bill }) {
  const activePaidLotKeys = [];
  const validItems = [];
  for (const item of bill.lots || []) {
    const itemAmt = Number(item.amount || 0);
    if (itemAmt <= 0) continue;
    const itemLotNo = formatLotLinkedKey(item);
    if (!itemLotNo) continue;
    activePaidLotKeys.push(itemLotNo);
    validItems.push({ item, itemLotNo, itemAmt });
  }
  if (validItems.length === 0) return activePaidLotKeys;

  if (typeof Payment.find === "function" && typeof Payment.bulkWrite === "function") {
    const candidates = await Payment.find({
      userId,
      businessOwnerId: bizId,
      type: "Paid",
      party: "Owner",
      linkedLot: { $in: activePaidLotKeys },
      $or: [
        { ownerBillId: bill._id },
        {
          ownerBillId: null,
          $or: [{ billedInBillNo: null }, { billedInBillNo: "" }, { billedInBillNo: "none" }],
          note: /^(Lot completed|Defective lot settled|Rework lot)/i,
        },
      ],
    })
      .sort({ createdAt: -1 })
      .select("_id linkedLot ownerBillId amount date")
      .lean();

    const byBillAndLot = new Map();
    const unlinkedByLot = new Map();
    for (const c of candidates || []) {
      const k = String(c.linkedLot || "");
      if (String(c.ownerBillId || "") === String(bill._id)) {
        if (!byBillAndLot.has(k)) byBillAndLot.set(k, c);
      } else {
        if (!unlinkedByLot.has(k)) unlinkedByLot.set(k, []);
        unlinkedByLot.get(k).push(c);
      }
    }

    const usedPaymentIds = new Set();
    const payOps = [];
    const defaultDate = toIsoDateString(bill.date) || toIsoDateString(new Date());

    for (const { item, itemLotNo, itemAmt } of validItems) {
      const nextNote = item.note
        ? `Lot ${itemLotNo} billed to owner (Bill #${bill.billNo}) — ${item.note}`
        : `Lot ${itemLotNo} billed to owner (Bill #${bill.billNo}, Book ${bill.bookNo}) — Design: ${item.designNo || "—"}, Qty: ${item.quantity || 0}`;

      let match = byBillAndLot.get(itemLotNo);
      if (match && usedPaymentIds.has(String(match._id))) match = null;
      if (!match) {
        const pool = unlinkedByLot.get(itemLotNo) || [];
        match = pool.find(
          (c) => !usedPaymentIds.has(String(c._id)) && Number(c.amount) === itemAmt,
        );
      }

      if (match) {
        usedPaymentIds.add(String(match._id));
        const nextDate = toIsoDateString(bill.date) || match.date || defaultDate;
        const parsedDate = parseDateValue(nextDate);
        payOps.push({
          updateOne: {
            filter: { _id: match._id },
            update: {
              $set: {
                amount: itemAmt,
                date: nextDate,
                ...(parsedDate && !Number.isNaN(parsedDate.getTime()) ? { dateObj: parsedDate } : {}),
                ownerBillId: bill._id,
                billedInBillNo: bill.billNo,
                billedInBookNo: bill.bookNo,
                note: nextNote,
              },
            },
          },
        });
      } else {
        const parsedDate = parseDateValue(defaultDate);
        payOps.push({
          insertOne: {
            document: {
              userId,
              businessOwnerId: bizId,
              type: "Paid",
              party: "Owner",
              amount: itemAmt,
              date: defaultDate,
              ...(parsedDate && !Number.isNaN(parsedDate.getTime()) ? { dateObj: parsedDate } : {}),
              linkedLot: itemLotNo,
              ownerBillId: bill._id,
              billedInBillNo: bill.billNo,
              billedInBookNo: bill.bookNo,
              hasReceipt: false,
              note: nextNote,
            },
          },
        });
      }
    }

    if (payOps.length > 0) {
      await Payment.bulkWrite(payOps, { ordered: false });
    }
    return activePaidLotKeys;
  }

  for (const { item, itemLotNo, itemAmt } of validItems) {
    await syncPerLotPaidSettlementPayment({
      userId,
      bizId,
      bill,
      item,
      itemLotNo,
      itemAmt,
    });
  }
  return activePaidLotKeys;
}

/**
 * Sync (or attach unlinked direct-complete) per-lot `Paid -> Owner` settlement row
 * for a lot included in a finalized OwnerBill.
 */
async function syncPerLotPaidSettlementPayment({ userId, bizId, bill, item, itemLotNo, itemAmt }) {
  const nextNote = item.note
    ? `Lot ${itemLotNo} billed to owner (Bill #${bill.billNo}) — ${item.note}`
    : `Lot ${itemLotNo} billed to owner (Bill #${bill.billNo}, Book ${bill.bookNo}) — Design: ${item.designNo || "—"}, Qty: ${item.quantity || 0}`;

  let existingLotPayment = await Payment.findOne({
    userId,
    businessOwnerId: bizId,
    type: "Paid",
    party: "Owner",
    linkedLot: itemLotNo,
    ownerBillId: bill._id,
  });

  if (!existingLotPayment) {
    // Reuse an unlinked full settlement created earlier by direct Complete so Payments never duplicates rows
    existingLotPayment = await Payment.findOne({
      userId,
      businessOwnerId: bizId,
      type: "Paid",
      party: "Owner",
      linkedLot: itemLotNo,
      ownerBillId: null,
      amount: itemAmt,
      $or: [{ billedInBillNo: null }, { billedInBillNo: "" }, { billedInBillNo: "none" }],
      note: /^(Lot completed|Defective lot settled|Rework lot)/i,
    }).sort({ createdAt: -1 });
  }

  if (!existingLotPayment) {
    await Payment.create({
      userId,
      businessOwnerId: bizId,
      type: "Paid",
      party: "Owner",
      amount: itemAmt,
      date: toIsoDateString(bill.date) || toIsoDateString(new Date()),
      linkedLot: itemLotNo,
      ownerBillId: bill._id,
      billedInBillNo: bill.billNo,
      billedInBookNo: bill.bookNo,
      note: nextNote,
    });
  } else {
    existingLotPayment.amount = itemAmt;
    existingLotPayment.date = toIsoDateString(bill.date) || existingLotPayment.date;
    existingLotPayment.ownerBillId = bill._id;
    existingLotPayment.billedInBillNo = bill.billNo;
    existingLotPayment.billedInBookNo = bill.bookNo;
    existingLotPayment.note = nextNote;
    await existingLotPayment.save();
  }
}

/**
 * Propagate Sabqa Baqaya chain updates to subsequent finalized bills in the same workspace
 * when an earlier bill is edited, inserted, or deleted. Stops if a bill manually broke the chain.
 */
async function cascadeChainedSubsequentBills({
  userId,
  bizId,
  startAfterBookNo,
  startAfterBillNo,
  oldChainTailGrand,
  newChainTailGrand,
  triggerBillNo = startAfterBillNo,
  reason = "updated",
}) {
  if (!bizId) return [];
  const laterBills = await OwnerBill.find({
    userId,
    businessOwnerId: bizId,
    status: { $ne: "draft" },
    $or: [
      { bookNo: { $gt: Number(startAfterBookNo || 1) } },
      {
        bookNo: Number(startAfterBookNo || 1),
        billNo: { $gt: Number(startAfterBillNo || 0) },
      },
    ],
  }).sort({ bookNo: 1, billNo: 1, createdAt: 1 });

  let expectedOldSabqa = toSafeNum(oldChainTailGrand);
  let nextNewSabqa = toSafeNum(newChainTailGrand);
  const updatedBillNos = [];

  for (const lb of laterBills) {
    const curSabqa = toSafeNum(lb.sabqaBaqaya);
    if (Math.abs(curSabqa - expectedOldSabqa) > 1) {
      break;
    }
    const prevGrand = toSafeNum(lb.grandTotalBaqaya);
    if (curSabqa === nextNewSabqa) {
      expectedOldSabqa = prevGrand;
      nextNewSabqa = prevGrand;
      continue;
    }

    const computedNext = computeCascadeNextBillTotals(lb, nextNewSabqa);
    const cascadeAudit = buildCascadeRecalcAudit({
      prevBill: lb,
      nextComputed: computedNext,
      triggerBillNo,
      reason,
    });

    await OwnerBill.updateOne(
      { _id: lb._id },
      applyAuditLogUpdate(computedNext, lb.auditLog, cascadeAudit),
    );

    const updatedObj = {
      ...lb.toObject(),
      ...computedNext,
    };
    await upsertBillTallyPayment({ userId, bizId, bill: updatedObj });

    updatedBillNos.push(lb.billNo);
    expectedOldSabqa = prevGrand;
    nextNewSabqa = computedNext.grandTotalBaqaya;
  }

  return updatedBillNos;
}

async function rollbackFinalizedBillLinks(req, bill, matchBillRef, userId) {
  const refBillNo = matchBillRef.billNo;
  const refBookNo = matchBillRef.bookNo;
  const bookMatch =
    Number(refBookNo) === 1
      ? [{ billedInBookNo: refBookNo }, { billedInBookNo: null }]
      : [{ billedInBookNo: refBookNo }];

  try {
    await Payment.deleteMany({
      userId,
      businessOwnerId: bill.businessOwnerId,
      $or: [
        { type: "Tally", ownerBillId: bill._id },
        {
          type: "Tally",
          linkedLot: `Bill #${refBillNo}`,
          ownerBillId: null,
          date: matchBillRef.date,
          $or: bookMatch,
        },
        { type: "Paid", ownerBillId: bill._id },
        {
          type: "Paid",
          party: "Owner",
          billedInBillNo: refBillNo,
          ownerBillId: null,
          $or: bookMatch,
        },
        {
          type: "Received",
          ownerBillId: bill._id,
          $or: [
            { isBillManualCash: true },
            {
              billSettlementStage: { $ne: "post_bill" },
              note: {
                $regex: new RegExp(
                  `^Cash received on Bill #${refBillNo}$|\\(Bill #${refBillNo}\\)$`,
                  "i",
                ),
              },
            },
          ],
        },
      ],
    });
  } catch (cleanPayErr) {
    console.warn(
      "Could not delete auto bill payment entries:",
      cleanPayErr.message,
    );
  }

  try {
    await Payment.updateMany(
      {
        userId,
        ...bizScopeFilter(bill.businessOwnerId),
        $or: [
          { ownerBillId: bill._id },
          { billedInBillNo: refBillNo, billedInBookNo: refBookNo },
        ],
      },
      {
        $set: {
          ownerBillId: null,
          billedInBillNo: null,
          billedInBookNo: null,
          billSettlementStage: "",
        },
      },
    );
  } catch (unlinkErr) {
    console.warn(
      "Could not unlink payments on bill rollback:",
      unlinkErr.message,
    );
  }

  try {
    await restoreRevertedLotsFromBill(
      {
        userId,
        $and: [
          bizScopeFilter(bill.businessOwnerId),
          {
            $or: [
              { ownerBillId: bill._id },
              {
                billedInBillNo: refBillNo,
                billedInBookNo: refBookNo,
              },
            ],
          },
        ],
      },
      matchBillRef,
      userId,
    );
    emitOrgChange(req, "lot", { action: "lots_unbilled", adminOnly: true });
  } catch (revertErr) {
    console.warn("Could not revert lots on bill rollback:", revertErr.message);
  }

  emitOrgChange(req, "payment", {
    action: "payment_deleted",
    linkPath: "/payments",
    adminOnly: true,
  });
}

const stripBillSubdocIds = (arr, fallbackMap = null) =>
  (Array.isArray(arr) ? arr : []).map((entry) => {
    const clean = { ...(entry || {}) };
    delete clean._id;
    delete clean.id;
    if (fallbackMap && clean.lotId) {
      const prevItem = fallbackMap.get(String(clean.lotId));
      if (prevItem) {
        if (clean.preBillRate == null && prevItem.preBillRate != null) {
          clean.preBillRate = prevItem.preBillRate;
        }
        if (clean.preBillAmount == null && prevItem.preBillAmount != null) {
          clean.preBillAmount = prevItem.preBillAmount;
        }
        if (clean.preBillStatus == null && prevItem.preBillStatus != null) {
          clean.preBillStatus = prevItem.preBillStatus;
        }
        if (clean.preBillChildStatus == null && prevItem.preBillChildStatus != null) {
          clean.preBillChildStatus = prevItem.preBillChildStatus;
        }
        if (clean.isRework === undefined && prevItem.isRework !== undefined) {
          clean.isRework = prevItem.isRework;
        }
      }
    }
    return clean;
  });

/**
 * Shared payment sync for both `paymentsReceived` (in_bill) and `postBillSettlements` (post_bill).
 * Links existing Received rows cleanly, auto-creates manual cash rows where needed,
 * and on PATCH removes deleted manual cash rows + unlinks unselected user payments without deleting them.
 */
async function syncBillReceivedAndPostSettlementPayments({
  bill,
  userId,
  bizId,
  prevBill = null,
  unlinkRemoved = false,
}) {
  let billPaymentsUpdated = false;
  const incomingPayments = bill.paymentsReceived || [];
  const incomingPost = bill.postBillSettlements || [];
  const activePayIds = [];

  for (let i = 0; i < incomingPayments.length; i++) {
    const p = incomingPayments[i];
    const pid = String(p.paymentId || "").trim();
    if (pid && isValidObjectId(pid)) {
      const objId = new mongoose.Types.ObjectId(pid);
      activePayIds.push(objId);

      const existingPay = await Payment.findOne({
        _id: objId,
        userId,
        ...bizScopeFilter(bizId),
      });
      if (existingPay) {
        if (
          existingPay.ownerBillId &&
          String(existingPay.ownerBillId) !== String(bill._id)
        ) {
          const conflictingBill = await OwnerBill.findOne({
            _id: existingPay.ownerBillId,
            userId,
            status: { $ne: "draft" },
          })
            .select("_id billNo")
            .lean();
          if (conflictingBill) {
            console.warn(
              `Skipped linking payment ${existingPay._id} to Bill #${bill.billNo}: already settled on Bill #${conflictingBill.billNo}`,
            );
            continue;
          }
        }
        existingPay.ownerBillId = bill._id;
        existingPay.billedInBillNo = bill.billNo;
        existingPay.billedInBookNo = bill.bookNo;
        existingPay.billSettlementStage = "in_bill";
        const looksLikeManualBillCash =
          Boolean(existingPay.isBillManualCash) ||
          /^Cash received on Bill #|\(Bill #\d+\)$/i.test(
            String(existingPay.note || "").trim(),
          );
        if (looksLikeManualBillCash) {
          existingPay.amount = Number(p.amount || 0);
          existingPay.date =
            toIsoDateString(p.date || bill.date) || existingPay.date;
          const cleanNote = String(p.note || "").trim();
          const alreadyTagged = new RegExp(
            `\\(Bill #${bill.billNo}\\)|Cash received on Bill #${bill.billNo}`,
            "i",
          ).test(cleanNote);
          existingPay.note = cleanNote
            ? alreadyTagged
              ? cleanNote
              : `${cleanNote} (Bill #${bill.billNo})`
            : `Cash received on Bill #${bill.billNo}`;
          existingPay.party = "Owner";
        }
        await existingPay.save();
      }
    } else if (Number(p.amount || 0) > 0) {
      const newPayment = await Payment.create({
        userId,
        businessOwnerId: bizId,
        type: "Received",
        amount: Number(p.amount),
        party: "Owner",
        date:
          toIsoDateString(p.date || bill.date) ||
          toIsoDateString(new Date()),
        note: p.note
          ? `${p.note} (Bill #${bill.billNo})`
          : `Cash received on Bill #${bill.billNo}`,
        ownerBillId: bill._id,
        billedInBillNo: bill.billNo,
        billedInBookNo: bill.bookNo,
        isBillManualCash: true,
        billSettlementStage: "in_bill",
      });
      p.paymentId = String(newPayment._id);
      activePayIds.push(newPayment._id);
      billPaymentsUpdated = true;
    }
  }

  for (let i = 0; i < incomingPost.length; i++) {
    const s = incomingPost[i];
    if (s.kind === "claim") {
      if (s.paymentId) {
        s.paymentId = "";
        billPaymentsUpdated = true;
      }
      continue;
    }
    const pid = String(s.paymentId || "").trim();
    if (pid && isValidObjectId(pid)) {
      const objId = new mongoose.Types.ObjectId(pid);
      activePayIds.push(objId);

      const existingPay = await Payment.findOne({
        _id: objId,
        userId,
        ...bizScopeFilter(bizId),
      });
      if (existingPay) {
        if (
          existingPay.ownerBillId &&
          String(existingPay.ownerBillId) !== String(bill._id)
        ) {
          const conflictingBill = await OwnerBill.findOne({
            _id: existingPay.ownerBillId,
            userId,
            status: { $ne: "draft" },
          })
            .select("_id billNo")
            .lean();
          if (conflictingBill) {
            console.warn(
              `Skipped post-bill linking payment ${existingPay._id} to Bill #${bill.billNo}: already settled on Bill #${conflictingBill.billNo}`,
            );
            continue;
          }
        }
        existingPay.ownerBillId = bill._id;
        existingPay.billedInBillNo = bill.billNo;
        existingPay.billedInBookNo = bill.bookNo;
        existingPay.billSettlementStage = "post_bill";
        if (existingPay.isBillManualCash) {
          existingPay.amount = Number(s.amount || 0);
          existingPay.date =
            toIsoDateString(s.date || bill.date) || existingPay.date;
          const cleanNote = String(s.note || "").trim();
          const alreadyTagged = new RegExp(
            `\\(Bill #${bill.billNo}\\)|Cash received on Bill #${bill.billNo}`,
            "i",
          ).test(cleanNote);
          existingPay.note = cleanNote
            ? alreadyTagged
              ? cleanNote
              : `${cleanNote} (Bill #${bill.billNo})`
            : `Cash received on Bill #${bill.billNo}`;
          existingPay.party = "Owner";
        }
        await existingPay.save();
      }
    } else if (Number(s.amount || 0) > 0) {
      const cleanNote = String(s.note || "").trim();
      const newPayment = await Payment.create({
        userId,
        businessOwnerId: bizId,
        type: "Received",
        amount: Number(s.amount),
        party: "Owner",
        date:
          toIsoDateString(s.date || bill.date) ||
          toIsoDateString(new Date()),
        note: cleanNote
          ? `${cleanNote} (Bill #${bill.billNo})`
          : `Cash received on Bill #${bill.billNo}`,
        ownerBillId: bill._id,
        billedInBillNo: bill.billNo,
        billedInBookNo: bill.bookNo,
        isBillManualCash: true,
        billSettlementStage: "post_bill",
      });
      s.paymentId = String(newPayment._id);
      activePayIds.push(newPayment._id);
      billPaymentsUpdated = true;
    }
  }

  if (unlinkRemoved) {
    const refBillNo = prevBill ? prevBill.billNo : bill.billNo;
    const refBookNo = prevBill ? prevBill.bookNo : bill.bookNo;

    // Delete ONLY auto-created manual cash Received payments that were removed from this bill
    await Payment.deleteMany({
      userId,
      ...bizScopeFilter(bizId),
      type: "Received",
      ownerBillId: bill._id,
      _id: { $nin: activePayIds },
      $or: [
        { isBillManualCash: true },
        {
          billSettlementStage: { $ne: "post_bill" },
          note: {
            $regex: new RegExp(
              `^Cash received on Bill #${refBillNo}$|\\(Bill #${refBillNo}\\)$`,
              "i",
            ),
          },
        },
      ],
    });

    // Unlink any pre-existing online/bank/post-bill Received payments that were unselected from this bill
    await Payment.updateMany(
      {
        userId,
        ...bizScopeFilter(bizId),
        type: "Received",
        $or: [
          { ownerBillId: bill._id },
          { billedInBillNo: refBillNo, billedInBookNo: refBookNo },
        ],
        _id: { $nin: activePayIds },
      },
      {
        $set: {
          ownerBillId: null,
          billedInBillNo: null,
          billedInBookNo: null,
          billSettlementStage: "",
        },
      },
    );
  }

  if (billPaymentsUpdated) {
    await OwnerBill.updateOne(
      { _id: bill._id },
      {
        $set: {
          paymentsReceived: incomingPayments,
          postBillSettlements: incomingPost,
        },
      },
    );
  }

  return { billPaymentsUpdated };
}

// 1. Get bills for owner / workspace + compute next defaults
router.get("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    res.set("Cache-Control", "no-store");
    const userId = getDataOwnerId(req.user);
    const filter = { userId };
    const bizId = req.businessOwnerId || req.query.businessOwnerId;
    if (bizId) {
      filter.businessOwnerId = bizId;
    }

    let billsQuery = OwnerBill.find(filter).sort({
      bookNo: -1,
      billNo: -1,
      createdAt: -1,
    });
    if (billsQuery && typeof billsQuery.batchSize === "function") {
      billsQuery = billsQuery.batchSize(1000);
    }
    const [bills, legacyPayments] = await Promise.all([
      billsQuery.lean(),
      Payment.find({
        userId,
        ...(bizId ? { businessOwnerId: bizId } : {}),
        $or: [
          { isLegacySettled: true },
          { billedInBillNo: { $in: ["legacy_settled", "historical"] } },
        ],
      })
        .select("_id")
        .lean()
        .catch((legacyErr) => {
          console.warn("Could not query legacy settled payments:", legacyErr.message);
          return [];
        }),
    ]);

    // Compute next defaults for this workspace/owner
    const nextDefaults = {
      nextBookNo: 1,
      nextBillNo: 1,
      lastSabqaBaqaya: 0,
      lastBillDate: null,
      lastBillId: null,
      billedPaymentIds: [],
    };

    const finalizedBills = bills.filter((b) => b.status !== "draft");
    const occupiedSerials = new Set(
      bills.map((b) => `${Number(b.bookNo || 1)}:${Number(b.billNo || 1)}`),
    );

    if (finalizedBills.length > 0) {
      const highest = finalizedBills[0];
      let nextBook = Number(highest.bookNo || 1);
      let nextBill = Number(highest.billNo || 1);
      if (nextBill >= 100) {
        nextBook += 1;
        nextBill = 1;
      } else {
        nextBill += 1;
      }
      while (occupiedSerials.has(`${nextBook}:${nextBill}`)) {
        if (nextBill >= 100) {
          nextBook += 1;
          nextBill = 1;
        } else {
          nextBill += 1;
        }
      }
      nextDefaults.nextBookNo = nextBook;
      nextDefaults.nextBillNo = nextBill;
    } else if (occupiedSerials.size > 0) {
      let nextBook = 1;
      let nextBill = 1;
      while (occupiedSerials.has(`${nextBook}:${nextBill}`)) {
        if (nextBill >= 100) {
          nextBook += 1;
          nextBill = 1;
        } else {
          nextBill += 1;
        }
      }
      nextDefaults.nextBookNo = nextBook;
      nextDefaults.nextBillNo = nextBill;
    }

    if (finalizedBills.length > 0) {
      const latest = finalizedBills[0];
      const latestPostSettled = toSafeNum(latest.totalPostBillSettled);
      const latestIssued =
        latest.issuedNetPayable != null
          ? toSafeNum(latest.issuedNetPayable)
          : Number(latest.grandTotalBaqaya || 0) + latestPostSettled;
      nextDefaults.lastSabqaBaqaya = Number(latest.grandTotalBaqaya || 0);
      nextDefaults.lastBillDate = latest.date || null;
      nextDefaults.lastBillId = String(latest._id);
      nextDefaults.lastBillMeta = {
        bookNo: Number(latest.bookNo || 1),
        billNo: Number(latest.billNo || 1),
        date: latest.date || null,
        issuedNetPayable: latestIssued,
        totalPostBillCash: toSafeNum(latest.totalPostBillCash),
        totalPostBillClaims: toSafeNum(latest.totalPostBillClaims),
        totalPostBillSettled: latestPostSettled,
        grandTotalBaqaya: Number(latest.grandTotalBaqaya || 0),
      };
      const anchorTimes = finalizedBills
        .map((b) => new Date(b.createdAt || b.date || 0).getTime())
        .filter((t) => Number.isFinite(t) && t > 0);
      nextDefaults.firstBillCreatedAt = anchorTimes.length
        ? new Date(Math.min(...anchorTimes)).toISOString()
        : null;
    } else {
      nextDefaults.firstBillCreatedAt = null;
      nextDefaults.lastBillMeta = null;
    }

    // Collect all payment IDs that have already been settled in existing finalized bills or legacy history
    const billedPaymentIds = new Set();
    finalizedBills.forEach((b) => {
      (b.paymentsReceived || []).forEach((p) => {
        const pid = String(p.paymentId || "").trim();
        if (pid && isValidObjectId(pid)) billedPaymentIds.add(pid);
      });
      (b.postBillSettlements || []).forEach((s) => {
        const pid = String(s.paymentId || "").trim();
        if (pid && isValidObjectId(pid)) billedPaymentIds.add(pid);
      });
    });

    legacyPayments.forEach((p) => billedPaymentIds.add(String(p._id)));

    nextDefaults.billedPaymentIds = Array.from(billedPaymentIds);

    res.json({
      bills: bills.map(normalize),
      nextDefaults,
    });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching owner bills", error: error.message });
  }
});

// 1b. Permanently mark historical pre-bill Received payments as settled
router.post("/mark-legacy-settled", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const userId = getDataOwnerId(req.user);
    const bizId = req.businessOwnerId || req.body?.businessOwnerId || req.query?.businessOwnerId;
    const rawIds = Array.isArray(req.body?.paymentIds) ? req.body.paymentIds : [];
    const validIds = rawIds
      .map((id) => String(id || "").trim())
      .filter((id) => isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    if (validIds.length === 0) {
      return res.status(400).json({ message: "No valid paymentIds provided" });
    }

    const ownerPartyFilters = [
      { party: { $regex: /^owner$/i } },
      { party: "" },
      { party: null },
    ];
    if (bizId && isValidObjectId(String(bizId))) {
      const bizDoc = await BusinessOwner.findOne({ _id: bizId, userId })
        .select("name")
        .lean();
      if (bizDoc?.name) {
        const escapedName = String(bizDoc.name)
          .trim()
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (escapedName) {
          ownerPartyFilters.push({ party: new RegExp(`^${escapedName}$`, "i") });
        }
      }
    }

    const scopeQuery = {
      _id: { $in: validIds },
      userId,
      type: "Received",
      ...(bizId ? { businessOwnerId: bizId } : {}),
      $or: ownerPartyFilters,
    };

    const result = await Payment.updateMany(scopeQuery, {
      $set: {
        isLegacySettled: true,
        billedInBillNo: "legacy_settled",
      },
    });

    if (result.modifiedCount > 0) {
      emitOrgChange(req, "payment", { action: "updated", adminOnly: true });
    }

    res.json({ modifiedCount: Number(result.modifiedCount || 0) });
  } catch (error) {
    res.status(500).json({
      message: "Error marking legacy payments settled",
      error: error.message,
    });
  }
});

// 2. Get single bill
router.get("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid bill id" });
    }
    const userId = getDataOwnerId(req.user);
    const filter = { _id: req.params.id, userId };
    const bizId = req.businessOwnerId || req.query.businessOwnerId;
    if (bizId) {
      filter.businessOwnerId = bizId;
    }
    const bill = await OwnerBill.findOne(filter).lean();
    if (!bill) {
      return res.status(404).json({ message: "Bill not found" });
    }
    res.json(normalize(bill));
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching bill", error: error.message });
  }
});

// 3. Create new bill
router.post("/", async (req, res) => {
  if (!requireAdminUser(req, res)) return undefined;
  const userId = getDataOwnerId(req.user);
  return withOwnerBillLock(userId, async () => {
  try {
    const bizId = req.businessOwnerId || req.body.businessOwnerId;

    if (!bizId) {
      return res.status(400).json({ message: "businessOwnerId is required" });
    }

    const cleanBody = sanitizeBillPayload(req.body);
    const existingBill = await OwnerBill.findOne({
      userId,
      businessOwnerId: bizId,
      bookNo: cleanBody.bookNo,
      billNo: cleanBody.billNo,
    });
    if (existingBill) {
      return res.status(409).json({
        message: `Bill #${cleanBody.billNo} (Book ${cleanBody.bookNo}) pehle se database mein mojood hai! Duplicate bill save nahi ho sakta.`,
      });
    }

    const bill = new OwnerBill({
      ...cleanBody,
      userId,
      businessOwnerId: bizId,
      auditLog: [buildBillCreatedAudit(cleanBody, req.user)],
    });
    const saved = await bill.save();
    let billPaymentsUpdated = false;

    if (saved.status === "draft") {
      emitOrgChange(req, "owner_bill", {
        billId: String(saved._id),
        action: "owner_bill_created",
        adminOnly: true,
      });
      return res.status(201).json(normalize(saved));
    }

    // 1. Mark included lots (and combined Rs 0 dupatta children) as completed & link to this Owner Bill
    try {
      const { modifiedLotsCount } = await markIncludedLotsForBill(
        saved,
        userId,
        bizId,
        new Date(),
      );
      if (modifiedLotsCount > 0) {
        console.log(
          `[OwnerBill] Marked ${modifiedLotsCount} lots as completed for Bill #${saved.billNo}`
        );
        emitOrgChange(req, "lot", { action: "lots_billed", adminOnly: true });
      }
    } catch (lotErr) {
      console.warn("Could not mark lots as completed on bill save:", lotErr);
    }

    // 2. Link picked payments & post-bill settlements, and auto-create owner cash rows for manual entries
    try {
      const paySyncRes = await syncBillReceivedAndPostSettlementPayments({
        bill: saved,
        userId,
        bizId,
        unlinkRemoved: false,
      });
      billPaymentsUpdated = paySyncRes.billPaymentsUpdated;
    } catch (payErr) {
      console.warn("Could not link payments on bill save:", payErr.message);
    }

    // 3. Record each lot billed to Owner in the Payments ledger (batched)
    try {
      await syncAllBillLotPaidSettlementPayments({
        userId,
        bizId,
        bill: saved,
      });
    } catch (lotPayErr) {
      console.warn(
        "Could not create lot payment records for bill:",
        lotPayErr.message
      );
    }

    // 4. Create Tally marker payment
    try {
      await upsertBillTallyPayment({ userId, bizId, bill: saved });
    } catch (tallyErr) {
      console.warn(
        "Could not create tally payment for bill:",
        tallyErr.message
      );
    }

    // 5. Cascade if this bill was backfilled ahead of newer finalized bills
    let cascadedBillNos = [];
    try {
      const prevPred = await OwnerBill.findOne({
        userId,
        businessOwnerId: bizId,
        status: { $ne: "draft" },
        $or: [
          { bookNo: { $lt: saved.bookNo } },
          { bookNo: saved.bookNo, billNo: { $lt: saved.billNo } },
        ],
      })
        .sort({ bookNo: -1, billNo: -1, createdAt: -1 })
        .select("grandTotalBaqaya")
        .lean();
      cascadedBillNos = await cascadeChainedSubsequentBills({
        userId,
        bizId,
        startAfterBookNo: saved.bookNo,
        startAfterBillNo: saved.billNo,
        oldChainTailGrand: prevPred ? prevPred.grandTotalBaqaya : saved.sabqaBaqaya,
        newChainTailGrand: saved.grandTotalBaqaya,
      });
    } catch (cascadeErr) {
      console.warn("Could not cascade subsequent bills after create:", cascadeErr.message);
    }

    emitOrgChange(req, "payment", {
      action: "payment_recorded",
      linkPath: "/payments",
      adminOnly: true,
    });
    emitOrgChange(req, "owner_bill", {
      billId: String(saved._id),
      action: "owner_bill_created",
      adminOnly: true,
    });
    const finalBill = billPaymentsUpdated
      ? await OwnerBill.findById(saved._id)
      : saved;
    const out = normalize(finalBill || saved);
    if (cascadedBillNos.length > 0) out.cascadedBillNos = cascadedBillNos;
    res.status(201).json(out);
  } catch (error) {
    return sendBillSaveError(res, error, "Error creating owner bill");
  }
  });
});

// 4. Update bill
router.patch("/:id", async (req, res) => {
  if (!requireAdminUser(req, res)) return undefined;
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid bill id" });
  }
  const userId = getDataOwnerId(req.user);
  return withOwnerBillLock(userId, async () => {
  try {
    const bizFilter = req.businessOwnerId
      ? { businessOwnerId: req.businessOwnerId }
      : {};

    const prevBill = await OwnerBill.findOne({
      _id: req.params.id,
      userId,
      ...bizFilter,
    });
    if (!prevBill) {
      return res.status(404).json({ message: "Bill not found" });
    }

    const prevObj = prevBill.toObject();
    const prevLotById = new Map(
      (prevObj.lots || [])
        .filter((l) => l?.lotId)
        .map((l) => [String(l.lotId), l]),
    );
    const mergedRaw = {
      ...prevObj,
      ...req.body,
      lots: stripBillSubdocIds(
        Array.isArray(req.body.lots) ? req.body.lots : prevObj.lots,
        prevLotById,
      ),
      paymentsReceived: stripBillSubdocIds(
        Array.isArray(req.body.paymentsReceived)
          ? req.body.paymentsReceived
          : prevObj.paymentsReceived,
      ),
      postBillSettlements: stripBillSubdocIds(
        Array.isArray(req.body.postBillSettlements)
          ? req.body.postBillSettlements
          : prevObj.postBillSettlements,
      ),
    };
    const cleanBody = sanitizeBillPayload(mergedRaw);

    const conflict = await OwnerBill.findOne({
      userId,
      businessOwnerId: prevBill.businessOwnerId,
      bookNo: cleanBody.bookNo,
      billNo: cleanBody.billNo,
      _id: { $ne: prevBill._id },
    });
    if (conflict) {
      return res.status(409).json({
        message: `Bill #${cleanBody.billNo} (Book ${cleanBody.bookNo}) pehle se database mein mojood hai!`,
      });
    }

    const auditEntry = buildBillUpdatedAudit(prevObj, cleanBody, req.user);
    const updateDoc = applyAuditLogUpdate(cleanBody, prevObj.auditLog, auditEntry);

    const bill = await OwnerBill.findOneAndUpdate(
      { _id: prevBill._id, userId },
      updateDoc,
      { new: true, runValidators: true }
    );
    if (!bill) {
      return res.status(404).json({ message: "Bill not found" });
    }

    if (bill.status === "draft") {
      let draftCascadedNos = [];
      if (prevBill.status !== "draft") {
        await rollbackFinalizedBillLinks(req, bill, prevBill, userId);
        try {
          const prevPred = await OwnerBill.findOne({
            userId,
            businessOwnerId: bill.businessOwnerId,
            status: { $ne: "draft" },
            $or: [
              { bookNo: { $lt: prevBill.bookNo } },
              { bookNo: prevBill.bookNo, billNo: { $lt: prevBill.billNo } },
            ],
          })
            .sort({ bookNo: -1, billNo: -1, createdAt: -1 })
            .select("grandTotalBaqaya")
            .lean();
          draftCascadedNos = await cascadeChainedSubsequentBills({
            userId,
            bizId: bill.businessOwnerId,
            startAfterBookNo: prevBill.bookNo,
            startAfterBillNo: prevBill.billNo,
            oldChainTailGrand: prevBill.grandTotalBaqaya,
            newChainTailGrand: prevPred ? prevPred.grandTotalBaqaya : prevBill.sabqaBaqaya,
            reason: "draft_revert",
          });
        } catch (cascadeErr) {
          console.warn("Could not cascade after draft revert:", cascadeErr.message);
        }
      }
      emitOrgChange(req, "owner_bill", {
        billId: String(bill._id),
        action: "owner_bill_updated",
        adminOnly: true,
      });
      const outDraft = normalize(bill);
      if (draftCascadedNos.length > 0) outDraft.cascadedBillNos = draftCascadedNos;
      return res.json(outDraft);
    }

    // 1. Sync Lots (mark active + combined children first so protectedObjectIds protects active children, then revert removed ones)
    try {
      const { protectedObjectIds } = await markIncludedLotsForBill(
        bill,
        userId,
        bill.businessOwnerId,
        new Date(),
      );

      await restoreRevertedLotsFromBill(
        {
          userId,
          $and: [
            bizScopeFilter(bill.businessOwnerId),
            {
              $or: [
                { ownerBillId: bill._id },
                {
                  billedInBillNo: prevBill.billNo,
                  billedInBookNo: prevBill.bookNo,
                },
              ],
            },
          ],
          _id: { $nin: protectedObjectIds },
        },
        prevBill,
        userId,
      );

      // Sync Paid lot settlement rows for this bill (batched; scoped cleanly with isRework via formatLotLinkedKey)
      const activePaidLotKeys = await syncAllBillLotPaidSettlementPayments({
        userId,
        bizId: bill.businessOwnerId,
        bill,
      });

      // Remove Paid rows for lots that were removed from this bill
      await Payment.deleteMany({
        userId,
        businessOwnerId: bill.businessOwnerId,
        type: "Paid",
        ownerBillId: bill._id,
        linkedLot: { $nin: activePaidLotKeys },
      });

      emitOrgChange(req, "lot", { action: "lots_billed", adminOnly: true });
    } catch (patchLotErr) {
      console.warn("Could not sync lots on bill patch:", patchLotErr.message);
    }

    // 2. Sync Received payments & post-bill settlements safely
    let billPaymentsUpdated = false;
    try {
      const paySyncRes = await syncBillReceivedAndPostSettlementPayments({
        bill,
        userId,
        bizId: bill.businessOwnerId,
        prevBill,
        unlinkRemoved: true,
      });
      billPaymentsUpdated = paySyncRes.billPaymentsUpdated;
    } catch (paySyncErr) {
      console.warn(
        "Could not sync payments on bill patch:",
        paySyncErr.message
      );
    }

    // 3. Update or upsert corresponding Tally marker
    try {
      await upsertBillTallyPayment({
        userId,
        bizId: bill.businessOwnerId,
        bill,
        prevBill,
      });
    } catch (tallyErr) {
      console.warn("Could not update tally on bill patch:", tallyErr.message);
    }

    // 4. Cascade Sabqa Baqaya & Tally updates to subsequent chained finalized bills
    let cascadedBillNos = [];
    try {
      let oldTail = prevBill.grandTotalBaqaya;
      if (prevBill.status === "draft") {
        const pred = await OwnerBill.findOne({
          userId,
          businessOwnerId: bill.businessOwnerId,
          status: { $ne: "draft" },
          $or: [
            { bookNo: { $lt: bill.bookNo } },
            { bookNo: bill.bookNo, billNo: { $lt: bill.billNo } },
          ],
        })
          .sort({ bookNo: -1, billNo: -1, createdAt: -1 })
          .select("grandTotalBaqaya")
          .lean();
        oldTail = pred ? pred.grandTotalBaqaya : bill.sabqaBaqaya;
      }
      cascadedBillNos = await cascadeChainedSubsequentBills({
        userId,
        bizId: bill.businessOwnerId,
        startAfterBookNo: bill.bookNo,
        startAfterBillNo: bill.billNo,
        oldChainTailGrand: oldTail,
        newChainTailGrand: bill.grandTotalBaqaya,
      });
    } catch (cascadeErr) {
      console.warn("Could not cascade subsequent bills after patch:", cascadeErr.message);
    }

    emitOrgChange(req, "payment", {
      action: "payment_recorded",
      linkPath: "/payments",
      adminOnly: true,
    });
    emitOrgChange(req, "owner_bill", {
      billId: String(bill._id),
      action: "owner_bill_updated",
      adminOnly: true,
    });
    const finalBill = billPaymentsUpdated
      ? await OwnerBill.findById(bill._id)
      : bill;
    const out = normalize(finalBill || bill);
    if (cascadedBillNos.length > 0) out.cascadedBillNos = cascadedBillNos;
    res.json(out);
  } catch (error) {
    return sendBillSaveError(res, error, "Error updating bill");
  }
  });
});

// 4b. Attach a post-bill cash payment (existing or new) or claim directly onto a finalized OwnerBill
router.post("/:id/settlements", async (req, res) => {
  if (!requireAdminUser(req, res)) return undefined;
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid bill id" });
  }
  const userId = getDataOwnerId(req.user);
  return withOwnerBillLock(userId, async () => {
  try {
    const bizFilter = req.businessOwnerId
      ? { businessOwnerId: req.businessOwnerId }
      : {};

    const prevBill = await OwnerBill.findOne({
      _id: req.params.id,
      userId,
      ...bizFilter,
    });
    if (!prevBill) {
      return res.status(404).json({ message: "Bill not found" });
    }
    if (prevBill.status === "draft") {
      return res.status(400).json({
        message: "Draft bill par post-bill settlement add nahi ho sakti. Pehle bill finalize karein.",
      });
    }

    const kind =
      String(req.body?.kind || "cash").trim().toLowerCase() === "claim"
        ? "claim"
        : "cash";
    const incomingPaymentId = String(req.body?.paymentId || "").trim();
    const rawDate = String(req.body?.date || "").trim();
    const rawNote = String(req.body?.note || "").trim();
    const rawAmount = toSafeNum(req.body?.amount);

    // Short 6-second duplicate-settlement fingerprint guard for manual cash / claim double-taps
    if (!incomingPaymentId && rawAmount > 0) {
      const fpKey = `${String(prevBill._id)}:${kind}:${rawAmount}:${rawDate}:${rawNote}`;
      const prevHit = recentSettlementFingerprints.get(fpKey);
      if (prevHit && prevHit.expiresAt > Date.now()) {
        return res.json(prevHit.payload);
      }
    }

    let linkedOrCreatedPay = null;
    let newEntry = null;

    if (kind === "cash" && incomingPaymentId) {
      if (!isValidObjectId(incomingPaymentId)) {
        return res.status(400).json({ message: "Invalid paymentId" });
      }
      const payDoc = await Payment.findOne({
        _id: incomingPaymentId,
        userId,
        ...bizScopeFilter(prevBill.businessOwnerId),
      });
      if (!payDoc) {
        return res.status(404).json({ message: "Payment record not found" });
      }
      if (payDoc.type !== "Received") {
        return res.status(400).json({
          message: "Sirf Received payments hi Owner Bill par settle ho sakti hain.",
        });
      }
      if (payDoc.isLegacySettled) {
        return res.status(409).json({
          message: "Yeh purani payment pehle se legacy settled mark hai.",
        });
      }
      if (
        (payDoc.ownerBillId &&
          String(payDoc.ownerBillId) !== String(prevBill._id)) ||
        (payDoc.billedInBillNo &&
          payDoc.billedInBillNo !== "none" &&
          String(payDoc.billedInBillNo) !== String(prevBill.billNo))
      ) {
        return res.status(409).json({
          message: `Yeh payment pehle se Bill #${payDoc.billedInBillNo || ""} par settled hai.`,
        });
      }
      const alreadyInBill = (prevBill.paymentsReceived || []).some(
        (p) => String(p.paymentId || "").trim() === String(payDoc._id),
      );
      const alreadyPostBill = (prevBill.postBillSettlements || []).some(
        (s) => String(s.paymentId || "").trim() === String(payDoc._id),
      );
      if (alreadyInBill || alreadyPostBill) {
        return res.status(409).json({
          message: `Yeh payment pehle se Bill #${prevBill.billNo} mein shamil hai.`,
        });
      }

      payDoc.ownerBillId = prevBill._id;
      payDoc.billedInBillNo = prevBill.billNo;
      payDoc.billedInBookNo = prevBill.bookNo;
      payDoc.billSettlementStage = "post_bill";
      await payDoc.save();
      linkedOrCreatedPay = payDoc;

      newEntry = {
        paymentId: String(payDoc._id),
        date: toIsoDateString(payDoc.date) || prevBill.date,
        amount: Math.max(0, toSafeNum(payDoc.amount)),
        kind: "cash",
        note:
          String(payDoc.note || "").trim() ||
          `Cash received on Bill #${prevBill.billNo}`,
      };
    } else if (kind === "cash") {
      if (rawAmount <= 0) {
        return res.status(400).json({ message: "Amount 0 se zyada hona chahiye" });
      }
      const entryDate =
        toIsoDateString(rawDate || new Date()) || toIsoDateString(new Date());
      const createdPay = await Payment.create({
        userId,
        businessOwnerId: prevBill.businessOwnerId,
        type: "Received",
        amount: rawAmount,
        party: "Owner",
        date: entryDate,
        note: rawNote
          ? `${rawNote} (Bill #${prevBill.billNo})`
          : `Cash received on Bill #${prevBill.billNo}`,
        ownerBillId: prevBill._id,
        billedInBillNo: prevBill.billNo,
        billedInBookNo: prevBill.bookNo,
        isBillManualCash: true,
        billSettlementStage: "post_bill",
      });
      linkedOrCreatedPay = createdPay;

      newEntry = {
        paymentId: String(createdPay._id),
        date: entryDate,
        amount: rawAmount,
        kind: "cash",
        note: rawNote || `Cash received on Bill #${prevBill.billNo}`,
      };
    } else {
      if (rawAmount <= 0) {
        return res.status(400).json({ message: "Claim amount 0 se zyada hona chahiye" });
      }
      const entryDate =
        toIsoDateString(rawDate || new Date()) || toIsoDateString(new Date());
      newEntry = {
        paymentId: "",
        date: entryDate,
        amount: rawAmount,
        kind: "claim",
        note: rawNote || `Bill #${prevBill.billNo} Claim / Katoti`,
      };
    }

    const prevObj = prevBill.toObject();
    const prevLotById = new Map(
      (prevObj.lots || [])
        .filter((l) => l?.lotId)
        .map((l) => [String(l.lotId), l]),
    );
    const mergedRaw = {
      ...prevObj,
      lots: stripBillSubdocIds(prevObj.lots, prevLotById),
      unpaidPreviousBills: stripBillSubdocIds(prevObj.unpaidPreviousBills),
      paymentsReceived: stripBillSubdocIds(prevObj.paymentsReceived),
      deductions: stripBillSubdocIds(prevObj.deductions),
      postBillSettlements: [
        ...stripBillSubdocIds(prevObj.postBillSettlements),
        newEntry,
      ],
    };
    const cleanBody = sanitizeBillPayload(mergedRaw);

    const settlementAudit = buildPostBillSettlementAudit({
      prevBill: prevObj,
      nextBill: cleanBody,
      kind,
      amount: newEntry.amount,
      note: newEntry.note,
      user: req.user,
    });

    const updatedBill = await OwnerBill.findOneAndUpdate(
      { _id: prevBill._id, userId },
      applyAuditLogUpdate(
        {
          issuedNetPayable: cleanBody.issuedNetPayable,
          postBillSettlements: cleanBody.postBillSettlements,
          totalPostBillCash: cleanBody.totalPostBillCash,
          totalPostBillClaims: cleanBody.totalPostBillClaims,
          totalPostBillSettled: cleanBody.totalPostBillSettled,
          grandTotalBaqaya: cleanBody.grandTotalBaqaya,
        },
        prevObj.auditLog,
        settlementAudit,
      ),
      { new: true, runValidators: true },
    );
    if (!updatedBill) {
      return res.status(404).json({ message: "Bill not found" });
    }

    try {
      await upsertBillTallyPayment({
        userId,
        bizId: updatedBill.businessOwnerId,
        bill: updatedBill,
        prevBill,
      });
    } catch (tallyErr) {
      console.warn(
        "Could not update tally on post-bill settlement:",
        tallyErr.message,
      );
    }

    let cascadedBillNos = [];
    try {
      cascadedBillNos = await cascadeChainedSubsequentBills({
        userId,
        bizId: updatedBill.businessOwnerId,
        startAfterBookNo: updatedBill.bookNo,
        startAfterBillNo: updatedBill.billNo,
        oldChainTailGrand: prevBill.grandTotalBaqaya,
        newChainTailGrand: updatedBill.grandTotalBaqaya,
      });
    } catch (cascadeErr) {
      console.warn(
        "Could not cascade subsequent bills after settlement:",
        cascadeErr.message,
      );
    }

    emitOrgChange(req, "payment", {
      action: "payment_recorded",
      linkPath: "/payments",
      adminOnly: true,
    });
    emitOrgChange(req, "owner_bill", {
      billId: String(updatedBill._id),
      action: "owner_bill_updated",
      adminOnly: true,
    });

    const responsePayload = {
      bill: normalize(updatedBill),
      payment: linkedOrCreatedPay ? normalize(linkedOrCreatedPay) : null,
      cascadedBillNos,
    };
    if (!incomingPaymentId && rawAmount > 0) {
      const fpKey = `${String(prevBill._id)}:${kind}:${rawAmount}:${rawDate}:${rawNote}`;
      recentSettlementFingerprints.set(fpKey, {
        payload: responsePayload,
        expiresAt: Date.now() + 6000,
      });
      if (recentSettlementFingerprints.size > 200) {
        const nowTs = Date.now();
        for (const [k, v] of recentSettlementFingerprints) {
          if (v.expiresAt <= nowTs) recentSettlementFingerprints.delete(k);
        }
      }
    }
    res.json(responsePayload);
  } catch (error) {
    return sendBillSaveError(res, error, "Error settling against bill");
  }
  });
});

// 5. Delete bill (safely unlinks pre-existing Received payments without deleting them)
router.delete("/:id", async (req, res) => {
  if (!requireAdminUser(req, res)) return undefined;
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid bill id" });
  }
  const userId = getDataOwnerId(req.user);
  return withOwnerBillLock(userId, async () => {
  try {
    const bizFilter = req.businessOwnerId
      ? { businessOwnerId: req.businessOwnerId }
      : {};

    const bill = await OwnerBill.findOneAndDelete({
      _id: req.params.id,
      userId,
      ...bizFilter,
    });
    if (!bill) {
      return res.status(404).json({ message: "Bill not found" });
    }

    let cascadedBillNos = [];
    if (bill.status !== "draft") {
      await rollbackFinalizedBillLinks(req, bill, bill, userId);
      try {
        const pred = await OwnerBill.findOne({
          userId,
          businessOwnerId: bill.businessOwnerId,
          status: { $ne: "draft" },
          $or: [
            { bookNo: { $lt: bill.bookNo } },
            { bookNo: bill.bookNo, billNo: { $lt: bill.billNo } },
          ],
        })
          .sort({ bookNo: -1, billNo: -1, createdAt: -1 })
          .select("grandTotalBaqaya")
          .lean();
        cascadedBillNos = await cascadeChainedSubsequentBills({
          userId,
          bizId: bill.businessOwnerId,
          startAfterBookNo: bill.bookNo,
          startAfterBillNo: bill.billNo,
          oldChainTailGrand: bill.grandTotalBaqaya,
          newChainTailGrand: pred ? pred.grandTotalBaqaya : bill.sabqaBaqaya,
          reason: "deleted",
        });
      } catch (cascadeErr) {
        console.warn("Could not cascade subsequent bills after delete:", cascadeErr.message);
      }
    }

    emitOrgChange(req, "owner_bill", {
      billId: String(bill._id),
      action: "owner_bill_deleted",
      adminOnly: true,
    });
    res.json({ message: "Bill deleted successfully", cascadedBillNos });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error deleting bill", error: error.message });
  }
  });
});

module.exports = router;

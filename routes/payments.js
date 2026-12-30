const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();
const Payment = require("../models/Payment");
const Party = require("../models/Party");
const OwnerBill = require("../models/OwnerBill");
const {
  getBusinessOwnerFilter,
  getDataOwnerId,
  getOwnerFilter,
  getPartyPaymentOrConditions,
  isParty,
  requireAdminUser,
  isTenantAdmin,
  stripPrivatePaymentFieldsForParty,
  validateObjectIdParam,
} = require("../utils/access");
const { parsePaginationQuery, paginatedJson } = require("../utils/pagination");
const { emitOrgChange } = require("../utils/realtime");
const { notifyPaymentRecorded, notifyPaymentUpdated, notifyPaymentDeleted } = require("../utils/lotNotifications");
const { resolvePaymentReceiptFlags } = require("../utils/paymentMeta");

router.param("id", validateObjectIdParam);

const normalize = (doc) => {
  const o = typeof doc?.toObject === "function" ? doc.toObject() : doc;
  return { ...o, id: String(o._id) };
};
const stripOwnership = ({
  userId: _userId,
  businessOwnerId: _businessOwnerId,
  _id: _mongoId,
  id: _id,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  ...data
}) => data;

/** Keep hasReceipt in sync with the stored slip so list/bootstrap can flag rows without the blob. */
const withReceiptFlag = (data) => {
  if (Object.prototype.hasOwnProperty.call(data, "receipt")) {
    const isString = typeof data.receipt === "string";
    const receiptStr = isString ? data.receipt.trim() : "";
    data.hasReceipt = receiptStr !== "";
    
    if (data.hasReceipt) {
      if (!receiptStr.startsWith("data:image/") && !receiptStr.startsWith("data:application/pdf")) {
        const err = new Error("Invalid receipt format. Must be an image or PDF data URI.");
        err.statusCode = 400;
        throw err;
      }
    }
  }
  return data;
};

const withPartyId = async (payload, userId, businessOwnerId = null) => {
  const data = { ...payload };
  if (Object.prototype.hasOwnProperty.call(data, "partyId")) {
    const rawPid = String(data.partyId || "").trim();
    if (!rawPid || !mongoose.Types.ObjectId.isValid(rawPid)) {
      data.partyId = "";
    } else {
      const owned = await Party.findOne({ _id: rawPid, userId, deletedAt: null })
        .select("_id")
        .lean();
      data.partyId = owned ? String(owned._id) : "";
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, "party")) {
    const cleanParty = String(data.party || "").trim();
    if (!cleanParty || cleanParty.toLowerCase() === "owner") {
      data.partyId = "";
      return data;
    }
    if (!data.partyId) {
      let party = null;
      if (businessOwnerId) {
        party = await Party.findOne({
          userId,
          businessOwnerId,
          name: cleanParty,
          deletedAt: null,
        })
          .select("_id")
          .lean();
      }
      if (!party) {
        party = await Party.findOne({
          userId,
          name: cleanParty,
          deletedAt: null,
        })
          .select("_id")
          .lean();
      }
      data.partyId = party ? String(party._id) : "";
    }
  }
  return data;
};

/** Resolve active finalized OwnerBill blocking destructive edits/deletes on this payment, if any. */
const findBlockingOwnerBillForPayment = async (paymentDoc, userId) => {
  if (!paymentDoc) return null;
  if (paymentDoc.ownerBillId && mongoose.Types.ObjectId.isValid(String(paymentDoc.ownerBillId))) {
    const byId = await OwnerBill.findOne({
      _id: paymentDoc.ownerBillId,
      userId,
      status: { $ne: "draft" },
    })
      .select("_id bookNo billNo")
      .lean();
    if (byId) return byId;
  }

  const byRef = await OwnerBill.findOne({
    userId,
    status: { $ne: "draft" },
    $or: [
      { "paymentsReceived.paymentId": String(paymentDoc._id) },
      { "postBillSettlements.paymentId": String(paymentDoc._id) },
    ],
  })
    .select("_id bookNo billNo")
    .lean();
  if (byRef) return byRef;

  const billNoNum = Number(paymentDoc.billedInBillNo);
  if (
    Number.isFinite(billNoNum) &&
    billNoNum > 0 &&
    paymentDoc.businessOwnerId
  ) {
    const byBillNo = await OwnerBill.findOne({
      userId,
      businessOwnerId: paymentDoc.businessOwnerId,
      billNo: billNoNum,
      ...(paymentDoc.billedInBookNo ? { bookNo: paymentDoc.billedInBookNo } : {}),
      status: { $ne: "draft" },
    })
      .select("_id bookNo billNo")
      .lean();
    if (byBillNo) return byBillNo;
  }

  return null;
};

const paymentBillLockMessage = (paymentDoc, bill, verb = "delete") => {
  const billLabel = `Owner Bill #${bill.billNo} (Book ${bill.bookNo || 1})`;
  if (paymentDoc.isBillManualCash) {
    return `Cannot ${verb}: this cash payment belongs to ${billLabel}. Edit or delete it inside that bill instead.`;
  }
  const isOwnerPaid =
    paymentDoc.type === "Paid" &&
    String(paymentDoc.party || "").trim().toLowerCase() === "owner";
  if (isOwnerPaid) {
    return `Cannot ${verb}: this lot bill entry belongs to ${billLabel}. Edit or delete that bill instead.`;
  }
  if (paymentDoc.billSettlementStage === "post_bill") {
    return `Cannot ${verb}: this payment is settled as post-bill cash on ${billLabel}. Remove/unlink it from that bill's Post-Bill Settlement section first.`;
  }
  return `Cannot ${verb}: this payment is settled in ${billLabel}. Unselect it from that bill first.`;
};

// Get all payments
router.get("/", async (req, res) => {
  try {
    const allWorkspaces =
      String(req.query.scope || "").toLowerCase() === "all" &&
      isTenantAdmin(req.user);

    const partyAllBiz =
      String(req.query.partyScope || "").toLowerCase() === "all" &&
      isParty(req.user);

    let filter;
    if (isParty(req.user)) {
      const partyMatch = getPartyPaymentOrConditions(req.user);

      filter = {
        ...getOwnerFilter(req),
        ...(partyAllBiz ? {} : getBusinessOwnerFilter(req)),
        $or: partyMatch,
      };
    } else if (allWorkspaces) {
      filter = { ...getOwnerFilter(req) };
    } else {
      filter = { ...getOwnerFilter(req), ...getBusinessOwnerFilter(req) };
    }

    const typeQ = String(req.query.type || "").trim();
    if (typeQ) filter.type = typeQ;

    const bizOwnerQ = String(req.query.businessOwnerId || "").trim();
    if (bizOwnerQ) {
      if (!mongoose.Types.ObjectId.isValid(bizOwnerQ)) {
        return res.status(400).json({ message: "Invalid businessOwnerId" });
      }
      filter.businessOwnerId = bizOwnerQ;
    }

    const partyKind = String(req.query.partyKind || "")
      .trim()
      .toLowerCase();
    if (partyKind === "owner") {
      filter.party = /^\s*owner\s*$/i;
    } else if (partyKind === "nonowner") {
      filter.party = { $not: /^\s*owner\s*$/i };
    }

    const pagination = parsePaginationQuery(req);
    const sort = { createdAt: -1 };
    // Slip images are excluded from list payloads (loaded lazily per row via GET /payments/:id).
    const listSelect = "-receipt";
    if (pagination.paginate) {
      const [rows, total] = await Promise.all([
        Payment.find(filter)
          .select(listSelect)
          .sort(sort)
          .skip(pagination.skip)
          .limit(pagination.limit)
          .lean(),
        Payment.countDocuments(filter),
      ]);
      const slipIds = await resolvePaymentReceiptFlags(rows);
      return paginatedJson(
        res,
        rows.map((doc) => {
          const item = {
            ...doc,
            id: String(doc._id),
            hasReceipt: doc.hasReceipt === true || slipIds.has(String(doc._id)),
          };
          return isParty(req.user) ? stripPrivatePaymentFieldsForParty(item) : item;
        }),
        total,
        pagination.page,
        pagination.limit,
      );
    }

    let listQuery = Payment.find(filter).select(listSelect).sort(sort);
    if (listQuery && typeof listQuery.batchSize === "function") {
      listQuery = listQuery.batchSize(5000);
    }
    const payments = await listQuery.lean();
    const slipIds = await resolvePaymentReceiptFlags(payments);
    res.json(
      payments.map((doc) => {
        const item = {
          ...doc,
          id: String(doc._id),
          hasReceipt: doc.hasReceipt === true || slipIds.has(String(doc._id)),
        };
        return isParty(req.user) ? stripPrivatePaymentFieldsForParty(item) : item;
      }),
    );
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching payments", error: error.message });
  }
});

// Get single payment
router.get("/:id", async (req, res) => {
  try {
    // Party payments span every workspace (same as partyScope=all list). Do not filter by
    // businessOwnerId here — that made slips visible in the list but 404 on open.
    const filter = isParty(req.user)
      ? {
          _id: req.params.id,
          ...getOwnerFilter(req),
          $or: getPartyPaymentOrConditions(req.user),
        }
      : {
          _id: req.params.id,
          ...getOwnerFilter(req),
          ...getBusinessOwnerFilter(req),
        };
    const payment = await Payment.findOne(filter).lean();
    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }
    res.set("Cache-Control", "private, no-cache");
    const payload = normalize(payment);
    res.json(
      isParty(req.user) ? stripPrivatePaymentFieldsForParty(payload) : payload,
    );
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching payment", error: error.message });
  }
});

// Create payment
router.post("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const userId = getDataOwnerId(req.user);
    const data = withReceiptFlag(
      await withPartyId(stripOwnership(req.body), userId, req.businessOwnerId),
    );
    const payment = new Payment({
      ...data,
      userId,
      businessOwnerId: req.businessOwnerId,
    });
    const saved = await payment.save();
    const savedSlim = normalize(saved);
    savedSlim.hasReceipt = Boolean(savedSlim.hasReceipt || savedSlim.receipt);
    delete savedSlim.receipt;
    res.status(201).json(savedSlim);
    const paymentObj = saved.toObject ? saved.toObject() : saved;
    const partyLabel = String(paymentObj.party || "")
      .trim()
      .toLowerCase();
    const isPartyPayment = partyLabel && partyLabel !== "owner";
    if (isPartyPayment) {
      const linkPath = "/payments";
      emitOrgChange(req, "payment", {
        paymentId: String(saved._id),
        action: "payment_recorded",
        linkPath,
        partyId: String(paymentObj.partyId || ""),
      });
      void notifyPaymentRecorded({ payment: paymentObj, ownerId: userId });
    } else {
      emitOrgChange(req, "payment", {
        paymentId: String(saved._id),
        adminOnly: true,
      });
    }
  } catch (error) {
    const status =
      error?.statusCode === 400 ||
      error?.name === "ValidationError" ||
      error?.name === "CastError"
        ? 400
        : 500;
    res
      .status(status)
      .json({ message: "Error creating payment", error: error.message });
  }
});

// Update payment
router.patch("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const userId = getDataOwnerId(req.user);
    const data = withReceiptFlag(
      await withPartyId(stripOwnership(req.body), userId, req.businessOwnerId),
    );
    const filter = {
      _id: req.params.id,
      userId,
      ...(req.businessOwnerId ? { businessOwnerId: req.businessOwnerId } : {}),
    };
    const existingPayment = await Payment.findOne(filter)
      .select("partyId party amount type date note linkedLot businessOwnerId ownerBillId billedInBillNo billedInBookNo isBillManualCash")
      .lean();
    if (!existingPayment) {
      return res.status(404).json({ message: "Payment not found" });
    }
    const blockingBill = await findBlockingOwnerBillForPayment(existingPayment, userId);
    if (blockingBill) {
      const touchesFinancialField =
        (data.amount !== undefined && Number(data.amount) !== Number(existingPayment.amount)) ||
        (data.type !== undefined && String(data.type) !== String(existingPayment.type)) ||
        (data.party !== undefined && String(data.party || "").trim() !== String(existingPayment.party || "").trim()) ||
        (data.date !== undefined && String(data.date || "").slice(0, 10) !== String(existingPayment.date || "").slice(0, 10)) ||
        (data.linkedLot !== undefined && String(data.linkedLot || "").trim() !== String(existingPayment.linkedLot || "").trim());
      if (touchesFinancialField) {
        return res.status(409).json({
          code: "PAYMENT_LINKED_TO_BILL",
          message: paymentBillLockMessage(existingPayment, blockingBill, "modify"),
        });
      }
    }
    let payUpdateQuery = Payment.findOneAndUpdate(
      filter,
      data,
      {
        new: true,
        runValidators: true,
        projection: "-receipt",
        lean: true,
      },
    );
    if (payUpdateQuery && typeof payUpdateQuery.select === "function") {
      payUpdateQuery = payUpdateQuery.select("-receipt");
    }
    if (payUpdateQuery && typeof payUpdateQuery.lean === "function") {
      payUpdateQuery = payUpdateQuery.lean();
    }
    const payment = await payUpdateQuery;
    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }
    if (typeof payment.hasReceipt !== "boolean" && typeof Payment.find === "function") {
      const slipIds = await resolvePaymentReceiptFlags([payment]);
      payment.hasReceipt = slipIds.has(String(payment._id));
    }
    const updatedSlim = normalize(payment);
    delete updatedSlim.receipt;
    res.json(updatedSlim);
    const paymentObj = payment.toObject ? payment.toObject() : payment;
    const partyLabel = String(paymentObj.party || "").trim().toLowerCase();
    const isPartyPayment = Boolean(partyLabel && partyLabel !== "owner" && paymentObj.partyId);
    emitOrgChange(req, "payment", {
      paymentId: String(payment._id),
      action: "payment_updated",
      linkPath: "/payments",
      previousPartyId: String(existingPayment.partyId || ""),
      ...(isPartyPayment ? { partyId: String(paymentObj.partyId) } : { adminOnly: true }),
    });
    void notifyPaymentUpdated({ payment: paymentObj, ownerId: userId });
  } catch (error) {
    const status =
      error?.statusCode === 400 ||
      error?.name === "ValidationError" ||
      error?.name === "CastError"
        ? 400
        : 500;
    res
      .status(status)
      .json({ message: "Error updating payment", error: error.message });
  }
});

// Delete payment
router.delete("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const filter = {
      _id: req.params.id,
      userId: getDataOwnerId(req.user),
      ...(req.businessOwnerId ? { businessOwnerId: req.businessOwnerId } : {}),
    };
    const existing = await Payment.findOne(filter)
      .select("_id type party ownerBillId billedInBillNo billedInBookNo businessOwnerId isBillManualCash")
      .lean();
    if (!existing) {
      return res.status(404).json({ message: "Payment not found" });
    }
    const blockingBill = await findBlockingOwnerBillForPayment(existing, getDataOwnerId(req.user));
    if (blockingBill) {
      return res.status(409).json({
        code: "PAYMENT_LINKED_TO_BILL",
        message: paymentBillLockMessage(existing, blockingBill, "delete"),
      });
    }
    const payment = await Payment.findOneAndDelete(filter);
    if (!payment) {
      return res.status(404).json({ message: "Payment not found" });
    }
    res.json({ message: "Payment deleted successfully" });
    const paymentObj = payment.toObject ? payment.toObject() : payment;
    const partyLabel = String(paymentObj.party || "").trim().toLowerCase();
    const isPartyPayment = Boolean(partyLabel && partyLabel !== "owner" && paymentObj.partyId);
    emitOrgChange(req, "payment", {
      paymentId: String(payment._id),
      action: "payment_deleted",
      linkPath: "/payments",
      ...(isPartyPayment ? { partyId: String(paymentObj.partyId) } : { adminOnly: true }),
    });
    void notifyPaymentDeleted({ payment: paymentObj, ownerId: getDataOwnerId(req.user) });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error deleting payment", error: error.message });
  }
});

module.exports = router;

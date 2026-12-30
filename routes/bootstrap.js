const express = require("express");
const router = express.Router();
const BusinessOwner = require("../models/BusinessOwner");
const Party = require("../models/Party");
const GhausiaLot = require("../models/GhausiaLot");
const Payment = require("../models/Payment");
const PartyEdit = require("../models/PartyEdit");
const OwnerBill = require("../models/OwnerBill");
const {
  getDataOwnerId,
  getOwnerFilter,
  getScopedFilter,
  getPartyAllBusinessLotsFilter,
  getPartyPaymentOrConditions,
  getBusinessOwnerFilter,
  isParty,
  isTenantAdmin,
  resolvePartyWorkspaceLabel,
  sanitizePartyForParty,
  stripPrivateLotFieldsForParty,
  stripPrivatePartyEditFieldsForParty,
  stripPrivatePaymentFieldsForParty,
} = require("../utils/access");
const { resolvePartyEditsMediaMeta } = require("../utils/partyEditMeta");
const { resolvePaymentReceiptFlags } = require("../utils/paymentMeta");

const mapPayment = (doc) => ({ ...doc, id: String(doc._id) });
const mapOwner = (doc) => ({ ...doc, id: String(doc._id) });
const mapPartyEdit = (doc) => ({ ...doc, id: String(doc._id) });
const mapOwnerBill = (doc) => ({ ...doc, id: String(doc._id) });
const withBatch = (q, size = 5000) =>
  q && typeof q.batchSize === "function" ? q.batchSize(size) : q;

const ghausiaLotsFilter = (req, { scopeAll, partyScopeAll }) => {
  if (partyScopeAll && isParty(req.user)) {
    return getPartyAllBusinessLotsFilter(req.user);
  }
  if (scopeAll && isTenantAdmin(req.user)) {
    return { userId: getDataOwnerId(req.user) };
  }
  return getScopedFilter(req);
};

const paymentsFilter = (req, { scopeAll, partyScopeAll }) => {
  if (isParty(req.user)) {
    const partyMatch = getPartyPaymentOrConditions(req.user);
    return {
      ...getOwnerFilter(req),
      ...(partyScopeAll ? {} : getBusinessOwnerFilter(req)),
      $or: partyMatch,
    };
  }
  if (scopeAll && isTenantAdmin(req.user)) {
    return { ...getOwnerFilter(req) };
  }
  return { ...getOwnerFilter(req), ...getBusinessOwnerFilter(req) };
};

async function partyAllowedLotIds(req, partyScopeAll) {
  if (!isParty(req.user)) return null;
  if (partyScopeAll) {
    const lots = await GhausiaLot.find(getPartyAllBusinessLotsFilter(req.user))
      .select("_id")
      .lean();
    return lots.map((lot) => String(lot._id));
  }
  const pid = String(req.user.partyId || "").trim();
  if (!pid) return [];
  const lots = await GhausiaLot.find({
    userId: getDataOwnerId(req.user),
    partyId: pid,
  })
    .select("_id")
    .lean();
  return lots.map((lot) => String(lot._id));
}

async function fetchPartyEdits(
  req,
  { scopeAll, partyScopeAll },
  receiptSelect,
  precomputedLotIds,
) {
  const partyLedgerAll = partyScopeAll && isParty(req.user);
  let allowedLotIds = null;
  if (precomputedLotIds !== undefined) {
    allowedLotIds = precomputedLotIds;
  } else if (partyLedgerAll || isParty(req.user)) {
    allowedLotIds = await partyAllowedLotIds(req, partyScopeAll);
  }

  const allWorkspaces = scopeAll && isTenantAdmin(req.user);
  const bizFilter =
    allWorkspaces || partyLedgerAll ? {} : getBusinessOwnerFilter(req);
  const filter = {
    ...getOwnerFilter(req),
    ...bizFilter,
    ...(allowedLotIds !== null ? { lotId: { $in: allowedLotIds } } : {}),
  };

  let query = withBatch(PartyEdit.find(filter).sort({ createdAt: -1 }));
  if (receiptSelect) query = query.select(receiptSelect);
  const rows = await query.lean();

  // When base64 media blobs are excluded, resolve metadata flags from persisted booleans/counts
  // (zero extra DB queries), lazily backfilling any legacy docs without persisted flags.
  if (receiptSelect) {
    return resolvePartyEditsMediaMeta(PartyEdit, rows);
  }

  return rows.map((doc) => {
    const lotImagesCount = Array.isArray(doc.lotImages)
      ? doc.lotImages.length
      : 0;
    return {
      ...mapPartyEdit(doc),
      hasReceipt: typeof doc.receipt === "string" && doc.receipt.trim() !== "",
      hasPartyVoiceNote:
        typeof doc.partyVoiceNote === "string" &&
        doc.partyVoiceNote.trim() !== "",
      hasAdminVoiceNote:
        typeof doc.adminVoiceNote === "string" &&
        doc.adminVoiceNote.trim() !== "",
      hasLotImages: lotImagesCount > 0,
      lotImagesCount,
    };
  });
}

function attachOwnerNames(lots, ownerNameMap) {
  if (!ownerNameMap || !ownerNameMap.size) return lots;
  return lots.map((lot) => {
    const rawId = lot.businessOwnerId;
    const oid =
      rawId != null && typeof rawId === "object"
        ? String(rawId._id ?? rawId.id ?? "")
        : String(rawId ?? "");
    const name = ownerNameMap.get(oid);
    if (!name) return lot;
    return { ...lot, businessOwnerId: { _id: oid, name } };
  });
}

async function fetchPayments(req, opts) {
  const filter = paymentsFilter(req, opts);
  // Slip images are excluded here (loaded lazily via GET /payments/:id); hasReceipt flags presence.
  const rows = await withBatch(
    Payment.find(filter)
      .select("-receipt")
      .sort({ createdAt: -1 }),
  ).lean();
  const slipIds = await resolvePaymentReceiptFlags(rows);
  return rows.map((doc) => ({
    ...mapPayment(doc),
    hasReceipt: doc.hasReceipt === true || slipIds.has(String(doc._id)),
  }));
}

/** Workspace directory for party users — derived from the owners referenced by their accessible lots. */
function partyBusinessOwnersFromLots(lotArrays, ownerNameMap) {
  const seen = new Map();
  for (const lots of lotArrays) {
    for (const lot of lots || []) {
      const raw = lot.businessOwnerId;
      const id =
        raw != null && typeof raw === "object"
          ? String(raw._id ?? raw.id ?? "")
          : String(raw ?? "");
      if (!id || seen.has(id)) continue;
      const name =
        ownerNameMap.get(id) ||
        (raw != null && typeof raw === "object"
          ? String(raw.name ?? "").trim()
          : "");
      seen.set(id, { _id: id, id, name });
    }
  }
  return [...seen.values()];
}
router.get("/", async (req, res) => {
  try {
    const includeReceipts =
      String(req.query.includeReceipts || "").toLowerCase() === "1" ||
      req.query.includeReceipts === "true";
    const scopeOnly = String(req.query.scopeOnly || "").toLowerCase();
    const isWorkspaceScopedOnly = scopeOnly === "workspace";

    // No response caching here: an in-memory TTL cache is per Node process, so on hosts that
    // run several app processes (cPanel / LiteSpeed) a write cleared only one process's copy and
    // other processes kept serving the old snapshot for a few seconds (old totals flashing in UI).
    res.set("Cache-Control", "no-store");

    const receiptSelect = includeReceipts
      ? "-lotImages -partyVoiceNote -adminVoiceNote"
      : "-receipt -lotImages -partyVoiceNote -adminVoiceNote";

    if (isTenantAdmin(req.user)) {
      const userId = getDataOwnerId(req.user);
      const ownersPromise = BusinessOwner.find({
        userId,
        status: "active",
        deletedAt: null,
      })
        .sort({ isDefault: -1, createdAt: 1 })
        .lean();

      // When scopeOnly=workspace, skip the 3 expensive reporting (scope=all) queries.
      // The client already has reporting data cached and will refresh it in the background.
      if (isWorkspaceScopedOnly) {
        const [businessOwners, parties, rawLots, payments, partyEdits] =
          await Promise.all([
            ownersPromise,
            Party.find({ userId, deletedAt: null }).sort({ name: 1 }).lean(),
            withBatch(
              GhausiaLot.find(
                ghausiaLotsFilter(req, { scopeAll: false, partyScopeAll: false }),
              ).sort({ receivedDate: -1 }),
            ).lean(),
            fetchPayments(req, { scopeAll: false, partyScopeAll: false }),
            fetchPartyEdits(
              req,
              { scopeAll: false, partyScopeAll: false },
              receiptSelect,
            ),
          ]);

        const ownerNameMap = new Map(
          businessOwners.map((owner) => [String(owner._id), owner.name]),
        );

        return res.json({
          businessOwners: businessOwners.map(mapOwner),
          parties,
          ghausiaLots: attachOwnerNames(rawLots, ownerNameMap),
          payments,
          partyEdits,
        });
      }

      // Single superset payload (both ?minimal=1 and full calls): client derives active workspace
      // slices in memory, avoiding duplicate single-workspace + all-workspace MongoDB queries.
      const [
        businessOwners,
        parties,
        rawReportingLots,
        reportingPayments,
        reportingPartyEdits,
        reportingOwnerBills,
      ] = await Promise.all([
        ownersPromise,
        Party.find({ userId, deletedAt: null }).sort({ name: 1 }).lean(),
        withBatch(
          GhausiaLot.find(
            ghausiaLotsFilter(req, { scopeAll: true, partyScopeAll: false }),
          ).sort({ receivedDate: -1 }),
        ).lean(),
        fetchPayments(req, { scopeAll: true, partyScopeAll: false }),
        fetchPartyEdits(
          req,
          { scopeAll: true, partyScopeAll: false },
          receiptSelect,
        ),
        withBatch(
          OwnerBill.find({ userId }).sort({ bookNo: -1, billNo: -1, createdAt: -1 }),
        ).lean(),
      ]);

      const ownerNameMap = new Map(
        businessOwners.map((owner) => [String(owner._id), owner.name]),
      );

      return res.json({
        businessOwners: businessOwners.map(mapOwner),
        parties,
        reporting: {
          lots: attachOwnerNames(rawReportingLots, ownerNameMap),
          payments: reportingPayments,
          partyEdits: reportingPartyEdits,
          ownerBills: reportingOwnerBills.map(mapOwnerBill),
        },
      });
    }

    if (isParty(req.user)) {
      const mongoose = require("mongoose");
      const validPartyObjId =
        req.user.partyId &&
        mongoose.Types.ObjectId.isValid(String(req.user.partyId).trim())
          ? String(req.user.partyId).trim()
          : null;
      const partyDocPromise = validPartyObjId
        ? Party.find({
            userId: getDataOwnerId(req.user),
            _id: validPartyObjId,
            deletedAt: null,
          })
            .sort({ name: 1 })
            .lean()
        : Promise.resolve([]);

      const [crossLotsRaw, tenantOwners, rawParties, partyCrossPayments] =
        await Promise.all([
          withBatch(
            GhausiaLot.find(getPartyAllBusinessLotsFilter(req.user)).sort({
              receivedDate: -1,
            }),
          ).lean(),
          BusinessOwner.find({
            userId: getDataOwnerId(req.user),
            deletedAt: null,
          })
            .select("_id name")
            .lean(),
          partyDocPromise,
          fetchPayments(req, { scopeAll: false, partyScopeAll: true }),
        ]);

      const crossLotIds = crossLotsRaw.map((l) => String(l._id));
      const primaryPartyDoc = rawParties[0] || null;
      const parties = rawParties.map(sanitizePartyForParty);
      const ownerNameMap = new Map(
        tenantOwners.map((owner) => [
          String(owner._id),
          resolvePartyWorkspaceLabel(owner._id, owner.name, primaryPartyDoc),
        ]),
      );

      const partyCrossLots = attachOwnerNames(crossLotsRaw, ownerNameMap);
      const partyCrossPartyEdits = await fetchPartyEdits(
        req,
        { scopeAll: false, partyScopeAll: true },
        receiptSelect,
        crossLotIds,
      );

      const safeCrossLots = partyCrossLots.map(stripPrivateLotFieldsForParty);
      const safeCrossPayments = partyCrossPayments.map(
        stripPrivatePaymentFieldsForParty,
      );
      const safeCrossEdits = partyCrossPartyEdits.map(
        stripPrivatePartyEditFieldsForParty,
      );
      return res.json({
        parties,
        businessOwners: partyBusinessOwnersFromLots(
          [safeCrossLots],
          ownerNameMap,
        ),
        partyCross: {
          lots: safeCrossLots,
          payments: safeCrossPayments,
          partyEdits: safeCrossEdits,
        },
      });
    }

    return res.json({});
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error loading bootstrap data", error: error.message });
  }
});

module.exports = router;

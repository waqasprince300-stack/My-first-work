const hasNonEmptyString = (val) => typeof val === "string" && val.trim() !== "";

/**
 * Keep persisted media presence flags on PartyEdit writes in sync with blobs so list/bootstrap
 * endpoints do not have to scan base64 fields on every read.
 */
function syncPartyEditMediaFlagsOnWrite(
  patchObj,
  existingDoc = null,
  { fillDefaults = false } = {},
) {
  if (!patchObj || typeof patchObj !== "object") return patchObj;

  if (Object.prototype.hasOwnProperty.call(patchObj, "receipt")) {
    patchObj.hasReceipt = hasNonEmptyString(patchObj.receipt);
  } else if (fillDefaults) {
    patchObj.hasReceipt = existingDoc
      ? Boolean(existingDoc.hasReceipt || hasNonEmptyString(existingDoc.receipt))
      : false;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, "partyVoiceNote")) {
    patchObj.hasPartyVoiceNote = hasNonEmptyString(patchObj.partyVoiceNote);
  } else if (fillDefaults) {
    patchObj.hasPartyVoiceNote = existingDoc
      ? Boolean(
          existingDoc.hasPartyVoiceNote ||
            hasNonEmptyString(existingDoc.partyVoiceNote),
        )
      : false;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, "adminVoiceNote")) {
    patchObj.hasAdminVoiceNote = hasNonEmptyString(patchObj.adminVoiceNote);
  } else if (fillDefaults) {
    patchObj.hasAdminVoiceNote = existingDoc
      ? Boolean(
          existingDoc.hasAdminVoiceNote ||
            hasNonEmptyString(existingDoc.adminVoiceNote),
        )
      : false;
  }

  if (Object.prototype.hasOwnProperty.call(patchObj, "lotImages")) {
    patchObj.lotImagesCount = Array.isArray(patchObj.lotImages)
      ? patchObj.lotImages.length
      : 0;
  } else if (fillDefaults) {
    patchObj.lotImagesCount = existingDoc
      ? Array.isArray(existingDoc.lotImages)
        ? existingDoc.lotImages.length
        : Number(existingDoc.lotImagesCount) || 0
      : 0;
  }

  return patchObj;
}

const hasAllPersistedMediaFlags = (doc) =>
  typeof doc?.hasReceipt === "boolean" &&
  typeof doc?.hasPartyVoiceNote === "boolean" &&
  typeof doc?.hasAdminVoiceNote === "boolean" &&
  typeof doc?.lotImagesCount === "number";

/**
 * Resolve hasReceipt / hasPartyVoiceNote / hasAdminVoiceNote / lotImagesCount using persisted flags
 * first (zero extra DB queries) and lazily backfill only legacy rows lacking persisted flags.
 */
async function resolvePartyEditsMediaMeta(PartyEdit, rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return (rows || []).map((doc) => ({ ...doc, id: String(doc._id || doc.id) }));
  }

  const legacyRows = rows.filter((doc) => !hasAllPersistedMediaFlags(doc));
  if (legacyRows.length === 0) {
    return rows.map((doc) => {
      const lotImagesCount = Array.isArray(doc.lotImages)
        ? doc.lotImages.length
        : Number(doc.lotImagesCount) || 0;
      return {
        ...doc,
        id: String(doc._id || doc.id),
        hasReceipt:
          hasNonEmptyString(doc.receipt) || doc.hasReceipt === true,
        hasPartyVoiceNote:
          hasNonEmptyString(doc.partyVoiceNote) || doc.hasPartyVoiceNote === true,
        hasAdminVoiceNote:
          hasNonEmptyString(doc.adminVoiceNote) || doc.hasAdminVoiceNote === true,
        hasLotImages: lotImagesCount > 0,
        lotImagesCount,
      };
    });
  }

  const legacyIds = legacyRows.map((d) => d._id).filter(Boolean);
  const legacyIdFilter = { _id: { $in: legacyIds } };

  const [withReceipt, withPartyVoice, withAdminVoice, imageMeta] =
    await Promise.all([
      PartyEdit.find({
        ...legacyIdFilter,
        receipt: { $exists: true, $nin: ["", null] },
      })
        .select("_id")
        .lean(),
      PartyEdit.find({
        ...legacyIdFilter,
        partyVoiceNote: { $exists: true, $nin: ["", null] },
      })
        .select("_id")
        .lean(),
      PartyEdit.find({
        ...legacyIdFilter,
        adminVoiceNote: { $exists: true, $nin: ["", null] },
      })
        .select("_id")
        .lean(),
      PartyEdit.aggregate([
        { $match: legacyIdFilter },
        {
          $project: {
            _id: 1,
            lotImagesCount: { $size: { $ifNull: ["$lotImages", []] } },
          },
        },
      ]),
    ]);

  const receiptIds = new Set(withReceipt.map((d) => String(d._id)));
  const partyVoiceIds = new Set(withPartyVoice.map((d) => String(d._id)));
  const adminVoiceIds = new Set(withAdminVoice.map((d) => String(d._id)));
  const countById = new Map(
    imageMeta.map((d) => [String(d._id), Number(d.lotImagesCount) || 0]),
  );

  const backfillOps = [];
  const mapped = rows.map((doc) => {
    const id = String(doc._id || doc.id);
    const hasFlags = hasAllPersistedMediaFlags(doc);
    const hasReceipt = hasFlags
      ? hasNonEmptyString(doc.receipt) || doc.hasReceipt === true
      : hasNonEmptyString(doc.receipt) || receiptIds.has(id);
    const hasPartyVoiceNote = hasFlags
      ? hasNonEmptyString(doc.partyVoiceNote) || doc.hasPartyVoiceNote === true
      : hasNonEmptyString(doc.partyVoiceNote) || partyVoiceIds.has(id);
    const hasAdminVoiceNote = hasFlags
      ? hasNonEmptyString(doc.adminVoiceNote) || doc.hasAdminVoiceNote === true
      : hasNonEmptyString(doc.adminVoiceNote) || adminVoiceIds.has(id);
    const lotImagesCount = Array.isArray(doc.lotImages)
      ? doc.lotImages.length
      : hasFlags
        ? Number(doc.lotImagesCount) || 0
        : countById.get(id) || 0;

    if (!hasFlags && doc._id) {
      backfillOps.push({
        updateOne: {
          filter: { _id: doc._id },
          update: {
            $set: {
              hasReceipt,
              hasPartyVoiceNote,
              hasAdminVoiceNote,
              lotImagesCount,
            },
          },
          timestamps: false,
        },
      });
    }

    return {
      ...doc,
      id,
      hasReceipt,
      hasPartyVoiceNote,
      hasAdminVoiceNote,
      hasLotImages: lotImagesCount > 0,
      lotImagesCount,
    };
  });

  if (backfillOps.length > 0) {
    void PartyEdit.bulkWrite(backfillOps, { ordered: false }).catch(() => {});
  }

  return mapped;
}

module.exports = {
  syncPartyEditMediaFlagsOnWrite,
  resolvePartyEditsMediaMeta,
};

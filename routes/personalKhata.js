const express = require("express");
const PersonalKhata = require("../models/PersonalKhata");
const { emitOrgChange } = require("../utils/realtime");
const { safeErrorJson } = require("../utils/safeError");

const router = express.Router();

const defaultKhataState = () => {
  const firstId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  return {
    businesses: [
      {
        id: firstId,
        name: "Main business",
        createdAt: new Date().toISOString(),
      },
    ],
    activeBusinessId: firstId,
    contacts: [],
    entries: [],
  };
};

const MAX_KHATA_BUSINESSES = 50;
const MAX_KHATA_CONTACTS = 2000;
const MAX_KHATA_ENTRIES = 15000;

const sanitizeKhataPayload = (body = {}) => {
  if (body.businesses !== undefined && !Array.isArray(body.businesses)) {
    const err = new Error("Invalid businesses payload");
    err.statusCode = 400;
    throw err;
  }
  if (body.contacts !== undefined && !Array.isArray(body.contacts)) {
    const err = new Error("Invalid contacts payload");
    err.statusCode = 400;
    throw err;
  }
  if (body.entries !== undefined && !Array.isArray(body.entries)) {
    const err = new Error("Invalid entries payload");
    err.statusCode = 400;
    throw err;
  }

  const businesses = Array.isArray(body.businesses) ? body.businesses : [];
  const contacts = Array.isArray(body.contacts) ? body.contacts : [];
  const entries = Array.isArray(body.entries) ? body.entries : [];

  if (
    businesses.length > MAX_KHATA_BUSINESSES ||
    contacts.length > MAX_KHATA_CONTACTS ||
    entries.length > MAX_KHATA_ENTRIES
  ) {
    const err = new Error("Personal Khata size limit exceeded");
    err.statusCode = 400;
    throw err;
  }
  if (
    businesses.some((b) => !b || typeof b !== "object" || Array.isArray(b)) ||
    contacts.some((c) => !c || typeof c !== "object" || Array.isArray(c)) ||
    entries.some((e) => !e || typeof e !== "object" || Array.isArray(e))
  ) {
    const err = new Error("Invalid Personal Khata item format");
    err.statusCode = 400;
    throw err;
  }

  let activeBusinessId = String(body.activeBusinessId || "").trim();

  const normalizedBusinesses = businesses.length
    ? businesses
    : defaultKhataState().businesses;

  if (
    !activeBusinessId ||
    !normalizedBusinesses.some((b) => b.id === activeBusinessId)
  ) {
    activeBusinessId = normalizedBusinesses[0].id;
  }

  return {
    businesses: normalizedBusinesses,
    activeBusinessId,
    contacts,
    entries,
  };
};

const toResponse = (doc) => ({
  businesses: doc.businesses,
  activeBusinessId: doc.activeBusinessId,
  contacts: doc.contacts,
  entries: doc.entries,
  updatedAt: doc.updatedAt,
});

router.get("/", async (req, res) => {
  try {
    // Every approved account (admin, party, personal_khata) gets its own
    // server-synced Personal Khata, keyed by user id.
    let doc = await PersonalKhata.findOne({ userId: req.user._id }).lean();

    if (!doc) {
      const initial = defaultKhataState();
      if (typeof PersonalKhata.findOneAndUpdate === "function") {
        const q = PersonalKhata.findOneAndUpdate(
          { userId: req.user._id },
          { $setOnInsert: { userId: req.user._id, ...initial } },
          { new: true, upsert: true, lean: true },
        );
        doc = q && typeof q.lean === "function" ? await q.lean() : await q;
      } else {
        doc = await PersonalKhata.create({
          userId: req.user._id,
          ...initial,
        });
      }
    }

    res.json(toResponse(doc));
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error loading Personal Khata", error));
  }
});

router.put("/", async (req, res) => {
  try {
    const payload = sanitizeKhataPayload(req.body);
    const rawExpected = req.body?.expectedUpdatedAt;
    if (rawExpected !== undefined && rawExpected !== null && String(rawExpected).trim() !== "") {
      const expectedDate = new Date(rawExpected);
      if (!Number.isNaN(expectedDate.getTime())) {
        const existing = await PersonalKhata.findOne({ userId: req.user._id }).lean();
        if (
          existing &&
          existing.updatedAt &&
          new Date(existing.updatedAt).getTime() > expectedDate.getTime() + 1000
        ) {
          return res.status(409).json({
            message: "Personal Khata was updated on another device.",
            code: "KHATA_CONFLICT",
            serverState: toResponse(existing),
          });
        }
      }
    }
    console.log(`[Personal Khata] Saving for user ${req.user._id} | Businesses: ${payload.businesses.length} | Contacts: ${payload.contacts.length} | Entries: ${payload.entries.length}`);

    let updateQuery = PersonalKhata.findOneAndUpdate(
      { userId: req.user._id },
      {
        $set: payload,
      },
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true,
        projection: "activeBusinessId updatedAt",
        lean: true,
      },
    );
    if (updateQuery && typeof updateQuery.select === "function") {
      updateQuery = updateQuery.select("activeBusinessId updatedAt");
    }
    if (updateQuery && typeof updateQuery.lean === "function") {
      updateQuery = updateQuery.lean();
    }
    const doc = await updateQuery;

    emitOrgChange(req, "personal_khata", { targetUserId: String(req.user._id) });

    if (String(req.query?.ackOnly || "") === "1") {
      return res.json({
        activeBusinessId: doc?.activeBusinessId ?? payload.activeBusinessId,
        updatedAt: doc?.updatedAt,
      });
    }

    res.json(
      toResponse({
        ...payload,
        activeBusinessId: doc?.activeBusinessId ?? payload.activeBusinessId,
        updatedAt: doc?.updatedAt,
      }),
    );
  } catch (error) {
    const status = error?.statusCode === 400 ? 400 : 500;
    res
      .status(status)
      .json(
        safeErrorJson(
          status === 400 ? error.message : "Error saving Personal Khata",
          error,
          { exposeClientMessage: status === 400 },
        ),
      );
  }
});

module.exports = router;

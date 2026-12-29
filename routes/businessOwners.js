const express = require("express");
const mongoose = require("mongoose");
const BusinessOwner = require("../models/BusinessOwner");
const PartyEdit = require("../models/PartyEdit");
const PartyLedger = require("../models/PartyLedger");
const Payment = require("../models/Payment");
const GhausiaLot = require("../models/GhausiaLot");
const OwnerBill = require("../models/OwnerBill");
const Party = require("../models/Party");
const Collection = require("../models/Collection");
const RateCalculation = require("../models/RateCalculation");
const SavedDesign = require("../models/SavedDesign");
const User = require("../models/User");
const {
  getDataOwnerId,
  requireAdminUser,
  validateObjectIdParam,
} = require("../utils/access");
const { clearCache } = require("../utils/requestCache");
const { disconnectUserSockets, emitOrgChange } = require("../utils/realtime");

const router = express.Router();
router.param("id", validateObjectIdParam);

const clearWorkspaceCaches = () => {
  clearCache("businessOwner");
  clearCache("bootstrap");
};

const normalize = (doc) => ({ ...doc.toObject(), id: String(doc._id) });

router.get("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const owners = await BusinessOwner.find({
      userId: getDataOwnerId(req.user),
      status: "active",
      deletedAt: null,
    })
      .sort({ isDefault: -1, createdAt: 1 })
      .lean();
    res.json(owners.map((doc) => ({ ...doc, id: String(doc._id) })));
  } catch (error) {
    res
      .status(500)
      .json({
        message: "Error fetching business owners",
        error: error.message,
      });
  }
});

// Get deleted business owners (trash)
router.get("/trash", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const owners = await BusinessOwner.find({
      userId: getDataOwnerId(req.user),
      deletedAt: { $ne: null },
    })
      .sort({ deletedAt: -1 })
      .lean();
    res.json(owners.map((doc) => ({ ...doc, id: String(doc._id) })));
  } catch (error) {
    res
      .status(500)
      .json({
        message: "Error fetching trashed business owners",
        error: error.message,
      });
  }
});

router.post("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const name = String(req.body.name || "").trim();

    if (!name) {
      return res
        .status(400)
        .json({ message: "Business owner name is required" });
    }

    const owner = await BusinessOwner.create({
      userId: getDataOwnerId(req.user),
      name,
      phone: String(req.body.phone || "").trim(),
      address: String(req.body.address || "").trim(),
      isDefault: false,
    });

    clearWorkspaceCaches();
    res.status(201).json(normalize(owner));
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: "Business owner already exists" });
    }
    res
      .status(400)
      .json({ message: "Error creating business owner", error: error.message });
  }
});

router.patch("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const updates = {};
    if (req.body.name !== undefined) {
      const trimmedName = String(req.body.name || "").trim();
      if (!trimmedName) {
        return res.status(400).json({ message: "Business owner name cannot be empty" });
      }
      updates.name = trimmedName;
    }
    if (req.body.phone !== undefined) {
      updates.phone = String(req.body.phone || "").trim();
    }
    if (req.body.address !== undefined) {
      updates.address = String(req.body.address || "").trim();
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ message: "No fields provided to update" });
    }
    const owner = await BusinessOwner.findOneAndUpdate(
      { _id: req.params.id, userId: getDataOwnerId(req.user), deletedAt: null },
      updates,
      { new: true, runValidators: true },
    );

    if (!owner) {
      return res.status(404).json({ message: "Business owner not found" });
    }

    clearWorkspaceCaches();
    res.json(normalize(owner));
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: "Business owner already exists" });
    }
    res
      .status(400)
      .json({ message: "Error updating business owner", error: error.message });
  }
});

/** Soft-delete workspace (move to trash). */
router.delete("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const rawId = String(req.params.id || "").trim();
    if (!mongoose.Types.ObjectId.isValid(rawId)) {
      return res.status(400).json({ message: "Invalid workspace id" });
    }

    const uid = getDataOwnerId(req.user);
    const owner = await BusinessOwner.findOne({
      _id: rawId,
      userId: uid,
    });

    if (!owner) {
      return res.status(404).json({ message: "Business owner not found" });
    }
    if (owner.deletedAt) {
      return res.status(400).json({ message: "Workspace is already in trash" });
    }
    if (owner.isDefault) {
      return res.status(400).json({ message: "Cannot delete the default workspace. Set another workspace as default first." });
    }

    // Atomic soft delete prevents double "(Deleted <ts>)" suffix on concurrent double-tap
    const cleanBaseName = String(owner.name || "").replace(/(?: \(Deleted \d+\))+$/, "");
    const deletedSuffix = ` (Deleted ${Date.now()})`;
    const trashedOwner = await BusinessOwner.findOneAndUpdate(
      { _id: owner._id, userId: uid, deletedAt: null },
      { $set: { deletedAt: new Date(), name: cleanBaseName + deletedSuffix } },
      { new: true },
    );
    if (!trashedOwner) {
      return res.status(400).json({ message: "Workspace is already in trash" });
    }

    clearWorkspaceCaches();

    const User = require("../models/User");
    const { invalidateAuthUserCache } = require("../middleware/auth");

    // Disable ONLY users who are currently approved or pending, so we don't overwrite genuinely disabled users.
    const usersToDisable = await User.find({ role: "party", ownerId: uid, businessOwnerId: String(owner._id), status: { $in: ["approved", "pending"] } }).select("_id").lean();

    await User.updateMany(
      { _id: { $in: usersToDisable.map(u => u._id) } },
      { $set: { status: "disabled", disabledAt: new Date(), disabledReason: "workspace_deleted" } }
    ).catch(err => console.error("Error disabling users on soft delete:", err));

    for (const u of usersToDisable) {
      invalidateAuthUserCache(u._id);
      emitOrgChange(req, "users", { targetUserId: String(u._id) });
      disconnectUserSockets(req.io, u._id);
    }

    return res.status(204).send();
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error moving business owner to trash", error: error.message });
  }
});

/** Restore workspace from trash. */
router.post("/:id/restore", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const uid = getDataOwnerId(req.user);
    const owner = await BusinessOwner.findOne({
      _id: req.params.id,
      userId: uid,
      deletedAt: { $ne: null },
    });

    if (!owner) {
      return res.status(404).json({ message: "Workspace not found in trash" });
    }

    const restoredName = String(owner.name || "").replace(/(?: \(Deleted \d+\))+$/, "");
    const restoredOwner = await BusinessOwner.findOneAndUpdate(
      { _id: owner._id, userId: uid, deletedAt: { $ne: null } },
      { $set: { deletedAt: null, name: restoredName } },
      { new: true },
    );
    if (!restoredOwner) {
      return res.status(404).json({ message: "Workspace not found in trash" });
    }
    owner.deletedAt = null;
    owner.name = restoredName;

    clearWorkspaceCaches();

    const User = require("../models/User");
    const { invalidateAuthUserCache } = require("../middleware/auth");

    // Re-enable ONLY users who were disabled BECAUSE of the workspace deletion and whose party is active.
    const usersToEnable = await User.find({
      role: "party",
      ownerId: uid,
      businessOwnerId: String(owner._id),
      status: "disabled",
      disabledReason: "workspace_deleted",
    })
      .select("_id partyId")
      .lean();

    if (usersToEnable.length > 0) {
      const partyObjIds = usersToEnable
        .map((u) => String(u.partyId || "").trim())
        .filter((pid) => mongoose.Types.ObjectId.isValid(pid));
      const trashedParties = partyObjIds.length
        ? await Party.find({
            _id: { $in: partyObjIds },
            userId: uid,
            deletedAt: { $ne: null },
          })
            .select("_id")
            .lean()
        : [];
      const trashedPartySet = new Set(trashedParties.map((p) => String(p._id)));
      const eligibleIds = [];
      const blockedIds = [];
      for (const u of usersToEnable) {
        if (u.partyId && trashedPartySet.has(String(u.partyId).trim())) {
          blockedIds.push(u._id);
        } else {
          eligibleIds.push(u._id);
        }
      }
      if (eligibleIds.length > 0) {
        await User.updateMany(
          { _id: { $in: eligibleIds } },
          { $set: { status: "approved", disabledAt: null, disabledReason: "" } },
        ).catch((err) => console.error("Error enabling users on restore:", err));
      }
      if (blockedIds.length > 0) {
        await User.updateMany(
          { _id: { $in: blockedIds } },
          { $set: { disabledReason: "party_deleted" } },
        ).catch((err) => console.error("Error keeping trashed-party users disabled:", err));
      }
    }

    for (const u of usersToEnable) {
      invalidateAuthUserCache(u._id);
    }

    res.json(normalize(owner));
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: "Cannot restore: A workspace with this name already exists." });
    }
    res
      .status(500)
      .json({ message: "Error restoring workspace", error: error.message });
  }
});

/** DELETE workspace permanently and scoped data. Requires ?force=true if related rows exist. */
router.delete("/:id/permanent", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const rawId = String(req.params.id || "").trim();
    if (!mongoose.Types.ObjectId.isValid(rawId)) {
      return res.status(400).json({ message: "Invalid workspace id" });
    }

    const uid = getDataOwnerId(req.user);
    const owner = await BusinessOwner.findOne({
      _id: rawId,
      userId: uid,
      deletedAt: { $ne: null },
    });

    if (!owner) {
      return res.status(404).json({ message: "Business owner not found" });
    }

    const bid = owner._id;
    const workspaceFilter = { userId: uid, businessOwnerId: bid };
    const force = req.query.force === "true" || req.query.force === "1";

    const countWorkspaceData = async () => {
      const [
        partyEdits,
        partyLedger,
        payments,
        ghausiaLots,
        parties,
        collections,
        ownerBills,
        rateCalculations,
        savedDesigns,
        partyUsers,
      ] = await Promise.all([
        PartyEdit.countDocuments(workspaceFilter),
        PartyLedger.countDocuments(workspaceFilter),
        Payment.countDocuments(workspaceFilter),
        GhausiaLot.countDocuments(workspaceFilter),
        Party.countDocuments(workspaceFilter),
        Collection.countDocuments(workspaceFilter),
        OwnerBill.countDocuments(workspaceFilter),
        RateCalculation.countDocuments(workspaceFilter),
        SavedDesign.countDocuments(workspaceFilter),
        User.countDocuments({
          role: "party",
          ownerId: uid,
          businessOwnerId: String(bid),
        }),
      ]);
      return {
        partyEdits,
        partyLedger,
        payments,
        ghausiaLots,
        parties,
        collections,
        ownerBills,
        rateCalculations,
        savedDesigns,
        partyUsers,
      };
    };

    const counts = await countWorkspaceData();
    const totalRelated = Object.values(counts).reduce((a, n) => a + n, 0);

    if (!force && totalRelated > 0) {
      return res.status(409).json({
        message:
          "This workspace has data. Repeat the request with ?force=true to permanently delete the workspace and remove all related records.",
        counts,
      });
    }

    const workspaceParties = await Party.find(workspaceFilter)
      .select("_id name")
      .lean();
    const wpIds = workspaceParties.map((p) => String(p._id));
    let referencedPartyIds = new Set();
    if (wpIds.length > 0) {
      const outsideQuery = {
        userId: uid,
        businessOwnerId: { $ne: bid },
        partyId: { $in: wpIds },
      };
      const [lotRefs, payRefs, ledgerRefs] = await Promise.all([
        GhausiaLot.distinct("partyId", outsideQuery),
        Payment.distinct("partyId", outsideQuery),
        PartyLedger.distinct("partyId", outsideQuery),
      ]);
      referencedPartyIds = new Set(
        [...lotRefs, ...payRefs, ...ledgerRefs].map((v) => String(v || "")),
      );
    }
    const deletablePartyIds = workspaceParties
      .filter((p) => !referencedPartyIds.has(String(p._id)))
      .map((p) => p._id);
    const sharedParties = workspaceParties.filter((p) =>
      referencedPartyIds.has(String(p._id)),
    );

    await Promise.all([
      PartyEdit.deleteMany(workspaceFilter),
      PartyLedger.deleteMany(workspaceFilter),
      Payment.deleteMany(workspaceFilter),
      GhausiaLot.deleteMany(workspaceFilter),
      ...(deletablePartyIds.length > 0
        ? [Party.deleteMany({ _id: { $in: deletablePartyIds }, userId: uid })]
        : []),
      Party.updateMany(
        { userId: uid },
        { $pull: { workspaceOverrides: { businessOwnerId: String(bid) } } }
      ),
      Collection.deleteMany(workspaceFilter),
      OwnerBill.deleteMany(workspaceFilter),
      RateCalculation.deleteMany(workspaceFilter),
      SavedDesign.deleteMany(workspaceFilter),
    ]);

    for (const sp of sharedParties) {
      const refDoc =
        (await GhausiaLot.findOne({
          userId: uid,
          businessOwnerId: { $ne: bid },
          partyId: String(sp._id),
        })
          .select("businessOwnerId")
          .lean()) ||
        (await Payment.findOne({
          userId: uid,
          businessOwnerId: { $ne: bid },
          partyId: String(sp._id),
        })
          .select("businessOwnerId")
          .lean()) ||
        (await PartyLedger.findOne({
          userId: uid,
          businessOwnerId: { $ne: bid },
          partyId: String(sp._id),
        })
          .select("businessOwnerId")
          .lean());
      const globalDup = await Party.exists({
        userId: uid,
        businessOwnerId: null,
        name: sp.name,
        _id: { $ne: sp._id },
      });
      if (!globalDup) {
        await Party.updateOne(
          { _id: sp._id, userId: uid },
          { $set: { businessOwnerId: null } },
        ).catch(() => {});
      } else if (refDoc?.businessOwnerId) {
        const targetDup = await Party.exists({
          userId: uid,
          businessOwnerId: refDoc.businessOwnerId,
          name: sp.name,
          _id: { $ne: sp._id },
        });
        if (!targetDup) {
          await Party.updateOne(
            { _id: sp._id, userId: uid },
            { $set: { businessOwnerId: refDoc.businessOwnerId } },
          ).catch(() => {});
        }
      }
    }

    const deletablePartyIdStrings = deletablePartyIds.map((p) => String(p));
    const sharedPartyIdStrings = sharedParties.map((p) => String(p._id));

    const userFilter = {
      role: "party",
      ownerId: uid,
      $or: [
        ...(deletablePartyIdStrings.length > 0
          ? [{ partyId: { $in: deletablePartyIdStrings } }]
          : []),
        {
          businessOwnerId: String(bid),
          ...(sharedPartyIdStrings.length > 0
            ? { partyId: { $nin: sharedPartyIdStrings } }
            : {}),
        },
      ],
    };
    const usersToDisable = await User.find(userFilter).select("_id").lean();

    await User.updateMany(
      userFilter,
      {
        $set: {
          status: "disabled",
          disabledAt: new Date(),
          disabledReason: "workspace_permanent_deleted",
          partyId: "",
          partyName: "",
          businessOwnerId: "",
        },
      },
    );

    let sharedPartyUsers = [];
    if (sharedPartyIdStrings.length > 0) {
      const sharedUserFilter = {
        role: "party",
        ownerId: uid,
        businessOwnerId: String(bid),
        partyId: { $in: sharedPartyIdStrings },
      };
      sharedPartyUsers = await User.find(sharedUserFilter).select("_id").lean();
      if (sharedPartyUsers.length > 0) {
        await User.updateMany(sharedUserFilter, { $set: { businessOwnerId: "" } });
      }
    }

    const { invalidateAuthUserCache } = require("../middleware/auth");
    for (const u of usersToDisable) {
      invalidateAuthUserCache(u._id);
      emitOrgChange(req, "users", { targetUserId: String(u._id) });
      disconnectUserSockets(req.io, u._id);
    }
    for (const u of sharedPartyUsers) {
      invalidateAuthUserCache(u._id);
    }

    await BusinessOwner.findByIdAndDelete(bid);
    clearWorkspaceCaches();
    return res.status(204).send();
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error deleting business owner permanently", error: error.message });
  }
});

module.exports = router;

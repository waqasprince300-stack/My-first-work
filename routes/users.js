const express = require("express");
const mongoose = require("mongoose");
const { invalidateAuthUserCache } = require("../middleware/auth");
const User = require("../models/User");
const Party = require("../models/Party");
const BusinessOwner = require("../models/BusinessOwner");
const { disconnectUserSockets, emitOrgChange } = require("../utils/realtime");
const { deletePartyUserLoginOnly } = require("../utils/userLifecycle");
const {
  resolveBusinessOwnerAllowMissing,
  isTenantAdmin,
  validateObjectIdParam,
} = require("../utils/access");
const { parsePaginationQuery, paginatedJson } = require("../utils/pagination");

const router = express.Router();
router.param("id", validateObjectIdParam);

const normalizeUser = (user) => {
  const obj = typeof user?.toJSON === "function" ? user.toJSON() : { ...user };
  delete obj.password;
  delete obj.passwordResetToken;
  delete obj.passwordResetExpires;
  delete obj.knownDevices;
  delete obj.pushSubscriptions;
  return obj;
};


const findAdminParty = async (adminId, partyId) => {
  const cleanId = partyId ? String(partyId).trim() : "";
  if (!cleanId || !mongoose.Types.ObjectId.isValid(cleanId)) return null;
  return Party.findOne({ _id: cleanId, userId: adminId, deletedAt: null });
};

router.get("/", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res
        .status(403)
        .json({ message: "Business admin access required" });
    }

    const filter = {
      _id: { $ne: req.user._id },
      $or: [
        {
          status: "pending",
          role: "party",
          pendingForAdminId: req.user._id,
        },
        { ownerId: req.user._id },
      ],
    };
    const pagination = parsePaginationQuery(req);
    const sort = { createdAt: -1 };
    if (pagination.paginate) {
      const [rows, total] = await Promise.all([
        User.find(filter)
          .sort(sort)
          .skip(pagination.skip)
          .limit(pagination.limit)
          .lean(),
        User.countDocuments(filter),
      ]);
      return paginatedJson(
        res,
        rows.map(normalizeUser),
        total,
        pagination.page,
        pagination.limit,
      );
    }

    const users = await User.find(filter).sort(sort).lean();
    res.json(users.map(normalizeUser));
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching users", error: error.message });
  }
});

router.get("/pending-parties", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res
        .status(403)
        .json({ message: "Business admin access required" });
    }

    const users = await User.find({
      status: "pending",
      role: "party",
      pendingForAdminId: req.user._id,
    })
      .sort({ createdAt: -1 })
      .lean();
    res.json(users.map(normalizeUser));
  } catch (error) {
    res
      .status(500)
      .json({
        message: "Error fetching pending parties",
        error: error.message,
      });
  }
});

router.get("/pending", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res
        .status(403)
        .json({ message: "Business admin access required" });
    }

    const users = await User.find({
      status: "pending",
      role: "party",
      pendingForAdminId: req.user._id,
    })
      .sort({ createdAt: -1 })
      .lean();
    res.json(users.map(normalizeUser));
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching pending users", error: error.message });
  }
});

router.patch(
  "/:id/approve",
  resolveBusinessOwnerAllowMissing,
  async (req, res) => {
    try {
      if (!isTenantAdmin(req.user)) {
        return res
          .status(403)
          .json({ message: "Business admin access required" });
      }

      const { partyId = "" } = req.body;
      const user = await User.findById(req.params.id);

      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      if (String(user._id) === String(req.user._id)) {
        return res
          .status(400)
          .json({ message: "You cannot approve your own account here" });
      }

      if (user.role !== "party" || !["pending", "rejected"].includes(user.status)) {
        return res
          .status(400)
          .json({ message: "This action only applies to pending or rejected party users" });
      }

      if (String(user.pendingForAdminId) !== String(req.user._id)) {
        return res
          .status(403)
          .json({
            message:
              "You can only approve users who requested your organization",
          });
      }

      const linkedParty = await findAdminParty(
        req.user._id,
        partyId || user.partyId,
      );
      if (!linkedParty) {
        return res
          .status(400)
          .json({ message: "Select a valid party for this user" });
      }

      user.role = "party";
      user.status = "approved";
      user.ownerId = req.user._id;
      user.partyId = String(linkedParty._id);
      user.partyName = linkedParty.name;
      user.businessOwnerId =
        linkedParty.businessOwnerId != null &&
        String(linkedParty.businessOwnerId).trim() !== ""
          ? String(linkedParty.businessOwnerId)
          : req.businessOwnerId != null
            ? String(req.businessOwnerId)
            : "";
      user.pendingForAdminId = null;
      user.approvedBy = req.user._id;
      user.approvedAt = new Date();
      user.rejectedAt = null;
      user.disabledAt = null;
      user.disabledReason = "";
      await user.save({ validateBeforeSave: false });
      invalidateAuthUserCache(user._id);
      emitOrgChange(req, "users", { targetUserId: String(user._id) });

      res.json(normalizeUser(user));
    } catch (error) {
      res
        .status(400)
        .json({ message: "Error approving user", error: error.message });
    }
  },
);

router.patch("/:id/reject", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res
        .status(403)
        .json({ message: "Business admin access required" });
    }
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (String(user._id) === String(req.user._id)) {
      return res
        .status(400)
        .json({ message: "You cannot reject your own account" });
    }

    if (user.status !== "pending") {
      return res
        .status(400)
        .json({ message: "Only pending accounts can be rejected here" });
    }

    if (
      user.role !== "party" ||
      String(user.pendingForAdminId) !== String(req.user._id)
    ) {
      return res.status(403).json({ message: "You cannot reject this user" });
    }

    user.status = "rejected";
    user.rejectedAt = new Date();
    user.disabledAt = null;
    user.disabledReason = "";
    await user.save({ validateBeforeSave: false });
    invalidateAuthUserCache(user._id);
    emitOrgChange(req, "users", { targetUserId: String(user._id) });
    disconnectUserSockets(req.io, user._id);

    res.json(normalizeUser(user));
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error rejecting user", error: error.message });
  }
});

router.patch("/:id/disable", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res
        .status(403)
        .json({ message: "Business admin access required" });
    }
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (String(user._id) === String(req.user._id)) {
      return res
        .status(400)
        .json({ message: "You cannot disable your own account" });
    }

    if (
      user.role !== "party" ||
      String(user.ownerId) !== String(req.user._id) ||
      user.status !== "approved"
    ) {
      return res
        .status(400)
        .json({
          message:
            "You can only disable approved party users in your organization",
        });
    }

    user.status = "disabled";
    user.disabledAt = new Date();
    user.disabledReason = "admin_disabled";
    await user.save({ validateBeforeSave: false });
    invalidateAuthUserCache(user._id);
    emitOrgChange(req, "users", { targetUserId: String(user._id) });
    disconnectUserSockets(req.io, user._id);

    res.json(normalizeUser(user));
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error disabling user", error: error.message });
  }
});

router.patch("/:id/enable", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res
        .status(403)
        .json({ message: "Business admin access required" });
    }

    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (String(user._id) === String(req.user._id)) {
      return res
        .status(400)
        .json({ message: "You cannot change your own account here" });
    }

    if (
      user.role !== "party" ||
      String(user.ownerId) !== String(req.user._id)
    ) {
      return res
        .status(403)
        .json({
          message: "You can only manage party users in your organization",
        });
    }

    if (user.status !== "disabled") {
      return res
        .status(400)
        .json({ message: "Only disabled party users can be re-enabled" });
    }

    const cleanPartyId = String(user.partyId || "").trim();
    const cleanPartyName = String(user.partyName || "").trim();
    if (!cleanPartyId || cleanPartyName === "Unknown (deleted)") {
      return res.status(400).json({
        message:
          "Cannot enable a party user whose assigned party has been deleted. Assign an active party first.",
      });
    }
    const linkedParty = await findAdminParty(req.user._id, cleanPartyId);
    if (!linkedParty) {
      return res.status(400).json({
        message:
          "Cannot enable a party user whose assigned party is deleted or in trash. Assign an active party first.",
      });
    }
    const checkBizId = String(user.businessOwnerId || "").trim();
    if (
      user.disabledReason === "workspace_deleted" ||
      (checkBizId && mongoose.Types.ObjectId.isValid(checkBizId))
    ) {
      const bizExists = checkBizId && mongoose.Types.ObjectId.isValid(checkBizId)
        ? await BusinessOwner.exists({
            _id: checkBizId,
            userId: req.user._id,
            deletedAt: null,
          })
        : false;
      if (!bizExists) {
        return res.status(400).json({
          message:
            "Cannot enable a party user whose assigned workspace is in trash or deleted. Restore the workspace first.",
        });
      }
    }

    user.partyName = linkedParty.name;
    user.status = "approved";
    user.disabledAt = null;
    user.disabledReason = "";
    user.rejectedAt = null;
    await user.save({ validateBeforeSave: false });
    invalidateAuthUserCache(user._id);
    emitOrgChange(req, "users", { targetUserId: String(user._id) });

    res.json(normalizeUser(user));
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error enabling user", error: error.message });
  }
});

router.patch(
  "/:id/party",
  resolveBusinessOwnerAllowMissing,
  async (req, res) => {
    try {
      if (!isTenantAdmin(req.user)) {
        return res
          .status(403)
          .json({ message: "Business admin access required" });
      }

      const { partyId = "" } = req.body;
      const user = await User.findById(req.params.id);

      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      if (String(user._id) === String(req.user._id)) {
        return res
          .status(400)
          .json({ message: "You cannot change your own account here" });
      }

      if (
        user.role !== "party" ||
        String(user.ownerId) !== String(req.user._id)
      ) {
        return res
          .status(403)
          .json({
            message: "You can only manage party users in your organization",
          });
      }

      if (!["approved", "disabled"].includes(user.status)) {
        return res
          .status(400)
          .json({
            message:
              "Only approved or disabled party users can have their party changed",
          });
      }

      const linkedParty = await findAdminParty(
        req.user._id,
        partyId,
      );
      if (!linkedParty) {
        return res
          .status(400)
          .json({ message: "Select a valid party for this user" });
      }

      const prevPartyId = String(user.partyId || "");
      const prevBizId = String(user.businessOwnerId || "");
      user.partyId = String(linkedParty._id);
      user.partyName = linkedParty.name;
      user.businessOwnerId =
        linkedParty.businessOwnerId != null &&
        String(linkedParty.businessOwnerId).trim() !== ""
          ? String(linkedParty.businessOwnerId)
          : req.businessOwnerId != null
            ? String(req.businessOwnerId)
            : user.businessOwnerId;
      await user.save({ validateBeforeSave: false });
      invalidateAuthUserCache(user._id);
      require("../utils/requestCache").clearCache("bootstrap");
      emitOrgChange(req, "users", { targetUserId: String(user._id) });
      if (
        prevPartyId !== user.partyId ||
        prevBizId !== String(user.businessOwnerId || "")
      ) {
        disconnectUserSockets(req.io, user._id);
      }

      res.json(normalizeUser(user));
    } catch (error) {
      res
        .status(400)
        .json({ message: "Error changing party", error: error.message });
    }
  },
);

/** Safe login-only delete for party users: preserves all business parties, lots, and ledger records. */
router.delete("/:id", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res.status(403).json({ message: "Admin access required" });
    }
    if (String(req.params.id) === String(req.user._id)) {
      return res
        .status(400)
        .json({ message: "Cannot delete your own administrator account" });
    }

    const user = await User.findById(req.params.id);
    if (!user || user.role !== "party") {
      return res.status(404).json({ message: "Party user not found" });
    }

    const adminId = String(req.user._id);
    const belongsToAdmin =
      (user.ownerId && String(user.ownerId) === adminId) ||
      (user.pendingForAdminId && String(user.pendingForAdminId) === adminId);
    if (!belongsToAdmin) {
      return res.status(404).json({ message: "Party user not found" });
    }

    const result = await deletePartyUserLoginOnly(user);
    emitOrgChange(req, "users", { targetUserId: String(user._id) });
    disconnectUserSockets(req.io, user._id);
    res.json(result);
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error deleting user", error: error.message });
  }
});

module.exports = router;

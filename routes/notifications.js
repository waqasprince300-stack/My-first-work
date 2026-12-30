const express = require("express");
const router = express.Router();
const Notification = require("../models/Notification");
const Announcement = require("../models/Announcement");
const User = require("../models/User");
const { requireBusinessPortalUser } = require("../middleware/auth");
const {
  getDataOwnerId,
  isParty,
  isTenantAdmin,
  validateObjectIdParam,
} = require("../utils/access");
const { emitOrgChange } = require("../utils/realtime");
const Party = require("../models/Party");
const { calculatePartyMotivation, calculateAllPartiesMotivation } = require("../utils/partyMotivation");

router.param("id", validateObjectIdParam);

const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;

function sanitizePushSubscription(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const endpoint = typeof raw.endpoint === "string" ? raw.endpoint.trim() : "";
  if (!endpoint || endpoint.length > 1000) return null;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return null;
  }
  const isLocalDev =
    process.env.NODE_ENV !== "production" &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !isLocalDev) return null;

  const p256dh = typeof raw.keys?.p256dh === "string" ? raw.keys.p256dh.trim() : "";
  const auth = typeof raw.keys?.auth === "string" ? raw.keys.auth.trim() : "";
  if (!p256dh || !auth || p256dh.length > 512 || auth.length > 512) return null;

  return {
    endpoint,
    expirationTime: raw.expirationTime ?? null,
    keys: { p256dh, auth },
  };
}

const serialize = (doc) => {
  const o = doc.toObject ? doc.toObject() : doc;
  return {
    ...o,
    id: String(o._id),
  };
};

function buildActiveBroadcastQuery(user) {
  const ownerId = getDataOwnerId(user);
  const partyId = user.partyId || null;
  const query = {
    ownerId,
    isActive: true,
  };
  const timeCondition = {
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  };
  if (isParty(user)) {
    const partyTargets = [{ targetPartyId: "all" }];
    if (partyId) {
      partyTargets.push({ targetPartyId: String(partyId) });
    }
    query.$and = [timeCondition, { $or: partyTargets }];
  } else {
    query.$or = timeCondition.$or;
  }
  return query;
}

/** GET /notifications/bundle — combined notifications + unreadCount + activeBroadcasts in 1 HTTP round-trip */
router.get("/bundle", requireBusinessPortalUser, async (req, res) => {
  try {
    const userId = req.user._id;
    const bcastQuery = buildActiveBroadcastQuery(req.user);
    const [rows, count, active] = await Promise.all([
      Notification.find({ userId }).sort({ createdAt: -1 }).limit(50).lean(),
      Notification.countDocuments({ userId, readAt: null }),
      Announcement.find(bcastQuery).sort({ createdAt: -1 }).lean(),
    ]);
    res.json({
      notifications: rows.map((r) => ({ ...r, id: String(r._id) })),
      unreadCount: Number(count) || 0,
      activeBroadcasts: active.map(serialize),
    });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching notifications bundle", error: error.message });
  }
});

/** GET /notifications — newest first, max 50 */
router.get("/", requireBusinessPortalUser, async (req, res) => {
  try {
    const userId = req.user._id;
    const rows = await Notification.find({ userId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    res.json(rows.map((r) => ({ ...r, id: String(r._id) })));
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error fetching notifications", error: error.message });
  }
});

/** GET /notifications/unread-count */
router.get("/unread-count", requireBusinessPortalUser, async (req, res) => {
  try {
    const count = await Notification.countDocuments({
      userId: req.user._id,
      readAt: null,
    });
    res.json({ count });
  } catch (error) {
    res
      .status(500)
      .json({ message: "Error counting notifications", error: error.message });
  }
});

/** PATCH /notifications/:id/read */
router.patch("/:id/read", requireBusinessPortalUser, async (req, res) => {
  try {
    const row = await Notification.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      { $set: { readAt: new Date() } },
      { new: true },
    );
    if (!row) {
      return res.status(404).json({ message: "Notification not found" });
    }
    res.json(serialize(row));
    emitOrgChange(req, "notification", {
      action: "notification_read",
      targetUserId: String(req.user._id),
      notificationId: String(req.params.id),
      lotId: row.lotId ? String(row.lotId) : "",
    });
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error updating notification", error: error.message });
  }
});

/** POST /notifications/read-all */
router.post("/read-all", requireBusinessPortalUser, async (req, res) => {
  try {
    const result = await Notification.updateMany(
      { userId: req.user._id, readAt: null },
      { $set: { readAt: new Date() } },
    );
    res.json({ updated: result.modifiedCount || 0 });
    emitOrgChange(req, "notification", { action: "notification_read_all", targetUserId: String(req.user._id) });
  } catch (error) {
    res
      .status(400)
      .json({
        message: "Error marking notifications read",
        error: error.message,
      });
  }
});

/** POST /notifications/read-by-context */
router.post("/read-by-context", requireBusinessPortalUser, async (req, res) => {
  try {
    const userId = req.user._id;
    const { category, type, types, lotId } = req.body || {};

    const filter = { userId, readAt: null };

    if (lotId) {
      filter.lotId = String(lotId).trim();
    }

    if (category === "review_lots") {
      filter.type = { $in: ["lot_pending_review"] };
    } else if (category === "party_ledger") {
      filter.type = {
        $in: [
          "lot_rejected",
          "lot_approved",
          "lot_dispatched",
          "lot_assigned",
          "lot_updated",
          "lot_deleted",
          "bill_revision_approved",
          "bill_revision_rejected",
        ],
      };
    } else if (category === "bill_revision") {
      filter.type = { $in: ["bill_revision_request"] };
    } else if (category === "payments") {
      filter.type = {
        $in: ["payment_recorded", "payment_updated", "payment_deleted"],
      };
    } else if (Array.isArray(types) && types.length > 0) {
      filter.type = { $in: types };
    } else if (type) {
      filter.type = type;
    }

    if (!filter.lotId && !filter.type) {
      return res.status(400).json({ message: "No context specified" });
    }

    const result = await Notification.updateMany(filter, {
      $set: { readAt: new Date() },
    });

    if (result.modifiedCount > 0) {
      emitOrgChange(req, "notification", {
        action: "notifications_marked_read",
        targetUserId: String(userId),
        category,
        lotId,
        type,
        types,
        count: result.modifiedCount,
      });
    }

    res.json({ updated: result.modifiedCount || 0 });
  } catch (error) {
    res.status(400).json({
      message: "Error marking notifications read by context",
      error: error.message,
    });
  }
});

/** POST /notifications/subscribe */
router.post("/subscribe", requireBusinessPortalUser, async (req, res) => {
  try {
    const cleanSub = sanitizePushSubscription(req.body);
    if (!cleanSub) {
      return res.status(400).json({ message: "Invalid push subscription" });
    }

    const user = await User.findById(req.user._id).select("+pushSubscriptions");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Shared-browser guard: detach this browser endpoint from any previous user account on the device.
    await User.updateMany(
      { _id: { $ne: user._id }, "pushSubscriptions.endpoint": cleanSub.endpoint },
      { $pull: { pushSubscriptions: { endpoint: cleanSub.endpoint } } },
    );

    const existingSubs = Array.isArray(user.pushSubscriptions) ? user.pushSubscriptions : [];
    const deduped = existingSubs.filter((sub) => sub?.endpoint !== cleanSub.endpoint);
    deduped.push(cleanSub);
    user.pushSubscriptions = deduped.slice(-MAX_PUSH_SUBSCRIPTIONS_PER_USER);
    await user.save();

    res.status(201).json({ message: "Subscribed successfully" });
  } catch (error) {
    res.status(500).json({ message: "Error subscribing", error: error.message });
  }
});

/** POST /notifications/unsubscribe — remove this device's push endpoint from current account on logout */
router.post("/unsubscribe", async (req, res) => {
  try {
    const endpoint =
      typeof req.body?.endpoint === "string" ? req.body.endpoint.trim() : "";
    if (!endpoint) {
      return res.json({ message: "No endpoint provided" });
    }
    await User.updateOne(
      { _id: req.user._id },
      { $pull: { pushSubscriptions: { endpoint } } },
    );
    res.json({ message: "Unsubscribed successfully" });
  } catch (error) {
    res.status(500).json({ message: "Error unsubscribing", error: error.message });
  }
});

/** POST /notifications/broadcast (Admin only) */
router.post("/broadcast", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res.status(403).json({ message: "Only admins can create broadcasts" });
    }
    const { title, body, severity, targetPartyId, durationHours } = req.body;
    const ownerId = req.user.ownerId || req.user._id;

    if (!title) {
      return res.status(400).json({ message: "Title is required" });
    }

    let expiresAt = null;
    if (durationHours && Number(durationHours) > 0) {
      expiresAt = new Date(Date.now() + Number(durationHours) * 60 * 60 * 1000);
    }

    // Stop previous active broadcasts for this org
    await Announcement.updateMany(
      { ownerId, isActive: true },
      { $set: { isActive: false } }
    );

    const announcement = new Announcement({
      ownerId,
      title,
      body,
      severity: severity || "info",
      targetPartyId: targetPartyId || "all",
      expiresAt,
    });

    await announcement.save();

    // Ensure any concurrent duplicate broadcast created at the same instant is deactivated
    await Announcement.updateMany(
      { ownerId, _id: { $ne: announcement._id }, isActive: true },
      { $set: { isActive: false } },
    );

    // Broadcast via socket ONLY to admin room and matching target party (or allPartiesRoom for "all")
    const serialized = serialize(announcement);
    emitOrgChange(req, "broadcast", {
      action: "admin_broadcast_start",
      broadcastTargetPartyId: announcement.targetPartyId || "all",
      ...serialized,
    });

    res.status(201).json(serialized);
  } catch (error) {
    res.status(500).json({ message: "Error creating broadcast", error: error.message });
  }
});

/** GET /notifications/active-broadcasts */
router.get("/active-broadcasts", requireBusinessPortalUser, async (req, res) => {
  try {
    const query = buildActiveBroadcastQuery(req.user);
    const active = await Announcement.find(query).sort({ createdAt: -1 }).lean();
    res.json(active.map(serialize));
  } catch (error) {
    res.status(500).json({ message: "Error fetching broadcasts", error: error.message });
  }
});

/** PUT /notifications/broadcast/:id/stop (Admin only) */
router.put("/broadcast/:id/stop", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res.status(403).json({ message: "Only admins can stop broadcasts" });
    }
    const ownerId = req.user.ownerId || req.user._id;
    const announcement = await Announcement.findOneAndUpdate(
      { _id: req.params.id, ownerId },
      { isActive: false },
      { new: true }
    );

    if (!announcement) {
      return res.status(404).json({ message: "Announcement not found" });
    }

    emitOrgChange(req, "broadcast", {
      action: "admin_broadcast_stop",
      broadcastTargetPartyId: announcement.targetPartyId || "all",
      id: announcement.id
    });

    res.json(serialize(announcement));
  } catch (error) {
    res.status(500).json({ message: "Error stopping broadcast", error: error.message });
  }
});

/** GET /notifications/party-motivation (Party user only — private performance insights) */
router.get("/party-motivation", async (req, res) => {
  try {
    if (!isParty(req.user)) {
      return res.status(403).json({ message: "Only party users can access motivation insights" });
    }
    const ownerId = getDataOwnerId(req.user);
    const partyId = req.user.partyId || "";
    const partyName = req.user.partyName || "";

    const result = await calculatePartyMotivation({ partyId: String(partyId), partyName, ownerId });
    res.json(result);
  } catch (error) {
    res.status(500).json({ message: "Error calculating motivation", error: error.message });
  }
});

/** GET /notifications/all-party-motivation (Admin only — all parties performance overview) */
router.get("/all-party-motivation", async (req, res) => {
  try {
    if (!isTenantAdmin(req.user)) {
      return res.status(403).json({ message: "Admin only" });
    }
    const ownerId = getDataOwnerId(req.user);
    const parties = await Party.find({ userId: ownerId, deletedAt: null })
      .select("name")
      .lean();
    const results = await calculateAllPartiesMotivation({ ownerId, parties });
    res.json(results);
  } catch (error) {
    res.status(500).json({ message: "Error calculating party insights", error: error.message });
  }
});

module.exports = router;

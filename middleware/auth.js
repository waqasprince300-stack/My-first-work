const jwt = require("jsonwebtoken");
const User = require("../models/User");

const AUTH_USER_FIELDS = [
  "name",
  "email",
  "phone",
  "role",
  "status",
  "partyId",
  "partyName",
  "ownerId",
  "approvedBy",
  "businessOwnerId",
  "pendingForAdminId",
];

const { getJwtSecret } = require("../utils/jwt");

/** Load the latest user state straight from MongoDB so multi-process deployments enforce instant disables/party reassignments. */
const fetchFreshAuthUser = async (userId) => {
  const idStr = String(userId || "").trim();
  if (!idStr) return null;
  return User.findById(idStr).select(AUTH_USER_FIELDS.join(" ")).lean();
};

const isOwnerAdminApproved = async (user) => {
  if (!user || user.role !== "party") return true;
  const ownerId = user.ownerId || user.approvedBy;
  if (!ownerId) return false;
  const owner = await User.findById(String(ownerId).trim()).select("status").lean();
  return Boolean(owner && owner.status === "approved");
};

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;

    if (!token) {
      return res.status(401).json({ message: "Authentication token required" });
    }

    const decoded = jwt.verify(token, getJwtSecret());
    const user = await fetchFreshAuthUser(decoded.id);

    if (!user) {
      return res.status(401).json({ message: "User no longer exists" });
    }

    req.user = user;
    next();
  } catch (error) {
    res
      .status(401)
      .json({ message: "Invalid or expired authentication token" });
  }
};

const requireApproved = async (req, res, next) => {
  try {
    if (req.user?.status !== "approved") {
      return res.status(403).json({
        code: "ACCOUNT_NOT_APPROVED",
        message: "Account is not approved yet",
      });
    }
    if (req.user.role === "party" && !(await isOwnerAdminApproved(req.user))) {
      return res.status(403).json({
        code: "ORG_ADMIN_INACTIVE",
        message: "Your organization administrator account is disabled or no longer active",
      });
    }
    next();
  } catch (err) {
    next(err);
  }
};

/** Approved tenant (business) admin — manages businesses, parties, operational data. */
const requireTenantAdmin = (req, res, next) => {
  if (req.user?.status !== "approved" || req.user?.role !== "admin") {
    return res.status(403).json({ message: "Business admin access required" });
  }

  next();
};

/** Platform super administrator — verifies organization admins. */
const requireSuperAdmin = (req, res, next) => {
  if (req.user?.status !== "approved" || req.user?.role !== "super_admin") {
    return res
      .status(403)
      .json({ message: "Super administrator access required" });
  }

  next();
};

/** Approved business workspace participant — strictly organization admins or linked party logins. */
const requireBusinessPortalUser = (req, res, next) => {
  if (
    req.user?.status !== "approved" ||
    (req.user?.role !== "admin" && req.user?.role !== "party")
  ) {
    return res
      .status(403)
      .json({ message: "Business workspace access required" });
  }

  next();
};

/** @deprecated Use requireTenantAdmin */
const requireAdmin = requireTenantAdmin;

/** Legacy export retained as a no-op since auth lookups bypass per-process TTL caching. */
const invalidateAuthUserCache = () => {};

module.exports = authenticate;
module.exports.requireApproved = requireApproved;
module.exports.requireTenantAdmin = requireTenantAdmin;
module.exports.requireSuperAdmin = requireSuperAdmin;
module.exports.requireBusinessPortalUser = requireBusinessPortalUser;
module.exports.requireAdmin = requireAdmin;
module.exports.invalidateAuthUserCache = invalidateAuthUserCache;
module.exports.isOwnerAdminApproved = isOwnerAdminApproved;

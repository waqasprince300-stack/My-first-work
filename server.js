require("dotenv").config();
// Empty PORT= in .env must not override cPanel's injected PORT or fall back to 3001.
if (!String(process.env.PORT || "").trim()) {
  delete process.env.PORT;
}
const express = require("express");
const compression = require("compression");
const cors = require("cors");
const http = require("http");
const socketIO = require("socket.io");
const connectDB = require("./config/db");
const errorHandler = require("./middleware/errorHandler");
const { apiLimiter } = require("./middleware/rateLimit");
const idempotencyMiddleware = require("./middleware/idempotency");
const authenticate = require("./middleware/auth");
const {
  requireApproved,
  requireTenantAdmin,
  requireSuperAdmin,
  requireBusinessPortalUser,
  isOwnerAdminApproved,
} = require("./middleware/auth");
const {
  resolveBusinessOwner,
  resolveBusinessOwnerAllowMissing,
  resolveBusinessOwnerAllowArchivedRead,
} = require("./utils/access");

// Import routes
const collectionsRouter = require("./routes/collections");
const authRouter = require("./routes/auth");
const partiesRouter = require("./routes/parties");
const ghausiaLotsRouter = require("./routes/ghausiaLots");
const paymentsRouter = require("./routes/payments");
const partyLedgerRouter = require("./routes/partyLedger");
const partyEditsRouter = require("./routes/partyEdits");
const rateCalculationsRouter = require("./routes/rateCalculations");
const savedDesignsRouter = require("./routes/savedDesigns");
const dashboardRouter = require("./routes/dashboard");
const usersRouter = require("./routes/users");
const superAdminRouter = require("./routes/superAdmin");
const businessOwnersRouter = require("./routes/businessOwners");
const personalKhataRouter = require("./routes/personalKhata");
const bootstrapRouter = require("./routes/bootstrap");
const notificationsRouter = require("./routes/notifications");
const ownerBillsRouter = require("./routes/ownerBills");

const app = express();
const server = http.createServer(app);
const helmet = require("helmet");
const morgan = require("morgan");

// ✅ Required for cPanel/Namecheap — server runs behind a reverse proxy.
// Without this, express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
app.set("trust proxy", 1);

app.use(helmet());
if (process.env.NODE_ENV !== "production") {
  app.use(morgan("dev"));
}

// ✅ Allowed origins (FIXED)
const getAllowedOrigins = () => {
  const corsOrigin = process.env.CORS_ORIGIN || "https://seamandgrace.com";

  const origins = corsOrigin.includes(",")
    ? corsOrigin.split(",").map((origin) => origin.trim())
    : [corsOrigin.trim()];

  const frontend = process.env.FRONTEND_URL?.trim();
  if (frontend) origins.push(frontend);

  // Allow both www and apex when one is configured (e.g. seamandgrace.com ↔ www.seamandgrace.com).
  for (const origin of [...origins]) {
    if (origin.startsWith("https://www.")) {
      origins.push(origin.replace("https://www.", "https://"));
    } else if (
      /^https:\/\/[^/]+$/.test(origin) &&
      !origin.includes("://www.")
    ) {
      origins.push(origin.replace("https://", "https://www."));
    }
  }

  return [...new Set(origins.filter(Boolean))];
};

const allowedOrigins = getAllowedOrigins();

// ✅ Socket.io setup (FIXED)
const io = socketIO(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    credentials: true,
  },
});

app.use(compression());

// ✅ CORS Middleware (IMPORTANT)
const corsOptions = {
  origin: function (origin, callback) {
    // allow requests without origin (Postman, mobile apps)
    if (!origin) return callback(null, true);

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    if (process.env.NODE_ENV !== "production") {
      if (/^https?:\/\/localhost:\d+$/.test(origin)) {
        return callback(null, true);
      }
    }

    console.warn("Blocked by CORS:", origin);
    return callback(new Error("Not allowed by CORS"));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Business-Owner-Id",
    "x-business-owner-id",
    "Idempotency-Key",
    "X-Idempotency-Key",
    "Accept",
    "Cache-Control",
    "Pragma",
  ],
  credentials: true,
  maxAge: 86400,
};
app.use(cors(corsOptions));

// ✅ Handle preflight requests
app.options("*", cors(corsOptions));

/** Party ledger receipts, payments, and Personal Khata store compressed base64/voice in JSON; scope higher limit to upload paths. */
const uploadJsonLimit = process.env.JSON_BODY_LIMIT || "25mb";
const defaultJsonLimit = process.env.DEFAULT_JSON_BODY_LIMIT || "5mb";
app.use(
  ["/api/partyEdits", "/api/payments", "/api/partyLedger", "/api/personal-khata"],
  express.json({ limit: uploadJsonLimit }),
  express.urlencoded({ extended: true, limit: uploadJsonLimit }),
);
app.use(express.json({ limit: defaultJsonLimit }));
app.use(
  express.urlencoded({
    extended: true,
    limit: defaultJsonLimit,
  }),
);

// ✅ Socket.io auth — verify the JWT from the handshake and resolve the org room to join.
const jwt = require("jsonwebtoken");
const User = require("./models/User");
const { getDataOwnerId } = require("./utils/access");
const {
  adminRoom,
  allPartiesRoom,
  partyRoom,
  userRoom,
  setRealtimeIo,
} = require("./utils/realtime");
setRealtimeIo(io);

const { getSocketJwtSecret } = require("./utils/jwt");
io.use(async (socket, next) => {
  // Auth is best-effort: an unauthenticated socket simply joins no room (receives nothing).
  try {
    const token =
      socket.handshake?.auth?.token || socket.handshake?.query?.token;
    const secret = getSocketJwtSecret();
    if (!token || !secret) return next();
    const decoded = jwt.verify(String(token), secret);
    const user = await User.findById(decoded.id)
      .select("role ownerId approvedBy status partyId")
      .lean();
    if (user && user.status === "approved" && (await isOwnerAdminApproved(user))) {
      socket.data.ownerId = String(getDataOwnerId(user) || "");
      socket.data.userId = String(user._id);
      socket.data.role = String(user.role || "");
      socket.data.partyId = String(user.partyId || "").trim();
    }
  } catch {
    /* ignore — connect without a room */
  }
  next();
});

// ✅ Socket.io connection handler
io.on("connection", (socket) => {
  const { ownerId, userId, role, partyId } = socket.data || {};
  if (ownerId) {
    if (role === "admin") {
      socket.join(adminRoom(ownerId));
    } else if (role === "party") {
      socket.join(allPartiesRoom(ownerId));
      if (partyId) {
        socket.join(partyRoom(ownerId, partyId));
      }
    }
  }
  if (userId) {
    socket.join(userRoom(userId));
  }

  socket.on("disconnect", () => {
    /* room membership is cleaned up automatically */
  });
});

// ✅ Make io accessible in routes
app.use((req, res, next) => {
  req.io = io;
  next();
});

// ✅ Global Route Parameter Validation
const mongoose = require("mongoose");
app.param("id", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: "Invalid ID format" });
  }
  next();
});

// ✅ Routes
app.use("/api", apiLimiter);
app.use("/api", idempotencyMiddleware);
app.use("/api", authRouter);
app.use("/api/users", authenticate, requireApproved, usersRouter);
app.use("/api/approval-users", authenticate, requireApproved, usersRouter);
app.use("/api/approvals/users", authenticate, requireApproved, usersRouter);
app.use(
  "/api/super-admin",
  authenticate,
  requireApproved,
  requireSuperAdmin,
  superAdminRouter,
);
app.use(
  "/api/businessOwners",
  authenticate,
  requireApproved,
  requireTenantAdmin,
  businessOwnersRouter,
);
app.use(
  "/api/collections",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  collectionsRouter,
);
app.use(
  "/api/parties",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwnerAllowMissing,
  partiesRouter,
);
app.use(
  "/api/ghausiaLots",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  ghausiaLotsRouter,
);
app.use(
  "/api/payments",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  paymentsRouter,
);
app.use(
  "/api/ownerBills",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  ownerBillsRouter,
);
app.use(
  "/api/partyLedger",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  partyLedgerRouter,
);
app.use(
  "/api/partyEdits",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwnerAllowArchivedRead,
  partyEditsRouter,
);
app.use(
  "/api/rateCalculations",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  rateCalculationsRouter,
);
app.use(
  "/api/savedDesigns",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  savedDesignsRouter,
);
app.use(
  "/api/dashboard",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwner,
  dashboardRouter,
);
app.use(
  "/api/personal-khata",
  authenticate,
  requireApproved,
  personalKhataRouter,
);
app.use(
  "/api/bootstrap",
  authenticate,
  requireApproved,
  requireBusinessPortalUser,
  resolveBusinessOwnerAllowMissing,
  bootstrapRouter,
);
app.use(
  "/api/notifications",
  authenticate,
  requireApproved,
  notificationsRouter,
);

// ✅ Health check
app.get("/api/health", (req, res) => {
  res.json({ status: "Server is running" });
});

// ✅ Error handler (must be registered before 404 so thrown errors get proper responses)
app.use(errorHandler);

// ✅ 404 handler
app.use((req, res) => {
  res.status(404).json({ message: "Route not found" });
});

// cPanel / Namecheap: Phusion Passenger serves module.exports — do not require PORT in production.
const isPassenger =
  typeof PhusionPassenger !== "undefined" ||
  Boolean(process.env.PASSENGER_APP_ENV) ||
  Boolean(process.env.PASSENGER_BASE_URI);

const startServer = async () => {
  await connectDB();

  const isProduction = process.env.NODE_ENV === "production";
  const explicitPort = process.env.PORT?.trim();

  // Shared hosting (cPanel): Passenger binds the port — never listen(3001) here.
  if (isProduction && !explicitPort) {
    if (isPassenger) {
      server.listen("passenger", () => {
        console.log("✅ Server running via Phusion Passenger (cPanel)");
        console.log("Environment: production");
      });
    } else {
      console.log(
        "✅ App ready for cPanel Passenger (export-only — no port bind)",
      );
      console.log('   Do not use "npm start" on shared hosting.');
      console.log("   Use cPanel → Setup Node.js App → Restart App.");
    }
    return;
  }

  const PORT = explicitPort ? Number(explicitPort) : 3001;
  if (!Number.isInteger(PORT) || PORT <= 0) {
    console.error(`❌ Invalid PORT="${explicitPort}"`);
    process.exit(1);
  }

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`❌ Port ${PORT} already in use (EADDRINUSE).`);
      console.error(
        "   cPanel: Stop App → wait 15s → Restart App (one instance only).",
      );
    } else {
      console.error("❌ Server failed to start:", err.message);
    }
    process.exit(1);
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || "development"}`);
  });
};

// Required for cPanel / Phusion Passenger.
module.exports = app;

startServer().catch((err) => {
  console.error("❌ Server startup failed:", err);
  process.exit(1);
});

// ✅ Graceful shutdown
const shutdownGracefully = (signal) => {
  console.log(`${signal} received: closing HTTP server`);
  server.close(() => {
    mongoose.connection
      .close(false)
      .catch(() => {})
      .finally(() => {
        console.log("HTTP server closed");
        process.exit(0);
      });
  });
};

process.on("SIGTERM", () => shutdownGracefully("SIGTERM"));
process.on("SIGINT", () => shutdownGracefully("SIGINT"));

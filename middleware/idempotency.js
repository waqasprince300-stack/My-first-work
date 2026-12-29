const crypto = require("crypto");

const IDEMPOTENCY_TTL_MS = 90 * 1000;
const MAX_CACHE_ENTRIES = 2000;

/**
 * Lightweight in-memory idempotency middleware for write requests (`POST`, `PUT`, `PATCH`, `DELETE`).
 * When a client sends `X-Idempotency-Key` (or `Idempotency-Key`), concurrent in-flight retries
 * coalesce onto the first request and subsequent retries within 90s replay the cached response
 * instead of creating duplicate payments, lots, settlements, or approvals on slow 2G/3G networks.
 */
const completedResponses = new Map();
const inFlightRequests = new Map();

function pruneExpired() {
  const now = Date.now();
  for (const [k, entry] of completedResponses) {
    if (entry.expiresAt <= now) {
      completedResponses.delete(k);
    }
  }
  while (completedResponses.size > MAX_CACHE_ENTRIES) {
    const oldestKey = completedResponses.keys().next().value;
    if (oldestKey === undefined) break;
    completedResponses.delete(oldestKey);
  }
}

function actorFingerprint(req) {
  const auth = String(req.headers.authorization || "").trim();
  if (auth) {
    return crypto.createHash("sha1").update(auth).digest("hex").slice(0, 16);
  }
  return String(req.ip || "anon");
}

function idempotencyMiddleware(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return next();
  }

  const rawKey = String(
    req.headers["x-idempotency-key"] || req.headers["idempotency-key"] || "",
  ).trim();
  if (!rawKey || rawKey.length < 8 || rawKey.length > 128) {
    return next();
  }

  const compositeKey = `${actorFingerprint(req)}:${method}:${req.originalUrl}:${rawKey}`;
  const now = Date.now();

  const cached = completedResponses.get(compositeKey);
  if (cached) {
    if (cached.expiresAt > now) {
      res.set("X-Idempotent-Replay", "1");
      return res.status(cached.statusCode).json(cached.body);
    }
    completedResponses.delete(compositeKey);
  }

  if (inFlightRequests.has(compositeKey)) {
    inFlightRequests
      .get(compositeKey)
      .then((result) => {
        if (res.headersSent) return;
        if (result && result.cacheable) {
          res.set("X-Idempotent-Replay", "1");
          res.status(result.statusCode).json(result.body);
        } else {
          next();
        }
      })
      .catch(() => {
        if (!res.headersSent) next();
      });
    return undefined;
  }

  let resolveInFlight;
  const flightPromise = new Promise((resolve) => {
    resolveInFlight = resolve;
  });
  inFlightRequests.set(compositeKey, flightPromise);

  let settled = false;
  const finishFlight = (payload) => {
    if (settled) return;
    settled = true;
    inFlightRequests.delete(compositeKey);
    resolveInFlight(payload);
  };

  const origJson = res.json.bind(res);
  res.json = (body) => {
    const statusCode = res.statusCode || 200;
    const cacheable = (statusCode >= 200 && statusCode < 300) || statusCode === 409;
    if (cacheable) {
      if (completedResponses.size >= MAX_CACHE_ENTRIES) pruneExpired();
      completedResponses.set(compositeKey, {
        statusCode,
        body,
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
      });
    }
    finishFlight({ cacheable, statusCode, body });
    return origJson(body);
  };

  res.on("close", () => finishFlight({ cacheable: false }));
  res.on("finish", () => finishFlight({ cacheable: false }));

  return next();
}

module.exports = idempotencyMiddleware;

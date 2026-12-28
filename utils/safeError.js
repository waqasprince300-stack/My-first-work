const safeErrorJson = (message, error, { exposeClientMessage = false } = {}) => {
  const payload = { message };
  const isProduction = process.env.NODE_ENV === "production";
  if (error?.message && (exposeClientMessage || !isProduction)) {
    payload.error = error.message;
  }
  return payload;
};

module.exports = { safeErrorJson };

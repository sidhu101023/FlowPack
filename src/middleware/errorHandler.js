function errorHandler(error, req, res, next) {
  console.error("[FlowPack]", error && error.stack ? error.stack : error);
  if (res.headersSent) return next(error);

  const message = error && error.message ? error.message : "Unexpected server error";
  const status = /GEMINI_API_KEY is missing/.test(message) ? 503 : 500;

  res.status(status).json({
    success: false,
    error: message
  });
}

module.exports = errorHandler;

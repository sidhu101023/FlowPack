const express = require("express");
const router = express.Router();
const { checkConnection, generateText } = require("../services/geminiService");

router.get("/status", async (req, res, next) => {
  try {
    const result = await checkConnection();
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

router.post("/prompt", async (req, res, next) => {
  try {
    const prompt = req.body && req.body.prompt;
    if (typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({ success: false, error: "prompt is required" });
    }
    if (prompt.length > 12000) {
      return res.status(413).json({ success: false, error: "prompt is too long" });
    }
    const result = await generateText(prompt);
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

module.exports = router;

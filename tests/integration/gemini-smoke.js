require("dotenv").config();

const { checkConnection } = require("../../src/services/geminiService");

(async () => {
  try {
    const result = await checkConnection();
    console.log(result);
  } catch (error) {
    console.error("Gemini smoke test failed:", error.message);
    process.exitCode = 1;
  }
})();

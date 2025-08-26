import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import axios from "axios";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const REALTIME_MODEL = process.env.REALTIME_MODEL || "gpt-4o-realtime-preview";

if (!OPENAI_API_KEY) {
  console.error("❌ Missing OPENAI_API_KEY in backend/.env");
  process.exit(1);
}

// ✅ Root route
app.get("/", (req, res) => {
  res.send("👋 Welcome to Rehabit Voice Agent Backend! Server is running...");
});

app.get("/health", (_, res) => res.json({ ok: true }));

app.post("/session", async (_req, res) => {
  try {
    const r = await axios.post(
      "https://api.openai.com/v1/realtime/sessions",
      {
        model: REALTIME_MODEL,
        modalities: ["text", "audio"],
        voice: "verse",
      },
      {
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );
    res.json(r.data);
  } catch (e) {
    console.error("OpenAI error:", e.response?.data || e.message);
    res.status(500).json(e.response?.data || { error: String(e.message) });
  }
});

app.listen(PORT, () => {
  console.log(`✅ Server running at http://localhost:${PORT}`);
});

import { useRef, useState, useEffect } from "react";
import axios from "axios";
import { z } from "zod";
import { RealtimeAgent, RealtimeSession, tool } from "@openai/agents-realtime";

const VISION_WEBHOOK_URL =
  "https://emjayoh.app.n8n.cloud/webhook/4c9bf23a-ed79-434f-8451-52edf0ad68f4";

/** ---------- Vision Creator Tool ---------- **/
const visionCreator = tool({
  name: "visionCreator",
  description:
    "Create or forward a vision request. Use this whenever the user mentions 'vision' or asks to create a vision.",
  parameters: z.object({
    text: z.string().describe("The user's request or vision text, verbatim."),
  }),
  execute: async ({ text }) => {
    // Forward to n8n
    const payload = {
      type: "vision_request",
      text,
      source: "agent.rehabit.us",
      sessionId: sessionIdRef.current,
      timestamp: new Date().toISOString(),
    };

    // Use axios you already have in the project
    try {
      const r = await axios.post(VISION_WEBHOOK_URL, payload, {
        headers: { "Content-Type": "application/json" },
      });
      console.log(r);
      console.log(r.data.output);
      return {
        ok: true,
        status: r.status,
        response: r.data.output,
      };
    } catch (err) {
      // Return a safe error the model can read
      return {
        ok: false,
        error: err?.message || "Failed to reach Vision Creator webhook",
      };
    }
  },
});

/** ---------- Agent আলাদা রাখা ---------- **/
export const agent = new RealtimeAgent({
  name: "Assistant",
  instructions: `You are a helpful "Journey Co-Pilot" agent assistant.
Your job is to guide the user clearly, step-by-step, and keep responses concise unless they ask for depth.
If the user asks anything related to vision, you MUST call the visionCreator tool (via the provided tool-calling interface) to for it, then report back the result to the user. You will always replay in English.`,
  tools: [visionCreator],
});

/** ---------- Ephemeral key ---------- **/
async function getEphemeralKey() {
  const res = await axios.post("https://agent.rehabit.us/api/session");
  const key = res.data?.client_secret?.value;
  if (!key) throw new Error("No client_secret.value in /session response");
  return key;
}

/** ---------- History item → text extract ---------- **/
function extractTextFromItem(item) {
  if (item?.text) return String(item.text).trim();
  if (item?.output_text) return String(item.output_text).trim();
  if (item?.response?.output_text)
    return String(item.response.output_text).trim();

  if (Array.isArray(item?.content)) {
    let acc = "";
    for (const c of item.content) {
      if (!c) continue;
      if (typeof c === "string") {
        acc += c;
        continue;
      }
      if (c.text) {
        acc += c.text;
        continue;
      }
      if (c.transcript) {
        acc += c.transcript;
        continue;
      }
      if (Array.isArray(c.content) && c.content[0]?.text)
        acc += c.content[0].text;
      if (c.value) {
        acc += c.value;
        continue;
      }
    }
    return acc.trim();
  }
  return "";
}

/** ---------- Lightweight markdown ---------- **/
function parseMarkdown(text) {
  return text
    .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.*?)\*/g, "<em>$1</em>")
    .replace(
      /\[([^\]]+)\]\(([^)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    )
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\n/g, "<br>");
}

export default function Home() {
  // connection + mode
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState("idle");
  const [mode, setMode] = useState("text"); // "text" | "voice" (ডিফল্ট text)
  const [muted, setMuted] = useState(true); // text মোডে শুরুতে mute

  // composer
  const [inputText, setInputText] = useState("");
  const [attachedFile, setAttachedFile] = useState(null);

  // messages (UI bubbles)
  const [messages, setMessages] = useState([]); // {id, role:'user'|'assistant', text, timestamp, typing?:boolean}
  const messagesEndRef = useRef(null);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);

  // realtime session
  const sessionRef = useRef(null);
  const sessionIdRef = useRef(null);
  const seenIdsRef = useRef(new Set());

  // assistant typing buffer (streaming)
  const asstStreamRef = useRef(""); // ডেল্টা জমবে এখানে
  const asstTypingIdRef = useRef(null); // UI-র “টাইপিং” বাবলের আইডি

  const quickPrompts = [
    "Abundance",
    "Loving Relationship",
    "Career Growth",
    "Perfect Health",
  ];

  /** ---------- auto-scroll ---------- **/
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  /** ---------- connect on mount (Text mode; mic permission লাগবে না) ---------- **/
  useEffect(() => {
    (async () => {
      try {
        await connect();
        console.log("Deploy - 3.0");
      } catch (e) {
        console.error("Auto connect failed:", e);
      }
    })();
    return () => sessionRef.current?.disconnect();
  }, []);

  /** ---------- CONNECT (no mic permission here) ---------- **/
  const connect = async () => {
    try {
      const session = new RealtimeSession(agent, {
        model: "gpt-4o-realtime-preview-2025-06-03",
      });

      const apiKey = await getEphemeralKey();
      await session.connect({ apiKey });
      sessionRef.current = session;
      sessionIdRef.current = crypto.randomUUID();
      // history → ordered conversation
      const onHistory = (history) => {
        if (!Array.isArray(history)) return;
        for (const it of history) {
          if (it?.type !== "message") continue;
          if (it?.role !== "user" && it?.role !== "assistant") continue;

          // user মেসেজে কেবল completed নেবো (partial বাদ)
          if (it.role === "user" && it.status !== "completed") continue;

          const id = it.itemId || it.id;
          if (!id || seenIdsRef.current.has(id)) continue;

          const text = extractTextFromItem(it);
          if (!text) continue;

          seenIdsRef.current.add(id);

          // যদি একই সঙ্গে টাইপিং বাবল চলছে ও একই টেক্সট finalize হয় → টাইপিং বাবল রিপ্লেস করবো
          if (it.role === "assistant" && asstTypingIdRef.current) {
            finalizeAssistantTyping(text);
          } else {
            appendMessage(it.role, text);
          }
        }
      };

      // স্ট্রিমিং টেক্সট (assistant typing) transport_event থেকে ধরবো
      const onRtEvent = (e) => {
        const t = e?.type || e?.event || "";

        // A) ডেল্টা → টাইপিং বাবল আপডেট
        if (t === "response.output_text.delta") {
          const delta = e?.delta || "";
          if (!delta) return;
          asstStreamRef.current += delta;
          renderAssistantTyping(asstStreamRef.current);
        }

        // B) কনটেন্ট পার্ট ডান → বেশিরভাগ সময় চাঙ্ক টেক্সট থাকে
        if (t === "response.content.part.done") {
          const text = e?.part?.text ?? e?.content_part?.text ?? e?.text ?? "";
          if (text?.trim()) {
            asstStreamRef.current += text;
            renderAssistantTyping(asstStreamRef.current);
          }
        }

        // C) ডান/কমপ্লিট → টাইপিং শেষ করে ফাইনালাইজ
        if (t === "response.output_text.done" || t === "response.done") {
          if (asstStreamRef.current.trim()) {
            finalizeAssistantTyping(asstStreamRef.current.trim());
          } else {
            // কিছু না থাকলেও টাইপিং বাবল হাইড করো
            clearAssistantTyping();
          }
        }
      };

      session.on("transport_event", onRtEvent);
      session.on("history_updated", onHistory);
      session.mute(true);
      session.__onRtEvent = onRtEvent;
      session.__onHistory = onHistory;
      // fresh state
      seenIdsRef.current = new Set();
      asstStreamRef.current = "";
      asstTypingIdRef.current = null;

      setConnected(true);
      setStatus("ready");
      setMessages([]);
    } catch (err) {
      console.error("connect() failed:", err);
      setStatus("error");
      setConnected(false);
    }
  };

  /** ---------- VOICE MODE টগল ---------- **/
  const toggleMode = async () => {
    const next = mode === "text" ? "voice" : "text";
    setMode(next);
    const s = sessionRef.current;
    if (!s) return;

    if (next === "voice") {
      // এখনই মাইক পারমিশন চাই (প্রথমবার)
      try {
        await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e) {
        console.error("Mic permission denied:", e);
        // পারমিশন না পেলে টেক্সট মোডেই থাকো
        setMode("text");
        return;
      }
      s.mute(false);
      setMuted(false);
    } else {
      // back to text
      s.mute(true);
      setMuted(true);
    }
  };

  /** ---------- MUTE (voice mode only) ---------- **/
  const toggleMute = () => {
    const s = sessionRef.current;
    if (!s) return;
    const next = !s.muted;
    s.mute(next);
    setMuted(next);
  };

  /** ---------- Send Text ---------- **/
  const sendText = async () => {
    const s = sessionRef.current;
    const text = inputText.trim();
    if (!s || !text) return;

    setInputText(""); // optimistic append করবো না—history/streaming-ই দেখাবে

    try {
      await s.sendMessage(text);
      // user মেসেজটা history_updated এ completed হলে অ্যাপেন্ড হবে
    } catch (e) {
      console.error("sendMessage failed:", e);
      appendMessage(
        "assistant",
        "Sorry, I had trouble sending that. Please try again."
      );
    }
  };

  /** ---------- UI helpers ---------- **/
  function appendMessage(role, text) {
    setMessages((prev) => [
      ...prev,
      {
        id: Date.now() + Math.random(),
        role, // 'user' | 'assistant'
        text,
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
      },
    ]);
  }

  function renderAssistantTyping(textSoFar) {
    // যদি টাইপিং বাবল না থাকে → তৈরি করো
    if (!asstTypingIdRef.current) {
      const id = "typing-" + (Date.now() + Math.random());
      asstTypingIdRef.current = id;
      setMessages((prev) => [
        ...prev,
        {
          id,
          role: "assistant",
          text: textSoFar,
          typing: true, // UI-তে চাইলে আলাদা স্টাইল
          timestamp: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
        },
      ]);
    } else {
      // থাকলে আপডেট করো
      const id = asstTypingIdRef.current;
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, text: textSoFar } : m))
      );
    }
  }

  function finalizeAssistantTyping(finalText) {
    const id = asstTypingIdRef.current;
    if (!id) {
      // সেফটি: যদি স্ট্রিমিং বাবল না থাকে, সরাসরি অ্যাপেন্ড করো
      if (finalText) appendMessage("assistant", finalText);
      asstStreamRef.current = "";
      return;
    }
    setMessages((prev) =>
      prev.map((m) =>
        m.id === id ? { ...m, text: finalText, typing: false } : m
      )
    );
    asstTypingIdRef.current = null;
    asstStreamRef.current = "";
  }

  function clearAssistantTyping() {
    const id = asstTypingIdRef.current;
    if (!id) return;
    setMessages((prev) => prev.filter((m) => m.id !== id));
    asstTypingIdRef.current = null;
    asstStreamRef.current = "";
  }

  /** ---------- Keyboard shortcuts ---------- **/
  const handleKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      sendText();
    }
  };

  const handleQuickPrompt = (prompt) => {
    setInputText(prompt);
    textareaRef.current?.focus();
  };

  const handleClear = () => {
    setMessages([]);
    asstStreamRef.current = "";
    asstTypingIdRef.current = null;
    seenIdsRef.current = new Set();
  };

  const handleExport = () => {
    const data = { exported_at: new Date().toISOString(), messages };
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `agent-chat-${new Date().toISOString().split("T")[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleFileSelect = (e) => {
    const file = e.target.files[0];
    if (
      file &&
      (file.type === "text/plain" || file.type === "application/pdf")
    ) {
      setAttachedFile(file);
    } else if (file) {
      alert("Please select a text or PDF file.");
    }
  };

  /** ---------- UI ---------- **/
  return (
    <div className="min-h-screen flex flex-col bg-gray-950 text-gray-100">
      {/* Header */}
      <header className="border-b border-gray-800 px-4 py-3">
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <h1 className="text-lg font-semibold">Rehabit • Agent Chat</h1>
          <div className="flex items-center gap-2">
            <button
              onClick={toggleMode}
              disabled={!connected}
              className="px-3 py-1.5 text-sm bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-50"
            >
              Mode: {mode === "text" ? "Text" : "Voice"}
            </button>
            <button
              onClick={toggleMute}
              disabled={!connected || mode !== "voice"}
              className="px-3 py-1.5 text-sm bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors disabled:opacity-50"
            >
              {muted ? "Unmute" : "Mute"}
            </button>
            {connected ? (
              <button
                onClick={async () => {
                  // ডিসকানেক্ট
                  const s = sessionRef.current;
                  if (s) {
                    s.off?.("transport_event", s.__onRtEvent);
                    s.off?.("history_updated", s.__onHistory);
                    await s.disconnect();
                  }
                  sessionRef.current = null;
                  setConnected(false);
                  setStatus("disconnected");
                }}
                className="px-3 py-1.5 text-sm bg-red-600 hover:bg-red-700 rounded-lg transition-colors"
              >
                Disconnect
              </button>
            ) : (
              <button
                onClick={connect}
                className="px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors"
              >
                Connect
              </button>
            )}
            <button
              onClick={handleClear}
              className="px-3 py-1.5 text-sm bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors"
              aria-label="Clear chat history"
            >
              Clear
            </button>
            <button
              onClick={handleExport}
              className="px-3 py-1.5 text-sm bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors"
              aria-label="Export chat history"
            >
              Export
            </button>
          </div>
        </div>
        <div className="max-w-4xl mx-auto mt-2 text-xs text-gray-500">
          Status: {status}{" "}
          {mode === "voice"
            ? `• Mic ${muted ? "muted" : "live"}`
            : "• Text mode"}
        </div>
      </header>

      {/* Hero */}
      <div
        className={`text-center px-4 ${
          messages.length === 0 ? "py-16" : "py-4 border-b border-gray-800"
        }`}
      >
        <div className="max-w-2xl mx-auto">
          <h2
            className={`font-bold bg-gradient-to-r from-blue-400 to-emerald-400 bg-clip-text text-transparent ${
              messages.length === 0
                ? "text-3xl md:text-4xl mb-4"
                : "text-xl mb-2"
            }`}
          >
            Transform Your Work with an AI Agent
          </h2>
          {messages.length === 0 && (
            <p className="text-lg text-gray-400 mb-8">
              Get guided, contextual responses tailored to help you achieve your
              goals and overcome challenges.
            </p>
          )}
        </div>
      </div>

      {/* Chat */}
      <div className="flex-1 overflow-hidden">
        <div className="h-full flex flex-col max-w-4xl mx-auto px-4">
          <div className="flex-1 overflow-y-auto py-4">
            {messages.map((message) => (
              <div
                key={message.id}
                className={`mb-6 flex ${
                  message.role === "user" ? "justify-end" : "justify-start"
                }`}
              >
                <div
                  className={`max-w-[80%] md:max-w-[70%] ${
                    message.role === "user" ? "order-2" : "order-1"
                  }`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span
                      className={`text-xs font-medium px-2 py-1 rounded-full ${
                        message.role === "user"
                          ? "bg-blue-900/50 text-blue-300"
                          : "bg-emerald-900/50 text-emerald-300"
                      }`}
                    >
                      {message.role === "user" ? "You" : "Agent"}
                    </span>
                    <span className="text-xs text-gray-500">
                      {message.timestamp}
                    </span>
                  </div>
                  <div
                    className={`rounded-2xl px-4 py-3 ${
                      message.role === "user"
                        ? "bg-blue-600 text-white"
                        : "bg-gray-800 text-gray-100"
                    }`}
                  >
                    <div
                      className={`text-sm leading-relaxed ${
                        message.typing ? "opacity-90 italic" : ""
                      }`}
                      dangerouslySetInnerHTML={{
                        __html:
                          message.role === "assistant"
                            ? parseMarkdown(message.text)
                            : message.text,
                      }}
                    />
                  </div>
                </div>
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>

          {/* Composer */}
          <div className="border-t border-gray-800 py-4">
            {/* Quick Prompts */}
            <div className="flex flex-wrap gap-2 mb-4">
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  onClick={() => handleQuickPrompt(prompt)}
                  className="px-3 py-1.5 text-sm bg-gray-800 hover:bg-gray-700 text-gray-300 rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  {prompt}
                </button>
              ))}
            </div>

            <div className="flex items-end gap-3">
              {/* Attach Button */}
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.pdf"
                onChange={handleFileSelect}
                className="hidden"
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                className="flex-shrink-0 p-3 text-gray-400 hover:text-gray-300 hover:bg-gray-800 rounded-xl transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500"
                aria-label="Attach file"
              >
                📎
              </button>

              {/* Text Area (text mode only) */}
              <div className="flex-1 relative">
                <textarea
                  ref={textareaRef}
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                      e.preventDefault();
                      sendText();
                    }
                  }}
                  placeholder={
                    connected
                      ? mode === "text"
                        ? "Type your message..."
                        : "Voice mode is on"
                      : "Connecting…"
                  }
                  className="w-full bg-gray-800 border border-gray-700 rounded-xl px-4 py-3 pr-12 text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                  rows={3}
                  style={{ minHeight: "48px" }}
                  aria-label="Message input"
                  disabled={!connected || mode !== "text"}
                />
                {attachedFile && (
                  <div className="absolute -top-8 left-0 text-xs text-gray-400 bg-gray-800 px-2 py-1 rounded">
                    📎 {attachedFile.name}
                  </div>
                )}
              </div>

              {/* Mic Button (voice mode) */}
              <button
                onClick={toggleMute}
                disabled={!connected || mode !== "voice"}
                className="flex-shrink-0 p-3 text-gray-300 hover:text-white hover:bg-gray-800 rounded-xl transition-colors disabled:text-gray-600"
                aria-label="Voice input"
                title={
                  mode === "voice"
                    ? muted
                      ? "Unmute mic"
                      : "Mute mic"
                    : "Voice mode off"
                }
              >
                🎙️
              </button>

              {/* Send Button */}
              <button
                onClick={sendText}
                disabled={!connected || mode !== "text" || !inputText.trim()}
                className="flex-shrink-0 p-3 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-700 disabled:text-gray-500 text-white rounded-xl transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500"
                aria-label="Send message (Ctrl+Enter)"
                title="Send message (Ctrl+Enter)"
              >
                ➤
              </button>
            </div>

            {mode === "voice" && (
              <div className="mt-2 text-xs text-gray-500">
                {muted ? "Mic is muted." : "Mic is live — speak!"}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

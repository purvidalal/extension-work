// Background service worker. It owns everything the page must never see:
// the participant's API key, random assignment, LLM calls, and writes to Supabase.
// Content scripts and extension pages talk to it only through chrome.runtime messages.

import { CONFIG } from "./config.js";
import { PROMPTS, cleanSuggestion } from "./prompts.js";

const VERSION = chrome.runtime.getManifest().version;
// Accept the URL with or without a trailing slash or /rest/v1.
const SUPABASE_BASE = CONFIG.SUPABASE_URL.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
const MAX_QUEUE = 500;

// ---------- install: open the consent screen ----------
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") {
    chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") });
  }
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

// ---------- state ----------
const DEFAULTS = {
  consented: false,
  consentedAt: null,
  participantId: null,
  condition: null,
  isTest: false,
  registered: false,
  enabled: true,
  provider: "anthropic",
  apiKey: "",
  model: "",
  pendingEvents: [],
};

const getState = () => chrome.storage.local.get(DEFAULTS);

function randomCondition() {
  // Uniform assignment using the browser's cryptographic RNG.
  const n = CONFIG.CONDITIONS.length;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return CONFIG.CONDITIONS[buf[0] % n];
}

// ---------- Supabase (REST, insert-only) ----------
function supabaseConfigured() {
  return !CONFIG.SUPABASE_URL.includes("YOUR-PROJECT") && !CONFIG.SUPABASE_ANON_KEY.startsWith("YOUR-");
}

async function supabaseInsert(table, rows) {
  if (!supabaseConfigured()) throw new Error("Supabase is not configured yet (edit extension/config.js).");
  const key = CONFIG.SUPABASE_ANON_KEY;
  const headers = {
    apikey: key,
    "Content-Type": "application/json",
    Prefer: "return=minimal",
  };
  // Legacy anon keys are JWTs and go in Authorization too; new "sb_publishable_" keys do not.
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;

  const res = await fetch(`${SUPABASE_BASE}/rest/v1/${table}`, {
    method: "POST",
    headers,
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase insert into ${table} failed (${res.status}): ${await res.text()}`);
}

async function ensureRegistered() {
  const s = await getState();
  if (s.registered || !s.participantId) return;
  await supabaseInsert("participants", [
    {
      participant_id: s.participantId,
      condition: s.condition,
      consented_at: s.consentedAt,
      is_test: s.isTest,
      extension_version: VERSION,
    },
  ]);
  await chrome.storage.local.set({ registered: true });
}

// Only these columns are sent, so a bug in the content script can't write arbitrary fields.
const EVENT_FIELDS = [
  "event_type", "session_id", "suggestion_id", "platform", "page_path",
  "draft_text", "suggestion_text", "final_text", "latency_ms", "edit_similarity", "meta",
];

// Log calls are serialized so two events arriving together can't both resend
// (or both drop) the same queued rows.
let logChain = Promise.resolve();
function logEvent(event) {
  const run = logChain.then(() => logEventNow(event));
  logChain = run.catch(() => {});
  return run;
}

async function logEventNow(event) {
  const s = await getState();
  if (!s.consented || !s.participantId) return { logged: false, reason: "no consent" };

  const row = {
    participant_id: s.participantId,
    condition: s.condition,
    client_ts: new Date().toISOString(),
    extension_version: VERSION,
  };
  for (const f of EVENT_FIELDS) if (event[f] !== undefined) row[f] = event[f];

  // Events that fail to send (offline, Supabase down) are queued locally and retried,
  // so a flaky connection doesn't silently create gaps in the data.
  const batch = [...s.pendingEvents, row];
  try {
    await ensureRegistered();
    await supabaseInsert("events", batch);
    await chrome.storage.local.set({ pendingEvents: [] });
    return { logged: true, sent: batch.length };
  } catch (err) {
    await chrome.storage.local.set({ pendingEvents: batch.slice(-MAX_QUEUE) });
    console.warn("[AI Co-Writing] queued event:", err.message);
    return { logged: false, queued: batch.length, error: err.message };
  }
}

// ---------- LLM providers ----------
async function callLLM({ provider, apiKey, model }, system, user) {
  if (!apiKey) throw new Error("NO_API_KEY");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.LLM_TIMEOUT_MS);
  try {
    if (provider === "anthropic") {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: model || CONFIG.DEFAULT_MODELS.anthropic,
          max_tokens: 120,
          system,
          messages: [{ role: "user", content: user }],
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Anthropic API error ${res.status}`);
      return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    }

    if (provider === "openai") {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        signal: ctrl.signal,
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: model || CONFIG.DEFAULT_MODELS.openai,
          max_completion_tokens: 120,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `OpenAI API error ${res.status}`);
      return data.choices?.[0]?.message?.content || "";
    }

    if (provider === "gemini") {
      const m = model || CONFIG.DEFAULT_MODELS.gemini;
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          // Generous cap: on some Gemini models "thinking" tokens count toward it.
          generationConfig: { maxOutputTokens: 1024 },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `Gemini API error ${res.status}`);
      return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("");
    }

    throw new Error(`Unknown provider: ${provider}`);
  } catch (err) {
    if (err.name === "AbortError") throw new Error("The AI provider took too long to respond.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function getSuggestion(draft, context) {
  const s = await getState();
  if (!s.consented) throw new Error("NO_CONSENT");
  const prompt = PROMPTS[s.condition];
  if (!prompt) throw new Error(`No prompt for condition ${s.condition}`);
  const raw = await callLLM(s, prompt.system, prompt.user(draft, context));
  return cleanSuggestion(raw, s.condition);
}

// ---------- consent & assignment ----------
async function enroll({ forcedCondition = null } = {}) {
  const participantId = crypto.randomUUID();
  const condition = forcedCondition || randomCondition();
  await chrome.storage.local.set({
    consented: true,
    consentedAt: new Date().toISOString(),
    participantId,
    condition,
    isTest: Boolean(forcedCondition),
    registered: false,
    pendingEvents: [],
  });
  try {
    await ensureRegistered();
    return { participantId, registered: true };
  } catch (err) {
    // Consent is still recorded locally; registration is retried with the first event.
    return { participantId, registered: false, registerError: err.message };
  }
}

// ---------- message router ----------
async function handle(msg) {
  switch (msg.type) {
    case "GET_STATE": {
      const s = await getState();
      return {
        consented: s.consented,
        enabled: s.enabled,
        hasKey: Boolean(s.apiKey),
        condition: s.condition,
        label: PROMPTS[s.condition]?.label || "Suggestion",
        minChars: CONFIG.MIN_CHARS_FOR_SUGGESTION,
        debounceMs: CONFIG.DEBOUNCE_MS,
      };
    }
    case "GET_SUGGESTION":
      return { suggestion: await getSuggestion(String(msg.draft || ""), String(msg.context || "").slice(0, 200)) };
    case "LOG_EVENT":
      return await logEvent(msg.event || {});
    case "CONSENT":
      return await enroll();
    case "FORCE_CONDITION":
      if (!CONFIG.CONDITIONS.includes(msg.condition)) throw new Error("Unknown condition");
      return await enroll({ forcedCondition: msg.condition });
    case "OPEN_OPTIONS":
      await chrome.runtime.openOptionsPage();
      return {};
    case "TEST_SETUP": {
      const out = {};
      try {
        const s = await getState();
        const text = await callLLM(s, "Reply with exactly: ok", "ping");
        out.llm = `OK (model replied: "${text.trim().slice(0, 40)}")`;
      } catch (err) {
        out.llm = err.message === "NO_API_KEY" ? "No API key saved yet." : `Failed: ${err.message}`;
      }
      try {
        await ensureRegistered();
        const r = await logEvent({ event_type: "setup_test" });
        out.supabase = r.logged ? `OK (sent ${r.sent} row(s))` : `Failed: ${r.error || r.reason}`;
      } catch (err) {
        out.supabase = `Failed: ${err.message}`;
      }
      return out;
    }
    case "WITHDRAW":
      await chrome.storage.local.clear();
      return {};
    default:
      throw new Error(`Unknown message type: ${msg.type}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true; // keep the channel open for the async response
});

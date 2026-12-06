import { CONFIG } from "./config.js";

const $ = (id) => document.getElementById(id);

async function load() {
  const s = await chrome.storage.local.get({
    consented: false, participantId: null, condition: null, isTest: false,
    enabled: true, provider: "anthropic", apiKey: "", model: "", pendingEvents: [],
  });
  $("consentLine").textContent = s.consented
    ? "You are enrolled in the study."
    : "You have not consented yet. Suggestions stay off until you do.";
  $("provider").value = s.provider;
  $("apiKey").value = s.apiKey;
  $("model").value = s.model;
  $("enabled").checked = s.enabled;
  $("pid").textContent = s.participantId || "–";
  $("condition").textContent = s.condition || "–";
  $("testFlag").textContent = s.isTest ? "(test participant)" : "";
  $("queue").textContent = String(s.pendingEvents.length);
  updateModelPlaceholder();

  if (!s.consented) {
    const link = document.createElement("a");
    link.href = chrome.runtime.getURL("onboarding.html");
    link.textContent = " Review the study information";
    $("consentLine").appendChild(link);
  }
}

function updateModelPlaceholder() {
  $("model").placeholder = `Default: ${CONFIG.DEFAULT_MODELS[$("provider").value]}`;
}
$("provider").addEventListener("change", updateModelPlaceholder);

$("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    provider: $("provider").value,
    apiKey: $("apiKey").value.trim(),
    model: $("model").value.trim(),
    enabled: $("enabled").checked,
  });
  $("saveStatus").textContent = "Saved.";
  setTimeout(() => ($("saveStatus").textContent = ""), 2000);
});

$("test").addEventListener("click", async () => {
  $("testOut").hidden = false;
  $("testOut").textContent = "Testing…";
  const r = await chrome.runtime.sendMessage({ type: "TEST_SETUP" });
  $("testOut").textContent = r?.ok
    ? `AI provider: ${r.llm}\nSupabase:    ${r.supabase}`
    : `Test failed: ${r?.error || "no response"}`;
  load();
});

$("withdraw").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "WITHDRAW" });
  $("withdrawStatus").textContent = "Withdrawn. Local data cleared; you can now uninstall the extension.";
  load();
});

$("force").addEventListener("click", async () => {
  const r = await chrome.runtime.sendMessage({ type: "FORCE_CONDITION", condition: $("forceCondition").value });
  $("forceStatus").textContent = r?.ok
    ? `New test participant ${r.participantId.slice(0, 8)}…${r.registered ? "" : " (not yet registered with Supabase)"}`
    : `Failed: ${r?.error}`;
  load();
});

load();

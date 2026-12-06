const $ = (id) => document.getElementById(id);

async function init() {
  const { consented, participantId } = await chrome.storage.local.get({ consented: false, participantId: null });
  if (consented) showDone(participantId);
}

function showDone(participantId, note = "") {
  $("consent").hidden = true;
  $("done").hidden = false;
  $("pid").textContent = participantId;
  $("registerNote").textContent = note;
}

$("agree").addEventListener("change", (e) => {
  $("consentBtn").disabled = !e.target.checked;
});

$("consentBtn").addEventListener("click", async () => {
  $("consentBtn").disabled = true;
  $("consentStatus").textContent = "Setting up…";
  const r = await chrome.runtime.sendMessage({ type: "CONSENT" });
  if (!r?.ok) {
    $("consentStatus").textContent = `Something went wrong: ${r?.error || "no response"}`;
    $("consentBtn").disabled = false;
    return;
  }
  const note = r.registered
    ? ""
    : `Note: could not reach the study server yet (${r.registerError}). Your data will be sent once it's reachable.`;
  showDone(r.participantId, note);
});

$("openSettings").addEventListener("click", () => chrome.runtime.openOptionsPage());

init();

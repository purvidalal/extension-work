// Content script: runs on Reddit and X. It finds the comment box the person is typing in,
// asks the background worker for a suggestion when they pause, shows it in a small panel,
// and logs what they do with it (accept, dismiss, ignore, then keep or edit).
//
// Reddit and X change their markup often, so instead of hard-coding CSS selectors this
// works on ANY textarea or contenteditable editor that receives focus, found through the
// event's composedPath() so it also works inside shadow DOM (new Reddit uses web components).

(() => {
  const PLATFORM = /reddit\.com$/.test(location.hostname) ? "reddit" : "x";

  let state = null; // from background: consented, enabled, hasKey, label, minChars, debounceMs
  let active = null; // the current drafting session (one per focus of one editor)
  let keyNoticeShown = false;

  // ---------- messaging ----------
  async function send(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch {
      return null; // extension was reloaded or updated; this page needs a refresh
    }
  }

  function log(event) {
    send({ type: "LOG_EVENT", event: { platform: PLATFORM, page_path: location.pathname, ...event } });
  }

  async function refreshState() {
    const r = await send({ type: "GET_STATE" });
    state = r && r.ok ? r : null;
    if (active && !(state?.consented && state?.enabled)) endDraft("disabled");
  }
  refreshState();
  chrome.storage.onChanged.addListener(refreshState);

  // ---------- editor helpers ----------
  function editableFrom(event) {
    for (const node of event.composedPath()) {
      if (node === host) return null; // our own panel
      if (!(node instanceof HTMLElement)) continue;
      if (node.tagName === "TEXTAREA") return node;
      if (node.isContentEditable) {
        let root = node; // climb to the editor's root so the whole draft is read
        while (root.parentElement && root.parentElement.isContentEditable) root = root.parentElement;
        return root;
      }
    }
    return null;
  }

  function deepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  const getText = (el) => (el.tagName === "TEXTAREA" ? el.value : el.innerText || "").replace(/ /g, " ");

  // Insert at the end of the draft using the browser's own editing command, which
  // React/Lexical/Draft.js editors listen for. Setting .value or .innerText directly
  // would desync the site's editor state and the text would vanish on submit.
  function insertAtEnd(el, text) {
    el.focus();
    if (el.tagName === "TEXTAREA") {
      el.selectionStart = el.selectionEnd = el.value.length;
      if (document.execCommand("insertText", false, text)) return true;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(el, el.value + text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    const rootNode = el.getRootNode();
    const sel = (rootNode.getSelection && rootNode.getSelection()) || document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    return document.execCommand("insertText", false, text);
  }

  // How the suggestion attaches to the draft (spacing).
  function joinText(draft, suggestion) {
    const endsWithSpace = /\s$/.test(draft);
    if (state?.condition === "autocomplete") {
      return endsWithSpace ? suggestion.replace(/^\s+/, "") : suggestion;
    }
    const s = suggestion.trim();
    return endsWithSpace || draft.length === 0 ? s : ` ${s}`;
  }

  const words = (t) => (t.toLowerCase().match(/[\p{L}\p{N}']+/gu) || []);

  // Share of the accepted suggestion's words still present in the final draft:
  // 1 = kept as is (or only rearranged), 0 = fully deleted.
  function retainedRatio(suggestion, finalText) {
    const sw = words(suggestion);
    if (!sw.length) return 1;
    const fw = new Set(words(finalText));
    return sw.filter((w) => fw.has(w)).length / sw.length;
  }

  const threadTitle = () => document.title.replace(/\s+/g, " ").trim().slice(0, 200);

  // ---------- suggestion panel (isolated in a shadow root so site CSS can't touch it) ----------
  const host = document.createElement("div");
  host.id = "cowrite-lab-root";
  host.style.cssText = "all: initial; position: fixed; top: 0; left: 0; z-index: 2147483647;";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      .panel { position: fixed; width: 340px; max-width: calc(100vw - 16px); box-sizing: border-box;
        font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #1c1c1c; background: #fff; border: 1px solid #d9d9de; border-radius: 10px;
        box-shadow: 0 6px 24px rgba(0,0,0,.14); padding: 10px 12px; }
      .panel[hidden] { display: none; }
      .hdr { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;
        font-size: 12px; color: #666; }
      .tag { font-weight: 600; color: #2a5bd7; }
      .text { white-space: pre-wrap; margin-bottom: 10px; }
      .text.muted { color: #666; font-style: italic; }
      .btns { display: flex; gap: 8px; }
      button { font: inherit; font-size: 13px; border-radius: 999px; padding: 5px 14px; cursor: pointer;
        border: 1px solid #c8c8cf; background: #fff; color: #1c1c1c; }
      button.primary { background: #2a5bd7; border-color: #2a5bd7; color: #fff; }
      button:hover { filter: brightness(0.95); }
      @media (prefers-color-scheme: dark) {
        .panel { background: #1f1f22; color: #eee; border-color: #3a3a40; }
        .hdr, .text.muted { color: #aaa; }
        .tag { color: #7aa2ff; }
        button { background: #2a2a2e; color: #eee; border-color: #44444a; }
      }
    </style>
    <div class="panel" hidden role="dialog" aria-label="AI writing suggestion">
      <div class="hdr"><span class="tag"></span><span>Esc to dismiss</span></div>
      <div class="text"></div>
      <div class="btns">
        <button class="primary accept">Insert</button>
        <button class="dismiss">Dismiss</button>
      </div>
    </div>`;
  document.documentElement.appendChild(host);

  const panel = shadow.querySelector(".panel");
  const panelTag = shadow.querySelector(".tag");
  const panelText = shadow.querySelector(".text");
  const acceptBtn = shadow.querySelector(".accept");
  const dismissBtn = shadow.querySelector(".dismiss");

  // Keep focus in the comment box when the panel is clicked.
  panel.addEventListener("mousedown", (e) => e.preventDefault());

  let panelMode = null; // "suggestion" | "notice"

  function showPanel(text, { mode = "suggestion", tag = state?.label, acceptLabel = "Insert" } = {}) {
    panelMode = mode;
    panelTag.textContent = tag || "Suggestion";
    panelText.textContent = text;
    panelText.classList.toggle("muted", mode === "notice");
    acceptBtn.textContent = acceptLabel;
    panel.hidden = false;
    placePanel();
  }

  function hidePanel() {
    panel.hidden = true;
    panelMode = null;
  }

  // The text field is often smaller than the composer around it, which holds the site's
  // own buttons (Comment, Cancel, Post). Find that outer composer, crossing shadow roots,
  // so the panel never covers them.
  function composerFor(el) {
    let n = el;
    for (let i = 0; i < 15 && n; i++) {
      const root = n.getRootNode();
      n = n.parentElement || (root instanceof ShadowRoot ? root.host : null);
      if (!n) break;
      const tag = n.tagName.toLowerCase();
      if (tag === "form" || tag.includes("composer")) return n;
    }
    return null;
  }

  function placePanel() {
    if (panel.hidden || !active) return;
    const composer = composerFor(active.el);
    const r = (composer || active.el).getBoundingClientRect();
    const w = panel.offsetWidth || 340;
    const h = panel.offsetHeight || 110;
    const left = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
    const below = r.bottom + 6;
    const above = r.top - h - 6;
    // Below the whole composer if we found it; otherwise above the field, where there are no buttons.
    let top = composer ? below : above;
    if (top < 8 || top + h > window.innerHeight - 8) top = top === below ? above : below;
    top = Math.min(Math.max(8, top), window.innerHeight - h - 8);
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }
  window.addEventListener("scroll", placePanel, true);
  window.addEventListener("resize", placePanel);

  // ---------- drafting session lifecycle ----------
  function startDraft(el) {
    active = {
      el,
      sessionId: crypto.randomUUID(),
      timer: null,
      reqSeq: 0,
      inserting: false,
      lastRequested: getText(el),
      shown: null, // { id, text }
      accepted: [], // [{ id, text }]
      counts: { shown: 0, accepted: 0, dismissed: 0, ignored: 0, errors: 0 },
      textAtBlur: null,
      lastText: getText(el), // latest non-empty snapshot, in case the site clears the box on submit
    };
  }

  function resolveShown(kind) {
    const a = active;
    if (!a?.shown) return;
    log({ event_type: `suggestion_${kind}`, session_id: a.sessionId, suggestion_id: a.shown.id });
    a.counts[kind] += 1;
    a.shown = null;
  }

  function endDraft(reason) {
    const a = active;
    if (!a) return;
    if (a.shown) resolveShown("ignored");
    active = null;
    clearTimeout(a.timer);
    hidePanel();

    let finalText = a.textAtBlur ?? getText(a.el);
    let finalSource = "editor";
    // Sites clear (or re-render) the box when a comment is posted or cancelled, sometimes
    // before focus leaves it. Fall back to the last text we saw while the person was writing.
    if (!finalText.trim() && a.lastText.trim()) {
      finalText = a.lastText;
      finalSource = "last_snapshot";
    }
    // Was each accepted suggestion kept verbatim, edited, or deleted before the writer left the box?
    for (const acc of a.accepted) {
      const kept = finalText.includes(acc.text.trim());
      log({
        event_type: kept ? "suggestion_kept" : "suggestion_edited",
        session_id: a.sessionId,
        suggestion_id: acc.id,
        final_text: finalText,
        edit_similarity: kept ? 1 : Number(retainedRatio(acc.text, finalText).toFixed(3)),
      });
    }
    if (a.counts.shown > 0 || finalText.trim().length >= (state?.minChars ?? 20)) {
      log({ event_type: "draft_ended", session_id: a.sessionId, final_text: finalText, meta: { reason, final_source: finalSource, ...a.counts } });
    }
  }

  // ---------- requesting and handling suggestions ----------
  async function requestSuggestion(a) {
    if (a !== active || !state?.enabled) return;
    const draft = getText(a.el);
    if (draft.trim().length < state.minChars || draft === a.lastRequested) return;

    if (!state.hasKey) {
      if (!keyNoticeShown) {
        keyNoticeShown = true;
        showPanel("Add your AI provider API key in the Co-Write Lab settings to start getting suggestions.", {
          mode: "notice", tag: "Co-Write Lab", acceptLabel: "Open settings",
        });
      }
      return;
    }

    a.lastRequested = draft;
    const seq = ++a.reqSeq;
    const suggestionId = crypto.randomUUID();
    const t0 = performance.now();
    const r = await send({ type: "GET_SUGGESTION", draft, context: threadTitle() });

    if (a !== active || seq !== a.reqSeq) return; // the writer kept typing; this one is stale
    if (!r || !r.ok) {
      a.counts.errors += 1;
      log({ event_type: "error", session_id: a.sessionId, meta: { where: "GET_SUGGESTION", message: r?.error || "no response" } });
      return;
    }
    if (!r.suggestion || !r.suggestion.trim()) return;

    const latency = Math.round(performance.now() - t0);
    a.shown = { id: suggestionId, text: r.suggestion };
    a.counts.shown += 1;
    showPanel(r.suggestion.trim());
    log({
      event_type: "suggestion_shown",
      session_id: a.sessionId,
      suggestion_id: suggestionId,
      draft_text: draft,
      suggestion_text: r.suggestion,
      latency_ms: latency,
    });
  }

  function accept() {
    if (panelMode === "notice") {
      hidePanel();
      send({ type: "OPEN_OPTIONS" });
      return;
    }
    const a = active;
    if (!a?.shown) return;
    const s = a.shown;
    a.shown = null;
    hidePanel();

    const insertText = joinText(getText(a.el), s.text);
    a.inserting = true;
    const ok = insertAtEnd(a.el, insertText);
    // Editors like Lexical apply the change asynchronously; ignore input events briefly.
    setTimeout(() => {
      a.inserting = false;
      a.lastRequested = getText(a.el);
      if (a.lastRequested.trim()) a.lastText = a.lastRequested;
    }, 100);

    a.accepted.push({ id: s.id, text: insertText });
    a.counts.accepted += 1;
    log({ event_type: "suggestion_accepted", session_id: a.sessionId, suggestion_id: s.id, meta: { inserted: ok } });
  }

  function dismiss() {
    if (panelMode === "notice") return hidePanel();
    resolveShown("dismissed");
    hidePanel();
  }

  acceptBtn.addEventListener("click", accept);
  dismissBtn.addEventListener("click", dismiss);

  // ---------- page event listeners (capture phase, so the site can't swallow them) ----------
  document.addEventListener(
    "focusin",
    (e) => {
      const el = editableFrom(e);
      if (!el || (active && active.el === el)) return;
      if (active) endDraft("switched");
      if (state?.consented && state.enabled) startDraft(el);
    },
    true
  );

  document.addEventListener(
    "focusout",
    (e) => {
      if (!active || editableFrom(e) !== active.el) return;
      const a = active;
      // Read the text now: when a comment is submitted, the site may clear the box right after.
      a.textAtBlur = getText(a.el);
      setTimeout(() => {
        if (active !== a) return;
        const now = deepActiveElement();
        if (now && (now === a.el || a.el.contains(now))) {
          a.textAtBlur = null; // focus came back to the same editor
          return;
        }
        endDraft("blur");
      }, 150);
    },
    true
  );

  document.addEventListener(
    "input",
    (e) => {
      // If the box got focus before settings had loaded, start the session on first keystroke.
      if (!active && state?.consented && state.enabled) {
        const el = editableFrom(e);
        if (el) startDraft(el);
      }
      const a = active;
      if (!a || a.inserting || editableFrom(e) !== a.el) return;
      const now = getText(a.el);
      if (now.trim()) a.lastText = now;
      if (a.shown) {
        resolveShown("ignored"); // kept typing instead of using it
        hidePanel();
      }
      clearTimeout(a.timer);
      a.reqSeq += 1; // invalidate any request in flight
      a.timer = setTimeout(() => requestSuggestion(a), state?.debounceMs ?? 1200);
    },
    true
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && !panel.hidden) {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }
    },
    true
  );

  window.addEventListener("pagehide", () => endDraft("pagehide"));
})();

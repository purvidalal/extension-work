# AI Co-Writing Extension

A Chrome extension that gives real-time AI writing suggestions while you write a comment on
Reddit or X, to study how people write with AI assistance and whether different kinds of AI help
change what they write.

Each user is randomly assigned to a type of assistance. Everything they do with a suggestion
(insert, edit, dismiss, ignore) is logged to Supabase, and a Python script compares the
conditions. Together these form a small end-to-end randomized experiment on human-AI co-writing:
the intervention, the data pipeline and the analysis.

```
 Reddit / X page                       Extension                                   Cloud
┌──────────────────┐   input events  ┌───────────────────────┐   suggestion   ┌──────────────────┐
│ comment box      │ ──────────────► │ content.js            │ ◄────────────► │ background.js     │ ──► Anthropic / OpenAI / Gemini
│ (textarea or     │ ◄────────────── │  • finds the editor    │   log events   │  • random assign  │
│  contenteditable)│  insert text    │  • suggestion panel    │ ─────────────► │  • LLM calls      │ ──► Supabase (insert-only)
└──────────────────┘                 │  • tracks outcomes     │                │  • retry queue    │
                                     └───────────────────────┘                └──────────────────┘
        onboarding.html (consent) ─┘   options.html (settings, researcher tools) ─┘
                                                                                       analysis/analyze.py ◄── Supabase
```

## Experimental conditions

On consent, each participant gets a random UUID and is assigned uniformly at random (using
`crypto.getRandomValues`) to one arm. The assignment never changes for that participant.

| Condition | What the AI does | Prompt |
|---|---|---|
| `autocomplete` | Continues the writer's sentence in their voice (up to ~20 words). | `extension/prompts.js` |
| `perspective` | Suggests one sentence that acknowledges another viewpoint or adds nuance, without changing the writer's position. | `extension/prompts.js` |

Adding an arm means adding an entry to `PROMPTS`, its name to `CONFIG.CONDITIONS`, and to the
`check` constraint in `supabase/schema.sql`.

## What gets logged

Every suggestion has an ID that links its whole life cycle:

```
suggestion_shown ──► suggestion_accepted ──► suggestion_kept     (still verbatim when the writer left the box)
                 │                       └─► suggestion_edited   (changed or deleted; edit_similarity = share of its words kept)
                 ├─► suggestion_dismissed   (Dismiss button or Esc)
                 └─► suggestion_ignored     (kept typing, or left the box)
draft_ended  (one per drafting session, with the final text and counts)
```

A *drafting session* is one focus of one comment box. The draft text is captured at the
moment a suggestion is shown and when the writer leaves the box, so AI-written and
human-written text can be compared later.

## Setup (about 20 minutes)

### 1. Supabase
1. Create a free project at [supabase.com](https://supabase.com).
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and click **Run**.
3. Open **Project Settings → API** and copy the **Project URL** and the **anon / publishable** key.
4. Paste them into `extension/config.js`.

The anon key is safe inside the extension because Row Level Security lets it **insert only**:
nobody with the extension can read, change, or delete any data.

### 2. Load the extension
1. Go to `chrome://extensions` and switch on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `extension` folder.
3. The consent screen opens. Agree, then click **Open settings**.
4. Pick a provider, paste your own API key, **Save**, then **Test setup**. Both lines should say OK.
   Google Gemini has a free tier (key from aistudio.google.com, no card); Anthropic and OpenAI need prepaid credit.
   Gemini's free tier may use prompts to improve Google's products, so use a paid tier or a
   proxy before real participants' drafts go through it.

### 3. Try it
Open a Reddit thread, click the comment box, type a sentence, and pause. A suggestion appears
under the box. Insert it, edit it, or ignore it. Rows show up in Supabase under
**Table Editor → events**.

To pilot both arms yourself, use **Settings → Researcher tools → Re-enroll** to switch to a new
test participant in the other condition (marked `is_test = true`).

### 4. Analyze
```bash
cd analysis
pip install -r requirements.txt

python analyze.py --demo                         # synthetic data, to see the output
python analyze.py --participants participants.csv --events events.csv   # CSVs exported from Supabase
SUPABASE_URL=... SUPABASE_SERVICE_KEY=... python analyze.py --supabase  # pull directly (secret key, never in the extension)
```

The report covers:
1. **Adoption**: share of suggestions accepted, dismissed, and ignored in each arm; how often accepted text is kept verbatim versus edited; latency.
2. **Treatment effect**: difference in mean participant-level acceptance with a bootstrap 95% CI, Welch t-test and Mann-Whitney U. The participant, not the suggestion, is the unit of analysis, because that is what was randomized.
3. **Text**: share of each final draft that came from the AI, and wording diversity (distinct-2 on equal-size samples) of AI suggestions versus human drafts.

It also saves `results/summary_by_condition.csv` and `results/acceptance_by_condition.png`.

## Design decisions

- **Robust to site redesigns.** Instead of hard-coded CSS selectors, the content script reacts to
  any `textarea` or `contenteditable` editor that gets focus, found through
  `event.composedPath()` so it also works inside new Reddit's shadow DOM.
- **Inserting text the site will keep.** Reddit (Lexical) and X (Draft.js) keep their own editor
  state. Setting `.value` or `.innerText` directly looks fine and then disappears on submit, so
  text is inserted with `document.execCommand("insertText")`, which these editors handle as typing.
- **Secrets stay in the background worker.** The page never sees the API key; the content script
  only sends the draft and gets the suggestion back.
- **No silent data loss.** Failed uploads go to a local queue and are retried with the next event.
  Log writes are serialized so queued rows are never sent twice.
- **Stale suggestions are dropped.** Each request has a sequence number; if the writer kept
  typing, the late response is discarded instead of shown.
- **Isolated UI.** The suggestion panel lives in its own shadow root, so Reddit's and X's CSS
  can't break it and it can't break theirs.

## Known limitations and next steps

- **API keys.** Participants entering their own keys is fine for a prototype, not for a study with
  hundreds of paid participants. Next step: a Supabase Edge Function that holds one key, calls the
  LLM, and rate-limits per participant.
- **Edit detection** happens when the writer leaves the box. Edits made after coming back to the
  same comment later count as a new session.
- **Submission** isn't detected directly; `draft_ended` is the proxy. A platform-specific submit
  listener would separate "posted" from "abandoned" drafts.
- **Text analysis** is a starting point. For the paper: sentence embeddings to measure diversity of
  ideas, and classifiers for comment quality and civility as outcomes.
- **Consent text** is a placeholder for an IRB-approved form.

## Files

```
extension/
  manifest.json      MV3 manifest: permissions, content script, service worker
  config.js          Supabase URL/key, conditions, timing, default models
  prompts.js         One prompt per condition
  background.js      Assignment, LLM calls, Supabase logging with retry queue
  content.js         Editor detection, suggestion panel, outcome tracking
  onboarding.*       Consent screen (opens on install)
  options.*          Settings, withdrawal, researcher test tools
supabase/schema.sql  Tables, constraints, indexes, insert-only RLS
analysis/analyze.py  Condition comparison and text analysis
```

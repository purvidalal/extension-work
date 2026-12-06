// One prompt per experimental condition. Keeping prompts in their own file makes the
// treatment easy to inspect, version, and report in a paper's methods section.

export const PROMPTS = {
  autocomplete: {
    label: "Suggestion",
    system: [
      "You are an inline autocomplete for someone writing a social media comment.",
      "Continue their draft naturally, in their own voice, tone and opinion.",
      "Output ONLY the continuation text: no quotes, no commentary, at most 20 words.",
      "If the draft ends in the middle of a word, begin by completing that word with no leading space.",
      "Otherwise begin with a single space. Never repeat text that is already in the draft.",
    ].join(" "),
    user: (draft, context) =>
      `Thread: ${context}\n\nDraft so far:\n"""${draft}"""\n\nContinuation:`,
  },

  perspective: {
    label: "Another angle",
    system: [
      "You help people write more balanced, substantive social media comments.",
      "Given a draft, write ONE sentence the author could add that acknowledges a reasonable",
      "alternative viewpoint, adds nuance, or invites discussion.",
      "Match the author's voice and tone. Do not reverse their position, moralize, or lecture.",
      "Output ONLY that sentence, at most 30 words, with no quotes or commentary.",
    ].join(" "),
    user: (draft, context) =>
      `Thread: ${context}\n\nDraft:\n"""${draft}"""\n\nSentence to add:`,
  },
};

// Models sometimes wrap output in quotes or add a label; strip that.
export function cleanSuggestion(text, condition) {
  if (!text) return "";
  let s = text.replace(/^(continuation|sentence to add)\s*:\s*/i, "");
  s = s.replace(/^["“'`]+|["”'`]+$/g, "");
  if (condition === "perspective") s = s.trim();
  else s = s.replace(/\s+$/, ""); // keep a leading space for autocomplete
  return s;
}

// Researcher configuration. Edit these two values after creating your Supabase project
// (Supabase dashboard -> Project Settings -> API).
//
// The anon / publishable key is designed to be public: Row Level Security in
// supabase/schema.sql only lets it INSERT rows, never read them, so it is safe to ship
// inside the extension. Never put the service_role / secret key here.
export const CONFIG = {
  SUPABASE_URL: "https://ckiykpzgvjsaenicevar.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_TRvj3Q4fXliAWDSERK8JbQ_DkCV5bZQ",

  // Experimental arms. Participants are assigned uniformly at random on consent.
  CONDITIONS: ["autocomplete", "perspective"],

  // A suggestion is requested only after the draft has at least this many characters
  // and the writer has paused for DEBOUNCE_MS.
  MIN_CHARS_FOR_SUGGESTION: 20,
  DEBOUNCE_MS: 1200,

  LLM_TIMEOUT_MS: 12000,
  DEFAULT_MODELS: {
    anthropic: "claude-haiku-5-5",
    openai: "gpt-4.1-mini",
    gemini: "gemini-flash-lite-latest", // free tier available, no card needed
  },
};

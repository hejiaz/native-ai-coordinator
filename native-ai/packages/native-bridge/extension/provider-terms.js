// Terms are disclosure only, never a routing gate. Each clause is stated once.
export const TS_INCOMPATIBLE_OPENAI = {
  label: 'incompatible', clauseRef: 'OpenAI Terms of Use',
  personalUseRationale:
    "A single account-holder automating their own ChatGPT subscription for noncommercial use; the OpenAI " +
    "Terms of Use bar programmatic Output extraction on their face with no personal-use carve-out. Disclosed " +
    "as the account-holder's own-terms decision, never a claim of provider endorsement.",
};

export const TS_INCOMPATIBLE_ANTHROPIC = {
  label: 'incompatible', clauseRef: 'Anthropic Consumer Terms',
  personalUseRationale:
    "A single account-holder driving their own Claude consumer subscription; the Anthropic Consumer Terms " +
    "broadly bar automated/non-human access absent an API key (which the no-inference-API rule forbids) or " +
    "explicit permission. Disclosed, not disabled.",
};

export const TS_INCOMPATIBLE_COWORK = {
  label: 'incompatible', clauseRef: 'Anthropic Consumer Terms',
  personalUseRationale:
    "Cowork consumer UI is the highest-tension route: the Anthropic Consumer Terms' standalone ban on " +
    "automated/non-human access has only an API-key (no-inference-API-forbidden) or explicit-permission safe " +
    "harbor. Disclosed as highest-tension and left enabled for the informed account-holder, never presented " +
    "as provider-endorsed.",
};

export const TS_AMBIGUOUS_GEMINI = {
  label: 'ambiguous', clauseRef: 'Gemini terms (silent)',
  personalUseRationale:
    "The account-holder's own Gemini consumer plan; general terms constrain robots directives and bar " +
    "embedded OAuth, but third-party UI control and output collection are silent — silence is ambiguous, " +
    "never consent.",
};

export const TS_INCOMPATIBLE_GROK = {
  label: 'incompatible', clauseRef: 'xAI Acceptable Use Policy',
  personalUseRationale:
    "The account-holder's own Grok consumer plan; the xAI Acceptable Use Policy bars unauthorized automated " +
    "access and Output scraping. Disclosed as the account-holder's own-terms decision.",
};

export const TS_INCOMPATIBLE_KIMI = {
  label: 'incompatible', clauseRef: 'Kimi Terms of Service (effective 2026-11-05)',
  personalUseRationale:
    "The account-holder's own Kimi membership; the Kimi Terms of Service bar bots, scripts, and automated " +
    "workflows from accessing the service unless Kimi authorizes them in writing. Disclosed as the " +
    "account-holder's own-terms decision.",
};

export const TS_INCOMPATIBLE_GLM = {
  label: 'incompatible', clauseRef: 'Z.ai Terms of Service (updated 2026-04-14)',
  personalUseRationale:
    "The account-holder's own free GLM web account; the Z.ai Terms of Service bar access through unauthorized " +
    "third-party software, plugins, or add-ons. Disclosed as the account-holder's own-terms decision.",
};

export const TS_INCOMPATIBLE_DEEPSEEK = {
  label: 'incompatible', clauseRef: 'DeepSeek Terms of Use',
  personalUseRationale:
    "The account-holder's own DeepSeek app; DeepSeek's Terms of Use restrict automated capture/copying of " +
    "service content. Disclosed as the account-holder's own-terms decision.",
};

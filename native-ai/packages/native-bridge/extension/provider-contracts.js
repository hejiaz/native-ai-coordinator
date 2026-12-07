import {
  TS_INCOMPATIBLE_OPENAI,
  TS_INCOMPATIBLE_ANTHROPIC,
  TS_INCOMPATIBLE_COWORK,
  TS_AMBIGUOUS_GEMINI,
  TS_INCOMPATIBLE_GROK,
  TS_INCOMPATIBLE_KIMI,
  TS_INCOMPATIBLE_GLM,
  TS_INCOMPATIBLE_DEEPSEEK,
} from './provider-terms.js';

// Each provider's browser surface contract: the visible controls of its own page, read and driven by this extension.
// A contract holds selectors, mode vocabulary, and how a reply is known and finishes; never cookies, tokens, backend
// endpoints, or stealth. Selectors drift: an operation on a page that no longer fits its contract stops by name, never
// driven by guess. A runtime profile is resolved from a contract per browser profile and mode (see surface-contract.js).
// The app's provider manifest reads these same contracts, so there is one copy.

const OPENAI_CHAT = { id: 'openai-chat', label: 'ChatGPT Chat' };
const OPENAI_WORK = { id: 'openai-codex-work', label: 'Codex + Work' };
const ANTHROPIC_ACCOUNT = { id: 'anthropic', label: 'Claude' };
const GOOGLE_ACCOUNT = { id: 'google', label: 'Gemini' };
const XAI_ACCOUNT = { id: 'xai', label: 'Grok' };
const MOONSHOT_ACCOUNT = { id: 'moonshot', label: 'Kimi' };
const ZHIPU_ACCOUNT = { id: 'zhipu', label: 'GLM' };
const DEEPSEEK_ACCOUNT = { id: 'deepseek', label: 'DeepSeek' };

/**
 * A model menu whose entries (`item`, by default its menuitemradios) are read as the models the account is offered,
 * verified by `verify`'s text.
 */
function modelMenu(open, verify, options = {}) {
  const item = options.item ?? '[role="menuitemradio"]';
  return {
    source: 'text',
    selector: verify,
    ...(options.pattern ? { pattern: options.pattern } : {}),
    ...(options.firstText ? { firstText: true } : {}),
    prepare: [open],
    list: {
      selector: item, ...(options.name ? { name: options.name } : {}), ...(options.ignore ? { ignore: options.ignore } : {}),
      ...(options.view ? { view: options.view } : {}),
      ...(options.unavailable ? { unavailable: options.unavailable } : {}),
      checked: `${item}${options.checked ?? '[aria-checked="true"]'}`,
    },
  };
}

/** A page with one mode shows no mode control: it is always in that mode. */
const ONLY_MODE = { source: 'presence_map', absentValue: 'chat', markers: {} };

const named = (accessibleName) => ({ selector: 'button, [role="button"]', accessibleName });

const COMPOSER_MODE = '[role="group"][aria-label="Composer mode"]';
const DEEP_RESEARCH = '[app-mention-path="app://connector_openai_deep_research"]';
const NO_DEEP_RESEARCH = `body:not(:has(form ${DEEP_RESEARCH}))`;

const openai = {
  schemaVersion: 1,
  id: 'native-ai/openai/browser-extension@1',
  providerOrigin: 'https://chatgpt.com',
  newChatUrl: 'https://chatgpt.com/',
  identity: {
    // The profile button shows no name; the menu it opens leads with the account's display name (the workspace
    // switcher's first text; the plan comes after it), so a renamed account reads as another account until checked
    // again. No capture marks the name's own span by role, name or attribute (2026-10-14 and 2026-10-15 profile
    // menus), so the switcher is read by its first text, at whatever depth it is drawn. The
    // collapsed sidebar rail keeps a second, inert copy of the profile button, which the reveal selector excludes.
    // Signed out, the page draws no profile button and offers "Log in" buttons marked data-login-button in its chat
    // header and login banner (seen 2026-10-14 and 2026-10-15; no signed-in page holds one). In a window 757 px wide
    // the page draws no profile button (2026-11-23); a driven page lays out at the work area's width (background-tab),
    // so it draws the profile button whatever its window's width.
    account: {
      source: 'text',
      selector: '[data-testid="workspace-switcher-trigger"]',
      firstText: true,
      reveal: 'button[aria-label="Open profile menu"]:not([inert] *)',
      signedOut: 'button[data-login-button]',
    },
    // A first turn shows /c/local-chatgpt%3A<uuid> for about a second before the id.
    conversation: { source: 'location_path', prefix: '/c/', placeholderPrefix: 'local-chatgpt%3A' },
  },
  selection: {
    // Chat and Work are aria-pressed buttons in the composer's "Composer mode" group. Only a new chat shows the group,
    // so a conversation page does not show its mode. Deep research is a plugin of Chat, picked from the composer's "+"
    // menu: picked, it is a non-editable mention at the head of the composer, and Chat stays pressed.
    nativeMode: {
      source: 'presence_map',
      markers: {
        chat: { selector: `${NO_DEEP_RESEARCH} ${COMPOSER_MODE} button[aria-pressed="true"]`, accessibleName: 'Chat' },
        work: { selector: `${NO_DEEP_RESEARCH} ${COMPOSER_MODE} button[aria-pressed="true"]`, accessibleName: 'Work' },
        deep_research: `form div.ProseMirror ${DEEP_RESEARCH}`,
      },
      prepare: ['form button[aria-label="Add files and more"]'],
      options: {
        chat: { selector: `${COMPOSER_MODE} button[aria-pressed="false"]`, accessibleName: 'Chat' },
        work: { selector: `${COMPOSER_MODE} button[aria-pressed="false"]`, accessibleName: 'Work' },
        deep_research: {
          selector: 'button[data-plugin-impression-id="connector_openai_deep_research"]', accessibleName: 'Deep research',
        },
      },
      // The Deep research mention is the next message's alone: after a Deep research turn the composer shows none
      // (seen 2026-11-09), so each turn in its chat picks it again (seen 2026-11-17: a follow-up that did not went out
      // as a plain chat message).
      perMessage: ['deep_research'],
      // chatgpt.com opens a new chat in the mode the account chose last (seen 2026-11-27), and a page in Work draws a
      // "+" menu without Deep research (seen 2026-12-04): Chat is chosen first where the page shows another mode.
      within: { deep_research: 'chat' },
    },
    // The model button has shown the model as its first text, before its effort (2026-10-20), and has shown only an
    // effort, "Thinking effort" or "0.0 Medium" (2026-10-15 to 2026-10-28), whatever model is chosen; no capture marks
    // the model's own span by role, name or attribute, so the button is read by its first text, and a model it does not
    // show is verified by the menu's checked entry. Its menu's menuitemradios are the models (such as Latest, GPT-5.6
    // Sol and GPT-5.5). The menu's Power slider (0-5) maps to no effort id, so no effort is offered. The menu has opened
    // on a view of its own (2026-11-23): a "Select model" menuitem (data-model-picker-view-toggle) naming the chosen
    // model, and Power, the radios under aria-hidden until that toggle is pressed (`view`).
    model: modelMenu('button[aria-label="Select ChatGPT model"]', 'button[aria-label="Select ChatGPT model"]',
      { firstText: true, view: { selector: '[role="menuitem"]', accessibleName: 'Select model' } }),
  },
  controls: {
    // The composer is a ProseMirror textbox in the composer form, and Send (type submit) renders only once the
    // composer has text.
    composer: 'form div.ProseMirror[contenteditable="true"][role="textbox"]',
    submit: 'form button[type="submit"][aria-label="Send"]',
    // While a reply runs, the composer form shows a button labelled "Stop" in place of Send.
    busy: 'form button[aria-label="Stop"]',
    // Each user message is one [data-user-message-bubble], outside the reply; the page carries no
    // data-message-author-role.
    userTurn: '[data-user-message-bubble]',
    response: {
      selector: '[data-chatgpt-selection-message-id]',
      // This native turn state encloses the answer and its action footer; streaming pages keep it in_progress.
      finished: '[data-talvt-turn-state="complete"]',
      failed: { selector: '[role="status"]', accessibleName: 'This response couldn’t load' },
      // A code block draws its language label and its icon buttons in a bar the page leaves out of a copied reply.
      leftOut: '[data-code-block] > [data-markdown-copy="exclude"]',
      // A reply that wrote its deliverable as a document draws it as a card below a short note, with its own control
      // that downloads the file; a file the user sent shows as a card with none (seen 2026-12-02, Work).
      download: 'button[aria-label="Download file"]',
    },
    // Each exchange, the user's message and its reply, is drawn in one unit keyed by data-turn-key.
    turnUnit: { selector: '[data-turn-key]', key: 'data-turn-key' },
    // An attached file's card names it; its remove control, "Remove <name>", takes the pointer only while the card
    // is under it (seen 2026-12-05). A new chat may restore the last draft's files. Work's tool pills are "Remove
    // <tool>" buttons too, outside the attachments row.
    attachmentRemove: 'form [data-composer-attachments] button[aria-label^="Remove "]',
  },
  modes: {
    // It searches the web (`searchesWeb`): a reply cites the pages it read.
    chat: {
      metadata: {
        kind: 'chat', planner: true, searchesWeb: true, capacityPoolId: 'openai-chat', quotaPoolId: 'openai-chat', accountGroup: OPENAI_CHAT, label: 'openai/Chat',
        displayName: 'ChatGPT', termsStance: TS_INCOMPATIBLE_OPENAI, dataPath: 'reply',
      },
      runLength: 'short',
    },
    work: {
      metadata: {
        kind: 'work', capacityPoolId: 'openai-work', quotaPoolId: 'openai-codex-work', accountGroup: OPENAI_WORK, label: 'openai/Work', displayName: 'ChatGPT Work',
        termsStance: TS_INCOMPATIBLE_OPENAI, dataPath: 'reply',
      },
      runLength: 'short',
    },
    // Deep research runs for many minutes (about 10) before its report, within 30 minutes. Its turn's reply is a note
    // of a few seconds saying the research goes on; the report is drawn in the Deep research card's frame (`frame`),
    // of another origin, which the frame script reads (report-frame.js): the frame's first line (`status`) reads
    // "Research completed in" once the report is done (`done`), and the report is the card's document (`text`)
    // (seen 2026-10-28).
    deep_research: {
      metadata: {
        kind: 'deep_research', capacityPoolId: 'openai-research', quotaPoolId: 'openai-research', accountGroup: OPENAI_CHAT, label: 'openai/Research', displayName: 'ChatGPT Deep Research',
        termsStance: TS_INCOMPATIBLE_OPENAI, dataPath: 'reply',
      },
      runLength: 'long',
      report: {
        frame: 'iframe[title="Deep research"]', status: 'main', done: 'Research completed in',
        text: 'main div[role="button"]',
        // The native app's own surface holds its loading placeholder and then its frame (seen 2026-11-09).
        surface: '[data-mcp-app-inline-surface="standalone"]',
        // The card's Export menu; its PDF keeps the report's sources, which its Markdown export drops
        // (seen 2026-10-28).
        export: { menu: 'button[aria-label="Export"]', item: '[role="menu"] > button', name: 'Export to PDF' },
      },
    },
  },
};

const anthropic = {
  schemaVersion: 1,
  id: 'native-ai/anthropic/browser-extension@1',
  providerOrigin: 'https://claude.ai',
  newChatUrl: 'https://claude.ai/new',
  identity: {
    // The user menu button names the account, its only rendered account marker, so a renamed account reads as another
    // account until checked again: by an avatar labelled with the display name (2026-10-20 captures), or, unlabelled,
    // as its first text, after an initial under aria-hidden and before the plan (2026-12-03). Signed out, the new-chat
    // page goes to claude.ai/login, which offers Google's sign-in (seen 2026-10-14 and 2026-10-15).
    account: {
      source: 'name', selector: 'button[data-testid="user-menu-button"]',
      signedOut: 'button[data-testid="login-with-google"]',
    },
    // A Cowork chat opens at /chat/<id>.
    conversation: { source: 'location_path', prefix: '/chat/' },
  },
  selection: {
    // The composer is Cowork; Research is a tool turned on from its "+" menu (a menuitemcheckbox), and while on the
    // composer shows a "Research mode" button.
    nativeMode: {
      source: 'presence_map',
      absentValue: 'cowork',
      markers: { research: 'button[aria-label*="Research mode"]' },
      prepare: ['button[aria-label*="Add files, connectors, and more"]'],
      options: { research: { selector: '[role="menuitemcheckbox"]', accessibleName: 'Research' } },
      // Research lasts one page session, not the conversation: a reloaded Research conversation shows no "Research
      // mode" button (seen 2026-11-29), so each turn in its chat turns it on again.
      perMessage: ['research'],
    },
    // The model button's label is "Model: <model> <effort>", with efforts Low, Medium, High, Extra, and Max; those
    // efforts map to no effort id, so no effort is offered.
    model: modelMenu('[data-testid="model-selector-dropdown"]', '[data-testid="model-selector-dropdown"]', {
      pattern: '^Model: (.+) (?:Low|Medium|High|Extra|Max)$',
    }),
  },
  controls: {
    // claude.ai renders Send just in time once the composer has text. While a reply runs, the composer shows a Stop
    // button in its place.
    composer: 'div[contenteditable="true"]',
    submit: '[aria-label="Send message"]',
    busy: '[data-testid="chat-input-stop"]',
    // Each user message is one [data-testid="user-message"], outside the reply.
    userTurn: '[data-testid="user-message"]',
    // A reply is a transcript row whose role mark is assistant: on the row itself, or, as drawn since 2026-12-03, on an
    // article inside it. Its text is the .standard-markdown inside it; the message's own text adds an accessibility
    // summary, a thinking line, and a timestamp. A reply that runs a tool between its text blocks is still one reply.
    response: {
      selector: '[data-testid="transcript-row"]:is([data-perf-row="assistant"], :has([data-perf-row="assistant"]))',
      text: '.standard-markdown',
      finished: '[data-testid="message-actions"]',
      // A code block is a group holding its copy button and its language label beside the code's own box.
      leftOut: '[role="group"]:has(> * > .code-block__code) > :not(:has(.code-block__code))',
    },
    // Each message is a transcript row numbered by its place in the chat (data-index). A long chat draws only its last
    // rows, so the rows a turn follows are found by their index, never by how many are drawn.
    turnUnit: { selector: '[data-testid="transcript-row"]', key: 'data-index' },
    // An attached file's card in the composer's attachment row, its remove control marked and named "Remove <name>"
    // (seen 2026-12-05), by either mark.
    attachmentRemove: '[data-cds-attachment-remove], [data-cds-attachment] button[aria-label^="Remove "]',
  },
  modes: {
    cowork: {
      metadata: {
        kind: 'chat', planner: true, capacityPoolId: 'anthropic-cowork', quotaPoolId: 'anthropic-cowork', accountGroup: ANTHROPIC_ACCOUNT, label: 'anthropic/Cowork',
        displayName: 'Claude Cowork', termsStance: TS_INCOMPATIBLE_COWORK, dataPath: 'reply',
      },
      runLength: 'short',
    },
    // Research is a tool on the Cowork composer and draws on the same usage.
    research: {
      document: {
        open: '[data-testid="artifact-card-open"]',
        panel: '[role="region"][aria-label^="Artifact panel: "]',
        openNamePrefix: 'View ',
        panelNamePrefix: 'Artifact panel: ',
      },
      metadata: {
        kind: 'deep_research', capacityPoolId: 'anthropic-cowork', quotaPoolId: 'anthropic-cowork', accountGroup: ANTHROPIC_ACCOUNT, label: 'anthropic/Research', displayName: 'Claude Research',
        termsStance: TS_INCOMPATIBLE_ANTHROPIC, dataPath: 'reply',
      },
      runLength: 'short',
    },
  },
};

const google = {
  schemaVersion: 1,
  id: 'native-ai/google/browser-extension@1',
  providerOrigin: 'https://gemini.google.com',
  newChatUrl: 'https://gemini.google.com/app',
  identity: {
    // Two links carry "Google Account"; the account-menu one ends "(<email>)". Signed out, the top bar and the
    // sidebar's footer hold sign-in buttons in place of the account (seen 2026-10-14).
    account: {
      selector: 'a[gem-open-account-menu]', attribute: 'aria-label', pattern: '\\(([^()\\s]+@[^()\\s]+)\\)$',
      signedOut: '.signed-out-buttons, .mavatar-signed-out-buttons',
    },
    conversation: { source: 'location_path', prefix: '/app/' },
  },
  selection: {
    // A session's model is chosen before its mode: Deep Research has been seen listed with a Neon-tier model selected,
    // and no kept record shows whether it is listed beside any other model. So each mode is chosen on a page whose menu
    // lists what a new chat's lists: a check reads that menu as the models of chat and Deep Research alike, and every
    // model it lists is offered to Deep Research (no model is required here). A Deep Research session whose model the
    // tool is not listed beside fails where its mode is chosen; a surface pinned to a model the menu no longer lists
    // fails as model_gone.
    order: ['model', 'nativeMode', 'effort'],
    // Deep Research is a composer tool (menuitemcheckbox) behind "Upload & tools" then "More tools", recorded both as a
    // button and as a menuitem opening a submenu (which opened on ArrowRight, 2026-11-20): one control by its name, and
    // how its menu opens is the page's to show (see openMenu). Choosing its option closes the menu, and the composer
    // then shows a "Deselect Deep research" button.
    // Plain chat needs no tool.
    nativeMode: {
      source: 'presence_map',
      absentValue: 'chat',
      markers: { deep_research: 'button[aria-label*="Deselect Deep research"]' },
      prepare: ['button[aria-label*="Upload & tools"]',
        { selector: 'button, [role="menuitem"]', accessibleName: 'More tools' }],
      options: { deep_research: { selector: '[role="menuitemcheckbox"]', accessibleName: 'Deep research' } },
    },
    // Gemini's model is a "mode picker" button listing radios, each model carrying a hex data-mode-id and showing a
    // category label, then the model name ("Everyday help", "4 Hydrogen"); an entry whose mode id starts upsell_ is
    // an upgrade offer (2026-11-18 capture: Auto, Everyday help / 4 Hydrogen, Deeper analysis / 4 Neon,
    // Code & complex work / 4 Carbon). The category is a span and the name the div drawn right after it, in the
    // entry's label block; a badge ("New") is a block of its own beside it, an icon another (2026-11-17 capture). No
    // capture marks the name by role, name or attribute, so it is read as the div right after a span, at whatever depth
    // the entry draws its label block.
    // "Thinking level" is an effort control listed beside them: a menuitem opening a submenu of Low, Medium and High.
    // Those levels map to no effort id, so no effort is offered. The picker names the chosen model without its version
    // ("currently Neon" for the listed "4 Neon").
    model: modelMenu('button[aria-label*="mode picker"]', 'button[aria-label*="mode picker"]', {
      pattern: '^Open mode picker, currently (.+)$',
      item: '[role="menuitemradio"][data-mode-id]:not([data-mode-id^="upsell_"])',
      name: 'span + div',
    }),
  },
  controls: {
    // Its Quill editor ignores text set on its element, so the turn is written as typed text.
    composer: 'rich-textarea .ql-editor',
    // The composer's buttons name the send control "Send message", and, while a reply runs, a Stop control "Stop …".
    submit: 'button[aria-label="Send message"]',
    busy: 'button[aria-label^="Stop "]',
    // Each user message is one <user-query>; its text is in textContent even where the page has not laid it out.
    userTurn: 'user-query',
    // A reply is a model response's message content. Deep Research draws its report in a message content of its own,
    // in a panel beside the chat, which is no chat reply (see the mode's run).
    response: {
      selector: 'model-response message-content', finished: 'message-actions[footer]',
      // A code block's decoration holds its language label and its download and copy buttons. A chip of the sources or
      // files a reply drew on is drawn at a paragraph's end, in a sources carousel, naming the first and counting the
      // rest ("plan-alder.md", "+ 3", seen 2026-12-03 with four attached files), and is no reply text.
      leftOut: 'code-block .code-block-decoration, sources-carousel-inline',
    },
    // Each exchange, the user's message and its reply, is drawn in one conversation container keyed by its id. A
    // message still being sent is drawn before its container has one.
    turnUnit: { selector: '.conversation-container[id]', key: 'id' },
    // An attached file's chip, its close control ("close <stem>") taking the pointer only while the chip is under it
    // (seen 2026-12-05), by its element's name or its button's.
    attachmentRemove: 'uploader-file-preview button[aria-label^="close "], .gem-attachment-close-button button',
    // The account's chats, newest first, each keyed c_<id>, its page /app/<id>; listed while the sidebar is closed,
    // without titles (read 2026-12-04). A turn its page took back once shown was answered in a chat listed so.
    recentChat: {
      selector: 'conversations-list[data-test-id="all-conversations"] gem-nav-list-item[data-test-id="conversation"]',
      key: 'data-conversation-id', idPrefix: 'c_', path: '/app/',
    },
  },
  modes: {
    chat: {
      metadata: {
        kind: 'chat', planner: true, capacityPoolId: 'google-chat', quotaPoolId: 'google-chat', accountGroup: GOOGLE_ACCOUNT, label: 'google/Conversational', displayName: 'Gemini',
        termsStance: TS_AMBIGUOUS_GEMINI, dataPath: 'reply',
      },
      runLength: 'short',
    },
    deep_research: {
      metadata: {
        kind: 'deep_research', capacityPoolId: 'google-research', quotaPoolId: 'google-research', accountGroup: GOOGLE_ACCOUNT, label: 'google/Research', displayName: 'Gemini Deep Research',
        termsStance: TS_AMBIGUOUS_GEMINI, dataPath: 'reply',
        // Seen in the owner's runs: a report taking over an hour, and a run that never finished.
        expectation: 'Often slow, and sometimes stalls: a report can take an hour or more, or never arrive.',
      },
      runLength: 'long',
      // It answers a turn with an editable research plan and starts only once its start button is pressed, which then
      // shows disabled. Pressed, the button posts "Start research" as a user message, and the run answers it with a
      // note holding the run's status card (`card`, which shows `done` once the run ended), and draws its report in the
      // Deep Research panel beside the chat (`panel`), the one message content the panel holds (`report`, seen on one
      // run). A finished run's panel can be closed (a page loaded again after the run ended), and the card opens it
      // (`open`; Google's help: "When your report is ready, click Open"). The card holds no button, link or
      // control named Open, only an icon, the report's title and the time the run ended, and with its panel open it
      // shows `selected`: the card itself is pressed, so a handler on it or on its chip takes the press. It has no
      // accessible name of its own to match.
      confirmAfterSubmit: [named('Start research'), named('Start now'), named('Begin research'), named('Confirm & start')],
      run: {
        card: 'immersive-entry-chip gem-processing-card', done: '.completed', open: 'gem-processing-card',
        panel: 'deep-research-immersive-panel', report: 'message-content',
        // The report cites by footnotes: each a superscript holding no text (`marker`), numbered by its
        // data-turn-source-index (`number`), which counts from 1 the sources the panel lists below the report as used
        // in it (`source`, each an entry of the list, titled by its `title`); on the pages seen, a cited sentence names
        // the source at that place in the list. A file sent with the run is a source too, the first one cited
        // (2026-12-01), so an entry is counted whether or not it holds a link.
        citations: {
          marker: 'source-footnote sup[data-turn-source-index]', number: 'data-turn-source-index',
          source: '.used-sources > *', title: '[data-test-id="sub-title"]',
        },
      },
      // A chat takes one research run: a second turn there starts, replaces or interrupts it, so no next turn is
      // claimed.
      oneTurn: true,
    },
  },
};

const xai = {
  schemaVersion: 1,
  id: 'native-ai/xai/browser-extension@1',
  providerOrigin: 'https://grok.com',
  newChatUrl: 'https://grok.com/',
  identity: {
    // Only the avatar names the user, as assets.grok.com/users/<user UUID>/….
    account: {
      selector: 'img[src^="https://assets.grok.com/users/"]', attribute: 'src',
      pattern: '^https://assets\\.grok\\.com/users/([0-9a-f-]{36})/', opaque: true,
    },
    conversation: { source: 'location_path', prefix: '/c/' },
  },
  selection: {
    // The composer offers no tool chips (Grok searches on its own).
    nativeMode: ONLY_MODE,
    // Its model menu lists Fast, Build, Auto, Expert, and Heavy: as radios in the 2026-10 captures, as checkboxes on
    // 2026-11-17. Build is Grok Build, a separate surface. An entry the account's plan cannot pick says "Requires
    // SuperGrok": in a screen-reader note in the 2026-10 radio menu, as visible text in the 2026-12-03 checkbox menu;
    // such an entry is no model this account is offered. Its button is labelled "Model: <model>".
    model: modelMenu('button[aria-label^="Model: "]', 'button[aria-label^="Model: "]', {
      pattern: '^Model: (.+)$', ignore: ['Build'], unavailable: 'Requires SuperGrok',
      item: ':is([role="menuitemradio"], [role="menuitemcheckbox"])',
    }),
  },
  controls: {
    composer: '[contenteditable="true"]',
    submit: 'button[type="submit"]',
    // While a reply runs, the composer shows a button labelled "Stop …".
    busy: 'button[aria-label^="Stop "]',
    // The native row marks user messages explicitly. An assistant article and its terminal actions share the
    // response-id wrapper; alignment and generated layout classes do not identify either role.
    userTurn: '[data-user-message-row]',
    response: {
      // The answer: in .response-content-markdown (replies read so through 2026-11-29), or in [data-response-markdown]
      // with no such class (a finished reply read on 2026-12-01). Which layout an account is served is Grok's, so
      // either is read.
      // A turn the account's plan has no usage left for draws, in place of the answer, its usage-limit notice ("Free
      // tier limit reached", seen 2026-12-04) as the response element's only child, with no busy control.
      selector: '[id^="response-"]:has(> :is([data-testid="assistant-message"], [data-testid="usage-limit-notice"]))',
      text: ':is(.response-content-markdown, [data-response-markdown])',
      // The native action footer exists empty while streaming. Its buttons follow the answer when the reply ends.
      finished: '[data-testid="response-footer-actions"] button',
      // A code block's bar above the code holds its language label and its buttons, the copy button's labels Copy and
      // Copied.
      leftOut: '[data-code-card] > :not(pre)',
      limited: '[data-testid="usage-limit-notice"]',
    },
    // Each message is drawn in a row keyed "gateway:<id>".
    turnUnit: { selector: '[data-plane-row^="gateway:"]', key: 'data-plane-row' },
    // An attached file's card in the Attachments region, its remove control named "Remove <name>" (seen 2026-12-05).
    attachmentRemove: '[data-attachment] button[aria-label^="Remove "], [aria-label="Attachments"] button[aria-label^="Remove "]',
  },
  modes: {
    // It searches the web (`searchesWeb`): a reply cites the pages it read, under a sources chip.
    chat: {
      metadata: {
        kind: 'chat', planner: true, searchesWeb: true, capacityPoolId: 'xai-chat', quotaPoolId: 'xai-chat', accountGroup: XAI_ACCOUNT, label: 'xai/Grok', displayName: 'Grok',
        termsStance: TS_INCOMPATIBLE_GROK, dataPath: 'reply',
      },
      runLength: 'short',
    },
  },
};

// The selector matches each whole reply once, `text` its answer, `finished` its native terminal actions, and
// `leftOut` what it draws that is no part of its text (the header each code block in it is drawn under).
const reply = (selector, text, finished, leftOut) => ({ selector, text, finished, leftOut });

const moonshot = {
  schemaVersion: 1,
  id: 'native-ai/moonshot/browser-extension@1',
  providerOrigin: 'https://www.kimi.ai',
  newChatUrl: 'https://www.kimi.ai/',
  identity: {
    // The sidebar's profile button shows the display name beside the avatar, so a renamed account reads as another
    // until checked again. Signed out, the user area is itself a login button whose .user-name reads "Log in" (seen
    // 2026-10-14); signed in, it is a div holding the profile button.
    account: {
      source: 'text', selector: '[data-testid="sidebar-user-menu-trigger"] .user-name',
      signedOut: 'button.user-info-container',
    },
    // A first turn shows /chat/<another id> until its reply begins, then the chat's final id, a hex UUID.
    conversation: {
      source: 'location_path', prefix: '/chat/',
      idPattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    },
  },
  selection: {
    nativeMode: ONLY_MODE,
    // The composer's model button shows the model's .name and its effort. Its menu lists each model as a
    // model-option radio, its .name above a description, then "More models", which opens a submenu (K3 on
    // 2026-11-17) and names its model meanwhile ("More models: K3"); that button is read as the entry naming it, and
    // K3 is chosen by pressing it and then K3 in the submenu it opens.
    model: modelMenu('[data-testid="model-select-trigger"]', '[data-testid="model-select-trigger"] .name', {
      item: ':is([data-testid="model-option"], [data-testid="model-more-trigger"])',
      name: '.name, .more-models-name, .kimi-menu-item__label',
    }),
  },
  controls: {
    composer: '.chat-input-editor',
    submit: '.send-button-container',
    // The native send control takes this class while a reply streams (seen 2026-10-22).
    busy: '.send-button-container.loading',
    // Kimi's capacity refusal, a dialog over the page that leaves the turn's draft in the composer (seen 2026-10-29,
    // and after Kimi drew the turn, 2026-12-05).
    limited: {
      selector: '[data-testid="confirm-dialog"] .body',
      accessibleName: 'Too many people are chatting with Kimi; a subscription will grant you priority access.',
    },
    // Each user message is one .chat-content-item-user. A reply holds a thinking block and then the answer, each a
    // .markdown-container with a .markdown inside, so a bare [class*="markdown"] would match four elements per reply
    // and could read the thinking as the answer.
    userTurn: '.chat-content-item-user',
    // A code block's header holds its language label and its copy button, whose tooltip reads Copy.
    response: reply(
      '.chat-content-item-assistant', '.markdown-container:not(.thinking-container .markdown-container)',
      '.segment-assistant-actions', '.segment-code-header',
    ),
    // Each message is keyed by data-archer-id; a user message only once its reply begins.
    turnUnit: { selector: '[data-archer-id]', key: 'data-archer-id' },
    // An attached file is a card above the editor naming it by its stem; a card whose upload failed takes the class
    // error and reads "Upload failed" (seen 2026-11-30).
    attachmentFailed: '.file-card-container.error',
    // Each card's remove control (seen 2026-11-30), drawn only under the pointer; a new chat restores the last
    // draft's cards (seen 2026-12-05).
    attachmentRemove: '.file-card-delete',
  },
  modes: {
    // Its help page lists built-in web search in the chat.
    chat: {
      metadata: {
        kind: 'chat', planner: true, searchesWeb: true, capacityPoolId: 'moonshot-chat', quotaPoolId: 'moonshot-chat', accountGroup: MOONSHOT_ACCOUNT, label: 'moonshot/Kimi',
        displayName: 'Kimi', termsStance: TS_INCOMPATIBLE_KIMI, dataPath: 'reply',
      },
      runLength: 'short',
    },
  },
};

const zhipu = {
  schemaVersion: 1,
  id: 'native-ai/zhipu/browser-extension@1',
  providerOrigin: 'https://chat.z.ai',
  newChatUrl: 'https://chat.z.ai/',
  identity: {
    // GLM exposes no account id outside its session token, so the Google profile-photo id
    // stands in (its first 64 characters; the full id runs past 1,000). It exists only for Google sign-in and changes
    // with the photo; either way the read fails closed.
    account: {
      selector: 'img[alt="User profile"]', attribute: 'src',
      pattern: '^https://lh3\\.googleusercontent\\.com/a-?/([A-Za-z0-9_-]{16,64})', opaque: true,
    },
    conversation: { source: 'location_path', prefix: '/c/' },
  },
  // GLM's page shows no Agent mode (seen 2026-10-18), so GLM offers its chat alone.
  selection: {
    nativeMode: ONLY_MODE,
    // The "Select a model" button shows the model's name first, then an icon, marked by no role, name or attribute of
    // its own, so it is read by its first text. Its menu's entries are buttons all labelled "model-item", each named
    // by its text and the chosen one marked data-selected (2026-11-17).
    model: modelMenu('button[aria-label="Select a model"]', 'button[aria-label="Select a model"]', {
      item: 'button[aria-label="model-item"]', name: 'span', checked: '[data-selected="true"]', firstText: true,
    }),
  },
  controls: {
    composer: '#chat-input',
    submit: 'button[type="submit"].sendMessageButton',
    // While a reply runs, the composer shows a Stop control: a div labelled "Stop", not a button.
    busy: '[aria-label="Stop"]',
    // Each user message is one .user-message, and it renders in .markdown-prose too. The reply's text is the
    // .markdown-prose inside .chat-assistant, less the thinking chain it begins with (as Kimi's thinking block is left
    // out), so each of its other blocks is a part; a bare [class*="markdown"] would match the user's message and the
    // reply's wrapper as well. The chain's header holds its Thought Process button; expanded, the chain draws its
    // reasoning as the next block, holding a .thinking-block (seen 2026-11-03). A reply GLM ended without an answer
    // holds a line and a red error box instead, with its copy and regenerate controls shown.
    userTurn: '.user-message',
    response: {
      // A code block draws its language label and its copy button before the code's editor.
      ...reply('.chat-assistant',
        '.chat-assistant .markdown-prose > :not(.thinking-chain-container):not(:has(.thinking-block))',
        '.regenerate-response-button', ':has(> [class*="language-"]) > :has(~ [class*="language-"])'),
      failed: '[class~="bg-red-600/10"]',
    },
    // Each user's own id and the nearest id containing an assistant reply key messages. Nested tooltip ids do not.
    turnUnit: { selector: '.user-message[id], [id]:has(.chat-assistant)', key: 'id' },
    // An attached file's card, its remove control named "Remove file" and hidden until the card is under the pointer
    // (seen 2026-12-05).
    attachmentRemove: 'button[aria-label="Remove file"]',
  },
  modes: {
    chat: {
      metadata: {
        kind: 'chat', planner: true, capacityPoolId: 'zhipu-chat', quotaPoolId: 'zhipu-chat', accountGroup: ZHIPU_ACCOUNT, label: 'zhipu/GLM', displayName: 'GLM',
        termsStance: TS_INCOMPATIBLE_GLM, dataPath: 'reply',
      },
      runLength: 'short',
    },
  },
};

const deepseek = {
  schemaVersion: 1,
  id: 'native-ai/deepseek/browser-extension@1',
  providerOrigin: 'https://chat.deepseek.com',
  newChatUrl: 'https://chat.deepseek.com/',
  identity: {
    // No name or email is shown, even in the avatar menu; the sidebar avatar's address,
    // static.deepseek.com/user-avatar/<24-character id>, is the only rendered account marker. If that image is a stock
    // avatar shared by several accounts, they read as one; a changed avatar reads as a different account. Signed out,
    // the page goes to its sign-in page, which asks for a password (seen 2026-10-14); a bot-check page (seen
    // 2026-10-15) asks for none, so it is unread.
    account: {
      selector: 'img[src^="https://static.deepseek.com/user-avatar/"]', attribute: 'src',
      pattern: '^https://static\\.deepseek\\.com/user-avatar/([A-Za-z0-9_-]{16,64})', opaque: true,
      signedOut: 'input[type="password"]',
    },
    conversation: { source: 'location_path', prefix: '/a/chat/s/' },
  },
  selection: {
    // Search and DeepThink are unlabelled aria-pressed toggles beside the composer, known by their text; pressing
    // Search again returns to chat. There is no model menu, and DeepThink is not offered. Search stays as last chosen
    // in any chat, a new or an existing one, so a bound chat sets it again before each use.
    nativeMode: {
      source: 'presence_map',
      absentValue: 'chat',
      scope: 'account',
      markers: { search: { selector: '[aria-pressed="true"]', accessibleName: 'Search' } },
      options: {
        search: { selector: '[aria-pressed="false"]', accessibleName: 'Search' },
        chat: { selector: '[aria-pressed="true"]', accessibleName: 'Search' },
      },
    },
  },
  controls: {
    composer: 'textarea',
    // Send is the composer's one filled circle, a div[role=button] after the file input; it shows disabled by class
    // only, and the page enables it once the composer holds text.
    submit: '[role="button"].ds-button--primary.ds-button--filled.ds-button--circle',
    busy: null,
    // A reply holds its thinking steps as .ds-markdown blocks, then one .ds-assistant-message-main-content of
    // paragraphs and citations; a bare [class*="markdown"] would read only the reply's last paragraph or citation.
    // Every user message, however short, is collapsible text, and no reply is; a reply shows a status before its
    // first markdown, so "no markdown" alone would match a reply too.
    userTurn: '.ds-message:has(.ds-collapsible-text):not(:has(.ds-markdown))',
    // A code block's banner holds its language label and its Copy and Download buttons.
    response: { ...reply('.ds-message:has(.ds-assistant-message-main-content)', '.ds-assistant-message-main-content',
      '[role="button"].ds-button--iconLabelTertiary', '.md-code-block-banner-wrap'),
    incomplete: { selector: '[role="button"].ds-button--outlinedNeutral', accessibleName: 'Continue' } },
    // The transcript is a .ds-virtual-list, which draws its messages only while the page paints, each in a list item
    // keyed by data-virtual-list-item-key.
    turnUnit: { selector: '[data-virtual-list-item-key]', key: 'data-virtual-list-item-key' },
    // An attached file's card (focusable, its classes hashed), its remove control the focusable icon inside it, named
    // nothing (seen 2026-12-05); the sidebar's icon controls sit in no such card.
    attachmentRemove: 'div[tabindex="0"] > div > div[tabindex="0"]:has(> .ds-icon)',
  },
  modes: {
    chat: {
      metadata: {
        kind: 'chat', planner: true, capacityPoolId: 'deepseek-chat', quotaPoolId: 'deepseek-chat', accountGroup: DEEPSEEK_ACCOUNT, label: 'deepseek/DeepSeek', displayName: 'DeepSeek',
        termsStance: TS_INCOMPATIBLE_DEEPSEEK, dataPath: 'reply',
      },
      runLength: 'short',
    },
    // With Search off the chat has declined a turn that needs the web, saying it has no web access, so only Search
    // is marked as searching the web.
    search: {
      metadata: {
        kind: 'chat', searchesWeb: true, capacityPoolId: 'deepseek-chat', quotaPoolId: 'deepseek-chat', accountGroup: DEEPSEEK_ACCOUNT, label: 'deepseek/Search',
        displayName: 'DeepSeek Search', termsStance: TS_INCOMPATIBLE_DEEPSEEK, dataPath: 'reply',
      },
      runLength: 'short',
    },
  },
};

/** Every provider with a browser surface, and its contract. */
export const PROVIDER_CONTRACTS = Object.freeze(Object.entries({ openai, anthropic, google, xai, moonshot, zhipu, deepseek })
  .map(([providerId, contract]) => Object.freeze({ providerId, contract })));

/** The contract of the provider whose exact origin is `origin`, or undefined where this build has none. */
export function contractAt(origin) {
  return PROVIDER_CONTRACTS.find(({ contract }) => contract.providerOrigin === origin)?.contract;
}

# Supported products

Every route below drives a product you are already signed in to, using that product's own client or web UI.
Nothing here calls a model API.

What is supported today follows the author's own subscriptions: these are the products and modes the author uses
and could build and test against real accounts. Other vendors' agents, coding tools and research modes fit the same
design, and adding them is the most useful contribution there is (see [Not built yet](#not-built-yet)).

## Official command-line clients

| Product | Adapter | Workspace access | Notes |
|---|---|---|---|
| Claude Code (Anthropic) | `claude -p` with JSON output | works directly in the workspace folder, starting in the subfolder a task names, if any | Uses your subscriber sign-in and loads your user, project, and local settings (hooks, MCP servers, instructions) as `claude` would. Runs every turn in Claude Code's `auto` permission mode, and does not run a client that lacks it. A planner's turn is asked not to write, edit or create any file, is given no pre-approved edit, and is denied the built-in tools that write files; a worker's may edit in the task folders. Otherwise refuses a turn only when a settings file would switch billing off your subscription; see the security note in access-posture.md. |
| Codex (OpenAI) | `codex exec` with JSON output (app-server usage windows) | works directly in the workspace folder, starting in the subfolder a task names, if any | The connection is bound to the ChatGPT account email that the Codex app-server reports for its `account/read` control request (sent with token refresh off; no credential file is read). A turn runs only while that request still reports the same email on a ChatGPT sign-in; an API-key sign-in, a signed-out client, or a different email is refused. Connecting while signed out leaves the connection unbound; sign in, then reconnect. Usage windows are read on the same app-server process, right after that request reports the bound email, so the usage always belongs to the checked account. The `codex` found on your login shell's PATH or in a standard install folder is used first; the copy bundled with the ChatGPT desktop app on macOS is used only when no other is installed. A different path can be configured per connection. |
| Antigravity (Google, macOS) | Official `agy -p` with streamed JSON | works directly in the workspace folder, starting in the subfolder a task names, if any | Tested with 1.5.15. Uses native login, verifies the exact account and Google AI Pro/Ultra tier, rejects API/ADC/Cloud billing selectors, and disables credit overages for the session. Keeps native permission rules and refuses an always-proceed permission preset. Resumes only the exact conversation ID. Worker and read-only planner support; planner uses native plan mode, structured decisions and exact conversation resume. The existing incompatible terms disclosure remains visible. |

## Browser routes

Browser routes are peers of the command-line clients and reach the general-work, research, and chat modes that
no official CLI offers. They use a Manifest V3 extension plus a native-messaging host. Each action is bound to
an exact origin, browser profile, signed-in account, and conversation — never "the active tab". The extension
never reads cookies or tokens.

| Provider | Modes | Can plan | Result |
|---|---|---|---|
| OpenAI | ChatGPT, ChatGPT Work, ChatGPT Deep Research | ChatGPT | reply, or the document a reply wrote (as Work does); Deep Research also supplies its own PDF export |
| Anthropic | Claude Cowork (the claude.ai composer), Claude Research | Claude Cowork | reply; for Research, the report document |
| Google | Gemini, Gemini Deep Research | Gemini | reply; for Deep Research, the report with its footnotes and sources |
| xAI | Grok | Grok | reply |
| Moonshot | Kimi | Kimi | reply |
| Zhipu | GLM | GLM | reply |
| DeepSeek | DeepSeek, DeepSeek Search | DeepSeek | reply |

A browser session receives its brief in the message, with its input files attached to it, and returns its deliverable
in the reply (for Claude Research, in the report document beside it). It is collected whole and saved as that
session's file in the workspace. Working directly in the workspace folder belongs to the official clients.

Vendor web UIs change without notice, so browser routes are the most likely to break.

## Not built yet

These products fit the design but have no route yet, mostly because the author does not hold the plan to build and
test one. Contributions are welcome. The right-hand column is what a route still needs; for the first five, the app's
**Accounts** page notes the same gap.

| Product | What a route still needs |
|---|---|
| Grok Build | A check of which account a run uses, and that it is billed to the subscription rather than an API key. |
| Kimi Code | A check of which account a run uses, and that it is billed to the subscription rather than an API key. |
| Kimi Work | A way to recover a Kimi Work task after an interruption, and a definition of what the app would drive there. |
| Kimi on www.kimi.com | Its own browser route: it is a separate site with its own sign-in, and today's Kimi route covers www.kimi.ai. |
| Gemini Spark | A way to identify a Spark thread exactly, tell when it has finished, cancel it and reopen it. |
| GLM agent mode | A page contract for the mode on GLM's own page, signed in with your account. |
| Other modes of Grok, Kimi, GLM and DeepSeek, such as research or agent modes | A page contract for the mode, like the ones the chat modes have. |

As for every product, a new route records how the product's terms treat personal automation, and the app shows it
during setup ([CONTRIBUTING.md](../CONTRIBUTING.md#add-a-new-vendor)).

## Adding a product

Products are declared in one manifest
(`native-ai/packages/endpoint/src/providers/manifest.ts`). Every surface must declare a capacity pool, a
terms stance, and either a browser profile/origin, an official-client configuration, or an explicit reason it
is unsupported; the manifest refuses to load otherwise. Core scheduling never branches on a provider name, so
a new adapter needs no coordinator changes.

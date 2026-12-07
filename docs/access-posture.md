# Access posture: your accounts, your responsibility

This is not legal advice, and nothing here says any provider permits a particular access method.

## What the tool does and does not do

The coordinator automates **one account-holder's own accounts** for that person's own noncommercial use. It drives the providers' own products — official command-line clients where they exist,
and the visible browser UI where they do not — and moves results between them through ordinary local files.

It is deliberately **not** a subscription-to-API proxy. The high-risk pattern this project refuses is turning
consumer subscription credentials or browser state into a reusable API service. Concretely, the coordinator:

- keeps authentication inside the provider's own application or browser profile; the desktop renderer never
  receives provider credentials;
- never extracts cookies, session tokens, or OAuth credentials from the process that owns them;
- never replays private provider network calls or depends on undocumented backend endpoints;
- never exposes a model API to other software. The local bridge to the browser extension is paired, limited to
  provider origins, and bound to one exact target per request. The opt-in phone remote serves only the owner's own
  paired browser over their tailnet, with a fixed command allowlist and no model access. The opt-in workspace
  connector bridge listens on loopback only, refuses every request without both its path secret and its bearer
  secret (a browser's preflight, which cannot carry the bearer, gets only CORS headers for the path secret), and is
  reachable from outside only through a tunnel you publish yourself; no browser product is offered it in this
  build. Its tools list, read, search and write files in the connected
  workspace (writes go only into the app's own folder there) and start only the local job templates you approved;
  it has no shell, model, or credential tool;
- never pools, shares, rotates, or resells subscription accounts;
- never bypasses native quotas, approvals, safety controls, or permission systems;
- binds every action to one exact provider, origin, profile, account, native conversation, task, and file
  revision — never "the active tab" or "the first match".

These red lines are enforced in code and covered by tests: exact-target identity is checked before an
endpoint opens, account pooling is refused when a resolved target's provider does not match its binding, and
the eligibility resolver drops any target that would cross a red line instead of degrading it to a manual
step.

Those differences reduce resemblance to a proxy. They do **not** establish permission: a provider can still
restrict automated browser control, output extraction, or third-party clients, even for a local single-user
tool.

## What the extension does on a page

The browser extension acts only on the provider pages its manifest names, in its own isolated world, and only when
the app asks over Chrome's documented native messaging. On those pages it:

- types into the composer with synthetic input (the browser's own insert-text command, or input events), presses the
  page's own buttons and menu entries with synthetic pointer events, and closes a menu it opened with a synthetic
  Escape;
- in Gemini Deep Research, presses the page's start button once when the page shows it after a turn the extension
  sent, which spends that Deep Research allowance exactly as your own press would;
- reads the signed-in account only from what the page renders: a shown name or email, or, for Grok, GLM and
  DeepSeek, which show neither, the address of the account's avatar image.

It makes no network request of its own (no `fetch`, XHR, WebSocket, EventSource or beacon), reads none of a page's
cookies, storage or script data (its own extension storage keeps only its tab bookkeeping and a random profile id),
and has no `cookies` or `webRequest` permission; its own pages allow no connections. Its `debugger` permission is used
for one command, focus emulation (`Emulation.setFocusEmulationEnabled`), on the provider tabs it drives (those it
opened, and a tab at a session's exact conversation URL that it adopts), so that a page in a tab behind the
extension's own page in its window, or in a minimized or covered window, keeps drawing as if shown. While a tab is
attached, Chrome shows a bar in every window saying the extension started debugging the browser; its Cancel detaches
it, and the next operation on that tab attaches again. Static tests check the extension's source and manifest for
each of these.

## Provider terms

During setup, **Get started** notes which products' terms conflict with personal automation, and its **Read**
lists what each product's terms say. It is a note, not a gate. Which products you connect is your call, and you are responsible for following each provider's terms. The app is
for personal use at your own pace, not for bulk or high-volume automated use.

## Security note on Claude Code

The app runs Claude Code the way you would: `claude -p` loads your user, project, and local settings, hooks,
plugins, MCP servers, and instructions, so a workspace behaves the same whether you or the app start the turn.
The deterministic `--bare` mode skips that discovery but does not use subscription sign-in, so the app does not
use it. Every turn runs in Claude Code's own `auto` permission mode; a client that does not offer it is not run,
and the app asks you to update it. The app never passes a permission bypass, and the command-line mode overrides a
`defaultMode` in any settings file. A worker's turn is pre-approved one edit rule, for the task folders where it
hands back its files; everything else it does is auto mode's to allow or refuse. A planner's turn is the same
ordinary session, with your own tools and MCP servers: its brief asks it to reply only with its decision and not to
write, edit or create any file, it is given no pre-approved edit, and it is denied Claude Code's built-in tools that
write files (`--disallowedTools Write,Edit,NotebookEdit,EnterWorktree`), so the client does not offer them to it.
Auto mode approves an edit inside the working directory without its classifier, so without that denial a planner's
write there would pass unseen. Its other actions, shell commands included, are auto mode's to allow or refuse, and a
refused one fails the turn. Unlike Codex's planner, which runs in its read-only sandbox, nothing but that request and
auto mode keeps a shell command it runs from writing. The app records the mode each turn ran with on the
session, and the resume command it shows (`claude --resume <id> --permission-mode auto`) names that mode, so a
`defaultMode` in your settings does not apply when you continue in a terminal. A session with no recorded mode, or
one recorded in another mode, shows no mode; add `--permission-mode` yourself when you run it. A task may start
Claude Code, Codex and Antigravity in a subfolder of the workspace; the resume command then enters that folder first.

The app refuses a Claude Code turn only when a settings file would move billing off your subscription login:
`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, or an `env` entry for `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, or
`CLAUDE_CODE_USE_FOUNDRY`. It checks `.claude/settings.json` and `.claude/settings.local.json` from the folder
Claude Code starts in up to the repository root, plus `~/.claude/settings.json`. Started in a subfolder, Claude
Code is also given the workspace root (`--add-dir`), and a worker's edit rule names the task folders there by
absolute path. Because project hooks and MCP servers load, only route work to Claude Code in folders whose
`.claude/` and `.mcp.json` you would trust in your own terminal.

Codex likewise loads your `~/.codex/config.toml`. The app pins `model_provider="openai"` and the sandbox on the
command line, `workspace-write` for a worker and `read-only` for a planner, so the config cannot switch billing or
widen the sandbox; started in a subfolder, a worker's Codex also gets the workspace root as a writable root, where
the task folders are. The
signed-in account is read through the Codex app-server's own `account/read` control request with token refresh
turned off; the app never opens Codex's credential file, and a turn runs only while that request reports the
ChatGPT sign-in and email the connection was bound to.

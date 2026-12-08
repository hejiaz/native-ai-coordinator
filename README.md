# Native AI Coordinator

**One task. Every AI you already pay for, working on it together — and you can run it from your phone.**

You probably pay for more than one AI: ChatGPT, Claude or Gemini, perhaps Grok, Kimi, GLM or DeepSeek, and a coding
agent or two. Repeated work is getting automated, with scripts, agent loops and scheduled jobs. Most of the rest is
one-off or occasional: a decision to research, a plan to check, a report to write. It's too rare for a pipeline, so
you carry it between apps by hand. More often you settle for one AI's quick answer, because asking around is too
much work.

Native AI Coordinator takes that work off you. Describe the task once. A planner, one of your own AI apps, hands
whole pieces to sessions in your AI apps: a deep research run, a draft, a second and a third opinion. It reads
what comes back and decides what happens next, the way you would. Results pass between them as files in your
folder. The team is already in your subscriptions; now it works together.

It reaches each vendor the way you do: through its own web app in Chrome or its official client on your Mac, signed
in on your own plan. It is not an API router like OpenRouter: no API keys, no per-token bills.

Free and open source.

[Getting started](docs/getting-started.md) · [FAQ](docs/faq.md) · [Supported products](docs/providers.md) ·
[Contributing](CONTRIBUTING.md)

![You describe a task once. Your planner hands it to whole sessions: Gemini Deep Research writes evidence.md, Claude Cowork reads it and writes recommendation.md, Kimi reads that and writes review.md as an independent second opinion. Everything passes through your folder, and you follow it from your Mac or phone.](docs/images/how-it-works.svg)

## What sets it apart

- **Not just the big three.** Grok, Kimi, GLM and DeepSeek work next to ChatGPT, Claude and Gemini, and next to
  Claude Code, Codex and Antigravity on your Mac. Adding another vendor's web app is mostly one declarative page
  contract plus tests ([how](CONTRIBUTING.md#add-a-new-vendor)).
- **Whole products, not just models.** A Deep Research run, a Cowork session, Claude Code in your repository: each
  works with its own tools, context, sub-agents and limits. An API key gets you a model. This gets you the products
  you already pay for.
- **A planner that manages, not micromanages.** It doesn't direct turns or tool calls. It plans one level up, over
  whole working sessions: who takes which piece, what each one receives, when to bring in a second opinion, when to
  ask you. Each session plans and runs its own work inside. The planner is any of your AI apps, and it does none of
  the work itself.
- **Files are the handoff.** Every result lands in a folder you choose, and the next session reads the exact version
  that was written. No copy and paste, no summaries of summaries.
- **Your phone is the remote.** Start a task on the go, watch the sessions work, add an instruction, approve, pause
  or stop, while your Mac does the work. It runs over your own private Tailscale network, never the open internet.
- **Real conversations you can open.** Every session is an ordinary conversation in the vendor's own app or client.
  Open it to watch, or continue it yourself.
- **Your accounts stay yours.** Each session draws on that product's own allowance. The app never reads cookies or
  tokens, never exposes a model API and never pools accounts.

![A task in the app, with sample data: the accounts you connect, then a replay of one task in which the planner adds a new session and product after each result, a planner question, and a finished task with its result file](docs/images/demo-desktop.gif)

## What a task can look like

- *"Research the market for home batteries and give me a two-page brief."* Gemini Deep Research runs its own long,
  cited search. Claude Cowork turns the report into the brief.
- *"Fix the flaky upload test, and have someone else check the fix."* Claude Code fixes it in your repository. Codex
  reviews the exact change it made.
- *"Get me four independent takes on this business plan, then reconcile them."* ChatGPT, Grok, Kimi and DeepSeek
  each read the same file. Claude compares their answers.

If one product can do the whole task, the planner can hand all of it to that one product.

## Run it from your phone

<img src="docs/images/demo-phone.gif" alt="The phone remote, with sample data: the task list, a task's sessions at work and what comes next, a planner question to answer, and an approval to allow or deny" width="260" align="right">

Long tasks don't need you at your desk. Turn on **Settings › Phone**, pair your iPhone with a one-time code, and add
it to your home screen. From there you can:

- start a new task;
- see who is working on what, and each session's short report and the files it wrote (files open on the Mac);
- add an instruction the planner reads on its next turn;
- answer the planner's questions and decide approvals;
- pause, resume or stop.

The Mac does the work and stays in charge. The phone reaches it only through your own
[Tailscale](https://tailscale.com) network, as a paired device. Files, accounts and settings never leave the Mac.
Security details are in the [desktop README](native-ai/apps/desktop/README.md#remote-control-over-your-tailnet).

<br clear="right">

## Works with

| In Chrome, with your signed-in accounts | On your Mac, official clients |
|---|---|
| ChatGPT: Chat, Work, Deep Research | Claude Code |
| Claude: Cowork, Research | Codex |
| Gemini: Chat, Deep Research | Antigravity |
| Grok, Kimi, GLM: Chat | |
| DeepSeek: Chat, Search | |

Use any subset, free tiers included. Each account you connect is one more option for the planner.

**Support follows the author's own subscriptions.** The modes above are the ones the author uses and could build and
test. The other modes these vendors offer, such as Grok's and Kimi's agents and coding tools or GLM's agent mode, fit the same design
and are welcome contributions. Details: [docs/providers.md](docs/providers.md).

## How it works

1. **You give a task**, a folder and the products the planner may use.
2. **The planner decides what happens next:** hand work to one or more sessions (new ones, or ones already on the
   task), wait for work under way, ask you, or finish.
3. **Each session works in its own product**, with its own tools, models and limits.
4. **Results come back as files.** The planner reads them and decides again; the next session gets the exact version.
5. **Nothing is sent twice**, even across app or Mac restarts.

More: [docs/architecture.md](docs/architecture.md).

## How it compares

Several good open-source projects share parts of this idea:

| What you want | Projects that do it | Who does the glue work |
|---|---|---|
| One prompt to several signed-in web chats: compared, debated, or run through fixed role workflows | [OpenTeam](https://github.com/afumu/openteam), [Multi-AI Chat Desktop](https://github.com/TED-H-com/multi-ai-chat-desktop) | There, you or a preset: you @mention who answers or pick a workflow whose roles pass results in a fixed order (OpenTeam can also be driven by a local coding agent). Here a planner, one of your AIs, hands pieces to each product's own mode, such as Deep Research, ChatGPT Work or Claude Cowork, and reuses a session already on the task. Sessions read the files they are given, not pasted chat text. |
| Your coding agent asking web chats things through tools | [Agentify Desktop](https://github.com/agentify-sh/desktop) | There, your coding agent, with the web chats as its tools. Here no session is another one's tool: web products and coding clients are peers, and any of them, a web chat included, can be the planner. |
| Coding agents, on subscriptions or keys, working as a team | [subagents-mcp](https://github.com/aattaran/subagents-mcp), [claude-gemini-gpt-together](https://github.com/51bodila/claude-gemini-gpt-together), [Omnigent](https://github.com/omnigent-ai/omnigent) | There, a lead agent or you, across coding-agent harnesses. Here the glue also reaches the products that live only in a vendor's web app, such as Deep Research or Claude Cowork. |

In short: with most of these, you are still the glue: you choose who gets what and decide what comes next, a preset
runs a fixed order, or one lead agent does it, with other agents or web chats as its helpers. Here one of your own
AIs does that work across all your subscriptions, web and desktop: it picks the product and mode, hands over the
files, reads what comes back, decides the next step, and asks you only when it needs you.

Where others are ahead today: most of them also run on Windows or Linux; Multi-AI Chat Desktop has a Chrome Web Store
extension; Omnigent has cloud sandboxes, team session sharing, and phone and browser access too. This app is macOS only
and not notarized.

## Quick start

1. Download the app (below) and open it.
2. Add its Chrome extension and turn on the accounts you are already signed in to.
3. Choose a planner in **Settings › Planner**.
4. Choose **New task** and describe the goal.

Step by step, with troubleshooting: [docs/getting-started.md](docs/getting-started.md).

## Download

Get the macOS build (Apple silicon) from [Releases](../../releases). It is ad-hoc signed, not notarized: on first
launch macOS blocks it, so choose **Open Anyway** in System Settings › Privacy & Security. You also need Google
Chrome for the browser products, and Claude Code, Codex or Antigravity, signed in, if you want to use them.

### Build from source

Requirements: the Node release in `.node-version`.

```bash
git clone <this repository> native-ai-coordinator
cd native-ai-coordinator/native-ai
npm ci
npm run build:desktop
npm run package --workspace @native-ai/desktop
```

Offline tests: `bash validation/run-offline.sh` from the repository root.

## Limitations

- macOS only for now; Linux and Windows are untested. The phone remote has been tried on iPhone only.
- Provider web pages change without notice, which can break a browser product until it is updated.
- Output quality is the products' own; the app passes their work on faithfully and does not fact-check it.
- A long research run can stall inside the provider's product.

More questions: [docs/faq.md](docs/faq.md).

## Contributing

Contributions are welcome, especially **new vendors and modes** (above all ones the author doesn't subscribe to), and
fixes when a provider changes its page. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

Native AI Coordinator is an unofficial project for personal, non-commercial use: coordinating your own work across
your own accounts. It is not for bulk or high-volume automated use, and not for sharing, pooling or reselling
accounts. Provider terms, usage limits, anti-abuse systems and page changes may affect whether it works. You are
responsible for your accounts and for following each provider's terms. Use it at your own risk.

## License

[Apache-2.0](LICENSE). Not affiliated with or endorsed by Anthropic, OpenAI, Google, xAI, Moonshot, Zhipu or
DeepSeek. Product names are trademarks of their owners.

# Native AI Coordinator

**Stop copy-pasting between your AI apps.**

One of your AI apps, the planner, runs the task the way you would: it hands whole sessions to your AI apps, including
Deep Research, Claude Cowork and web chats no CLI reaches, reads what comes back, and decides the next step.

For example, to formalize part of the proof in [a December 2025 paper](https://arxiv.org/abs/2512.14575) in Lean, its
author had Claude Code write the whole Lean file. On tricky steps they pasted Claude's summary of the progress and
the Lean file into ChatGPT, then pasted its answer back. Here you describe that task once: the planner gives the Lean
file to Claude Code, can bring in ChatGPT and DeepSeek when Claude Code stalls, and sends their answers back to the
same session as files.

The same goes for work with no code in it: Deep Research gathers the evidence for a decision, Claude Cowork drafts
the memo, and Grok and Kimi each give a second opinion on the file it wrote.

It works with ChatGPT, Claude, Gemini, Grok, Kimi, GLM and DeepSeek in your signed-in Chrome (free tiers included),
and with Claude Code, Codex and Antigravity on your Mac. No API keys.

Free and open source, for macOS. [Getting started](docs/getting-started.md) · [FAQ](docs/faq.md) ·
[Supported products](docs/providers.md) · [Contributing](CONTRIBUTING.md)

![The Lean proof task with sample data: Deep Research checks the literature, ChatGPT and DeepSeek answer Claude Code's build errors, the planner asks you once, and the build passes](docs/images/demo-desktop.gif)

## Examples

- *"Should I take the Berlin offer or stay? Both contracts are in the folder."* Gemini Deep Research checks taxes and
  living costs, ChatGPT, Kimi and DeepSeek each weigh the trade-off, and Claude Cowork writes a one-page
  recommendation.
- *"Turn my notes into a grant proposal, then have it torn apart."* Claude Cowork drafts it, Grok and GLM review the
  draft, and their reviews go back to Claude Cowork for the revision.
- *"Fix the flaky upload test, and have someone else check the fix."* Claude Code fixes it in your repository, and
  Codex reviews the exact change.

## What it does

- **Whole sessions, not prompts.** Each session plans its piece with its own tools, and a follow-up can go back to
  the same session, which keeps its context.
- **Files are the handoff.** Results land in a folder you choose; the next session reads the exact version that was
  written.
- **Your accounts stay yours.** Each session uses that product's own allowance and is an ordinary conversation you
  can open and continue. No cookies or tokens read, no model API, no pooled accounts.

## How it works

![You describe a task once. Your planner hands it to whole sessions: Gemini Deep Research writes evidence.md, Claude Cowork reads it and writes recommendation.md, Kimi reads that and writes review.md as an independent second opinion. Everything passes through your folder, and you follow it from your Mac or phone.](docs/images/how-it-works.svg)

1. **You give a task**, a folder and the products the planner may use.
2. **The planner decides:** hand work to sessions (new ones, or ones already on the task), wait, ask you, or finish.
   It sees each result, not a session's own searches or tool calls.
3. **Each session works in its own product**, with its own tools and limits, and writes files. The planner reads them
   and decides again.
4. **No step is sent twice**, even across app or Mac restarts.

More: [docs/architecture.md](docs/architecture.md).

## Works with

| In Chrome | On your Mac |
|---|---|
| ChatGPT: Chat, Work, Deep Research | Claude Code |
| Claude: Cowork, Research | Codex |
| Gemini: Chat, Deep Research | Antigravity |
| Grok, Kimi, GLM: Chat | |
| DeepSeek: Chat, Search | |

These are the modes the author uses and could test. Details: [docs/providers.md](docs/providers.md).

## Phone remote

<img src="docs/images/demo-phone.gif" alt="The phone remote, with sample data: the task list, the planner's question about the lemma answered from the phone, and the finished proof" width="260" align="right">

Pair your iPhone in **Settings › Phone** to start tasks, answer the planner and follow each session's report while the
Mac does the work. It reaches the Mac only through your own [Tailscale](https://tailscale.com) network; files,
accounts and settings never leave the Mac.
[Security details](native-ai/apps/desktop/README.md#remote-control-over-your-tailnet).

<br clear="right">

## Compared with similar projects

| Projects | What they reach | Who decides the next step |
|---|---|---|
| [OpenTeam](https://github.com/afumu/openteam), [Multi-AI Chat Desktop](https://github.com/TED-H-com/multi-ai-chat-desktop) | Signed-in web chats | You, by @mentioning who answers, or a fixed role workflow (OpenTeam can also be driven by a local coding agent) |
| [Agentify Desktop](https://github.com/agentify-sh/desktop) | Web chats, as tools of your coding agent | Your coding agent |
| [subagents-mcp](https://github.com/aattaran/subagents-mcp), [claude-gemini-gpt-together](https://github.com/51bodila/claude-gemini-gpt-together), [Omnigent](https://github.com/omnigent-ai/omnigent) | Coding agents, on subscriptions or keys | A lead agent, or you |
| **Native AI Coordinator** | Web chats, Deep Research, ChatGPT Work, Claude Cowork and coding agents, as peers | Your planner, which asks you only when it needs you |

## Install

1. Download the macOS build (Apple silicon) from [Releases](../../releases). It is ad-hoc signed, not notarized: on
   first launch, choose **Open Anyway** in System Settings › Privacy & Security.
2. Load its bundled Chrome extension (Developer mode › **Load unpacked**; the app shows the steps), then turn on the
   accounts you're signed in to on **Accounts**. Claude Code, Codex and Antigravity are found if installed and signed
   in.
3. Choose a planner in **Settings › Planner**, then **New task**.

Step by step, with troubleshooting: [docs/getting-started.md](docs/getting-started.md).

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

- macOS (Apple silicon) only; the phone remote has been tried on iPhone only.
- Provider pages change without notice, which can break a browser product until it is updated.
- Output quality is the products' own; the app passes their work on and does not fact-check it.
- A long research run can stall inside the provider's product.
- Most projects above also run on Windows or Linux; Omnigent adds cloud sandboxes and team sharing.

More questions: [docs/faq.md](docs/faq.md).

## Contributing

Contributions are welcome, especially **new vendors and modes** (above all ones the author doesn't subscribe to), and
fixes when a provider changes its page. A vendor's web app is mostly one page contract plus tests. Start with
[CONTRIBUTING.md](CONTRIBUTING.md#add-a-new-vendor).

## Disclaimer

Native AI Coordinator is an unofficial project for personal, non-commercial use: coordinating your own work across
your own accounts. It is not for bulk or high-volume automated use, and not for sharing, pooling or reselling
accounts. Provider terms, usage limits, anti-abuse systems and page changes may affect whether it works. You are
responsible for your accounts and for following each provider's terms. Use it at your own risk.

## License

[Apache-2.0](LICENSE). Not affiliated with or endorsed by Anthropic, OpenAI, Google, xAI, Moonshot, Zhipu or
DeepSeek. Product names are trademarks of their owners.

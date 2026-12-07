# Getting started

This guide takes you from download to a finished task. The app walks you through the same steps on its first
screen, **Get started**: your folder, your accounts, the planner, then your first task.

## What you need

- A Mac with Apple silicon.
- Google Chrome, for the browser products (ChatGPT, Claude, Gemini, Grok, Kimi, GLM, DeepSeek).
- Accounts you are already signed in to in that Chrome. Any plan works, free tiers included. Each product only
  offers what your plan offers.
- Optional: Claude Code, Codex or Antigravity installed and signed in with your subscription (not an API key), if
  you want sessions that work directly in your folder.
- Optional: [Tailscale](https://tailscale.com) and an iPhone, to start and steer tasks from your phone.

You do not need any API key.

## 1. Install and open the app

1. Download the macOS build from [Releases](../../../releases) and move **Native AI Coordinator** to Applications.
2. Open it. The build is ad-hoc signed, not notarized, so macOS blocks the first launch. Open **System Settings ›
   Privacy & Security** and choose **Open Anyway**.
3. macOS may ask whether the app can use its keychain item. The app keeps its own key there (it pairs the app with
   its Chrome extension). It never stores your provider passwords. A new build may ask again.

## 2. Choose a folder

Results are ordinary files in a folder you choose. Choose an existing folder, or **Use a temporary folder** to try
the app. Every task's files stay inside that folder.

## 3. Add the Chrome extension

The browser products are driven by a small extension that ships inside the app. Until Chrome has it, **Get
started** and **Accounts** show the steps:

1. Copy the extension's folder path (the **Copy** button).
2. Choose **Open Chrome's extensions page** and turn on **Developer mode**, top right.
3. Click **Load unpacked**, press ⌘⇧G, then ⌘V and Return, and click **Select**.

After you install a new build of the app, reload the extension on `chrome://extensions` if the app does not find
it within a minute.

## 4. Connect and turn on your accounts

Sign in to each product in Chrome the way you normally do. The app never sees your password. It reads which
account is signed in from what each page shows, and finds Claude Code, Codex and Antigravity on your Mac.

- **Check for new accounts** finds accounts you signed in to since; **Check again** on an account re-checks that one.
- Some providers' terms conflict with personal automation. The app shows which ones, and you decide which to use.
- Accounts start off. Turn on the ones the planner may use, or **Turn on all accounts**.

## 5. Set up the planner

The planner is one of your own AI products. It plans each task in one conversation: it hands work to sessions in
your other products, reads what comes back, asks you questions, waits for work under way, or finishes. It does none
of the work itself. In **Settings › Planner**:

1. In **Who plans**, choose the **Planner**. A cheaper or faster chat is often enough; it only decides who does
   what.
2. Optionally write **Planner instructions**: guidance for every task, such as which products you prefer for what.
3. Look over **What the planner knows about each model**. The app comes with these **model notes** already filled
   in: what each kind of mode and each model is good and bad at, written mostly from the vendors' own documentation.
   Edit any note to match your own experience, lock a note so a refresh leaves it alone, and enter your plan with
   each vendor (such as Plus, Pro or Max 5x).

That is enough to start. Refreshing the notes is optional, for when they look dated or a vendor has released new
models: choose a chat that searches the web in **Refresh in**, then **Refresh from the web**. A visible task in that
chat checks notes older than 30 days, and models with no note, against the vendors' own pages and cites each fact.
Its menu also has **Refresh everything** and **Undo last change**.

## 6. Start a task

Choose **New task** and describe the goal in plain words, as you would to a colleague. The planner chooses who works
on it. For example:

- "Run a deep research report on X, then have Claude turn it into a two-page brief."
- "Ask ChatGPT, Grok and Kimi each for a plan for Y, then have Claude Code compare them and write the result."

Before you choose **Start task**, you can shape the task without writing it into the goal:

- **Files for the team**: tick files already in the folder that the team should start from.
- **Where Claude Code and Codex start**: **Choose a subfolder…** to point the coding clients at one project inside
  your folder, such as a single repository, instead of the whole folder.
- **Plan…** (or **Change** next to the planner) opens the task's own plan:
  - **Planner**: a different planner for this task only.
  - **Who may work on it**: set each product to **Prefer**, **Exclude** or **Any**. Prefer one for this task, or keep
    one out of it, without touching your accounts.
  - **Limits**: how many turns, how many sessions at once, and how much of each reported allowance to keep back.
  - **More**: **Must be able to** limits the task to products that can do something, such as write files in your
    folder. **Pin to** holds it to one provider, product, model or effort, or to an existing chat to continue in.

The planner defaults to the one in **Settings › Planner › Who plans**, and the limits to **Settings › Planner › New
tasks**; everything else starts unset. Nothing runs until you start a task.

## 7. Follow the task

The task view shows the team: the planner, a seat for each session at work, the files they passed to each other,
and what is waiting.

- **Open a session's conversation.** Every session is a real conversation in the vendor's own app or client. Open it to watch or to
  continue it yourself.
- **Answer questions.** When the planner asks you something, the task says so and waits for your answer.
- **Approvals.** If your policy asks before work goes to a product, the task waits for your decision.
- **Guide the next step…**, the task's message box, takes an instruction at any time. The planner reads it on its next turn.
- **Message one session.** Open a session's seat and, where its product takes another turn, write in **Message …**.
  It answers in its own chat and the answer comes back to the task; if it is mid-turn, the message waits for its next
  turn.
- **Change the plan mid-task.** **Plan** on the planner's card (with **Details** open), or **Change planner…** in its
  panel, changes the planner, who may work on it and the limits; **Apply to the next step** takes effect from the
  planner's next decision.
- **Follow up on a completed task.** A completed task (not a stopped one) still takes instructions: send one and the
  planner picks the work up again, with the task's files and sessions to draw on.
- **Pause, Resume, Stop.** Pause and Resume are on the task; **Stop task…** is in its ⋯ menu and asks first. Stop
  cancels work not yet sent. A reply already running on a provider's page may still
  finish there.
- **Who's available** shows each account's state, including any usage limit a product reported.
- **Replay.** Open **Details** under the stage, then switch to **Replay**, or choose **Replay from the start** under
  **Activity**, to step through how the team worked, moment by moment.

## 8. Get your results

Each session's deliverable is saved as a file in the task's folder, and the next session receives that exact version.
Deep research reports and documents a product writes are saved as files as well.

## 9. Take it with you: your phone

A task can run for an hour while the sessions research, draft and review. You don't have to stay at your desk for
it: the phone remote lets you start, follow and steer tasks from your iPhone while the Mac does the work.

1. Install [Tailscale](https://tailscale.com) on the Mac and the phone, signed in to the same tailnet, and enable
   MagicDNS and HTTPS certificates in Tailscale's admin console (Tailscale may ask once to allow Serve). Phone
   access will not start while Tailscale Funnel is on or another app uses Tailscale Serve.
2. In the app, open **Settings › Phone**. Enter your tailnet login and the Mac's Tailscale name (the full name ending
   in `.ts.net`), then choose **Turn on**. The app sets up the private Tailscale route itself; the page is reachable
   inside your tailnet only, never from the open internet.
3. Choose **Pair a phone**. On the phone, open the `https://….ts.net` address shown and enter the one-time code within five minutes.
4. In Safari, tap **Share › Add to Home Screen** to open it like an app.

From the phone you can start tasks, see each session's progress, short report and file names, add instructions, answer the
planner, decide approvals, and pause, resume or stop. Files, accounts and settings stay on the Mac, and **Paired
phones** lets you revoke a phone. The phone works only while the Mac is awake and reachable; the app keeps the Mac
from idle sleep while work runs, unless you turn off **Keep awake while tasks run** in Settings › General. Security details: the
[desktop README](../native-ai/apps/desktop/README.md#remote-control-over-your-tailnet).

## Usage limits

Each session uses that product's own allowance on your plan. When a product's page says you hit its limit, the app
stops offering that account's mode, and any mode that shares its allowance, for half an hour, and offers the
planner the others. A product that reports its usage windows (such as Codex) is held until the reset it reports. If the
planner itself hits its limit during a task, the task pauses and asks you to choose another planner with **Change
planner…**, then resume it; the new planner picks up the task as if nothing happened. A task that starts while every
planner option is out of usage reads **Waiting** and says when the planner is back, then continues by itself. If a
reset time is unknown, the task waits for you instead.

Where a product reports its usage (for example Codex), the app keeps back the share you set in **Keep of each
allowance (percent)**, under **Limits** in a task's **Plan** dialog (10% by default). **When an allowance is not
reported**, in the same place, decides whether products that report no usage, such as most browser chats, may be
used; by default they may. Defaults for new tasks are in **Settings › Planner › New tasks**.

## Troubleshooting

| What you see | What to do |
|---|---|
| The app cannot reach the extension | Open Chrome. If you just installed a new build, reload the extension on `chrome://extensions`. |
| An account is missing | Sign in to that product in Chrome, then choose **Check for new accounts** on **Accounts**. |
| A session failed on a provider page | Open the session's conversation. Pages change without notice; a failure names what the app saw. Please [report it](../CONTRIBUTING.md#report-a-broken-provider-page). |
| "executable hash changed" on Claude Code, Codex or Antigravity | The client updated itself, and the app no longer trusts the changed program. On **Accounts**, open the account's ⋯ menu, **Use a different app…**, pick the same program (for example `~/.local/bin/agy`), then **Check now**. Antigravity updates in place, so expect this after each of its updates. |
| A task waits with nothing running | Read its state line: it names what it waits for (you, a free turn, or a usage limit). |

More answers: [FAQ](faq.md).

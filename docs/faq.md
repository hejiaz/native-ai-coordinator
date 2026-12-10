# FAQ

**The idea**

- [Why not Claude Code with plugins, an agent framework or an API router?](#why-not-claude-code-with-plugins-an-agent-framework-or-an-api-router)
- [What does the planner actually do?](#what-does-the-planner-actually-do)
- [Which planner should I choose?](#which-planner-should-i-choose)

**Accounts, cost and terms**

- [Do I need API keys, or several paid plans?](#do-i-need-api-keys-or-several-paid-plans)
- [Does coordinating use much more of my plans than doing it by hand?](#does-coordinating-use-much-more-of-my-plans-than-doing-it-by-hand)
- [What happens when a product runs out of usage?](#what-happens-when-a-product-runs-out-of-usage)
- [Is this allowed by the providers' terms?](#is-this-allowed-by-the-providers-terms)
- [What does the app see of my accounts and data?](#what-does-the-app-see-of-my-accounts-and-data)

**Using it**

- [Can I watch or take over a session?](#can-i-watch-or-take-over-a-session)
- [How does the phone remote work, and is it safe?](#how-does-the-phone-remote-work-and-is-it-safe)
- [What if the app or my Mac restarts in the middle of a task?](#what-if-the-app-or-my-mac-restarts-in-the-middle-of-a-task)
- [Why don't Grok, Kimi, GLM and DeepSeek have their agent or research modes?](#why-dont-grok-kimi-glm-and-deepseek-have-their-agent-or-research-modes)
- [Something broke on a provider's page. What now?](#something-broke-on-a-providers-page-what-now)
- [What are the current limits?](#what-are-the-current-limits)

## The idea

### Why not Claude Code with plugins, an agent framework or an API router?

Those coordinate models, or coding sessions, through APIs and command-line clients. API routers such as OpenRouter
reach many vendors, but only as models, billed per token. Here each vendor joins through its own app, on the plan
you already pay for: ChatGPT with Work and Deep Research, Claude with Cowork and Research, Gemini with Deep Research,
and Grok, Kimi, GLM and DeepSeek next to them. Adding one more vendor's web app is mostly one page description.

Each of the big three's coding agents comes along too: Claude Code, Codex, and Antigravity for Gemini. If one product
can finish your task, you can use it directly, or let the planner hand it the whole task so you can follow it from
your phone. The app adds most when a task benefits from several products.

Agent frameworks and pipelines pay off for repeated work, as do scripts and schedules. One-off or occasional
tasks rarely justify building one, so they get carried between apps by hand, or settled with one AI's quick answer
because asking around is too much work. Here the team you already pay for takes them on: a deep research run, a
draft, a second and a third opinion, from one task description.

### What does the planner actually do?

The same thing you do when you juggle several AI apps, minus the copying. The planner is one of your own AI apps,
holding one conversation per task. It reads the task, what each available product is good at, and what has come back
so far, and then decides what happens next:

- hand work to one or more sessions, new ones or ones already on the task, with the files each should read;
- wait for work under way;
- ask you something;
- or finish.

It plans over whole working sessions, not turns or tool calls. A Deep Research run or a Cowork session plans and
carries out its own work, with its own tools and sub-agents. The planner does none of the work itself.

Code around it only enforces your rules: which accounts it may use, the usage reserve you set, sign-in. It never
ranks products or second-guesses the planner's choice. More in [architecture.md](architecture.md#lifecycle-of-a-task).

### Which planner should I choose?

Any chat or official client you are signed in to can plan. A fast, inexpensive model is usually enough, because it
only decides who does what. Claude Code, Codex or Antigravity tend to be the steadiest planners, because their turns
do not depend on a web page.

The planner learns what each model is good at from **model notes** (Settings › Planner): short notes you can edit and
lock. **Refresh from the web** has one of your chats update them from the vendors' own pages, citing each fact.

## Accounts, cost and terms

### Do I need API keys, or several paid plans?

No API keys, ever. The app uses the accounts you are already signed in to: in Chrome for the web products, and
Claude Code, Codex or Antigravity signed in with your subscription.

No particular plan is required either. One paid plan plus a few free chats already gives a task a second model
family to check the work.

### Does coordinating use much more of my plans than doing it by hand?

Not much. Workers get the same inputs you would hand them, so most usage goes into their own sessions. The planner
sits where you would: it reads each new result, and never a session's own searches or tool calls. A chat planner gets
new text files attached, and not again while its chat already holds them; a file too large for the turn is named by
its path. A planner in Claude Code, Codex or Antigravity gets file paths and opens only what it needs. After its first turn it gets only what changed, and it replies with a short decision. To skip reviews
or ask for more, say so under **Planner instructions** in Settings › Planner.

### What happens when a product runs out of usage?

Each session draws on that product's own allowance, so the only cost is your existing plans. Where a product reports
its usage (Codex does), the app keeps back the reserve you set. When a product says you have hit its limit, the app
sets that mode, and any mode sharing its allowance, aside for half an hour, and the planner works with the others. A
product that reports its usage windows (Codex does) is held until the reset it reports. If the planner itself runs out, the task pauses so you can choose another planner, or waits for the
planner's reset when it is known.

### Is this allowed by the providers' terms?

That is for you to judge for your own accounts. During setup the app shows which products' terms conflict with
personal automation, and you decide which to connect. The app is built for personal use at a human pace: it uses
each product the way you would, through its official client or its normal web page. It is not for bulk or
high-volume automated use. See [access-posture.md](access-posture.md).

### What does the app see of my accounts and data?

Very little, and it keeps it on your Mac. It never reads cookies, tokens or passwords; it learns which account is
signed in from what the page shows. There is no cloud service and no telemetry. Your files stay in the folder you chose,
and a task's content goes only to the products the planner hands work to. You can limit which products a task may
use.

## Using it

### Can I watch or take over a session?

Yes. Every session is a real conversation in the vendor's own app or client. Open it from the task to watch, or
continue it yourself.

### How does the phone remote work, and is it safe?

Turn it on under **Settings › Phone**. The app publishes a small "drive tasks" page to your own
[Tailscale](https://tailscale.com) network (a private network between your devices), never to the open internet.
Pair your phone with the one-time code the Mac shows, then add the page to your home screen.

From the phone you can start tasks, follow every session and its short report, add instructions, answer the planner, decide
approvals, and pause, resume or stop. Only your own Tailscale login, on a paired device, can reach it, and each device
can be revoked. Files, accounts and settings stay on the Mac. It has been tried on iPhone; Android has not been tried. Details:
the [desktop README](../native-ai/apps/desktop/README.md#remote-control-over-your-tailnet).

### What if the app or my Mac restarts in the middle of a task?

The task picks up where it was. Before resending anything, the app checks the provider's own conversation to see
whether the work was already sent, so nothing is sent twice. While work is running, the app keeps the Mac from
idle sleep, unless you turn off **Keep awake while tasks run** in Settings › General.

### Why don't Grok, Kimi, GLM and DeepSeek have their agent or research modes?

Because support follows what the author uses and could build and test against real accounts. Nothing in the design
limits these vendors to chat: their agents, coding tools and research modes fit the same way ChatGPT Work or Claude
Code do, as long as they run on your own sign-in rather than an API key.

If you use one of them, please help add it. A browser product is mostly one declarative page contract plus tests;
see [CONTRIBUTING.md](../CONTRIBUTING.md#add-a-new-vendor) and the list in [providers.md](providers.md).

### Something broke on a provider's page. What now?

Provider pages change without notice. The failure in the task names what the app saw on the page. Please open an
issue with that text: [reporting a broken provider page](../CONTRIBUTING.md#report-a-broken-provider-page). For
setup problems, see the [troubleshooting table](getting-started.md#troubleshooting).

### What are the current limits?

- It is an early personal tool, not a polished product.
- macOS (Apple silicon) only. The offline tests also run on Linux, but the app has not been tried on Linux or
  Windows.
- Web pages change, so browser products can break until they are updated.
- The results are the products' own work: the app passes them on faithfully and does not fact-check them.

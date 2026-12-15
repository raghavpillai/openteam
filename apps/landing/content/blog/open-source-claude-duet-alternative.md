---
title: "OpenTeam vs Claude Duet: an open-source Claude Duet alternative you run yourself"
seoTitle: "Open-source Claude Duet alternative: OpenTeam vs Claude Duet"
description: "Claude Duet now comes with paid Claude plans in 153 countries. OpenTeam is the open-source, self-hosted alternative: your machine, any model, many bots."
date: 2026-10-21
updated: 2026-12-14
category: Comparisons
image: /blog/images/claude-duet-vs-openteam-december.png
imageAlt: A comparison table of Claude Duet and OpenTeam covering who can use each, source code, where it runs, models, agents, how often it checks your apps, its browser, texts and calls, and background work
related: claude-duet-uk-eu-alternative, openai-dots-alternative, claude-cowork-alternative
---

**OpenTeam is an open-source Claude Duet alternative: a self-hosted team of proactive AI agents. Your bots brief you each morning, watch your inbox on a schedule you set, and wait for your Send before an email goes out. It's GPL-3.0 and runs on hardware you control, with Claude or any other model, in any country your model provider serves.**

Anthropic took Claude Duet out of research preview on [December 10, 2026](https://claude.com/resources/articles/claude-duet-waitlist-lifted). The waitlist is gone, and Pro, Max, Ultra and Team plans can use it in 153 countries, though not yet in the UK, the EEA or Switzerland. We build OpenTeam, so weigh our view accordingly. We haven't used Duet; the facts here come from Anthropic's pages. This post first ran on October 21 and was rewritten for the wider release.

![A comparison table. Claude Duet: paid plans billed in 153 countries, closed source, Anthropic's cloud, Opus 5.5 with Fable 5.2 on higher plans, one agent, checks every few hours. OpenTeam: anyone their model provider serves, GPL-3.0, your own machine, any model, a team of bots, checks as often as every five minutes](/blog/images/claude-duet-vs-openteam-december.png "Where Claude Duet and OpenTeam differ, as of December 14, 2026. Diagram: OpenTeam, from Anthropic's help center and pricing page.")

## Claude Duet vs OpenTeam at a glance

Duet facts are from Anthropic's [announcement](https://claude.com/resources/articles/claude-duet-waitlist-lifted), [product page](https://claude.com/product/claude-duet), [help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) and [pricing](https://claude.com/pricing), checked December 14, 2026. OpenTeam facts are from its [docs](/docs/getting-started/quickstart) and code. Where Anthropic hasn't published a figure, the cell says so.

| | Claude Duet | OpenTeam |
|---|---|---|
| Price | Included with Claude Pro ($20/mo), Max ($100/mo), Ultra ($200/mo) and Team (from $25 a seat) | Free; you pay for the machine and model usage |
| Availability | 153 countries; not the UK, EEA or Switzerland | Any country your model provider serves |
| License | Proprietary | GPL-3.0 |
| Where it runs | Anthropic's cloud | Your computer, home server or cloud VM |
| Models | Claude Opus 5.5; Max, Ultra and most Team Premium seats can switch to Fable 5.2 | Your choice: Claude, GPT, OpenRouter models or a local model |
| Agents | One agent: a main thread plus topic channels | A team of bots; group chats of up to 6 |
| Computer | A cloud computer whose browser you can take over | A Linux desktop per bot that you can watch and take over |
| Morning brief | Built in | A routine you write in one sentence |
| Checks your apps | "Every few hours"; interval not published | Exact times, intervals down to 5 minutes, or new mail within about a minute |
| Approvals | Designed to ask before sends and payments; you can set standing rules | Email and Slack drafts and texts wait for your Send |
| Passwords | Typed into a separate form, kept out of Duet's chat | Typed into a secure form the model can't read back |
| Texts and calls | Doesn't text other people or make calls | Texts from your Mac's Messages; calls through call4me |
| Your own computer | Files you attach, or folders you allow in the Mac app | Reads and copies files and runs commands through the desktop app |
| Connectors | 15,000+ connectors and plugins | 23 plugins in the Marketplace, plus any MCP server |
| Usage limits | Uses your plan's limits; background work counts toward the weekly one | None from OpenTeam; you pick the plan, API key or local model |
| Apps | iPhone, Android, Mac and the web | macOS (Apple silicon), Linux x64; iPhone beta |
| Your data | Anthropic's cloud; the help article names no region | Your server; prompts go to the model provider you choose |

## What Claude Duet is, as of December 2026

Anthropic describes Duet as an app "where you message Claude the way you'd message a person, and Claude can start work before you ask" ([help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)). It's separate from the main Claude app, and it uses the same memory, skills and connectors.

Each morning, it sends "a brief with a summary of your day and your top priorities," and it can start on drafts for you to review. Through the day it checks your connected apps "every few hours." It works on its own computer in the cloud, so your phone and laptop can be off. Bigger jobs, such as a financial model, a deck or a dashboard, come back as files in its Make tab.

Duet is "designed to ask before important actions, like sending an email or making a payment." You can set standing rules for steps it may take alone, and routines "run on their own, so they won't always ask first." Some actions are off-limits even with approval, such as trading securities or moving money between accounts. Passwords go into a separate form on your device.

Pro plans and Team Standard seats run on Claude Opus 5.5, with no model picker. Max and Ultra plans and most Team Premium seats can switch to Claude Fable 5.2 or set an effort level. Duet is on iPhone, Android, Mac and the web at claude.ai/duet. Mike Krieger of Anthropic wrote at launch that Opus 5.5 "was our first model with the judgment to be proactive in the right ways" ([X](https://x.com/mikeyk/status/2112986418503110772)).

![Three Claude Duet phone screens from Anthropic's product page: a morning brief listing hiring, a contract renewal, a permit and a fundraising meeting; an email draft with Send and Not now; and a $640 permit payment with Approve and Not now](/blog/images/claude-duet-app-screens.png "Duet's morning brief, email approval and payment approval, from Anthropic's sample business at the October launch. Screenshot: Claude Duet product page, Anthropic.")

## Why look for a Claude Duet alternative

### 1. It follows your Claude plan and billing country

Duet needs a paid Claude plan billed in one of 153 countries ([help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)). If yours is billed in the UK, the EEA or Switzerland, Anthropic says it's working on it and gives no date. We cover that case in [Claude Duet in the UK and Europe](/blog/claude-duet-uk-eu-alternative). It turns on by itself for Team plans on December 17 unless an owner keeps it off, and Enterprise has a private beta. Payments through Link and Shop Pay are for Pro, Max and Ultra plans in the US ([Anthropic](https://support.claude.com/en/articles/17666484-how-to-use-link-by-stripe-with-claude-duet)).

### 2. Your inbox, calendar and sign-ins live in Anthropic's cloud

Duet's computer, its browser sessions and your connected accounts all sit on Anthropic's servers. Disconnecting an app stops new access, but "information it already read can stay in your chats, tasks, and memory." On launch day, one Hacker News commenter put the alternative bluntly: "the infrastructure via which the agents do useful work has to be open source, and the data and learnings and SOPs they produce have to be yours" ([HN](https://news.ycombinator.com/item?id=50187588)).

### 3. One model family, one agent

Duet runs on Claude. Most plans get Opus 5.5, and the higher ones add Fable 5.2. You get one agent with one main thread and topic channels that share its memory. Another commenter asked why they'd "pick one where I'm locked into a specific model family" for an agent that's meant to stay with you ([HN](https://news.ycombinator.com/item?id=50186226)).

### 4. Background work spends your plan's limits

Duet "uses the same usage limits as the rest of your plan." The morning brief and the check-ins count toward your weekly limit, though not your five-hour one, so "you may reach your weekly limit sooner than with chat alone" ([help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)). At the limit, the brief and check-ins pause until it resets. Routines keep going only if you've turned on paid usage credits.

### 5. It stops at texts and calls

Duet can send email from your connected accounts with your approval. Anthropic's limits list says it "doesn't make phone calls or send text messages to other people." Because it checks at set intervals, "it might not see something urgent right away." Its Mac app can read folders you allow; without that app, it sees only files you attach.

## How OpenTeam works instead

OpenTeam is software you install. The server runs in Docker on a Mac, Windows or Linux machine, with 8 GB of RAM recommended ([installation](/docs/getting-started/installation)). You talk to your bots from the desktop app on macOS or Linux, or from the iPhone beta. Every bot gets its own Linux computer on that server, and everything it learns stays on your disk.

![Two columns. Claude Duet: the app on iPhone, Android, Mac or web reaches one Duet agent, your connected apps and Claude inside Anthropic's cloud. OpenTeam: Mac, Linux and iPhone apps reach your own server, which holds a team of bots, routines, memory, sign-ins and 23 plugins and sends prompts to a hosted or local model you pick](/blog/images/claude-duet-openteam-where-runs-december.png "Duet is a service in Anthropic's cloud. OpenTeam runs on your machine and sends prompts to the model you choose. Diagram: OpenTeam.")

## Head to head: Claude Duet vs OpenTeam

### The morning brief

Duet's brief is built in. In OpenTeam, you ask a bot for one in plain words, and it saves a routine. A routine is saved instructions that run on a schedule or an event, on the server, with the apps closed ([routines](/docs/usage/routines)). Here's the whole setup:

```text
Every weekday at 7:30 AM, check my Gmail, Calendar and Slack. Send me a
short brief of what needs my attention today. If nothing does, stay quiet.
```

The bot creates the routine and shows it in the bot's routine panel, where you can edit the wording, add schedules or press **Test run**.

![The OpenTeam desktop app: a Chief of Staff bot's chat where the user asks for a weekday 7:30 AM brief of Gmail, Calendar and Slack, a Created routine line, and a Routine panel showing Morning brief, On weekdays at 7:30 AM, and No runs yet](/blog/images/openteam-morning-brief-routine.png "One sentence creates the routine; the panel shows its schedule and run history. Sample data. Image: OpenTeam.")

"Stay quiet" is enforced by design. A bot reaches you only when it deliberately sends a message, so a run that finds nothing posts nothing. In the sample below, Monday's run found nothing and sent nothing.

![The OpenTeam chat with the morning brief routine: a one-item brief on Friday, nothing on Monday, and on Tuesday a four-item brief covering a moved meeting, a customer email, an unpaid invoice and a Slack review request, ending with an offer to draft a reply](/blog/images/openteam-morning-brief-chat.png "Friday's brief had one item, Monday's run stayed quiet, and Tuesday's found four. Sample data. Image: OpenTeam.")

You control what counts. Write "skip newsletters," "only clients at @northwind.example" or "flag invoices over $1,000," and the bot follows it. Duet takes instructions like these too. In OpenTeam, they sit in a routine you can open, read and edit.

![A six-step flow: at 7:30 AM on weekdays the routine wakes, the bot checks Gmail, Calendar and Slack, and judges what needs you; it stays quiet if nothing does, or sends a short brief; you reply, a draft card waits for Send, and the server sends it from your Gmail](/blog/images/claude-duet-morning-brief.png "A morning brief in OpenTeam, from the schedule to a sent reply. Diagram: OpenTeam.")

### Watching your apps through the day

Duet checks your accounts "at set intervals, so it might not see something urgent right away" ([help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)). Anthropic describes the interval as every few hours and doesn't publish an exact figure. You can also give Duet routines of its own, such as "Every Friday at 3 pm, list what I committed to this week."

OpenTeam gives you a finer clock, and a trigger. A routine can have up to eight schedules, as exact times in your time zone or intervals as short as every five minutes. It can also start on an event instead: new mail in a mailbox you've connected.

For email, the [Email plugin](/docs/integrations/email) checks each connected mailbox about once a minute. A routine can watch for chosen senders, and by default only mail that passes DMARC fires it, so forged senders are ignored. It connects over IMAP, and Gmail and Google Workspace accounts sign in with an app password.

![Two panels for an email that arrives at 10:12 AM. Claude Duet checks every few hours, with Anthropic's line that it might not see something urgent right away. OpenTeam's email routine wakes at about 10:13, reads and decides, then messages you with a reply draft](/blog/images/claude-duet-urgent-email-december.png "An urgent email at 10:12 AM: Duet sees it at its next check, OpenTeam's email routine within about a minute. Diagram: OpenTeam.")

### Doing the work: one cloud VM, or a computer per bot

Duet does its work on one computer in Anthropic's cloud. Its Tasks tab shows what it's working on, and you can take control of its browser to finish a step yourself. With your permission, it can also use your own Chrome browser ([product page](https://claude.com/product/claude-duet)).

In OpenTeam, every bot has its own persistent Linux desktop with Chromium and a terminal ([computer](/docs/usage/computer)). You can open any bot's screen and watch it work live, then take control with a click. When a bot hits something only you can do, it posts a card asking you to take over, and you hand it back when you're done.

Bots share a `/workspace` folder and website sign-ins: sign in to a site once, on any bot's screen, and every bot is signed in. They build things there too. A bot can write a web app, run it on its own computer and test it in its own browser.

![A bot's Linux desktop with a sample vendor comparison open in Chromium and a dock with the browser and terminal](/screenshots/linux-vendor-review.png "Each bot has its own desktop, which you can watch and take over. Sample data. Image: OpenTeam.")

### Reaching past the browser: texts, calls and your own computer

Duet doesn't text other people or make calls, and reaches your own computer through its Mac app. OpenTeam bots can do all three, and the computer part works on a Mac or a Linux PC.

- **Texts.** With the desktop app on your Mac and Messages turned on, bots can read and send Messages, iMessage and SMS, and start new conversations. Each text waits on an approval card unless you allow that person. Our [guide to an AI iMessage assistant](/blog/ai-imessage-assistant) covers setup.
- **Phone calls.** Add [call4me](https://call4.me/) as a custom MCP server and a bot can phone a business for you, at $0.25 a minute. See [how to make phone calls from OpenTeam](/blog/ai-agent-phone-calls).
- **Your own computer.** The desktop app connects your Mac or Linux PC, so bots can run commands, read your files and copy them to and from their `/workspace`. On a Mac they can also read your contacts and import your Chrome sign-ins into their browser.

While the desktop app is open, bots work on your computer through commands and files.

### Checks before it acts

Duet is designed to ask before important actions, with standing rules for what it may do alone. OpenTeam's checks cover the things that leave your hands most often, and the email check is enforced in code rather than by asking the model nicely.

By default, when a bot writes an email or a Slack message, it appears as a draft card in the chat. You can edit it, then choose **Send** or **Discard**. For email, bots have no send tool at all: the send action is reserved for the server and only runs when you press Send ([email](/docs/integrations/email)). You can let chosen recipients skip the card, or turn drafts off for a bot you trust.

![An OpenTeam Gmail reply card in a Chief of Staff chat, showing From, In reply to, To, Cc and Subject fields, a short reply to Lena Park, and Send and Discard buttons](/blog/images/openteam-email-draft-approval.png "A reply waits for Send. Bots can't send email themselves. Sample data. Image: OpenTeam.")

Bots are also told to check with you before changing, deleting or sending anything else. To keep a step in your hands, say so in the routine ("draft, don't send"), and keep saved cards out of bot browsers.

### Passwords and payments

Both keep passwords away from the model in the same way. In Duet, you type a password "into a separate form on your device," which sends it straight to the browser. In OpenTeam, a bot asks you to fill a secure form, and the server fills it into the page on the exact site shown. The values are write-only, so the model never gets them back. Card numbers work the same way.

For payments, Duet subscribers in the US can use Stripe's Link or Shopify's Shop Pay. You approve each purchase, and it's paid with a one-time card that works up to that amount ([Anthropic](https://support.claude.com/en/articles/17666484-how-to-use-link-by-stripe-with-claude-duet)).

### Models: Claude only, or whatever you choose

Duet runs on Claude Opus 5.5 and decides how much effort a job needs. On Max, Ultra and most Team Premium seats you can pick Fable 5.2 or an effort level instead. In OpenTeam, you choose the model for your server ([models](/docs/configuration/models)):

- **Claude, by signing in with your Pro or Max plan or through an Anthropic API key.** OpenTeam loads the model list live from Anthropic. On the API, Opus 5.5 costs $4 per million input tokens and $20 per million output tokens ([Anthropic](https://platform.claude.com/docs/en/about-claude/models/overview)).
- **ChatGPT**, by signing in with your Plus or Pro plan, or **OpenAI or OpenRouter**, through an API key.
- **A local model** through Ollama, LM Studio or vLLM, so prompts never leave your hardware.

If you already pay for Claude Max or Ultra, there's a detail worth knowing. Both include monthly Claude Platform API credits: $100 on Max and $200 on Ultra. Team plans get $20 per Standard seat and $100 per Premium seat, pooled up to $500 ([Anthropic](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-and-team-plans)). An API key from the Console organization you link draws on that balance, which is separate from your plan's usage limits.

Whichever you pick, choose a model with reliable tool calling, since bots drive their computers and plugins through it.

### One agent, or a team

Duet is one agent. You talk to it in one main thread and can start channels for topics, which share its memory.

OpenTeam is a team. You can run a Chief of Staff, a Research bot and a Finance bot, each with its own computer, chat, memory and routines. Put up to six in a group chat and they take turns. Bots can also message each other directly and hand work to helpers. [How AI agents talk to each other](/blog/how-ai-agents-talk-to-each-other) covers the design.

### Your data and memory

Duet works from your Claude account, so it starts with "the memory, skills, and connectors you've set up in Claude." You can delete your Duet data in its settings, while the memory saved to your Claude account stays until you clear that too ([help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)).

OpenTeam stores conversations, files, memory, routines and website sign-ins on your server ([privacy](/docs/configuration/privacy)). Bots remember facts about you and themselves, and you can review and delete them. Model requests go to the provider you choose, or stay on your hardware with a local model. OpenTeam's server, worker, computer, CLI and desktop app include no analytics SDK.

### Price and limits

Duet comes "at no additional cost" with Pro ($20 a month, or $17 on annual billing), Max ($100), Ultra ($200) and Team (Standard seats at $25 a month, or $20 annually) ([pricing](https://claude.com/pricing)). Its background work counts toward your plan's weekly limit.

OpenTeam is free. You pay for the machine, which can be one you already own, and for model usage at your provider's rates. With a local model, model usage costs nothing beyond the hardware. Past the five-minute minimum for schedules, OpenTeam doesn't limit how often your bots check things; your model bill does.

## Build Claude Duet's best features in OpenTeam

You can have a working morning brief tonight, wherever your model provider serves you.

1. **Install the server** on a machine that stays on: a Mac mini, a home server or a small cloud VM. Run `curl -fsSL https://openteam.so/install | sh` on macOS or Linux, or `irm https://openteam.so/install.ps1 | iex` in Windows PowerShell, and follow the guided setup ([quickstart](/docs/getting-started/quickstart)).
2. **Connect a model.** Sign in with your Claude plan or paste an Anthropic API key to get Claude; any provider in the list works.
3. **Connect your apps.** In the app's **Marketplace**, add Gmail, Google Calendar and Slack. Google's plugins use your own OAuth app in Google Cloud, a one-time setup that the [Google guide](/docs/integrations/google) walks through. The Slack plugin needs an HTTPS address for your server and your own internal Slack app ([plugins](/docs/usage/plugins)).
4. **Ask for the brief.** Send a bot the routine above, then press **Test run** in its routine panel to see one now.
5. **Add an urgent-mail watcher.** Connect the Email plugin and ask: "When an email arrives from @northwind.example, tell me if it needs a reply today, and draft one."
6. **Reach it from anywhere.** Use your home network or a VPN such as Tailscale, so you can check briefs away from home ([remote access](/docs/configuration/remote-access)).

## Other Claude Duet alternatives

- **[OpenAI dots](https://learn.chatgpt.com/docs/dots)** are always-on ChatGPT agents, each with its own cloud computer. Since December 2 they're offered with ChatGPT Plus ($20 a month) and up, including in the EEA, the UK and Switzerland, with Plus accounts added gradually. See our [OpenAI dots alternative](/blog/openai-dots-alternative).
- **[Meta Muse](https://www.meta.com/help/subscriptions/1021145227643680/)** has a free tier and paid plans listed at $20 and $100 a month. It's in 49 countries, including the UK and the EU. Check yours in [Is Meta Muse available in your country?](/blog/meta-muse-not-available-in-your-country)
- **Grok Bot** comes with The X Subscription's Premium plan ($30 a month) and higher plans, in xAI's cloud. See our [open-source Grok Bot alternative](/blog/open-source-grok-bot-alternative).
- **Claude Cowork** is Anthropic's agent inside the main Claude app. You hand it tasks or put them on a schedule, and it works in Anthropic's cloud. It's offered in the UK and Europe, where Duet isn't. See our [Claude Cowork alternative that runs on your own server](/blog/claude-cowork-alternative).
- **Other open-source options** include MausBot, Rakazo, Hermes Agent and OpenClaw, compared in [best self-hosted AI agents](/blog/best-self-hosted-ai-agents).

## Which should you choose?

- **Choose OpenTeam if** you want your agents and their sign-ins on your own machine, want Claude or any other model including a local one, want a team of bots you can watch, or want routines that run on your exact schedule without spending a Claude plan's limits. It's also the one to pick in the UK or Europe, where Duet isn't offered yet.
- **Choose Claude Duet if** you pay for Claude in a supported country and want Anthropic to run your agent.
- **Choose OpenAI dots or Meta Muse if** you're already deep in ChatGPT or Meta's apps.

## Frequently asked questions

### Is Claude Duet open source?

No. Claude Duet is a proprietary, hosted Anthropic service. The `claude-duet` project on [GitHub](https://github.com/EliranG/claude-duet) is unrelated: it lets two developers share one Claude Code session. OpenTeam is an open-source alternative under GPL-3.0, at [github.com/raghavpillai/openteam](https://github.com/raghavpillai/openteam).

### Is there an open-source Claude Duet alternative?

Yes. OpenTeam gives you a proactive morning brief, routines that watch your apps, email drafts that wait for Send, and bots with their own computers, all self-hosted. It runs with Claude through your Claude plan or an Anthropic API key, or with ChatGPT, OpenAI, OpenRouter or a local model.

### Is Claude Duet available in the UK, Canada, India or the EU?

Canada and India, yes. The UK and the EU, not yet. Since December 10, 2026, Duet has been offered in 153 countries, based on where your paid plan is billed. Anthropic says it's working on the UK, the EEA and Switzerland and gives no date ([help center](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)). OpenTeam has no country list; your model provider's availability is the only regional limit.

### Does Claude Duet still have a waitlist?

No. Anthropic ended the waitlist on December 10, 2026. On a supported plan, you download the app for iPhone, Android or Mac, or open claude.ai/duet, and sign in.

### How much does Claude Duet cost?

There's no separate price. Duet is included with Claude Pro ($20 a month), Max ($100), Ultra ($200) and Team (from $25 a seat, or $20 billed annually). Its background checks count toward your plan's weekly limit. OpenTeam is free; you pay for the machine and model usage.

### Can I self-host Claude Duet?

No. Duet runs on Anthropic's cloud computers, and Anthropic offers no self-hosted edition or API for it. OpenTeam is a self-hosted Claude Duet alternative for your own computer, home server or cloud VM.

### Can I use Claude with OpenTeam?

Yes. Sign in with your Claude plan, or use an Anthropic API key, billed per token by Anthropic. Claude Max, Ultra and Team plans also include monthly API credits that work with a key from the Console organization you link.

## Try OpenTeam

Install the server with `curl -fsSL https://openteam.so/install | sh` on macOS or Linux, or `irm https://openteam.so/install.ps1 | iex` in Windows PowerShell, and guided setup follows. The [quickstart](/docs/getting-started/quickstart) walks you through your first bot, and the desktop and iPhone apps are on the [download page](/download).

---
title: "Rakazo vs OpenTeam: how two open-source agent teams work inside"
seoTitle: "Rakazo vs OpenTeam: open-source AI agent teams compared"
description: Rakazo vs OpenTeam, read from the code. Where each self-hosted AI agent runs, what asks before sending, what Docker downloads and where your data lives.
date: 2026-11-15
category: Comparisons
image: /blog/images/rakazo-vs-openteam-agent-loop.png
imageAlt: "Two diagrams side by side: in Rakazo the Pi agent loop runs in the API and worker and sends tool calls to a Team Computer, and in OpenTeam the Pi agent loop runs inside the bot computer next to each bot's screen"
related: best-open-source-grok-bot-alternatives, ai-agent-own-computer, best-self-hosted-ai-agents
---

**Rakazo vs OpenTeam comes down to where the agent lives. OpenTeam puts its self-hosted AI agents inside one Linux computer on your server, beside their files and browsers. Rakazo keeps the agent in its app and sends commands to a computer you choose, in Docker or the cloud. Both are free, open source and built on the same agent toolkit.**

We make one of these two, so weigh our view accordingly. The comparison comes from both projects' code and docs, not from a head-to-head run: Rakazo at [v0.11.0](https://github.com/elie222/rakazo/releases/tag/v0.11.0), its newest release for this post, and OpenTeam's current release. We counted the containers, added up the image downloads and read the rules that decide when a bot asks first.

![Two diagrams side by side. In Rakazo, the Pi agent loop sits in the API and worker and sends tool calls down to a Team Computer with three screens. In OpenTeam, the server hands whole turns to a bot computer that holds three screens and the Pi agent loop](/blog/images/rakazo-vs-openteam-agent-loop.png "The teal box is the agent itself. Everything else follows from where it sits. Diagram: OpenTeam.")

## Rakazo vs OpenTeam at a glance

Rakazo facts are from its [repository](https://github.com/elie222/rakazo/tree/v0.11.0) and docs at v0.11.0. OpenTeam facts are from its [docs](/docs/overview/architecture) and code.

| | OpenTeam | Rakazo |
|---|---|---|
| License | GPL-3.0 | Apache-2.0 |
| Agent engine | Pi, inside the bot computer | Pi, inside the API and worker |
| Bot computer | One per server, with a screen per bot | One per space with a screen per bot, or a private one |
| Where it runs | Docker on your machine or VM | Docker, Apple's container runtime, or a hosted provider |
| Admin rights for bots | Passwordless `sudo`; installs are kept | Regular user account |
| Email sends | Editable draft card you approve | Depends on the Ask, Auto or Never ask mode |
| Routines start on | A schedule or an email | Schedule, change watch, webhook, Git event, email, Slack |
| Models | One model for the whole server | Per bot and per routine |
| Group chats | Up to 6 bots | 2 to 10 bots |
| People | One account on all your devices | Accounts and shared spaces |
| Apps | macOS (Apple silicon), Linux, iPhone and iPad beta | Web, macOS, Windows, Linux, iPhone, Android |
| Docker download (ARM64) | 1.57 GB, compressed | 1.18 GB, compressed |
| Price | Free; you pay for the machine and model | Free self-hosted; hosted plans also sold |

## Where the agent runs

Both projects build on [Pi](https://github.com/earendil-works/pi), an MIT-licensed toolkit that runs the loop every agent needs: ask the model, run the tool it picked, show it the result, repeat. They put that loop in different places.

Rakazo's [computer runtime doc](https://github.com/elie222/rakazo/blob/v0.11.0/docs/computer-runtime.md) is direct about it: "Pi runs in the Rakazo API/worker process." The computer is a separate thing that receives commands. Because of that split, the computer can be swapped. The same bot can use a container on your server, a virtual machine on a recent Mac, or a machine at a [hosted provider](https://github.com/elie222/rakazo/blob/v0.11.0/docs/self-host-sandbox-providers.md) such as E2B or Daytona.

OpenTeam puts the loop inside the computer. When you send a message, the server queues a turn, and the bot computer runs the whole thing: model calls, terminal, browser and files. The server stores what comes back.

In practice, an OpenTeam bot works like someone sitting at their own desk. Its shell commands are local, its browser is on the same machine as its downloads, and a file that one bot saves in `/workspace` is there for the next one. There's one place to look when you want to know what a bot did, and one machine to back up.

## What's on each bot's computer

Both computers are Debian Linux desktops, version 13 in OpenTeam and 12 in Rakazo, with Chromium, Git, Python, ImageMagick and PDF tools. We compared the recipes: [Rakazo's Dockerfile](https://github.com/elie222/rakazo/blob/v0.11.0/infra/sandboxes/computer/Dockerfile) and [OpenTeam's](https://github.com/raghavpillai/openteam/blob/main/docker/computer.Dockerfile).

| | OpenTeam | Rakazo |
|---|---|---|
| Desktop | Xfce, with panel, file manager and text editor | Fluxbox, a minimal window manager |
| Office files | LibreOffice Writer, Calc, Impress and Draw | Pandoc and openpyxl |
| Media and scans | FFmpeg, ImageMagick and Tesseract OCR | ImageMagick |
| Code | Node.js, npm, gcc, uv, GitHub CLI | uv and GitHub CLI |
| Installing more | `sudo apt`, pip and npm, kept across updates | User-level tools; the Dockerfile says there's no privilege escalation |

OpenTeam's image comes with more of the everyday kit. A bot can open a Word file, convert a slide deck, read a scanned receipt or cut a video clip without installing anything first. If it needs something else, it runs `sudo apt install`, and OpenTeam [puts the package back](/docs/usage/computer) after an update.

![OpenTeam's full-size view of a bot's Linux desktop, with a ten-item packing list open in LibreOffice Calc and buttons below that read Watching and Take control](/blog/images/openteam-bot-desktop-libreoffice-calc.png "An OpenTeam bot made this packing list, then opened it in LibreOffice on its own desktop. Select Take control to use the mouse yourself. Image: OpenTeam.")

![What each Docker download contains. OpenTeam's 1,136 MB bot computer has Xfce, Chromium, LibreOffice, FFmpeg, Tesseract, Node.js, gcc and the Pi agent. Rakazo's 639 MB bot computer has Fluxbox, Chromium, Pandoc, openpyxl and PDF tools, and Pi runs in its 383 MB app image](/blog/images/rakazo-openteam-docker-images-contents.png "The two bot computers ship different tools, and Pi sits in a different image in each. Compressed ARM64 sizes, Rakazo v0.11.0 and OpenTeam's current release. Diagram: OpenTeam.")

We read the sizes from the container registries, counting a layer that two images share once. On an x64 server the totals are 1.60 GB for OpenTeam and 1.18 GB for Rakazo. Both take more space on disk once unpacked.

## What keeps running on your server

OpenTeam runs four main containers: server, worker, computer and PostgreSQL. Every bot shares that one computer container, so adding a bot adds a screen and a browser profile instead of another container. We suggest a machine with 8 GB of RAM.

Rakazo's [published Compose file](https://github.com/elie222/rakazo/blob/v0.11.0/infra/compose/docker-compose.images.yml) keeps five running: PostgreSQL, a supervisor, the API, a worker and the web app. The supervisor then starts bot computers as extra containers next to them, each capped at 2 GB of memory and 2 CPUs by default. Idle computers stop after 10 minutes and start again when a bot needs them.

OpenTeam's computer stays on. A browser tab that a bot left open in the morning is still there in the afternoon, and you can look at it whenever you like.

## When does a bot ask first?

This is the biggest difference in daily use, so we read the code as well as the docs.

In OpenTeam, the check sits on the messages that leave in your name. Email, Gmail, Slack and Mac Messages drafts appear as a card in the chat. You can edit the text or the recipients, then choose **Send** or **Discard** ([how drafts work](/docs/integrations/email)). You can allow particular recipients, or turn drafts off for one bot. Other tools run without a card, so give bots accounts with only the access they need.

Rakazo has one setting that covers many kinds of action. Its [approvals page](https://github.com/elie222/rakazo/blob/v0.11.0/docs/approvals.md) describes three modes:

- **Ask** shows a card before an action that changes something.
- **Auto** has a second model check the action against your request, and asks you when it doesn't fit.
- **Never ask** lets actions run without a card, apart from purchases and anything you've blocked.

New spaces [start in Auto](https://github.com/elie222/rakazo/blob/v0.11.0/docs/self-host-models.md), which behaves like Ask until an approval model is available. In [the code](https://github.com/elie222/rakazo/blob/v0.11.0/packages/core/src/action-approval.ts), the bot's shell, browser and file tools are on an exempt list, because they act on its own computer. Sending email, generating images and using your personal computer are on the list that needs approval.

![Flow diagram of a bot sending an email. In OpenTeam the draft becomes an editable card and the server sends it after you choose Send. In Rakazo the Ask mode shows an approval card, Auto has a model check it, and Never ask sends it](/blog/images/ai-agent-email-approval-paths.png "Both projects can hold an email for you. OpenTeam's card is also the editor. Diagram: OpenTeam.")

The two ideas suit different habits. OpenTeam's card is a draft you finish: fix a name, soften a sentence, send. Rakazo's card is a yes-or-no gate that covers more kinds of action.

## Routines, memory and your data

**Routines.** Ask an OpenTeam bot for a Monday report and it writes the routine itself. A routine can hold up to eight schedules, with a run history and a **Test run** button, and it can also start when [an email arrives](/docs/usage/routines). Rakazo's [routines](https://github.com/elie222/rakazo/blob/v0.11.0/docs/routines.md) work the same way on a schedule, and can also start from a watched file, a webhook, a GitHub event or a Slack message.

![Rakazo's app in dark mode: a sidebar of bots, the Inbox bot's chat with morning sweep reports, and a Routine panel set to weekdays at 7:00 AM with its run history](/blog/images/rakazo-routine-panel-inbox.png "A weekday routine beside the bot's chat in Rakazo. Image: Rakazo README (Apache-2.0).")

**Memory.** OpenTeam keeps two kinds of notes: what each bot has learned, and facts about you that every bot can use in direct chats. Rakazo gives each bot a [`MEMORY.md`](https://github.com/elie222/rakazo/blob/v0.11.0/docs/memory.md) of up to 4 KB plus shared notes for the space, and can connect services such as Supermemory or Honcho. We wrote about our own design in [how AI agent memory works](/blog/ai-agent-memory).

**Data.** In a local install, both keep chats in PostgreSQL on your machine and files in Docker volumes. The text you send still goes to whichever model provider you pick. If you choose a hosted computer in Rakazo, the bot's browser and working files live with that provider.

## Which should you choose?

**Choose OpenTeam if** you want a bot team that lives on your own server: one machine to watch, full desktops with office tools already installed, bots that can install what they need, and an editable draft before an email or text goes out.

**Choose Rakazo if** you want to pick the sandbox provider or give each bot a different model.

Rakazo launched on [Product Hunt](https://www.producthunt.com/products/rakazo) on November 15, but it's older than that: its first beta was tagged in August, and GitHub lists 23 releases up to v0.11.0. OpenTeam has shipped 18 tagged updates since its first release in October. Both move quickly, so read the release notes before you update either one.

If you'd like to see both running, our [open-source Grok Bot alternatives](/blog/best-open-source-grok-bot-alternatives) roundup installed an October build of Rakazo next to OpenTeam and gave them the same tasks.

## Frequently asked questions

### Is Rakazo free to self-host?

Yes. It's Apache-2.0, and you pay for your own model and machine. Rakazo also sells [hosted plans](https://rakazo.com/pricing). OpenTeam is free too, under GPL-3.0, and only comes in the self-hosted form.

### What is a good Rakazo alternative?

OpenTeam, if you want each bot on a full Linux desktop on your own server. [The best self-hosted AI agents](/blog/best-self-hosted-ai-agents) compares eight projects, including single-agent tools such as OpenClaw and Hermes Agent.

### Does Rakazo need Docker?

Usually. The published install asks for Docker Engine 26 or newer, Compose, curl and OpenSSL. The exception is the desktop app's **This computer** option on Apple silicon Macs with macOS 26, which [uses Apple's container runtime](https://github.com/elie222/rakazo/blob/v0.11.0/docs/desktop-mac-without-docker.md). OpenTeam's server uses Docker on macOS, Windows and Linux.

### Can I use local models with Rakazo or OpenTeam?

Yes, both accept an OpenAI-compatible endpoint, so a server such as Ollama works. [Running AI agents on local models](/blog/ai-agents-local-models) covers what to expect from OpenTeam.

### Can I move from Rakazo to OpenTeam?

There's no automatic import. Save the notes and files you want from Rakazo, put the files in an OpenTeam chat, and ask a bot to remember the notes and set up the same routines.

## Try OpenTeam

Run `curl -fsSL https://openteam.so/install | sh` on a Mac or Linux machine with Docker, or `irm https://openteam.so/install.ps1 | iex` on Windows. The [quickstart](/docs/getting-started/quickstart) takes you from there to a first bot, and the code is on [GitHub](https://github.com/raghavpillai/openteam).

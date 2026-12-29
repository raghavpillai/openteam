---
title: Grok Bot vs Meta Muse vs OpenAI dots, plus an open-source alternative
seoTitle: "Grok Bot vs Meta Muse vs OpenAI dots: which one to use"
description: Grok Bot, Meta Muse and OpenAI dots compared on price, regions, models, privacy and teamwork, plus OpenTeam, an open-source Grok Bot alternative.
date: 2026-10-09
updated: 2026-12-14
category: Comparisons
image: /blog/images/openteam-desktop.png
imageAlt: The OpenTeam desktop app showing a bot's chat, a live preview of its Linux screen and a weekday routine
related: openai-dots-alternative, meta-muse-uk-eu, best-self-hosted-ai-agents
---

**Grok Bot is for several bots that coordinate, from $30 a month. Meta Muse is a free phone-first agent, now in the US, UK, EU and many more countries. OpenAI dots is one always-on agent in ChatGPT, from $20 a month on Plus. OpenTeam is the open-source Grok Bot alternative: self-hosted AI agents on your hardware, with your choice of model.**

We build OpenTeam, an open-source (GPL-3.0) team of AI agents, so weigh our view accordingly. All three hosted products give an agent its own cloud computer that keeps working after you close the laptop. Every claim links to the vendor's own pages or to dated press, and we haven't run any of the three.

> **Updated December 14, 2026:** Dots came to ChatGPT Plus and to the EEA, the UK and Switzerland on December 2 ([OpenAI](https://openai.com/index/bringing-dots-to-more-people-in-chatgpt/)). Meta Muse opened in the UK, the EU, Brazil, South Korea and more. Cursor, which Grok Bot accounts and billing run through, was renamed Grok Build on November 30 ([SpaceXSI](https://grok.com/news/cursor-is-now-grok-build)), and xAI's docs now use the name SpaceXSI.

## Grok Bot vs Meta Muse vs OpenAI dots at a glance

Facts as of December 14, 2026, from each vendor's docs, plan pages and launch posts. "Not published" means the vendor hasn't said.

| | Grok Bot | Meta Muse | OpenAI dots | OpenTeam |
|---|---|---|---|---|
| Price and plan | The X Subscription's Premium ($30/mo) and up, or a Teams seat | Free with a limit; Power $20/mo; Maximum $100/mo | ChatGPT Plus ($20/mo), Pro (from $100/mo) or a Business seat (from $20) | Free (GPL-3.0); you pay for hardware and model usage |
| Where you can use it | Not published; its computers run in the US | US, Canada, UK, EU, Japan, Brazil, Australia and more | Supported ChatGPT regions, now with the EEA, UK and Switzerland | Wherever your model provider works |
| Model | Picked per request; no picker | Muse Spark; Muse Wonder announced for subscribers first | OpenAI models, chosen for you | Your choice for the server: OpenAI, Anthropic, OpenRouter or a compatible endpoint, including local |
| Where the agent runs | One cloud computer per user, shared by your bots | A cloud Linux VM per person | Its own cloud computer; optional link to your computers | Your machine: a Linux desktop per bot |
| Sign-ins | Vault, 1Password or a form the bot can't read; shared by your bots | Credential store the agent can't read | Private form, 1Password or ChatGPT's password manager | Sign in once for every bot; password forms the model can't read |
| Approvals | Auto Review with Custom Rules | Sentinel gates actions; every purchase needs you | Auto-review plus custom rules | Cards for email, Slack and texts; handoffs for CAPTCHA, 2FA, payment |
| Multiple agents | Many bots; group chats of 2–6; bot-to-bot messages | One Muse, with subagents | One personal dot, with background agents | Many bots; group chats of up to 6; bot-to-bot messages |
| Connected apps | Plugins (count not published) plus any website | Dozens of partners plus Shopify | 10,000+ plugins | Bundled plugins plus custom MCP servers |
| Routines | Schedules and events | Reminders and recurring tasks | Recurring tasks and events | Schedules and incoming email |
| Platforms | macOS, Windows, Linux, iOS, Android; X Chat rolling out; Slack for Team Bots | iOS, Android, web, Mac, WhatsApp | ChatGPT web, desktop, mobile; Slack; email; texting (Pro beta) | macOS (Apple silicon), Linux x64; iPhone and iPad beta |
| Training on your data | Follows your Grok Build privacy settings | On by default, with a switch to turn it off | Personal: your setting. Business: off by default | None by OpenTeam; you choose the model provider |

## Grok Bot

Grok Bot launched in beta on August 11, 2026 as an app for "always-on agents" that "have their own computer" ([launch post](https://grok.com/news/introducing-grok-bot)). SpaceXSI now lists it beside Grok Build, the new name for Cursor. Our [guide to the rename](/blog/cursor-renamed-grok-build-grok-bot) explains what happens to accounts.

- **Price and plan:** Included with The X Subscription's Premium ($30 a month), Super ($100) and Ultra ($200), and with every team seat, but not the $8 Plus plan ([SpaceXSI](https://docs.grok.com/x-subscription/pricing)). Usage comes from a weekly pool shared with Grok Build and the Grok apps, and prepaid credit covers anything past it. Legacy Grok Build plans, formerly Cursor's, and linked SuperGrok or X Premium+ accounts still include it ([FAQ](https://docs.grok.com/grok-bot/faq)).
- **Where you can use it:** Not published. The bots' computers run in the United States ([SpaceXSI](https://docs.grok.com/grok-bot/security)).
- **Model:** Grok Bot picks one for each task, from SpaceXSI or a third-party provider. There's no model picker, and it doesn't show which one it used ([FAQ](https://docs.grok.com/grok-bot/faq)).
- **Where the agent runs:** One persistent cloud computer per user. All your bots share it, each on its own screen, and the docs say not to treat separate bots as a security boundary ([SpaceXSI](https://docs.grok.com/grok-bot/computer-and-apps)).
- **Sign-ins:** A bot tries a login saved in Vault, then a connected password manager such as 1Password, then a Secure Form. Vault logins and form values are filled without the bot seeing them. It hands you the computer for single sign-on, passkeys, bank checks and CAPTCHAs it can't pass ([SpaceXSI](https://docs.grok.com/grok-bot/computer-and-apps)).
- **Purchases:** At checkout it can use a card from Vault, one you enter in a Secure Form, or a wallet such as Link, X Money or Shop Pay.
- **Approvals and safety:** Auto Review checks each action before it runs. When one needs your OK, a card offers **Allow once**, **Always allow** or **Deny**, and Custom Rules set standing limits ([SpaceXSI](https://docs.grok.com/grok-bot/approvals-security-and-privacy)).
- **Multiple agents:** Many bots in parallel, group chats of two to six, and direct bot-to-bot messages ([SpaceXSI](https://docs.grok.com/grok-bot/chat-and-collaboration)). Team Bots give a team one shared bot in the app or Slack.
- **Connected apps:** Apps such as Gmail, Notion and Slack, custom MCP servers, and the browser for everything else ([SpaceXSI](https://docs.grok.com/grok-bot/computer-and-apps)).
- **Routines:** Schedules, events, and checks on apps or web pages, up to 50 routines per bot and at least five minutes apart ([SpaceXSI](https://docs.grok.com/grok-bot/routine-triggers)).
- **Platforms:** Desktop apps for macOS, Windows and Linux, plus iPhone, iPad and Android. You can also reach your bots in X Chat, which is rolling out, or tag @bot on X. Bots can make phone calls and have their own email address. On December 11, the macOS app added Point and Chat for asking about what's on screen ([release notes](https://grok.com/product/bot/changelog)).
- **Training on your data:** Follows your account's privacy settings. Grok Bot needs cloud storage, so Legacy Privacy Mode isn't supported.

![The Grok Bot desktop app with an orchestrator bot messaging other bots and creating a routine, and a sidebar list of specialist bots](/blog/images/grok-bot-multi-bot-handoff.jpg "An orchestrator bot handing work to other bots and creating a routine. Screenshot: Grok Bot guide, xAI.")

## Meta Muse

Meta launched Muse on September 8, 2026 as a personal agent that lives on its own cloud computer, the Muse Secure VM ([Meta](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)).

- **Price and plan:** Free with a usage limit Meta doesn't quantify. Power is $20 a month for 500 million Muse tokens a week and 10 phone calls a day; Maximum is $100 for 3 billion and 20 calls ([Meta Help Center](https://www.meta.com/help/subscriptions/1021145227643680/)).
- **Where you can use it:** About 49 countries and territories by our count. It began in the US and [Canada](https://about.fb.com/news/2026/09/introducing-muse-small-business/), then added [Japan](https://about.fb.com/ja/news/2026/10/muse-personal-ai-agent-launches-in-japan/) and [Singapore](https://about.fb.com/news/2026/10/muse-is-now-available-in-singapore-the-worlds-first-personal-ai-agent-built-for-everyone/) in October, and [Mexico](https://about.fb.com/ltam/news/2026/12/haz-mas-y-haz-crecer-tu-negocio-con-muse-para-pequenas-y-medianas-empresas/), [Australia](https://about.fb.com/news/2026/11/muse-is-now-available-in-australia/) and the [UK](https://about.fb.com/news/2026/11/introducing-muse-in-the-uk-a-personal-ai-agent-you-control/) in November. December brought [Brazil](https://about.fb.com/br/news/2026/12/muse-o-agente-pessoal-de-ia-da-meta-chega-ao-brasil/) on the 3rd, the [27 EU countries](https://about.fb.com/news/2026/12/meet-muse-your-personal-ai-agent-now-in-the-eu/) and [Switzerland](https://x.com/Muse/status/2129985640980746473) on the 7th, and [South Korea](https://about.fb.com/ko/news/2026/12/meta-muse-launch-in-korea/), [New Zealand](https://x.com/Muse/status/2130783056785232035), [Hong Kong](https://x.com/Muse/status/2130847074552103313), [Taiwan](https://x.com/alexandr_wang/status/2130779361594986958), [six Gulf states](https://x.com/Muse/status/2130922118519128415), [Norway](https://x.com/Muse/status/2130922773182923013), [Iceland and Liechtenstein](https://x.com/Muse/status/2130924056975478895) around the 10th. We found no announcement for India.
- **Model:** Muse Spark, Meta's own model. In October Meta said the newer Muse Wonder "will soon power experiences in Muse," starting with subscribers ([Meta](https://about.fb.com/news/2026/10/introducing-muse-wonder-models/)).
- **Where the agent runs:** A dedicated, persistent Linux VM per person, with a browser you can watch and take over. Your files, memory and credentials live there ([Meta](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse)). Meta's help center also describes a [Confidential VM](https://www.meta.com/help/superintelligence/947796291517569/), which keeps your conversations and files out of Meta's sight. Its privacy policies still call it a future option, so check whether your account offers it.
- **Sign-ins:** Credentials sit in a separate store and are inserted at the network edge, so the agent never sees real passwords or tokens.
- **Approvals and safety:** A separate agent called Sentinel must approve every connector action and all network traffic. Purchases need your approval every time; for other tasks you choose whether Muse can act without asking, and for how long ([Meta](https://about.fb.com/news/2026/11/muse-is-rolling-out-to-more-people-around-the-world-muse-does-the-work-you-stay-in-control/)).
- **Multiple agents:** One Muse per person, which runs subagents. Meta hasn't described group chats of agents.
- **Connected apps:** "Dozens of partners" plus the Shopify catalog at launch, with Walmart, Best Buy, Notion and GitHub announced at Connect ([Meta](https://about.fb.com/news/2026/09/the-biggest-news-from-connect-2026/)).
- **Routines:** One-time reminders and recurring tasks you set by asking ([Meta Help Center](https://www.meta.com/help/artificial-intelligence/1484325780075655/)). Event triggers: not published.
- **Platforms:** iOS, Android, the web, WhatsApp and a Mac app ([Muse](https://muse.ai/)). Since November it has voice with an animated avatar for US users ([Meta](https://about.fb.com/news/2026/11/introducing-muse-ai-voice-expressive-avatars/)) and spaces, which are custom views Muse builds in the app ([Meta](https://about.fb.com/news/2026/11/introducing-spaces-customize-muse-app/)). On December 3, Meta announced Muse Charm, a small device made for talking to Muse ([Meta](https://about.fb.com/news/2026/12/meet-muse-charm-the-on-the-go-device-made-just-for-your-muse/)).
- **Training on your data:** The setting is on when you first use Muse, and you can turn it off at any time ([Meta Help Center](https://www.meta.com/help/superintelligence/2225571704857152/)). Meta says conversations aren't shared with its ad systems ([Meta](https://about.fb.com/news/2026/12/meet-muse-your-personal-ai-agent-now-in-the-eu/)).

![Muse chat showing the agent selecting cinema seats in its own browser after the user says book for 2](/blog/images/meta-muse-browser-task.png "Muse booking tickets in its own browser. Screenshot: muse.ai, Meta.")

## OpenAI dots

OpenAI launched dots on September 29, 2026 as "always-on agents" in ChatGPT, each with "their own cloud computer" ([OpenAI](https://openai.com/index/introducing-dots/)). On December 2 it added them to the $20 Plus plan and opened them to Europe.

- **Price and plan:** Included with ChatGPT Plus at $20 a month and Pro at $100, $200 or $500 ([OpenAI](https://learn.chatgpt.com/docs/pricing)). Business Standard seats are $25 a month, or $20 billed annually, and Premium seats $125, or $100 annually ([OpenAI](https://openai.com/index/premium-seats-chatgpt-business/)). Enterprise has dots on by default. Free and Go don't include them ([ChatGPT](https://chatgpt.com/pricing/)).
- **Limits:** Plus has a daily limit on a dot's work, raised for now, and OpenAI doesn't publish the number ([OpenAI](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot)). We collected each plan's wording, and a cost estimate, in our [dots alternative guide](/blog/openai-dots-alternative).
- **Where you can use it:** Supported ChatGPT regions, including the EEA, the UK and Switzerland, for people 18 and older. Plus access is rolling out gradually ([OpenAI](https://learn.chatgpt.com/docs/dots#access)).
- **Model:** A family of OpenAI models that began with GPT-6 Astra and is adding GPT-6.1 Terra. A dot "can draw on different models for different parts of its work" ([OpenAI](https://learn.chatgpt.com/docs/dots)).
- **Where the agent runs:** Its own cloud computer and browser, which keep working while your devices are off. You can also connect more than one of your own computers ([OpenAI](https://learn.chatgpt.com/docs/dots/computers-and-apps)).
- **Sign-ins:** A private form sends credentials to the cloud browser, outside the conversation. With your approval, a dot can fill a login from your personal 1Password vault or ChatGPT's password manager.
- **Purchases:** ChatGPT Wallet lets a dot check out with your card after you approve each purchase. It's for Plus and Pro users in the US ([OpenAI](https://help.openai.com/en/articles/20001654-making-purchases-with-chatgpt-wallet)).
- **Approvals and safety:** Auto-review checks actions that could affect your accounts or share information. Custom rules let a dot act, ask first or hand a step to you, and changing a password always stays with you ([OpenAI](https://learn.chatgpt.com/docs/dots/controls)).
- **Multiple agents:** One personal dot per person, which splits work among background agents.
- **Connected apps:** More than 10,000 plugins in ChatGPT's directory, by OpenAI's count.
- **Routines:** Recurring tasks on a saved schedule, and event monitoring where a connected service supports it ([OpenAI](https://learn.chatgpt.com/docs/dots/tasks-and-memory)).
- **Platforms:** ChatGPT on the web, desktop and mobile apps (not mobile web), voice calls you start, and Slack ([OpenAI](https://learn.chatgpt.com/docs/dots/channels)). Texting is a beta for some Pro users in the US, Canada and Mexico. Since December 8, a dot can have its own email address, rolling out to Pro and Business first ([release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)).
- **Training on your data:** Business, Enterprise and Edu content isn't used by default. On personal plans, your ChatGPT data controls decide.

![A dot offering to fix a bug in chat while its cloud browser shows a release workspace](/blog/images/openai-dots-chat-and-cloud-computer.png "A dot working in its own cloud browser beside the chat. Screenshot: OpenAI dots launch post, OpenAI.")

## What all three have in common

- **The vendor runs the computer.** Your agent's files, browser and website sessions sit on a machine the vendor operates.
- **The vendor picks the model.** None lets you choose another model or run a local one.
- **Usage is metered in the vendor's units.** Grok Bot has a weekly pool, Muse has tokens, and dots have a daily limit without a published number.
- **Websites can still say no.** Amazon blocked Muse from its store in September, saying apps that buy on customers' behalf "should operate openly" ([The Star, via Bloomberg](https://www.thestar.com.my/tech/tech-news/2026/09/22/amazon-blocks-metas-muse-ai-agent-from-its-retail-site)). SpaceXSI and OpenAI both say some sites block their cloud browsers.

## The open-source Grok Bot alternative

OpenTeam is an open-source, self-hosted alternative to all three, and closest to Grok Bot: bots with their own computers, group chats, bot-to-bot messages and routines, with agent tools and built-in skills built for compatibility with Grok Bot's. The difference is that it runs on hardware you control; [Introducing OpenTeam](/blog/introducing-openteam) covers the design. Here's what changes:

- **Where it runs.** The server runs in Docker on a Mac, Windows or Linux machine: your computer, a home server or a cloud VM. Each bot gets its own persistent Linux desktop with Chromium and a terminal, which you can watch live and take over.
- **Which model.** You choose the model for the whole server: a ChatGPT or Claude plan sign-in, an OpenAI, Anthropic or OpenRouter key, or any OpenAI-compatible endpoint, including Ollama, LM Studio and vLLM ([models](/docs/configuration/models)).
- **Where your data lives.** Conversations, files, memory and website sign-ins stay on your server. Model requests go to the provider you choose ([privacy](/docs/configuration/privacy)), and a local model keeps them at home.
- **Where you can use it.** Anywhere your model provider works.
- **What it costs.** The software is free; you pay for the machine and the model usage.
- **Teamwork.** Group chats of up to six bots take turns, and bots also message each other directly and delegate to subagents.
- **Routines** run on the server on a schedule or when an email arrives, so the apps can be closed. On a machine that stays on, such as a Mac mini or a VM, bots keep working around the clock.

![The OpenTeam desktop app with a bot's chat, a live preview of its screen and a weekday routine](/blog/images/openteam-desktop.png "Each bot has a chat, a live view of its own Linux desktop, and its routines. Image: OpenTeam.")

## Which one should you use?

- **Choose OpenTeam if** you want a team of bots on hardware you control, each with its own computer, and any model provider, including a local one.
- **Choose Grok Bot if** you want hosted bots that split work in group chats and already pay for The X Subscription, Grok Build or SuperGrok.
- **Choose Meta Muse if** Meta offers it in your country and you want a free phone agent for email, bookings and shopping.
- **Choose OpenAI dots if** you already pay for ChatGPT and want one agent that knows your ChatGPT context.

Weighing Anthropic's agent instead? See our [Claude Cowork alternative that runs on your own server](/blog/claude-cowork-alternative).

## Frequently asked questions

### Is there an open-source Grok Bot alternative?

Yes. OpenTeam is an open-source (GPL-3.0), self-hosted Grok Bot alternative. Each bot gets its own Linux computer, up to six bots share a group chat, and routines run on a schedule. It uses a ChatGPT or Claude plan, an OpenAI, Anthropic or OpenRouter key, or a local model, and email and Slack drafts wait for your Send.

### Is Grok Bot free?

No, but you can try it. The trial is a usage credit with a 7-day window. After that, Grok Bot comes with The X Subscription from Premium at $30 a month, or with a legacy Grok Build plan (formerly Cursor) or a linked SuperGrok or X Premium+ subscription.

### Is Meta Muse available in the UK and Europe?

Yes. It opened in the UK on November 23, 2026 ([Meta](https://about.fb.com/news/2026/11/introducing-muse-in-the-uk-a-personal-ai-agent-you-control/)), in all 27 EU countries on December 7 ([Meta](https://about.fb.com/news/2026/12/meet-muse-your-personal-ai-agent-now-in-the-eu/)), and then in Switzerland, Norway, Iceland and Liechtenstein. Our [Muse guide for the UK and EU](/blog/meta-muse-uk-eu) covers what it can reach there.

### Can I use OpenAI dots in the UK or EU?

Yes, since December 2, 2026, on Plus, Pro and Business plans. Plus access is rolling out gradually, so your account may not show it yet. ChatGPT Wallet, which lets a dot pay at checkout, is US-only.

### Can I use a local model with Grok Bot, Muse or dots?

No. Each vendor chooses the model, and none runs local models. A self-hosted team such as OpenTeam can point at Ollama, LM Studio or vLLM.

### Which one supports multiple agents working together?

Grok Bot and OpenTeam. Both have group chats of up to six bots and direct bot-to-bot messages. Muse is one agent with subagents, and dots is one personal agent per person with background agents.

## Try OpenTeam

Install the server with one command on macOS or Linux, or with `irm https://openteam.so/install.ps1 | iex` in Windows PowerShell; guided setup follows.

```sh
curl -fsSL https://openteam.so/install | sh
```

The [quickstart](/docs/getting-started/quickstart) walks through your first bot, and the desktop and iPhone apps are on the [download page](/download).

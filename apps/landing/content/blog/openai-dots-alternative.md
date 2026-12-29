---
title: An open-source OpenAI dots alternative you host yourself
seoTitle: "OpenAI dots alternative: open source, on your own server"
description: "Dots now come with ChatGPT Plus at $20 a month. See each plan's published limits, and what an open-source OpenAI dots alternative costs on your own server."
date: 2026-12-02
category: Comparisons
image: /blog/images/openai-dots-plans-price-limits.png
imageAlt: A table of ChatGPT plans showing that Free and Go have no dot, while Plus at $20, Business Standard at $25, Pro from $100 and Business Premium at $125 include one, with no published number for a dot's daily limit
related: grok-bot-vs-meta-muse-vs-openai-dots, microsoft-copilot-autopilot-vs-openteam, self-host-ai-agents
---

**An open-source OpenAI dots alternative is OpenTeam: self-hosted AI agents that run on your own machine, with the model you choose. OpenAI brought dots to ChatGPT Plus, at $20 a month, on December 2. A dot is one hosted assistant in OpenAI's cloud. OpenTeam is free software for running several bots, and you pay for the model and the machine.**

We build OpenTeam, and we didn't test dots. Everything here about them comes from OpenAI's announcement, help center and docs. OpenTeam's costs come from tasks we ran and were billed for.

![A table of ChatGPT plans: Free and Go have no dot; Plus at $20, Business Standard at $25, Pro at $100, $200 or $500 and Business Premium at $125 include one; the daily limit on a dot's work isn't published for any of them](/blog/images/openai-dots-plans-price-limits.png "Every plan from Plus up includes a dot. None comes with a published number for how much it can do. Diagram: OpenTeam, from OpenAI's pricing and help pages.")

## What is a dot?

OpenAI calls dots "proactive personal assistants that can take on ongoing responsibilities" ([OpenAI](https://openai.com/index/bringing-dots-to-more-people-in-chatgpt/)). In practice, a dot is an agent inside ChatGPT that keeps working between conversations. It has its own computer and browser in OpenAI's cloud, so your laptop can be closed ([dots docs](https://learn.chatgpt.com/docs/dots)).

You give it a responsibility, such as tracking the decisions for an event. It can wake itself up, watch connected apps, run recurring tasks and start background agents. You talk to it in ChatGPT or Slack, or call it. Texting is a beta for some Pro users.

Each person gets one personal dot. OpenAI picks the models. The docs say a dot "can draw on different models for different parts of its work," with GPT-6.1 Terra joining the family that began with GPT-6 Astra.

## Which ChatGPT plans include dots, and what are the limits?

The December 2 announcement did two things. It added dots to Plus, and it opened dots on every eligible plan to the European Economic Area, the UK and Switzerland.

| Plan | Price a month | Dot included | What OpenAI publishes about limits |
|---|---|---|---|
| Free, Go | $0, $8 | No | Not applicable |
| Plus | $20 | Yes, rolling out gradually | A daily limit on the dot's work, "temporarily raised," with no number |
| Business Standard | $25 a seat, or $20 billed annually | Yes, one per member | "Usage limits apply," with no number |
| Pro | $100, $200 or $500 | Yes | Chatting with your dot doesn't count toward ChatGPT limits; an unnumbered "allowance for deeper work" |
| Business Premium | $125 a seat, or $100 billed annually | Yes | Same as Pro; OpenAI says the seat has five times Standard's usage |
| Enterprise | Contract | Yes, on by default | No fee for the dot through January 13, 2027; billed from January 14 |

Sources: [ChatGPT pricing](https://chatgpt.com/pricing/), [plan prices](https://learn.chatgpt.com/docs/pricing), [Business seats](https://openai.com/index/premium-seats-chatgpt-business/), [dots access](https://learn.chatgpt.com/docs/dots#access) and the [dots help article](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot). You must be 18 or older on a personal plan.

![OpenAI's docs listing who can use dots: Pro, Plus rolling out gradually, Business Premium, Business Standard with one dot per member, and Enterprise, followed by a paragraph on what counts toward usage limits](/blog/images/openai-dots-access-docs.png "Plus access is rolling out gradually, so a paid account may not show a dot yet. Screenshot: Meet dots, ChatGPT Learn, OpenAI.")

### What happens when you reach the dots limit on Plus?

You can keep chatting, but the dot "can't start new tasks in other threads until your limit resets." OpenAI also says the raised limit "may go down in the future."

There is one set of numbers nearby. Work a Plus dot starts in ChatGPT Work or Codex counts toward those tools' limits, and OpenAI does estimate those. On Plus and Business Standard, it lists 15 to 160 local messages per five hours with GPT-6.1 Sol, 35 to 285 with GPT-6.1 Terra and 5 to 45 with GPT-6 Astra ([pricing docs](https://learn.chatgpt.com/docs/pricing)). Cloud tasks can use more. That tells you about Codex sessions, not how many jobs a dot can take on in a day.

## What can a dot sign in to and buy?

**Apps.** OpenAI counts more than 10,000 plugins and names OpenTable, Instacart, DoorDash, Walmart, Best Buy, Figma and HubSpot among the services a dot works with.

**Websites.** When a site needs a login, the dot sends you a private form, and what you type goes to its cloud browser outside the chat. With your approval it can also fill a login saved in your personal 1Password vault or ChatGPT's password manager. Some sites block cloud browsers, and OpenAI suggests trying a connected computer when that happens ([computers and apps](https://learn.chatgpt.com/docs/dots/computers-and-apps)).

**Purchases.** A dot can check out with ChatGPT Wallet, which is for Plus and Pro users in the United States. You need a US-issued American Express, Chase, Mastercard or Visa card and a US billing address. You approve every purchase with Face ID, Touch ID or similar, and the shop gets a virtual card number ([Wallet help](https://help.openai.com/en/articles/20001654-making-purchases-with-chatgpt-wallet)). The European launch doesn't include Wallet.

## Dots and OpenTeam side by side

![A two-part diagram. With dots, your phone and laptop talk to OpenAI's cloud, which holds the dot, its computer, the model, your files and sign-ins. With OpenTeam, your phone and laptop talk to your own server, which holds three bots with their own screens, shared files and sign-ins, and only model requests go out to the provider you choose or stay local](/blog/images/openai-dots-vs-openteam-where-it-runs.png "The main difference is which box holds your files and sign-ins. Diagram: OpenTeam.")

| | OpenAI dots | OpenTeam |
|---|---|---|
| Where it runs | OpenAI's cloud; you can also connect your own computers | Your Mac, Windows or Linux machine, home server or cloud VM |
| Agents | One personal dot, with background agents | Several bots, each with its own Linux desktop; up to six in a group chat |
| Model | OpenAI's, chosen for you | One you pick for the server: OpenAI, Anthropic, OpenRouter or your own endpoint, including a local one |
| Files and website sign-ins | In the dot's cloud computer | On your server |
| Scheduled and event work | Recurring tasks, plus events where a connected service supports them | Routines on a schedule or when an email arrives |
| Approvals | Automatic review plus custom rules | A card for email, Slack messages and texts you approve before they go; you can take over any screen |
| Apps | ChatGPT on web, desktop and mobile | macOS (Apple silicon), Linux x64, and an iPhone and iPad beta |
| Source code | Not published | [GPL-3.0 on GitHub](https://github.com/raghavpillai/openteam) |
| Price | $20 a month and up | Free; you pay for the model and the machine |

## Why choose a self-hosted OpenAI dots alternative?

**Your files and sign-ins stay on a machine you run.** Conversations, files, memory and browser sessions are stored on your server. Model requests go to the provider you choose, and each connected service sees what you use it for. The [privacy page](/docs/configuration/privacy) lists what leaves and why.

**You choose the model, and can change it.** Open **Settings → Model**, pick another one and choose **Apply**. Every bot on the server uses it from the next message. If a new release does your work for half the price, you don't wait for a vendor to adopt it. The [model provider guide](/docs/configuration/models) covers hosted keys and local servers such as Ollama.

**Bots can split the work.** Put up to six in a group and give each a role. They take turns, read each other's messages and share one `/workspace` folder. One can collect sources while another checks the sums.

![An OpenTeam group chat called Team offsite where Scout lists three venues, Ledger adds tax and catering in a table and finds two under $9,000, and Mira recommends Cedar Hall and saves a brief](/blog/images/openteam-three-bots-plan-offsite.png "Three bots on one job: Scout finds venues, Ledger checks the budget and Mira writes it up from shared files. Sample data. Image: OpenTeam.")

**You can read and change the code.** GPL-3.0 lets you inspect it, modify it and keep running the version you have. Nobody can move a feature to a higher plan on your own server.

## What does each one cost for a month?

A dot has a flat price and a limit you can't see in advance. OpenTeam has no plan price, so the bill follows the work.

To estimate that bill we used our own runs. Six agent tasks (a site login and data pull, sourced research, a data job with a chart, a scheduled routine and two coding jobs) averaged **$0.113 a task with GPT-6.1 Terra** and **$0.221 with GPT-6.1 Sol**, as billed by OpenRouter. Each task ran once per model, and the [Terra and Sol comparison](/blog/gpt-6-1-terra-vs-sol-ai-agents) has every result.

A computer you already own adds power. At an assumed 20 W average, a month is 14.4 kWh. At 18.17 cents per kWh, the US home average for September ([EIA](https://www.eia.gov/electricity/monthly/epm_table_grapher.php?t=epmt_5_6_a)), that's $2.62, which we round to $3.

| Tasks a day | OpenTeam with Terra | OpenTeam with Sol |
|---|---|---|
| 2 | 60 × $0.113 + $3 = **$10** | 60 × $0.221 + $3 = **$16** |
| 5 | 150 × $0.113 + $3 = **$20** | 150 × $0.221 + $3 = **$36** |
| 10 | 300 × $0.113 + $3 = **$37** | 300 × $0.221 + $3 = **$69** |
| 20 | 600 × $0.113 + $3 = **$71** | 600 × $0.221 + $3 = **$136** |

![A line chart of monthly cost by tasks per day. OpenTeam with GPT-6.1 Terra crosses the $20 Plus line at 5 tasks a day and reaches $71 at 20. With GPT-6.1 Sol it crosses $20 at about 2.6 tasks and $100 at about 15](/blog/images/openai-dots-vs-self-hosted-cost-by-task.png "Self-hosted cost rises with use; the plan lines are flat but capped. Our estimate, from six billed tasks per model. Diagram: OpenTeam.")

So two Terra tasks a day cost about half of Plus, and five cost the same. Ten a day comes to about a third of the cheapest Pro plan. The flat lines aren't a like-for-like amount of work, because OpenAI doesn't say how many tasks they cover, and Plus includes the rest of ChatGPT too.

If you'd rather rent the machine, add its price. An 8 GiB, 4 vCPU Basic droplet at DigitalOcean is [$48 a month](https://www.digitalocean.com/pricing/droplets), so five Terra tasks a day would come to about $65 without the home power. Your tasks will be bigger or smaller than ours.

## A dot, or agents of your own?

Go with OpenTeam if you want several agents that hand work to each other, files and sign-ins on your own machine, and a model you can swap, including a local one. A dot suits people who already pay for ChatGPT and want one hosted assistant inside it.

Looking at other hosted agents too? We compare [Grok Bot, Meta Muse and dots](/blog/grok-bot-vs-meta-muse-vs-openai-dots) on regions, prices and privacy.

## Frequently asked questions

### Are dots included in ChatGPT Plus?

Yes, since December 2, 2026, for people 18 and older in supported regions. Access is rolling out gradually, so an eligible account may not have it yet. Free and Go don't include dots.

### Can I use dots in the UK or EU?

Yes. Dots opened to the EEA, the UK and Switzerland on December 2 on Plus, Pro and Business plans. ChatGPT Wallet, the checkout feature, is still US-only.

### Is there an open-source version of dots?

OpenAI offers dots only as part of ChatGPT. OpenTeam is a separate GPL-3.0 project that does a similar job on your own server: persistent bots with their own computers, memory, connected apps and scheduled work.

### Can I run a dot with a local model?

No. OpenAI chooses the models behind dots. OpenTeam connects to a local server such as Ollama, or any endpoint that speaks the OpenAI, Anthropic or Google API formats and supports tool calling.

### How many dots can I have?

One personal dot per person, or one per member in a Business workspace. The dot can run background agents for parallel work. In OpenTeam you create as many bots as your machine can handle.

## Try OpenTeam

Install the server with `curl -fsSL https://openteam.so/install | sh` on macOS or Linux, or `irm https://openteam.so/install.ps1 | iex` in Windows PowerShell. It runs in Docker, and the [installation guide](/docs/getting-started/installation) lists what your machine needs. Then connect a model in the app and give your first bot a job.

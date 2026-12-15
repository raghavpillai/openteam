---
title: "What Grok Bot costs under The X Subscription, vs running your own"
seoTitle: "Grok Bot price: The X Subscription plans and what's included"
description: Grok Bot needs The X Subscription's $30 Premium plan or higher, not the $8 Plus. What the weekly pool covers, Claude and GPT billing, and self-hosting costs.
date: 2026-11-01
updated: 2026-12-14
category: Comparisons
image: /blog/images/x-subscription-plans-table-december.png
imageAlt: A table of The X Subscription's plans, from Free and Plus without Grok Bot to Premium, Super, Ultra and Teams with it, with each plan's usage pool, third-party model billing and the older Cursor plan it maps to
related: open-source-grok-bot-alternative, cursor-renamed-grok-build-grok-bot, self-host-ai-agents
---

**Since October 12, Grok Bot has come with The X Subscription's Premium plan at $30 a month, or $300 a year, and the higher Super and Ultra tiers. The $8 Plus plan doesn't include it. Its usage comes out of one weekly pool shared with Grok Build (the new name for Cursor) and the Grok apps, and the size of that pool isn't published. OpenTeam, our self-hosted AI agent app, is free; in our estimates, a machine and a model cost about $23 to $68 a month.**

We build OpenTeam, so weigh our view accordingly. Grok Bot prices come from the vendor's own pricing page and docs. We didn't buy a plan. OpenTeam's numbers come from tasks we ran for this post's first version, and the machine prices from each provider's public price list.

> **Updated December 14, 2026:** Cursor was renamed Grok Build on November 30 ([SpaceXSI](https://grok.com/news/cursor-is-now-grok-build), formerly xAI). Plans, prices and what includes Grok Bot haven't changed. We updated the names, the quotes and the links, since the docs moved to docs.grok.com. Our [guide to the rename](/blog/cursor-renamed-grok-build-grok-bot) covers accounts and sign-in.

![A table of The X Subscription's plans: Free and Plus without Grok Bot, Premium at $30, Super at $100 and Ultra at $200 with Grok Bot and four, 15 and 50 times Plus usage, and Teams at $30 to $200 a seat](/blog/images/x-subscription-plans-table-december.png "Grok Bot starts at Premium. Diagram: OpenTeam.")

## Grok Bot pricing at a glance

[The X Subscription](https://grok.com/news/x-subscription) arrived on October 12: "Grok, Grok Bot, Cursor, and X Premium in one plan." New customers start there, and the prices are the same on December 14 as at launch. Its [pricing docs](https://docs.grok.com/x-subscription/pricing) put Grok Bot "on Premium, Super, and Ultra," and say "Plus does not include Grok Bot."

| Plan | Monthly | Annual | Grok Bot | Included usage |
|---|---|---|---|---|
| Free | $0 | $0 | No | Limited |
| Plus | $8 | $80 | No | Base |
| Premium | $30 | $300 | Yes | 4x Plus |
| Super | $100 | $1,000 | Yes | 15x Plus |
| Ultra | $200 | $2,000 | Yes | 50x Plus |
| Teams | $30, $100 or $200 a seat | Not listed | Every paid seat | Matches the seat's tier |

Prices exclude tax. Grok Bot "[does not have a separate subscription](https://docs.grok.com/grok-bot/faq#how-do-refunds-work-for-grok-bot)," in the vendor's words. Some accounts can try it first: the [FAQ](https://docs.grok.com/grok-bot/faq#is-there-a-free-trial) describes the trial as "a usage credit, and a 7-day window also applies." One big task can use all of it.

## What changed from the old Cursor plans

Existing Cursor, SuperGrok and X Premium subscribers keep their plans unless they switch, and switching is permanent. The [legacy plan page](https://docs.grok.com/build/agents-window/account/pricing/legacy-cursor-plans) maps each old plan to its nearest new one:

| Older Cursor plan | Price | Grok Bot | Nearest X Subscription plan |
|---|---|---|---|
| Hobby | Free | No | Free |
| Pro | $20 | Yes | Premium, $30 |
| Pro+ | $60 | Yes | Super, $100 |
| Ultra | $200 | Yes | Ultra, $200 |
| Teams Standard | $40 a user | Yes | Premium seat, $30 |
| Teams Premium | $120 a user | Yes | Super seat, $100 |

So a new customer now pays $30 for Grok Bot where Pro used to cost $20. In exchange, the launch post says Premium carries "the benefits of SuperGrok, Cursor Pro, and X Premium+, previously $90/month combined." The legacy plan page says each new tier "includes at least twice as much coding usage with first-party models as the legacy plan it replaces."

The billing model changed as well:

- **One weekly pool, not two monthly ones.** Older plans have separate First-party models and Other Models pools that reset monthly. The new pool resets weekly and covers Grok too.
- **Prepaid credit, not a bill afterwards.** Past the pool, you pay from prepaid credit with optional Auto Top-up and a monthly cap ([prepaid balance](https://docs.grok.com/x-subscription/prepaid-balance)). Older plans bill on-demand usage at the end of the month.
- **No included third-party allowance.** The new plans drop the Other Models pool, so Claude and GPT in Grok Build are paid separately.
- **Account links are for older plans.** Linking a SuperGrok or X Premium+ subscription to get Grok Bot usage works on those accounts. On The X Subscription "[there's nothing to link](https://docs.grok.com/grok-bot/faq#which-grok-plans-can-i-link)."

## What the weekly pool covers

The pool is shared "across everything on your subscription: Agent in the editor, the Grok Build TUI, Cloud Agents, Grok Bot, and the Grok apps," according to the [models and pricing](https://docs.grok.com/build/agents-window/models-and-pricing) page. It resets weekly. "Usage rates vary by product," and the Grok API is billed separately.

What you can't find is the size. The plans are described only relative to each other, Plus as "Base" and Premium as "4x" that, with no token or dollar figure. That makes it impossible to say in advance how many Grok Bot tasks $30 buys. A busy week of coding in Grok Build can also leave less for your bots, since both draw on the same pool.

For usage beyond the pool, the same page lists model rates. Grok 4.7, for example, costs $2 per million input tokens, $0.50 for cached input and $6 for output.

## Where Claude and GPT usage is billed

**In Grok Build, the former Cursor editor,** third-party models "like Claude and Gemini aren't part of the included pool." GPT models are outside it too: the pool covers Grok and Composer. On Premium and above, they cost "the model's API list price from the first request, paid from your prepaid credit." Plus and Free can't use them at all, and team plans add a token rate on eligible models.

**In Grok Bot,** you don't pick a model. The [FAQ](https://docs.grok.com/grok-bot/faq#can-i-pick-the-model) says each task goes to "a first-party SpaceXSI model or a third-party model," and usage views record it "as Grok Bot usage, not by provider or model name." It all comes out of the same weekly pool.

![The pricing page with five plan cards: Free at $0, Plus at $8 with a shared AI usage pool, Premium at $30 with 4x more usage and Grok Bot first in its feature list, Super at $100 with 15x and Ultra at $200 with 50x](/blog/images/x-subscription-pricing-page-december.png "Grok Bot first appears in the Premium column. Screenshot: Pricing, grok.com.")

## What it costs to run your own team

OpenTeam is free and open source (GPL-3.0). You pay for a machine that stays on, a model provider and any services you connect. It runs in Docker on macOS, Windows or Linux and recommends 8 GB of RAM ([installation](/docs/getting-started/installation)).

**The model** is the part that varies. You choose it for your bots in **Settings → Model** ([model providers](/docs/configuration/models)). You can sign in with a ChatGPT or Claude subscription, use an OpenAI, Anthropic or OpenRouter key, or point it at a model server of your own.

To price the API route, we ran five everyday tasks on OpenTeam in late October, through OpenRouter at medium reasoning. They were a browser login and data pull, a research table with sources, a data analysis with a chart, setting up a weekday routine and a small coding job with tests. We added up the recorded cost of every model call, helpers included.

| Model, via OpenRouter | List price per million tokens | Cost per task | Average |
|---|---|---|---|
| GPT-6.1 Sol | $2 input, $10 output | $0.12 to $0.26 | $0.19 |
| GPT-6.1 Terra | $1 input, $5 output | $0.08 to $0.16 | $0.11 |

Nearly all the tokens were cached input that bots reread on every step, billed at a twentieth of the input price. The biggest share of the bill, about 60% across Sol's five tasks, was for writing new context into that cache, at $2.50 per million tokens for Sol and $1.25 for Terra ([Sol](https://openrouter.ai/openai/gpt-6.1-sol) and [Terra](https://openrouter.ai/openai/gpt-6.1-terra) on OpenRouter).

**The machine** is either one you already own or a cloud VM. A Mac mini with an M4 chip draws 4 W idle and 65 W at most, by [Apple's figures](https://support.apple.com/en-us/103253). At an assumed 20 W average and the US average of 18.16 cents per kWh in August ([EIA](https://www.eia.gov/electricity/monthly/epm_table_grapher.php?t=epmt_5_6_a)), that's about $3 a month. DigitalOcean's 8 GiB, 4 vCPU Basic droplet costs [$48 a month](https://www.digitalocean.com/pricing/droplets).

![A bar chart of monthly costs: Grok Bot on Premium at $30 and on Super at $100, then OpenTeam estimates of about $23 for a Mac mini you own with ChatGPT Plus, $35 with GPT-6.1 Terra at 10 tasks a day, $61 with GPT-6.1 Sol at 10 tasks a day, $65 for a cloud VM with Sol at 3 tasks a day, and $68 for a cloud VM with ChatGPT Plus](/blog/images/x-subscription-vs-self-hosted-monthly-cost-december.png "Our estimates, using the per-task costs above. Diagram: OpenTeam.")

These are estimates for a 30-day month. Your tasks will be bigger or smaller than ours.

### A computer you already own, with a ChatGPT plan

About $23: $20 for [ChatGPT Plus](https://chatgpt.com/pricing/) and $3 of power. You don't pay per token; the plan's usage limits apply instead, and OpenAI doesn't publish them as token counts either. OpenTeam's ChatGPT sign-in uses the same connection as Codex. OpenAI's [help center](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits) says that "Starting in December, Plus, Pro, and Business plans' usage allowance will be shared across ChatGPT and Codex." Once your account has that change, your own chats and your bots share one allowance, much like Grok Bot and Grok Build do.

### The same computer, paying per task

At 10 tasks a day, GPT-6.1 Terra comes to about $32 and Sol about $58, plus power: roughly $35 and $61. You pay for each call, so there's no pool to run out of, and you can see what each task cost.

### A cloud VM

With Sol at 3 tasks a day it's about $65, or $68 with ChatGPT Plus. A VM suits you when you want bots running on a machine that isn't in your house.

## Where running your own makes sense

- **You already have the hardware.** A spare Mac mini or home server plus a $20 ChatGPT plan costs less than Premium, and our [self-hosting guide](/blog/self-host-ai-agents) covers the setup.
- **You want to choose the model.** OpenTeam works with any provider, including a local model. Grok Bot picks the model for you.
- **You want to see every token.** Pay-per-use providers show what each task cost. Grok Bot's pool is a relative number.
- **You want the data on your machine.** Conversations, files, memory and website sign-ins stay on your server, and only what each task needs goes to your model provider ([privacy](/docs/configuration/privacy)).

Our [open-source Grok Bot alternative](/blog/open-source-grok-bot-alternative) comparison covers the features side by side.

## Which should you pick?

- **Choose OpenTeam with a ChatGPT or Claude plan if** you have a computer that stays on and want a flat monthly cost.
- **Choose OpenTeam with pay-per-use if** you want to pick the model and see each task's cost.
- **Choose Grok Bot if** you already pay for Grok Build (formerly Cursor) or Grok and want it in the same bundle.

## Frequently asked questions

### How much does Grok Bot cost?

$30 a month at the lowest, on The X Subscription's Premium plan, or $300 a year. Super is $100 and Ultra $200 a month, with larger pools. Teams seats cost the same per seat, and taxes are extra.

### Is Grok Bot included in the $8 Plus plan?

No. Plus covers Grok Build with the vendor's own models, the Grok apps and some X features, but not Grok Bot or third-party models. Grok Bot starts at Premium.

### Is Grok Bot free?

No, but some accounts are offered a trial. It's a usage credit with a 7-day window, and it ends when either runs out.

### Does Grok Bot use Claude or GPT, and do I pay extra for it?

Grok Bot picks the model itself, which can be a third-party one, and its work counts against your weekly pool like any other Grok Bot usage. Choosing Claude or GPT yourself in Grok Build's editor is different: that's billed at API list price from prepaid credit, on Premium and above.

### Can I keep my old Cursor Pro plan?

Yes. Legacy plans, including Pro at $20 with Grok Bot, keep working until you switch or cancel. Switching to The X Subscription can't be undone.

### Is there a free alternative to Grok Bot?

Yes, if you can run it yourself. OpenTeam is free and open source; you pay for the machine and the model, which in our examples starts at about $23 a month with a computer you already own.

## Try OpenTeam

Install the server on a computer that stays on with `curl -fsSL https://openteam.so/install | sh`, then connect a ChatGPT or Claude plan, an API key or a local model in the app. The [quickstart](/docs/getting-started/quickstart) walks through your first bot, and the apps are on the [download page](/download).

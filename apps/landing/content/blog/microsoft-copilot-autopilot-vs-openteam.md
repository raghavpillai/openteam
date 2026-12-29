---
title: "Microsoft Copilot Autopilot vs OpenTeam: cost and access compared"
seoTitle: "Microsoft Copilot Autopilot vs OpenTeam: cost and access"
description: Microsoft Copilot Autopilot needs a Copilot license, usage credits and Frontier access. Costs for 1, 5 and 25 people, beside one self-hosted OpenTeam.
date: 2026-11-17
updated: 2026-12-14
category: Comparisons
image: /blog/images/copilot-autopilot-openteam-monthly-cost.png
imageAlt: A bar chart of monthly cost for Copilot Autopilot at 1, 5 and 25 people on two license routes, and for one OpenTeam server at 3, 10 and 30 tasks a day
related: grok-bot-pricing-x-subscription, perplexity-teammates-vs-openteam, self-host-ai-agents
---

**Microsoft Copilot Autopilot is an always-on work agent for Frontier customers. Each person needs a license from $32 a month, plus usage credits: $20 at Microsoft's smallest suggested limit, $50 to $100 by its later estimate for light use. OpenTeam is our open-source app for self-hosted AI agents. One server costs about $68 a month at three tasks a day.**

> **Updated December 14, 2026:** Microsoft's [Copilot Credits guide](https://www.microsoft.com/licensing/guidance/CopilotCreditsGuide) now estimates what one Autopilot uses in a month: 5,000 to 10,000 credits for light use ($50 to $100), 15,000 to 25,000 for medium ($150 to $250) and more than 40,000 for heavy (over $400). The license comes on top. The tables below keep the $20 limit from launch day, so read them as the lowest bill.

The Autopilot and OpenTeam figures buy different things, and this post shows the arithmetic behind both. We build OpenTeam, so weigh our view accordingly. We haven't used Autopilot, which needs a work tenant in Microsoft's Frontier program. Its side comes from Microsoft's own posts, docs and price pages as of November 17, 2026.

| | Copilot Autopilot | OpenTeam |
|---|---|---|
| What it is | One personal agent per licensed employee | A team of bots on one server |
| Who can use it | Selected US customers in the Frontier preview | Anyone with a machine that runs Docker |
| What you pay | License per person, plus Copilot Credits | A machine, plus your model's usage |
| Where it runs | Microsoft's cloud, in your Microsoft 365 tenant | Your computer, home server or VM |
| Built around | Teams, Outlook, OneDrive and SharePoint | Chat apps, a browser, files and plugins |
| Model | GPT-6.1 Sol, chosen by Microsoft | Your choice, local models included |
| Accounts | Work or school accounts | One account per server |
| Source code | Proprietary | GPL-3.0 |

## What Microsoft Copilot Autopilot costs for 1, 5 and 25 people

Autopilot has no price of its own. It needs a paid Copilot license for each person, and then [Microsoft bills what it does](https://learn.microsoft.com/en-us/copilot/autopilot/requirements) in Copilot Credits. "A Copilot license doesn't include Autopilot usage," the docs say.

There's one more condition. Microsoft lists Intune Plan 1 or Microsoft 365 E3 as the license for the environment Autopilot works in. That leaves two common routes:

- **Small business:** [Microsoft 365 Business Premium with Copilot](https://www.microsoft.com/en-us/copilot/pricing/business), $32 per user per month paid yearly, for up to 300 people. It includes Intune.
- **Enterprise:** [Microsoft 365 E3](https://www.microsoft.com/en-us/microsoft-365/enterprise/e3) at $39 plus the [Microsoft 365 Copilot add-on](https://www.microsoft.com/en-us/copilot/pricing/enterprise) at $30, so $69.

Then come credits, at [$0.01 each](https://www.microsoft.com/licensing/guidance/Microsoft-Copilot-Studio). Microsoft's [admin guide](https://learn.microsoft.com/en-us/copilot/implement/usage-based-billing-manage-copilot-credits) says to allow "at least 2,000 credits per user per month," which is $20. We use that number because it's the smallest one Microsoft recommends. It's a spending limit for all of a person's usage-based Copilot features, and we don't treat it as a forecast. Microsoft's own estimates, added after launch, start at $50. At the $32 license, light use would come to $82 to $132 a person a month, medium to $182 to $282, and heavy to more than $432.

![A bar chart of monthly cost: Autopilot on Business Premium at $52, $260 and $1,300 for 1, 5 and 25 people; on Microsoft 365 E3 at $89, $445 and $2,225; and one OpenTeam server on a cloud VM at $68, $114 and $246 for 3, 10 and 30 tasks a day](/blog/images/copilot-autopilot-openteam-monthly-cost.png "Autopilot bars use a $20 credit limit per person, the smallest Microsoft suggests. Our arithmetic, from its list prices and our own test runs. Diagram: OpenTeam.")

| People | Business Premium with Copilot | With $20 of credits each | E3 plus Copilot | With $20 of credits each |
|---|---|---|---|---|
| 1 | $32 | **$52** | $69 | **$89** |
| 5 | $160 | **$260** | $345 | **$445** |
| 25 | $800 | **$1,300** | $1,725 | **$2,225** |

These are US list prices per month, before tax, on an annual commitment. Business Premium with Copilot costs $38.40 if you pay monthly. If your company already pays for these licenses, only the credits are new: $20, $100 or $500 at the same limit.

## What OpenTeam costs to run

OpenTeam is free under GPL-3.0, so the bill has two parts: a machine and a model. Neither depends on how many people you are. The model bill follows how much work you hand over.

**The machine.** A cloud VM with 8 GB of memory and four virtual CPUs is [$48 a month at DigitalOcean](https://www.digitalocean.com/pricing/droplets). A Mac mini you already own uses about $3 of electricity, by the [estimate in our earlier cost post](/blog/grok-bot-pricing-x-subscription).

**The model.** In our [six-task model test](/blog/fable-5-2-vs-gemini-4-carbon-vs-gpt-6-1-sol), GPT-6.1 Sol averaged $0.22 a task. Each task ran once, so read it as an estimate. Over 30 days, 10 tasks a day comes to 300 × $0.22 = $66.

| Work a day | Model | On a $48 VM | On a Mac mini you own |
|---|---|---|---|
| 3 tasks | $20 | **$68** | $23 |
| 10 tasks | $66 | **$114** | $69 |
| 30 tasks | $198 | **$246** | $201 |

A cheaper model lowers the middle column, and a [local model](/docs/configuration/models) removes the model bill. Optional services, such as a paid web search provider, are extra.

## Why the two don't compare seat for seat

It's tempting to divide $246 by 25 people and declare a winner. That would be wrong, because the products count different things.

![Two panels: with Copilot Autopilot, each person has a license, credits and their own Autopilot in the Microsoft 365 tenant; with OpenTeam, one account on your own machine runs several bots that share files, website sign-ins, plugins and a model](/blog/images/copilot-autopilot-per-person-openteam-per-server.png "Autopilot multiplies with people. OpenTeam multiplies with bots. Diagram: OpenTeam.")

Microsoft's rule is one Autopilot per enabled user. Each has its own identity, memory, mailbox and calendar, and answers to a named person.

An OpenTeam server has [one account](/docs/manage/faq), and you create as many bots on it as the work needs. That account can belong to one person on all their devices. A household or a small team can also share it, and then everyone sees the same bots, chats and connected accounts. Share it only with people you'd share those accounts with.

So here's how to read the three sizes:

- **One person.** This is the direct comparison. With the smallest credit limit, it's $52 or $89 for one agent inside Microsoft 365, or $68 for a team of bots at three tasks a day on a rented VM.
- **Five people.** A household or close team sharing one OpenTeam server pays for its work, so 10 tasks a day is $114. Five separate Autopilots start at $260, again at that smallest limit.
- **Twenty-five people.** Autopilot gives 25 people their own agent. One OpenTeam server still gives you one shared team of bots, which suits a single department's recurring jobs.

## What is Microsoft Copilot Autopilot?

Microsoft calls it "a trusted autonomous agent that is personal to you, always on, and working for you." It appeared as [Microsoft Scout](https://www.microsoft.com/en-us/copilot/blog/2026/06/02/introducing-microsoft-scout-your-always-on-personal-agent/) in June and took the Autopilot name [in September](https://blogs.microsoft.com/blog/2026/09/25/introducing-the-new-copilot-with-home-code-and-autopilot/). The [Ignite news](https://www.microsoft.com/en-us/copilot/blog/2026/11/17/copilot-at-microsoft-ignite-expanding-whats-possible-with-intelligence-built-for-work/) is that Frontier customers are starting to get it.

It runs in the cloud, so it keeps going with your laptop closed. Microsoft says it can watch Teams channels, follow up on email, run recurring work and manage a project. Colleagues can @mention it in Teams. It has its own Entra identity, so its actions are logged under its own name and IT can block it.

It doesn't ask at every step. Before it sends, shares, deletes or changes something, [an automated review](https://learn.microsoft.com/en-us/copilot/autopilot/overview) compares the action with your request. Matching actions run, and the others wait for your approval.

There's no model menu. The [application card](https://learn.microsoft.com/en-us/copilot/autopilot/microsoft-autopilot-application-card) says it runs on GPT-6.1 Sol from OpenAI, or GPT-5.6 Sol on Azure if an administrator turns OpenAI off.

## Who can use Copilot Autopilot?

Only selected organizations, so far. Microsoft limits it to "select eligible Frontier customers in the United States," and Frontier enrollment alone doesn't switch it on.

![A checklist of seven conditions for Copilot Autopilot: an eligible US organization, a work or school account, a Microsoft 365 Copilot license, Intune Plan 1 or Microsoft 365 E3, Frontier turned on for the person, a spending policy that covers them and the agent activated by an administrator](/blog/images/copilot-autopilot-access-checklist.png "The first four are about your company and licenses. The last three are admin settings. Data: Microsoft Learn. Diagram: OpenTeam.")

Personal Microsoft accounts don't qualify, so you can't buy it for home use. An administrator has to [finish the setup](https://learn.microsoft.com/en-us/copilot/autopilot/admin-configure), including a spending policy. If that policy reaches its limit, "Autopilot doesn't work for you."

![Microsoft's Account and licensing section for Autopilot, with a table listing a work or school account, a Microsoft 365 Copilot license, preview access through Frontier and a spending policy billed in Copilot Credits](/blog/images/microsoft-learn-autopilot-licensing-requirements.png "The account and billing rules in Microsoft's words. Screenshot: Autopilot (Frontier) requirements, Microsoft Learn.")

OpenTeam has no waiting list. You need a machine with Docker, ideally 8 GB of memory, and access to a model. The [quickstart](/docs/getting-started/quickstart) covers the install.

## The same jobs in each

The list of jobs Microsoft gives for Autopilot is close to what people ask OpenTeam bots to do. The difference is where the work lives.

| Job | Autopilot | OpenTeam |
|---|---|---|
| Follow up on email | Outlook, with its own mailbox | Gmail, or a mailbox that allows app passwords, such as iCloud or Fastmail; you approve each send by default |
| Recurring work | Routines on a schedule or when an event occurs | [Routines](/docs/usage/routines) on a schedule or when an email arrives |
| Run a project | Teams, Planner, OneDrive and SharePoint | Group chats where bots split the work, with files in a shared folder |
| Use websites | Microsoft Edge on your device, where enabled | A browser on each bot's own screen, which you can watch and take over |
| Check from a phone | Microsoft 365 Copilot, Teams and Outlook apps | The OpenTeam iPhone app, in public beta on TestFlight |

In OpenTeam, the connections come from a marketplace in the app. Google's work apps, Slack, Notion, Linear and GitHub each have a plugin, and bots can use any other site through their browser.

![OpenTeam's Marketplace with Email, GitHub, Gmail, Google Calendar, Google Drive, Google Maps, Granola, Linear, Notion and OpenStreetMap plugins, each with an Add button](/blog/images/openteam-marketplace-google-notion-linear.png "Part of the plugin marketplace on a test server. Image: OpenTeam.")

## Choosing between Autopilot and OpenTeam

**OpenTeam is the one to pick for agents you can start using now, on your own terms.** It suits one person, a household or a small team that shares one set of bots. You pick the model, your chats and files sit on your machine, and the bill follows the work instead of the headcount. It fits best when your work lives in Google's apps, Slack, Notion, the web or files.

**Copilot Autopilot fits companies already in Microsoft 365** whose administrators want each employee to have an agent under their existing controls.

If you're comparing other hosted agents, we've done the same exercise for [Perplexity Teammates](/blog/perplexity-teammates-vs-openteam).

## FAQ

### When is the Copilot Autopilot release date?

It began rolling out to Frontier customers on November 17, 2026, as a preview. Microsoft hasn't given a date for general availability on the pages we read.

### Is Copilot Autopilot included with Microsoft 365 Copilot?

No. The license is a requirement, and Autopilot's usage is billed on top in Copilot Credits. Your organization has to turn on usage-based billing first.

### How much is a Copilot Credit?

One cent, pay as you go. A limit of 2,000 credits a month is therefore $20 per person, and the 5,000 to 10,000 credits Microsoft now estimates for a lightly used Autopilot is $50 to $100.

### What's the difference between Copilot Autopilot and Cowork?

Cowork handles a task you delegate. Autopilot is meant for persistent work, such as routines and follow-ups that carry on without a new prompt. Both are billed by usage.

### Is Microsoft Scout the same as Autopilot?

Yes. Scout was the earlier name. Microsoft introduced it in June 2026 and renamed it Autopilot in September.

### Is there a Copilot Autopilot alternative without a Microsoft license?

OpenTeam is one. It runs on your own machine with the model you choose, has no per-person fee, and its source is public under GPL-3.0.

## Try OpenTeam

Start on a computer you already own, with the [quickstart](/docs/getting-started/quickstart) and one job you repeat each week. Watch what the model costs for a few days, then decide whether a small VM is worth it.

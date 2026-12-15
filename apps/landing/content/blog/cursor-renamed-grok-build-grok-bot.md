---
title: "Cursor is now Grok Build: what changes for Grok Bot users"
seoTitle: "Cursor is now Grok Build: what changes for Grok Bot"
description: "Cursor is now Grok Build. Grok Bot keeps its name, app, plans and prices. Your sign-in gets a new label, the docs move, and @Cursor becomes @Build Dec 7."
date: 2026-11-30
category: Comparisons
image: /blog/images/cursor-rename-what-changes-for-bots.png
imageAlt: A before and after table for Grok Bot users. The app, plan prices, older Cursor plans and bots stay the same. The account label, sign-in page, docs address and the @Cursor tag change
related: open-source-grok-bot-alternative, grok-bot-pricing-x-subscription, grok-bot-1-0-vs-openteam
---

**Cursor is now Grok Build, and Grok Bot isn't affected much. It keeps its name, app, plans and prices. Your Cursor account becomes your Grok Build account, the docs have a new address, and tagging @Cursor changes to @Build on December 7. If you'd rather own the setup, OpenTeam runs self-hosted AI agents on your own server.**

We build OpenTeam, which competes with Grok Bot. The facts about Cursor and Grok Bot come from the vendor's own announcement, pricing page and docs, read for this post.

![Before and after the rename: the bot and its app, plan prices, older Cursor plans and bots are marked Same; the sign-in account is marked New label; the sign-in page and docs are marked Moved; the coding agent tag is marked Switch tag](/blog/images/cursor-rename-what-changes-for-bots.png "Four rows stay the same. Only the last one needs you to do something by a date. Diagram: OpenTeam, from the vendor's announcement, pricing page and docs.")

## Cursor is now Grok Build: before and after

| What you use | Before | From November 30 | What to do |
|---|---|---|---|
| Grok Bot's name and app | Grok Bot | Grok Bot ([announcement](https://grok.com/news/cursor-is-now-grok-build)) | Nothing |
| Plans that include it | Premium $30, Super $100, Ultra $200 a month | The same three, at the same prices ([pricing](https://grok.com/pricing)) | Nothing |
| Older plans | Cursor Pro, Pro+, Ultra and Teams; SuperGrok | They continue, and switching is optional ([FAQ](https://docs.grok.com/x-subscription/do-i-have-to-switch)) | Nothing |
| Account | Your Cursor account | The same account, under the Grok Build name | Expect a new label |
| Sign-in page | `authenticator.cursor.sh` | `accounts.spacexsi.com` ([sign-in domains](https://docs.grok.com/x-subscription/sign-in-domains)) | Update any firewall allowlist |
| Docs | `docs.x.ai` | `docs.grok.com` ([Grok Bot docs](https://docs.grok.com/grok-bot/overview)) | Update bookmarks |
| Coding agent tag | `@Cursor` | `@Build`, from December 7 | Update templates and habits |
| Bots, chats and routines | In the vendor's cloud | No move or reset announced | Nothing |

## Grok Build vs Grok Bot: which one is which?

The names now differ by one word, so it helps to keep the vendor's own one-line descriptions side by side:

- **Grok** is the "general chat assistant."
- **Grok Build** is the "coding app, built for developers and enterprise teams." This is Cursor, with a new name.
- **Grok Bot** is "AI teammates for general knowledge work." This is the app you message to hand off a job.

The announcement says Cursor becomes the Grok Build desktop app, and the older Grok Build terminal tool becomes its companion. For people who write code in it, "the IDE, your agent sessions, and third-party models all work as they did before."

Grok Bot appears in that announcement only in the product list. It didn't get a new name, a new app or a migration step.

## Do Grok Bot's plans or prices change?

No. The pricing page lists the same plans on the day of the rename: Free, Plus at $8, Premium at $30, Super at $100 and Ultra at $200 a month. Grok Bot comes with Premium and up, and still isn't part of Plus.

Cursor subscribers from before October keep what they have. The [pricing docs](https://docs.grok.com/x-subscription/pricing) say existing Cursor, SuperGrok and X Premium plans continue. Every paid individual Cursor plan includes Grok Bot, and so does self-serve Cursor Teams, by the bot's [setup guide as archived on November 22](https://web.archive.org/web/20261122220200/https://docs.x.ai/grok-bot/get-started).

One label does move. Your weekly allowance covers Grok Bot, the Grok apps and the coding app, so the line that used to say Cursor will say Grok Build. Our [Grok Bot pricing guide](/blog/grok-bot-pricing-x-subscription) covers what each plan's allowance buys.

## Does your Grok Bot sign-in change?

You use the same account under a different name. Grok Bot borrows Cursor's login. In the days before the rename, the same setup guide said: "Grok Bot uses your Cursor account, so there's no separate login."

The page you sign in on has moved too. The docs say existing sessions stay signed in and "this is not a forced logout." Two groups should still check something:

- **If your company filters web traffic,** ask IT to allow `*.spacexsi.com` and `*.grok.com`. The old address stops working as a fallback on November 30.
- **If you use single sign-on,** your company's sign-in tiles and settings don't need to change, according to the same page.

Expect the word Cursor to linger. We counted it in eight of Grok Bot's help pages as archived in the last days before the rename, and found 120 mentions.

![Bar chart of how many times eight Grok Bot help pages said Cursor: FAQ 37, Security 32, Teams and enterprises 22, Troubleshooting 10, Chat and collaboration 10, Get started 5, Settings 4, Overview 0](/blog/images/cursor-name-in-bot-docs-count.png "The name sits mostly in billing, security and admin pages, so that's where labels will shift. Chart: OpenTeam, counted from archived docs, November 22 to 29.")

Most of those mentions are about your account, your bill, your team's dashboard or whose servers do the work. None of that changes hands with the rename. SpaceX had already [completed the Cursor purchase in August](https://cursor.com/blog/joining-spacex).

### One account holds both products

This is worth knowing before you tidy up. Because Grok Bot and the coding app share an account, deleting it removes both. The [FAQ](https://docs.grok.com/grok-bot/faq#how-do-i-delete-my-grok-bot-account) says the bots, their chats, their computers and their connected apps go with it, within 30 days. If you only want to stop paying, cancel the plan and keep the account.

## @Cursor becomes @Build on December 7

![The announcement's section titled Starting December 7, use @Build in place of @Cursor, which names Slack, GitHub, Linear and Jira and says command-line and API automations calling agent will keep working as written](/blog/images/cursor-to-build-handle-announcement.png "People who tag the agent need to change. Scripts that call it don't. Screenshot: Cursor is now Grok Build, grok.com.")

This is the one change with a date. It concerns the coding agent you mention in Slack, GitHub, Linear or Jira. It doesn't concern chats with Grok Bot itself.

Look for the old tag in places you've stopped noticing:

- issue and pull request templates;
- saved replies and Slack workflows;
- onboarding documents for new teammates;
- a Grok Bot routine or instruction that tells the bot to tag `@Cursor` for code work.

Ask your bot to check the last one. A release on the same day added a way to have it "list all your routines, including ones on your other Bots" ([Grok Bot changelog](https://grok.com/product/bot/changelog)).

## How Grok Bot and Cursor got here

The rename is the latest of seven steps in 111 days, counting from Grok Bot's launch.

![A timeline: August 11 Grok Bot launches in beta; August 14 Cursor becomes part of SpaceX; August 26 more plans include Grok Bot; October 12 The X Subscription; November 11 Grok Bot 1.0; November 27 docs give the new sign-in page; November 30 Cursor is renamed Grok Build; December 7 @Build replaces @Cursor](/blog/images/cursor-rename-timeline-2026.png "Grok Bot kept its name through all of it. The account, the plan and the sister product around it changed. Diagram: OpenTeam, from the vendor's dated posts.")

Each date comes from the vendor: the [launch](https://grok.com/news/introducing-grok-bot), the [acquisition](https://cursor.com/blog/joining-spacex), the [wider plans](https://grok.com/news/grok-bot-more-plans), [The X Subscription](https://grok.com/news/x-subscription), [version 1.0](https://grok.com/news/grok-bot-1-0), the sign-in page's last update and the rename itself.

The company name moved as well. xAI [became SpaceXAI in July](https://www.engadget.com/2209300/xai-now-officially-spacexai/), and the November announcement says SpaceXSI.

## What if you don't want your agents tied to one vendor's name and plan?

None of this breaks Grok Bot. It does show how much sits outside your control when a product runs on one company's account, plan and cloud. OpenTeam is an [open-source Grok Bot alternative](/blog/open-source-grok-bot-alternative) that puts those parts in your hands.

| What can change | On Grok Bot | On OpenTeam |
|---|---|---|
| The account | Your Grok Build account | An account on your own server |
| The bill | A plan from $30 a month | Free software, plus your server and your model provider |
| The model | Chosen by the vendor, with no model picker | You choose the provider and model |
| Where bots and files live | The vendor's cloud, in the US | The machine you install on |
| The name | The vendor decides | The code is open source (GPL-3.0), and your copy keeps running |

The Grok Bot column comes from its [FAQ](https://docs.grok.com/grok-bot/faq) and [security page](https://docs.grok.com/grok-bot/security). Our [October comparison](/blog/grok-bot-1-0-vs-openteam) covers phones, apps and approvals.

## How to copy a bot's job to a server you own

A bot's value is mostly its instructions: who you are, what you like and what it does each week. That's text, so you can carry it.

**1. Ask for a hand-off sheet.** Send your Grok Bot this: "Write a hand-off sheet for someone taking over your job. Include your role, what you remember about me, every routine with its schedule, and the apps you use." The FAQ already suggests asking a bot "What do you remember about me?"

**2. Check it.** Remove anything out of date or private. Don't put passwords or keys in it.

**3. Install OpenTeam.** On a Mac, Windows or Linux machine with Docker, the [quickstart](/docs/getting-started/quickstart) sets up the server, and the app connects your model.

**4. Paste the sheet to a new bot.** Ask it to save the lasting facts and set up the routines.

**5. Reconnect the apps.** Sign-ins don't travel in a sheet, so connect each service from the Marketplace. Google apps also need [a Google client of your own](/docs/integrations/google) first.

We tried steps 4 and 5 with a made-up design studio. The sheet had a role, six lines of facts, three routines and two apps.

| On the sheet | What the new bot did |
|---|---|
| Role and six lines of facts | Saved all of them, as eight separate memories |
| Three routines | Created all three, on the right days and times, in the right time zone |
| Google Calendar and Notion | Added both plugins, then asked us to finish the sign-ins. Google's needs a client of your own first |
| Time, from message to final reply | 51 seconds |
| Model cost | $0.11, with GPT-6.2 Sol through OpenRouter |

That's one run, so treat the time and cost as an example. The bot also asked a fair question the sheet had missed: where are billable hours and approved quotes tracked?

![An OpenTeam bot called Wren replies to a pasted hand-off sheet. Short progress messages say it saved the studio's scheduling and billing rules and installed Google Calendar and Notion. The last one lists three routines: weekdays at 8:00 a.m., Fridays at 3:00 p.m. and the 28th at 10:00 a.m.](/blog/images/openteam-bot-takes-over-old-assistant-job.png "From one pasted sheet: the facts saved, both plugins added and three routines on the right days. An excerpt of the reply, with sample data. Image: OpenTeam.")

Read the routines before you trust them. They're listed on the bot's page, where you can edit or pause each one ([routines](/docs/usage/routines)). Then run both bots side by side for a week before you cancel anything.

## Stay with Grok Bot or run your own?

**Choose OpenTeam** if you want the bots, their files and their history on a machine you control, with a model you pick and no seat price. You run the server, and you can rename your bots whenever you like.

**Stay with Grok Bot** if your plan already covers it and you want the vendor to host everything. After this rename, there's nothing you need to migrate.

## Frequently asked questions

### Is Grok Bot the same as Grok Build?

No. Grok Build is the coding app that used to be Cursor. Grok Bot is the app for handing everyday work to AI teammates. They share an account, and on The X Subscription they share a weekly allowance.

### What happened to Cursor?

SpaceX bought Cursor in August, and on November 30 the product took the Grok Build name. The editor, agent sessions and third-party models carry on as before, according to the announcement.

### Do I need to switch to The X Subscription?

No. "If you don't switch, your current plan continues unless you change or cancel it," the docs say. A completed switch is permanent, so compare the allowances before you press the button.

### Will scripts that call the Cursor agent stop working?

The announcement says command-line and API automations that call `agent` "will keep working as written." It's the `@Cursor` mention in chat and issue trackers that changes.

### Is there an open-source version of Grok Bot?

Grok Bot itself is a hosted product. OpenTeam is an independent open-source project with the same basic idea: bots you message, each with a computer, memory and routines. We list others in [the best open-source Grok Bot alternatives](/blog/best-open-source-grok-bot-alternatives).

## Try OpenTeam

[Install OpenTeam](/docs/getting-started/quickstart) on a machine that stays on, connect a model, and paste in one bot's hand-off sheet. Start with the job you'd miss most, and keep the old bot running until the new one has done a full week.

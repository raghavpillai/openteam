---
title: "Claude Dispatch alternative: keep handing off work from your phone"
seoTitle: "Claude Dispatch alternative: what to use now it's retired"
description: "Claude Dispatch was retired on December 11. Here's what Anthropic suggests, how to save your data, and an open-source alternative for your own server."
date: 2026-12-05
updated: 2026-12-14
category: Comparisons
image: /blog/images/laptop-closed-where-agent-work-runs.png
imageAlt: Five ways to message an agent from a phone and what happens when the laptop closes. Dispatch and Claude Code Remote Control run on your computer and stop. Claude Cowork and Claude Projects run in Anthropic's cloud and keep going. OpenTeam runs on your server and keeps going
related: claude-cowork-alternative, reliable-scheduled-ai-agents, ai-agent-own-computer
---

**Claude Dispatch is retired. It turned off in stages from December 7, and Anthropic points you to Projects, Cowork in the cloud or Claude Code. If you want a Claude Dispatch alternative on hardware you own, OpenTeam runs self-hosted AI agents on your server. You message them from your iPhone, and they keep working while your laptop is closed.**

> **Updated December 14, 2026:** Anthropic marked Dispatch [retired on December 11](https://claude.com/changelog). Its help page now says you can [copy or download your Dispatch data](https://support.claude.com/en/articles/13947068-what-happened-to-dispatch-in-claude-cowork) for at least 30 days after your notice appeared, so do that first.

OpenTeam is ours, so weigh our view accordingly. We didn't test Dispatch or its replacements for this post. What we say about them comes from Anthropic's help pages, plus one press report for the date.

![Five rows. Dispatch and Claude Code Remote Control run on your computer, so they stop when the laptop closes. Claude Cowork and Claude Projects run in Anthropic's cloud and keep going without your laptop's files and apps. OpenTeam runs on your server and keeps going](/blog/images/laptop-closed-where-agent-work-runs.png "The machine doing the work decides what a closed laptop means. Diagram: OpenTeam, from Anthropic's help pages and OpenTeam's docs.")

## When did Claude Dispatch shut down?

Anthropic's [Dispatch article](https://web.archive.org/web/20261204065617/https://support.claude.com/en/articles/13947068-assign-tasks-from-anywhere-in-claude-cowork) (the December 4 copy) said it "turns off for accounts in stages, and you'll see a notice in Dispatch seven days before it turns off for your account." It gave no calendar date.

The date comes from Anthropic's email to users, which [XDA reported on November 30](https://www.xda-developers.com/anthropic-is-getting-rid-of-claude-dispatch/): the shutdown would start in stages on December 7. On December 11 Anthropic's changelog listed Dispatch as "now retired."

**Why did it go?** The help page gives no reason. The direction is visible, though. Since October 6, new Cowork tasks on Pro, Max and Ultra plans [run in Anthropic's cloud](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile) instead of on your computer. Dispatch was built around the desktop.

### What stopped, and what you can save

| Part of Dispatch | What happened |
|---|---|
| Messages from your phone | You can't message Dispatch or pair a phone, and its notifications stopped |
| Scheduled tasks still on your computer | They stopped running |
| Scheduled tasks already moved to the cloud | They keep running |
| Memory and chat history | They stay on your computer unless you copy them |

Two buttons save your data. In Claude Desktop, open **Settings > Desktop app** and find the **Dispatch is going away** card.

- **Copy to project** makes a private project from your memory, chats and task list. It's for Pro, Max and Ultra.
- **Download files** saves the same things as a zip. It's on every plan, except for organizations with the HIPAA configuration.

Anthropic keeps both buttons for at least 30 days after your notice. The task list is only a list: it doesn't run anything, and one-time tasks aren't on it. Download the zip even if you also copy to a project. It's the one version you can take anywhere.

## What does Anthropic suggest instead of Dispatch?

Three options, and Anthropic says plainly that Projects and Cowork "don't match Dispatch feature for feature."

**Projects, in beta.** This is the closest to Dispatch's single running conversation. You message a project from your phone, and Claude splits the work into threads in the cloud. It can use files on your computer while that computer is awake and connected. The new version is rolling out gradually.

**Claude Cowork in the cloud.** You start a task on the web, desktop or phone, and it keeps going with your computer off. Each task is its own session. Anything that needs your laptop's files, browser or apps still needs Claude Desktop open there. Cowork comes with paid plans.

**Claude Code's Remote Control.** The shutdown didn't affect it. You steer a coding session from your phone, but the session runs on your machine, so "your computer has to stay on" ([docs](https://code.claude.com/docs/en/remote-control)).

If your plan already includes these and you're happy with the work living in Anthropic's account, try Projects first.

## A Claude Dispatch alternative that runs on your own server

OpenTeam takes a different route to the same habit. You install it on a machine you control, such as a Mac mini, a home server or a small cloud server. Each bot has its own screen, chat and memory there, along with a browser and a shared folder of files. You message it from the iPhone or desktop app, the way you'd message a colleague.

Closing the laptop changes nothing, because the laptop isn't doing the work. The server is, so that's the machine to leave on. You choose the model, and the software is free and open source.

### How each Dispatch job moves over

These are the jobs Anthropic's own article used to describe Dispatch.

| What you asked Dispatch to do | Where to go with Claude | How to do it with OpenTeam |
|---|---|---|
| Summarize a spreadsheet on your computer | A project or cloud task, with Claude Desktop open | Attach the file from your phone, or keep it on the server |
| Draft a briefing from Slack and email | Cowork in the cloud, through connectors | Connect [Slack](/docs/integrations/slack) and [Google](/docs/integrations/google) once, then ask |
| Build a presentation from Drive files | Cowork in the cloud, through the Drive connector | Connect Google Drive and Slides, then ask |
| Tidy a folder on your computer | A connected folder, with Claude Desktop open | Move the folder to the server, or [connect that computer](/docs/usage/computer#use-your-own-computer) |
| Run a morning check or a Friday report | A cloud scheduled task | A [routine](/docs/usage/routines) on the server |
| Click around in a desktop app | Computer use, with Claude Desktop open | The bot uses web apps in its own browser, and you can watch or take over from the phone |
| Fix code while you're out | Claude Code's Remote Control | Ask the bot to work in a repository on its computer |

The second column comes from Anthropic's pages on [Cowork](https://support.claude.com/en/articles/15520349-use-claude-cowork-on-web-desktop-and-mobile) and [scheduled tasks](https://support.claude.com/en/articles/13854387-schedule-recurring-tasks-in-claude-cowork).

For a wider look at the two approaches, read our [Claude Cowork alternative](/blog/claude-cowork-alternative) guide.

## We tried three phone-sized jobs

A good Dispatch task fits in one message and comes back as something you can read in a queue. So we wrote three, gave each to two new bots, and checked the answers against a key we'd made first. The model was GPT-6.2 Sol, through OpenRouter.

![Bar chart of time and cost for three jobs, each done by two bots. Comparing two months of sales took 91 and 72 seconds and cost $0.15 and $0.20. Checking 13 supplier invoices took 84 and 172 seconds and cost $0.16 and $0.18. Setting up a weekday status report took 18 and 21 seconds and cost $0.18 and $0.20](/blog/images/agent-jobs-from-phone-time-cost.png "All six came back in under three minutes, at 15 to 20 cents each. Chart: OpenTeam, six runs.")

**Sales file.** We attached 317 rows of sample orders for October and November. Both bots got the totals right, $26,929 and $23,611. Both also found the real story: one product in one region explained most of the South's drop.

![An OpenTeam chat. The user attaches a CSV and asks for a short comparison of two months with one chart. The bot replies with a chart showing revenue down 12.3 percent and advice to check Wool throw stock in the South first](/blog/images/openteam-sales-csv-summary-chart.png "The reply leads with what to look at, then gives the totals. Sample data. Image: OpenTeam.")

**Invoices.** We sent a zip of 13 invoices with two traps: a duplicate, and a total that was $90 too high. Both bots caught both. Each returned a spreadsheet with the 12 real invoices.

![An OpenTeam chat. The user sends a zip of invoices and asks for one spreadsheet with duplicates removed and totals checked. The bot says to hold one invoice because its total is $90 too high, names the duplicate it left out, and attaches an Excel file](/blog/images/openteam-invoice-check-spreadsheet.png "It names the invoice to hold and why, so you can act from the phone. Sample data. Image: OpenTeam.")

**Weekday report.** We asked for a 7:30 a.m. check of three service status pages, and the first one right away. Both bots sent the check and created the routine for weekdays at 7:30.

The six runs cost $1.06 in model use. Two bots per job is a small sample, so expect your times to vary with the model and the size of the files.

## How to set it up while your data is still there

**1. Save your Dispatch data.** Choose **Download files** in Claude Desktop, and keep the zip.

**2. Pick the machine that stays on.** Anything running macOS, Windows or Linux with Docker will do, ideally with 8 GB of memory.

**3. Install OpenTeam.** Follow the [quickstart](/docs/getting-started/quickstart). Setup creates your account and prints a server address. The desktop app then connects your model.

**4. Make it reachable from your phone.** At home, the private address works. Away from home, put the server and phone on [Tailscale, or give the server an HTTPS address](/docs/configuration/remote-access).

**5. Put the app on your iPhone.** The phone app is for iPhone, as a public beta on TestFlight for iOS 18 and later. [Get the app](/docs/getting-started/apps), enter the server address and sign in. Replies wait in the chat. For lock-screen alerts, build the app with your own Apple developer account and add its push key to the server ([mobile notifications](/docs/configuration/mobile-notifications)).

**6. Hand over the memory.** Send a bot the notes from your zip and say: "Save the lasting facts about me. Ignore anything that looks out of date."

**7. Rebuild the schedule.** Paste each scheduled task as a sentence, such as "Every Friday at 4, pull the week's numbers and send me three lines." Check the time on the bot's page, then run it once to see the result: **Run now** on iPhone, **Test run** on desktop.

Keep the zip until the new setup has done a full week of your jobs.

### Bring your laptop in only when you need it

Some files belong on your laptop. The OpenTeam desktop app can connect that computer, so a bot can copy files and, on macOS and Linux, run commands there. The laptop has to be awake with the app open, as it did with Dispatch.

Connected computers are powerful. Bots run those commands and file transfers without asking first, so connect only a machine you're comfortable with. You can turn one off from your phone, under **Settings → Server → Manage devices**.

Sending is different. An email, Slack message or text waits on a card until you choose **Send**, unless you've allowed it ahead of time.

## Where to move your Dispatch jobs

**Move them to OpenTeam** if you want the agent, its files and its schedule on your own machine, with a model you pick and no seat price. It suits people who keep several jobs going and want each one in its own chat.

**Move them to Claude's Projects or Cowork** if you're already on a paid Claude plan and want Anthropic to run everything.

Keep Remote Control for coding sessions that have to happen on your own computer.

## Frequently asked questions

### Is Claude Dispatch gone already?

Yes. Accounts lost it in stages from December 7, and Anthropic listed it as retired on December 11. You can still copy or download your data from Claude Desktop for a limited time.

### What is the difference between Claude Dispatch and Remote Control?

Dispatch is for everyday work in Cowork, with one ongoing conversation. Remote Control is for Claude Code sessions. Both ran on your computer, but only Dispatch has been retired.

### What's the difference between Dispatch and Cowork?

Dispatch was the phone-to-desktop conversation inside Cowork. Cowork itself continues, and new tasks on Pro, Max and Ultra run in the cloud, so they carry on after you close your laptop.

### Will my Claude scheduled tasks keep running?

Tasks that moved to the cloud will. Scheduled tasks you created in Dispatch that were still on your computer stopped with it. Open **Scheduled** in Claude to see which ones are there.

### Can I run an agent from my phone without leaving a laptop open?

Yes, if the work runs somewhere else. Claude's cloud sessions do that on Anthropic's servers. OpenTeam does it on yours, and our guide to [scheduled agents that don't miss a run](/blog/reliable-scheduled-ai-agents) explains what the server needs.

## Try OpenTeam

[Install OpenTeam](/docs/getting-started/quickstart) on a machine that stays on, add the iPhone app, and send a bot the last thing you asked Dispatch for. If the answer is good, close your laptop and send the next one.

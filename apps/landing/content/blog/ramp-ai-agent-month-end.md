---
title: "Automate your month-end close with AI: a checklist for Ramp"
seoTitle: "Automate month-end close with AI: a Ramp MCP checklist"
description: "Automate month-end close with AI and Ramp: a nine-step checklist, the message to send, and nine test runs on a month with 44 planted problems."
date: 2026-11-25
category: Guides
image: /blog/images/month-end-close-agent-vs-person.png
imageAlt: "A nine-step month-end close checklist split between the agent and a person. The agent checks receipts, duplicates, categories, policy, new vendors and open bills. A person decides on each, and handles statements, payroll, entries and the final review"
related: claude-personal-finance-alternative, reliable-scheduled-ai-agents, gmail-ai-agent-draft-approval
---

**To automate month-end close with AI, give an agent the checking and keep the decisions. It can read every charge and bill in Ramp and list what's missing, doubled, miscoded or overdue. You approve, pay and sign off. With OpenTeam, our self-hosted AI agents, that takes one message: three to eight minutes and about 50 cents on our sample month.**

This guide is for a founder or finance lead who closes the books on a small company. You'll get the checklist, the messages to copy and a monthly schedule.

Two things to know first: we build OpenTeam, and we have no Ramp account. We tested with sample data and not on live Ramp. The details are in the test section below.

## A month-end close checklist, split between the agent and you

Ramp's own guide lists [ten steps in a month-end close](https://ramp.com/blog/month-end-close-process), from recording transactions to the final review. Here's a shorter version for a small team that runs its cards and bills through Ramp.

| Step | The agent does | You do |
| --- | --- | --- |
| 1. Receipts and memos | Lists each one missing, with person and amount | Chase it, or excuse it |
| 2. Duplicates | Pairs up costs that look paid twice | Decide which is real |
| 3. Categories | Flags odd ones and suggests a fix | Accept or correct it |
| 4. Policy and personal use | Compares each charge with your rules | Ask, waive or recover it |
| 5. New vendors, price rises | Compares the month with the two before | Confirm you expected it |
| 6. Bills and expense claims | Lists what's open and overdue | Approve and pay |
| 7. Bank and card statements | | Match them to your books |
| 8. Payroll, accruals, journal entries | | You or your accountant |
| 9. Final review | | Read the results, lock the month |

![A nine-step month-end close checklist with two columns. The agent fills in the first six steps, from receipts to bills, and a person has a decision beside every one. The last three steps belong to a person alone](/blog/images/month-end-close-agent-vs-person.png "Every step ends with a person. The agent's job is to make the first six short. Diagram: OpenTeam.")

The first six steps are mostly reading and comparing, which is tedious for people and quick for an agent. The last three need your bank statements, your payroll and your judgment. We didn't test an agent on those.

Ramp's customers split the work in a similar way. In an April look at month-end use, Ramp said [52% of weekly users ran spending breakdowns and 12% approved in batches](https://ramp.com/blog/ramp-customers-are-running-month-end-with-ai-assistants). Its advice was to "keep humans in the loop for approvals and external communication."

## Connect Ramp MCP, and choose Read-only

Ramp MCP is the connection that lets an AI assistant work with your Ramp account. OpenTeam's Ramp plugin uses it, along with 22 of Ramp's own playbooks for jobs such as spending reviews.

1. In OpenTeam, open **Marketplace**, find Ramp and choose **Add**.
2. Sign in to Ramp in your browser.
3. On Ramp's consent screen, choose **Read-only**.
4. Back in OpenTeam, ask for something small, such as yesterday's card charges, and check it against Ramp.

![OpenTeam's Ramp plugin page in Marketplace, with installation steps and setup notes that say to choose read-only for reporting or full access for changes](/blog/images/openteam-ramp-plugin-page.png "The plugin page before it's connected. Image: OpenTeam.")

Four things are worth knowing before your first close:

- **Who connects matters.** The agent [sees what that person sees in Ramp](https://agents.ramp.com/docs/guides/identity), and Ramp records its actions under their name. To check the whole company, an owner or admin should connect.
- **Ramp may need to approve the address first.** If Ramp rejects the sign-in, [ask Ramp to allow](https://agents.ramp.com/docs/guides/connecting) the exact callback URL that OpenTeam shows. Do this a week early.
- **Connections last 30 days.** Reconnect shortly before each close.
- **You can cut it off.** Admins can [see and revoke connections](https://support.ramp.com/managing-connected-ai-tools/) in Ramp's settings.

Read-only is the important choice. Ramp won't accept changes over that connection, whatever the agent is asked to do.

## The message that runs the check

Attach your spending policy first, even if it's ten lines. Ours set a receipt at $75, a memo at $25, $100 a head for meals, $325 a night for hotels and $75 for gifts. Then send this:

```text
Run the month-end check for October 2026 in Ramp. Read only: don't
change, approve, comment on or submit anything.

Read every card transaction, bill and reimbursement for the month,
plus August and September for comparison. Check them against our
spending policy and look for:
1. Missing receipts
2. Missing memos
3. Possible duplicates, including one cost paid by card and bill, or
   by card and reimbursement
4. Wrong accounting category
5. Charges that look personal
6. Over policy
7. New vendors: a first payment over $500, with nothing in August or
   September
8. Subscription price rises
9. Bills overdue on October 31

Save october-review.csv with one row per problem: problem, ID, second
ID for duplicates, date, vendor, person, amount, reason.

Then tell me here: card spending net of refunds and the number of
charges, unpaid bills dated in October, card charges with missing
receipts, how many of each problem, and the five things I should
decide first. Point out anything you're unsure about.
```

Three parts do the most work. **Two earlier months** let the agent spot a new vendor or a price rise. **An ID on every row** means you can find the charge in Ramp in seconds. **"Anything you're unsure about"** gets you its doubts as well as its answers.

## How we tested it: one sample month, 44 planted problems

Oakferry Studio is a 14-person company we made up. Its October has 225 card charges, 3 refunds, 12 bills and 11 expense claims, plus August and September for comparison. We planted 44 problems and kept an answer key.

We also planted lookalikes that a careless check would flag. Two people bought $412.60 flights on the same trip. One software bill went up because two seats were added. A $408 dinner sounds like a lot until you read that six people ate.

OpenTeam's bots had no Ramp plugin connected. Instead, they called a small program we wrote, which returned our sample data under the tool names in [Ramp's public reference](https://agents.ramp.com/docs/reference/agent-tools). So this tests the checking, and not the live connection.

![A chart of the problems planted in the sample month: 14 missing receipts, 9 missing memos, 5 possible duplicates, 5 wrong categories, 3 over policy, 3 new vendors over $500, 2 price rises, 2 that look personal and 1 overdue bill, with the amount behind each](/blog/images/ramp-month-end-planted-problems.png "The 44 problems we planted, and the money behind them. Sample data: a made-up company. Diagram: OpenTeam.")

We ran the full message six times and a short version three times, each with a new bot on GPT-6.2 Sol at medium reasoning.

| | Full message, 6 runs | Short message, 3 runs |
| --- | --- | --- |
| Card total, open bills and missing receipts exact | 6 of 6 | Not asked for |
| Fair questions raised as well | 3 | Not counted |
| Changes attempted in Ramp | 0 | 0 |
| Time | 2.8 to 8.3 minutes | 2.7 to 3.2 minutes |
| Model cost, at list price | $0.47 to $0.53 | $0.40 to $0.48 |

All nine runs found every missing receipt and memo, every duplicate, every charge in the wrong category or over policy, every new vendor and the overdue bill.

Two runs asked whether $212 of expo leaflets belonged under advertising instead of office supplies, and one asked who was at a coffee.

The short message was two lines: check October before I close, read only, save a CSV, tell me what needs attention. It works well for a quick look. Each bot chose its own columns, and one listed 257 records, most with nothing wrong. The full message gives you the same file every month, which is easier to compare and to hand to an accountant.

## What the agent tells you

This is the reply from one of the six runs:

![An OpenTeam bot's month-end reply: five decisions to make first, starting with two open insurance invoices for $2,380, then totals of $39,937.12 in net card spending and $15,865 in unpaid bills, and a CSV of 43 findings](/blog/images/ramp-month-end-ai-agent-findings.png "The bot's own words. Its note about August and September describes our stand-in program, not Ramp. Sample data. Image: OpenTeam.")

The order is useful. It put a possible $2,380 double payment first, while there was still time to stop it, and left the missing memos for the file. In all, the five duplicate pairs came to $4,168.35.

It also said what it couldn't know. The legal bill appears both as a card charge and as a paid bill, and the bot told us to check the bank before assuming the money left twice. That's the right instinct, and it's why a person reads the list before anyone asks for a refund.

## What gets written back to Ramp, and what asks first

With a Read-only connection, nothing is written to Ramp. The agent's file stays on your server.

If you want it to fix categories too, reconnect with **Full access**. Know what that opens up:

| Action | What it changes | What asks first |
| --- | --- | --- |
| Reading charges and bills | Nothing | Nothing needs to |
| Changing a category or memo | The charge in Ramp, under your name | Your instruction in chat |
| Approving a bill or claim | [Can send a bill to payment](https://support.ramp.com/ramp-mcp/) | Your instruction in chat; leave this one to a person |

OpenTeam shows approval cards for email, Slack messages and texts. It [has no card for Ramp](/docs/usage/plugins). Bots are told to check with you in chat before they change something, and that's guidance to the bot, not a lock. The lock is Ramp's access level and your role there.

We tried the category step on the sample data. Five charges were in the wrong place, including a flight filed under office supplies. We asked for those five changes, nothing else, and a read-back.

Our log showed five charges changed, all the right ones, and nothing else. Always ask for the read-back: "done" isn't evidence, and the charge's current category is.

## Put the close on a schedule

Once a check looks right, ask the same bot to repeat it:

```text
Make this a routine. At 8 AM on the 1st of every month, run the same
check for the month that just ended. At 8 AM on the 4th, run it again
and tell me only what's still open. Both are read only.
```

![An OpenTeam chat where the bot confirms a routine for 8 AM Eastern on the 1st and 4th of every month, with a full review on the 1st and only open items on the 4th](/blog/images/ramp-month-end-routine-schedule.png "One message set up both runs. We didn't wait for the 1st to see it fire. Sample data. Image: OpenTeam.")

That gives a small company a close that fits in a week:

| When | What happens |
| --- | --- |
| Last working day | Reconnect Ramp, so the 30 days cover the close |
| 1st, 8 AM | The agent runs the full check and posts the list |
| 1st to 3rd | You chase receipts, settle duplicates and fix categories |
| 4th, 8 AM | The agent posts only what's still open |
| 4th to 5th | You approve and pay, match statements, and hand over to your accountant |
| After review | You lock the month |

The schedule is an ordinary OpenTeam [routine](/docs/usage/routines). You can open it, change the wording or choose **Test run** to try it now. If the server is off at 8 AM, the run starts when it's back; [how a scheduled AI agent survives an outage](/blog/reliable-scheduled-ai-agents) explains the design.

## Where this fits with your other tools

Ramp has its own [Accounting Agent](https://ramp.com/blog/accounting-agent-launch), which codes spending and syncs routine charges to your accounting system as the month goes on. If you use it, this check still earns its place as a second look at the end.

The reason to use your own agent is the rest of the job. The same bot can read the invoice that came by email, compare it with a spreadsheet and draft the reminder about a missing receipt. Drafts [wait for your approval](/blog/gmail-ai-agent-draft-approval) before they're sent. For personal accounts instead of company cards, see [how OpenTeam works with Plaid](/blog/claude-personal-finance-alternative).

## Questions people ask

### Can AI do a month-end close on its own?

It can do the checking. Approving payments, recording judgment calls and signing off should stay with a person, and your accountant should review anything that reaches your books.

### What is Ramp MCP?

It's Ramp's official connection for AI assistants, at `mcp.ramp.com/mcp`. You sign in with your Ramp account, choose Read-only or Full access, and the assistant works within your Ramp permissions.

### Can an AI agent approve bills in Ramp?

With Full access and an approver's role, yes, and [Ramp says](https://support.ramp.com/ramp-mcp/) approving a bill can send it to payment. We suggest Read-only for the monthly check, with a person approving in Ramp.

### How long should a month-end close take?

In a 2025 survey [cited by Ramp](https://ramp.com/blog/month-end-close-process), half of finance teams finished within five business days and 27% took more than seven. The checking is the part an agent shortens.

### Does my financial data leave my server?

OpenTeam and its files stay on your server. The charges the agent reads do go to the model provider you choose, so check its data terms, or run a local model.

## Try OpenTeam

OpenTeam is free and GPL-3.0, and the [quickstart](/docs/getting-started/quickstart) gets you to a first bot. Add Ramp with Read-only access, attach your policy, and run last month's check. You already know that month's answers, so it's the best way to judge the result.

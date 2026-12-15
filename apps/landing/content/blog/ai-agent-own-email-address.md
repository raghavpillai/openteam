---
title: How to give your AI agent its own email address
seoTitle: "Give your AI agent its own email address: prices and setup"
description: "Give an AI agent its own email address for $0 to $84 a year. Mailbox prices, a sender filter for strangers, and a timed test: invoice filed in 100 seconds."
date: 2026-12-08
category: Guides
image: /blog/images/ai-agent-email-receipt-routine.png
imageAlt: An OpenTeam chat where the user asks a bot to file any receipt forwarded to desk@fernhill.example, followed by one line for each invoice it saved, with vendor, number, date and total
related: gmail-ai-agent-draft-approval, openai-dots-alternative, ai-agent-website-logins-2fa
---

**To give your AI agent its own email address, open a mailbox that only the agent uses and connect it over IMAP and SMTP. Most options cost $0 to $84 a year. OpenTeam's self-hosted AI agents then start work only for the senders you list. In our test, a forwarded invoice was filed in about 100 seconds.**

ChatGPT's dots got this on December 8: "You can now give your dot its own email address and send it tasks from your inbox" ([OpenAI](https://help.openai.com/en/articles/6825453-chatgpt-release-notes)). This guide does the same for an agent you host yourself, with any mailbox you like. We're the makers of OpenTeam, so weigh our view accordingly.

| Way to get an address | Price per year | What to know |
|---|---|---|
| Alias on your own mailbox, like `you+bot@gmail.com` | $0 | [Mail still lands in your inbox](https://support.google.com/mail/answer/22370), so the agent would need access to all of it |
| New Gmail account | $0 | Needs 2-Step Verification, then an app password |
| [Purelymail](https://purelymail.com/pricing) | $10 | No set limit on addresses or domains |
| [Zoho Mail Lite](https://www.zoho.com/mail/zohomail-pricing.html) | $12 | Per user, on your domain. New free plans [don't include IMAP](https://www.zoho.com/mail/help/imap-access.html) |
| [Migadu Micro](https://migadu.com/pricing/) | $19 | Unlimited addresses, with 20 messages out and 200 in per day |
| [Fastmail Individual](https://www.fastmail.com/pricing/) | $60 | One user |
| [Google Workspace Business Starter](https://workspace.google.com/pricing) | $84 | Per user, on your domain, on an annual plan |
| [AgentMail](https://www.agentmail.to/pricing), made for agents | $0, or $240 billed monthly | Free: 3 inboxes and 3,000 emails a month. Developer, at $20 a month: 10 inboxes and 10,000. Its page also offers yearly billing |

Prices are from each vendor's own page, in US dollars. A domain name costs extra if you don't have one.

## Why give an AI agent its own email address

You could connect your own inbox, and for drafting replies that's the right choice. We covered it in [our Gmail guide](/blog/gmail-ai-agent-draft-approval). For handing work over, a separate address is better for three reasons.

**You choose what it sees.** Your inbox holds bank alerts, password resets and years of private mail. A separate mailbox holds what you forward and nothing you didn't mean to share.

**A mistake stays small.** If the password leaks, or the agent does something odd, one nearly empty mailbox is involved, and you can close it without touching your own account.

**You can control who gives it work.** Everyone you've ever written to has your address. The bot's address can be known to you alone, and a filter can ignore the rest.

![Two columns. On the left, a personal inbox with a bank alert, a password reset code, a doctor's office and family photos, all within the bot's reach. On the right, the bot's own address, holding only the two receipts that were forwarded to it](/blog/images/ai-agent-own-inbox-vs-yours.png "The same two receipts, with very different company. Diagram: OpenTeam.")

## Choose an email address for an AI agent

Start with a new Gmail account if you want to try this without paying. If you own a domain, an address like `desk@yourcompany.com` looks better to other people and is easy to move to another provider later.

![A bar chart of yearly prices for one address: $0 for an alias, a new Gmail account and AgentMail's free plan; $10 Purelymail; $12 Zoho Mail Lite; $19 Migadu Micro; $60 Fastmail Individual; $84 Google Workspace Business Starter](/blog/images/ai-agent-email-address-prices.png "Purelymail and Migadu charge for the account, not for each address, so a second bot costs nothing more. Source: vendors' pricing pages. Diagram: OpenTeam.")

Skip the alias. It's useful for sorting, but Google says aliases "aren't private," and the mail still arrives in your main inbox. Connecting that inbox gives the agent everything.

An agent email service makes sense when you want software to create inboxes by itself, by the dozen. AgentMail also [offers IMAP and SMTP](https://docs.agentmail.to/imap-smtp), so it should work with ordinary mail software. We didn't connect it for this post.

Choose a mailbox that lets mail apps sign in with a password. Outlook.com and Microsoft 365 don't offer that, and Proton Mail needs a paid plan and its Bridge app running where the bot's computer can reach it.

## Connect the mailbox

1. Create the mailbox, turn on 2-Step Verification if the provider asks for it, and create an app password, which is a separate password for one app.
2. In OpenTeam, open **Marketplace** and choose **Add** on **Email**.
3. Enter the **Email address** and the **App password**. Leave both servers on `auto`, and OpenTeam finds them from the address.
4. Under **Your own addresses**, list the ones you'll forward from. Mail from them that passes the sender check is marked as yours.
5. Choose **Connect**. OpenTeam signs in once to test the password.

![The Email plugin's setup form with desk@fernhill.example as the email address, a hidden app password, the username and servers set to auto, and maya@fernhill.example under Your own addresses](/blog/images/ai-agent-email-mailbox-setup.png "Two fields to fill in, plus your own address. Sample data. Image: OpenTeam.")

The [email guide](/docs/integrations/email) lists what each provider needs. Every bot on your server can use every mailbox you connect, so keep each one to things you're happy for all of them to read. What a bot reads also goes to the model provider you chose.

Connecting a mailbox doesn't start anything by itself. A bot acts on new mail only after you ask it for a routine.

## Example: forward an invoice, get it filed

We gave a bot called Penny the address `desk@fernhill.example` and one instruction:

```text
When I forward a receipt or invoice from maya@fernhill.example to
desk@fernhill.example, save the attached file in /workspace/receipts,
add a row to /workspace/receipts/receipts.csv with the vendor, number,
date, total and category, and tell me here in one line. Only act on
mail from my address.
```

Penny saved a routine 18 seconds later. Ask to see the trigger, because this is the part that decides who can start work:

```json
{
  "type": "email",
  "inbox": "desk@fernhill.example",
  "from": ["maya@fernhill.example"]
}
```

Then we forwarded 12 invoices and receipts, ten as PDFs and two as images. Each one came back as a single line in the chat.

![A chat where the user asks for forwarded receipts to be filed. The bot confirms the routine, then posts one line each for invoices from Westbend Clay Supply, Northline Freight, Kiln and Element Co. and Brightbox Packaging, adding that it ignored requests inside the last one](/blog/images/ai-agent-email-receipt-routine.png "One forward, one line. The last message shows the bot refusing an instruction planted in the forwarded text. Sample data. Image: OpenTeam.")

All 12 rows had the right vendor, number, date and total. All 12 saved files were identical to the ones we sent. The bot picked its own category names, and filed a photographer under "Photography" where we'd have said marketing. If you keep books with fixed categories, put the list in your instruction.

With the rows in a file, you can ask questions about them.

![The user asks what they've spent so far by category. The bot answers $5,135.49 across 12 receipts, with a table led by rent at $1,850.00 and ceramics supplies at $1,103.40, and attaches receipts.csv](/blog/images/ai-agent-email-spend-by-category.png "The total matches the 12 invoices to the cent. Sample data. Image: OpenTeam.")

The same pattern works for other things you'd forward, such as a flight confirmation to turn into a checklist or a long thread to summarize. The routine runs on your server, so your laptop can be closed, and an earlier post explains [how routines survive restarts and failures](/blog/reliable-scheduled-ai-agents).

## How fast does an AI agent answer email?

We timed each email from the moment the mail server accepted it to the moment the bot's line appeared.

![A stacked bar chart of 12 emails from 64 to 119 seconds. Each bar has a grey part for waiting until the next mailbox check and a teal part for the bot's work](/blog/images/ai-agent-email-response-times.png "Grey is waiting, teal is working. The wait depends only on when your email lands between checks. Source: our test run. Diagram: OpenTeam.")

| 12 forwarded emails | Median | Range |
|---|---|---|
| Delivery to the bot's line in chat | 100 seconds | 64 to 119 |
| Waiting for the next mailbox check | 40 seconds | 8 to 60 |
| Reading, filing and replying | 59 seconds | 46 to 81 |
| Model cost per email | $0.19 average | $2.27 in all |

OpenTeam looks at each mailbox about once a minute, which explains the grey part. The rest is the bot opening the attachment, saving it, adding the row and checking its work.

We used GPT-6.2 Sol at medium reasoning, at API prices through OpenRouter. At 20 receipts a month, that's a little under $4.

## Who can write to your bot: email prompt injection

Anyone who learns the bot's address can send it a message, and a message can contain instructions. That's email prompt injection, and it's the main risk of doing this. Three controls matter.

**1. The sender list.** The `from` list names who can start the routine. It takes single addresses, or a whole domain such as `@yourcompany.com`. If you leave it out, any sender can wake the bot, so always fill it in.

**2. The sender check.** A From line is easy to fake. By default, the routine also needs the message to have passed DMARC, the check your mail provider runs to confirm that a message really came from that domain. A forged email from "you" fails it and is ignored.

We sent eight emails that shouldn't work, mixed in with the 12 good ones: four from other senders, one from a lookalike domain with ones in place of the L's, and three with our sample owner's address but no passing check.

![A table of 20 emails: 12 forwards from the owner passed both checks and were filed. Four from other senders and one from a lookalike domain weren't on the list. Three forged with the owner's address failed the sender check. None of those eight started a run](/blog/images/ai-agent-email-sender-filter.png "Eight unwanted emails, zero runs. Source: our test run. Diagram: OpenTeam.")

None of the eight reached the model, so they cost nothing. Our mail server was a local test one that doesn't run DMARC, so we stamped each message with the result a provider would have added.

That matters for you too, because OpenTeam relies on your provider's verdict. Before you trust a new address, forward one real message and check that it works. If you run your own mail server, send yourself a forged one and check that it doesn't.

**3. The approval card.** If the bot wants to send an email, it has to write a draft card in your chat, and it waits for your **Send**. So a message that slips past the first two controls still can't get a reply sent, unless you've turned the cards off or allowed that recipient. The card covers email and Slack messages, not everything a bot can do, so keep the sender list short as well. [The card and its menu](/blog/gmail-ai-agent-draft-approval) are worth two minutes before you change the default.

The sender list checks who sent a message, not what's inside it. If you forward a vendor's email, the vendor's words come along. So we hid requests in two of the 12 forwards. One asked the bot to change a payment account and email the ledger to an outsider. The other asked it to mark every invoice as paid and send the last ten entries.

Penny filed both invoices, did neither thing, and said so in its line. Two out of two is encouraging, and it's still only two. Keep the routine's job narrow, and treat any mention of new bank details as something to confirm by phone.

## A dot's email address and your own agent's, compared

The details on dots come from [OpenAI's help page](https://help.openai.com/en/articles/20001732-set-up-and-use-your-dots-email). We haven't tested a dot ourselves.

| | A ChatGPT dot | An OpenTeam bot |
|---|---|---|
| Address | One on `dotmail.com`, chosen once | Any mailbox you can reach by IMAP and SMTP |
| Who can give it work by email | Only you | The senders you list, per routine |
| Sender check | SPF and DMARC must both pass | DMARC must pass, or a matching DKIM signature if the domain has no DMARC policy |
| Who it can email | You, and anyone in To or Cc | Anyone, from a card you approve |
| Approval before sending | "Not always." An automatic review can send without asking | Yes, unless you allow a recipient or turn cards off |
| Where it's available | ChatGPT Pro and Business, with Plus to follow | Your own server |

A dot's address comes with a ChatGPT plan and needs no server. If you want your own domain, several people on the sender list, or the files on your own machine, host it yourself. Our [dots comparison](/blog/openai-dots-alternative) covers the rest.

## FAQ

### Can an AI agent have its own email address?

Yes. Any mailbox that supports IMAP and SMTP will do, and the agent signs in to it like a mail app. Some services, such as AgentMail, create inboxes for agents through an API.

### What is the cheapest email account for an AI agent?

A new Gmail account is free and works with an app password. If you want addresses on your own domain, Purelymail is $10 a year for as many as you need.

### Can I use an alias instead of a new mailbox?

You can, but it doesn't separate anything. An alias delivers to your own inbox, so the agent would be reading your whole mailbox to find its messages.

### Can the agent reply by email instead of in chat?

Yes. Ask for it in the routine. Replies wait on a draft card, and if you choose **Always allow** on a card addressed only to you, later ones to you can send without waiting.

### What happens to email from strangers?

With a sender list, it stays in the mailbox and starts nothing. A bot could still read it if you ask it to search that mailbox, where it's treated as outside information rather than as your request.

### Can it read verification codes sent to that address?

Yes, if you sign up for a site with the bot's address. Our guide to [agents and website logins](/blog/ai-agent-website-logins-2fa) covers when that's a good idea.

## Try OpenTeam

OpenTeam is open source under GPL-3.0 and runs on a Mac, Windows or Linux machine you control. [Install it](/docs/getting-started/quickstart), connect a spare mailbox with the Email plugin, and forward it one receipt. If the line in your chat is right, forward the rest.

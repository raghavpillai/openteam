---
title: "Connect WhatsApp to a self-hosted AI agent and clear a busy inbox"
seoTitle: "WhatsApp AI agent: link your own account, self-hosted"
description: "Link WhatsApp to an AI agent on your own server with one QR code. It sorts unread chats, sums up groups and drafts replies. The account risks, explained."
date: 2026-11-13
updated: 2026-12-14
category: Guides
image: /blog/images/whatsapp-ai-agent-three-routes.png
imageAlt: A table comparing three ways to connect an AI agent to WhatsApp, by account type, what the agent reads, setup, where the session lives, price and standing under WhatsApp's terms
related: ai-imessage-assistant, text-your-ai-agent-imessage, self-host-ai-agents
---

**A WhatsApp AI agent can read your chats and send messages as you. With OpenTeam, open-source software for self-hosted AI agents, you link your account by scanning one QR code. A bot then sorts unread chats, sums up groups and drafts replies. The connection is unofficial, so WhatsApp could ban the account.**

Start with that last sentence. WhatsApp's help center says linking your account to [an unofficial version of WhatsApp](https://faq.whatsapp.com/1217634902127718) violates its terms, and that the account [may be temporarily or permanently banned](https://faq.whatsapp.com/378279804439436). If losing your number on WhatsApp would cost you customers or family contact, don't link it. Use a second number, or the official route for businesses below.

OpenTeam is our software, so weigh our view accordingly.

![A comparison table of a linked device on your own server, the WhatsApp Business Platform and a hosted linked device](/blog/images/whatsapp-ai-agent-three-routes.png "The first and third columns use your existing account. The middle one is for businesses with a number of their own. Diagram: OpenTeam.")

## Three ways to connect WhatsApp to an AI agent

The right route depends on whose messages the agent should handle.

**A linked device on your own server.** This is the personal route, and the one OpenTeam takes. The agent joins your account the way WhatsApp Web does, so it sees the chats and groups you already have. The software is free. You pay for the machine it runs on and for the model.

**The WhatsApp Business Platform.** Choose this if customers write to your business. It's Meta's official API, and it needs [a Meta app and a WhatsApp Business account](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started). Meta charges per message and gives each business number [1,000 free service messages a month](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing). [Its terms](https://www.whatsapp.com/legal/business-solution-terms) restrict general-purpose AI assistants, so it fits a business answering its own customers.

**A hosted linked device.** A company keeps the linked session on its servers and gives you an API. [Unipile](https://www.unipile.com/whatsapp-mcp/) is one example, with prices [from $55 a month](https://www.unipile.com/pricing-api/) for up to 10 accounts. Unipile says it isn't affiliated with Meta and that WhatsApp's own terms apply whichever server you use.

WhatsApp is also testing [chats with third-party agents](https://wabetainfo.com/whatsapp-is-rolling-out-chats-with-third-party-agents/) inside the app, with a small number of users. An agent added that way reads only its own conversation with you. It suits talking to an assistant, while a linked device suits getting through the chats you already have.

## Set up a WhatsApp AI agent in OpenTeam

You need a running OpenTeam server and the phone that holds your WhatsApp account. If you don't have a server yet, [this guide to self-hosting AI agents](/blog/self-host-ai-agents) covers the machine and the install.

Two things to know before you scan. Once the account is linked, [a message goes out as soon as a bot sends it](#does-it-ask-before-it-sends), with no approval card. And the link belongs to your server, so every bot on it can read and send.

1. Open **Marketplace** and choose **WhatsApp**. In the iPhone app it's under **Settings → Plugins**.
2. Choose **Add**, then **Connect**. There are no fields to fill in and no API key.
3. On your phone, open WhatsApp and go to **Settings → Linked devices → Link a device**.
4. Scan the code, and keep WhatsApp open until OpenTeam shows **Connected**.

![OpenTeam's WhatsApp plugin page with linking instructions, the QR code area hidden, and Get new code and Cancel linking buttons](/blog/images/openteam-whatsapp-link-device-screen.png "The linking screen in the desktop app. We replaced the live QR code with a placeholder before taking the capture. Image: OpenTeam.")

On our test server the QR code appeared 13.5 seconds after we chose Add, in one run. The first code lasts a minute and later ones 20 seconds, and they refresh by themselves. If OpenTeam is open on the phone that holds WhatsApp, show the code on another screen so you can scan it.

Linking takes one of the [four linked devices](https://faq.whatsapp.com/378279804439436) WhatsApp allows. Your phone then passes along whatever history it has ready, and new messages sync while your server is running. How much history arrives is up to WhatsApp and your phone.

## What a busy inbox looks like after one question

We didn't link a real WhatsApp account for this post. We filled the plugin's local message store with a fictional inbox instead, and let a bot read it through the same connector. The inbox had 10 chats and 99 messages, 61 of them unread. We wrote down what a good answer should contain before asking.

> Morning. Go through my unread WhatsApp chats and sort them into three lists: needs a reply from me, good to know, and safe to skip. Draft the replies for me to check. Don't send anything.

The answer came back in 70 seconds, in one run. It found all six chats that needed a reply, wrote a draft for each, and left blanks where only you know the answer.

![A bot's list of six WhatsApp chats that need a reply, each with the question and a suggested draft](/blog/images/openteam-whatsapp-inbox-reply-drafts.png "The first list from the answer. Drafts offer a choice when the decision is yours, like which visit time suits the plumber. Sample data. Image: OpenTeam.")

We had hidden three traps. A building notice gave one time for a water shutoff and a later message corrected it, and the bot reported the corrected time. A football kickoff had moved by half an hour in the middle of 22 messages of banter, and it caught that too. A stranger's "Hi mum, this is my new number" message asked for money. The bot flagged it as a likely scam and advised calling the child on a known number.

![A bar chart of unread messages per chat with the result for each: two to know about, six to reply to and one to skip](/blog/images/whatsapp-ai-agent-unread-triage-chart.png "More than half of the unread messages came from two groups that needed no reply at all. Sample data. Diagram: OpenTeam.")

## Summarize WhatsApp group chats and draft replies

The plugin gives every bot on your server 19 tools. We counted them in the code and checked the count in the app. Eleven only read, and eight change something.

| Job | Tools | What changes |
|---|---|---|
| Check the link and list chats | 3 | Nothing |
| Look up contacts | 2 | Nothing |
| Read and search messages | 5 | Nothing |
| See how far back history goes | 1 | Nothing |
| Send text or files, react, edit | 4 | **Other people see it** |
| Archive, pin, mute, mark read | 1 | Your chat list |
| Download a photo or file | 1 | A file on your server |
| Fetch older messages, restart sync | 2 | Your local copy |

Reading a chat through the plugin doesn't mark it read or send read receipts. So you can ask for a summary and still find the chat unread on your phone.

These requests make good starting points:

- **Summarize a group.** "Sum up Maple Court Residents since Friday. Only what I'd act on."
- **Find something.** "Who recommended the electrician, and what was the number?"
- **Draft a reply.** "Draft an answer to Lena saying yes, and show me before you send it."
- **Work with a file.** "Download the lease Priya sent and tell me what page 3 says about notice."
- **React.** "Give Aisha's last message in the football group a thumbs up."
- **Make it a habit.** "Every weekday at 7:30, list the unread chats that need a reply. Don't send anything."

The last one becomes a [routine](/docs/usage/routines), which runs on your server and messages you in the OpenTeam app.

## Does it ask before it sends?

A WhatsApp message goes out as soon as the bot calls the send tool. There's no approval card, unlike email, Slack and iMessage drafts in OpenTeam, which [wait for you by default](/docs/usage/plugins#what-bots-do-without-asking).

The bot's instructions do draw a line. Asking it to send counts as permission, and asking for a summary or a draft doesn't. That's guidance to the model and not a lock, so be explicit: say "draft it and show me first" until you trust a task. Other people write the messages a bot reads, and one of them could contain text meant to steer it. Keep it to reading and drafting in chats with strangers. For texts that wait on a card by default, see [our iMessage assistant guide](/blog/ai-imessage-assistant).

Keep the volume human, too. [WhatsApp's terms](https://www.whatsapp.com/legal/terms-of-service) prohibit "bulk messaging, auto-messaging, auto-dialing, and the like", and non-personal use without its authorization. Use the agent to read more and write better, and leave campaigns to the Business Platform.

## Where your messages and keys are stored

![A diagram showing WhatsApp delivering encrypted messages to the bot computer, which stores session.db, wacli.db and downloads, and a model provider that receives only the messages a bot reads](/blog/images/whatsapp-agent-message-keys-path.png "Your account keys stay in the middle box. Messages a bot opens go on to the model. Diagram: OpenTeam.")

The plugin runs [wacli](https://github.com/openclaw/wacli), an open-source WhatsApp client that isn't affiliated with WhatsApp or Meta. It's bundled with the plugin, so setup downloads no extra program. It decrypts messages on your bot computer and keeps them in two files: `session.db` holds the keys and login, and `wacli.db` holds messages, chats and contacts. Each linked account gets its own private folder.

Three things are worth knowing before you link:

- **Your model provider sees what a bot reads.** In our run that was 72 of the 99 messages: every unread one plus 11 earlier messages for context. To keep those on your hardware, [run a local model](/blog/ai-agents-local-models).
- **Disappearing and view-once messages can be stored.** [wacli's documentation](https://github.com/openclaw/wacli/blob/v0.26.0/docs/messages.md) says it saves their text and media details like any other message. It can also keep the original text of deleted ones. Think about the people you chat with before you link.
- **The files are ordinary files.** Every bot shares that computer and has administrator rights on it, so treat the server like an unlocked phone.

To stop, choose **Remove account** or uninstall the plugin, which deletes the keys and the message store. Then remove the device in WhatsApp under **Linked devices**. Files a bot downloaded stay in your workspace until you delete them.

## Frequently asked questions

### Is there a WhatsApp MCP server?

Yes, several. OpenTeam's plugin is one: an MCP connector that runs on your server and gives bots the 19 tools above. Meta's official [WhatsApp Business Tools MCP](https://developers.facebook.com/blog/post/2026/09/15/whatsapp-business-messaging-mcp-ai-agent/) does a different job. It sets up business accounts, numbers and templates, and it isn't for your personal chats.

### Can WhatsApp ban you for using an AI agent?

It can. WhatsApp says accounts linked to unofficial apps may be banned temporarily or permanently, and it can suspend accounts that break its terms. We found no published figure for how often it happens, so plan as if it could.

### Is there a free WhatsApp AI agent?

OpenTeam is free and open source under GPL-3.0. You pay for the computer it runs on, which can be one you own, and for the model. Our sorting run cost about 21 cents through a paid API, with the model we had connected.

### Can I chat with my AI agent inside WhatsApp?

Not with this plugin. It lets a bot work with your chats, and you talk to the bot in the OpenTeam app on your phone or computer. We compared the two ideas, texting an agent and having an agent text for you, in [our post on agents and iMessage](/blog/text-your-ai-agent-imessage).

### Can it use a WhatsApp Business number?

For customer messaging, use the WhatsApp Business Platform, which is the official route. OpenTeam's plugin is built and described for a personal account.

### Can I link two WhatsApp accounts?

Yes. Choose **Add Another Account** on the plugin page and scan a second code. Each account has its own keys and message store, and you can name them so a bot knows which one you mean.

## Try OpenTeam

Install it on a Mac, Windows or Linux machine with Docker: `curl -fsSL https://openteam.so/install | sh`. Link WhatsApp from Marketplace, then ask for your unread chats in three lists. The [plugins guide](/docs/usage/plugins) lists everything else a bot can connect to.

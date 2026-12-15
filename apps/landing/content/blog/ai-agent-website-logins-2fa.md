---
title: "Let an AI agent sign in for you: 1Password, 2FA and handoffs"
seoTitle: "AI agent login: 1Password, 2FA codes and screen takeover"
description: "How an AI agent logs in to websites for you: five routes, what the model sees in each, and 27 timed runs on public practice sites, 2FA codes included."
date: 2026-11-24
category: Guides
image: /blog/images/ai-agent-login-test-results.png
imageAlt: A chart of eight sign-in types run by OpenTeam bots, with whether a person was needed, how many runs signed in, and the median seconds for each, from 16 to 105
related: ai-agent-own-computer, ai-agent-everyday-errands, gmail-ai-agent-draft-approval
---

**An AI agent login can work five ways: you sign in once and it stays signed in, you take over its screen, you fill in a secure form, it reads 1Password, or it reads a code from email. OpenTeam's self-hosted AI agents do all five. The first three keep your password out of the conversation.**

We build OpenTeam, so weigh our view accordingly. For this post we sent bots to public practice sites that publish their own test logins, 27 timed runs in all. No real account was involved.

![A chart of eight sign-in types: already signed in, 16 seconds; username and password, 25; drop-down and checkbox, 29; pop-up window, 32; authenticator code, 34; browser prompt, 35; signing in yourself, 74; one-time code page, 105. Every run signed in](/blog/images/ai-agent-login-test-results.png "27 runs on GPT-6.2 Sol at medium reasoning, all on one Mac. Every one ended signed in. Source: our test runs. Diagram: OpenTeam.")

| Sign-in type | What the bot did | Person needed | Seconds, median (range) |
|---|---|---|---|
| [Site another bot had signed in to](https://the-internet.herokuapp.com/login) | Opened the members' page directly | No | 16 (16 to 23) |
| [Username and password](https://the-internet.herokuapp.com/login) | Filled the form, checked the next page | No | 25 (20 to 43) |
| [Login with a drop-down and a checkbox](https://authenticationtest.com/complexAuth/) | Filled, selected, ticked, submitted | No | 29 (26 to 41) |
| [Login in a pop-up window](https://authenticationtest.com/newWindowChallenge/) | Followed the new window and signed in there | No | 32 (28 to 60) |
| [Password and authenticator code](https://authenticationtest.com/totpChallenge/) | Worked out the current 6-digit code from the site's published secret | No | 34 (33 to 42) |
| [The browser's own login prompt](https://the-internet.herokuapp.com/) | Typed into the prompt with mouse and keyboard | No | 35 (23 to 40) |
| [A sign-in we did ourselves](https://practicetestautomation.com/practice-test-login/) | Opened the page, handed us the screen, read the result | Yes | 74 (56 to 104) |
| [Email address and one-time code page](https://practice.expandtesting.com/otp-login) | Entered the address, waited for the code step, entered the code | No | 105 (73 to 112) |

The practice sites print their logins on the page, so these rows time the clicking and typing. Where a real password should come from is the more important question, and the rest of this post is about that.

## What the model sees when an AI agent logs in to a website

A bot decides what to do next from its conversation: your messages, what its tools return, and pictures of its screen. Anything in there goes to the model provider you chose and stays in the bot's history. So the useful question about any AI agent login is whether the password itself ends up in that conversation.

![A table of six routes showing what you type and what the model sees. Already signed in, taking over the screen and the secure form keep values out of the chat. The 1Password plugin and codes from a mailbox put values in the conversation. Pasting a password in the chat is marked avoid](/blog/images/ai-agent-login-what-model-sees.png "The same login, six ways. The label on the right is the one to choose by. Diagram: OpenTeam.")

None of this hides what the account contains. Once a bot is signed in, it can read whatever that account shows, and so can the model. Pick accounts with that in mind.

## Route 1: sign in once, and every bot is signed in

This is the route to use first. Each bot has its own Chromium on your server, and the browsers share sign-ins. Sign in on one bot's screen and the others are signed in within seconds ([how that works](/blog/ai-agent-own-computer)).

We checked it by having one bot sign in to a practice site. Then we asked a second bot, which had never seen the login, to open the members' page without signing in. It got straight in, three times out of three.

![A chat with a second bot: asked to open the members' page without signing in, it reports that the Secure Area opened without a redirect and lists the page text, including Logged in as tomsmith](/blog/images/ai-agent-shared-sign-in.png "The second bot never had the login. The first bot's sign-in was enough. Image: OpenTeam.")

Sign-ins that the site remembers also last across restarts. Tick **Remember me** or **Stay signed in** when the site offers it. A session that the site ends when the browser closes will need a fresh sign-in.

Because sign-ins are shared, every bot on your server can use every site you sign in to. If one project shouldn't reach an account, use a separate login for that project, or a separate server.

On a Mac, there's a shortcut: a bot can import your existing Chrome sign-ins for the sites a task needs. It does that through the [desktop app on your Mac](/docs/usage/computer#use-your-own-computer), without asking first, so name the sites you mean.

## Route 2: take over the screen for one step

Some sign-ins need you: single sign-on through your company, a passkey, an approval on your phone, a QR code. When the bot reaches one, it posts a card and stops.

![The OpenTeam desktop app: after being asked to let the person sign in, the bot posts a card titled Take over the computer, with Skip and Take over buttons](/blog/images/ai-agent-take-over-request.png "We asked for the handoff here. Bots also send this card on their own when a step needs a person. Image: OpenTeam.")

1. Choose **Take over**. The bot's screen opens, and its mouse and keyboard stop.
2. Sign in on the page, as you would on your own computer.
3. Choose **I'm done**. Control goes back, and the bot carries on from what's on the screen. Leave any "show password" option off, because the bot can see what the page shows.

![A bot's screen at full size with the practice login filled in: the username student, a masked password, and a control bar reading You're in control with an I'm done button](/blog/images/ai-agent-take-over-sign-in.png "Our hands on the bot's browser. The bar at the bottom says who has control. Image: OpenTeam.")

In our runs the page was ready 25 to 46 seconds after we asked. Typing the login took about 11 seconds, and the bot read us the result 8 to 35 seconds after **I'm done**.

It also checks your work. On one warm-up, we filled in the form but never pressed **Submit**. The bot looked, said the fields were filled but nothing confirmed a sign-in, and asked us to finish the step.

You can take control without being asked, too. Open the bot, choose the computer button, then **Take control**. On iPhone and iPad the steps are the same, and the request card is titled **Your help is needed**.

## Route 3: fill in a secure form

When a page only needs typing, you don't have to open the screen. Ask for a form:

```text
Sign in to example.com for me. I'd rather type the login myself,
so send me a secure form for the username, password and 6-digit code.
```

![A secure form in the bot's chat with a username, a masked password and a six-digit code, with Continue, Open the screen and Dismiss buttons](/blog/images/ai-agent-secure-login-form.png "The form names the fields it found on the page. This is a practice site's published login. Image: OpenTeam.")

The form is tied to one website. Before filling anything, the server checks that the page in the bot's browser is still on that site. What you type goes into the page's own fields, and the bot gets a receipt saying which fields were filled.

We ran this five more times, separately from the 27 runs in the chart, on a [practice page with a password and an authenticator code](https://seleniumbase.io/realworld/login). The form arrived in 28 to 51 seconds, and all three fields were filled every time. Then we searched the server's messages and run records for the username and password we had typed: zero matches.

Filling and signing in are separate steps. The bot can press **Sign in** for you, or you can choose the computer button and press it yourself. For a page that asks only for a one-time code, the form can press Enter for you, which helps when the code expires in 30 seconds.

## Route 4: give your AI agent a password manager

For sites a bot signs in to often, without you around, connect 1Password. The bot looks up the login for the site, types it in, and reads the current authenticator code if the item has one.

**The values it reads appear in the conversation.** The username, password or code passes through the model as text. That's the trade for not being needed, and it's why the vault should be small:

1. In 1Password, make a new vault, for example "Bots". Service accounts [can't open](https://www.1password.dev/service-accounts/get-started) your Personal, Private, Employee or default Shared vault.
2. Put in only the logins bots should use, each with its website address. If the site uses an authenticator app, add its one-time password to the item.
3. Under **Developer → Directory → Other**, choose **Create a Service Account**, and let it read that one vault. Its access can't be edited later; to change it, you make a new account and token.
4. Copy the token. 1Password shows it once.
5. In OpenTeam, open **Marketplace**, choose **Add** on **1Password**, and paste the token.

The token goes to every bot's computer processes and is removed from command output. All your bots can use the vault. 1Password allows Individual and Families accounts [1,000 service account requests a day](https://www.1password.dev/service-accounts/rate-limits), and bots look up a login only when a task needs one.

To cut access, revoke the service account in 1Password. To cut it for one site, move that login out of the vault and change the password.

## Route 5: let it read the code from email

Many sites email a code or a link instead of asking for a password. A bot with a mailbox can read that message itself. Use the [Email plugin](/docs/integrations/email) with a mailbox made for bots, or the Gmail plugin.

Register the bot's accounts with that address, so the codes arrive where the bot can see them and your own inbox stays out of it. As with 1Password, the code passes through the conversation. An emailed code is usually spent once used, so that matters less than a password.

The Email plugin signs in with an app password and works with Gmail, iCloud, Fastmail and others, but not with Outlook.com or Microsoft 365. Replies wait for [your approval on a draft card](/blog/gmail-ai-agent-draft-approval).

## Which login goes where

| The account | Use |
|---|---|
| A site you use often, with "remember me" | Route 1: sign in once on a bot's screen |
| Company single sign-on, passkey, phone approval, QR code | Route 2: take over |
| A password you want the model never to see | Route 2 or 3 |
| A code sent to your phone by text | Route 3: type it into the form |
| A low-stakes account used on a schedule | Route 4: 1Password, in a vault for bots |
| An account that emails a code | Route 5, with a mailbox for bots |
| Your bank, main email or domain registrar | Keep it to yourself, or route 2 for one task, then sign out |

Four habits make every route better:

- **Make the bot its own account.** A view-only seat, a supplier login with ordering turned off, or a separate customer account limits what any mistake can touch.
- **Never paste a password in the chat.** It stays in the history, and it reaches the model.
- **Say where to stop.** "Download the invoices, don't change anything" is clear. We did the same in our [everyday errands test](/blog/ai-agent-everyday-errands).
- **Check the site's rules.** Some services forbid automated access and can close an account for it.

Bots browse from your server's address unless you choose otherwise. For sites you already use from home, they can [browse through your own connection](/blog/ai-agent-home-internet-connection).

## How we tested

Everything ran on one OpenTeam server in Docker on a Mac that was busy with other work. Every bot used GPT-6.2 Sol at medium reasoning through OpenRouter. We cleared each site's cookies from the bots' browsers before a sign-in run, and left them in place for the shared sign-in.

Routes 4 and 5 are described from the plugins' docs and code. We didn't connect a 1Password account or a mailbox for this post, so they have no times. The one-time code row used a practice page that prints its code.

The plain username and password case has six runs, because we repeated it to set up the shared test. The other seven have three each. Times run from our message to the bot's answer. Attempts that our own test script mistyped, or that a restart of the test server cut off, aren't counted.

For the takeover runs, a script played the person in the real desktop app: it chose **Take over**, clicked, typed and chose **I'm done**. A person hunting for a password will take longer.

## Frequently asked questions

### Can AI agents log in to websites?

Yes, if they have a browser. In our runs, OpenTeam bots handled a plain login form, a pop-up window, a browser prompt, an authenticator code and a one-time code page. For steps that need your device, such as a passkey, the bot hands you its screen.

### Can an AI agent do 2FA?

It depends on the second factor. Authenticator codes can come from 1Password, and emailed codes from a mailbox the bot can read. For a text message, you type the code into a secure form. Push approvals, passkeys and QR codes need you.

### Is it safe to give an AI agent my password?

Don't type one into the chat. Sign in on the bot's screen or use a secure form, and the password stays out of the conversation. If bots need a stored login, use a separate 1Password vault and an account that can do only what the job needs.

### Does the AI see my 1Password passwords?

It sees the ones it reads. A bot can list the logins in the vaults you shared with the service account. When it reads a username, password or code to sign in, that value appears in its conversation and goes to your model provider.

### Will the agent stay signed in?

On sites that remember you, yes, across all your bots and after restarts. Sites that end sessions quickly, such as banks, will ask again. The bot then uses whichever route you've set up, or asks you.

### What about CAPTCHAs?

Bots try one first when it blocks a task you gave them. If they can't get past it, you get the same **Take over** card.

## Try OpenTeam

OpenTeam is free and open source. Install it with `curl -fsSL https://openteam.so/install | sh`, then follow the [quickstart](/docs/getting-started/quickstart). Open your first bot, choose the computer button and sign in to one site: that covers every bot you add later.

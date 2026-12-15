---
title: Put an AI agent on your iPhone's Action button
seoTitle: "iPhone Action button AI: five agent shortcuts to set up"
description: "Put an AI agent on the iPhone Action button: five shortcuts with setup steps, how fast our server answers, and what a press does for ChatGPT and Claude."
date: 2026-11-29
category: Guides
image: /blog/images/iphone-action-button-choose-shortcut.png
imageAlt: "Two iPhone settings screens: a grid of saved shortcuts named Talk To Desk, What's Next, Save receipt, Voice Note To Desk and Morning List, and the Action button set to run Talk To Desk"
related: voice-notes-ai-agent-iphone, claude-dispatch-alternative, iphone-duo-ai-agent-app
---

**To put AI on the iPhone Action button, save a shortcut that calls your assistant, then pick it in Settings → Action Button → Shortcut. Most assistants use the press to open a chat. With OpenTeam, our app for self-hosted AI agents, the press can hand over a whole task while you stay where you are.**

OpenTeam is our app, so weigh our view accordingly. We built the shortcuts below on Apple's iPhone simulator, and timed our server answering the requests they send. We haven't timed a press on a phone. Every claim about another assistant links to the page we took it from.

## iPhone Action button AI: what one press does

| Assistant | What a press can do | Does its app open? |
|---|---|---|
| **OpenTeam** | Send a saved or dictated task to one bot, start a routine, or open a chat already recording | Only for a chat or a recording |
| **ChatGPT dot** | [Open your dot](https://learn.chatgpt.com/docs/dots/channels) ready to type, dictate or call | Yes |
| **ChatGPT Voice** | Start a voice conversation, [per MacRumors](https://www.macrumors.com/how-to/chatgpt-iphone-action-button-assistant/) | Yes |
| **Claude** | [Open Claude](https://support.claude.com/en/articles/10302511-access-claude-for-ios-on-your-lock-screen-control-center-and-action-button), or run [Ask Claude](https://support.claude.com/en/articles/10263469-use-claude-app-intents-shortcuts-and-widgets-on-ios) inside a shortcut you build | Not with Ask Claude |
| **Gemini** | Open to type, dictate or talk live, through its Shortcuts actions, [per MacStories](https://www.macstories.net/news/gemini-for-ios-gets-lock-screen-widgets-control-center-integration-basic-shortcuts-actions/) | Yes |
| **Grok Bot** | Start a voice chat, [per iPhone in Canada](https://www.iphoneincanada.ca/2026/10/19/grok-bot-iphone-action-button/) | No, says the same report |

Where the vendor's own help covers the button, we link to that. For ChatGPT Voice, Gemini and Grok Bot we found no vendor page about it, so those rows rest on press reports. Google's own page describes its [widgets and its Lock Screen and Control Center controls](https://support.google.com/gemini/answer/16179553?co=GENIE.Platform%3DiOS).

The difference that matters is between opening something and starting something. A voice chat is the better use of the button when you want to think aloud. When you already know what you want done, a task you can send and forget takes less of your attention.

## Set up the Action button for an AI agent

You need the OpenTeam iPhone app, connected to your server, with at least one bot. Ours is called Desk.

**First, make the shortcut.**

1. Open Apple's **Shortcuts** app and tap **+**.
2. Search for **Dictate Text** and add it.
3. Search for OpenTeam and add **Send a task to a Bot**. It reads "Ask Bot to Instructions".
4. Tap **Bot** and choose yours. Shortcuts usually drops **Dictated Text** into the instructions for you; if it hasn't, tap that field and pick it.
5. Name it something like "Talk To Desk".

**Then, give it the button.**

1. Open **Settings → Action Button**.
2. Swipe until you reach **Shortcut**.
3. Tap **Choose a Shortcut** and pick the one you made.

![Two iPhone screens. The first shows a grid of saved shortcuts. The second shows the Action button page in Settings with Talk To Desk assigned under Shortcut.](/blog/images/iphone-action-button-choose-shortcut.png "Choose the bot inside the shortcut, so the button never has to ask you which one. Captured on Apple's iPhone simulator. Image: OpenTeam.")

Now press and hold the button. [Apple's guide](https://support.apple.com/guide/iphone/use-and-customize-the-action-button-iphe89d61d66/ios) warns that picking the Shortcut action without choosing a specific one leaves the button doing nothing, so check that a name shows under the word Shortcut.

OpenTeam's actions need an unlocked iPhone. Sending a task, starting a routine and searching messages also need your server to be reachable, which away from home usually means [a private network such as Tailscale](/blog/tailscale-https-self-hosted-ai-agents).

## Five Action button shortcuts for an AI agent

We built these in Apple's Shortcuts app with the actions OpenTeam provides. None has more than two steps. To try the results, we sent the same requests straight to our server.

![Five shortcut editors: Talk To Desk with Dictate text and Ask Desk, What's Next with a saved question, Morning List with a routine, Save receipt with the latest screenshot attached, and Voice Note To Desk.](/blog/images/iphone-action-button-ai-agent-recipes.png "All five, as they look in the Shortcuts editor. Swap Desk for your own bot's name. Image: OpenTeam.")

### 1. Talk To Desk: say it and it's sent

**Actions:** Dictate Text, then Send a task to a Bot.

This is the one to start with, because it covers everything you can say. "Add this to my notes as a to-do: order more masking tape, two rolls" puts it on the list. "Find out when the tile shop closes" gets you an answer. Apple's dictation writes the text, so it needs no transcription provider on your server.

Keep a spoken task to one job and say where the result should go. Our guide to [voice notes an agent can act on](/blog/voice-notes-ai-agent-iphone) has the habits that help, tested on ten rambling briefs.

### 2. What's Next: one question, always the same

**Action:** Send a task to a Bot, with the text typed in.

Ours reads "What's next today? Check today.md and answer in one line." Write the length you want into the question. A one-line answer is what you need when you're walking between two places.

Good candidates are anything you ask more than once a day: the next appointment, whether an order has shipped, what's still open on a job.

### 3. Save receipt: your newest screenshot, filed

**Actions:** Get Latest Screenshots, then Send a task to a Bot with the screenshot attached.

Open the arrow on the task action to find **Attachments**, then touch and hold it and choose **Latest Screenshots**. The instruction is "Add this to receipts.csv: shop, date, total."

We sent five made-up receipts to the bot with that instruction. All five rows landed in the file with the right shop, date and total.

![A chat where a screenshot of a receipt for $51.80 is followed by "Add this to receipts.csv: shop, date, total." The bot confirms the shop, date and amount, and a routine's message follows.](/blog/images/action-button-receipt-to-spreadsheet.png "How the result looks in the desktop app. The last line comes from the routine in shortcut 5. Sample data. Image: OpenTeam.")

### 4. Voice Note To Desk: for longer thoughts

**Action:** Record a voice note to a Bot.

This one does open OpenTeam, with the recording already running and your hands free. Talk for up to five minutes and tap send when you're ready. It suits a site visit or the drive home, when you'd like to pause and change your mind.

It uses your server's transcription provider, which you set up once in [Settings → Voice notes](/docs/configuration/transcription).

### 5. Morning List: run a routine now

**Action:** Run an OpenTeam routine.

A [routine](/docs/usage/routines) is a job with a schedule. This action runs it once, right away, and leaves the schedule alone. Ours reads the day's list on weekday mornings, and the button runs the same check after the plan changes.

When we ran that routine from the server, it reported what was new. When nothing had changed since the last check, it stayed quiet.

## How long until the AI agent answers?

Once the request reaches the server, between 3 and 10 seconds in our runs, for jobs that read or write one file.

![A dot plot of reply times. What's Next has a median of 3.5 seconds over 10 runs, Talk To Desk 5.1 over 6, Save receipt 8.8 over 5 and Morning List 8.9 over 5.](/blog/images/iphone-action-button-reply-times.png "Time from your server receiving the request to the bot's finished reply. A bigger job takes longer, and you don't wait for it. Chart: OpenTeam.")

| Shortcut | Runs | Median | Fastest | Slowest |
|---|---|---|---|---|
| What's Next | 10 | 3.5 s | 3.1 s | 5.9 s |
| Talk To Desk, adding a to-do | 6 | 5.1 s | 4.8 s | 6.1 s |
| Save receipt | 5 | 8.8 s | 8.2 s | 9.4 s |
| Morning List, after a change | 5 | 8.9 s | 7.4 s | 9.0 s |

Here's exactly what that covers. We built the shortcuts on Apple's simulator, which has no physical button, so we didn't time a press on a phone. Instead we sent the requests those actions send straight to our server and timed the replies, with typed text in place of dictation. Your press, the unlock, the speaking and your connection come on top.

The server accepted each request in under a tenth of a second. That's the point where your phone's part is done, and the shortcut shows "Sent to Desk". The first three cost 1 to 3 cents a request in model usage, with GPT-6.2 Sol.

![Three rows of steps. You press, unlock and speak. Your iPhone runs the shortcut, sends the request and shows Sent to Desk. Your server starts the bot, does the work and replies in the chat.](/blog/images/iphone-action-button-press-to-reply.png "For a task or a routine, OpenTeam stays in the background and the answer waits in the chat. Diagram: OpenTeam.")

## Action button, Back Tap or Control Center?

All of them can run the same saved shortcut. We counted the gestures it takes to send the What's Next question from an unlocked phone on its Home Screen.

| Route | Gestures | Where to set it |
|---|---|---|
| Action button | 1 press and hold | Settings → Action Button |
| Shortcut on the Home Screen | 1 tap | Add to Home Screen, or a Shortcuts widget |
| Back Tap | 2 or 3 taps on the back | Settings → Accessibility → Touch → Back Tap |
| Control Center | 1 swipe, 1 tap | Control Center → + → Add a Control → Shortcut |
| Typing it in the app | 4 taps and 57 characters | Nothing to set up |

[Back Tap](https://support.apple.com/guide/shortcuts/run-shortcuts-tapping-iphone-apd897693606/ios) is the most useful companion, because it holds two shortcuts: one on a double tap, one on a triple. Put Talk To Desk on the button and What's Next on a double tap, and neither needs you to look at the screen.

[Control Center](https://support.apple.com/guide/shortcuts/apd06a9201d4/ios) has room for more than one shortcut, so it suits the ones you use a few times a week. You can also [swap a Lock Screen control](https://support.apple.com/guide/iphone/create-a-custom-lock-screen-iph4d0e6c351/ios) for a shortcut; the phone still has to be unlocked before OpenTeam acts.

## Which iPhones have an Action button?

Apple's [list of models](https://support.apple.com/guide/iphone/aside/iph44c8b4227/27/ios/27) covers these:

- **iPhone 15:** 15 Pro and 15 Pro Max only.
- **iPhone 16:** 16, 16 Plus, 16 Pro, 16 Pro Max and 16e.
- **iPhone 17:** 17, 17 Pro and 17 Pro Max, plus iPhone Air. The [17e](https://www.apple.com/iphone-17e/specs/) has one too, according to its spec page.
- **iPhone 18:** 18 Pro and 18 Pro Max.

[iPhone Duo's spec page](https://www.apple.com/iphone-duo/specs/) lists volume buttons, Camera Control and a side button, with no Action button. Use Control Center or a Home Screen shortcut there. OpenTeam has [its own layout for the Duo](/blog/iphone-duo-ai-agent-app) on both screens.

## Which assistant should get the button?

**OpenTeam**, if you want the press to start work: filing, checking, looking things up, kicking off a routine. The bots run on your own server with the model you choose, and the answer is in the chat when you look.

**ChatGPT or Gemini**, if you mostly want a live voice conversation.

**Claude**, if you like building shortcuts that pass its answer to the next step.

You don't have to choose only one. Apple's [Choose from Menu](https://support.apple.com/guide/shortcuts/use-the-choose-from-menu-action-apdd7bf369da/ios) action puts several options behind one press, at the cost of an extra tap.

## FAQ

### Can the Action button open ChatGPT?

Yes. Add the ChatGPT action you want to a shortcut and assign that shortcut to the button. OpenAI documents this for [its dots](https://learn.chatgpt.com/docs/dots/channels), with Messaging, Dictation and Call modes.

### How do I put Claude on the Action button?

Anthropic's steps are Settings → Action Button → Controls, then Open Claude. To send a prompt without opening the app, build a shortcut with the Ask Claude action and assign that instead.

### Does the Action button work when the iPhone is locked?

It depends on what you've assigned. OpenTeam's actions need the iPhone unlocked first, so a glance at Face ID comes before the task goes out.

### Can one button run two AI shortcuts?

The button holds one shortcut. Put a Choose from Menu action at the top of it and you can pick between several each time you press.

### What are the best Action button shortcuts for AI?

The ones with no follow-up question. A fixed prompt to a fixed bot or assistant, with the length of the answer written in, beats a general "ask anything" shortcut that makes you type. Start with dictation, then add a saved question once you notice yourself repeating it.

### Do I need an iPhone 15 Pro or later?

Only for the button. OpenTeam's actions work on any iPhone with iOS 18 or later, through Control Center, a Home Screen shortcut or Back Tap.

## Try OpenTeam

OpenTeam is free and open source, and runs on a computer, home server or cloud VM you control. Install it with `curl -fsSL https://openteam.so/install | sh`. Then get [TestFlight](https://apps.apple.com/app/testflight/id899247664), open the [public beta invite](https://testflight.apple.com/join/KFBFPkjP), and connect the app with the [apps guide](/docs/getting-started/apps).

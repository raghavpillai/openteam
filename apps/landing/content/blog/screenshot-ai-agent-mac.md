---
title: How to ask an AI agent about whatever is on your Mac screen
seoTitle: "AI that can see my screen on Mac: 5 ways to ask compared"
description: Ask an AI about your Mac screen with one shortcut. What ChatGPT, Claude, Grok Bot and ScreenBot capture, where answers land, and 12 sample screens tested.
date: 2026-12-11
category: Guides
image: /blog/images/screenbot-composer-error-dialog.png
imageAlt: "A Mac error dialog saying an export needs 1.90 GB of free space, with ScreenBot's floating composer below it holding a screenshot and the question: how much do I actually need to clear for this to work?"
related: voice-notes-ai-agent-iphone, iphone-action-button-ai-agent, ai-agent-own-computer
---

**The quickest AI that can see your screen on a Mac is one that opens over the app you're in. In OpenTeam, our app for self-hosted AI agents, press both Command keys, type a question and hit Return. ChatGPT, Claude and Grok Bot have their own versions, and they differ in what they capture.**

Grok Bot joined the others on December 11 with [Point and Chat](https://grok.com/product/bot/changelog). ScreenBot is ours, so weigh our view accordingly.

## AI that can see my screen on Mac: the options

Every row comes from the vendor's own page, linked in the first column. "Not stated" means that page doesn't say.

| On a Mac | Default shortcut | What it captures | Where the answer arrives | Where the image goes |
|---|---|---|---|---|
| [**ScreenBot** (OpenTeam)](/docs/usage/files#send-a-screenshot-with-screenbot) | Both ⌘ keys | The whole display under your pointer | The chat of the bot you pick | Your own server, then the model you connected |
| [**ChatGPT** Appshots](https://learn.chatgpt.com/docs/appshots) | Both ⌘ keys | The frontmost window, plus its text, including text scrolled out of view | A new chat, or one you used in the last 60 seconds | Shared with ChatGPT; a copy is kept in the session file on your Mac |
| [**Claude** quick entry](https://support.claude.com/en/articles/12626668-use-quick-entry-with-claude-desktop-on-mac) | Double-tap Option | An area you drag, or a window you click | A new chat, or one of your five most recent | To Claude; storage not stated |
| [**Grok Bot** Point and Chat](https://grok.com/product/bot/changelog) | Not stated; also in the menu bar | "Anything on your screen" | A bot | [SpaceXSI's servers](https://docs.grok.com/grok-bot/security/data-and-privacy), like any attachment |
| [**macOS** screenshot](https://support.apple.com/en-us/102646) | ⇧⌘3, ⇧⌘4 | The screen, an area or a window | Wherever you attach it | Your desktop, or the clipboard if you add Control |

The useful difference is the third column. Appshots reads one window deeply, text and all. Claude's quick entry lets you draw a box around the part you mean. ScreenBot takes the full display, so a bot can compare two windows sitting side by side.

![An error dialog on a Mac with ScreenBot's composer floating under it. The composer holds a small screenshot, a typed question and the bot name Mira.](/blog/images/screenbot-composer-error-dialog.png "The question goes out with the screen it's about, so you don't have to describe the error. Sample screen. Image: OpenTeam.")

ChatGPT and OpenTeam share a default here. If you run both apps, give one of them a different shortcut.

## Ask an AI about your screen with ScreenBot

You need the OpenTeam desktop app running and signed in, and at least one bot.

1. Put the pointer on the display you mean.
2. Press the left and right **Command** keys together. A composer opens over whatever you're using, with the screenshot already attached.
3. Type your question. The box says "Ask Mira about your screen…", with your own bot's name.
4. Press **Return**. A small "Sent to Mira" note appears, with an **Open** button that goes to the chat.

The first time, macOS asks for permission. Allow OpenTeam in **System Settings → Privacy & Security → Screen & System Audio Recording**, then reopen the app if macOS asks you to. If pressing both keys does nothing, look in **Settings → Keyboard** for an **Allow…** button, which covers keyboard access.

You never leave the app you were in. Your windows stay put, and you can drag the composer aside if it covers something. Changed the screen since you opened it? Press the shortcut again and ScreenBot takes a fresh screenshot and keeps your words. **Esc** closes it without sending.

The answer arrives in that bot's chat, with your screenshot above it, so you can scroll back or ask a follow-up.

![A chat with two screenshots and their answers. A restaurant bill splits to $38.23 each with tip, and an export error needs 1.69 GB more free space.](/blog/images/ai-answers-about-mac-screen-chat.png "Both answers take some arithmetic, and the bot shows the numbers it used. Sample screens. Image: OpenTeam.")

### Pick which bot gets the screenshot

ScreenBot starts with the bot you used most recently. Click the name, or press **⌘1** to **⌘9**, to send the screen to another one.

![ScreenBot's bot menu, listing Mira for operations, Theo for bookkeeping and Piper for research, each with a Command-number shortcut.](/blog/images/screenbot-bot-picker.png "Send the receipt to the bot that does your books and the error to the one that runs your tools. Sample bots. Image: OpenTeam.")

This matters more than it sounds. The bot you choose already has its own chat, instructions and [memory](/blog/ai-agent-memory), so the question can be short. It also has [its own computer](/blog/ai-agent-own-computer), so "find this cheaper somewhere else" can be the whole message.

### Say it instead of typing it

With [voice notes](/blog/voice-notes-ai-agent-iphone) set up on your server, ScreenBot also takes dictation. Hold **⌘D** while you talk and let go when you're done, or press it twice quickly to keep dictating until you press it again. Your words land in the box, where you can fix them before sending.

![ScreenBot's composer while dictating, with a timer at three seconds, a moving waveform and a colored glow.](/blog/images/screenbot-dictation.png "Pressing Return while you're dictating stops the recording and puts the words in the box. Image: OpenTeam.")

## Send a screenshot to AI on a Mac: how many steps?

We counted every action between "what does this mean?" and a sent message. The three routes deliver the same picture to the same chat.

![Step count for three ways to send a screen to an AI: ScreenBot takes 3 actions, a clipboard screenshot 6 and a file screenshot 7.](/blog/images/mac-screenshot-to-ai-step-count.png "The steps that disappear are the ones where you leave your work: switching apps, opening the chat and finding the file. Diagram: OpenTeam.")

The clipboard route is the one to remember when you only want part of the screen. Press **⌃⇧⌘4**, drag a box, and paste it into any chat with **⌘V**.

## An AI screenshot assistant on a Mac, tested on 12 screens

We designed 12 sample screens, from an error dialog to a German rail notice, and asked one question about each. Every question has an answer you can check. The images were the size ScreenBot sends from a 14-inch MacBook Pro, 3024 by 1964 pixels. Each went to a new bot three times, running GPT-6.2 Sol at medium effort.

![Four of the sample screens: a line chart of orders by customer type, a tram map, a shared week calendar and a revenue slide with four bars.](/blog/images/sample-mac-screens-ai-test.png "Four of the 12. The slide's bars add up to $4.5M under a headline of $4.8M, and the bot caught it in all three runs. Sample data. Image: OpenTeam.")

| Screen | What we asked | Answer | Right | Typical time |
|---|---|---|---|---|
| Error dialog | How much space do I need to clear? | 1.69 GB | 3 of 3 | 3 s |
| Line chart | When did returning customers overtake new ones? | September | 3 of 3 | 3 s |
| Sales table | Who is furthest behind target? | Liam Doyle, by $18,350 | 3 of 3 | 2 s |
| Web form | Why won't this submit? | Collection is set before delivery | 3 of 3 | 3 s |
| Code | Why is the total too low? | The loop skips the first line | 3 of 3 | 4 s |
| Tram map | Where do I change? | Corn Exchange, then Priory | 3 of 3 | 3 s |
| Restaurant receipt | Add 20% and split it three ways | $38.23 each | 3 of 3 | 3 s |
| Settings page | Why did Monday's report not arrive? | All email is paused until January 4 | 3 of 3 | 3 s |
| Slide | Do these numbers add up? | No, the bars make $4.5M, not $4.8M | 3 of 3 | 3 s |
| Calendar | When are we both free? | Friday, noon to 1 pm | 3 of 3 | 10 s |
| German rail notice | Which train, which platform? | IC 2086, platform 9 | 3 of 3 | 4 s |
| Small-print contract, zoomed in | What would leaving early cost? | $418 | 3 of 3 | 11 s |

A typical answer took about three seconds and cost about a cent and a half in model charges.

### Make small print easy to read

The contract sets its fee in 10.5-point type. For text that small, give the bot a closer look. Either way worked three times out of three:

- **Zoom the page** with **⌘+** before you press both Command keys.
- **Ask for a closer look.** Add "Zoom in on the amounts before you answer" to your question.

Bots often zoom in without being told. We asked for a 12-item price list to be typed out from 10 more screens, with text from 8 to 20 points. All 360 prices over three runs came back right. The smaller text took about 13 to 18 seconds because the bot took a closer look first, usually by cropping in. Larger text took about four.

![Bar chart of seconds taken to read a price list by text size. On a laptop screen, 8-point text took 17.5 seconds and 16-point text 3.6. On a 5K desktop, 11-point took 13.8 and 20-point 3.6.](/blog/images/screenshot-text-size-ai-answer-time.png "Larger displays need larger text, because the whole screen is scaled to fit the model's view. Chart: OpenTeam.")

When you're going to act on an amount or a date, compare it with the original first.

## What to check before you send your screen

ScreenBot sends the whole display, and that includes the menu bar, notifications and any window showing at the edges. Look at the screenshot in the composer first. Close anything private, then press the shortcut again for a clean one.

Once you press Return, the picture becomes part of that conversation. It's stored on your OpenTeam server, and it goes to the model provider you connected, the same as any other image you attach. If you'd rather it stayed on hardware you own, [connect a local model that accepts images](/blog/ai-agents-local-models).

## Change the ScreenBot shortcut

Open **Settings → Keyboard**. Under **ScreenBot**, choose **Change…** and press what you'd like instead: both Option, Shift or Control keys, or an ordinary combination. It won't accept shortcuts macOS already needs, such as ⌘C or ⇧⌘4.

![OpenTeam's Keyboard settings on a Mac. The ScreenBot row shows two Command keys with Change and Reset buttons, above shortcuts for Search, the sidebar, Settings, Dictate and moving between bots.](/blog/images/screenbot-shortcut-settings.png "Both Command keys is the default. Dictate works in ScreenBot and in ordinary chats. Image: OpenTeam.")

ScreenBot also works in the Linux desktop app, where the default is **Ctrl+Shift+2**. [The settings guide](/docs/configuration/apps#keyboard-shortcuts-and-screenbot) lists the rest.

## FAQ

### Is there an AI that can see my screen and answer questions?

Yes, several. On a Mac, ScreenBot, ChatGPT's Appshots, Claude's quick entry and Grok Bot's Point and Chat all work this way. Each waits for you to press its shortcut or pick it from a menu.

### How do I send a screenshot to ChatGPT or Claude on a Mac?

In the ChatGPT app, press both Command keys to send the front window. In Claude, double-tap Option, then drag over an area or click a window. For any other chat, press ⌃⇧⌘3 to copy the screen and ⌘V to paste it.

### Can AI read text in a screenshot?

Yes. In our test, bots typed out 360 prices from screenshots without an error. For small print in a dense document, zoom in first or ask the bot to, and check important numbers against the original.

### Does ScreenBot watch my screen all the time?

No. It takes one screenshot when you press the shortcut or choose **OpenTeam → Open ScreenBot**, and sends it only when you press Return.

### Can I ask about two screens at once?

Each capture covers the display under your pointer. For two, take the second one with ⇧⌘3 and attach both in the bot's chat, which accepts [up to 20 files in one message](/blog/ai-agent-spreadsheets-pdfs-photos).

## Try OpenTeam

OpenTeam is free and open source, and it runs on your own computer or server. Install it with the command below, add the desktop app, and press both Command keys over something that puzzles you.

```sh
curl -fsSL https://openteam.so/install | sh
```

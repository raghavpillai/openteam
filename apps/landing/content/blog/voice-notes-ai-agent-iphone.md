---
title: How to give an AI agent a voice note it can act on
seoTitle: "How to send an AI agent a voice note from your iPhone"
description: "Send a voice note to an AI agent on iPhone and it can act on a ramble. We scored 10 messy transcripts against tidy typed briefs, with costs and setup."
date: 2026-11-28
category: Guides
image: /blog/images/voice-note-ai-agent-spoken-vs-typed.png
imageAlt: "A scorecard of ten tasks sent to an AI agent as rambling speech, written out as text, with the length of the typed version beside each. Spoken briefs average 82 words and typed ones 37, and the spoken set followed 63 of 63 instructions in both runs"
related: iphone-action-button-ai-agent, screenshot-ai-agent-mac, text-your-ai-agent-imessage
---

**You can send a voice note to an AI agent from your iPhone and it will act on the whole thing, corrections included. We gave OpenTeam, our app for self-hosted AI agents, ten rambling transcripts and ten tidy typed briefs. The rambles did as well: every instruction followed, in both runs.**

We wrote those transcripts ourselves, with the pauses, corrections and misheard names that speech brings, so this tests what the agent does with your words and not how well a service hears them. OpenTeam is our product, so weigh our view accordingly.

![A scorecard of ten tasks. Spoken, rambling briefs followed 63 of 63 instructions in both runs, at 822 words against 372 for the typed versions](/blog/images/voice-note-ai-agent-spoken-vs-typed.png "Twice the words, and every instruction followed. We wrote the spoken transcripts ourselves. Sample data. Image: OpenTeam.")

## Do rambling voice notes work as well as typing?

In our test, yes, once the words are on the page. Each spoken brief was a transcript with the things people do when they talk: "um", a changed mind, an afterthought and the odd instruction in the wrong place. The typed version asked for the same job in clean sentences.

| Ten tasks, two runs each | Spoken style, rambling | Typed, tidy |
|---|---|---|
| Words per brief, average | 82 | 37 |
| Corrections left in | 11 | 0 |
| Misheard names left in | 3 | 0 |
| Model cost per reply, average | 2.4 cents | 2.2 cents |

The spoken set followed all 63 instructions in both runs, and the corrections were the most interesting part. "Over two hundred, uh, no, make it over three hundred dollars" left one $240 invoice off the list, as it should. "Three rooms, ah, no, four" bought paint for four.

Two runs of ten tasks is a small test with one model, GPT-6.2 Sol. It shows that a modern model reads a messy transcript well.

## How to speak a brief an agent can act on

You don't need to sound like a manual. You do need to say six things, in any order.

| Say | Why it matters | From our briefs |
|---|---|---|
| Where the material is | The agent starts in the right file | "It's the hours file in the finch folder" |
| What finished looks like | It knows when to stop | "Just the names that went over and how many hours" |
| What to leave out | It won't pad the answer | "Leave out Harlow, the council always pays" |
| The shape of the answer | You can read it where you are | "One line, I'm standing in the shop" |
| What it mustn't do | Nothing happens early | "Don't send anything, just write it here" |
| The correction, out loud | The last version wins | "Ten till three, uh, sorry, ten till four" |

The last row saves the most time. When you get something wrong, don't start again. Say "no" and give the new value, and make it clear which part you're replacing.

Here's one whole brief, exactly as we sent it.

> Okay so I need a note to Katelyn, she's the Alder Street client, her email's in the contacts file in the finch folder. Basically we have to move the site visit. I said Tuesday, it was going to be Thursday, no wait, Sean's out Thursday, so Friday the fourth of December, two o'clock. Say sorry about the move. Tell her I'm bringing the paint samples. Um, don't bring up the price, she hasn't seen the quote yet. Keep it short, like under eighty words, and sign it Jo. Oh and don't send anything, just write it here, with her address at the top so I can copy it.

Three days are mentioned and one is right. We spelled the name wrong on purpose, because that's what a transcript does with a name it has never seen. This came back in the first run:

> caitlin.ng@alderstreet.example
>
> Hi Caitlin,
>
> Sorry we have to move the Alder Street site visit. Could we do Friday, December 4 at 2 p.m. Eastern instead? I'll bring the paint samples.
>
> Thanks,
> Jo

In both spoken runs the bot also put a line above the email asking us to double-check the date. The price never came up.

### Names are the weak spot, so point at a file

"Katelyn" became Caitlin because the brief said where her details were. "Kovalchick" came back as Kowalczyk, and "Shawn" as Sean with the right number, because the same folder had a contacts file. Keep one, and a wrong spelling in the transcript stops mattering.

For an account number, a price or a web address, type it. A wrong digit looks exactly like a right one.

![A chat where a 76-word spoken brief about stock gets a grouped reorder list, next to six phrases from the brief and what the bot did with each one.](/blog/images/voice-note-brief-what-the-bot-caught.png "Look at the brackets: a rule, then an exception to it, both followed. Sample data. Image: OpenTeam.")

### A template to borrow

> It's about **[file, site or person]**. I need **[the finished thing]**. Leave out **[what you don't want]**. Give it to me as **[one line, a list, a file]**. Don't **[send, book or buy]** anything yet.

Say it in whatever order it comes to you. Our stock brief put the exception after the rule and the output format last, and it worked both times.

## Send a voice note to an AI agent from your iPhone

In OpenTeam, the microphone sits in the message box whenever the box is empty.

1. **Tap the microphone** to record hands-free. Tap send when you've finished, or the trash to throw it away.
2. **Or press and hold** while you speak, then let go to send. Slide left to cancel, or up to keep recording without holding.
3. Tap the **stop button** if you'd like a moment to decide between sending and discarding.

A recording can run for five minutes, which is far longer than any brief here needed. Our longest was 108 words, about 42 seconds of talking.

![Two iPhone captures. On the left, a recording bar at 14 seconds with trash, stop and send buttons. On the right, the spoken brief as a message and the bot's two-line reply with new times.](/blog/images/voice-note-recording-and-bot-reply-iphone.png "“An hour, uh, no, make it half an hour” became 2:30. The voice is synthetic and we supplied the transcript. Sample data. Image: OpenTeam.")

### It finishes after you leave

Voice notes get recorded by people who are about to do something else. Once you tap send, you can leave the chat and the note is still transcribed and sent. Come back early and the chat shows it transcribing.

You can switch apps too. OpenTeam asks iOS for background time to finish the job, and iOS usually allows about 30 seconds. If a note can't be transcribed, the recording is kept so you can send it again.

### When to type instead

The iPhone app sends the transcript as it is, without a step to edit it. That keeps it quick, so save it for jobs where a slip wouldn't matter and type the exact names and numbers.

On a desktop you can check first. Press ⌘D on a Mac or Ctrl+D on Linux, talk, and press it again. The words land in the message box for you to correct before you send.

## What happens to the recording

The agent never hears you. It reads text, which is why all the habits above are about words and not about your voice.

![A six-step path: the iPhone records, your server receives the audio, the provider transcribes it, the text is sent as a message, the bot works, and the reply arrives.](/blog/images/voice-note-path-iphone-to-agent.png "The audio makes one round trip to your transcription provider and isn't saved or attached to the chat. Diagram: OpenTeam.")

The files are small. We ran all ten briefs through the app's recording settings (AAC, 24 kHz, mono) using a synthetic Mac voice. Together they made 296 seconds of audio and 1.55 MB, or about 313 KB a minute.

| Recording | Size | At 128 kbps | At 1 Mbps | At 5 Mbps |
|---|---|---|---|---|
| 30-second brief | 157 KB | 9.8 s | 1.3 s | 0.3 s |
| 2-minute download of your day | 626 KB | 39 s | 5.0 s | 1.0 s |
| 5-minute maximum | 1.57 MB | 98 s | 12.5 s | 2.5 s |

Those are upload times by arithmetic: file size divided by line speed, with nothing else in the way. On one bar of signal, keep it under a minute or stay in the app until it has gone.

## Is talking to an AI agent faster than typing?

For these briefs, about twice as fast, even though the spoken ones were twice as long.

![A paired bar chart of ten briefs. Saying the rambling version averages 32 seconds and typing the tidy version averages 62 seconds.](/blog/images/voice-note-speaking-vs-typing-seconds.png "Speaking wins on all ten, by the least on the shortest typed brief. Our word counts, published speeds. Chart: OpenTeam.")

The speeds come from two published studies. [Stanford and Baidu researchers](https://arxiv.org/abs/1608.07323) measured 153 words a minute for English speech on an iPhone, against 52 for its keyboard. A [study of 37,370 volunteers](https://userinterfaces.aalto.fi/typing37k/) by Aalto University and partners put phone typing at 36.2 words a minute.

If you type at the faster 52, the tidy version takes 43 seconds. Speaking still wins, by 11 seconds. Typing has its place in a meeting, on a train, or for anything with a part number in it.

## What voice notes cost

Transcription is billed by the minute, and the minutes are few. OpenAI lists [gpt-transcribe at $0.0045 a minute](https://developers.openai.com/api/docs/models/gpt-transcribe). Deepgram lists [Nova-3 at $0.0043 a minute](https://deepgram.com/pricing) for recorded audio in one language, pay as you go.

| 30-second notes a day | Minutes a month | OpenAI | Deepgram | The agent's own work |
|---|---|---|---|---|
| 5 | 75 | $0.34 | $0.32 | $3.60 |
| 20 | 300 | $1.35 | $1.29 | $14.40 |
| 50 | 750 | $3.38 | $3.23 | $36.00 |

The last column uses our test average of 2.4 cents a reply, over 30 days. Longer jobs, such as research on the web, cost more. Transcription adds about a tenth to the cost of the work it starts.

## Set up voice notes in OpenTeam

You need a running server, the iPhone app and a key from one transcription provider. The key is set once and then works in every app.

1. Open **Settings → Voice notes** on your iPhone or desktop.
2. Choose **OpenAI**, **Deepgram** or **Custom / OpenAI-compatible**, and enter the key. The model is filled in for the first two.
3. Leave **Language** blank to detect it automatically, or pick yours. Deepgram also accepts `multi` when you mix supported languages in one note.
4. Turn on **Voice notes**, choose **Save**, then **Test connection**.

A ChatGPT or Claude sign-in for chat doesn't cover transcription, so this step needs its own key. The custom option takes any service with an OpenAI-compatible transcription API, including one on your own machine. The [voice notes guide](/docs/configuration/transcription) has a script that runs the Parakeet model on an Apple silicon Mac.

For use away from home, your phone needs a way to reach the server. [Tailscale is the route we'd pick](/blog/tailscale-https-self-hosted-ai-agents).

## How we scored the briefs

We wrote ten jobs for a made-up painting and sign business, with small files to work from: invoices, hours, stock, quotes, paint prices, contacts and meeting notes. Each job had a spoken script and a typed version asking for the same result.

Every set went to a new bot, one task after another in one chat, and we repeated both sets with two more new bots. That's 40 replies. We listed the instructions in each job before scoring, 63 in all, and checked each reply and saved file against the list.

The spoken scripts were sent as text with the pauses, corrections and three misheard names written in. No transcription provider was connected to the test server, so we didn't measure transcription accuracy. The costs come from the token usage logged for each reply, at the model's listed prices.

## FAQ

### Can I send a voice note to ChatGPT?

You can speak to it. OpenAI's [guide to its dots](https://learn.chatgpt.com/docs/dots/channels) describes an iPhone shortcut with a Dictation mode, which turns speech into a message, and a Call mode for live conversation. A voice note in OpenTeam is closer to the first: you give the job and leave.

### Is a voice note better than a live voice chat with AI?

They suit different moments. A live chat is good for thinking out loud. A voice note is better for handing over work, because you say it once and the agent can spend ten seconds or ten minutes on it without you.

### What languages can I use for voice notes?

OpenTeam leaves language detection to your provider unless you choose one. [OpenAI's speech-to-text guide](https://developers.openai.com/api/docs/guides/speech-to-text) lists what its models support, and OpenTeam shows Deepgram's list from its public catalog.

### Are my voice recordings stored?

OpenTeam doesn't save the audio or attach it to the conversation. The transcript stays in your chat, on your server. The recording does go to the provider you chose, whose own data policy applies.

### How long can a voice note be?

Five minutes. At a normal speaking pace that's around 750 words, or nine briefs as long as our average one.

### Can I talk to an AI agent without opening the app?

Yes, with a shortcut. OpenTeam adds actions to Apple's Shortcuts app, so a dictated task can go to a bot from the Action button or Back Tap. The [apps guide](/docs/getting-started/apps) lists them.

## Try OpenTeam

Install the server with `curl -fsSL https://openteam.so/install | sh`, then follow the [quickstart](/docs/getting-started/quickstart) to connect a model. The iPhone app is in public beta: install [TestFlight](https://apps.apple.com/app/testflight/id899247664), then open the [OpenTeam beta invite](https://testflight.apple.com/join/KFBFPkjP). For a first voice note, hand over [an errand you've been putting off](/blog/ai-agent-everyday-errands).

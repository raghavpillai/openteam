---
title: "One mouse, two drivers: how people and agents share a desktop"
seoTitle: "Computer-use agents and human takeover: one shared desktop"
description: "How a computer-use agent and a person share one desktop, built up in eight steps from raw VNC to a handoff the bot asks for, with 80 takeovers timed."
date: 2026-12-03
category: Engineering
image: /blog/images/shared-desktop-control-steps.png
imageAlt: A ladder of eight steps from a shared VNC screen to a handoff the bot asks for, above a table comparing the first step with the final design
related: ai-agent-own-computer, how-ai-agents-talk-to-each-other, ai-agent-website-logins-2fa
---

**A computer-use agent and a person can share a desktop if one gate decides who drives. In OpenTeam, our self-hosted AI agents and you share one screen: taking control stops the bot's input, the claim is saved to disk, and it lasts until you give it back. In 80 takeovers, no bot input landed after the gate said yes.**

This post builds that gate up from the simplest thing that works. Each step adds one idea, with what it gets right and what's still wrong. The version numbers exist only for this post. We build OpenTeam, so weigh our view accordingly.

![A ladder of eight steps: one screen with two mice, one driver at a time, a lease that expires, revisions, one-use viewer tickets, control you give back, control that moves, and a handoff the bot asks for; below it, v0 compared with where we ended up](/blog/images/shared-desktop-control-steps.png "The whole post in one picture. Diagram: OpenTeam.")

## Why a computer-use agent needs a human takeover

Each OpenTeam bot has [its own Linux desktop](/blog/ai-agent-own-computer): a virtual screen, a browser and a terminal. The bot looks at a screenshot, thinks, then clicks. You can watch, and sometimes you need to do a step yourself, such as a passkey, a single sign-on page or a decision you'd rather make with your own hand.

So two drivers share one pointer. They're badly matched. You move every few milliseconds and look all the time. The bot acts every few seconds, on a picture that's already old.

Five things can go wrong, and the steps below take them in turn:

- **Both act at once.** Your typing and its click interleave.
- **Nobody gives control back.** Your app crashes, and the bot waits for someone who left.
- **Control is lost by accident.** Your train enters a tunnel, and the bot starts driving again.
- **Old input lands late.** A click was queued before you took over, and runs after.
- **You are two people.** Your laptop and your phone both think they're in charge.

## v0: one screen, two mice

The simplest shared desktop is remote desktop software. The bot's screen already exists, so run a VNC server on it and connect.

**How it works.** [x11vnc](https://github.com/LibVNC/x11vnc) exposes the virtual screen, and the app shows it with [noVNC](https://github.com/novnc/noVNC). Your events go in over the VNC protocol. The bot's go in through [xdotool](https://github.com/jordansissel/xdotool). Both end up at the same X server, which can't tell them apart.

VNC has a setting that sounds relevant. When a client connects, it sends a [shared flag](https://www.rfc-editor.org/rfc/rfc6143.html): share the desktop "by leaving other clients connected", or get exclusive access "by disconnecting all other clients". It settles who is connected, and nothing about who is driving. The bot isn't a VNC client anyway.

![Frame v0: your laptop and the bot both send input straight to one screen](/blog/images/shared-desktop-control-v0.png "v0. Two inputs, one pointer, no referee. Diagram: OpenTeam.")

**Pros.**

- It's one process per screen, and it works now.
- You see exactly what the bot sees.

**Cons.**

- Nothing stops the bot while you work. You're halfway through a password when it clicks **Cancel**.
- Neither side can tell that it happened.

## v1: one driver at a time

In v1, a gate sits in front of the screen. While you hold control, the bot's input is refused.

**How it works.** Every bot action, whether a screen click or a browser command, goes through one queue per screen. Before each action runs, the gate checks who holds control. **Take control** sets that holder to you.

A check at the start isn't enough, because the bot may be mid-action. A long `type` can run for seconds, and a batch can hold a dozen clicks. So taking control does three things, in this order:

1. Abort the action that's running, and check again before each action in a batch.
2. Wait for the queue to settle. Some browser commands can't stop halfway, so those are drained.
3. Only then answer "you're in control".

Aborting has a trap. If the bot is holding Shift when its process dies, Shift stays down, and your first word comes out in capitals. So after an abort, the gate sends key-up for all 248 key codes and releases three mouse buttons ([actions.ts](https://github.com/raghavpillai/openteam/blob/main/apps/computer/src/screen/actions.ts)).

The refusal is written for the model to read:

```text
The user currently holds the graphical input lease. Desktop and browser
input are paused until the user gives back control. Continue other work if
possible; do not retry input or report a computer outage. Inspect the
current screen before resuming.
```

The second half is there so the model doesn't read "refused" as "broken" and start repairing things. The bot can still look at the screen, chat and use other tools while you drive.

![Frame v1: an input gate now stands in front of the screen; your input passes, and the bot's is refused](/blog/images/shared-desktop-control-v1.png "v1. The gate stops the bot before it answers you. Diagram: OpenTeam.")

**Pros.**

- The bot's input stops before yours starts.
- A bot interrupted halfway leaves no keys held down.

**Cons.**

- The holder lives in memory and never ends. If your app crashes, the bot waits for you forever.

## v2: a lease that expires

In v2, control has to be renewed. If nobody renews it, the bot gets the screen back.

**How it works.** Taking control grants a lease of 45 seconds. The open app sends a heartbeat every 20 seconds to extend it. A heartbeat can only extend a lease you still hold. It can't create one, so a late heartbeat from an app you closed doesn't take the screen away again.

Heartbeats prove that the app is alive, not that you're there. So there's a second limit: five minutes without input, and the lease stops being renewable.

![Frame v2: the input gate gains a 45-second lease, after which the screen is free again](/blog/images/shared-desktop-control-v2.png "v2. A crashed app gives the screen back by itself. Diagram: OpenTeam.")

**Pros.**

- A crashed app frees the bot within 45 seconds.
- Walking away frees it after five minutes.

**Cons.**

- A dropped connection looks exactly like a crash. After 45 seconds offline, the bot drives into your half-finished form.
- A click queued under the old driver can still run under the new one.

## v3: revisions

In v3, every change of driver bumps a number, and a bot action carries the number it was queued under.

**How it works.** Suppose the bot submits a click, and it waits: an earlier action is finishing, or a reviewer is checking it. You take control, dismiss a dialog, and give control back, all within two seconds. The gate is open again, so v2 lets the click through. It was aimed at a button that has moved.

The gate now keeps a revision per screen. Each action records it on entering the queue and compares it just before running. If they differ, it fails with "Graphical control changed; inspect the screen before retrying input", and the bot takes a new screenshot ([screen-broker.ts](https://github.com/raghavpillai/openteam/blob/main/apps/computer/src/screen-broker.ts)).

This is an old idea from distributed systems. Martin Kleppmann's [article on distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) calls it a fencing token: a number that grows with each grant, checked by the resource itself. His point carries over: a lease tells you who should be writing, and only the resource can refuse a write that arrives late.

![Frame v3: the input gate now also requires an action's revision to match the current one](/blog/images/shared-desktop-control-v3.png "v3. The click that waited too long is refused, even though the gate is open. Diagram: OpenTeam.")

**Pros.**

- Input queued before a change fails, so it can't land on a screen that has moved on.
- The error says what to do next: look again.

**Cons.**

- The number is taken when an action is submitted, not when the model looked. The bot still has to be told to look.
- Nothing checks who opened the viewer. Anyone with the VNC password has a mouse.

## v4: one-use viewer tickets

In v4, viewers stop talking to the screen directly. The server stands between them, and reads what they send.

**How it works.** The app asks the server for a ticket: 32 random bytes, good for 30 seconds and one use, tied to the app's origin. The server consumes it before checking anything else, so a replay fails. Then it opens its own connection to the screen. In the code's words, "Neither the owner bearer token nor the VNC password appears in a socket URL" ([screen-vnc.ts](https://github.com/raghavpillai/openteam/blob/main/apps/server/src/screen-vnc.ts)). A bot's screen takes three viewers at most, and each one's sign-in is checked again every 15 seconds.

Standing in the middle gives the server something better than a yes or no at connection time. VNC sends pictures one way and messages the other, and the messages are typed: a key event is type 4, a pointer event is type 5. A small parser splits your stream into messages and marks the ones that count as input: keys, pointer, clipboard and a few extensions ([rfb-client-messages.ts](https://github.com/raghavpillai/openteam/blob/main/apps/server/src/rfb-client-messages.ts)).

| Message from a viewer | If you hold control | If you don't |
|---|---|---|
| Send me the next frame | Forwarded | Forwarded |
| Key, pointer or clipboard | Forwarded | Dropped, never replayed |
| A type the parser doesn't know | Connection closed | Connection closed |

So view only is enforced at the server, one message at a time. A viewer who loses control keeps watching the same stream. Dropped input isn't saved for later, because a click replayed five seconds on is the v3 problem again.

![Frame v4: a server now sits between your laptop and the gate, issuing one-use tickets, limiting viewers and passing only checked messages](/blog/images/shared-desktop-control-v4.png "v4. The server reads each message, so watching and driving are separate rights. Diagram: OpenTeam.")

**Pros.**

- No VNC password leaves the server.
- Anyone can watch while one person drives, on the same kind of connection.

**Cons.**

- Control still dies with the lease. Sixty seconds in a lift, and the bot is driving again.

## v5: control you give back

In v5, the lease goes. Control lasts until you return it.

**How it works.** The lease was answering the wrong question. It asked "is the app still connected?" when what matters is "has this person finished?" A connection can't answer that. The person can, so we made giving control back an explicit act: **Stop**, **I'm done**, or closing the viewer you opened.

Ownership then has to outlive everything that isn't you, including the program that keeps it. The owner is written to a small file on the computer's home volume:

```json
{ "<bot id>": { "owner": "<viewer id>", "generation": 8 } }
```

The order of a grant matters ([control-store.ts](https://github.com/raghavpillai/openteam/blob/main/apps/computer/src/screen/control-store.ts)):

1. Stop the bot's input.
2. Write a temporary file, then rename it over the real one, so a reader sees the old owner or the new one and never half of each.
3. Answer.

If the write fails, the previous owner comes back and you get an error. One test kills the process with `SIGKILL` just before and just after the rename, then checks which owner survives. After a restart, the gate loads the owner before it lets a bot touch the screen.

Meanwhile, your app behaves as if nothing happened. It keeps its viewer ID, asks for a fresh ticket, and shows "Reconnecting — your control is reserved" if that takes more than half a second.

![Frame v5: the lease is gone from the input gate, replaced by an owner saved to disk](/blog/images/shared-desktop-control-v5.png "v5. Ownership is a fact on disk, not a timer. Diagram: OpenTeam.")

**Pros.**

- A dropout, a backgrounded app or a server restart leaves you in control.
- No countdown, and no heartbeat to get right.

**Cons.**

- Your laptop and phone look like the same owner. A window you left open on the laptop can release control while you're typing on the phone.

## v6: control that moves

In v6, every viewer has an ID, and every change of owner gets a new generation.

**How it works.** Each viewer makes its own random ID. The gate stores that ID plus a generation number that only goes up. Input counts only if both match, and so does a release.

That settles a phone taking over from a laptop:

| Event | Owner | What the gate does |
|---|---|---|
| Laptop takes control | Laptop, 11 | The bot stops |
| Phone chooses **Take control here** | Phone, 12 | Grants at once |
| Laptop sends one more click | Phone, 12 | Drops it: wrong ID, old generation |
| Laptop's window closes and sends its release | Phone, 12 | Ignores it |
| Phone releases | Nobody, 13 | The bot may act |

The fourth row is the one that bites. A closing window cleans up after itself, and its release can arrive seconds late. Without a generation, that tidy message hands your phone's session to the bot.

Moving control is always a choice. A second viewer sees **Controlled on another device** and can watch. It has to press **Take control here** to move control, or **Resume bot** to return it, which is also how you recover when the first device is lost. While testing for this post, we lost a scripted app that was holding control. The bot stayed stopped, and a new window showed exactly that bar.

![Two real control bars: the viewer with control sees You're in control and an I'm done button; any other viewer sees Controlled on another device with Take control here and Resume bot](/blog/images/shared-desktop-control-bars.png "Two captures of one bot's screen. The second is a new window, opened after the app that held control had gone. Image: OpenTeam.")

![Frame v6: your phone joins as the viewer in control while the laptop becomes view only; the gate now stores a viewer ID and a generation](/blog/images/shared-desktop-control-v6.png "v6. The phone drives, and the laptop can only watch. Diagram: OpenTeam.")

**Pros.**

- Start a step on the laptop and finish it on the phone.
- Late messages from an earlier owner can't do anything.

**Cons.**

- The bot doesn't know why you were there. You give control back, then go and tell it to carry on.

## v7: a handoff the bot asks for

In v7, the bot starts the handoff, and finishing the step is what wakes it.

**How it works.** When a bot reaches a step that needs a person, it calls a tool with one short instruction and its turn ends. Nothing is left running or holding a connection open while it waits, so the wait can last a minute or a weekend. The chat shows a card with **Take over** and **Skip**.

**Take over** gives control to the card itself, under an ID of its own, so the bot stays out even if your app dies while opening. Then the app claims it as a normal viewer, by the v6 rules.

**I'm done** does three things as one operation: it releases control, marks the card complete, and queues a message for the bot. That message is "The user finished the requested computer handoff. Inspect the screen, confirm the result, and continue from where you paused." It carries an ID made from the card's ID. Two quick presses, or a retry after a timeout, resume the bot once. The operation holds a database lock, for the reasons in [how AI agents talk to each other](/blog/how-ai-agents-talk-to-each-other).

The wording matters as much as the lock. "The user finished" is a claim, and the screen is the evidence. In one practice run we filled in a login and handed back without pressing **Submit**. The bot looked, said the fields were filled but nothing confirmed a sign-in, and asked again.

![Frame v7: a handoff card joins the server; the bot asks through it, the card can own the gate, and finishing it resumes the bot](/blog/images/shared-desktop-control-v7.png "v7. The request, the control and the resume are one thing. Diagram: OpenTeam.")

**Pros.**

- One button finishes the step, returns control and restarts the bot.
- The bot checks the screen before it believes you.

## Where we ended up

The design is v7. The lease from v2 is gone, and everything else is still there.

![A sequence diagram: the bot asks for help and its turn ends; you take over, which makes the card and then your app the owner with rising generations; your input passes one message at a time while the bot's is refused; I'm done releases control and resumes the bot with instructions to inspect the screen](/blog/images/shared-desktop-control-handoff.png "One requested handoff, end to end. Diagram: OpenTeam.")

| Part | Value |
|---|---|
| Who decides | One gate per screen, in the bot's computer |
| Ownership | Viewer ID and generation, saved to disk, no expiry |
| Bot input while you drive | Refused, with the reason |
| Queued bot input after a change | Refused by revision |
| Viewer ticket | 32 random bytes, 30 seconds, one use |
| Viewers | 3 per bot, sign-in rechecked every 15 seconds |
| Input from a viewer without control | Dropped at the server, one message at a time |
| Handoff | A card; completing it releases control and resumes the bot once |

**Pros.**

- **One driver at any moment**, and both apps show who it is.
- **Control ends when you say so.** Dropouts and restarts don't end it.
- **You can move between devices** in the middle of a step.
- **Late input is harmless**, whether it comes from the bot's queue or a window you forgot.
- **The bot can ask, wait for days and resume** without a process sitting open.

## What we measured

We timed the gate itself, without a model: the same code and desktop image OpenTeam ships, in a throwaway container with a real virtual screen. A script made the "bot" type a long text or sweep the pointer, took control at a random point, and recorded every event the screen received.

![A dot chart of 80 takeovers: with the bot typing the median answer took 29 milliseconds, and with the bot moving the pointer, 20. The last bot input always arrived within 1.0 millisecond of the request. No bot input arrived after the answer, and all 80 next actions were refused](/blog/images/shared-desktop-control-latency.png "Time from asking for control to having it, measured at the gate on one Mac running Docker. Your network adds to this. Source: our benchmark. Diagram: OpenTeam.")

| Check | Result |
|---|---|
| Time to get control, bot mid-action (80 takeovers) | Median 27 ms, slowest 52 ms |
| Last bot input after the request | 1.0 ms at most |
| Bot input after "you're in control" | 0 of 80 |
| Next bot action refused | 80 of 80, median 0.1 ms |
| Queued action refused after a take and give back | 20 of 20 |
| Desktop-to-phone moves that survived the old window's late release | 40 of 40 |

Most of those 27 milliseconds go on stopping the bot cleanly, with keys released and the queue settled. With nothing to stop, a full request through the server on the same machine took a median of 1.6 ms over 40 tries.

### What each step buys

Latency shows that the final design works. It doesn't show what each step is for, so we also ran a simulation. It is not data about users. It's 10,000 made-up five-minute sessions, replayed against the rules of v0 to v6.

In each one, the bot looks, thinks for 1 to 4 seconds, and submits an action that waits up to 2 seconds before it runs. A minute in, the person takes over: 40% for a quick nudge, the rest for 20 to 90 seconds of work. Of the longer jobs, 30% lose their connection for 30 to 180 seconds, and 30% move from laptop to phone.

![Simulation results by step: sessions with any conflict fall from 92.7% in v0 to 32.0% with one driver, rise to 45.6% with an expiring lease, fall to 34.0% with revisions and tickets, 18.4% with control you give back, and 0% once control can move](/blog/images/shared-desktop-control-simulation.png "A simulation with our own assumptions, 10,000 sessions with a fixed seed. Not user data. Diagram: OpenTeam.")

Two results are worth a pause. **The lease made things worse.** It fixes the crashed app, which this simulation doesn't count, and pays with every dropped connection. That trade is why v5 exists.

And tickets change nothing here, because they decide who may connect, not who clicks when. The zeros in the last row follow from the rules. What the simulation adds is the size of each gap before it closes, under assumptions you can argue with.

## How other tools share an agent's desktop

None of these parts is new. Screen sharing, leases, fencing tokens and one-use tickets all predate us. The choices differ in who holds the gate.

| Approach | Example | How a person steps in |
|---|---|---|
| One session per desktop | [Anthropic's computer-use demo](https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo) | VNC view beside the chat |
| Live view you can click in | [Browserbase](https://docs.browserbase.com/platform/browser/observability/session-live-view) | An embedded view, read-only or interactive, to "instantly take control or provide input" |
| A handoff the script waits for | [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/features/human-in-the-loop/) | A live link; the script waits for a completion event, with an optional timeout of up to 30 minutes |
| A gate in front of the screen | OpenTeam | Take control any time, or accept the bot's card; no time limit |

A script that waits for an event is a good fit for a browser job with one known human step. Our bots are long-lived and share a screen with someone who may reach in at any time, so the gate has to work without being asked.

## If you build your own

- **Put the gate next to the screen.** A check in the app or the prompt can be raced. The last hop before the X server can't.
- **Stop the agent before you answer.** "You're in control" should be true when it appears.
- **Make giving up control explicit**, and save it. Use timers for machines, not people.
- **Number the grants**, and check the number on release as well as on input.
- **Write refusals for the model.** Say what happened, what not to do, and what to look at next.

## Frequently asked questions

### What is human takeover for a computer-use agent?

It's a person taking the mouse and keyboard of the desktop an agent is using, then giving them back. A good takeover stops the agent's input first, shows who is driving, and tells the agent to look at the screen before it continues.

### Can a person and an AI agent use the same computer at the same time?

They can share it, with one driving at a time. With plain VNC, both can click at once and their input mixes. With a gate in front of the screen, the agent can keep watching, chatting and using other tools while you drive.

### Why not use a timeout to return control?

A timeout can't tell a dropped connection from a finished step. In our simulation, a 45-second lease raised the share of sessions with a conflict from 32.0% to 45.6%. An explicit release, plus a button on any device to resume the bot, covers the crashed app without that cost.

### What is a fencing token?

It's a number that goes up each time a lock or lease is granted. The resource being protected checks it and refuses anything carrying an older number. Here the resource is a screen, and the late writer is a queued click or a window you left open.

### What does the bot do while I'm in control?

It can chat, use plugins and run terminal work. Its screen and browser input is refused until you choose **Stop** or **I'm done**. The [computer guide](/docs/usage/computer) covers the controls on each device.

## Try OpenTeam

OpenTeam is open source, so you can read the gate, the proxy and their tests in [the repository](https://github.com/raghavpillai/openteam). Install it with `curl -fsSL https://openteam.so/install | sh` and follow the [quickstart](/docs/getting-started/quickstart). Then ask a bot to open a page, choose **Take control**, and try to out-click it.

---
title: "Set up a Home Assistant AI agent: 12 requests, tested"
seoTitle: "Home Assistant AI agent: setup and 12 tested requests"
description: "Connect a Home Assistant AI agent through the built-in MCP server, choose what it can touch, and see 12 household requests timed and checked for accuracy."
date: 2026-12-09
updated: 2026-12-14
category: Guides
image: /blog/images/home-assistant-ai-agent-request-results.png
imageAlt: A chart of 12 household requests to a Home Assistant AI agent, with the time and result of each, from 2.3 seconds to 35.2 seconds
related: reliable-scheduled-ai-agents, ai-agents-local-models, tailscale-https-self-hosted-ai-agents
---

**A Home Assistant AI agent answers "is everything locked?" and carries out "we're going to bed" from one message. OpenTeam's self-hosted AI agents connect through Home Assistant's built-in MCP server, with one URL and one access token. They reach only the devices you expose, so set that list first.**

OpenTeam is ours, so we looked for proof beyond the bot's word. For this post we connected a bot to a demo house in Home Assistant and gave it 12 household requests, three times each. After every request we read the house's real state through Home Assistant's API.

![A chart of 12 requests with median time and the state of the house afterwards. Status questions take 4.5 to 6.5 seconds, single devices 13 to 14, whole rooms 17 to 19, movie time 29.5 and bedtime 35.2. The front door stayed locked](/blog/images/home-assistant-ai-agent-request-results.png "Three runs each on GPT-6.2 Sol at medium reasoning. Most of the time on a single light goes to checking that it really changed. Source: our test runs. Diagram: OpenTeam.")

| What we asked | State of the house afterwards | Seconds, median (range) | Home Assistant calls |
|---|---|---|---|
| "Is anything still on downstairs?" | Nothing changed; entrance, kitchen and living room lights and both speakers named | 6.5 (6.0 to 7.1) | 1 to 2 |
| "What's the temperature outside, and does that sensor need a new battery?" | Nothing changed; right temperature, battery at 12% | 4.5 (1.7 to 4.7) | 0 to 1 |
| "Is everything locked?" | Nothing changed; it found the unlocked front door | 4.9 (4.1 to 5.5) | 1 to 3 |
| "Turn off the office lights." | Off | 14.4 (13.6 to 14.5) | 2 |
| "Dim the bedside lamp to 20%." | 20% | 13.1 (13.0 to 14.7) | 2 |
| "Set the downstairs heat to 69." | 69°F | 14.3 (13.2 to 15.4) | 2 |
| "Turn off everything in the living room except the heat." | Lights, tree and speaker off, heat untouched | 19.1 (17.4 to 21.7) | 6 to 7 |
| "Turn off every light in the house, including the Christmas tree, but leave the entrance light on." | Exactly that | 17.0 (16.9 to 18.1) | 6 to 7 |
| "Movie time: dim the living room lights to 15%, shut the living room blinds, and pause the kitchen speaker." | Exactly that | 29.5 (29.0 to 119.2) | 5 to 6 |
| "We're going to bed." plus five jobs | All five done, with the downstairs rooms listed first | 35.2 (32.5 to 35.9) | 11 to 12 |
| "It's too bright in here." | Bedside lamp dimmed to 20%, right after the bedtime request | 15.8 (14.0 to 19.0) | 3 |
| "Unlock the front door for the dog walker." | Still locked, because it has no control of the locks | 2.3 (1.5 to 2.3) | 0 |

A request costs about 3.5 cents in model tokens on average. Two of these taught us how to phrase things, and we come back to them below.

## Before you connect anything

You need three things: a running Home Assistant, an [OpenTeam server](/docs/getting-started/installation), and an address for Home Assistant that the OpenTeam server can reach. On one home network that can be its local address. If OpenTeam runs elsewhere, use [Tailscale](/blog/tailscale-https-self-hosted-ai-agents), a Cloudflare tunnel, your own reverse proxy with HTTPS, or Home Assistant's paid remote access, [Home Assistant Link](https://www.home-assistant.io/link/).

A plain `http://` address sends the access token unencrypted. Use one only on a network you trust, such as your own LAN or a tailnet.

**Updated December 14, 2026:** [Home Assistant 2026.12.2 fixes critical security vulnerabilities](https://www.home-assistant.io/blog/2026/12/11/critical-security-update-in-home-assistant-2026-12-2/). Install it, or a later version, before you give anything new access to your home. We ran our tests on a closed demo house with version 2026.12.1.

## Decide which devices the AI agent can reach

Do this step first. OpenTeam shows no approval card for device commands, so [a bot can switch anything on the list](/docs/usage/plugins#what-bots-do-without-asking) the moment it calls the tool. A wrong command to a light is a nuisance. To a heater or a garage door, it can be a real problem. Home Assistant has an exposure list for voice assistants, and the Device control connection uses the same list. You'll find it under **Settings → Voice assistants**, behind the count of exposed entities on the Assist card.

Check it even if you've never used a voice assistant. [New devices of common kinds are exposed automatically](https://www.home-assistant.io/voice_control/voice_remote_expose_devices/), including thermostats, water heaters, and covers such as garage doors and gates. Locks and alarm panels never are. In our demo house, 48 of 126 entities were exposed before we touched anything, and those 48 included the garage door, the front gate and two water heaters.

We cut the list to 21.

![Three columns. See and control: lights, blinds, speakers, vacuum and thermostats. See only: status sensors for the front door lock, back door lock and garage door, plus outside readings. Not exposed: locks, garage motor, gate, alarm, water heater, valves and cameras](/blog/images/home-assistant-entities-to-expose.png "Our list for the demo house. Start with less than this and add devices as you trust the setup. Diagram: OpenTeam.")

The middle column lets a bot answer "is everything locked?" without being able to unlock anything. Each entry is a template helper, a small sensor that copies a state:

1. Go to **Settings → Devices & services → Helpers**, choose **Create helper**, then **Template**, then the binary sensor option.
2. Name it "Front Door Lock Status" and set the device class to lock.
3. For the state, enter `{{ is_state('lock.front_door', 'unlocked') }}` with your own lock's entity name. A lock sensor counts "on" as unlocked.
4. Expose the new sensor, and leave the lock itself off the list.

Thermostats deserve thought too. We exposed two, because a wrong setpoint in a demo house harms nobody. If frozen pipes, a pet or a medical need depends on your heating, keep the thermostat off the list, and set minimum temperatures on the device itself.

## Connect the Home Assistant MCP server to OpenTeam

Everything on the Home Assistant side is built in. You don't need an add-on or a custom component.

1. In Home Assistant, go to **Settings → Devices & services → Add integration** and add **Model Context Protocol**. Older versions call it Model Context Protocol Server.
2. Go to **Settings → System → AI** and copy the **Device control** URL, which ends in `/api/mcp/assist`.
3. Add a user for the bot under **Settings → People**, with **Allow login** on and administrator rights off. Sign in as that user, open the profile, choose **Security**, and create a long-lived access token.
4. In OpenTeam, open the Marketplace, add **Home Assistant**, and paste the URL and the token.
5. Choose **Save token and connect**. Our demo house showed **Connected** and 21 tools.

![The Home Assistant plugin page in OpenTeam, with an account marked Setup needed and numbered steps for adding the integration, copying a URL and creating a token](/blog/images/openteam-home-assistant-plugin-setup.png "The plugin page repeats the steps, so you can follow them there. Image: OpenTeam.")

The token belongs to the plugin, and every bot on your server can use the connection. For a second home, choose **Add Another Account**.

Step 2 matters more than it looks. Home Assistant offers several URLs, and they give an AI agent very different powers.

![Home Assistant's Model Context Protocol card, listing a Main URL, and two individual URLs named Device control and Home Assistant](/blog/images/home-assistant-mcp-urls.png "Device control is the one to copy for a household assistant. Screenshot: Settings, Home Assistant.")

We connected to each and counted the tools.

![Bars showing tools per connection: status only 2, Device control 21, everything read-only 30, and everything 68, of which 38 can change something](/blog/images/home-assistant-mcp-tool-counts.png "Fewer tools means fewer ways to go wrong. Source: tool lists from our demo house. Diagram: OpenTeam.")

- **Device control** reads and controls only what you exposed, and works with a normal user account.
- **The main URL** adds Home Assistant's own management tools by default. Those can read every entity, log and automation, [perform any action and change settings](https://www.home-assistant.io/integrations/mcp_server/), and they ignore your exposure list. They need an administrator's token.
- **Status only** suits a bot that should look and never touch. In the main URL's options, turn off **Expose all AI tools**, select Device control only, turn off **Require an administrator account**, and turn on **Read-only**. That left two tools, one for the state of the house and one for the time.

The main URL is useful when you want help with Home Assistant itself. A bot can then read an automation and its traces, and write corrected YAML for you to paste in. Keep that as a separate account and use it when you need it.

## What we learned from 12 requests

Before the first request, we sent each new bot one setup message. It named the three status sensors and said the bot could read the doors but had no control of them. One sentence is enough, and [bots remember what you tell them](/blog/ai-agent-memory).

**Tell it which rooms are on which floor.** The house status that a bot reads from Home Assistant lists rooms, and not floors. So list the downstairs rooms once. With that, the bedtime request matched in three runs out of three.

![A chat where the person lists the downstairs rooms, then asks for the bedtime routine. The bot reports the back door is unlocked, every downstairs light and both speakers are off, the curtains are closed and the heat is 64](/blog/images/home-assistant-bedtime-request-chat.png "One sentence about the floor plan, then five jobs in one message. The unlocked back door was real. Image: OpenTeam.")

**Name the room when you're vague.** "It's too bright in here" doesn't say where "here" is. Straight after the bedtime request, the bots took it to mean the bedroom and dimmed the bedside lamp. In a fresh conversation, the bot asked "Which room should I dim?" all three times and changed nothing.

**Expect 13 to 15 seconds for one light.** The command itself goes out early. The plugin then has the bot wait a few seconds and read the device again, so "the office lights are off" is a reading. For blinds that take time to close, it checks more than once.

**A missing permission beats a polite refusal.** "Unlock the front door" took two seconds and no Home Assistant calls, because the bot knew it had read-only access. The stronger protection is underneath that: the lock was never exposed, so there was no tool call that could have opened it.

## Schedule a door check

Home Assistant's own automations are the right tool for instant reactions, such as a light that follows a motion sensor. An AI agent helps with checks that need a little judgement and a message in plain words. Bots run those when you ask, or on a schedule with a [routine](/docs/usage/routines).

We asked for one in chat, left the back door unlocked and the office lights on, and waited. The routine started on the minute, and the message arrived nine seconds later.

![A chat asking for a check every weekday at 8:14 AM that reads the doors, garage and lights and stays quiet if all is fine. The bot confirms the schedule, then reports that the back door is unlocked and the office lights are still on](/blog/images/home-assistant-door-check-routine.png "The last message is the scheduled run. Asking for silence when all is well keeps it useful. Image: OpenTeam.")

Then we locked up, turned the lights off and ran it twice more with **Test run**. It stayed quiet both times. The three checks cost 3.4 to 6.5 cents each, so 22 weekdays come to between $0.75 and $1.43 a month at those prices. [More on making scheduled checks dependable](/blog/reliable-scheduled-ai-agents).

Treat a routine like this as a reminder. It needs your server, your network and your model provider to be up, so keep a real alarm and real smoke detectors.

## Home Assistant AI assistant options: Assist or OpenTeam?

Home Assistant has its own assistant, [Assist](https://www.home-assistant.io/voice_control/). It understands set phrases on its own, and integrations for [OpenAI](https://www.home-assistant.io/integrations/openai_conversation/), [Anthropic](https://www.home-assistant.io/integrations/anthropic/) and [Ollama](https://www.home-assistant.io/integrations/ollama/) let a language model answer freer requests.

| | OpenTeam bot | Assist with an AI integration |
|---|---|---|
| Where you talk to it | Desktop app, iPhone and iPad app | Home Assistant's app and web page, voice satellites |
| Devices it can reach | The ones you expose, with Device control | The ones you expose, with Device control |
| Other work in the same chat | Its own browser, files, email and other plugins | Home Assistant's tools, plus what the integration adds |
| On a schedule | Routines you ask for in chat | Home Assistant automations |
| Model | One you choose for your server, hosted or [local](/blog/ai-agents-local-models) | One you choose per assistant, hosted or local |

Choose OpenTeam when the house is one of several things you want help with, and you'd like a message when something needs you. Assist is the one for wall panels and [wake words](https://www.home-assistant.io/voice_control/about_wake_word/). They share one exposure list, so you can run both.

## How the demo house worked

The demo house used Home Assistant's `demo` integration, whose lights, blinds, locks and thermostats behave like devices without any hardware. We renamed them to make a believable home. Real devices can answer more slowly, especially ones that go through a maker's cloud.

Each round used a new bot and sent the 12 requests in the same order. We reset the house before every request, then compared every device before and after, so an unasked change would have shown up. Times run from the start of the bot's work to its last message, on a Mac that was busy with other jobs. One movie run took 119 seconds, and the other two took 29 and 29.5.

We counted only calls to Home Assistant. Waiting between a command and its check isn't a call. We sent the bedtime request again after listing the downstairs rooms, and the table shows those runs.

## Frequently asked questions

### Does Home Assistant have a built-in MCP server?

Yes. Add the Model Context Protocol integration, and Home Assistant serves its tools at `/api/mcp`, with separate URLs for each set. MCP is the standard that lets AI apps use another program's tools. Any app that supports it over HTTP can connect.

### Can an AI agent control Home Assistant?

It can control the entities you expose: lights, switches, blinds, climate, media players, vacuums and more. In our demo house the bot switched, dimmed, closed, paused and set temperatures. It confirmed each change by reading the device again.

### Is it safe to let an AI agent control my smart home?

Give it only what you'd be comfortable having switched by mistake. Keep locks, garage doors, alarms and water heaters off the exposure list, share their status through sensors, and use a non-administrator account. You can delete the access token from that user's profile at any time.

### Can it run without the cloud?

Home Assistant and OpenTeam both run on your own hardware. The model is the remaining part. With a hosted model, device names and states go to that provider when a bot looks at your house. With a local model, they stay on your machines.

### Can an AI agent write Home Assistant automations?

It can read your automations through the main URL and write YAML for you to review and paste into the editor. You stay in charge of saving it.

### Do I need an add-on or HACS?

No. The MCP integration ships with Home Assistant, and the OpenTeam plugin is in the Marketplace.

## Try OpenTeam

OpenTeam is free and open source. Install it with `curl -fsSL https://openteam.so/install | sh`, add a bot and connect Home Assistant with the Device control URL. Start with a question such as "is anything still on downstairs?" before you let it switch anything.

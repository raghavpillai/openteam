---
title: "AI agent on a VPS: when to browse from your home internet"
seoTitle: "AI agent on a VPS? When to browse from your home line"
description: "An AI agent on a VPS browses from a data center address. See when your home connection fits better, what it costs in speed and data, and how to set it up."
date: 2026-11-11
updated: 2026-12-14
category: Guides
image: /blog/images/ai-agent-vps-home-connection-path.png
imageAlt: A diagram of two routes for a bot on a VPS. By default the website sees the server's data center address. Through a Mac or Linux computer at home, it sees the home connection
related: ai-agent-website-logins-2fa, self-host-ai-agents, ai-agent-everyday-errands
---

**An AI agent on a VPS browses from a data center, so websites see a hosting company's address in another region. OpenTeam's self-hosted AI agents can stay on that server and browse through your own Mac or Linux computer instead. Use your home line for everyday errands, and the server's line for downloads and overnight work.**

We build OpenTeam, so weigh our view accordingly. This guide is about your bot using your connection for your errands. It won't get an agent past a CAPTCHA, a login or a site's rules, and it isn't meant to.

![Two routes. Top: the bot computer on a VPS goes straight to a website, which sees the server's address in a data center. Bottom: the bot computer goes through your computer at home, and the website sees your home connection](/blog/images/ai-agent-vps-home-connection-path.png "The bots don't move. Only the last step to the website does. Diagram: OpenTeam.")

## When to use which connection

| What the bot is doing | Connection to put first | Why |
|---|---|---|
| Local errands: library, utility, city services, store stock and prices near you | Home computer | Sites guess your area from the address, so the bot is more likely to get the page you'd see |
| Sites you already use from home | Home computer | The visit comes from the same place as yours |
| Downloading large files, installing packages, long videos | Server | That data would cross your home line twice |
| Overnight routines, when your laptop sleeps | Either | The bot moves to the server's connection by itself |
| Reaching a private service next to your server | Server | Home connections only carry traffic to public addresses |
| You're on a phone hotspot or a metered plan | Server | Every page counts against your data in both directions |
| OpenTeam already runs at home | Nothing to set | It uses your home connection already |

If most rows point to your home, consider hosting there. An old computer or mini PC can run the server, and [our self-hosting guide](/blog/self-host-ai-agents) covers the choice.

## What websites see when your AI agent runs on a VPS

Every request carries a return address, and a site can look up who owns it. Cloud companies publish theirs. [Amazon's list](https://ip-ranges.amazonaws.com/ip-ranges.json) covered about 102 million IPv4 addresses on November 9, and [Google Cloud's](https://www.gstatic.com/ipranges/cloud.json) about 19 million a day earlier. We counted each address once, from archived copies of the two lists ([Amazon](https://web.archive.org/web/20261109235412/https://ip-ranges.amazonaws.com/ip-ranges.json), [Google](https://web.archive.org/web/20261108165301/https://www.gstatic.com/ipranges/cloud.json)).

Lookup services do the same for smaller hosts. One of them, ip-api, has a field for ["hosting, colocated or data center"](https://ip-api.com/docs/api:json). It said no for our home line, and yes for a web reader that runs on Google Cloud.

Sites use that label to decide what to show, and some use it to judge who is visiting. Amazon sells website owners a firewall with an optional rule for addresses that belong to hosting and cloud providers, which it describes as ["less likely to source end-user traffic"](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-ip-rep.html).

That caution is reasonable. Thales, which sells bot protection, says [bots made up 53% of web traffic](https://cpl.thalesgroup.com/blog/application-security/bad-bots-in-the-agentic-age) in its 2026 report, and puts harmful bots at 40%. A site that turns automated visitors away is within its rights on either connection. A rented server also shares its reputation with its neighbors. Google says people see its "unusual traffic" page when [a network they use seems to be sending automated traffic](https://support.google.com/websearch/answer/86640), VPNs included.

## Data center IP vs home IP: what changes for the bot

We loaded the same test pages from the bot's browser over both connections and compared what the sites received. The first three rows describe a cloud server in general, because ours ran locally.

| What a website can see | Server connection | Home computer's connection |
|---|---|---|
| IP address | The server's | Your home's |
| Kind of network | Hosting provider | Home provider |
| Approximate location | The data center's region | Your area |
| Time zone | Yours | Yours |
| Language | US English | US English |
| Browser | Chromium on Linux | Chromium on Linux |
| Sign-ins and cookies | The bot's own | The bot's own, unchanged |

The time zone, language and browser readings were identical on both routes, and the request headers we compared matched too. Sign-ins stay with the bot's browser, which never moves. OpenTeam sets the bot computer's clock to your time zone wherever the server is. On a VPS abroad, the server connection therefore pairs your local time with a far-away address. Over your home line, the two agree.

Nothing here disguises the bot. It's a Linux browser on both routes, and sites that don't want automated visitors can still say no. Please respect that, along with their terms. Anything the bot does over your line also carries your household's IP address, so keep it to visits you'd be happy to make yourself.

## Turn on your home connection

You need the OpenTeam desktop app on a Mac with Apple silicon or a Linux x64 computer, connected to your server. A computer that stays on, such as a Mac mini, works best. If someone else pays for the line, ask them first, because the bots' visits will carry their address.

1. On that computer, open **Settings → Server** and find **Computer network**.
2. Turn on **Share this computer's connection**. A message names your server's address. Check it before you allow, because every bot and command on that server will be able to use your line.
3. Your computer joins the list above **Server connection**, and bots start using it right away.
4. Choose **Test** beside **Connection test** for the current delay and speed. It uses about 1.25 MB.
5. Reveal **Exit IP** to see the address and approximate location that websites get.

![The Computer network panel in OpenTeam: MacBook Pro in use, Server connection working below it, IPv4 working, a hidden exit IP, a connection test of 94 ms and about 16 Mbps each way, and the sharing switch turned on](/blog/images/openteam-computer-network-settings.png "The order is the priority. The exit IP stays blurred until you reveal it. Sample data. Image: OpenTeam.")

To change the order, drag the rows and choose **Apply**. On iPhone and iPad, the same list is **Browser network** under **Settings → Server**. Phones can reorder it, but can't share their own connection. The full details are in [the computer docs](/docs/usage/computer#route-computer-traffic-through-a-connected-computer).

Switching drops downloads that are under way. Pages stay open, but nothing is sent twice, so check any form the bot was submitting at that moment.

### What goes through it

The setting covers the whole [bot computer](/blog/ai-agent-own-computer): its browser, its terminal, and plugins that run there. Model requests and the web fetch tool keep using the server's line, and so do plugins that run elsewhere.

Sharing your connection doesn't share your files. The bots get a route to the public internet, and devices on your home network stay out of reach.

If your computer uses a VPN, the bots' traffic follows it out. If you take the laptop to a hotel, they browse from the hotel. Turn sharing off when that isn't what you want.

### When the computer goes to sleep

The bots fall back to the next connection on the list. In three tries with a simulated sleep, the server connection was in use within a second, and the next page loaded. When we froze the computer without warning, once, the switch took 5.1 seconds. A computer that comes back waits 30 seconds before it's used again, so a flaky Wi-Fi link doesn't cause constant switching.

## How much speed and data your home line costs

The bot is still on the server. A page comes down to your home, then goes back up your home line to the server. Two things follow: your upload speed matters, and the data counts twice.

We ran six small errands of three public pages each, three times per connection. For the home route, we limited the upload to 20 Mbps and added 40 ms of delay to the server.

![Bars for six errands, server against home connection in seconds. Weather 1.9 and 5.2, park visit 4.9 and 9.2, recipes 1.9 and 4.2, library 4.1 and 7.0, desks 2.2 and 3.5, tax form 1.7 and 3.2](/blog/images/ai-agent-home-connection-load-times.png "One to four extra seconds per errand. The bot's own thinking time comes on top, on either route. Source: our measurements. Diagram: OpenTeam.")

Across all 54 page loads per connection, the median page took 0.7 seconds on the server's line and 1.3 on the home line.

![Stacked bars of megabytes down and up for the same errands: weather 24.1, park visit 22.8, recipes 13.2, library 12.0, desks 9.8, tax form 4.9, split almost evenly](/blog/images/ai-agent-home-connection-data-use.png "Half of each bar is the page going back up to the server. Weather is large because of its radar images. Source: our measurements. Diagram: OpenTeam.")

The average [errand](/blog/ai-agent-everyday-errands) moved 14.5 MB through the home line. At ten a day, that's 14.5 × 10 × 30, or about 4.3 GB a month. Video is different: a 5 Mbps stream is 37.5 MB a minute, and it would cross twice, making 75.

Your upload limit becomes the bot's download limit, less some overhead. The built-in connection test showed it clearly:

| Home upload speed | Speed the bot's browser got | Delay |
|---|---|---|
| 10 Mbps | 9.2 Mbps | 92 ms |
| 20 Mbps | 16.9 Mbps | 97 ms |
| 50 Mbps | 30.2 Mbps | 98 ms |
| No limit and no added delay | 153.1 Mbps | 53 ms |

Each row is the median of five tests. The server's own connection measured 134.3 Mbps and 51 ms, so the sharing step itself added no slowdown we could measure. For reading pages and filling forms, 20 Mbps is plenty.

## How we measured it

We had no remote server for this. The OpenTeam server and the "home computer" both ran in Docker on one machine, with the sharing code from the desktop app. Both routes left through the same home line, and we simulated the distance and the upload limit between them. Real figures depend on your line and on how far away your server is.

The lookup labels came from the two networks named above, our home line and Google Cloud. The time zone, language and browser rows are readings from the bot's browser.

A script drove the bot's browser for the timed errands, with an empty cache each time and no AI model involved. It visited ordinary public pages from the US weather service, a public library, the national parks, the IRS, a furniture store and two recipe sites. Data is everything the home computer's network ports carried while the errand ran. After a trial run we swapped out three pages that had moved or never finished loading. All 108 page loads in the timed runs succeeded.

## Frequently asked questions

### Why do websites block AI agents?

Mostly to limit scraping, fraud and fake sign-ups. Sites judge the address, the visitor's behavior and how many requests arrive. An address from a cloud provider is one signal among many, and changing it doesn't oblige a site to let a bot in.

### Is a home connection the same as a residential proxy?

No. A residential proxy service sends traffic through other people's connections. Here the traffic leaves through a computer you own, on a line you pay for, after you've switched it on there.

### Should I host an AI agent on a VPS or at home?

A VPS stays online when your house doesn't, and needs no spare hardware. A home server keeps your files and your browsing at home. With a shared connection you can mix them: the server in the cloud, and the browsing from your house.

### Does my computer have to stay on?

Only for bots to use its connection. When it sleeps or you quit the app, they carry on over the server's line. You can share from several computers and rank them.

### Will this stop CAPTCHAs?

No, and that isn't what it's for. Sites decide when to show them. If a bot needs you for one, it can hand you its screen.

### Can other people on my server use my home line?

Every bot on that server can, including its terminal commands. Share only with a server you run or trust. Turn off the switch to stop.

## Try OpenTeam

OpenTeam is free and open source, and the server installs on a VPS or a home computer with `curl -fsSL https://openteam.so/install | sh`. Follow the [quickstart](/docs/getting-started/quickstart), install the desktop app, then turn on sharing and run a connection test. Your bots' next errand starts from home.

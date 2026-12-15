---
title: "An AI price tracker that ignores fake discounts: setup and test"
seoTitle: "AI price tracker: set one up and spot fake discounts"
description: Set up an AI price tracker with one message. Ours caught all six real price drops on a test shop, ignored every fake one and cost 4 to 9 cents a check.
date: 2026-11-27
category: Guides
image: /blog/images/ai-price-tracker-test-results.png
imageAlt: A chart of the prices an OpenTeam bot logged for eight products over 15 checks, with six real drops marked as alerts and every planted trap logged without an alert
related: reliable-scheduled-ai-agents, x-twitter-ai-agent-research, ai-agent-everyday-errands
---

**An AI price tracker is a scheduled task: an agent opens your product pages, writes down the price you'd actually pay and messages you when it drops. With OpenTeam, our self-hosted AI agent app, one message sets it up. In our test it caught all six real drops, sent no false alerts and cost four to nine cents a check.**

Below are the message to copy, the full test, and a way to tell a real Black Friday deal from a red badge. OpenTeam is our own app, so weigh our view accordingly. The bot watches and tells you. The buying stays with you.

Here's how it did on a made-up shop where we controlled every price:

| What we measured | Result |
| --- | --- |
| Checks, each covering eight products | 15 (one at setup, 14 on schedule) |
| Price changes logged | 10 of 10 |
| Real drops of 10% or more, in stock | 6, all alerted |
| False alerts | 0 |
| Start of a check to the alert arriving | 10 to 14 seconds |
| Cost of a quiet check | $0.04, or $0.06 for the first |
| Cost of a check with an alert | $0.07 to $0.09 |

That's one run of one bot, on GPT-6.2 Sol at medium reasoning, with costs at list price.

## The message that sets up the AI price tracker

This is the message from our test, with example links and a gentler schedule. Ours checked every five minutes, the shortest interval a routine allows.

```text
Track these eight products for me, every day at 8 AM, 1 PM and 8 PM:
1. https://shop.example/products/desk-lamp (Walnut)
2. https://shop.example/products/portable-ssd (2 TB)
...

Record the price I'd pay today for that exact option. Ignore
crossed-out "was" prices, coupon codes and member prices. Log every
check in /workspace/prices/log.csv: time, product, option, price,
in stock or not, and a note if the page changed.

Message me only when an item is in stock and at least 10% below the
lowest in-stock price you've logged for it. One message per drop:
product, old price, new price, link. Otherwise stay quiet.

If a page won't load or the price is unclear, log "unknown" and never
guess. Don't buy anything or sign in anywhere.
```

Four details in there do most of the work. **The exact option** stops the bot from reading the price of a smaller size. **"The price I'd pay today"** rules out coupons, memberships and crossed-out numbers. **The log** gives it a price history to judge against. **"Otherwise stay quiet"** means a message is always worth opening.

The bot read all eight pages, logged a starting price for each, and saved the schedule as a [routine](/docs/usage/routines). That took just under four minutes and $0.41 of model use, once.

## The test: eight products, 15 checks, six real drops

You can't grade a price tracker on a live shop, because you don't know what the right answer was. So we built a made-up shop, Larkfield Goods, on our test network. We changed its prices on a script between checks, and had the bot look every five minutes.

![A chart of logged prices for eight products across 15 checks: six drops are marked as alerts, and the planted traps are logged with no alert](/blog/images/ai-price-tracker-test-results.png "Teal marks the prices that triggered an alert. The backpack went up first, then came \"18% off\" back to its old price, and stayed quiet. Sample data: a made-up shop. Diagram: OpenTeam.")

The shop's pages were simple, and real ones are messier. We come to those below.

The drops were the easy half. The traps copy things real product pages do:

![Four demo shop pages: headphones with a crossed-out price they never had, an SSD page that opens on the 1 TB size, a discounted jacket that is out of stock, and a grinder with a coupon price, with what the bot did for each](/blog/images/ai-price-tracker-fake-discount-traps.png "The headphones never sold for $249 on our shop. A tracker that trusts the badge would have called that 28% off. Sample data: a made-up shop. Image: OpenTeam.")

The headphones are the case to remember. Their page gained a red "Black Friday: 28% off" badge and a crossed-out $249, and the price stayed at $179. The bot noted that the page had changed and kept quiet. Ten checks later, the price really fell, to $149, and the alert came.

The jacket worked the other way round. It dropped 30% while it was sold out, so the bot logged the price and waited. When it came back in stock at that price, we got the message.

![The bot's chat in OpenTeam: it confirms the watch, then sends short alerts for a lamp, an SSD, the lamp again, a jacket, headphones and a blender, each with the new price and the previous low](/blog/images/ai-price-tracker-alerts-openteam.png "Every alert carries the two numbers that matter: the price now and the lowest one logged before it. Sample data: a made-up shop. Image: OpenTeam.")

## Are Black Friday deals real? Use price history

Often they're ordinary. The consumer group Which? [tracked 756 product listings at eight big UK retailers](https://www.which.co.uk/policy-and-insight/article/only-one-in-five-deals-on-black-friday-at-lowest-price-of-the-year-which-finds-aap579s1D2Je) around Black Friday 2025. Only 22% of the offers hit their lowest price of the year during the four-week sales period. Another 44% matched a price already available earlier in the year.

In the US, the FTC's pricing guide says a former price should be [the "actual, bona fide price"](https://www.law.cornell.edu/cfr/text/16/233.1) the item sold at regularly for "a reasonably substantial period of time". You can't check that from the product page. You can check it from a log.

![A four-step check for a deal: the exact option, available without a code or membership, below the lowest price in your log, and a big enough gap](/blog/images/is-it-a-real-deal-price-history-check.png "The third question is the one a badge can't answer. Diagram: OpenTeam.")

This is also why it pays to start early. A tracker you set up this morning knows one price, so its first "lowest" is only the lowest since breakfast. If you're starting on Black Friday itself, ask the bot to note the crossed-out price but not to trust it, and leave the routine running. The log will be far more useful by the next sale.

## Tracking real shops: 12 prices checked by hand

We then asked a bot for 15 prices on real product pages. It gave 12, two at each of six shops, and all 12 matched when we checked the pages ourselves. For two others it wrote "unknown" because the price wasn't clear to it, and one page didn't load for the bot or for us. The prices will have moved since; the match is the point:

| Shop | Option we asked for | Bot's price | On the page |
| --- | --- | ---: | ---: |
| Adafruit | Feather RP2040 | $11.95 | $11.95 |
| Adafruit | Raspberry Pi Zero 2 W | $19.05, out of stock | $19.05, out of stock |
| SparkFun | RedBoard Qwiic | $21.95 | $21.95 |
| SparkFun | Thing Plus ESP32-S3 | $24.95 | $24.95 |
| Lodge | Skillet, 10.25 inch | $24.90, usually $29.95 | $24.90, usually $29.95 |
| Lodge | Skillet, 12 inch | $29.90, usually $36.95 | $29.90, usually $36.95 |
| Arduino | UNO R4 WiFi | $27.50 | $27.50 |
| Arduino | Nano ESP32 with headers | $18.30 | $18.30 |
| iFixit | Mako driver kit | $39.95 | $39.95 |
| iFixit | Pro Tech Toolkit | $79.95 | $79.95 |
| Steam | Hades II | $29.99 | $29.99 |
| Steam | Project Zomboid | $14.99, usually $24.99 | $14.99, usually $24.99 |

The Lodge page has our SSD trap in real life. It opens on the 3.5-inch skillet at $12.95, and the bot still gave the prices of the two sizes we named. For one SparkFun board, the page said "in stock" in one place and "backorder" in another, so the bot marked its stock "unknown" too. A gap in the log beats a wrong number.

## How often to check, and what it costs a month

On the demo shop, the bot wrote itself a small script that reads the eight pages. A check is then cheap, because the model only starts the script and reads a short summary. The first scheduled check cost $0.064. The quiet ones after it cost about $0.037, because the model provider still had the start of the conversation cached five minutes later. Checks hours apart won't get that discount, so we use the higher figure below.

Reading pages from scratch costs more. Our second pass over real shops covered six pages and cost $0.28.

![A chart of monthly model cost by check frequency: by script, $2 for daily checks, $6 for three a day and $46 hourly; reading pages afresh, $9, $26 and $204](/blog/images/ai-price-tracker-cost-per-month.png "Three checks a day by script costs about $6 a month. Computed from our measured cost per check and a 30-day month. Diagram: OpenTeam.")

The arithmetic is checks per month times cost per check:

- **Once a day:** 30 checks, about $2 by script or $9 reading afresh.
- **Three times a day:** 90 checks, about $6 or $26.
- **Every hour:** 720 checks, about $46 or $204.

So ask for the script. "Write a small script for the pages, and only read them yourself when it returns something odd" keeps the bill near the low end.

Prices rarely move by the minute, so three checks a day is plenty for most of the year. Sale days are the exception, and you can handle both in one routine. A routine can hold up to eight schedules, and the next run is simply the earliest one. Ask for it in chat:

```text
Change the price watch: check at 8 AM, 1 PM and 8 PM every day, and
every hour from 6 AM to 10 PM on Fridays.
```

![A chat request to change the price watch and the bot's confirmation, above the routine's When to run panel with two cron schedules, labelled 8 AM, 1 PM and 8 PM except Friday, and every hour from 6 AM to 10 PM on Friday](/blog/images/ai-price-tracker-routine-schedules.png "One sentence became two schedules that don't overlap on Fridays. The labels on the right are ours. Sample data: a made-up shop. Image: OpenTeam.")

That change took about 15 seconds, and it works out to roughly 150 checks a month, or about $10.

You can also set this by hand. Open the routine on desktop, choose **Add another**, then **On a schedule**. **Test run** checks right away, and **Run history** shows each past run. On iPhone and iPad a routine has one schedule, so use desktop for a mix like this.

Your server has to be on for the checks to run, though the app doesn't have to be open. For what happens when a server goes down mid-schedule, see [how a scheduled AI agent survives an outage](/blog/reliable-scheduled-ai-agents).

## Pair it with Keepa, CamelCamelCamel or Google

An agent earns its keep when your list spans small shops, needs an exact option, or comes with a rule like "only if it's in stock". For popular products, these trackers bring a price history your new log doesn't have yet:

- **[Keepa](https://chromewebstore.google.com/detail/keepa-amazon-price-tracke/neebplgakaahbhdphmkckjjcegoiijjo)** adds price history charts to Amazon product pages, with alerts for a target price or a restock.
- **[CamelCamelCamel](https://chromewebstore.google.com/detail/the-camelizer/ghnomdcacenbmilgjigehppbamfndblo)** keeps Amazon price history and emails you when a price falls.
- **[Google's price tracking](https://support.google.com/googleshopping/answer/13971184?hl=en)** follows a product across shops, with an optional target price, in the US, Canada, Australia, Japan and India.

Look a product up there first, then let the bot watch it. Some agent apps now do a piece of this too. Grok Bot added a ["Notify me" option for sold-out products](https://grok.com/product/bot/changelog) on November 24.

## Respect the shops you track

A price tracker is a visitor to someone's website, so behave like one. Before our test we looked at 13 shops, reading their robots.txt files and terms. Every robots.txt we could read allowed product pages. Two shops' terms still ruled out automated reading, and one named AI agents outright. We left those two alone.

- **Read the terms, not only robots.txt.** You can ask the bot to find the relevant lines, then decide for yourself.
- **Go slowly.** A few checks a day, one page at a time, is close to what a keen shopper does. Two shops ask for ten seconds between requests.
- **Prefer an official feed** if the shop has an API, a price alert or a newsletter.
- **If a shop says no, stop.** Don't have the bot sign in, disguise itself or work around a block.

## FAQ

### Can ChatGPT or another AI track prices for me?

Yes, if it has two things: a schedule it keeps without you, and a way to open live product pages. Check that yours has both. OpenTeam's bots have routines for the first and [their own computer with a browser](/blog/ai-agent-own-computer) for the second.

### Can I track a price on any website?

On most public product pages whose terms allow it. The page has to show the price without signing in, and you should name the exact size or color. If the bot can't read a price, our message tells it to log "unknown" instead of guessing.

### How do I get a price drop alert on my phone?

The alert is a normal message from the bot, so it arrives wherever you get OpenTeam notifications. The desktop app shows them by default. For iPhone, turn on **Notifications** in Settings; your server also needs Apple push credentials, which the [notification guide](/docs/configuration/mobile-notifications) explains.

### How do I know if a Black Friday deal is real?

Compare today's price with the lowest price you've seen, not with the crossed-out one. Check that it's the same model and size, in stock, and available without a code or membership. A price history chart or your own log answers the rest.

### Will the bot buy the item for me?

Not with this message, which tells it not to buy or sign in. We'd keep it that way. Prices, shipping and return rules deserve a look from the person paying.

## Try OpenTeam

OpenTeam is open source and runs on your own computer or server. Install it with `curl -fsSL https://openteam.so/install | sh`, connect a model, create a bot and paste the message above with your own links. For more jobs like this one, see [three everyday errands we gave a bot team](/blog/ai-agent-everyday-errands).

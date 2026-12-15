---
title: "AI agents and maps: OpenStreetMap tested, Google Maps priced"
seoTitle: "AI agent with Google Maps or OpenStreetMap: setup and costs"
description: We gave self-hosted AI agents 12 place questions in 12 cities with OpenStreetMap, then checked the pins and distances and priced the same on Google Maps.
date: 2026-11-16
category: Guides
image: /blog/images/ai-agent-map-edinburgh-walk.png
imageAlt: An OpenTeam chat where a bot answers a request for an easy afternoon in Edinburgh with a numbered walking route on a map from the castle to a bookshop, a cafe and Waverley Station
related: ai-agent-everyday-errands, ai-agent-own-computer, iphone-duo-ai-agent-app
---

**An AI agent with Google Maps or OpenStreetMap can find nearby places, check hours and draw the route in chat. OpenTeam, our app for self-hosted AI agents, works with both. We asked it 12 questions in 12 cities using the free OpenStreetMap plugin, then checked the pins and distances against the map's own data.**

![An OpenTeam chat: the request for an afternoon on foot in Edinburgh, then a numbered route on a map from the castle esplanade to Armchair Books, The Milkman and Waverley Station, with the distance of each leg](/blog/images/ai-agent-map-edinburgh-walk.png "One message in, one walkable plan out: 1.92 km, four stops, a distance for every leg. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.")

We build OpenTeam, so weigh our view accordingly. We tested OpenStreetMap hands-on. We don't have a Google Maps key, so everything below about Google comes from its documentation and price list.

Maps are turning up in more agent apps. Grok Bot's 1.2.0 release, for instance, added zoom buttons and a draggable location map to its [hotel and place cards](https://grok.com/product/bot/changelog). We wanted to know something more basic: are the answers right?

## What the AI agent got right, city by city

Each question went to a fresh bot, once. For the "near me" questions we shared a landmark's coordinates, never a person's location. The bot had the OpenStreetMap plugin, its own browser and the model we had connected, with no web search set up.

| Question | Bot's answer | Our check | Time | Model cost |
| --- | --- | --- | ---: | ---: |
| London: two step-free cafes within 10 minutes of the British Museum | Caffè Tropea, 538 m; Fortitude Bakehouse, 677 m | Both tagged step-free on the map | 4 min | $0.59 |
| Tokyo: three closest pharmacies open now, from Shibuya Station | 350 m, 1.05 km, 1.49 km | The three nearest with posted hours that were open | 13 s | $0.04 |
| Berlin: walk from Brandenburg Gate to Checkpoint Charlie | 1.63 km, 20 min | Second router: 1.58 km, 21 min | 13 s | $0.03 |
| Edinburgh: castle, bookshop, cafe, Waverley, under 3 km | 1.92 km, 24 min | Second router: 1.64 km, 22 min | 24 s | $0.06 |
| Paris: three closest pharmacies to Gare de Lyon | 126, 146 and 151 m | Same three, same order, within 1 m | 14 s | $0.03 |
| Marfa, Texas: every dinner option, with hours | 14 places on one map | Hours match the venues' own sites, 5 of 5 | 6 min | $1.63 |
| New York: nearest public library to Times Square | Schwarzman Building, 726 m | Nearest library on the map | 19 s | $0.04 |
| Amsterdam: bike Centraal, Rijksmuseum, Vondelpark theatre | 4.73 km | Second router: 4.28 km | 3.5 min | $0.22 |
| Barcelona: three closest vegetarian or vegan restaurants to Sagrada Família | Nearest first: Vegan Mount, 540 m | Nearest on the map | 6.4 min | $0.53 |
| Sydney: closest supermarket to Circular Quay, hours and walk | IGA Quay Quarter, 318 m | Nearest supermarket on the map | 3.9 min | $0.23 |
| Reykjavík: drive to the Þingvellir visitor centre | 46.8 km, 51 min | Second router: 46.9 km, 47 min | 11 s | $0.05 |
| Chicago: coffee, river and a museum in three hours | 2.67 miles, 52 min of walking | Second router: 2.66 miles, 57 min | 58 s | $0.14 |

The whole set cost $3.60 in model tokens at list price, and half the answers cost under seven cents each. Times count the bot's work from message to final reply, leaving out time spent queued on our shared test server.

We checked nearest-first answers by pulling every pharmacy, library, supermarket or restaurant around the point from OpenStreetMap's own database. Then we looked up the pins. All 38 pins tied to an OpenStreetMap entry point to the place the bot named. The other nine are our four starting points and five Marfa restaurants, which the bot placed from their addresses.

![A chart of 14 route legs comparing the bot's distance with a second routing engine: eight are within 10 percent, and the largest gaps are 30 and 38 percent on short city walks](/blog/images/ai-agent-map-distances-second-router.png "Long legs barely differ. The big percentages are short city walks: the 38% gap is 87 m. Our measurements, one run per leg; second router: OSRM at routing.openstreetmap.de. Diagram: OpenTeam.")

The bots repeated the router's distances exactly, so a gap here means two engines preferred different streets. The widest was 269 meters, on the walk from the Edinburgh bookshop to the cafe. Cycling times vary more: 17 minutes from the bot's router and 27 from ours for the same Amsterdam ride. If you ride gently, leave yourself the longer one.

## Opening hours are the part to double-check

Hours were the least reliable thing on the map, and that's a property of the data rather than of the bot. We compared OpenStreetMap's posted hours with the venue's own site for six places in the answers:

- **Same on both:** Caffè Tropea, Armchair Books and the Field Museum.
- **Different:** [Fortitude Bakehouse](https://www.fortitudebakehouse.com/pages/about-us) closes later than the map says, [The Milkman](https://www.themilkman.coffee/) opens later, and [Intelligentsia](https://www.intelligentsia.com/pages/millennium-park-coffeebar) opens half an hour earlier.

Volunteers keep OpenStreetMap current, and a cafe can change its hours without anyone updating the map. The fix is one sentence in your request: "confirm the hours on the venue's own site." The bot has [a browser of its own](/blog/ai-agent-own-computer) and can go and look.

![A bot's answer about dinner in Marfa, Texas: 14 pins on a map of the town and a list of Monday options with hours](/blog/images/ai-agent-map-marfa-dinner.png "Marfa has 24 food and drink places on OpenStreetMap, and only four list hours. The bot filled in the rest from the venues' sites. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.")

Marfa is what that looks like when it works. It's a small desert town with thin map coverage. The bot read the restaurants' own pages, put 14 places on the map, and split them into open on a Monday and open other nights. We checked five against their sites, and the hours matched every time. It also left one hotel restaurant off the map because the hotel says it's closed for renovation.

That legwork is why Marfa took six minutes and $1.63, against 14 seconds and three cents for the Paris pharmacies. You pay for reading web pages, not for the map.

## OpenStreetMap vs Google Maps for AI agents

Both plugins put the same kind of map in the chat. They differ in what the data knows and what it costs.

| | OpenStreetMap plugin | Google Maps plugin |
| --- | --- | --- |
| Key and billing | None | Your own key, on a Google Cloud project with billing |
| Find a named place | Yes | Yes |
| Places near a point, with distance | Yes, nearest first | Yes, by relevance or distance |
| Opening hours and open now | Where a volunteer has added them | Yes |
| Ratings, reviews, photos, price level | No | Yes, up to five reviews a place |
| Walking, cycling and driving routes | 2 to 10 stops | 2 to 25 stops |
| Running cost | $0, within fair use | Per request, after a monthly free allowance |

Pick **OpenStreetMap** for distance, routes, landmarks and everyday places such as pharmacies and supermarkets. It's also the quick way to try any of this, since there's no account to make.

Pick **Google Maps** when the question contains the word "best". Ratings and review counts are the reason to pay for it, along with photos on the cards. For picking a restaurant, that's money well spent.

![The Paris answer: three pharmacies near Gare de Lyon as pins on a map, with place cards and an Open label](/blog/images/ai-agent-map-paris-pharmacies.png "The quickest kind of question: 14 seconds, three pharmacies, and a note that the distances are straight lines. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.")

## Google Maps API pricing for an agent

Google bills each request type separately, with [a free allowance every month](https://developers.google.com/maps/billing-and-pricing/pricing). Three of them matter here:

| What the plugin asks for | Google's name for it | Free each month | Then, per 1,000 |
| --- | --- | ---: | ---: |
| A place search with ratings, hours and a summary | Text Search Enterprise + Atmosphere | 1,000 | $40 |
| One photo for a place card | Place Details Photos | 1,000 | $7 |
| A walking or cycling route | Compute Routes Essentials | 10,000 | $5 |

Searches land in that top tier because Google charges for [the most expensive field requested](https://developers.google.com/maps/documentation/places/web-service/usage-and-billing), and the plugin asks for Google's short description of each place. Driving routes that account for traffic sit one tier up, with 5,000 free and then $10 per 1,000.

In our OpenStreetMap test, the median question took two place searches and one route. Say each question also shows ten photo cards. Then a month looks like this:

- **100 questions:** 200 searches, 1,000 photos and 100 routes. All inside the free allowances, so $0.
- **300 questions:** 600 searches are free, but 3,000 photos leave 2,000 to pay for. That's $14.
- **1,000 questions:** 1,000 paid searches at $40, plus 9,000 paid photos at $63. That's $103, or $40 with photos turned off.

![A bar chart of estimated monthly Google Maps cost: $0 for 100 questions, $14 for 300, $28 for 500, $103 for 1,000 and $253 for 2,000](/blog/images/google-maps-api-cost-ai-agent-questions.png "Photos cost more than searches at every paid size shown. Estimate from Google's published prices and our own measured search count. Diagram: OpenTeam.")

One person asking a few things a day is unlikely to pay Google anything. A household or small team might pay for photos. You can tell the bot to skip photos on long shortlists, and Google Cloud lets you cap requests per day with [quotas](https://developers.google.com/maps/billing-and-pricing/manage-costs).

The services behind the OpenStreetMap plugin are free to use because community groups and komoot, a route-planning company, pay to run them. So go easy on them. [Nominatim](https://operations.osmfoundation.org/policies/nominatim/) allows at most one request a second, and [Photon](https://photon.komoot.io/) asks people to be fair and gives no promise of availability. The plugin spaces its Nominatim calls and keeps answers for ten minutes. It suits a person asking questions, and it doesn't suit exporting every cafe in France.

## Set up OpenStreetMap or Google Maps

For OpenStreetMap, open **Marketplace** in the desktop app, or **Settings → Plugins** on iPhone and iPad. Find **OpenStreetMap**, choose **Add**, then **Connect**. There's nothing to sign in to, and every bot on your server can use it.

For Google Maps, make a key in [Google Cloud](https://console.cloud.google.com/) first, then add it:

1. Pick a project with a billing account.
2. Enable **Places API (New)** and **Routes API**.
3. Create an API key and restrict it to those two APIs.
4. Add **Google Maps** in Marketplace, paste the key and choose **Connect**.

The key stays on your server, and bots never see it. The [maps guide](/docs/integrations/maps) covers both plugins in full.

Then write to a bot the way you'd text a friend who knows the area:

```text
Plan an easy afternoon on foot in Edinburgh: start at Edinburgh
Castle, then a bookshop, then a cafe, and finish at Waverley
Station. Keep the total walk under 3 km and show the route on a map
with the distance of each leg. Confirm the hours on each place's
own website.
```

Three habits help. Give a limit, such as "under 3 km" or "within 10 minutes". Ask for the distance of each leg, so you can spot an odd route. For food, ask for every match within a radius instead of "the three closest", then choose from the list yourself.

## Places near me: what happens to your location

**Share location** is off until you turn it on, and each device has its own switch. On desktop it's under **Settings → General**; on iPhone and iPad it's in **Settings**. While it's on, each message carries that device's current position, and your server keeps only the newest one.

![A diagram: a phone or Mac sends a message and location to the bot on your server, which sends place names to Photon, searches to Nominatim, stop coordinates to Valhalla and the chat to the model provider, then returns a map](/blog/images/openstreetmap-ai-agent-data-flow.png "Each service sees one piece of the question. Your model provider sees the conversation, as it does for any task. Diagram: OpenTeam.")

The bot reads that position when it needs to know where you are. The coordinates then go to your model provider with the rest of the chat, and to the map service it searches. Turning the switch off on any device deletes the saved location. If you'd rather not share it, name a corner or a station instead: five of our 12 questions used a shared landmark, and the other seven just said where.

The bots were careful with claims about the real world, too. For the London cafes, the bot separated two things that are easy to blur: whether the door is step-free, and whether the walk there is.

![The London answer: a walking route from the British Museum to Fortitude Bakehouse, and a note that the bot has not verified the route is step-free from end to end](/blog/images/ai-agent-map-london-step-free-cafe.png "The entrance is tagged step-free, and the bot says plainly that it hasn't verified the walk. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.")

If step-free access decides whether you can go, phone the venue. A map tag is someone's observation on some past day.

## FAQ

### Is there an OpenStreetMap MCP server for AI agents?

Yes, several. OpenTeam's OpenStreetMap plugin is one, free in the Marketplace, with three read-only tools: find a place by name, find places near a point, and plan a route. You add it from Marketplace, so there's nothing to run yourself. Google also publishes [a hosted Maps MCP server](https://developers.google.com/maps/ai/maps-experience-agent-tools) for use with your own Google Cloud project.

### Can AI find places near me?

Yes, if you share your location or name a spot. With **Share location** on, "which pharmacies near me are open right now?" took 13 seconds in our Tokyo test. The bot needs posted hours to judge "open now", so it skips places that list none.

### Can an AI trip planner show the route on a map?

Yes. Ask for the stops and say "show the route on a map". The bot sends a numbered route with a time and distance for each leg, for walking, cycling or driving. On desktop the maps come from OpenFreeMap, and on iPhone and iPad from Apple's MapKit.

### Is the Google Maps API free?

Up to a point. Google gives each request type its own free monthly allowance: 1,000 for the place searches and photos described here, and 10,000 for basic routes. You still need a billing account to get a key.

### How accurate is OpenStreetMap for directions?

Good enough to walk by, in our test. Eight of 14 legs were within 10% of a second routing engine, and the widest gap was 269 meters. Driving times don't include live traffic.

## Try OpenTeam

OpenTeam is open source, and your bots run on your own computer or server. Install it with `curl -fsSL https://openteam.so/install | sh`, connect a model, add OpenStreetMap from Marketplace, and ask about somewhere you know well. That's the quickest way to judge the answers. If you want bots that go beyond the map, see [three everyday errands we gave them](/blog/ai-agent-everyday-errands).

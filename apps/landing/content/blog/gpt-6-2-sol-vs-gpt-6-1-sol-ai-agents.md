---
title: "GPT-6.2 Sol vs GPT-6.1 Sol for AI agents: 36 runs at the same price"
seoTitle: "GPT-6.2 Sol vs 6.1 Sol for AI agents: 36 runs compared"
description: GPT-6.2 Sol finished our self-hosted AI agent jobs in 39% less time than GPT-6.1 Sol and cost 12% less. The times and costs of all 36 runs are here.
date: 2026-11-18
category: Comparisons
image: /blog/images/gpt-6-2-sol-vs-6-1-sol-run-times.png
imageAlt: A dot plot of working time for six agent jobs with three runs per model, GPT-6.2 Sol averaging 11 to 165 seconds a job and GPT-6.1 Sol 23 to 257 seconds
related: gpt-6-1-terra-vs-sol-ai-agents, fable-5-2-vs-gemini-4-carbon-vs-gpt-6-1-sol, ai-agent-own-computer
---

**Yes, switch. In OpenTeam, an open-source app for self-hosted AI agents, GPT-6.2 Sol finished our jobs in 75 seconds on average against 122 for GPT-6.1 Sol, at the same token prices. The bill fell 12%, to $0.18 a job. Both models gave right answers on all six jobs.**

OpenTeam is our project; neither model is. Both did the same six jobs three times each, at medium effort, in fresh bots on one self-hosted server. The times and costs below cover every run.

![A dot plot of working time for six agent jobs, three runs per model: GPT-6.2 Sol is to the left of GPT-6.1 Sol on all six, and the dots overlap only on the data job](/blog/images/gpt-6-2-sol-vs-6-1-sol-run-times.png "Look at the gaps between the colours. Only the data job has runs that overlap. Diagram: OpenTeam.")

## GPT-6.2 Sol vs 6.1 Sol: all three rounds

A round is one pass through all six jobs. Costs are what OpenRouter billed, matched response by response.

| Per round | GPT-6.1 Sol | GPT-6.2 Sol |
|---|---|---|
| Working time per job | 125 s, 119 s, 121 s | 78 s, 73 s, 73 s |
| Billed cost per job | $0.199, $0.214, $0.204 | $0.175, $0.173, $0.191 |
| Output tokens per job | 5,501, 5,506, 5,279 | 4,548, 4,455, 4,686 |

The jobs and the rubric are the ones from our [Fable, Carbon and Sol comparison](/blog/fable-5-2-vs-gemini-4-carbon-vs-gpt-6-1-sol). GPT-6.1 Sol's single run there took 2.2 minutes and $0.22 a job, so its new results are in line with its old one. A bot logs in to a practice site and collects quotes, looks up three software releases, analyses a dataset and draws a chart, and sets up a weekday news digest from one message. Then it writes a duration parser and a cron scheduler from specs, which we check with 78 and 48 hidden tests.

## Is the difference bigger than the noise?

Agents don't do a job the same way twice, so one run each can't settle a question like this. A fair test is whether the two models' runs separate. If the models were equally fast, all three of one model's runs would beat all three of the other's on a given job about 1 time in 20.

| Job | Time, 6.1 | Time, 6.2 | Cost, 6.1 | Cost, 6.2 |
|---|---|---|---|---|
| Log in and collect | 131–144 s | **89–106 s** | $0.21–0.23 | $0.22–0.24 |
| Research | 19–32 s | **10–11 s** | $0.15–0.26 | $0.13–0.20 |
| Data job | 65–94 s | 51–72 s | $0.10–0.14 | $0.11–0.15 |
| Routine | 62–70 s | **23–31 s** | $0.20–0.21 | **$0.14–0.16** |
| Coding | 148–183 s | **82–96 s** | $0.17–0.23 | $0.16–0.18 |
| Hard coding | 244–282 s | **153–174 s** | $0.28–0.30 | **$0.21–0.26** |

*Lowest to highest of three runs. Bold means every GPT-6.2 run beat every GPT-6.1 run.*

**Speed is real.** GPT-6.2 Sol's slowest run beat GPT-6.1 Sol's fastest on five of the six jobs. On the data job the two ranges overlap.

**Cost is a smaller, softer win.** The total fell from $3.70 to $3.24 over 18 runs, but only two jobs separate cleanly, and the login job cost slightly more on the new model.

**The answers hold up.** Both models gave right answers on all six jobs, and both passed all 126 hidden coding tests in every round. You get the speed without giving up quality.

## Where the time went

The new model didn't take shortcuts. Across all 18 runs it made 334 requests to the model, against 355 for GPT-6.1 Sol. It opened the same pages, wrote its own tests and checked its work in much the same way.

Each request came back sooner. The average one took 4.0 seconds against 6.2, partly because the new model wrote 16% less per job. An agent job is a long chain of small requests, so two seconds off each link adds up to 47 seconds off a job.

The routine shows one change of habit. GPT-6.1 Sol handed the digest to a helper in all three rounds, and GPT-6.2 Sol did it alone each time. That cut the job from 65 seconds to 27.

Treat the seconds as ours, not yours. API speed moves with the hour and the load, which is why we alternated the two models over a few hours on one server. The direction should hold better than the exact numbers.

![The OpenTeam desktop app with a bot called Scout: a request to implement a cron scheduler from a spec, progress messages about clock changes, and a final report of 23 passing tests and a check against 4,000 scheduled runs](/blog/images/openteam-gpt-6-2-sol-cron-task.png "GPT-6.2 Sol on the hard coding job. Its first tests passed, a second method agreed, and it still went looking for one more edge case. We renamed the bot for the picture. Image: OpenTeam.")

## What OpenAI says changed

OpenAI released GPT-6.2 Astra and GPT-6.2 Sol on November 17. Its [announcement](https://openai.com/index/introducing-gpt-6-2-astra-sol/) calls the pair "smarter, more efficient," and says "GPT‑6.2 Sol keeps GPT‑6.1 Sol's API token prices." The [model page](https://developers.openai.com/api/docs/models/gpt-6.2-sol) lists $2 per million input tokens, $0.10 cached and $10 output, with a 1,050,000-token context window.

The headline gains are measured at maximum effort. On GDPval v2, OpenAI's test of professional work, Sol goes from 41.5 to 46.9 there. Bots usually run lower than that, so we read the medium-effort points out of the charts in the same announcement.

![OpenAI's scores for six benchmarks at medium effort: GPT-6.2 Sol is ahead of GPT-6.1 Sol on five, by 15.5 points on Terminal-Bench-Science, and behind on LifeVal, 70.3 to 75.5](/blog/images/gpt-6-2-sol-medium-effort-benchmarks.png "Six of the ten benchmarks with medium-effort scores for both models. The bottom row goes the other way. Data: OpenAI. Diagram: OpenTeam.")

The charts give medium-effort scores for both models on ten individual benchmarks, and 6.2 wins eight of them. The largest jump is on Terminal-Bench-Science, 47.6 to 63.1, at 57% of the cost per task. AutomationBench, the closest to office chores, goes from 31.7 to 40.2.

Two don't follow the story. GDPval v2 is level at medium, 34.8 against 35.1, though 6.2 gets there with 4,722 output tokens instead of 10,871. LifeVal, a test of everyday requests, drops from 75.5 to 70.3 at about half the cost.

So OpenAI's data promises a smarter model on hard work and a thriftier one on ordinary work. Our jobs are the ordinary kind, and thriftier is what we saw.

## Is GPT-6.2 Sol cheaper than 6.1?

Per token, no. Both cost $2 in and $10 out per million, with cached input at $0.10 and a charge of $2.50 per million to write to the cache.

Per job, a little. A model that writes 16% less sounds like a 16% saving, but only a quarter of an agent's bill is writing. About half goes on storing instructions and tools in the cache when a conversation starts, and most of the rest on reading them back.

| Share of our GPT-6.2 Sol bill | Cost over 18 runs |
|---|---|
| Writing the prompt cache | $1.69 (52%) |
| Output, thinking included | $0.82 (25%) |
| Reading the cache | $0.73 (22%) |
| Uncached input | under $0.01 |

Of the 46 cents saved over 18 runs, 16 came from shorter output and the rest from sending less in. The routine was the biggest single saving, because GPT-6.2 Sol didn't start a helper that needed instructions of its own.

Our bots were new for every job, which is the expensive way to use one. A bot you keep reads its instructions from the cache more often than it writes them. Long jobs have one more price step: OpenAI bills requests over 272,000 input tokens at double the input rate and one and a half times the output rate.

If you want a bigger saving than 12%, a smaller model does more than a newer one. In our [Terra and Sol comparison](/blog/gpt-6-1-terra-vs-sol-ai-agents), GPT-6.1 Terra passed the same six jobs for about half of GPT-6.1 Sol's cost.

## How to switch your bots to GPT-6.2 Sol

In OpenTeam one model serves every bot on the server, so this is a single change:

1. Open **Settings → Model** on the desktop or iPhone app.
2. Choose **GPT-6.2 Sol** from the model list and keep the effort on **Medium**.
3. Select **Apply**. OpenTeam saves the choice and sends a short test message to check it.

![OpenTeam's Model settings with OpenRouter connected, GPT-6.2 Sol chosen and reasoning effort on Medium](/blog/images/openteam-settings-gpt-6-2-sol.png "The whole migration is the third row. Captured from our test server. Image: OpenTeam.")

On the host, the same change is one command. This example uses OpenRouter:

```sh
openteam model use openrouter openai/gpt-6.2-sol --thinking medium
```

The new model answers from the next message on. Your bots keep their names, memory, files and routines, since [those live on your server](/blog/ai-agent-own-computer). Switching back is the same three steps, and the [model settings guide](/docs/configuration/models) covers each provider.

Before you move on, rerun one job you care about. Pick a routine you already trust, press **Test run** two or three times, and compare it with last week's. One of your own jobs tells you more than six of ours.

## Frequently asked questions

### Is GPT-6.2 Sol better than GPT-6.1 Sol?

By OpenAI's benchmarks, yes on most of them, with the largest gains in science and coding work. On our six everyday jobs it was faster and cheaper, and both models gave right answers.

### Does GPT-6.2 Sol use fewer tokens?

Fewer output tokens, yes: 4,563 a job against 5,429 in our runs, or 16% less. OpenAI reports a larger cut on GDPval v2 at medium effort, from 10,871 to 4,722. Input fell by 9%, and that part varies more, since one long web page can swing it.

### Is GPT-6.2 Sol better for coding?

Both models passed all 126 hidden checks in every round, so ours can't separate them. OpenAI's harder FrontierCode 2.0 can: 38.3 against 29.6 at medium effort, at $0.68 a task instead of $0.49. Expect better results on hard code and no change on small scripts.

### What's the difference between GPT-6.2 Sol and GPT-6.2 Astra?

Astra is the larger model released alongside it. OpenAI says Sol lands within half a point of Astra on FrontierCode 2.0 at about a fifth of the cost. We only tested Sol.

### Which reasoning effort should I use for agents?

Start at medium, which is what we tested. It was enough for every job here. Raise it when a bot fails the same task twice, and lower it for simple lookups if you want quicker replies.

## Try OpenTeam

The [quickstart](/docs/getting-started/quickstart) takes you from one install command to a first bot. Connect GPT-6.2 Sol, or whichever model you're weighing up, and give it a job from this list.

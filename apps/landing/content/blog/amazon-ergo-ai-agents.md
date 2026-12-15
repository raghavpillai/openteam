---
title: "Amazon Ergo for AI agents: six jobs, and the price of hosting it"
seoTitle: "Amazon Ergo for AI agents: tests, license, hosting cost"
description: Amazon Ergo did all 18 runs of our self-hosted AI agent jobs right. What each job cost next to GPT-6.2 Sol, what the license allows and what hosting takes.
date: 2026-12-01
category: Comparisons
image: /blog/images/amazon-ergo-agent-scorecard.png
imageAlt: A table of six agent jobs run three times each by Amazon Ergo and GPT-6.2 Sol, with average working time and cost; the average job is 4.8 minutes and $0.33 for Ergo, and 75 seconds and $0.18 for GPT-6.2 Sol
related: self-hosted-glm-ai-agents, gpt-6-2-sol-vs-gpt-6-1-sol-ai-agents, ai-agents-local-models
---

**Amazon Ergo got all 18 runs of our agent jobs right in OpenTeam, an open-source app for self-hosted AI agents. On everyday jobs it cost a third less than GPT-6.2 Sol. On hard coding it cost six times as much, because it kept rechecking finished work. The weights are free, but hosting them takes about $35,000 a month in GPUs.**

We build OpenTeam, so weigh our view accordingly. We ran Ergo through hosted endpoints and didn't host it ourselves; the hosting section works from Amazon's files, vLLM's recipe and a published GPU price. Each job ran three times per model, in fresh bots, against a rubric written before the first run.

![A table of six agent jobs run three times each by Amazon Ergo and GPT-6.2 Sol: Ergo averages 4.8 minutes and $0.33 a job, GPT-6.2 Sol 75 seconds and $0.18](/blog/images/amazon-ergo-agent-scorecard.png "Compare the costs row by row. Ergo is cheaper on the first four jobs, slightly dearer on the fifth and six times dearer on the last. Diagram: OpenTeam.")

## What Amazon released

[Amazon Ergo](https://www.aboutamazon.com/amazon-ergo) is an open-weights model built for software engineering and long agent tasks. Amazon's research group published it on December 1 on [Hugging Face](https://huggingface.co/Amazon-FMR/Ergo) and on Amazon Bedrock at the same time.

| | Amazon Ergo |
|---|---|
| Size | 1.1 trillion parameters, 55 billion active per token |
| Context and output | 1M tokens in, 128K out |
| Input | Text only |
| Reasoning | Always on, no effort setting |
| Smallest download | 626 GB (MXFP4) |
| License | Amazon Ergo Open-Weights License, free of charge |
| Price on [Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html) | $1 in, $0.03 cached, $3 out per million tokens |

Amazon's own results are strongest on coding: 74.2% on DeepSWE and 31.5 on FrontierSWE v2. The card is frank about the rest. Ergo "trails the strongest closed models," it says, "so for long-running agentic work we recommend letting the agent test and verify its own changes." Hold on to that sentence, because it describes what we saw.

## How Amazon Ergo handled the AI agent jobs

The six jobs cover what people hand to a bot: a site login with data to collect, research with sources, a dataset to analyse and chart, and a weekday digest set up from one message. The last two are programs, a duration parser and a cron scheduler that survives clock changes. They face 78 and 48 tests the model never sees.

Ergo's files and answers were right in every run. It passed all 378 hidden tests across its three rounds. GPT-6.2 Sol passed them too.

### Everyday jobs: cheaper than Sol

Leave out the cron scheduler, and Ergo averaged $0.11 a job against $0.17 for GPT-6.2 Sol. That's the token price at work. New input costs half as much on Ergo, and cached input and output cost 30% as much.

| | Amazon Ergo | GPT-6.2 Sol |
|---|---|---|
| First five jobs, average | $0.11, 98 s | $0.17, 57 s |
| Hard coding job, average | $1.45, 20.8 min | $0.24, 2.8 min |
| All six, average | $0.33, 4.8 min | $0.18, 75 s |

It wasn't quicker, even though its tokens arrived faster: about 197 a second in our runs, waiting included, against about 61 for GPT-6.2 Sol. Ergo just had more to say.

### Hard coding: Ergo keeps checking

Ergo has no effort setting. Amazon's card says it "always reasons, which helps on hard tasks but uses more output tokens on simple ones." We found the hard task was where the tokens went.

![Paired bars of output tokens per job: Ergo and GPT-6.2 Sol are within a few thousand on research, data and routine jobs, then 39,448 to 6,172 on coding and 295,477 to 11,094 on hard coding](/blog/images/amazon-ergo-output-tokens-per-job.png "Both models passed every hidden test on the last job. Ergo wrote 27 times as much to get there. Diagram: OpenTeam.")

In round one a helper finished the scheduler in about eight minutes, already compared with a brute-force version it had written as a check. Then the bot went over it all again. It added tests until it had 59, and one sweep alone made 874,342 comparisons and found no errors. At 40 minutes, our limit, it was still checking, so we stopped the clock and scored the files. They were perfect, at a cost of $2.74.

Rounds two and three took 7 and 16 minutes, and cost $0.85 and $0.75. The code was right every time. If you give Ergo open-ended coding work, though, tell it when to stop: "run the tests once and report" is a useful sentence.

### Text only: what that means for a bot

Ergo can't read images, and agents meet images more often than you'd think. Two of our jobs showed it.

The first was the login. A bot's browser can be driven by screenshots or by scripts, and the screenshot route is closed to a text-only model. Ergo works from scripts and page text instead, and all three of its CSV files were exact.

The second was the chart. Ergo writes plotting code well and gets the numbers right. A model with vision can also look at the picture before sending it.

If your bots work with screenshots, scanned documents or design files, pick a model with vision.

### How we priced it

Costs for Ergo are our measured tokens at Amazon's $1, $0.03 and $3. Bedrock also lists $1.25 for writing to its prompt cache, which we left out; it would add at most about 8%. On launch day Bedrock was [the only host on OpenRouter](http://web.archive.org/web/20261201192457/https://openrouter.ai/amazon/ergo-1.0). Our requests were spread over several hosts with slightly different prices, and the actual bill came to $6.61 for 18 runs against $6.02 at Amazon's rates. Times depend on the host too, so treat them as a guide.

## What the Amazon Ergo license allows

The short version on the model card: "You can run, fine-tune, modify, and redistribute Ergo, and build it into commercial products, as long as you follow the acceptable use policy." There's no fee.

One clause stops some companies. Under the [license](https://huggingface.co/Amazon-FMR/Ergo/blob/main/LICENSE.md), if you sell access to models as a service and your group's revenue passes $20 million in any 12 months, you need a separate agreement with Amazon first. Running bots for your own household or company isn't that business.

It isn't an OSI-style open-source license, because of those conditions. Amazon calls the model open-weights, and so do we.

## Amazon Ergo hardware requirements

The smallest version is 626 GB. vLLM's [recipe for Ergo](http://web.archive.org/web/20261201191756/https://recipes.vllm.ai/Amazon-FMR/Ergo) starts at four GB300s, or one server with eight H200s or eight B300s.

![Eight GPU boxes, each an H200 with 78 GB of weights and 63 GB left over, above three figures: 626 GB smallest download, 1,128 GB of GPU memory, and $34,982 a month](/blog/images/amazon-ergo-hardware-h200-memory.png "One of the smallest setups in vLLM's recipe. The weights alone take 55% of the memory; the rest is for context and the server itself. Diagram: OpenTeam.")

An H200 has 141 GB of memory, so eight hold 1,128 GB. Split evenly, the weights take 626 ÷ 8 = 78 GB on each card, which leaves 63 GB a card for context and everything else.

Together AI's [price list](http://web.archive.org/web/20261130065015/https://www.together.ai/pricing) had on-demand H200s at $5.99 per GPU-hour at the end of November. Eight cards for a 730-hour month is 8 × $5.99 × 730 = **$34,982**. Its longest reservations are cheaper, at $4.15, which still makes $24,236 a month.

### The break-even point

At Amazon's hosted price our average job cost $0.33. So the rented server pays for itself at $34,982 ÷ $0.335 (the same average before rounding), or about **104,500 jobs a month**. That's 3,400 a day, every day, and it assumes one server could keep up with them.

A household or a small team won't get near that, and it doesn't need to. With OpenTeam, the bots, their files, memory and browser sessions live on your own server whichever model you choose. A hosted model sees only what the bots send it to do their work. If your reason for open weights is privacy, a smaller model at home is the realistic route; our [local models guide](/blog/ai-agents-local-models) shows how, and [the GLM-5.3 math](/blog/self-hosted-glm-ai-agents) covers the same question for another large open model.

## Connect Ergo to your bots

Ergo works in OpenTeam the same way any model does. With an OpenRouter key connected, open **Settings → Model**, choose **Amazon Ergo**, and select **Apply**. OpenTeam sends a short test message, and every bot on the server uses Ergo from its next message.

![OpenTeam's Model settings with OpenRouter connected, the model Amazon Ergo and the reasoning effort Provider default](/blog/images/openteam-settings-amazon-ergo.png "Reasoning effort reads Provider default, because Ergo has no levels to choose from. Captured from our test server. Image: OpenTeam.")

If you do have the GPUs, start vLLM with the tool-calling flags in its Ergo recipe, then add the server as a custom endpoint:

```sh
openteam provider add ergo --name "Ergo on vLLM" \
  --base-url http://your-gpu-server:8000/v1 \
  --api openai-completions --no-auth \
  --model Amazon-FMR/Ergo \
  --context-window 1048576 --max-tokens 131072
```

The [model docs](/docs/configuration/models) explain each option. Leave out `--no-auth` if your server asks for a key, and OpenTeam will prompt you for it.

## Which model should your bots use?

- **Amazon Ergo** suits high volumes of short, text-based jobs: lookups, digests, data cleaning and small scripts. It was right every time, at about 11 cents.
- **GPT-6.2 Sol** suits mixed work, anything with images, and long coding jobs where you want an answer in three minutes. Our [comparison with GPT-6.1 Sol](/blog/gpt-6-2-sol-vs-gpt-6-1-sol-ai-agents) has every run.

You don't have to commit. One setting moves all your bots from one to the other, and their memory and files stay put.

## Frequently asked questions

### Is Amazon Ergo open source?

It's open weights under Amazon's own license. You can download, run, change and redistribute it at no charge, including in commercial products, if you follow the acceptable use policy. Companies that sell model access and pass $20 million in revenue need a separate agreement.

### Can you run Amazon Ergo locally?

Not on a home computer. The smallest version is a 626 GB download, and vLLM's recipe starts at a server with eight H200 GPUs or four GB300s. For a machine at home, look at models under about 40 GB.

### How much does Amazon Ergo cost?

Amazon charges $1 per million input tokens, $0.03 for cached input and $3 for output on Bedrock. In our runs that came to $0.03 for a data job, $0.16 for a browser job and $0.75 to $2.74 for a hard coding job.

### Is Amazon Ergo better than GPT-6.2 Sol?

Both gave right answers on all six jobs, so choose by price and speed. Ergo was cheaper on everyday jobs. GPT-6.2 Sol was faster overall, can read images, and cost a sixth as much on the hard coding job.

### Can Amazon Ergo control a browser?

Yes, through scripts and page text. It can't work from screenshots, because it doesn't accept images. In our login job it brought back an exact file in all three rounds.

### Does Amazon keep what I send to Ergo?

Amazon's card says that on Bedrock it doesn't store prompts or outputs or train on them. If you reach Ergo through another host, that host's policy applies instead.

## Try OpenTeam

Set up a server with the [quickstart](/docs/getting-started/quickstart), then give Ergo and one other model the same small job. The bill for that test is a few cents each, and it tells you more than our table can.

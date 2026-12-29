---
title: "Qwen4-35B-A3B for self-hosted AI agents: memory, setup, results"
seoTitle: "Qwen4-35B-A3B for AI agents: requirements, setup, tests"
description: Qwen4-35B-A3B runs self-hosted AI agents on a 64 GB machine. The memory math, Ollama, vLLM and LM Studio setup, and how it handled six agent jobs.
date: 2026-12-04
category: Guides
image: /blog/images/qwen4-35b-a3b-agent-memory.png
imageAlt: Stacked bars of the memory needed to run Qwen4-35B-A3B with a 256K context and an OpenTeam server, 46.6 GB with the 4-bit file, 60.8 GB with the 6-bit file and 68.9 GB with the 8-bit file, against 48, 64 and 96 GB machines
related: ai-agents-local-models, amazon-ergo-ai-agents, self-host-ai-agents
---

**Qwen4-35B-A3B can run self-hosted AI agents on a 64 GB machine: the 4-bit file, a 256K context and an OpenTeam server together need about 47 GB. Through a hosted endpoint it handled all six of our agent jobs, at under 2 cents a run on average.**

We build OpenTeam, and the tests here are our own. **They were hosted, not local.** We reached the model through OpenRouter, so the results below tell you about the model, and nothing here measures how fast it runs on your machine. The memory figures come from the published files and the model's configuration.

![Stacked bars of the memory needed to run Qwen4-35B-A3B with a 256K context and an OpenTeam server: 46.6 GB with the 4-bit file, 60.8 GB with the 6-bit file and 68.9 GB with the 8-bit file](/blog/images/qwen4-35b-a3b-agent-memory.png "On a 48 GB machine the 4-bit setup leaves under 2 GB for everything else. Computed from file sizes and the model's configuration. Diagram: OpenTeam.")

## Qwen4-35B-A3B system requirements

Start with the file, since the whole model has to sit somewhere. These sizes come from each repository's own file list, in decimal gigabytes. Memory is sold in binary gigabytes, which are 7% larger, so the third column converts them.

| Version | Download | In memory | Runs in |
|---|---|---|---|
| 4-bit GGUF (Q4_K_M) | [36.1 GB](https://huggingface.co/lmstudio-community/Qwen4-35B-A3B-GGUF) | 33.6 GB | LM Studio, llama.cpp |
| Ollama's `qwen4:35b-a3b` | [about 37 GB](https://ollama.com/library/qwen4/tags) | about 34 GB | Ollama |
| 6-bit GGUF (Q6_K) | 51.3 GB | 47.8 GB | LM Studio, llama.cpp |
| 8-bit GGUF (Q8_0) | 60.0 GB | 55.9 GB | LM Studio, llama.cpp |
| Official FP8 | [60.2 GB](https://huggingface.co/Qwen/Qwen4-35B-A3B-FP8) | 56.1 GB | vLLM, SGLang |
| Official BF16 | [113.6 GB](https://huggingface.co/Qwen/Qwen4-35B-A3B) | 105.8 GB | vLLM, SGLang |

Next, the context. Only 10 of the model's 40 layers keep a cache that grows with the conversation. By its [configuration](https://huggingface.co/Qwen/Qwen4-35B-A3B/blob/main/config.json), each of those stores two heads of 256 keys and two of 256 values per token. At 16-bit that's 10 × 2 × 256 × 2 × 2 bytes, or 20,480 bytes a token. A 64K window costs 1.25 GB and a 256K window 5 GB. The model's optional speed-up layer and its attention index add a little more, so leave some slack.

That's small for a window this long, and it matters for agents. A new OpenTeam chat starts at about 23,000 tokens of instructions and tools. In our runs the longest request reached 225,145 tokens, on a coding job that ran for 20 minutes. So 64K covers ordinary chores, and 256K is the setting for long ones.

Last, add OpenTeam itself. Our docs [recommend 8 GB](/docs/getting-started/installation) for the server, its database and the bots' computer.

- **48 GB machine:** the 4-bit file, a 64K window and OpenTeam come to 42.9 GB. It's tight: your system gets about 5 GB. A Mac also keeps some memory back from the graphics side; our 24 GB Mac [gave Ollama 17.8 GB](/blog/ai-agents-local-models), about three quarters.
- **64 GB machine:** the 4-bit file, a 256K window and OpenTeam come to 46.6 GB, with room for the system.
- **96 GB machine:** the 8-bit file fits with the same window.
- **Two machines:** put the model on one and OpenTeam on the other, and the model box needs about 39 GB for the 4-bit file with a 256K window.

On a PC with a separate graphics card, the same total is split between video memory and system RAM, and speed depends on how much lands on the card. vLLM's [Qwen4 recipe](http://web.archive.org/web/20261204111603/https://recipes.vllm.ai/Qwen/Qwen4-35B-A3B) puts 39.7 GB of the FP8 version on the GPU and another 20.5 GB in system memory, and says an H100 fits it.

## What the model is

Alibaba's Qwen team published [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) under the Apache 2.0 license. It has 35 billion parameters and uses about 3 billion of them for each token, which is why it can be quick on modest hardware. It reads images as well as text, and takes up to 1,048,576 tokens of context.

One part is unusual. The model also carries a 20-billion-parameter table of word-pair and word-triple embeddings, and each token reads only [16 rows of it](https://huggingface.co/blog/qwen4). The table needs space but very little computing, so it can live in slower memory. That explains the odd split in vLLM's recipe.

Thinking has four settings: `xhigh`, `high`, `low` and `off`, with `high` as the default. The model card has a warning for anyone running agents: "lower reasoning effort does not always reduce overall task completion time." A hasty model makes mistakes and has to go round again.

## Connect Qwen4 to your bots

![A box for the OpenTeam server with its bots, routines, conversation summaries and one model setting, and arrows to four places Qwen4 can run: Ollama, LM Studio, vLLM and a hosted endpoint](/blog/images/qwen4-openteam-model-endpoints.png "Whichever you pick, it's one choice in Settings. Diagram: OpenTeam.")

Our guide to [running agents on local models](/blog/ai-agents-local-models) covers each server step by step, including how Docker reaches a model on the same machine. Here's what changes for Qwen4.

### Ollama

Update Ollama first. Support arrived in [version 0.40.21](https://github.com/ollama/ollama/releases/tag/v0.40.21), released the same day as the model. Pull it, then make a variant with a longer context:

```sh
ollama pull qwen4:35b-a3b
printf 'FROM qwen4:35b-a3b\nPARAMETER num_ctx 262144\n' > Modelfile
ollama create qwen4-agent -f Modelfile
```

### LM Studio

Download a file from the `lmstudio-community` repository above, and load it with the same window:

```sh
lms load <model-key> --context-length 262144
lms server start
```

### vLLM

Use the image and flags from the [vLLM recipe](http://web.archive.org/web/20261204111603/https://recipes.vllm.ai/Qwen/Qwen4-35B-A3B), which at release needed its own `vllm/vllm-openai:qwen4` image. Two flags matter for agents, because without them the model can't call tools: `--enable-auto-tool-choice` and `--tool-call-parser qwen4`.

### Add it to OpenTeam

On the machine that runs OpenTeam, register the endpoint. This one is for Ollama; LM Studio uses port `1234` and vLLM `8000`.

```sh
openteam provider add qwen4 --name "Qwen4 at home" \
  --base-url http://host.docker.internal:11434/v1 \
  --api openai-completions --no-auth \
  --model qwen4-agent:latest \
  --context-window 262144 --max-tokens 65536
```

The two limits come from our runs. Qwen4 thinks at length before hard work: its longest single answer was 58,001 tokens, thinking included, and six answers on the hard coding job passed 16,384, which is what OpenTeam assumes if you don't say. If you run a 64K window, put `65536` in both the model server and `--context-window`, and lower `--max-tokens` to `16384`.

Then open **Settings → Model**, choose the new provider and model, and select **Apply**. A custom endpoint shows its effort as **Off**, which means OpenTeam sends no setting and Qwen4 uses its own default, `high`. That's the level we tested.

### A hosted endpoint

Add an [OpenRouter](https://openrouter.ai/qwen/qwen4-35b-a3b) key in **Settings → Model** and choose **Qwen4 35B A3B**, or `qwen/qwen4-35b-a3b` from the command line. It's the quickest way to see whether the model suits your work before you buy memory for it.

![OpenTeam's Model settings with OpenRouter connected, the model Qwen4 35B A3B and reasoning effort on High](/blog/images/openteam-settings-qwen4-35b-a3b.png "The hosted setup we tested. Through OpenRouter the effort levels are offered, and High is the model's own default. Captured from our test server. Image: OpenTeam.")

## How Qwen4-35B-A3B did on six agent jobs

We gave fresh bots six jobs, three times each: log in to a site and collect quotes, look up three software releases, analyse a dataset, set up a daily digest, and write two small programs from specs. The programs were checked with 78 and 48 tests the model never saw. Costs use $0.06 per million tokens in, $0.003 cached and $0.36 out, the price most of [its hosts on OpenRouter](https://openrouter.ai/qwen/qwen4-35b-a3b) charge. That came within 2% of our bill.

**It's good at ordinary agent work.** Login, research, the dataset and the first coding job came out right in all three runs. That includes driving a browser, reading release pages and drawing a correct chart, for between 0.2 and 3 cents a run.

**It can take on longer work too.** It wrote a cron scheduler that passed all 48 hidden tests, in 10 to 20 minutes. Long jobs like that are where the extra thinking goes, so the table below helps you plan for them.

**It sets up its own schedules.** One message was enough for a weekday news digest with sources, saved as a routine.

![The OpenTeam desktop app with a bot called Juniper that has written a duration parser: 28 tests pass, and it explains that one of its own tests was wrong and was corrected](/blog/images/openteam-qwen4-coding-task.png "Qwen4 on the first coding job. Near the end it says one of its own tests was wrong, so it fixed the test and left the code alone. We renamed the bot for the picture. Image: OpenTeam.")

For scale, [GPT-6.2 Sol](/blog/gpt-6-2-sol-vs-gpt-6-1-sol-ai-agents) cost $0.18 a run on the same jobs, about eleven times Qwen4's 1.6 cents.

## What to expect on your own hardware

A hosted result doesn't transfer perfectly, but this one is closer than most. OpenRouter lists both hosts that served our runs, Makora and DeepInfra, at 4-bit precision, so the results already include some compression. Your 4-bit file is packed differently, and results can shift a little either way.

Speed will differ more. Output tokens are the part you can plan for, because the model writes about the same amount wherever it runs. We averaged three runs of each job and divided by two writing speeds. Pick the one nearest your machine, or scale it.

| Job | Output tokens, average | At 30 tokens/s | At 60 tokens/s |
|---|---|---|---|
| Routine, plus a test run | 2,581 | 1.4 min | 43 s |
| Data job and chart | 3,629 | 2.0 min | 1.0 min |
| Research with sources | 4,339 | 2.4 min | 1.2 min |
| Coding | 15,413 | 8.6 min | 4.3 min |
| Log in and collect | 27,710 | 15.4 min | 7.7 min |
| Hard coding | 102,282 | 57 min | 28 min |

Those are writing times only. Your machine also has to read each prompt, and the first request of a new chat is about 23,000 tokens long. After that, the model server reuses what it has already read.

The table suggests how to share the work out. Give a home model the jobs at the top: digests, lookups, small scripts and data cleaning. They run on a schedule, nobody is waiting, and there's no bill per token. Keep long builds for a machine with a fast GPU or a hosted model.

## Frequently asked questions

### Can Qwen4-35B-A3B run on 32 GB of memory?

Not fully in memory. The 4-bit file takes 33.6 GB before any context, so some of it would have to stay on disk. On a Mac, oMLX can keep the embedding table on the SSD, according to [Hugging Face's launch notes](https://huggingface.co/blog/qwen4). For agents, plan on 64 GB.

### How much VRAM does Qwen4-35B-A3B need?

vLLM's recipe keeps 39.7 GB of the FP8 version on the GPU, with another 20.5 GB in system memory. Add up to 5 GB for a 256K context at 16-bit. Smaller cards can share a GGUF file with system RAM, more slowly.

### Does Qwen4 work with Ollama?

Yes. The library lists `qwen4:35b-a3b` with tool calling, vision and thinking, and tool calling is what agents depend on. Set the context yourself, since Ollama's default can be far smaller than an agent's first request.

### Is Qwen4-35B-A3B good at tool calling?

In our 18 hosted runs it made 332 tool calls, across a browser, a shell, files and schedules. It used them to finish every one of our six jobs.

### Should I turn thinking off to make it faster?

We'd leave it on. Qwen's own model card says less reasoning doesn't always shorten an agent's job, because mistakes cost extra turns. We tested only the default, high.

### Can I use Qwen4 commercially?

Yes. The weights are under Apache 2.0, which allows commercial use and modification.

## Try OpenTeam

Get the server running with the [quickstart](/docs/getting-started/quickstart), add your Qwen4 endpoint, and start a bot on one of the short jobs at the top of the table.

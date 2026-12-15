---
title: "Self-hosted Claude Managed Agents vs OpenTeam: what runs where"
seoTitle: "Self-hosted Claude Managed Agents vs OpenTeam, compared"
description: Self-hosted Claude Managed Agents puts Anthropic's agent service on your servers, minus the model. How the private beta differs from OpenTeam's bots.
date: 2026-11-12
category: Comparisons
image: /blog/images/self-hosted-managed-agents-who-runs-each-part.png
imageAlt: A table of who runs the agent loop, shell and files, history, credentials, schedules and model in hosted Claude Managed Agents, the own-sandboxes option, the self-hosted service and OpenTeam
related: self-host-ai-agents, n8n-vs-openteam, ai-agents-local-models
---

**Self-hosted Claude Managed Agents is Anthropic's agent service running on your own infrastructure, with the model still served by a provider. It's a private beta for developers. OpenTeam gives you self-hosted AI agents that are already built: a team of bots with their own computer, plus desktop and iPhone apps.**

OpenTeam is ours, so read this comparison with that in mind. We don't have access to Anthropic's beta and haven't run it. Everything about it here comes from the [announcement](https://claude.com/resources/articles/self-hosted-claude-managed-agents), the [documentation](https://platform.claude.com/docs/en/managed-agents/self-hosted) and the [license](https://www.anthropic.com/legal/self-hosted-managed-agents-license), as published on November 12, 2026.

Both products are called self-hosted, and they solve different problems. One is a server your developers program against. The other is an app you install and message.

![A table of who runs each part: hosted Managed Agents runs everything at Anthropic, the own-sandboxes option moves only shell and files to you, self-hosted Managed Agents moves everything but the model, and OpenTeam runs everything on your machine with a provider or your own model server](/blog/images/self-hosted-managed-agents-who-runs-each-part.png "Read across a row to see who runs that part. Diagram: OpenTeam.")

## What self-hosted Claude Managed Agents covers

Anthropic has offered Managed Agents as a hosted service for a while. You define an agent, start a session, and Anthropic runs the loop that calls Claude and its tools. Teams could already move the command-running part onto their own machines with [self-hosted sandboxes](https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes).

The new option moves the rest. In Anthropic's words, "every part of the service runs in your own cloud or on-premise, including the harness, sandboxes, credentials, and session history."

![Anthropic's table of hosting options: cloud sandboxes run everything at Anthropic, self-hosted sandboxes put the sandboxes with you, and self-hosted Managed Agents puts sandboxes and service with you and the model at Anthropic or a provider you choose](/blog/images/anthropic-docs-managed-agents-hosting-options.png "Anthropic's own version of the split. Screenshot: Self-hosted Managed Agents overview, Claude Platform Docs.")

The model is the exception. Your server sends each model call to Anthropic, or to Claude on Amazon Bedrock, Google's Agent Platform or Microsoft Foundry, or through your own gateway. So "self-hosted" here means the service around Claude, and Claude itself stays with a provider.

You operate three things: the server, a PostgreSQL database and the workers that run shell and file tools. Your own applications talk to the server through Anthropic's SDK or its `ant` command line.

## Two meanings of self-hosted

The clearest way to see the difference is to ask what you have once the install finishes. With Anthropic's server you have an API, ready for someone to build on. With OpenTeam you have a chat with your first bot.

| | Self-hosted Claude Managed Agents | OpenTeam |
|---|---|---|
| What you get | A server and API for building agents | A team of bots, with apps |
| Who it's for | Developers and platform teams | Anyone who can run Docker |
| Status | Private beta, by request | Released, free to download |
| How you use it | Your code, the `ant` CLI or a web console | Desktop and iPhone apps |
| Where commands run | Workers you deploy | A Linux computer that's included |
| Built-in tools | [Shell, files, web search and fetch](https://platform.claude.com/docs/en/managed-agents/tools) | Shell, files and a browser on a screen you can watch and control |
| Recurring work | Your own scheduler | Routines, on a schedule or when an email arrives |
| Models | Claude, through five kinds of provider | Claude, GPT, OpenRouter models or your own model server |
| Access | People in your identity provider, and API keys for your apps | One account, on all your devices |
| License | Anthropic's binary license | GPL-3.0, source on [GitHub](https://github.com/raghavpillai/openteam) |

Here's the same step in each: making a new agent. On the left is the file from Anthropic's [quickstart](https://platform.claude.com/docs/en/managed-agents/self-hosted/quickstart). On the right is the dialog you fill in with OpenTeam.

![On the left, the quickstart-agent.md file from Anthropic's quickstart with a name, model and toolset, and the ant apply command; on the right, OpenTeam's Create New Bot dialog with a name field, robot faces and colors](/blog/images/managed-agents-file-vs-openteam-new-bot.png "A file and a command for developers, or a name and a face. Left: text from Anthropic's quickstart. Image: OpenTeam.")

The file suits a product team. It can live in a repository, go through review and be deployed like any other code. The dialog suits someone who wants an assistant this morning.

## What leaves your network

Self-hosting moves storage and execution to your side. Text still travels to the model on every turn, and that's true of both products when you use a hosted model.

![Two data-flow columns: in self-hosted Managed Agents your application talks to the server, which uses PostgreSQL and workers and sends the conversation and tool results to Claude; in OpenTeam the desktop and iPhone apps talk to the server and worker, which use PostgreSQL and the bot computer and send messages, file contents and tool results to the model you connect](/blog/images/self-hosted-managed-agents-openteam-data-flow.png "One task, followed from the person to the model and back. Diagram: OpenTeam.")

Anthropic's [data page](https://platform.claude.com/docs/en/managed-agents/self-hosted-data-and-access) is specific about this. Each model call carries "the conversation so far, including prompts, tool inputs, and tool results." Calls to the Claude API also carry the IDs of the session, its agent and its environment, and no setting turns those off. Use another provider and your server doesn't connect to Anthropic at all. Anthropic says it "has no remote access to the server or its log."

OpenTeam's [privacy page](/docs/configuration/privacy) draws the same kind of line. Your server stores conversations, files, memory and most settings. Your model provider receives what a bot needs for each task, and connected services see the requests bots make. Apple delivers iPhone alerts, so it sees a short preview of each.

The last hop is where the two part ways. OpenTeam can point at a [model server you run](/docs/configuration/models), such as Ollama, and then model requests stay on your hardware too. We cover the setup in [AI agents with local models](/blog/ai-agents-local-models).

## Who can get in, and what you need

Access to the beta starts with a conversation. Anthropic's docs say to "contact your Anthropic account team," who give you the release archive.

After that, there are two ways to run it. The quickstart uses Docker Compose on one machine, and Anthropic labels it "for development, not for production." For production it recommends two Helm charts on [Kubernetes](https://platform.claude.com/docs/en/managed-agents/self-hosted/kubernetes).

| | Managed Agents, trial | Managed Agents, production | OpenTeam |
|---|---|---|---|
| Get the software | Account team | Account team | One install command |
| Runs on | Docker Compose, 2 CPUs or more | Kubernetes 1.30 or later, with gVisor nodes | Docker Compose, ideally 8 GB of memory |
| Database | Included | Your PostgreSQL 16 or later | Included |
| Model access | A Claude API key | Any supported provider | A subscription, an API key or a local model |
| Also needed | `openssl`, the `ant` CLI | Cluster-admin rights, a network plugin that enforces NetworkPolicy, an image registry | The desktop app |
| Updates | You install each release | You install each release | `openteam update`, or from the app |

On a machine with Docker, OpenTeam installs with `curl -fsSL https://openteam.so/install | sh`. The app then walks you through connecting a model and creating your first bot. The [quickstart](/docs/getting-started/quickstart) has the full steps, and [how to self-host AI agents](/blog/self-host-ai-agents) helps you pick a machine.

## What's different from Anthropic's hosted service

Teams moving over from the hosted version should read one page first: [Differences from the hosted service](https://platform.claude.com/docs/en/managed-agents/self-hosted/differences). We counted the rows in its three tables [as the page stood on launch day](https://web.archive.org/web/20261112171304/https://platform.claude.com/docs/en/managed-agents/self-hosted/differences); Anthropic updates it as the beta changes.

![A bar chart of rows in Anthropic's differences page: 4 features only on your own server, 7 not available and 14 that behave differently](/blog/images/self-hosted-managed-agents-differences-count.png "Twenty-five differences, in three groups. Data: our count from Anthropic's docs on November 12. Diagram: OpenTeam.")

Four things exist only on your server: a choice of inference provider, single sign-on, your own secret manager and signed agent identity. Alongside keeping the history yourself, those are the reasons a platform team would want it.

Seven hosted features aren't there. Two matter for everyday automation. Scheduled deployments are missing, so you start sessions from "your own scheduler, such as a cron job." The prebuilt Word, PDF, PowerPoint and Excel skills are missing too, though you can upload them yourself from Anthropic's repository.

Of the 14 that behave differently, the ones you'd meet first are allowlists. Your server connects only to the MCP servers and Git hosts you name in its settings, and web search and fetch stay off until you turn them on.

In OpenTeam, the everyday parts come ready. [Routines](/docs/usage/routines) run on a schedule or when an email arrives. [Plugins](/docs/usage/plugins) for Gmail, GitHub, Slack, Notion and others are in a marketplace inside the app. Bots make files on their own computer and attach them to the chat.

## Claude Managed Agents pricing, hosted and self-hosted

Anthropic hasn't published a price for the self-hosted version. Its [pricing page](https://platform.claude.com/docs/en/about-claude/pricing) says to contact your account team. The license calls itself royalty-free, but that covers the right to run the software, so we wouldn't read it as a price.

For scale, hosted Managed Agents bills model tokens at the usual API rates plus $0.08 for each hour a session is running. An agent that works for two hours every weekday would add about $3.50 a month in session time: 2 × 22 × $0.08. The tokens come on top.

OpenTeam has no fee. You pay for the machine it runs on and the model you connect. A computer you already own adds only electricity, and a cloud VM with 8 GB of memory is listed at [$48 a month at DigitalOcean](https://www.digitalocean.com/pricing/droplets).

## An API to build on, or agents to use?

**For agents you can use yourself, choose OpenTeam.** You get bots that browse, work in a terminal, handle files and run on a schedule, with apps for the desk and the phone. It runs on one machine, works with the model you prefer and keeps your chats and files there.

**Self-hosted Managed Agents fits teams building agents into their own products** that need Anthropic's API on their own infrastructure.

They can sit side by side. A company might build its customer-facing agent on Anthropic's server while the people there use OpenTeam for research, inboxes and weekly reports. Our [n8n comparison](/blog/n8n-vs-openteam) draws a similar line between building automations and handing work over.

## FAQ

### Can you self-host Claude?

No. The self-hosted release covers the agent service around the model: the loop, the storage, the credentials and the workers. Claude runs at Anthropic, Amazon Bedrock, Google Cloud or Microsoft Foundry.

### What's the difference between self-hosted sandboxes and self-hosted Managed Agents?

With self-hosted sandboxes, your machines run the agent's commands while Anthropic runs the service and keeps the session history. With self-hosted Managed Agents, you run the service and store the history as well.

### How do I get access to the private beta?

Contact your Anthropic account team. They provide the release archive that the quickstart starts from. The documentation is public, so you can read all of it before you ask.

### Is there an open-source alternative to Claude Managed Agents?

It depends on the job. If you want finished agents that run on your own server, OpenTeam is open source under GPL-3.0. If you want an API for building agents into a product, look for an agent framework instead.

### Can OpenTeam use Claude?

Yes. Connect an Anthropic API key, or reach Claude through OpenRouter, in **Settings → Model**. All your bots use the model you pick there, and you can switch it at any time.

### Does self-hosting keep my data away from the model provider?

Not by itself. With a hosted model, the provider receives each conversation and its tool results. OpenTeam can use a model server on your own hardware, which keeps those requests local.

## Try OpenTeam

If you want working bots rather than a server to build on, install OpenTeam on any machine with Docker. The [quickstart](/docs/getting-started/quickstart) takes you from the install command to your first bot's reply. It's free and open source.

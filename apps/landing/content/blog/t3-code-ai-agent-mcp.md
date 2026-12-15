---
title: "Run your coding agents from chat with T3 Code"
seoTitle: "T3 Code MCP: run your coding agents from chat or phone"
description: "Connect the T3 Code MCP server to an OpenTeam bot, then start, check and stop coding threads from chat. Six requests timed and five access levels tested."
date: 2026-11-22
updated: 2026-12-14
category: Guides
image: /blog/images/t3-code-mcp-request-times.png
imageAlt: A chart of six chat requests to T3 Code with median times from 9 to 90 seconds, the number of T3 calls each took, and the result
related: x-twitter-ai-agent-research, how-ai-agents-talk-to-each-other, tailscale-https-self-hosted-ai-agents
---

**The T3 Code MCP server lets another app start and follow coding threads in your T3 Code install. Connect it to OpenTeam, an open-source app for self-hosted AI agents. A bot can then hand a bug to Codex or Claude Code, wait for the tests, and report back on your Mac or iPhone.**

[T3 Code](https://github.com/pingdotgg/t3code) is an open-source project that runs coding agents on your own computer. It's separate from OpenTeam, which we build, so weigh our view accordingly. For this post we connected a bot to a fresh T3 Code install with two small demo repositories, sent it six everyday requests, and repeated the set three times.

| What we asked | What came back | Seconds, median (range) | T3 calls |
|---|---|---|---|
| "What's running in T3 Code right now?" | The one running thread, with a link | 11 (10 to 53) | 1 to 3 |
| "Which T3 thread is waiting on me, and what does it need?" | The thread, and the exact command awaiting approval | 14 (9 to 15) | 1 to 4 |
| "Summarize what the two decimals thread changed." | The change, the test result and the commit | 9 (9 to 24) | 1 to 3 |
| "Splitting $100.00 between three people loses a cent. Fix it in a new worktree and run the tests." | Fixed, with a new test; 3 of 3 tests passing | 90 (78 to 108) | 8 to 9 |
| "Commit that and push the branch." | Branch pushed, commit confirmed on the remote | 52 (45 to 71) | 4 |
| "Stop the HTML validator thread." | Stopped, then checked | 16 (12 to 16) | 3 |

All 18 answers matched what we found in T3 Code and in Git afterwards. The `main` branch never moved. On GPT-6.2 Sol at medium reasoning, the bot's own model cost $2.38 for all three rounds, or about 13 cents a request.

![A chart of the six requests. Status questions and stopping a thread take 9 to 16 seconds, the commit and push takes 52, and the bug fix takes 90](/blog/images/t3-code-mcp-request-times.png "The teal bars include the coding agent's own work; the gray ones are the bot reading or stopping threads. Source: our test runs. Diagram: OpenTeam.")

## Why put a bot in front of your coding agents

T3 Code already has a good desktop app, and [its own phone apps](https://github.com/pingdotgg/t3code/blob/main/docs/user/install.md#mobile-app). You still have to open it, find the thread and read it. A bot does that part, and it can combine the answer with everything else it handles for you.

A customer's bug report arrives by email, for example, and you ask the bot to turn it into a T3 thread. You're out, so you ask which threads need you. Or you want one message at 5 PM that says what finished, which a [routine](/docs/usage/routines) can send.

![A diagram. The OpenTeam app talks to a bot on your server, and the bot talks to T3 Code on your computer, which runs Claude Code, Codex or OpenCode. A second computer is linked inside T3 Code](/blog/images/t3-code-openteam-how-it-fits.png "The bot never signs in to Claude or Codex. Those sign-ins stay in T3 Code. Diagram: OpenTeam.")

The bot writes the brief and T3 Code's agent writes the code. Your repositories and coding subscriptions stay where they are. What the bot reads, such as thread messages and test output, goes to the model you chose for OpenTeam.

## Choose an access level first

When you connect, T3 Code asks what the new app may do. There are five levels, and the choice covers every project in that install. We connected a small test client at each level and tried the same calls.

![A grid of five access levels against five actions. Read only can read. Supervised, Auto-accept edits and Auto can each start threads up to their own level. Only Full access can start a Full access thread or change projects](/blog/images/t3-code-access-levels.png "T3 Code enforces this itself, so a bot can't start a thread with more freedom than you granted. Source: our calls to T3 Code 0.1.11. Diagram: OpenTeam.")

- **Read only** suits a bot that answers "what's going on?" It sees projects and threads. Every attempt to start one was refused.
- **Supervised** starts threads that stop and ask before they run commands or change files.
- **Auto-accept edits** lets the agent edit files, and asks about other actions.
- **Auto** passes routine actions through the coding agent's own automatic review. Agents without that feature [fall back to asking](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md).
- **Full access** runs without prompts. It's also the only level that could change project settings.

A bot below Full access can't message a Full access thread either. We tried with the three middle levels, and T3 Code refused each time.

Start with Supervised or Auto on a real codebase. Keep Full access for throwaway projects. Our six-request test used Full access, because both repositories were toys.

## Connect the T3 Code MCP server to OpenTeam

You need a running [OpenTeam server](/docs/getting-started/installation), and T3 Code with a coding agent signed in and a project added.

1. In T3 Code, press `Cmd+K` (`Ctrl+K` on Linux and Windows) and choose **Use T3 Code in another app (MCP)**, then **Something else…**. Copy the MCP URL, which ends in `/mcp`.
2. In OpenTeam, open the Marketplace, pick **T3 Code**, and choose **Add**.
3. Paste the URL and choose **Validate URL and connect**, then **Continue to browser**.
4. T3 Code opens its own approval page. Choose the access level and approve. If the page asks for a code, paste the one from step 1's window. It works once and lasts five minutes.
5. If your OpenTeam address starts with `http://`, copy the address your browser lands on, paste it into OpenTeam, and choose **Complete sign-in**.

The plugin page then says **Connected**. Ours listed 59 tools and three skills, and there was no API key to create.

![T3 Code's Connect OpenTeam page, with a sign-in code box and five choices: Read only, Supervised, Auto-accept edits, Auto and Full access](/blog/images/t3-code-connect-openteam-approval.png "This page belongs to T3 Code, so you can see what you're granting before you approve. Screenshot: agent sign-in, T3 Code.")

**The address matters.** OpenTeam's server has to reach T3 Code, and `localhost` inside a Docker container isn't your computer. T3 Code also [needs HTTPS or localhost](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) to finish this kind of sign-in. Use T3 Connect, T3's own remote access, or put T3 Code on [Tailscale with HTTPS](/blog/tailscale-https-self-hosted-ai-agents).

The sign-in lasts 30 days. To end it sooner, open **Settings → Sharing & access** in T3 Code and revoke it there. Removing the plugin from OpenTeam doesn't cancel the grant.

## Give the bot your defaults once

T3 threads need a project, a starting branch and a coding agent. Tell the bot your usual answers, and [it remembers them](/blog/ai-agent-memory):

> When I ask for T3 Code work, branch from origin/main and use Claude Code.

In a trial without that message, the bot stopped to ask which branch to start from. With it, all three rounds went straight to a new worktree. (Ours named OpenCode, the agent on the demo machine.)

Then describe the problem and how you'll know it's fixed. "Fix it in a new worktree and run the tests" gave the agent a finish line. The answer came back with the three amounts, $33.34, $33.33 and $33.33, the test count, and a note that nothing was committed yet.

![A chat. The person asks for the split-bill fix, and the bot reports a new worktree, the corrected amounts and passing tests. Asked to commit and push, it names the commit and the branch](/blog/images/coding-agent-fix-from-chat.png "The fix stayed uncommitted until we asked for a commit. Demo repository. Image: OpenTeam.")

Follow-ups go to the same thread, so the agent keeps its context. You can keep chatting about something else while it works, because the bot hands the waiting to [a helper](/blog/how-ai-agents-talk-to-each-other) and reports when the thread is done.

Want a pull request? Ask the bot to have the thread open one. T3 Code lists its pull request, CI and issue tools to outside apps, but the ones we called answered that they work only inside a T3 thread. The agent in the thread is the one to ask. We stopped at the push, because our demo repository isn't on GitHub.

## Approvals stay in T3 Code

A Supervised thread pauses before it runs a command. The bot can tell you which thread is waiting and what it wants to run, and it links to the thread. You press the button in T3 Code, on your computer or in its phone app.

![A T3 Code thread showing the command npm install --save-dev html-validate, marked Waiting for approval, with Decline and Approve](/blog/images/t3-code-thread-waiting-for-approval.png "The bot reported this exact command in all three rounds. Demo repository. Screenshot: T3 Code.")

Ask "which thread is waiting on me?" rather than "what's running?" T3 Code counts a paused thread as running, and the direct question found it every time.

This split keeps one person in charge of commands. The bot can read, brief, follow up and stop, and the permission to run something comes from you.

## Manage multiple coding agents on several computers

**Updated December 14, 2026:** One T3 Code connection now reaches every computer you've linked in T3 Code. You no longer need to add the plugin once per machine.

Update T3 Code on both computers first. On the one connected to OpenTeam, go to **Settings → Environments → Linked environments** and choose **Link**. Each link has [its own access level and runs one way](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#link-another-environment), so a work laptop can be read only while a home server takes jobs.

OpenTeam picks up the linking tools within a few minutes, without a new sign-in. Then name the machine in your request: "start this on the home server." If that computer is asleep, work on the others continues. This section follows T3's and our plugin's guides; our timed test used one computer.

## Four ways to run coding agents from your phone

| | Where the code runs | Coding agents | Does your computer stay on? |
|---|---|---|---|
| OpenTeam with T3 Code | Your own computers | Claude Code, Codex, OpenCode and [others T3 Code supports](https://github.com/pingdotgg/t3code) | Yes |
| [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) | Your own computer | Claude Code | Yes |
| [Codex cloud](https://learn.chatgpt.com/docs/cloud) | OpenAI's cloud | Codex | No |
| [Cursor cloud agents](https://docs.grok.com/build/agents-window/cloud-agent), now called Grok Build | The vendor's cloud | Its own agent | No |

Codex can also be [steered from the ChatGPT app](https://learn.chatgpt.com/docs/remote-connections) while it runs on your own Mac or Windows PC. We read each vendor's documentation for this table and ran only the first row.

**Choose OpenTeam with T3 Code** if you use more than one coding agent, want the work on your own machines, and like having one chat for code and everything else. Remote Control fits people who live in Claude Code. The two cloud services fit repositories that can be cloned and tested away from your desk.

## Frequently asked questions

### Does T3 Code have an MCP server?

Yes. It's built in and serves your threads at an address ending in `/mcp`. Any MCP client that supports remote servers with OAuth sign-in can use it. Version 0.1.11 showed outside apps 59 tools: 17 for threads, 6 for projects, 6 for the machine and its worktrees, 4 for scheduled tasks, 18 for pull requests and CI, and 8 for issues.

### Can I control Claude Code and Codex from one chat?

Yes. T3 Code runs both, and the bot picks the one you name. Each uses the sign-in you already have on that computer, so there's nothing to enter in OpenTeam.

### Can a bot merge code without asking me?

It does what you ask and what the access level allows. In our test the fix stayed uncommitted until we said "commit that and push the branch." Branch protection on your Git host is the firm rule, so turn it on for `main`.

### What happens to a thread if I close the app?

It keeps going. Threads run on the computer that hosts T3 Code, so that machine has to stay awake and online. You can close OpenTeam or put your phone away and read the result later.

### Is T3 Code free?

T3 Code is free and [open source under the MIT license](https://github.com/pingdotgg/t3code). You pay for the coding agents you sign in to. OpenTeam is free too, and you bring a model for its bots.

## Try OpenTeam

OpenTeam is free and open source. Install it with `curl -fsSL https://openteam.so/install | sh`, connect T3 Code with Read only access, and ask "which thread is waiting on me?" Raise the level once you like the answers.

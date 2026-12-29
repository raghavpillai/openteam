---
title: How a scheduled AI agent survives an outage
seoTitle: "Scheduled AI agent: surviving crashes, retries and outages"
description: A scheduled AI agent has to survive crashes, missed starts and retries. Eight design steps from a cron job to OpenTeam's routines, with a simulation.
date: 2026-11-23
category: Engineering
image: /blog/images/scheduled-agent-design-ladder.png
imageAlt: "Eight design steps from a cron line to OpenTeam's routines, above a table: with the server down at 9:00, v0 never runs and the final design makes one late run; simulated wrong runs fall from 41.6 to 5.9 per 1,000"
related: ai-agent-price-tracker, home-assistant-ai-agent, how-ai-agents-talk-to-each-other
---

**A scheduled AI agent survives an outage when its schedule, its claim on each run and its history live in a database, and when it retries only work that hasn't touched anything yet. That's how routines run in OpenTeam, our open-source app for self-hosted AI agents. A cron job gives you none of it.**

We build OpenTeam, so read this as a practitioner's account. The post starts with one cron line and adds one idea at a time until it reaches the design we run. The version numbers exist only for this post.

![A ladder of eight design steps from a cron line to the final design, with a table comparing what v0 and the final design do when the server is down, a worker dies or the model is down.](/blog/images/scheduled-agent-design-ladder.png "Eight steps, and what each end of the ladder does on a bad morning. Diagram: OpenTeam.")

## How often a scheduled AI agent goes wrong

A failed script usually costs you nothing but a rerun. An agent may have sent an email or moved a file before it failed, so running it again can be worse than not running it at all.

To see how each design step behaves, we wrote a small simulation. An hourly agent thinks for about a minute, takes one action that can't be undone, then writes its report. We ran seven designs through the same made-up faults and sorted every wanted run into four piles: right, missed, done twice, or acted but never reported.

![A stacked bar chart of simulated wrong runs per 1,000 for v0 to v6: 41.6, 9.4, 95.8, 28.9, 11.8, 5.9 and 5.9. Missed runs dominate v0, v2 and v3; double actions dominate v1 and v4.](/blog/images/scheduled-agent-simulated-wrong-runs.png "A simulation with deliberately harsh, made-up fault rates, not a measurement of OpenTeam. Chart: OpenTeam.")

| Wrong runs per 1,000 (simulated) | Missed | Done twice | Acted, never reported | Total |
|---|---|---|---|---|
| v0: a cron line | 37.2 | 0 | 4.3 | 41.6 |
| v1: save the schedule | 0 | 9.4 | 0 | 9.4 |
| v2: one row per occurrence | 91.7 | 0 | 4.1 | 95.8 |
| v3: a lease on each run | 20.7 | 6.0 | 2.3 | 28.9 |
| v4: retry only before it acts | 3.4 | 6.1 | 2.3 | 11.8 |
| v5: refuse late answers | 3.4 | 0.3 | 2.3 | 5.9 |
| v6: Stop is final | 3.4 | 0.3 | 2.3 | 5.9 |

Each row covers 674,690 wanted runs: 30 days, 1,000 random seeds. Totals are rounded from the raw counts, so a row can be off by a tenth. The assumptions are [listed below](#how-the-simulation-works).

Two rows explain most of the design. Saving the schedule, v1, loses nothing and makes every mistake a double action. One row per occurrence, v2, never acts twice and does worse than cron at turning up. The rest of the work is getting both.

## v0: a cron line calls a model

The simplest scheduled agent is a line in a crontab that runs a script.

![Diagram of v0: a crontab entry starts a script that calls the model and writes to a log file. The server is down from 8:55 to 9:40, so the 9:00 run never starts.](/blog/images/scheduled-agent-v0-cron.png "v0: if the machine is off at 9:00, nothing happens and nothing says so. Diagram: OpenTeam.")

**How it works.** At 9:00 the clock starts a script. The script calls a model, does what the model asks, and prints the answer to a log.

**Pros.**

- It's one line, and cron has run reliably for decades.
- There's no database or queue to look after.

**Cons.**

- If the machine is off at 9:00, the run never happens and leaves no trace.
- A crash halfway through loses the work, including the fact that it started.

## v1: save the schedule

Keep the next start time in a database row, and let a worker look for rows that are due.

![Diagram of v1: Postgres holds the next start time and a worker checks it every second. The worker dies after sending an email, comes back, and sends it again.](/blog/images/scheduled-agent-v1-saved-schedule.png "v1: the schedule survives a restart, and so does the urge to start over. Diagram: OpenTeam.")

**How it works.** Each routine stores when it should run next. OpenTeam's worker checks for due routines every second, so a restarted server finds the 9:00 run still waiting. In this first version, the worker moves the schedule forward only after the run ends.

**Pros.**

- A run that came due during an outage is still there afterwards.
- A crash leaves the run due, so it gets another chance.

**Cons.**

- A server that was down for four hours comes back to four hourly runs in a row.
- If the worker dies after sending the email, the next attempt starts from the top and sends it again.

## v2: one row per occurrence

Record each due time as its own row before any work starts, and collapse a backlog into one run.

![Diagram of v2: an occurrence row with a unique key joins the schedule. The worker dies at 9:01, the row still says running, and the 10:00, 11:00 and later runs are skipped.](/blog/images/scheduled-agent-v2-occurrence-row.png "v2: no run starts twice, but a dead one blocks the rest. Diagram: OpenTeam.")

**How it works.** When 9:00 arrives, one database transaction creates the occurrence, creates its run, queues the job and moves the schedule forward. They all happen or none do. A unique key made from the routine, its revision and the due time means the same occurrence can't be created twice.

The next start is counted from now rather than from the missed time, so a long outage produces one late run. If that run starts at least five minutes late, OpenTeam tells the bot when it was due. A 9:00 briefing written at 2 PM can then say so. If the previous run is still going when the next one is due, the new one is recorded as skipped, with the reason.

**Pros.**

- Each occurrence starts once.
- Four missed hours make one late run, and skipped runs leave a record.

**Cons.**

- A crash leaves the row saying "running" with nobody running it.
- Every later occurrence is then skipped behind it, until a person notices.

## v3: claim the run with a lease

A worker holds a run for a limited time and has to keep renewing its hold.

![Diagram of v3: a two-minute lease and a second worker appear. Worker 1 dies at 9:01, its lease runs out at 9:03, and worker 2 continues the run.](/blog/images/scheduled-agent-v3-lease.png "v3: the lease says who's working, and when to stop believing it. Diagram: OpenTeam.")

**How it works.** Claiming a run writes a lease with a random owner ID and an expiry two minutes away. The worker renews it every 30 seconds. Another check, also every 30 seconds, looks for runs whose lease has lapsed and puts them back in the queue.

The next worker doesn't start over. The agent's conversation is saved as it goes, so the new attempt sees the earlier tool calls and is told to continue and avoid repeating finished actions. It's the same record that [context compaction](/blog/ai-agent-context-compaction) works from.

**Pros.**

- A dead worker costs about two minutes, not the rest of the day.
- The new attempt knows what the old one already did.

**Cons.**

- A lease handles dead workers, not errors. If the model provider returns one, the run still ends there.
- A frozen worker is not a dead one. It can wake up after its lease expired and carry on.

## v4: retry only before it acts

Try a failed run again, unless it has already done something.

![Diagram of v4: the run stores retry delays of 30 seconds, 2 minutes and 5 minutes. With the provider down for two minutes, two attempts fail and the third sends one email.](/blog/images/scheduled-agent-v4-retry-before-acting.png "v4: the third attempt gets through, and only one email goes out. Diagram: OpenTeam.")

**How it works.** When a run fails, OpenTeam counts the commands, file changes, tool calls and messages recorded so far. If the count is zero, the run goes back in the queue after 30 seconds, then 2 minutes, then 5 minutes. If it isn't zero, the run is closed as failed and keeps its history, and a person decides what to do next. A routine that has been paused or deleted isn't retried either.

AI agent retry logic often starts with the kind of error: was it a timeout or a rejected request? We start with what the agent did. An attempt that only thought is always safe to repeat, whatever stopped it.

**Pros.**

- Short model outages pass without anyone noticing.
- A failed run that already sent a message is never started again.

**Cons.**

- A run that acted and then failed needs someone to look at it.
- The frozen worker from v3 can still wake up and finish a run that has moved on.

## v5: refuse late answers

Check who holds the lease at the moment a result is saved, not only when the run starts.

![Diagram of v5: finishing a run now needs the lease. Worker 1 freezes at 9:01 and wakes at 9:06, after worker 2 has finished, so its answer is refused.](/blog/images/scheduled-agent-v5-fence-late-answers.png "v5: the worker that slept through its lease has nothing to say. Diagram: OpenTeam.")

**How it works.** Before saving a result or a failure, the worker locks the run and reads its lease. If the lease has a different owner, the answer is dropped. The bot computer adds a second check: it accepts one active turn per run, so a replacement can't work alongside the original.

Martin Kleppmann [describes this pause problem](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) for locks in general. A client can be frozen past its lease without noticing, so whatever receives its writes has to do the checking.

**Pros.**

- One run produces one answer, even with two workers awake.
- In the simulation, double actions fall from 6.1 to 0.3 per 1,000.

**Cons.**

- A person can be overruled. If you press Stop while the run is between attempts, the next attempt doesn't know.

## v6: Stop is final

Treat a person's Stop as the run's last state, and check for it everywhere an attempt could begin or end.

![Diagram of v6: stopped runs stay stopped. An attempt fails, the user presses Stop at 9:01, the retry is cancelled and a late answer is dropped.](/blog/images/scheduled-agent-v6-stop-is-final.png "v6: every later attempt reads Stop first. Diagram: OpenTeam.")

**How it works.** Stop marks the run cancelled in the database and tells the computer to end the turn. Retries, replacement workers and late results all read that mark first. If a finished answer is already on its way when you press Stop, the run stays stopped.

The simulation pressed Stop on 5% of runs, at a random moment. Under v5, 723 of those 35,587 runs acted or reported afterwards, about 20 per 1,000. Under v6, none did.

**Pros.**

- You have the last word, whatever state the run was in.
- Stopping a run doesn't touch the schedule, so the next one still starts.

**Cons.**

- The report still lands in the routine's working log, and you have to go looking for it.

## v7: hand the result to the right chat

Let the routine work in its own conversation, then wake the bot in yours with the result.

![Diagram of v7: your chat replaces the working log. The routine works in its own conversation, then the bot wakes in your chat and sends one message.](/blog/images/scheduled-agent-v7-handoff.png "v7: the work stays in one place and the message arrives in another. Diagram: OpenTeam.")

**How it works.** A routine can't message you directly. When it has something to say, it hands a report back, and one transaction saves the report and queues a turn for the bot in the chat the routine belongs to. The bot reads the report there, with the rest of your conversation, and writes to you. If nothing needs saying, the result is saved and no message is sent.

That turn is a run like any other, so it has its own lease, retries and Stop. It uses the same mechanism that lets [bots hand work to each other](/blog/how-ai-agents-talk-to-each-other).

**Pros.**

- Your chat holds results, not an hour of tool calls.
- A crash can't separate the report from the message about it, because they're saved together.

## Where we ended up

The final design is all eight steps at once. Here is the 9:00 run from start to finish.

![Six numbered steps for a 9:00 run: it comes due, is saved in one transaction, claimed by a worker, worked on, handed over, and reported in chat. Beside each is what happens when something breaks.](/blog/images/scheduled-agent-run-lifecycle.png "The normal path on the left, the bad morning on the right. Diagram: OpenTeam.")

| Setting | Value |
|---|---|
| Check for due routines | Every second |
| Shortest schedule | Every 5 minutes |
| Run counts as late | 5 minutes after its due time |
| Lease on a run | 2 minutes, renewed every 30 seconds |
| Check for abandoned runs | Every 30 seconds |
| Retries before any action | After 30 seconds, 2 minutes and 5 minutes |
| Schedules per routine | Up to 8 |

A fault in the middle of a run has one of two endings. If a worker stops, another picks up the same run and continues it. If the whole server restarts, the interrupted run is closed and marked failed in Run history, and the next occurrence starts on schedule.

You set all this up by asking. Tell a bot "every weekday at 9, check the support inbox and tell me what's urgent" and it creates the routine. The [routines guide](/docs/usage/routines) covers schedules, Test run and Run history.

### Pros

- **An outage costs one late run.** It starts when the server returns, and the bot knows it's late.
- **Short provider failures fix themselves.** Three retries cover about seven and a half minutes.
- **A run that has acted never starts over.** It's continued where it stopped, or closed for you to check.
- **One run gives one answer.** A worker that lost its lease can't finish the run.
- **Stop means stop.** No retry or late answer reopens a stopped run.
- **Results arrive where you read.** The report comes to the chat the routine belongs to.

## How the simulation works

The script models the design, not OpenTeam's code. We fixed the assumptions before the first full run, and the fault rates are far worse than a normal server's, so that rare cases show up in the counts.

| Assumption | Value |
|---|---|
| Schedule | Hourly, for 30 days, with 1,000 random seeds |
| One run | 40–80 s of thinking, one action, then 20–40 s of writing |
| Worker crash | Every 4 hours on average, down for 15–120 s |
| Worker freeze | Every 4 hours on average, for 3–10 minutes |
| Model outage | Every 4 hours on average, lasting 4 minutes on average |
| Server outage | Every 4 days on average, lasting 2 hours on average |
| Time to record an action | 2 seconds |
| v2's stuck row | Cleared by a person after 12 hours |

Hours missed during one server outage count as a single wanted run, because one current report is what you'd want. With different rules the numbers would move, v1's most of all.

The last step still isn't zero, and the simulation shows why. Take away the model outages and the total drops from 5.9 to 0.5 per 1,000. Most of what's left is a provider that stayed down longer than the retries, or failed after the agent had acted. In the second case the design closes the run for a person rather than guessing. The 0.3 double actions need a crash inside the two seconds between doing something and writing it down. Any agent that acts on outside services has a version of that gap.

We also ran it with every fault six times rarer. All the totals shrank and the order of the steps stayed the same.

## Frequently asked questions

### Can I run an AI agent with a cron job?

Yes, and it's fine for work that's safe to lose or repeat, such as refreshing a summary file. Once the agent sends messages or changes records, you need to know which runs started, which finished and what each one did.

### What is durable execution for AI agents?

Durable execution means saving a run's progress outside the process doing the work, so another process can continue after a crash. For agents, the saved part is the conversation: every model reply and tool result. In OpenTeam that record is what a replacement worker continues from.

### How should an AI agent handle retries?

Retry freely until the agent has changed something, then stop retrying on your own. OpenTeam waits 30 seconds, 2 minutes and 5 minutes, and stops as soon as the run has recorded a command, file change, tool call or message.

### What happens if the server is off when an AI agent's scheduled task is due?

In OpenTeam, the routine runs once when the server comes back. If that's five minutes late or more, the bot is told the original time so the result can mention it.

### Can a scheduled AI agent run twice?

The schedule can't create the same occurrence twice, because each one has a unique key. Inside a run, the remaining risk is a crash between an action and its record. That's why a continued run is told to check what already happened.

## Try OpenTeam

OpenTeam is free and open source under GPL-3.0, and routines work on your own server with the model you choose. [Read the code](https://github.com/raghavpillai/openteam), or [install it](/docs/getting-started/quickstart) with one command and ask a bot to do something every morning.

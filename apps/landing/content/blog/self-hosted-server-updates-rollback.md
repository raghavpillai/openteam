---
title: How a self-hosted agent server updates itself
seoTitle: "Docker Compose auto update with backup and rollback"
description: Docker Compose auto update with a signed release, a database backup, a health check and automatic rollback, built up in eight steps and broken 13 ways.
date: 2026-12-06
category: Engineering
image: /blog/images/server-update-design-ladder.png
imageAlt: "Eight design steps from docker compose pull to OpenTeam's updater, above a table of four failures: an altered release file, a server that won't start, a migration that fails halfway and a bot that is mid-task"
related: ai-agent-server-security-check, reliable-scheduled-ai-agents, self-host-ai-agents
---

**A Docker Compose auto update is two commands until something goes wrong. To survive a bad one, download and check the release first, copy the database, wait for the new version to report healthy, and put the old one back if it doesn't. OpenTeam, our open-source app for self-hosted AI agents, does that from one button.**

If you [self-host AI agents](/blog/self-host-ai-agents), the server is an awkward thing to update. It holds your conversations in a database, its bots may be halfway through a job, and you often ask for the update from the very app it is serving.

Below we start from the two commands and add one idea per step. The updater is our own work, so weigh our view accordingly. The version numbers exist only for this post.

![A ladder of eight design steps from docker compose pull to the final updater, with a table comparing what v0 and the final design do in four failures.](/blog/images/server-update-design-ladder.png "From two Docker commands to one button. Diagram: OpenTeam.")

## Thirteen broken updates

Before the design, here is what it does today. We took the updater from an OpenTeam release, gave it two real consecutive releases to move between, and broke the update in a different way each time.

![A grid of 13 faults against eight update steps. Seven are caught before the server stops. Six are caught after, and all six end with the old release running.](/blog/images/server-update-thirteen-faults.png "Each row is one run, and the cross marks the step that caught the fault. Chart: OpenTeam.")

| Where the fault was caught | Faults | Server stopped | Database | Running afterwards |
|---|---|---|---|---|
| Before the stop | 7 | No | Untouched | Old release |
| Stopping or backing up | 3 | Yes | Untouched | Old release |
| Starting or checking health | 3 | Yes | Restored from the copy | Old release |
| Not broken | None | Yes | Migrated | New release |

The updater's code, the release files and their signatures were real. Docker was not: a stand-in recorded each command and failed where we told it to. So this tests the updater's decisions, not Docker's behavior. Each fault ran once.

## v0: pull and restart

Most self-hosted software is updated with two commands.

![Diagram of v0: you run a pull and a restart on the host. The update has only two steps, and a migration that fails halfway leaves the server down.](/blog/images/server-update-v0-pull-restart.png "v0: fine on a good day. Diagram: OpenTeam.")

**How it works.** `docker compose pull` fetches the newest image for each tag, and `docker compose up -d` replaces any container whose image changed. If the new version needs a different database layout, it migrates the data as it starts.

**Pros.**

- There's nothing to write or install.
- The old containers keep running during the download.

**Cons.**

- A tag such as `latest` can point somewhere new tomorrow, so you can't say exactly what you ran or get it back.
- If a migration fails, the old version may not read what's left.

## v1: pin and sign the release

Publish each release as one file that names every image by its hash, and sign that file.

![Diagram of v1: the registry's tags are replaced by a release file with every image by its hash, plus a checksum and a signature. A Verify step joins the update.](/blog/images/server-update-v1-signed-release.png "v1: the file decides what runs, and the signature decides whether to trust the file. Diagram: OpenTeam.")

**How it works.** An OpenTeam release is an 11 KB Compose file. It pins seven images by digest, the SHA-256 of their contents: four of ours, plus Postgres, Alpine and Caddy. Docker's documentation [describes a digest](https://docs.docker.com/reference/cli/docker/image/pull/) as specifying exactly which version of an image to pull.

The updater downloads the file with its checksum and signature, and checks both before Docker sees any of it. The signature covers the repository, the version number and the file's hash. It also has to appear in [Sigstore's public transparency log](https://docs.sigstore.dev/cosign/signing/overview/). In our test, changing one image digest failed the checksum. Changing the checksum to match failed the signature, and so did serving the previous release under the new version's name.

**Pros.**

- Everyone who installs a release runs the same bytes.
- An altered file is refused while the old server keeps running.

**Cons.**

- A signature says who published the release, not that it works.
- A failed migration still leaves you with no way back.

## v2: download, stop, then back up

Finish the download first, stop the app, and copy the database before the new version touches it.

![Diagram of v2: Stop and Back up join the update between Pull and Start, and the host now holds a database copy.](/blog/images/server-update-v2-backup-first.png "v2: the copy is taken in the only quiet moment. Diagram: OpenTeam.")

**How it works.** The order matters more than the steps. The pull is slow and harmless, so it runs while the old server is still working. Then the server, worker and bot computer stop, Postgres stays up, and `pg_dump` writes the database to a file. An empty file counts as a failure.

Postgres can make a [consistent dump while the database is in use](https://www.postgresql.org/docs/current/app-pgdump.html), so stopping the app isn't about consistency. It's about the messages that would arrive after the dump. Restoring it would silently drop them.

To see what the order saves, we read the Intel and AMD image manifests for five consecutive releases and added up the layers each update had to fetch.

![A bar chart of new image layers per update: 1,325 MB, 171 MB, 1,330 MB and 1,329 MB, out of about 1,480 MB in total each time.](/blog/images/server-update-download-size.png "Compressed sizes from the registry's manifests; layers shared between images are counted once. Chart: OpenTeam.")

Three of the four updates fetched about 1.33 GB, because the bot computer's image had been rebuilt; the other fetched 171 MB. Postgres, Alpine and Caddy didn't change. At 100 Mbit/s, 1,329 MB takes about 106 seconds (1,329 × 8 ÷ 100). In this order, none of that counts as downtime.

The copy does count. We timed the updater's own dump and restore commands on a throwaway Postgres container, with made-up chat messages as data:

| Test database | Size of the copy | Back up | Restore |
|---|---|---|---|
| 10,000 messages | 8.6 MB | 0.15 s | 0.39 s |
| 100,000 messages | 86 MB | 0.74 s | 1.35 s |
| 500,000 messages | 430 MB | 4.76 s | 6.49 s |

Those are medians of three runs on a laptop that was busy with other work.

**Pros.**

- There's a copy from the moment before the change.
- A slow connection makes the update longer, not the outage.

**Cons.**

- Containers that started aren't the same as a server that works.
- Nobody notices one that won't boot until they try to use it.

## v3: wait for a healthy server

Call the update finished only when the new server says it's ready.

![Diagram of v3: a Healthy step joins after Start, and the containers now report that they are ready and which version they run.](/blog/images/server-update-v3-health-gate.png "v3: ready, and on the version you asked for. Diagram: OpenTeam.")

**How it works.** Compose can [wait until services are running or healthy](https://docs.docker.com/reference/cli/docker/compose/up/), and the updater gives it 180 seconds. Then it asks the server itself, every two seconds for up to another 180. The answer has to say the database, the queue and the bot computer are ready, and it has to name the new version.

The version check catches an odd case: an old server still answering on the port. It looks perfectly healthy, and it's the wrong one. In our test the updater refused it.

**Pros.**

- A release that can't start is noticed in minutes.
- "Updated" means the new version answered, not that a command exited.

**Cons.**

- It knows something is wrong and leaves it wrong. You get a clear error and a stopped server.

## v4: roll back without being asked

Keep the old release file and use the copy from v2 automatically.

![Diagram of v4: a roll-back step spans everything from Stop to Healthy. The old release file is kept, and a failed migration ends with the old release running on restored data.](/blog/images/server-update-v4-automatic-rollback.png "v4: anything that fails after the stop leads back here. Diagram: OpenTeam.")

**How it works.** A failure after the stop puts the old Compose file and settings back. If the new version had started, the updater stops it, drops the database and loads the copy. Then it starts the old release. If the new version never ran, the data hasn't changed, so the updater leaves it alone and only restarts.

Rolling back to a previous version with Docker Compose is easy for images and hard for data, which is why [rollback guides](https://www.simplified.guide/docker/compose-rollback-update) warn that recreating a container doesn't undo a schema change. Pinned digests take care of the first half. The old images are still on disk too, because OpenTeam keeps the current and previous releases and removes only its own older ones.

**Pros.**

- A bad release costs you a restart.
- Nobody types a restore command at midnight.

**Cons.**

- It all runs from a shell on the host, and your phone doesn't have one.
- The server can't do it for you. The first step is to stop the server.

## v5: an updater outside the containers

Run a small process on the host that does the work when the server asks.

![Diagram of v5: an update agent on the host replaces you. It asks the server every two seconds for a job and keeps the database copy and the old release file.](/blog/images/server-update-v5-host-agent.png "v5: the process doing the replacing isn't one of the things replaced. Diagram: OpenTeam.")

**How it works.** When you choose **Update** in the app, the server writes down a request and does nothing else. The update agent on the host asks for requests every two seconds, saves the request's ID, and starts the same updater you'd run by hand. It opens no port. It only calls out to the server, with the installation's own token.

The request can name a newer stable version and nothing more: no command, no address, no flags. The server disappearing halfway is expected, so progress is kept in a file on the host, and the app picks it up when the server returns.

The updater replaces itself the same way. It downloads the new release's command-line tool, verifies it, and lets that version run the update. The installed copy is swapped only after the new server is healthy.

**Pros.**

- You can update from desktop or iPhone, then close the app.
- A restarted agent doesn't run the same request twice.

**Cons.**

- It updates the moment you ask. A bot that was an hour into a job loses the job.

## v6: let running work finish

Ask which bots are working, and change nothing while one is.

![Diagram of v6: two Idle checks join the update, one before the release is verified and one between Pull and Stop.](/blog/images/server-update-v6-wait-for-work.png "v6: the second check covers whatever started during the download. Diagram: OpenTeam.")

**How it works.** The updater asks the server for its busy bots at the start, and again after the download, in the last moment before anything stops. If one is working, the update ends there with a message such as "Scout is still working. Nothing changed; try again when it's done."

One check wouldn't do, because a bot can start a job during a download of more than a gigabyte. A bot that is only waiting for you, or for a later check, doesn't count as busy. That kind of waiting is stored in the database and carries on after the restart. Scheduled work has [rules of its own for outages](/blog/reliable-scheduled-ai-agents).

Updates started from the app always do this. On the host, `openteam update --when-idle` does the same.

**Pros.**

- No bot loses a half-finished task to an update from the app.
- A refusal leaves everything as it was, with the download already done.

**Cons.**

- The desktop app has its own updates, so it can end up ahead of the server it talks to.

## v7: server first, then your app

Put both updates in one queue, with the server in front.

![Diagram of v7: a Desktop step joins at the end, after the server is healthy and running again.](/blog/images/server-update-v7-server-first-queue.png "v7: the app takes its turn once the server is back. Diagram: OpenTeam.")

**How it works.** When the server and the desktop app both have the same new version waiting, **Update both…** starts a queue. It updates the server, waits for it to return on the new version, and only then downloads the app. If the server update fails or rolls back, the queue pauses.

A retry picks up at the unfinished step, so a server that has already updated isn't updated again. The app never restarts on its own. It downloads the update and waits for you to choose **Restart to update**.

**Pros.**

- The app never moves ahead of a server that failed to update.
- Closing the app doesn't lose your place.

## Where we ended up: one button

Today's updater is all eight steps in a fixed order: idle, verify, pull, idle, stop, back up, start, healthy. A failure in the first four leaves the server running throughout. A failure in the last four ends with the old release running again.

| What has to be true | Checked |
|---|---|
| The target is a newer, stable version | Before the download |
| No bot is working (updates from the app) | Before and after the download |
| The checksum, signature and log entry match | Before Docker sees the file |
| 4 GB free, Docker reachable, Compose file valid | Before the pull |
| The database copy isn't empty | Before anything is migrated |
| Setup jobs finished and containers are healthy | Within 180 seconds |
| Database, queue and computer ready, on the new version | Every 2 seconds, for up to 180 more |

The database copy covers conversations, memory and settings stored in Postgres. Workspace files and browser sign-ins live in Docker volumes that an update leaves in place. They belong in your own backups, and the [backup guide](/docs/manage/backups) has the commands. The updater keeps its three newest database copies.

### Pros

- **You run what was published.** Seven images pinned by hash, in one signed file.
- **The slow part isn't downtime.** The download finishes before anything stops.
- **A bad release undoes itself.** The old version comes back, with the data it had.
- **You don't need a shell.** The button works from desktop and iPhone, and the job survives a closed app.
- **Bots finish what they're doing.** An update from the app never stops one that's working.
- **The server goes first.** The desktop app waits its turn.

## Frequently asked questions

### Can Docker Compose update containers automatically?

Not on its own. `docker compose pull` and `up -d` update them when you run the commands, so something has to run them: a scheduled job, a tool that watches for new images, or an updater that ships with the app. OpenTeam takes the last route and waits for you to choose **Update**.

### How do I roll back a Docker Compose update?

Put back the old image tags or digests and run `docker compose up -d`. If the new version migrated a database, restore the dump you took before the update as well. Without that dump, rolling back the images can leave the old version facing data it can't read.

### Should I pin Docker images by digest?

Yes, if you want to know exactly what ran and be able to return to it. A pinned digest never changes, so it never picks up fixes either. Something has to publish new pins, which is what each OpenTeam release does.

### Does `docker compose pull` restart containers?

No. It only downloads images. Running containers change when you run `docker compose up -d`, which makes it safe to pull long before you're ready to switch.

### Can I update Docker Compose without downtime?

With a single server and one database, expect a short gap while containers are replaced. You can keep it short by pulling first. OpenTeam's bots pause during the restart, and the app reconnects when the server is back.

## Try OpenTeam

[The updater's code](https://github.com/raghavpillai/openteam) is open under GPL-3.0, so you can read it before you trust it with your data. Then [set up a server](/docs/getting-started/quickstart), and see [how updates work](/docs/manage/updates) when the next release arrives.

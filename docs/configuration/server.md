# Server settings

Guided setup covers most installations. This page shows where to change each setting afterward.

## Where to change what

| Setting | Where to change it |
| --- | --- |
| Model provider | **Settings → Model** on desktop or iPhone, or `openteam model` (sign in first with `openteam provider login`) |
| Model and reasoning level | **Settings → Model** on desktop or iPhone, or `openteam model` |
| Web search and page fetching | **Settings → Providers** on desktop or iPhone |
| Voice transcription | **Settings → Voice notes** on desktop or iPhone, or `openteam model` |
| Connection mode, including Tailscale HTTPS | `openteam setup` |
| Tailscale HTTPS enable, status, disable | `openteam tailscale` or desktop Settings → Server → Remote access |
| Time zone | **Settings → General → Timezone** on desktop, or **Settings → More preferences → Timezone** on iPhone |
| API port and tasks at once | `openteam setup --advanced` |
| Username and password | `openteam account update` |
| Accounts your bots use | **Marketplace** in the desktop app, or **Settings → Plugins** on iPhone |

Model changes apply to new messages; a task that's already running keeps its settings. Search, fetch, and transcription changes apply to the next search, fetch, or voice note. Changes made with `openteam setup --advanced` restart the services they affect, which interrupts running tasks.

## Time zone

Your time zone follows your device unless you pick one in **Settings → General → Timezone** on desktop or **Settings → More preferences → Timezone** on iPhone. The choice is saved on the server. Routines run in this time zone unless their schedule names another one, and your bots' computer sets its clock to it, so times and file dates there read in your local time.

## Change setup options

Run this on the server host:

```sh
openteam setup --advanced
```

Advanced setup lets you change the [connection mode](remote-access.md), **API port** (default `8787`), and tasks at once. Running setup again keeps your account, data, and model settings.

**Tasks at once.** This limits how many bot conversations the server works on at the same time, including helper tasks. Routine runs don't count toward it. The default is the number of CPU cores on the host, up to 8. Lower it if the host runs out of memory or your model provider rejects parallel requests. Each bot handles its chat messages one at a time; its routines can run alongside them.

## Configuration files

The [install directory](../getting-started/installation.md#where-openteam-is-installed) holds, among other files:

- `.env`: generated secrets and settings
- `compose.yaml`: the Docker services for your version
- `installation.json`: a record of how the server was installed

Setup and updates maintain these files, so use the apps or the CLI for every setting they cover. A few settings have no command and go in `.env`: [log rotation](../manage/updates.md#disk-use-after-updates), [update backup retention](../manage/backups.md#update-backups), and [overnight memory review](../usage/memory.md#overnight-reviews) (`OPENTEAM_MEMORY_DREAMING`). Setup and updates keep the lines you add.

Backup retention is read at the next update. For the other settings, run `openteam stop` and then `openteam start`, which recreates the containers whose settings changed and interrupts running tasks. `openteam start` alone does nothing while the server is running. The next update also applies them.

Don't put model API keys in `.env`; connect providers in the app or with `openteam provider login`. Include this directory in your [backups](../manage/backups.md).

## Existing Messages SSH connections

If you have an **iMessage (SSH)** connection, it keeps working across updates. Its bridge address and token are saved in `/home/box/.config/openteam/imessage-bridge.json` on the bots' computer, in `endpoint` and `token` fields. Keep the file readable only by its owner (`0600`) and treat the token like a password. The endpoint must be an `http://` or `https://` URL with a numeric IP address; hostnames don't work. If the host bridge was down when the connection started, reconnect the account on the plugin's page once the bridge is back.

## Desktop memory limits

The whole computer has a combined memory ceiling of **75% of the host's RAM** (the Docker VM's RAM on macOS) by default. Each bot desktop can use up to **10 GiB** of it, including its browser, apps, and the commands it runs. These are ceilings, not reservations, and the computer doesn't use swap.

A fifth of the combined ceiling, at most 4 GiB, is kept for OpenTeam's own process on the computer, which runs every bot. All desktops together share the rest: about **9.6 GiB** on a host with 16 GB of RAM, and **44 GiB** with 64 GB. If that process comes to need more than its fifth, the desktops' share shrinks to make room, to no less than half the ceiling. One desktop never gets more than the desktops' share, so on a small host its limit is below 10 GiB.

When a desktop hits its limit, or the desktops together use up their share, Linux kills one of their processes, usually the browser tab using the most memory. Unsaved work in it is lost, and the tab shows an error page until it is reloaded; a bot reloads it the next time it uses the browser. Other desktops and OpenTeam's own process keep running. The combined ceiling itself is reached only if OpenTeam's own process grows faster than the desktops' share can shrink; that can stall the computer or restart it.

To change the limits, open **Settings → Server → Advanced** in the desktop app:

- **Computer memory**: the combined ceiling. Automatic is 75% of the host's RAM, which is also the most it can be; a larger choice has the same effect as Automatic. Choose less to leave more room for other services on the host.
- **Memory per desktop**: each desktop's limit. Automatic is 10 GiB.

A change applies within a minute, without restarting the computer. The part kept for OpenTeam's own process and the desktops' share follow the new ceiling. If a limit is lowered below what is in use, Linux kills processes in the desktops, largest first, until they fit. It can kill several at once, and a desktop that loses its own display starts again, without its open windows, the next time it is used. Lower a limit while the desktops are quiet. Sizes use binary units: 8 GB is 8 × 1024³ bytes.

### Limits in `.env`

Earlier versions set these limits in the install directory's `.env`, as `OPENTEAM_COMPUTER_MEMORY_LIMIT` and `OPENTEAM_DESKTOP_MEMORY_LIMIT` (for example `12g`). A line that is still there keeps applying, as the most the matching setting can choose. To let the limit follow the host and the settings, remove the line, then run `openteam stop` and `openteam start`; this recreates the computer and interrupts running work. New installs have neither line.

### Old browser tabs

Bots' browsers stay open. When the computer, the desktops together, or one desktop passes about **75%** of its memory limit, OpenTeam unloads the background tabs that have gone unused longest, until memory is back under about 65%. An unloaded tab stays in its window with its title and address, and its page loads again when the bot or you open it.

A tab is kept loaded while it is in front, playing sound, was used in the last 10 minutes, has text typed into it, or is still exchanging data with its site (a support chat, for example). Close to the limit, tabs unused for 2 minutes can also be unloaded, and after 30 minutes unused so can tabs with typed text or a live connection. Text typed into such a tab may be lost.

### Closing unused browsers

Bots' browsers and desktops stay open by default. To close ones left unused, open **Settings → Server → Advanced** in the desktop app and choose a time under **Close unused browsers**. The change applies within a minute, without a restart. The bot's next browser or computer action opens the browser again with the same profile and tabs.

Nothing closes while the bot or one of its helpers is working, a page is still receiving data, a form is waiting for you on its browser page, you hold control of the computer or are watching it, or a download is in progress.

The limits need Linux [cgroup v2](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html); if they can't be set up, the computer doesn't start. The desktops' shared limit is the exception: where the host refuses it, the computer's log says so once at start and the computer runs with the other two limits only. Administrator (`sudo`) commands on the bots' computer can change or bypass them, so treat them as default budgets, not a security boundary.

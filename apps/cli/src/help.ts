import type { HelpTopic } from "./arguments";
import { CLI_VERSION } from "./constants";

const heading = (usage: string, summary: string): string => `OpenTeam ${CLI_VERSION}

Usage:
  ${usage}

${summary}`;

const helpHint = "  --help, -h            Show this help";
const directoryOption = "  --dir <path>          Use a different installation folder";

const pages: Record<HelpTopic, string> = {
  global: `OpenTeam ${CLI_VERSION}

Usage:
  openteam <command> [options]

Getting started:
  install       Install OpenTeam and run guided setup
  setup         Set up or change the connection and account

Your installation:
  status        Show container health and server readiness
  health        Alias for status
  doctor        Check for installation problems
  update        Install the latest OpenTeam release
  start         Start OpenTeam after account setup
  stop          Stop OpenTeam
  logs          View troubleshooting logs
  tailscale     Enable, inspect, or disable private Tailscale HTTPS
  webhooks      Manage public webhook tunnels
  notifications  Configure iOS push credentials or show their status
  uninstall     Remove OpenTeam services and CLI

Models and accounts:
  provider      Manage AI accounts and connections
  model         Choose inference and transcription models
  account       Change your username or password

Global options:
${directoryOption}
  --help, -h            Show help
  --version, -v         Show the CLI version

Run "openteam <command> --help" for command options.`,

  webhooks: `${heading("openteam webhooks <enable|status|disable>", "Publish the OpenTeam webhook gateway with Tailscale Funnel or Cloudflare Tunnel.")}

  enable        Start the gateway and configure a public tunnel
  status        Check the gateway and configured public URLs
  disable       Disconnect the selected tunnel

${directoryOption}
${helpHint}`,
  "webhooks-enable": `${heading("openteam webhooks enable --provider <funnel|cloudflare> [options]", "Configure public delivery for routine webhooks.")}

  --https-port <port>   Funnel listener port (default: 8443)
  --hostname <host>     Cloudflare published hostname
  --token-stdin         Read a Cloudflare Tunnel token from stdin
  --json                Print status as JSON
${directoryOption}
${helpHint}`,
  "webhooks-status": `${heading("openteam webhooks status [--json]", "Show public webhook URLs and verify routing.")}

${directoryOption}
${helpHint}`,
  "webhooks-disable": `${heading("openteam webhooks disable --provider <funnel|cloudflare> [--json]", "Disconnect an OpenTeam-managed webhook tunnel.")}

${directoryOption}
${helpHint}`,
  tailscale: `${heading("openteam tailscale <enable|status|disable>", "Manage private HTTPS with Tailscale Serve on this server host.")}

Commands:
  enable        Configure and verify Tailscale HTTPS; restart the stack
  status        Inspect the mapping, prerequisites, and HTTPS endpoint
  disable       Switch to local access and remove OpenTeam-managed mappings

Options:
${directoryOption}
${helpHint}`,
  "tailscale-enable": `${heading("openteam tailscale enable [options]", "Configure Tailscale Serve and loopback backend ports, restart OpenTeam, and verify HTTPS. Reuses matching private routes; never replaces another application's route or enables Funnel.")}

Options:
  --https-port <port>   HTTPS listener (default: current port or 443)
  --json                Print status as JSON
${directoryOption}
${helpHint}

Tailscale must be running and signed in, with MagicDNS and HTTPS certificates enabled.
On failure the previous server configuration is restored. Reconnect apps to the new URL.`,
  "tailscale-status": `${heading("openteam tailscale status [options]", "Read-only check of Tailscale, mapping ownership, and HTTPS readiness. Exit 2 if configured HTTPS needs attention.")}

Options:
  --json                Print status as JSON
${directoryOption}
${helpHint}`,
  "tailscale-disable": `${heading("openteam tailscale disable [options]", "Switch Tailscale mode to local-only access and restart OpenTeam. Remove only unchanged OpenTeam-managed mappings. Reused user-managed routes are preserved; remote apps must reconnect.")}

Options:
  --json                Print status as JSON
${directoryOption}
${helpHint}`,
  notifications: `${heading("openteam notifications <command>", "Manage iOS push delivery credentials on the running server.")}

Commands:
  configure     Import APNs credentials and apply them live
  status        Show configuration status without exposing the signing key

${directoryOption}
${helpHint}`,
  "notifications-configure": `${heading("openteam notifications configure [options]", "Validate and save APNs credentials encrypted in the database. Workers read changes before their next push; no restart is needed.")}

Options:
  --config <file>        Import JSON with keyId, teamId, topic, privateKeyFile
                        (key path is relative to the JSON file)
  --key-file <file>      Import an Apple .p8 key directly instead of JSON
  --key-id <id>          Apple key ID (with --key-file)
  --team-id <id>         Apple team ID (with --key-file)
  --topic <bundle-id>    App bundle ID (with --key-file)
${directoryOption}
${helpHint}

Example:
  openteam notifications configure --key-file ./AuthKey.p8 --key-id ABCDE12345 --team-id FGHIJ67890 --topic dev.openbot.mobile

Local validation checks the key format and signing ability. It does not prove Apple acceptance or phone delivery.`,
  "notifications-status": `${heading("openteam notifications status [options]", "Show the saved APNs configuration source and local validation status. The signing key is never returned.")}

Options:
${directoryOption}
${helpHint}`,
  install: `${heading(
    "openteam install [options]",
    "Install the OpenTeam server stack, run guided setup, and wait for it to become healthy."
  )}

Options:
${directoryOption}
  --version <version>   Install a specific release
  --advanced            Show advanced prompts during guided setup
  --no-setup            Skip guided setup for automation
${helpHint}

Advanced release/testing options:
  --repository <owner/repo>  Override the GitHub release repository
  --allow-prerelease        Permit an explicit prerelease target
  --allow-unsigned           Permit unsigned test bundles (unsafe)
  --compose-url <url>        Override the Compose asset URL
  --checksum-url <url>       Override the SHA256SUMS asset URL
  --signature-url <url>      Override the Sigstore bundle asset URL
  --project-name <name>      Override and persist the Compose project name
  --image-prefix <prefix>    Override the container image prefix`,

  setup: `${heading(
    "openteam setup [options]",
    "Check prerequisites, install the server if needed, and set up its connection and your account.\nRun this again to change the connection. Connect a model in the OpenTeam app under Settings → Model."
  )}

Options:
${directoryOption}
  --advanced            Also show the API port and tasks at once
${helpHint}`,

  doctor: `${heading(
    "openteam doctor [options]",
    "Check container health, database/schema setup, worker heartbeat and queue processing, computer API, storage permissions, and host configuration.\nSends one short inference request using your saved provider, model, and thinking setting.\nFinishes without starting services or setup. Failed checks exit 2; warnings alone exit 0."
  )}

Options:
${directoryOption}
  --project-name <name> Override the Compose project name (advanced)
${helpHint}`,

  status: `${heading(
    "openteam status [options]",
    "Show container states, Docker health checks, and server readiness.\nAlias: openteam health [options]. Both commands produce the same report.\nRead-only: does not start containers or send an AI request.\nExits 0 when services are ready; exits 2 when stopped, starting, unhealthy, or unable to check.\nUse openteam doctor for deeper database, queue, storage, and model checks."
  )}

Options:
${directoryOption}
${helpHint}`,

  update: `${heading(
    "openteam update [options]",
    "Safely update the CLI and server stack in one durable job, with health checks and rollback."
  )}

The update continues if the terminal, SSH connection, or Desktop app closes. Running the same
command again reconnects to the active update and resumes high-level progress output. A standalone
CLI stages and verifies the target CLI before updating the server, then installs it only after the
new server is healthy. Desktop uses the CLI bundled with the app and updates that bundle with Desktop.

Options:
${directoryOption}
  --version <version>   Update to a specific release
  --force               Reapply the currently installed release
  --allow-downgrade     Permit an explicit downgrade for recovery
  --allow-prerelease    Permit an explicit prerelease target
  --when-idle           Refuse, changing nothing, while any bot is working
${helpHint}

Advanced release/testing options:
  --repository <owner/repo>  Override the GitHub release repository
  --allow-unsigned           Permit unsigned test bundles (unsafe)
  --compose-url <url>        Override the Compose asset URL
  --checksum-url <url>       Override the SHA256SUMS asset URL
  --signature-url <url>      Override the Sigstore bundle asset URL
  --json-progress            Emit machine-readable progress`,

  start: `${heading(
    "openteam start [options]",
    "Requires completed account setup; run openteam setup first.\nCheck preflight and start services if needed. Healthy installations report already running.\nAI tasks require a connected provider; startup reports when inference is unavailable."
  )}

Options:
${directoryOption}
${helpHint}`,

  stop: `${heading(
    "openteam stop [options]",
    "Stop OpenTeam while preserving its containers and data."
  )}

Options:
${directoryOption}
${helpHint}`,

  logs: `${heading("openteam logs [service] [options]", "Show recent troubleshooting logs.")}

Options:
${directoryOption}
  --follow, -f          Stream logs until interrupted
  --tail <lines>        Number of recent lines to show (default: 200)
  --service <name>      Show logs for one service (or pass its name directly)
${helpHint}`,

  provider: `${heading(
    "openteam provider <command> [options]",
    "Manage AI account sign-ins and custom providers."
  )}

Commands:
  list                  Show available AI providers and sign-in status
  login [provider]      Sign in to a provider (uses the active one by default)
  logout [provider]     Sign out of a provider
  add <id>              Connect another compatible AI provider
  remove <id>           Remove a custom AI provider

Run "openteam provider <command> --help" for command options.`,

  "provider-list": `${heading(
    "openteam provider list [options]",
    "Show AI providers, model counts, and sign-in status."
  )}

Options:
${directoryOption}
${helpHint}`,

  "provider-login": `${heading(
    "openteam provider login [provider] [options]",
    "Sign in through a browser or with an API key.\nThe active provider is used when omitted."
  )}

Options:
${directoryOption}
  --auth <oauth|api-key>  Select the authentication method
${helpHint}`,

  "provider-logout": `${heading(
    "openteam provider logout [provider] [options]",
    "Remove one provider credential. The active provider is used when omitted."
  )}

Options:
${directoryOption}
${helpHint}`,

  "provider-add": `${heading(
    "openteam provider add <id> [options]",
    "Add a custom chat endpoint, then authenticate and discover its models."
  )}

Required options:
  --name <name>          Provider display name
  --base-url <url>      Provider API endpoint
  --api <format>        API format supported by the provider

Additional options:
${directoryOption}
  --model <id>          Optional model metadata; discovery still checks access
  --no-auth             Link an endpoint that needs no credentials
  --context-window <n>  Model context size
  --max-tokens <n>      Model maximum output tokens
  --reasoning           Mark the model as able to think through complex tasks
${helpHint}

Protocols: openai-completions, openai-responses, anthropic-messages, google-generative-ai`,

  "provider-remove": `${heading(
    "openteam provider remove <id> [options]",
    "Remove a custom AI provider. The active provider cannot be removed."
  )}

Options:
${directoryOption}
${helpHint}`,

  model: `${heading(
    "openteam model [command] [options]",
    "Open the interactive model editor. Use left/right to switch between Inference and Transcription.\nUse up/down to move, Enter to choose or edit, and Save to apply each tab.\nEsc goes back or asks to discard unsaved changes."
  )}

Commands:
  list [provider]         Show available models
  use <provider> <model>  Choose the active model

Options:
${directoryOption}
${helpHint}

Bare \`openteam model\` requires an interactive terminal.
Run "openteam model <command> --help" for scripting options.`,

  "model-list": `${heading(
    "openteam model list [provider] [options]",
    "List accessible chat models from connected providers, grouped by provider."
  )}

Options:
${directoryOption}
${helpHint}`,

  "model-use": `${heading(
    "openteam model use <provider> <model> [options]",
    "Select the installation-wide provider, model, and optional reasoning level."
  )}

Options:
${directoryOption}
  --thinking <level>    off, minimal, low, medium, high, xhigh, or max
${helpHint}`,

  account: `${heading(
    "openteam account <command> [options]",
    "Change the OpenTeam username or password. Changes sign out every app."
  )}

Commands:
  update                Change the username and/or password

Run "openteam account update --help" for command options.`,

  "account-update": `${heading(
    "openteam account update [options]",
    "Update the owner account and revoke all active desktop and mobile sessions.\nWith no credential flags, both are prompted."
  )}

Options:
${directoryOption}
  --username <name>     Update only the owner username
  --password            Prompt securely for a new password
${helpHint}`,

  uninstall: `${heading(
    "openteam uninstall [options]",
    "Remove OpenTeam services and CLI while preserving configuration and data by default."
  )}

Options:
${directoryOption}
  --yes, -y             Skip confirmation
  --purge               Permanently delete containers, volumes, configuration, and data
${helpHint}`,
};

export const helpFor = (topic: HelpTopic = "global"): string => pages[topic];

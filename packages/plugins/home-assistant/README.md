# Home Assistant

Connects Home Assistant's built-in [Model Context Protocol Server](https://www.home-assistant.io/integrations/mcp_server/) integration so Bots can check and control your home and, with an administrator account, look into sensor history, logs, automations and traces and organize areas, devices and integrations. OpenTeam discovers the tools from your Home Assistant when an account connects; `plugin.json` declares only the connection and setup. Nothing needs to be installed in Home Assistant beyond its own integration.

The package also bundles the `home-assistant-best-practices` skill, so Bots use native triggers, conditions and helpers instead of templates, pick the right automation mode, and check what depends on an entity before renaming it.

## Accounts

Each account is one Home Assistant instance and one long-lived access token.

1. In Home Assistant, go to **Settings → Devices & services → Add integration** and add **Model Context Protocol Server**.
2. Go to **Settings → System → AI** and copy a URL:
   - **Device control** (ending in `/api/mcp/assist`) reads and controls the entities you expose to voice assistants. Choose which entities Bots can see in **Settings → Voice assistants → Expose**. Locks aren't exposed by default.
   - The main URL (ending in `/api/mcp`) uses the tool sets chosen in the integration's options. By default it needs an administrator account and adds tools to read sensor and energy history, logs, automations, scripts, scenes and their traces, call any action, and manage areas, floors, labels, devices, integrations and helpers that have a setup flow, such as template and group helpers. Turn on **Read-only** in its options to hide the control tools.
3. Open your Home Assistant profile, choose **Security**, and create a long-lived access token. Bots can do whatever that account can do.
4. In OpenTeam, install **Home Assistant** from Marketplace and paste the URL and token.

Use **Add Another Account** for another home or a different Home Assistant user.

## Reaching Home Assistant

OpenTeam's server makes the MCP requests, so the URL must be an address that server can reach. Home Assistant Cloud (`https://<id>.ui.nabu.casa`) works from anywhere. A Tailscale address (`http://100.x.y.z:8123/api/mcp`), a Cloudflare tunnel or your own reverse proxy also works. Plain HTTP sends the token unencrypted, so use it only on a network you trust, such as a tailnet.

If you use a reverse proxy, set **Settings → System → Network → Home Assistant URL** to the address you paste here, and configure Home Assistant's [trusted proxies](https://www.home-assistant.io/integrations/http/#reverse-proxies).

## Limits

Home Assistant's MCP server has no tool that creates or edits automations, scripts or scenes. Bots can inspect and troubleshoot them and write the YAML for you to paste into the editor's **Edit in YAML** mode.

History on the main URL covers numeric sensors and energy meters, such as temperatures and power use. Bots can't look up past state changes of a light, switch, door or window. The main URL shows only when each one last changed.

Bots also can't create toggle, number, text, select, date and time, button, counter or timer helpers, because those have no setup flow. Add them under **Settings → Devices & services → Helpers**.

The server doesn't send notifications either, so Bots can't react on their own when something changes at home. Ask a Bot to check, or schedule a routine that does.

## Sources

The `home-assistant-best-practices` skill and its references come unchanged from [homeassistant-ai/skills](https://github.com/homeassistant-ai/skills) under the MIT license in `LICENSE`. OpenTeam wrote the `home-assistant-device-control` skill, which has Bots wait for a device to report its new state before saying whether a command worked. This is an OpenTeam integration and isn't affiliated with the Open Home Foundation.

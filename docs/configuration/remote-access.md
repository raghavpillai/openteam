# Remote access

Your apps connect to the server through its server URL. Choose a connection mode based on where your devices are: at home, on a VPN, or anywhere on the internet.

## Choose a connection mode

| Mode | Use it when |
| --- | --- |
| **Private network** | Your devices are on the same home or office network, or on a VPN such as Tailscale |
| **This machine only** | The server and the desktop app run on the same computer |
| **Public domain with automatic HTTPS** | You have a domain and want to reach the server from anywhere |
| **Tailscale HTTPS** | Create a private HTTPS address through [Tailscale Serve](#tailscale-https) |
| **Use my existing HTTPS setup** | You already run a reverse proxy |
| **Public address without HTTPS** | Only for testing. Your password and conversations travel unencrypted. |

To change the mode, run this on the server host:

```sh
openteam setup
```

A URL with `localhost` or `127.0.0.1` only works on the server itself. Your phone and other computers need the server's network address.

## Private network

Setup picks the host's private address and prints a URL such as `http://192.168.1.20:8787`. Any device on the same network can connect.

To connect while you're away, put the host and your devices on a private VPN such as [Tailscale](https://tailscale.com). Setup prefers a Tailscale address when it finds one.

## Tailscale HTTPS

Choose **Tailscale HTTPS** in `openteam setup`, or use **Settings → Server → Remote access → Tailscale Serve** in the desktop app. Set the HTTPS port, enable or repair the mapping, and copy the verified server address.

For a server on another machine, enter an existing **SSH host alias** in the same section and select **Connect**. The desktop uses your SSH configuration and keys. Connect once with your SSH client to verify the host key first. The SSH user needs access to the OpenTeam installation, Docker, and permission to manage Tailscale. The desktop checks that the installation's configured address matches the connected server before applying changes.

You can also manage it directly on the server host:

```sh
openteam tailscale enable                    # HTTPS port 443, or the current configured port
openteam tailscale enable --https-port 14443  # choose another port
openteam tailscale status                    # inspect route ownership and verify HTTPS
openteam tailscale disable                   # return to local access
```

All commands accept `--dir <installation-folder>` and `--json`.

Install and sign in to Tailscale on the host and your devices. Enable MagicDNS and HTTPS certificates in your [tailnet DNS settings](https://login.tailscale.com/admin/dns). OpenTeam reports missing prerequisites and permission problems; it does not install Tailscale or sign in for you.

OpenTeam adds a private Serve mapping to the server and gives you an address like `https://<machine>.<tailnet>.ts.net` (with a port suffix for a custom port). The API and screen ports stay on loopback, so the LAN HTTP address stops working. Reconnect your apps with the displayed HTTPS address and update any registered OAuth redirect URIs; plugin sign-in uses it too.

Enabling or changing the connection restarts services and can interrupt tasks. OpenTeam checks that the HTTPS address works before reporting success. If it doesn't, the previous configuration is restored and the error is reported; it never silently switches you to HTTP.

OpenTeam keeps the rest of your Serve and Funnel configuration as it is, and never turns on Funnel. If the chosen port is taken, pick another HTTPS port. If you already have a matching route, OpenTeam reuses it. Disabling removes only mappings OpenTeam created and that haven't been changed since; **routes you set up yourself stay active** until you remove them. OpenTeam records the mappings it owns in `tailscale-routes.json` in the install directory, so keep that file with your [backups](../manage/backups.md).

Serve mappings survive restarts. `openteam status`, `openteam doctor`, and `openteam tailscale status` detect missing or changed mappings; run `openteam tailscale enable` to repair a missing one. Before switching from Tailscale to automatic HTTPS on the same port, run `openteam tailscale disable`.

## Public webhook tunnels

Use **Settings → Server → Webhooks** to connect a tunnel for [routine webhooks](../usage/routines.md#run-a-routine-from-a-webhook). The tunnel carries incoming deliveries to the webhook gateway, which forwards `POST /api/v0/automation-hooks/<id>` to OpenTeam. The connection check confirms that the gateway can reach a ready OpenTeam server. The app, login, and agent screens keep using the existing server address.

Under **Delivery provider**, choose **Tailscale Funnel** or **Cloudflare Tunnel** and connect it once per server. OpenTeam uses that tunnel to create a private URL for each webhook routine. If you switch tunnels, copy the updated URL into each sending service.

### Tailscale Funnel

1. Enable [Funnel](https://tailscale.com/docs/features/tailscale-funnel) for the server node in your tailnet policy.
2. Select **Tailscale Funnel**, choose a free HTTPS port, and select **Connect Funnel**. Use a different port from Serve. The default is `8443`. Confirm the sender accepts that port.

On the server host, you can use the same controls through the CLI.

```sh
openteam webhooks enable --provider funnel --https-port 8443
openteam webhooks status
openteam webhooks disable --provider funnel
```

### Cloudflare Tunnel

1. [Create a remotely managed tunnel](https://developers.cloudflare.com/tunnel/get-started/) in Cloudflare. Use a dedicated tunnel for this OpenTeam installation.
2. Add a published hostname such as `hooks.example.com` and choose HTTP with service URL `http://webhook-gateway:8789`.
3. Select **Cloudflare Tunnel**. Enter the published hostname, paste the connector token or Cloudflare's install command, and select **Connect Cloudflare**. OpenTeam extracts the token and manages the connector in Docker.
4. If the public URL shows **Needs attention**, follow the status message and select **Check connections**.

```sh
openteam webhooks enable --provider cloudflare --hostname hooks.example.com
openteam webhooks status
openteam webhooks disable --provider cloudflare
```

The CLI prompts for the token on first setup. For automation, pipe the token through standard input using `--token-stdin`. OpenTeam stores it in the installation's owner-readable `.env`. Disconnecting removes the local token. If a replacement token fails to bring the connector online, OpenTeam restores the previous connector configuration.

Both tunnels can run alongside private Tailscale Serve. They deliver requests while the server is reachable, so use sender retries for outages.

## Public domain with automatic HTTPS

1. Point your domain's DNS record at the server.
2. Allow inbound TCP ports **80** and **443** to the server.
3. Run `openteam setup`, choose **Public domain with automatic HTTPS**, and enter the domain.
4. Setup starts a proxy that gets a certificate for the domain.
5. Enter the `https://` URL in your apps.

If something else on the host already uses ports 80 or 443, stop it first or use your own proxy instead.

## Use your own HTTPS proxy

Choose **Use my existing HTTPS setup** and enter your public hostname. Point your proxy at the local address setup shows, usually `http://127.0.0.1:8787`, and forward both HTTP and WebSocket traffic. Set up the proxy before you confirm, because setup checks the `https://` address at the end.

## Keep it secure

- Use HTTPS for any address that's reachable from the internet.
- Use a strong password. Anyone who signs in can control your bots and their accounts.
- In **Private network** mode, bot screen ports `6200–6299` are open on your local network. Don't forward them from your router.

After you change the connection, run `openteam status` to confirm the new URL, then reconnect your apps. If they can't connect, see [troubleshooting](../manage/troubleshooting.md#the-app-cant-connect).

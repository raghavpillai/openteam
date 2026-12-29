# X

This package connects bots to X's official hosted MCP server at `https://api.x.com/mcp`. It signs in with OAuth 2.0 as your own X account, through an X app you register. Bots can search posts, read your home timeline and mentions, look up accounts and their posts, follow news and trends, and manage your bookmarks, bookmark folders, lists, blocks and mutes. They can't publish posts, reply, like, repost or follow.

X bills API calls to your X developer account's credits, per object returned for reads and per request for writes. Post reads also bill for each post's author, which X attaches automatically, so a read costs about $0.015 per post. The included `x-api` skill has bots check your balance, estimate each request, and ask before anything that costs more than about $0.50.

## Connect

1. Install **X** from **Marketplace**. The **Connect X** card on the plugin's page lists the setup steps and the callback URI to register.
2. In the [X Developer Console](https://console.x.com), create a developer account if needed, then create an app inside a Project. Keep it in the **Pay-per-use** package and the **Production** environment. A standalone app outside a Project gets `client-not-enrolled` on every call.
3. Under **User authentication settings**, turn on OAuth 2.0. Choose **Native App** as the type and **Read and write** as the app permission.
4. Add the callback URI from the **Connect X** card as a callback URI. If your OpenTeam address starts with `http://`, register `http://127.0.0.1:42813/callback` and use the manual sign-in flow: after approving, paste the browser's address into OpenTeam even if the page doesn't load. You can register both.
5. From **Keys and tokens**, copy the **OAuth 2.0 Client ID** (the long string, not the numeric app ID) into OpenTeam. Choose **Save and authorize** and sign in with the X account bots should act as.
6. Add credits under billing in the console. Then run a small read with **Test a tool**, on the plugin's page under **Settings → Advanced settings**, such as `get_users_me` (free).

Sign-in requests these scopes: `tweet.read`, `users.read`, `follows.read`, `space.read`, `mute.read`, `like.read`, `list.read`, `list.write`, `block.read`, `block.write`, `bookmark.read`, `bookmark.write`, `developer.billing.write`, `developer.write` and `offline.access`. The developer scopes let bots read your credit balance; `offline.access` keeps the sign-in refreshed.

## Multiple accounts

Each OpenTeam account signs in one X user and can share the same X app. X keeps one live sign-in per app and user, so authorizing the same X user from another client with this app signs OpenTeam out. Use a separate X app for each client.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| X says "You weren't able to give access to the App" | The client ID is wrong, or OAuth 2.0 is off for the app. |
| Callback or redirect error in the browser | Register the exact callback URI shown on the **Connect X** card on the X app. |
| Connected but no tools, or `client-not-enrolled` | The app must belong to a Project in the Pay-per-use package and the Production environment. Create the app inside a Project (or move it into one), then reauthorize. |
| Calls fail with no credits | Add credits at https://console.x.com. |
| The sign-in page says the sign-in is no longer active | The sign-in link expired after 15 minutes, a newer one replaced it, or the browser opened the callback twice. Start a new sign-in from OpenTeam and approve once. |

## Sources

The `x-api` skill is adapted from the X plugin's guide skill in [cursor/plugins](https://github.com/cursor/plugins), and `skills/x-api/references/pricing.md` is copied unchanged from it. Both are under the MIT license in `LICENSE`. The connection setup is OpenTeam's.

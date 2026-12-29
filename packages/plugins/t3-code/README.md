# T3 Code

Connect an existing [T3 Code](https://t3.codes) environment to OpenTeam through T3's official remote MCP server. The plugin bundles `t3-code`, `t3-threads`, and `t3-setup`; no separate skill installation or bridge process is needed.

Install from Marketplace, paste the full MCP URL from T3's **Use T3 Code in another app (MCP)** or **Copy MCP URL**, then choose **Validate URL and connect**. OpenTeam checks the URL and opens T3's authorization page. No client ID, client secret, or coding-provider API key is required. The account is ready after OpenTeam verifies the authorized connection.

If T3 asks for a one-time code, enter the wizard's current code on T3's authorization page. It expires after five minutes and is not stored as an OpenTeam credential. **Auto** is a T3 access level: it uses the selected provider's automatic review to approve routine actions and asks about others. It is separate from OpenTeam's Automatic callback setting. Read-only access cannot start coding tasks. Choose the access you intend to grant; its scope can include every project on that environment.

T3 must have an authenticated coding provider and the project on its host. Use T3 Connect or an address the OpenTeam server can reach when they run on different computers. Prefer HTTPS; use plain HTTP only on a network you trust, such as a tailnet, because the sign-in token travels with each request. localhost inside a container refers to the container. Keep T3 online, using its background service for unattended work if appropriate.

To work on more than one computer, connect one T3 environment and link the others to it in T3. Turn on **Linked environments** in T3's **Settings → Labs** on every computer, then link them from T3 (on a host without the desktop app, run `t3 environment link` with a pairing code from `t3 pair` on the other host). OpenTeam picks up the new linking tools within a few minutes, without reconnecting. The bot reaches every linked computer through the one account, and each link's access level limits what it can do there. If a linked computer is offline, work on the others continues. A separate plugin account per computer also works, but each account adds the same tools to the bot again.

Try “Fix the upload crash in OpenBot through T3, using a new worktree,” “How is that T3 task going?” or “Stop the T3 upload fix.” OpenTeam's existing executor and saved-progress continuations follow remote runs and deliver results to the original chat. Human execution approvals stay in T3, reached through the returned thread link. A local observer being stopped does not prove the remote run stopped.

If authorization expires, sign in again and reconnect to existing work instead of launching duplicates. Removing a plugin account does not revoke the T3 grant or interrupt jobs; revoke access separately in T3's **Sharing & access**.

This is an OpenTeam integration, not a T3-published package. See [outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) and [permission modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md).

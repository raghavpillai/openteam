# 1Password

An OpenTeam skill for signing in to websites and paying at checkouts with saved logins, one-time codes and payment cards from your 1Password vaults, using the [official 1Password CLI](https://www.1password.dev/cli) and a [service account](https://www.1password.dev/service-accounts/get-started).

| Skill | Use |
| --- | --- |
| `1password` | Find saved logins and cards, and read credentials, one-time codes and card details for sign-ins and checkouts. |

Put the logins and cards in a vault other than Personal, Private, Employee, or the default Shared vault; service accounts can't open those. On 1Password.com, create a service account (Developer → Directory → Other → Create a Service Account) with read access to that vault only, copy its token (shown once), then add the plugin and paste the token. OpenTeam gives the token to every Bot's computer processes as `OP_SERVICE_ACCOUNT_TOKEN`. The skill downloads a checksum-verified CLI (Linux, ARM64/x64) the first time it runs; on macOS, an existing `op` from 1Password's installer or Homebrew is used instead.

Bots and their browser and desktop workers read the username, password, one-time code or card they need and type it into the site. A bot pays with a saved card only for a purchase you asked for, after you approve the exact total. Values a Bot reads appear in its conversation and model context; the token itself is redacted from command output.

1Password limits service accounts to 1,000 reads per hour per token, and Individual and Families accounts to 1,000 requests per day across all service accounts. Bots look up logins only when a task needs one.

Replace the token on the plugin page after rotating it. Uninstalling removes the skill and the token from OpenTeam; revoke the service account at 1Password to end access there.

Pinned CLI: `2.40.0`. For upgrades, take the archives and SHA-256 digests from [1Password's release server](https://app-updates.agilebits.com/product_history/CLI2), update the installer, and recheck `op --help`.

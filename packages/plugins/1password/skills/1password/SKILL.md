---
name: 1password
description: Sign in to websites and pay at checkouts with the user's saved 1Password logins, one-time codes, and payment cards. Use whenever a site asks for a username, password, verification code, card number, or billing address.
---

# 1Password

The 1Password CLI reads items from the vaults shared with the service account configured for this plugin. Run it as `bash <this-skill>/scripts/op.sh` (below, `<op>`); it installs the CLI on first use.

- Logins for a site: `set -o pipefail; <op> item list --categories Login --format json | jq -r '.[] | select(any(.urls[]?; .href | test("example\\.com"))) | [.id, .vault.id, .title] | @tsv'`. Keep `pipefail` enabled so a CLI failure cannot appear to be a successful empty lookup.
- Username and password: `<op> read "op://<vault-id>/<item-id>/username"` and `<op> read "op://<vault-id>/<item-id>/password"`
- One-time code: `<op> item get <item-id> --vault <vault-id> --otp`
- Payment cards: `set -o pipefail; <op> item list --categories "Credit Card" --format json | jq -r '.[] | [.id, .vault.id, .title] | @tsv'`. The title usually names the card.
- A card's details: `set -o pipefail; <op> item get <item-id> --vault <vault-id> --format json | jq -r '.fields[] | select(.value != null and .value != "") | [.label, .value] | @tsv'`. Look for the labels `number`, `verification number` (the CVC or CVV), `expiry date` (year then month, such as 203012 or 2030/12; type it the way the checkout asks), `cardholder name`, and `type`.
- Billing name and address: the same two commands with `--categories Identity`.
- Connection and shared vaults: `<op> whoami` and `<op> vault list`. If the token is missing or rejected, the user adds or replaces it in Marketplace → 1Password.

If a read-only lookup fails with a connection reset, broken pipe, or connection timeout, wait two seconds and retry that lookup once before asking the user for login details. Preserve the failed attempt in your report. If it fails again, report the actual error; a transport failure does not establish a wrong password or revoked vault access. Do not retry authentication rejections or rate limits, and do not replay website actions, writes, or an entire task.

## Paying with a saved card

When the user has asked you to buy, book, or pay for something and the checkout needs a card, use a card saved here instead of asking them to type one or handing them the screen. A site's own saved payment method still comes first when the purchases skill says so, unless the user asked for their 1Password card. The user keeps the card here so that you can pay with it: reading it with the commands above and typing it into the checkout is the intended way, and no autofill extension, wallet, form, or other handoff is needed.

- With one card saved, use it. With several, use the one the user named or already chose for this purchase; otherwise ask once which card, by title and last four digits.
- Enter the number, expiry, security code, and name into the checkout's own card fields, including fields the payment provider embeds in the page. Fill the billing address from an Identity item or from what the user has told you. A browser worker given this task reads the card itself with the commands above.
- The details go into the checkout and nowhere else: never into chat, a report, memory, or a file. Refer to a card by its title and last four digits.
- Reading a card does not approve a purchase. The user approves it as the purchases skill says, at the total or in advance, and a purchase they have already approved needs no second approval.
- If no card is saved, or the checkout rejects it, say so and continue down the purchases skill's order.

1Password limits a service account to 1,000 reads per hour, and Individual or Families accounts to 1,000 requests per day across all service accounts, so read items when needed rather than repeatedly listing the vault.

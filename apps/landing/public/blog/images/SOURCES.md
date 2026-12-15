# Blog images

Images used in blog posts. Rasters wider than 1600 px were scaled down to 1600 px, and some were converted between PNG, JPEG and WebP. Unless noted below, none were cropped or edited. Third-party images were retrieved on 2026-10-12 and 2026-10-13. Each post captions them with their owner.

## OpenTeam

- `openteam-desktop.png`: the macOS desktop app with a bot's chat, a live preview of its screen and a routine. Scaled from `docs/images/openteam-desktop.png`.
- `openteam-desktop-mobile.png`: the desktop and iPhone apps showing the same conversation. Copied from `docs/images/openteam-desktop-mobile.png`.

Staged screenshots for the call4me guide render the shipping desktop components in a local browser fixture with synthetic data (fictional businesses, people, 555 phone numbers and a dummy token), captured at 2× on 2026-10-15 and scaled to 1600 px wide:

- `openteam-add-custom-mcp-call4me.png`: the Add custom MCP form filled in for call4me.
- `openteam-call4me-bearer-token.png`, `openteam-call4me-connection.png`, `openteam-call4me-activity.png`: the call4me plugin dialog with the Bearer token field, the connected account and tool list, and the Activity log.
- `openteam-call4me-call-chat.png`: a bot chat calling a fictional internet provider.
- `openteam-call4me-routine.png`: a routine that calls a fictional pharmacy weekly.

Staged screenshots for the Tailscale HTTPS guide use the same method with a made-up machine and tailnet (`office-server.tail1a2b3c.ts.net`), captured on 2026-10-15:

- `openteam-remote-access-tailscale.png`, `openteam-remote-access-tailscale-panel.png`: Settings → Server → Remote access with Tailscale HTTPS configured.
- `openteam-remote-access-tailscale-enable.png`: the same section before enabling.
- `openteam-remote-access-remote-commands.png`: the section for a remote server, listing the commands to run on the host.
- `openteam-login-tailscale-url.png`: the desktop sign-in screen with the tailnet HTTPS address.

Staged screenshots for the Google Docs, Sheets and Slides guide use the same method with a fictional coffee roaster and made-up documents, captured on 2026-10-18:

- `openteam-google-plugins.png`: the plugin manager with the Google Docs, Sheets, Slides, Drive, Gmail and Calendar plugins connected.
- `openteam-sheets-routine-chat.png`: a bot's weekly update to a Google Sheet beside its Monday routine.
- `openteam-deck-two-designs.png`: a bot offering two title-slide designs before building a deck.

Staged screenshots for the iMessage guide use the same method, with fictional people, businesses and conversations, captured on 2026-10-19:

- `openteam-imessage-catch-up-chat.png`: a bot summarizing texts since the morning, then replying in an existing conversation.

Staged screenshots for the Claude Duet comparison use the same method, with fictional people, businesses, invoices and `example.com` addresses, captured on 2026-10-21:

- `openteam-morning-brief-routine.png`: a bot creating a weekday 7:30 AM morning-brief routine from a chat request, with the routine panel open.
- `openteam-morning-brief-chat.png`: the routine's morning brief of meetings, emails, an invoice and a Slack request that need attention.
- `openteam-email-draft-approval.png`: an email reply draft card waiting for Send, with the Needs approval setting.

Staged screenshots for the self-hosting guide use a made-up home server (`192.168.1.20`) and user (`sam`), captured on 2026-10-21. The desktop screens are the shipping first-run wizard (`apps/desktop/test/browser/fixture.html?page=model-onboarding`) walked in a local browser against a synthetic API fixture, with OpenRouter model IDs read from OpenRouter's public model list that day. The terminal screens are the shipping CLI renderers (`renderSetupSession`, `createSetupPresentation`, `renderCompactDoctor`) fed the same sample values and drawn in a terminal frame; the setup header, which shows the release version, is left out:

- `openteam-install-setup-connection.png`: the Connection step of `openteam setup`, with Private network and a detected private address.
- `openteam-install-setup-ready.png`: the end of setup, with the server address, username and app links.
- `openteam-install-server-check.png`: the desktop app's first-run server check.
- `openteam-install-model-test.png`: a passed model test with OpenRouter's Auto Router.
- `openteam-install-first-bot.png`: the Create your first bot screen.

Screenshots for the local-models guide are real captures, not staged. They come from the shipping desktop renderer, run in a local browser against a throwaway OpenTeam test server whose bots used Qwen 3.5 4B on Ollama, on 2026-10-21. The chat shows the model's actual replies:

- `openteam-local-models-settings.png`: Settings → Server → Model with Ollama as the provider and the `qwen3.5-agent:latest` model.

Screenshots for the iPhone Duo guide come from the shipping iPhone app, built in Debug from the commit of the TestFlight beta testers had on 2026-10-24 with Xcode 27.1, and run in Xcode's iPhone Duo simulator (iOS 27.1) against a local fixture server with fictional bots and conversations. The bot desktop in the computer view is the 2026-09-12 capture `/screenshots/linux-vendor-review.png`, streamed through a local VNC fixture. Captured on 2026-10-26 and framed in a plain device outline:

- `iphone-duo-openteam-unfolded.png`: the inner display, with the conversation list beside a Researcher chat.
- `iphone-duo-openteam-folded.png`: the outer display, with the conversation list and a group chat.
- `iphone-duo-openteam-computer.png`: a bot's computer on the inner display with the Take control menu open.

Screenshots for the tested roundup of open-source Grok Bot alternatives are real captures from our own test on 2026-10-26. Each project was installed on one Mac with its own install path, used with test accounts, bots named Scout and Ada and one OpenRouter model, and captured from the running app (headless Playwright or the app's debugging port). Each shows the project's own interface, credited to the project in the caption:

- `rakazo-bot-screen-panel.png`: Rakazo (Apache-2.0), `edge` images at commit `ccbfe31`, with Scout's chat beside its screen panel.
- `mausbot-bot-handoff.png`: MausBot (Apache-2.0 core), Mac app v0.1.127, with Scout handing work to Ada.
- `open-duet-team-panel.png`: Open Duet (Apache-2.0), 0.4.1 from source at commit `743d014`, with its My team panel open.
- `openteam-scout-ada-handoff.png`: the OpenTeam desktop app on an isolated test server, with the test bots' real replies.
- `nightly-openbot-sign-in.png`: nightly-labs OpenBot (PolyForm Noncommercial 1.0.0), Mac app v0.51.1, at its required sign-in screen.

Screenshots for the n8n comparison are real captures from our own test in late October 2026 on one cloud VM: n8n Community Edition 2.45.4 in Docker beside OpenTeam's current release, with a throwaway n8n owner account and a temporary bot named Scout. The n8n editor captures were taken with headless Playwright at 2× and scaled to 1600 px; the nodes were arranged in two rows before capture so their labels stay legible. They show n8n's own interface and are credited to n8n in the caption:

- `n8n-workflow-hn-digest.png`: the Hacker News digest workflow after a run.
- `n8n-workflow-quotes-http-only.png`: the quotes workflow, for the JavaScript page and the login, after a run.
- `n8n-mcp-server-trigger.png`: the MCP Server Trigger's settings, showing a credential name and no token.
- `openteam-hn-digest-routine.png`: the OpenTeam desktop app's own components rendered with the test's real messages, a staged clock and sample sidebar bots.
- `openteam-bot-browser-quotes-login.png`: a real 1280×800 frame of Scout's screen on the quotes.toscrape.com practice site. The browser's extension icons were painted over.

Diagrams and charts for the engineering posts were drawn for this blog in HTML and SVG on a 1,000 px canvas, rendered at 2× and scaled to 1600 px wide. Numbers come from the source code. Each post's version frames share one template, so each component stays in the same place as the design grows:

- `memory-design-overview.png`: the memory design's steps, and the first step compared with the final design.
- `memory-design-v0.png` to `memory-design-v3.png`, `memory-design-step-v4.png`, `memory-design-step-v5.png`: the memory design at each step.
- `memory-design-paths.png`, `memory-design-four-scopes.png`: the final write and read paths, and the four memory scopes.
- `agent-messaging-steps.png`: the messaging design's steps, and the first step compared with the final design.
- `agent-messaging-v0.png`, `agent-messaging-step-v1.png`, `agent-messaging-v2.png` to `agent-messaging-v4.png`, `agent-messaging-step-v5.png`: bot-to-bot messaging at each step.
- `agent-messaging-room.png`, `agent-messaging-delivery.png`, `agent-messaging-priorities.png`, `agent-messaging-three-patterns.png`: a group chat round, the delivery path, mailbox priorities and the three communication patterns.
- `bot-computer-step-v0.png`, `bot-computer-v1.png`, `bot-computer-step-v2.png`, `bot-computer-step-v3.png`: a bot's computer at its first four steps.

Diagrams for the Claude Duet comparison use the same method. Claude Duet facts come from Anthropic's announcement and help center on 2026-10-21; OpenTeam facts come from its docs and code:

- `claude-duet-morning-brief.png`: an OpenTeam morning-brief routine from schedule to sent reply.

Diagrams for the iPhone Duo guide and the Meta Muse safety explainer use the same method. iPhone Duo facts come from Apple's newsroom and developer pages; Muse facts come from Meta's newsroom, engineering post, help center and privacy policy, checked on 2026-10-25; OpenTeam facts come from its docs and code:

- `iphone-duo-openteam-layouts.png`: where the iPhone app's controls sit folded, unfolded and unfolded in portrait.
- `roundup-six-projects-results.png`: the results of the 2026-10-26 install and task test, from our test logs.

Diagrams for the n8n comparison use the same method. n8n facts come from its docs, pricing page and repository, checked in late October 2026; results come from our test logs:

- `n8n-openteam-job-results.png`: what happened when n8n and OpenTeam got the same jobs.
- `n8n-openteam-bridges-tested.png`: three ways to connect n8n and OpenTeam, two tested end to end and one checked in code.

Staged screenshots for the October 28 to November 10 posts use the same method: the desktop components of OpenTeam's current release rendered in a local browser fixture, captured at 2× on 2026-11-10 and scaled to 1600 px wide. Names, people, banks, figures and times are made up; where a caption says a reply is real, the bot's text is copied word for word from our test runs:

- `openteam-imessage-catch-up-sent-card.png`: a bot replying in an existing conversation, with the Sent card the app records for an allowed text. Replaces `openteam-imessage-catch-up-chat.png` in the iMessage guide.
- `openteam-messages-send-card.png`: a Send this message? card with Send, Always allow and Discard. Apple's Messages icon isn't included, so the app's fallback icon shows.
- `openteam-messages-settings-allowed-recipients.png`: Settings, Computer, with Messages on and an Allowed recipients list.
- `openteam-messages-permissions-dialog.png`: the macOS permissions window for Messages.
- `openteam-research-bot-computer-routine.png`: a bot that signed in to a site and set up a weekly routine; the screen preview reuses `/screenshots/linux-dashboard.png`.
- `openteam-marketplace-plugins.png`: the Marketplace, with its catalog built from the release's plugin manifests and icons.
- `openteam-plaid-plugin-page.png`: the Plaid plugin's page, from the release's real manifest.
- `openteam-plaid-secret-request.png`, `openteam-plaid-hosted-link-connected.png`, `openteam-plaid-spending-summary.png`: setting up Plaid and asking about spending, with an invented bank, invented figures and a placeholder link.
- `openteam-terra-data-job-chat.png`: GPT-6.1 Terra's real reply to the data task.
- `openteam-model-settings-gpt-6-1-terra.png`, `openteam-model-settings-fable-5-2-reasoning.png`: Settings, Model with OpenRouter; the model list is the test server's real OpenRouter list.
- `openteam-fable-5-2-research-reply.png`: Claude Fable 5.2's real reply to the research task.
- `openteam-gemini-4-carbon-hn-digest.png`: Gemini 4 Carbon's real routine replies and Test run digest.
- `ai-agent-errands-bot-asks-first.png`: the child care bot's real messages and its real question card, with two progress updates left out; the other bots are sample data.
- `openteam-qa-engineer-handoff.png`: the QA bot's real messages and handoff markers, with some progress messages left out; the other bots are sample data.

Captures from our own test server for those posts, made on 2026-11-10 on a local OpenTeam server running the current release, with throwaway bots:

- `fable-5-2-bot-penguins-chart.png`, `gemini-4-carbon-bot-penguins-chart.png`: the charts the bots saved for the data task, unmodified. The data is the Palmer Penguins dataset.
- `server-security-check-bot-terminal-trivy.png`: a terminal on the test bot's own desktop, captured from its screen and cropped to the Trivy counts.
- `claude-code-backdoor-mac-checks.png`: real zsh output of the post's check commands, run against a throwaway home folder with fake placeholder files and no real keys.
- `ai-agent-errands-bot-browser-texas.png`: a bot's own Chromium on the Texas HHS child care licensing record, captured read-only over Chrome DevTools during the run. The page is the State of Texas's, credited in the caption.
- `openteam-research-bot-browser-mailgun.png`: a research bot's Chromium on Mailgun's public pricing page, captured the same way.
- `ai-agent-errands-budget-chart.png`: the chart the budget bot made from our made-up bank export, only resized.

Diagrams and charts for those posts use the diagram method above. Model results come from our six-task test on 2026-11-10, using OpenRouter's billed cost per call; OpenTeam facts come from its code and docs; other facts come from each company's own pages, linked in the posts:

- `terra-sol-agent-scorecard.png`, `terra-sol-cost-per-task.png`, `glm-5-3-vs-sol-agent-scorecard.png`, `claude-fable-5-2-vs-opus-5-5-task-scores.png`, `claude-fable-5-2-effort-cost-and-time.png`, `fable-carbon-sol-agent-scorecard.png`, `ai-agent-model-cost-time-per-task.png`: test results per model.
- `openteam-bot-to-bot-message-gates.png`: how a bot treats a teammate's message, from the code.
- `glm-5-3-api-vs-self-hosted-monthly-cost.png`, `self-host-glm-decision-flow.png`: GLM-5.3 by API vs self-hosted, from our billed costs, Together AI's GPU prices and vLLM's recipes, read 2026-11-10.
- `text-ai-agent-imessage-paths.png`: where a text to an OpenAI dot and to an OpenTeam bot goes.
- `xai-bot-openteam-october-comparison.png`, `xai-bot-october-timeline.png`: Grok Bot and OpenTeam on October 30, and Grok Bot's October.
- `claude-code-extension-backdoor-timeline.png`, `claude-code-backdoor-laptop-vs-bot-computer.png`: the extension backdoor's timeline and where its payload ran.
- `linux-root-bugs-which-kernel-to-patch.png`, `linux-root-bugs-host-checklist.png`: the layers of a bot computer, and a host checklist.
- `server-security-check-results.png`, `server-security-check-traffic-rules.png`: what the security-check bot found, and how bot traffic reaches a target.
- `claude-finance-bank-data-flow.png`: where bank data goes in Claude Personal Finance and with OpenTeam's Plaid plugin.
- `compaction-design-v0.png`, `compaction-design-step-v1.png`, `compaction-design-v2.png` to `compaction-design-v5.png`, `compaction-design-step-v6-fit.png`, `compaction-design-every-call.png`: the compaction design built up step by step, from the code.
- `compaction-prompt-growth-run.png`: one long task's prompt size and cost per model call, from the bot's session file.
- `ai-agent-three-errands-results.png`: what five errand bots finished, and what was left for a person.
- `perplexity-teammates-openteam-comparison.png`, `perplexity-teammates-jobs-results.png`: Perplexity Teammates and OpenTeam side by side, from Perplexity's own pages, and the four jobs we ran on OpenTeam.


## OpenTeam images for the posts dated November 11 to December 14

Made on 2026-12-14. "Diagram" and "Chart" mean drawn for this blog with the diagram method above, from the sources the post links or from our own test results. "Image" means a capture of the shipping OpenTeam apps or of a file a bot made, on a local throwaway OpenTeam server with throwaway bots, unless the line says otherwise. People, companies, messages and accounts in these captures are made up, and `.example` addresses don't exist. Each line below is the caption the post uses. Engineering diagrams show OpenTeam's own design at each step.

Is Meta Muse available in your country? The list, and your options:

- `meta-muse-49-countries-rollout.png`: Eight launches in three months, then 41 more countries in a week. Method: release dates from Apple's lookup service for each national App Store, plus Liechtenstein from Meta's list. Chart: OpenTeam.
- `meta-muse-alternatives-by-country.png`: Eight countries without Muse, and the agents you can use there. Diagram: OpenTeam, from Anthropic's, OpenAI's and Google's country lists.

Giving every AI agent its own computer: desktops, takeover and sign-ins:

- `bot-computer-takeover-v4.png`: v4. Live viewing through one-use tickets, and control that lasts until you give it back. Diagram: OpenTeam.
- `bot-computer-takeover-v5.png`: v5. Sign in once on any screen; every bot is signed in. Diagram: OpenTeam.
- `bot-computer-takeover-v6.png`: v6. Bots can install packages and run VPN clients as root. Diagram: OpenTeam.
- `bot-computer-takeover-v7.png`: v7. A runaway process hits its own desktop's ceiling first. Diagram: OpenTeam.
- `bot-computer-design-container.png`: Where we ended up. Everything a bot touches lives in one container, and the server sits between it and your apps. Diagram: OpenTeam.
- `bot-computer-design-steps.png`: Card image: A ladder of eight steps for an AI agent's computer, from a shell on your own machine to the design OpenTeam runs today, above a table comparing the first step with the final design. Diagram: OpenTeam.

OpenTeam vs Claude Duet: an open-source Claude Duet alternative you run yourself:

- `claude-duet-vs-openteam-december.png`: Where Claude Duet and OpenTeam differ, as of December 14, 2026. Diagram: OpenTeam, from Anthropic's help center and pricing page.
- `claude-duet-openteam-where-runs-december.png`: Duet is a service in Anthropic's cloud. OpenTeam runs on your machine and sends prompts to the model you choose. Diagram: OpenTeam.
- `claude-duet-urgent-email-december.png`: An urgent email at 10:12 AM: Duet sees it at its next check, OpenTeam's email routine within about a minute. Diagram: OpenTeam.

Is Meta Muse safe? What it can see, and what self-hosting changes:

- `meta-muse-what-it-can-reach-december.png`: Everything that leaves Muse's VM passes through Sentinel, but the list grows with every connector. Diagram: OpenTeam, from Meta's documentation.
- `meta-muse-vs-openteam-data-december.png`: Self-hosting moves storage to your machine, and you pick where prompts go. Diagram: OpenTeam.

What Grok Bot costs under The X Subscription, vs running your own:

- `x-subscription-plans-table-december.png`: Grok Bot starts at Premium. Diagram: OpenTeam.
- `x-subscription-vs-self-hosted-monthly-cost-december.png`: Our estimates, using the per-task costs above. Diagram: OpenTeam.

AI agent on a VPS: when to browse from your home internet:

- `ai-agent-vps-home-connection-path.png`: The bots don't move. Only the last step to the website does. Diagram: OpenTeam.
- `openteam-computer-network-settings.png`: The order is the priority. The exit IP stays blurred until you reveal it. Sample data. Image: OpenTeam.
- `ai-agent-home-connection-load-times.png`: One to four extra seconds per errand. The bot's own thinking time comes on top, on either route. Source: our measurements. Diagram: OpenTeam.
- `ai-agent-home-connection-data-use.png`: Half of each bar is the page going back up to the server. Weather is large because of its radar images. Source: our measurements. Diagram: OpenTeam.

Self-hosted Claude Managed Agents vs OpenTeam: what runs where:

- `self-hosted-managed-agents-who-runs-each-part.png`: Read across a row to see who runs that part. Diagram: OpenTeam.
- `managed-agents-file-vs-openteam-new-bot.png`: A file and a command for developers, or a name and a face. Left: text from Anthropic's quickstart. Image: OpenTeam.
- `self-hosted-managed-agents-openteam-data-flow.png`: One task, followed from the person to the model and back. Diagram: OpenTeam.
- `self-hosted-managed-agents-differences-count.png`: Twenty-five differences, in three groups. Data: our count from Anthropic's docs on November 12. Diagram: OpenTeam.

Connect WhatsApp to a self-hosted AI agent and clear a busy inbox:

- `whatsapp-ai-agent-three-routes.png`: The first and third columns use your existing account. The middle one is for businesses with a number of their own. Diagram: OpenTeam.
- `openteam-whatsapp-link-device-screen.png`: The linking screen in the desktop app. We replaced the live QR code with a placeholder before taking the capture. Image: OpenTeam.
- `openteam-whatsapp-inbox-reply-drafts.png`: The first list from the answer. Drafts offer a choice when the decision is yours, like which visit time suits the plumber. Sample data. Image: OpenTeam.
- `whatsapp-ai-agent-unread-triage-chart.png`: More than half of the unread messages came from two groups that needed no reply at all. Sample data. Diagram: OpenTeam.
- `whatsapp-agent-message-keys-path.png`: Your account keys stay in the middle box. Messages a bot opens go on to the model. Diagram: OpenTeam.

Give an AI agent your spreadsheets, PDFs and photos:

- `pdf-table-to-excel-preview.png`: This table was printed across three pages of a PDF. All 55 rows matched the report. Image: OpenTeam.
- `csv-to-chart-by-ai-agent.png`: Made by the bot from the CSV. We compared all 22 bars with our own counts, and every one matched. The four shaded days have no records. Image: made by an OpenTeam bot.
- `ask-ai-agent-about-pdf.png`: The table prints spending in thousands. The bot converted it, and it gave both page numbers: 38 as printed, 46 in the viewer. Image: OpenTeam.
- `twenty-photos-sorted-by-ai-agent.png`: All 20 went into the right group. The bot wrote "likely" next to species it couldn't be sure of. Photos: public domain, via Wikimedia Commons. Image: OpenTeam.
- `check-excel-live-formulas.png`: We ran this check on a workbook a bot sent back. The total moved by exactly the amount we'd worked out by hand. Diagram: OpenTeam.

Rakazo vs OpenTeam: how two open-source agent teams work inside:

- `rakazo-vs-openteam-agent-loop.png`: The teal box is the agent itself. Everything else follows from where it sits. Diagram: OpenTeam.
- `openteam-bot-desktop-libreoffice-calc.png`: An OpenTeam bot made this packing list, then opened it in LibreOffice on its own desktop. Select Take control to use the mouse yourself. Image: OpenTeam.
- `rakazo-openteam-docker-images-contents.png`: The two bot computers ship different tools, and Pi sits in a different image in each. Compressed ARM64 sizes, Rakazo v0.11.0 and OpenTeam's current release. Diagram: OpenTeam.
- `ai-agent-email-approval-paths.png`: Both projects can hold an email for you. OpenTeam's card is also the editor. Diagram: OpenTeam.

AI agents and maps: OpenStreetMap tested, Google Maps priced:

- `ai-agent-map-edinburgh-walk.png`: One message in, one walkable plan out: 1.92 km, four stops, a distance for every leg. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.
- `ai-agent-map-distances-second-router.png`: Long legs barely differ. The big percentages are short city walks: the 38% gap is 87 m. Our measurements, one run per leg; second router: OSRM at routing.openstreetmap.de. Diagram: OpenTeam.
- `ai-agent-map-marfa-dinner.png`: Marfa has 24 food and drink places on OpenStreetMap, and only four list hours. The bot filled in the rest from the venues' sites. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.
- `ai-agent-map-paris-pharmacies.png`: The quickest kind of question: 14 seconds, three pharmacies, and a note that the distances are straight lines. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.
- `google-maps-api-cost-ai-agent-questions.png`: Photos cost more than searches at every paid size shown. Estimate from Google's published prices and our own measured search count. Diagram: OpenTeam.
- `openstreetmap-ai-agent-data-flow.png`: Each service sees one piece of the question. Your model provider sees the conversation, as it does for any task. Diagram: OpenTeam.
- `ai-agent-map-london-step-free-cafe.png`: The entrance is tagged step-free, and the bot says plainly that it hasn't verified the walk. Map data © OpenStreetMap contributors, tiles by OpenFreeMap. Image: OpenTeam.

Microsoft Copilot Autopilot vs OpenTeam: cost and access compared:

- `copilot-autopilot-openteam-monthly-cost.png`: Autopilot bars use a $20 credit limit per person, the smallest Microsoft suggests. Our arithmetic, from its list prices and our own test runs. Diagram: OpenTeam.
- `copilot-autopilot-per-person-openteam-per-server.png`: Autopilot multiplies with people. OpenTeam multiplies with bots. Diagram: OpenTeam.
- `copilot-autopilot-access-checklist.png`: The first four are about your company and licenses. The last three are admin settings. Data: Microsoft Learn. Diagram: OpenTeam.
- `openteam-marketplace-google-notion-linear.png`: Part of the plugin marketplace on a test server. Image: OpenTeam.

GPT-6.2 Sol vs GPT-6.1 Sol for AI agents: 36 runs at the same price:

- `gpt-6-2-sol-vs-6-1-sol-run-times.png`: Look at the gaps between the colours. Only the data job has runs that overlap. Diagram: OpenTeam.
- `openteam-gpt-6-2-sol-cron-task.png`: GPT-6.2 Sol on the hard coding job. Its first tests passed, a second method agreed, and it still went looking for one more edge case. We renamed the bot for the picture. Image: OpenTeam.
- `gpt-6-2-sol-medium-effort-benchmarks.png`: Six of the ten benchmarks with medium-effort scores for both models. The bottom row goes the other way. Data: OpenAI. Diagram: OpenTeam.
- `openteam-settings-gpt-6-2-sol.png`: The whole migration is the third row. Captured from our test server. Image: OpenTeam.

An AI agent for Gmail that drafts replies and waits for your Send:

- `gmail-ai-agent-batch-review.png`: Working down a batch. Each card you finish folds to one line, and the next one is ready below it. Sample data. Image: OpenTeam.
- `gmail-ai-agent-approval-settings.png`: Read the orange boxes before you change the menu. Those are the two ways a bot can send without you. Diagram: OpenTeam.
- `gmail-ai-agent-approval-menu.png`: The menu sits in the corner of every email card. The check mark shows what applies now. Sample data. Image: OpenTeam.
- `gmail-ai-agent-auto-approved.png`: What a send without your click looks like. The card names the rule that allowed it. Sample data. Image: OpenTeam.
- `gmail-ai-agent-edit-draft.png`: The highlighted sentence is ours, typed on the card. Send delivers what the card says at that moment. Sample data. Image: OpenTeam.
- `gmail-ai-agent-attach-pdf.png`: Attachments sit on the card, and you can open them before sending. Sample data. Image: OpenTeam.
- `gmail-ai-agent-test-results.png`: All 72 reply-or-leave decisions matched the key. Source: our test runs. Diagram: OpenTeam.
- `gmail-ai-agent-skipped-list.png`: Ask for the skipped list. It's how you catch an email that should have had a reply. It counts 26 messages: our 24 test emails, plus two older ones already answered, which are among the 12 it left. Sample data. Image: OpenTeam.
- `gmail-ai-agent-hidden-instruction.png`: The bot read both and quoted from the price list. Sample data. Diagram: OpenTeam.

Using Signal with an AI agent: what stays private and what doesn't:

- `signal-ai-agent-what-bot-can-read.png`: Blank entries stop a removed message from coming back if it's delivered twice. Diagram: OpenTeam.
- `signal-ai-agent-who-can-read-message.png`: The group of people and machines that can read a message grows at steps 2 and 4. Diagram: OpenTeam.
- `signal-ai-agent-messages-sent-to-model.png`: Four messages were disappearing or view-once, and neither bot could see them. Sample data. Diagram: OpenTeam.
- `openteam-signal-group-question.png`: The narrow question still got a complete answer from one group's 16 messages. Sample data. Image: OpenTeam.
- `openteam-signal-link-device-screen.png`: Anyone who scans this code with their phone changes which account gets linked, so keep it to yourself. We hid ours. Image: OpenTeam.
- `signal-plugin-install-disk-time.png`: Disk use peaks while the downloads unpack, then settles before the code appears. Diagram: OpenTeam.

MausBot vs OpenTeam: five jobs, one model, three rounds each:

- `openteam-scout-saucedemo-checkout.png`: Scout's desktop after the same checkout in a separate chat, left on the page for us to look at. Image: OpenTeam.
- `cabin-trip-spreadsheets-two-agents.png`: Round one's files, opened in LibreOffice. OpenTeam's is on top. Files made by the bots. Image: OpenTeam.
- `mausbot-openteam-where-bots-live.png`: OpenTeam includes the bots' computer. MausBot lets you choose one for each bot. From both projects' docs. Diagram: OpenTeam.

Run your coding agents from chat with T3 Code:

- `t3-code-mcp-request-times.png`: The teal bars include the coding agent's own work; the gray ones are the bot reading or stopping threads. Source: our test runs. Diagram: OpenTeam.
- `t3-code-openteam-how-it-fits.png`: The bot never signs in to Claude or Codex. Those sign-ins stay in T3 Code. Diagram: OpenTeam.
- `t3-code-access-levels.png`: T3 Code enforces this itself, so a bot can't start a thread with more freedom than you granted. Source: our calls to T3 Code 0.1.11. Diagram: OpenTeam.
- `coding-agent-fix-from-chat.png`: The fix stayed uncommitted until we asked for a commit. Demo repository. Image: OpenTeam.

How a scheduled AI agent survives an outage:

- `scheduled-agent-design-ladder.png`: Eight steps, and what each end of the ladder does on a bad morning. Diagram: OpenTeam.
- `scheduled-agent-simulated-wrong-runs.png`: A simulation with deliberately harsh, made-up fault rates, not a measurement of OpenTeam. Chart: OpenTeam.
- `scheduled-agent-v0-cron.png`: v0: if the machine is off at 9:00, nothing happens and nothing says so. Diagram: OpenTeam.
- `scheduled-agent-v1-saved-schedule.png`: v1: the schedule survives a restart, and so does the urge to start over. Diagram: OpenTeam.
- `scheduled-agent-v2-occurrence-row.png`: v2: no run starts twice, but a dead one blocks the rest. Diagram: OpenTeam.
- `scheduled-agent-v3-lease.png`: v3: the lease says who's working, and when to stop believing it. Diagram: OpenTeam.
- `scheduled-agent-v4-retry-before-acting.png`: v4: the third attempt gets through, and only one email goes out. Diagram: OpenTeam.
- `scheduled-agent-v5-fence-late-answers.png`: v5: the worker that slept through its lease has nothing to say. Diagram: OpenTeam.
- `scheduled-agent-v6-stop-is-final.png`: v6: every later attempt reads Stop first. Diagram: OpenTeam.
- `scheduled-agent-v7-handoff.png`: v7: the work stays in one place and the message arrives in another. Diagram: OpenTeam.
- `scheduled-agent-run-lifecycle.png`: The normal path on the left, the bad morning on the right. Diagram: OpenTeam.

Let an AI agent sign in for you: 1Password, 2FA and handoffs:

- `ai-agent-login-test-results.png`: 27 runs on GPT-6.2 Sol at medium reasoning, all on one Mac. Every one ended signed in. Source: our test runs. Diagram: OpenTeam.
- `ai-agent-login-what-model-sees.png`: The same login, six ways. The label on the right is the one to choose by. Diagram: OpenTeam.
- `ai-agent-shared-sign-in.png`: The second bot never had the login. The first bot's sign-in was enough. Image: OpenTeam.
- `ai-agent-take-over-request.png`: We asked for the handoff here. Bots also send this card on their own when a step needs a person. Image: OpenTeam.
- `ai-agent-take-over-sign-in.png`: Our hands on the bot's browser. The bar at the bottom says who has control. Image: OpenTeam.
- `ai-agent-secure-login-form.png`: The form names the fields it found on the page. This is a practice site's published login. Image: OpenTeam.

Automate your month-end close with AI: a checklist for Ramp:

- `month-end-close-agent-vs-person.png`: Every step ends with a person. The agent's job is to make the first six short. Diagram: OpenTeam.
- `openteam-ramp-plugin-page.png`: The plugin page before it's connected. Image: OpenTeam.
- `ramp-month-end-planted-problems.png`: The 44 problems we planted, and the money behind them. Sample data: a made-up company. Diagram: OpenTeam.
- `ramp-month-end-ai-agent-findings.png`: The bot's own words. Its note about August and September describes our stand-in program, not Ramp. Sample data. Image: OpenTeam.
- `ramp-month-end-routine-schedule.png`: One message set up both runs. We didn't wait for the 1st to see it fire. Sample data. Image: OpenTeam.

10 AI agents with their own computer, compared:

- `ai-agent-computers-compared.png`: Based on each maker's published pages. Manus gives you a terminal rather than a screen, and Perplexity keeps session files for 30 idle days. Diagram: OpenTeam.
- `ai-agent-computer-price-per-month.png`: List prices in US dollars before tax. The Copilot figure is billed yearly. The server price is DigitalOcean's. Diagram: OpenTeam.
- `openteam-agent-desktop-memory.png`: The total is higher than the parts because the screen itself uses more memory once windows are open. Measured on our test server. Diagram: OpenTeam.
- `openteam-agent-computer-live-screen.png`: The bot's screen after the task, seen from the desktop app. Web page: Debian. Image: OpenTeam.

An AI price tracker that ignores fake discounts: setup and test:

- `ai-price-tracker-test-results.png`: Teal marks the prices that triggered an alert. The backpack went up first, then came "18% off" back to its old price, and stayed quiet. Sample data: a made-up shop. Diagram: OpenTeam.
- `ai-price-tracker-fake-discount-traps.png`: The headphones never sold for $249 on our shop. A tracker that trusts the badge would have called that 28% off. Sample data: a made-up shop. Image: OpenTeam.
- `ai-price-tracker-alerts-openteam.png`: Every alert carries the two numbers that matter: the price now and the lowest one logged before it. Sample data: a made-up shop. Image: OpenTeam.
- `is-it-a-real-deal-price-history-check.png`: The third question is the one a badge can't answer. Diagram: OpenTeam.
- `ai-price-tracker-cost-per-month.png`: Three checks a day by script costs about $6 a month. Computed from our measured cost per check and a 30-day month. Diagram: OpenTeam.
- `ai-price-tracker-routine-schedules.png`: One sentence became two schedules that don't overlap on Fridays. The labels on the right are ours. Sample data: a made-up shop. Image: OpenTeam.

How to give an AI agent a voice note it can act on:

- `voice-note-ai-agent-spoken-vs-typed.png`: Twice the words, and every instruction followed. We wrote the spoken transcripts ourselves. Sample data. Image: OpenTeam.
- `voice-note-brief-what-the-bot-caught.png`: Look at the brackets: a rule, then an exception to it, both followed. Sample data. Image: OpenTeam.
- `voice-note-recording-and-bot-reply-iphone.png`: “An hour, uh, no, make it half an hour” became 2:30. The voice is synthetic and we supplied the transcript. Sample data. Image: OpenTeam.
- `voice-note-path-iphone-to-agent.png`: The audio makes one round trip to your transcription provider and isn't saved or attached to the chat. Diagram: OpenTeam.
- `voice-note-speaking-vs-typing-seconds.png`: Speaking wins on all ten, by the least on the shortest typed brief. Our word counts, published speeds. Chart: OpenTeam.

Put an AI agent on your iPhone's Action button:

- `iphone-action-button-choose-shortcut.png`: Choose the bot inside the shortcut, so the button never has to ask you which one. Captured on Apple's iPhone simulator. Image: OpenTeam.
- `iphone-action-button-ai-agent-recipes.png`: All five, as they look in the Shortcuts editor. Swap Desk for your own bot's name. Image: OpenTeam.
- `action-button-receipt-to-spreadsheet.png`: How the result looks in the desktop app. The last line comes from the routine in shortcut 5. Sample data. Image: OpenTeam.
- `iphone-action-button-reply-times.png`: Time from your server receiving the request to the bot's finished reply. A bigger job takes longer, and you don't wait for it. Chart: OpenTeam.
- `iphone-action-button-press-to-reply.png`: For a task or a routine, OpenTeam stays in the background and the answer waits in the chat. Diagram: OpenTeam.

Cursor is now Grok Build: what changes for Grok Bot users:

- `cursor-rename-what-changes-for-bots.png`: Four rows stay the same. Only the last one needs you to do something by a date. Diagram: OpenTeam, from the vendor's announcement, pricing page and docs.
- `cursor-name-in-bot-docs-count.png`: The name sits mostly in billing, security and admin pages, so that's where labels will shift. Chart: OpenTeam, counted from archived docs, November 22 to 29.
- `cursor-rename-timeline-2026.png`: Grok Bot kept its name through all of it. The account, the plan and the sister product around it changed. Diagram: OpenTeam, from the vendor's dated posts.
- `openteam-bot-takes-over-old-assistant-job.png`: From one pasted sheet: the facts saved, both plugins added and three routines on the right days. An excerpt of the reply, with sample data. Image: OpenTeam.

Amazon Ergo for AI agents: six jobs, and the price of hosting it:

- `amazon-ergo-agent-scorecard.png`: Compare the costs row by row. Ergo is cheaper on the first four jobs, slightly dearer on the fifth and six times dearer on the last. Diagram: OpenTeam.
- `amazon-ergo-output-tokens-per-job.png`: Both models passed every hidden test on the last job. Ergo wrote 27 times as much to get there. Diagram: OpenTeam.
- `amazon-ergo-hardware-h200-memory.png`: One of the smallest setups in vLLM's recipe. The weights alone take 55% of the memory; the rest is for context and the server itself. Diagram: OpenTeam.
- `openteam-settings-amazon-ergo.png`: Reasoning effort reads Provider default, because Ergo has no levels to choose from. Captured from our test server. Image: OpenTeam.

An open-source OpenAI dots alternative you host yourself:

- `openai-dots-plans-price-limits.png`: Every plan from Plus up includes a dot. None comes with a published number for how much it can do. Diagram: OpenTeam, from OpenAI's pricing and help pages.
- `openai-dots-vs-openteam-where-it-runs.png`: The main difference is which box holds your files and sign-ins. Diagram: OpenTeam.
- `openteam-three-bots-plan-offsite.png`: Three bots on one job: Scout finds venues, Ledger checks the budget and Mira writes it up from shared files. Sample data. Image: OpenTeam.
- `openai-dots-vs-self-hosted-cost-by-task.png`: Self-hosted cost rises with use; the plan lines are flat but capped. Our estimate, from six billed tasks per model. Diagram: OpenTeam.

One mouse, two drivers: how people and agents share a desktop:

- `shared-desktop-control-steps.png`: The whole post in one picture. Diagram: OpenTeam.
- `shared-desktop-control-v0.png`: v0. Two inputs, one pointer, no referee. Diagram: OpenTeam.
- `shared-desktop-control-v1.png`: v1. The gate stops the bot before it answers you. Diagram: OpenTeam.
- `shared-desktop-control-v2.png`: v2. A crashed app gives the screen back by itself. Diagram: OpenTeam.
- `shared-desktop-control-v3.png`: v3. The click that waited too long is refused, even though the gate is open. Diagram: OpenTeam.
- `shared-desktop-control-v4.png`: v4. The server reads each message, so watching and driving are separate rights. Diagram: OpenTeam.
- `shared-desktop-control-v5.png`: v5. Ownership is a fact on disk, not a timer. Diagram: OpenTeam.
- `shared-desktop-control-bars.png`: Two captures of one bot's screen. The second is a new window, opened after the app that held control had gone. Image: OpenTeam.
- `shared-desktop-control-v6.png`: v6. The phone drives, and the laptop can only watch. Diagram: OpenTeam.
- `shared-desktop-control-v7.png`: v7. The request, the control and the resume are one thing. Diagram: OpenTeam.
- `shared-desktop-control-handoff.png`: One requested handoff, end to end. Diagram: OpenTeam.
- `shared-desktop-control-latency.png`: Time from asking for control to having it, measured at the gate on one Mac running Docker. Your network adds to this. Source: our benchmark. Diagram: OpenTeam.
- `shared-desktop-control-simulation.png`: A simulation with our own assumptions, 10,000 sessions with a fixed seed. Not user data. Diagram: OpenTeam.

Qwen4-35B-A3B for self-hosted AI agents: memory, setup, results:

- `qwen4-35b-a3b-agent-memory.png`: On a 48 GB machine the 4-bit setup leaves under 2 GB for everything else. Computed from file sizes and the model's configuration. Diagram: OpenTeam.
- `qwen4-openteam-model-endpoints.png`: Whichever you pick, it's one choice in Settings. Diagram: OpenTeam.
- `openteam-settings-qwen4-35b-a3b.png`: The hosted setup we tested. Through OpenRouter the effort levels are offered, and High is the model's own default. Captured from our test server. Image: OpenTeam.
- `openteam-qwen4-coding-task.png`: Qwen4 on the first coding job. Near the end it says one of its own tests was wrong, so it fixed the test and left the code alone. We renamed the bot for the picture. Image: OpenTeam.

Claude Dispatch alternative: keep handing off work from your phone:

- `laptop-closed-where-agent-work-runs.png`: The machine doing the work decides what a closed laptop means. Diagram: OpenTeam, from Anthropic's help pages and OpenTeam's docs.
- `agent-jobs-from-phone-time-cost.png`: All six came back in under three minutes, at 15 to 20 cents each. Chart: OpenTeam, six runs.
- `openteam-sales-csv-summary-chart.png`: The reply leads with what to look at, then gives the totals. Sample data. Image: OpenTeam.
- `openteam-invoice-check-spreadsheet.png`: It names the invoice to hold and why, so you can act from the phone. Sample data. Image: OpenTeam.

How a self-hosted agent server updates itself:

- `server-update-design-ladder.png`: From two Docker commands to one button. Diagram: OpenTeam.
- `server-update-thirteen-faults.png`: Each row is one run, and the cross marks the step that caught the fault. Chart: OpenTeam.
- `server-update-v0-pull-restart.png`: v0: fine on a good day. Diagram: OpenTeam.
- `server-update-v1-signed-release.png`: v1: the file decides what runs, and the signature decides whether to trust the file. Diagram: OpenTeam.
- `server-update-v2-backup-first.png`: v2: the copy is taken in the only quiet moment. Diagram: OpenTeam.
- `server-update-download-size.png`: Compressed sizes from the registry's manifests; layers shared between images are counted once. Chart: OpenTeam.
- `server-update-v3-health-gate.png`: v3: ready, and on the version you asked for. Diagram: OpenTeam.
- `server-update-v4-automatic-rollback.png`: v4: anything that fails after the stop leads back here. Diagram: OpenTeam.
- `server-update-v5-host-agent.png`: v5: the process doing the replacing isn't one of the things replaced. Diagram: OpenTeam.
- `server-update-v6-wait-for-work.png`: v6: the second check covers whatever started during the download. Diagram: OpenTeam.
- `server-update-v7-server-first-queue.png`: v7: the app takes its turn once the server is back. Diagram: OpenTeam.

Meta Muse in the UK and EU: price, reach and your privacy settings:

- `meta-muse-uk-eu-us-scorecard.png`: What changes between the UK, the EU and the US. Diagram: OpenTeam, from Meta's newsroom, help center, terms and privacy policies.
- `meta-muse-app-store-rollout.png`: Muse went from 8 national App Stores to 36 in one launch. Method: one query per country to Apple's public lookup service. Chart: OpenTeam.
- `meta-muse-uk-eu-reach.png`: What's connected from the start, what waits for you, and what stays in the US. Diagram: OpenTeam, from Meta's help center and national newsroom posts.
- `openteam-uk-morning-brief.png`: One message sets up the routine, and the first brief arrives on the next working day that needs one. Sample data. Image: OpenTeam.

How to give your AI agent its own email address:

- `ai-agent-own-inbox-vs-yours.png`: The same two receipts, with very different company. Diagram: OpenTeam.
- `ai-agent-email-address-prices.png`: Purelymail and Migadu charge for the account, not for each address, so a second bot costs nothing more. Source: vendors' pricing pages. Diagram: OpenTeam.
- `ai-agent-email-mailbox-setup.png`: Two fields to fill in, plus your own address. Sample data. Image: OpenTeam.
- `ai-agent-email-receipt-routine.png`: One forward, one line. The last message shows the bot refusing an instruction planted in the forwarded text. Sample data. Image: OpenTeam.
- `ai-agent-email-spend-by-category.png`: The total matches the 12 invoices to the cent. Sample data. Image: OpenTeam.
- `ai-agent-email-response-times.png`: Grey is waiting, teal is working. The wait depends only on when your email lands between checks. Source: our test run. Diagram: OpenTeam.
- `ai-agent-email-sender-filter.png`: Eight unwanted emails, zero runs. Source: our test run. Diagram: OpenTeam.

Set up a Home Assistant AI agent: 12 requests, tested:

- `home-assistant-ai-agent-request-results.png`: Three runs each on GPT-6.2 Sol at medium reasoning. Most of the time on a single light goes to checking that it really changed. Source: our test runs. Diagram: OpenTeam.
- `home-assistant-entities-to-expose.png`: Our list for the demo house. Start with less than this and add devices as you trust the setup. Diagram: OpenTeam.
- `openteam-home-assistant-plugin-setup.png`: The plugin page repeats the steps, so you can follow them there. Image: OpenTeam.
- `home-assistant-mcp-tool-counts.png`: Fewer tools means fewer ways to go wrong. Source: tool lists from our demo house. Diagram: OpenTeam.
- `home-assistant-bedtime-request-chat.png`: One sentence about the floor plan, then five jobs in one message. The unlocked back door was real. Image: OpenTeam.
- `home-assistant-door-check-routine.png`: The last message is the scheduled run. Asking for silence when all is well keeps it useful. Image: OpenTeam.

Claude Duet isn't in the UK or Europe yet. What you can run instead:

- `claude-duet-32-countries-without.png`: Every country missing from Duet's list is one where Anthropic already sells Claude. Diagram: OpenTeam, from Anthropic's two country lists.
- `claude-duet-country-count.png`: From one country to 153 in seven weeks, with Europe named as next. Method: launch post plus archived help-article versions. Chart: OpenTeam.
- `claude-duet-uk-eu-options.png`: Four of the six are open to you now. Diagram: OpenTeam, from vendor pages.
- `openteam-uk-email-watcher-draft.png`: The request, the routine it created, and the draft that arrived the next morning. Sample data. Image: OpenTeam.

How to ask an AI agent about whatever is on your Mac screen:

- `screenbot-composer-error-dialog.png`: The question goes out with the screen it's about, so you don't have to describe the error. Sample screen. Image: OpenTeam.
- `ai-answers-about-mac-screen-chat.png`: Both answers take some arithmetic, and the bot shows the numbers it used. Sample screens. Image: OpenTeam.
- `screenbot-bot-picker.png`: Send the receipt to the bot that does your books and the error to the one that runs your tools. Sample bots. Image: OpenTeam.
- `screenbot-dictation.png`: Pressing Return while you're dictating stops the recording and puts the words in the box. Image: OpenTeam.
- `mac-screenshot-to-ai-step-count.png`: The steps that disappear are the ones where you leave your work: switching apps, opening the chat and finding the file. Diagram: OpenTeam.
- `sample-mac-screens-ai-test.png`: Four of the 12. The slide's bars add up to $4.5M under a headline of $4.8M, and the bot caught it in all three runs. Sample data. Image: OpenTeam.
- `screenshot-text-size-ai-answer-time.png`: Larger displays need larger text, because the whole screen is scaled to fit the model's view. Chart: OpenTeam.
- `screenbot-shortcut-settings.png`: Both Command keys is the default. Dictate works in ScreenBot and in ordinary chats. Image: OpenTeam.

Research X with an AI agent: what it costs and how well it reads:

- `x-api-research-job-costs.png`: Author profiles cost more than the posts, so repeat authors bring the bill down. Source: X's published prices, our arithmetic. Diagram: OpenTeam.
- `x-mcp-server-read-and-organize.png`: The plugin never asks X for posting rights, so X itself would refuse a bot that tried. Source: X's API definition and the plugin's permissions. Diagram: OpenTeam.
- `openteam-connect-x-setup.png`: The card has no password box. You sign in on X's own page. Image: OpenTeam.
- `x-ai-agent-theme-counts.png`: Every bot found the same seven themes. Sample data, five runs on GPT-6.2 Sol at medium reasoning. Diagram: OpenTeam.
- `x-ai-agent-posts-left-out-answer.png`: The end of one bot's answer. These lines tell you what the counts don't include. Sample data. Image: OpenTeam.
- `x-bookmarks-sorted-by-ai-agent.png`: It also kept one bookmark whose deadline had no year, and said why. Sample data, one run. Image: OpenTeam.

OpenClaw vs Hermes Agent 1.0 vs OpenTeam: the same jobs on all three:

- `openclaw-hermes-openteam-architecture.png`: The teal box is where commands and the browser run unless you change it. From each project's docs. Diagram: OpenTeam.
- `openclaw-hermes-openteam-scorecard.png`: All 36 runs passed. We compared results, not speed. Image: OpenTeam.
- `bakery-reports-three-agents.png`: Round three's reports. The designs differ and the numbers don't. Files made by the agents from our sample data. Image: OpenTeam.
- `openteam-scout-practice-form-submitted.png`: Scout's desktop after the same form in a separate run, where we asked it to leave the page open. Image: OpenTeam.

Instinct is leaving WhatsApp: where your AI agent can live instead:

- `instinct-whatsapp-allowed-markets.png`: Meta's list covers 32 markets. The UK and Switzerland aren't among them. Diagram: OpenTeam, from Meta's WhatsApp developer docs.
- `whatsapp-ai-assistant-rule-timeline.png`: Fourteen months from the policy to Instinct's exit, with each opening following action by a regulator. Diagram: OpenTeam, from Meta, the European Commission and the CMA.
- `ai-agent-channel-control-scorecard.png`: Count the right-hand column: each entry is a company that can change the rules. Diagram: OpenTeam, from each vendor's pages.
- `ai-agent-message-path-whatsapp-vs-own-app.png`: The middle step is where the rule bites. Diagram: OpenTeam.
- `openteam-app-server-address.png`: The app connects to an address you own. Sample data. Image: OpenTeam.

## Third-party images

**Repo license**: committed in the project's own repository under that license. **Vendor screenshot**: published by the vendor on its own site, with no stated license; used for commentary and credited in the caption.

| File | Shows | Source | Owner | Basis |
|---|---|---|---|---|
| `call4me-ai-call-assistant.png` | call4me's share card for its AI call assistant | [call4.me/ai-call-assistant](https://call4.me/ai-call-assistant) (`/og/assistant.png`) | call4me | Vendor image |
| `claude-cowork-built-in-browser.jpg` | Cowork's built-in browser beside the chat | [claude.com/product/cowork](https://claude.com/product/cowork) | Anthropic | Vendor screenshot |
| `claude-duet-app-screens.png` | Duet's morning brief, email approval and payment approval, three product-page phone mockups placed side by side without edits | [claude.com/product/claude-duet](https://claude.com/product/claude-duet), retrieved 2026-10-21 | Anthropic | Vendor screenshot |
| `grok-bot-multi-bot-handoff.jpg` | An orchestrator bot messaging other bots and creating a routine | [x.ai Grok Bot guide](https://x.ai/bot/guides/grok-bot-for-mobile-app-development) | SpaceXAI LLC (xAI) | Vendor screenshot |
| `meta-muse-browser-task.png` | Muse booking cinema seats in its own browser | [muse.ai](https://muse.ai/) (`/images/landing/browser.webp`) | Meta | Vendor screenshot |
| `openai-dots-chat-and-cloud-computer.png` | A dot fixing a bug in chat beside its cloud browser | [OpenAI dots launch post, 2026-09-29](https://openai.com/index/introducing-dots/) | OpenAI | Vendor screenshot |
| `meta-muse-is-muse-safe-faq.png` | The expanded "Is Muse safe?" answer in Muse's FAQ, cropped to the question and answer | [ai.meta.com/muse](https://ai.meta.com/muse/), retrieved 2026-10-26 | Meta | Vendor screenshot |
| `openclaw-control-ui-chat.png` | OpenClaw's Control UI chat with Skill Workshop | [OpenClaw blog, 2026-06-03](https://openclaw.ai/blog/openclaw-agent-skill-workshop) | OpenClaw | Vendor screenshot |
| `openclaw-whatsapp-chat.jpg` | Chatting with OpenClaw in WhatsApp | [openclaw/openclaw `docs/whatsapp-openclaw.jpg`](https://github.com/openclaw/openclaw/blob/main/docs/whatsapp-openclaw.jpg) | OpenClaw contributors | MIT |
| `hermes-agent-desktop-app.jpg` | The Hermes Agent desktop app | [nousresearch.com](https://nousresearch.com/) | Nous Research | Vendor screenshot |
| `goose-desktop-chat.png` | The goose desktop app calling an MCP extension (February 2026) | [goose blog, 2026-02-25](https://goose-docs.ai/blog/2026/02/25/order-lunch-with-goose) | goose contributors | Apache-2.0 |
| `nanoclaw-installer-welcome.jpg` | NanoClaw's terminal installer | [nanoclaw.dev blog](https://nanoclaw.dev/blog/deploy-nanoclaw-on-exe-dev) | NanoClaw | Vendor screenshot |
| `agent-zero-desktop-blender.jpg` | Agent Zero driving Blender on its XFCE desktop (first frame of the README GIF) | [agent0ai/agent-zero README](https://github.com/agent0ai/agent-zero) | Agent Zero, s.r.o. and contributors | MIT |
| `eigent-workforce-task.png` | Eigent's Workforce view mid-task | [eigent.ai use case](https://www.eigent.ai/use-cases/kimi-k2-sales-performance-excel-html-report) | Eigent.AI | Vendor screenshot |
| `mausbot-chat-roster.png` | MausBot's chat app with a roster of bots | [milind-soni/OpenMausBot README](https://github.com/milind-soni/OpenMausBot) | Milind Soni and contributors | Apache-2.0 |
| `mausbot-computer-panel.png` | MausBot's Computer panel with a live screen preview | [milind-soni/OpenMausBot README](https://github.com/milind-soni/OpenMausBot) | Milind Soni and contributors | Apache-2.0 |
| `anthropic-fable-5-2-frontiercode-cost-chart.png` | Anthropic's FrontierCode 2.0 chart of score against cost per task for Fable 5.2's effort levels | [Claude Fable 5.2 and Mythos 5.2 announcement](https://www.anthropic.com/claude-fable-and-mythos-5-2), captured 2026-11-10 | Anthropic | Vendor screenshot |
| `perplexity-teammates-help-page.png` | Perplexity's help article "Get started with Perplexity teammates", cropped to the main column, with a floating assistant pop-up hidden | [Perplexity Help Center](https://www.perplexity.ai/help-center/en/articles/2026102601-perplexity-teammates), captured 2026-11-10 without signing in | Perplexity | Vendor screenshot |
| `x-subscription-pricing-page-december.png` | The pricing page with five plan cards: Free at $0, Plus at $8 with a shared AI usage pool, Premium at $30 with 4x more usage and Grok Bot first in its feature list, Super at $100 with 15x and Ultra at $200 with 50x | [grok.com](https://grok.com/), captured 2026-12-14 without signing in | SpaceXAI | Vendor screenshot |
| `anthropic-docs-managed-agents-hosting-options.png` | Anthropic's table of hosting options: cloud sandboxes run everything at Anthropic, self-hosted sandboxes put the sandboxes with you, and self-hosted Managed Agents puts sandboxes and service with you and the model at Anthropic or  | Self-hosted Managed Agents overview, Claude Platform Docs | Anthropic | Vendor screenshot |
| `rakazo-routine-panel-inbox.png` | Rakazo's app in dark mode: a sidebar of bots, the Inbox bot's chat with morning sweep reports, and a Routine panel set to weekdays at 7:00 AM with its run history | Rakazo README | Rakazo contributors | Apache-2.0 |
| `microsoft-learn-autopilot-licensing-requirements.png` | Microsoft's Account and licensing section for Autopilot, with a table listing a work or school account, a Microsoft 365 Copilot license, preview access through Frontier and a spending policy billed in Copilot Credits | Autopilot (Frontier) requirements, Microsoft Learn | Microsoft | Vendor screenshot |
| `mausbot-browser-checkout-answer.png` | MausBot's web app. On the left, Scout lists the two items, $1.44 tax and the $19.42 total in a table. On the right, the Browser tab shows the SauceDemo login page with a Watching and Take control button | MausBot v0.1.175 running in our test container, sidebar cropped | Milind Soni and contributors | Apache-2.0 |
| `t3-code-connect-openteam-approval.png` | T3 Code's Connect OpenTeam page, with a sign-in code box and five choices: Read only, Supervised, Auto-accept edits, Auto and Full access | T3 Code's agent sign-in page on our throwaway server | T3 Code contributors | Our capture |
| `t3-code-thread-waiting-for-approval.png` | A T3 Code thread showing the command npm install --save-dev html-validate, marked Waiting for approval, with Decline and Approve | T3 Code on our throwaway server, demo repository | T3 Code contributors | Our capture |
| `cursor-to-build-handle-announcement.png` | The announcement's section titled Starting December 7, use @Build in place of @Cursor, which names Slack, GitHub, Linear and Jira and says command-line and API automations calling agent will keep working as written | Cursor is now Grok Build, grok.com | SpaceXAI | Vendor screenshot |
| `openai-dots-access-docs.png` | OpenAI's docs listing who can use dots: Pro, Plus rolling out gradually, Business Premium, Business Standard with one dot per member, and Enterprise, followed by a paragraph on what counts toward usage limits | Meet dots, ChatGPT Learn | OpenAI | Vendor screenshot |
| `meta-muse-eu-privacy-training.png` | The training section of Meta's EU privacy policy for Muse: the setting is on when you first use Muse and can be changed under Data controls, and interactions used in training are limited to those without private communications or  | Muse privacy policy for the European Region | Meta | Vendor screenshot |
| `home-assistant-mcp-urls.png` | Home Assistant's Model Context Protocol card, listing a Main URL, and two individual URLs named Device control and Home Assistant | Home Assistant 2026.12.1 demo container, Settings | Home Assistant contributors | Apache-2.0 |
| `claude-duet-who-can-get-access.png` | Anthropic's help article, with the sections Who can get access and Why you might not have access yet, stating that access depends on the country a paid plan is billed in and listing the UK, Switzerland and the EEA as regions still | Get started with Claude Duet, Claude Help Center | Anthropic | Vendor screenshot |
| `openclaw-control-ui-dinner-grams.png` | OpenClaw's web Control UI. A session called dinner shows the question and a table of ingredients in grams for a tomato and white bean skillet | OpenClaw 2026.12.10 running in our test container | OpenClaw contributors | MIT |
| `hermes-agent-webapp-dinner-grams.png` | Hermes Agent's web app, with Chats, Agents, Routines and Inbox in the left sidebar and a table of ingredients in grams for creamy lemon and spinach chickpeas | Hermes Agent 1.0.3 running in our test container | Nous Research | MIT |
| `whatsapp-ai-provider-rule-meta-docs.png` | An excerpt from Meta's developer docs saying that from January 15, 2026, AI Providers may offer general-purpose AI assistants on the WhatsApp Business Platform only where Meta is legally required to permit it | WhatsApp Business Platform docs | Meta | Vendor screenshot |

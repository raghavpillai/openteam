# Skills

A skill is a saved set of instructions for a task you repeat. Bots use it to follow the same method and produce the same kind of result every time.

## When to use a skill

| To... | Use |
| --- | --- |
| Keep a fact or preference | [Memory](memory.md) |
| Repeat a method | A skill |
| Run work on a schedule | A [routine](routines.md), which can use a skill |

For example, a release-notes skill can define where to find changes, how to group them, the writing style, and what to check before finishing.

## Create a skill

1. Open **Marketplace**, then choose **Manage → Private skills**.
2. Choose **Create skill**, or **Import SKILL.md** to load an existing skill file.
3. Fill in:
   - **Skill name**
   - **When to use it**: a sentence that helps bots recognize when the skill applies
   - **Instructions**: the method itself
   - **Supporting files** (optional): templates, examples, or reference text, entered as JSON that maps each file path to its text
4. Under **Available to Bots**, choose which bots can use it.
5. Choose **Save skill**.

Good instructions are specific about inputs, steps, and the finished result:

> When preparing release notes, use only the supplied changes. Group them into Added, Changed, and Fixed. Explain the user-visible effect of each change, link the source, and flag anything that needs confirmation.

If the format matters, include an example of a good result as a supporting file. Don't put passwords or API keys in a skill; connect accounts through [plugins](plugins.md) instead.

You can also ask a bot to save a method it just used as a skill:

> Save how you prepared these release notes as a skill, so you can do it the same way next time.

Skills that bots save are available to all your bots. They don't appear under **Private skills**.

## Skills from plugins

Some installed plugins include skills and runtime instructions. These load for all bots. A bot sees each plugin skill's name and description, reads the skill when a task calls for it, and passes it along when it hands the work to a background worker. A plugin can also give a skill to the browser and desktop workers that bots start; 1Password does this so those workers can sign in to websites.

| Plugin | Included skills |
| --- | --- |
| [Slack (managed)](../../packages/plugins/slack/README.md#skills-and-commands) | 8: `slack-messaging`, `slack-search`, `slack-docs`, `slack-api`, `slack-cli`, `create-slack-app`, `test-slack-app`, and `block-kit` |
| [Granola](../../packages/plugins/granola/README.md) | 3: `granola-context`, `granola-prep`, and `granola-review` |
| [Notion](../../packages/plugins/notion/README.md) | 14: `search`, `find`, `create-page`, `create-task`, `create-database-row`, `database-query`, `knowledge-capture`, `meeting-intelligence`, `research-documentation`, `spec-to-implementation`, `tasks-plan`, `tasks-build`, `tasks-explain-diff`, and `tasks-setup` |
| [Plaid](../../packages/plugins/plaid/README.md) | 4: `plaid-setup`, `plaid-connections`, `plaid-financial-data`, and `plaid-troubleshooting` |
| [Ramp](../../packages/plugins/ramp/README.md) | 23: `ramp-openteam`, plus 22 Ramp playbooks such as `ramp-spend-analysis`, `ramp-approval-dashboard`, `ramp-complete-expenses`, and `ramp-book-flight` |
| [Email](../integrations/email.md) | 1: `email-mailbox` |
| [1Password](../../packages/plugins/1password/README.md) | 1: `1password` |
| [Google Drive](../../packages/plugins/google-drive/README.md) | 1: `google-drive` |
| [Google Docs](../../packages/plugins/google-docs/README.md) | 1: `google-docs` |
| [Google Sheets](../../packages/plugins/google-sheets/README.md) | 1: `google-sheets` |
| [Google Slides](../../packages/plugins/google-slides/README.md) | 1: `google-slides` |
| [Home Assistant](../../packages/plugins/home-assistant/README.md) | 1: `home-assistant-best-practices` |
| [T3 Code](../../packages/plugins/t3-code/README.md) | 3: `t3-code`, `t3-threads`, and `t3-setup` |
| [X](../../packages/plugins/x/README.md) | 1: `x-api` |

Gmail, Google Calendar, GitHub, Linear, and Slack (stealth) provide tools without bundled skills. You can create a private skill that uses those tools.

Provider skills keep their original upstream instructions. Installing or updating Granola and Notion fetches their pinned skills automatically; you don't need to copy files yourself. Updating a plugin updates its included skills. Your private skills remain separate.

Slack (managed) and Granola also include commands. For example, ask for `/slack:summarize-channel #general` or `/granola-brief <meeting or topic>`. See their package guides for all commands and any extra setup. Slack's app-development skills may need the Slack CLI and a language runtime on the bot computer. The 1Password skill installs the 1Password CLI on the bot computer the first time it runs and uses the token entered when the plugin was added.

## Test and improve a skill

Ask a bot to use the skill on a small task and check the result. If it missed a step, update the instructions and try again. Once it works reliably, use it in other conversations or in a [routine](routines.md).

To share a skill with others as a package, see [build a plugin](../development/plugins.md).

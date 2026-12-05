# Issue 276 root cause analysis

[GitHub issue #276](https://github.com/raghavpillai/openteam/issues/276)

## Finding

A successful opening acknowledgement increments the same delivery counter that the runtime uses to decide whether to request a reply at turn end. If the model subsequently writes the requested result as plain assistant text and stops, the counter is already positive. The runtime skips the retry and completes the turn. The report is stored internally while chat contains only the acknowledgement.

## Runtime path

1. The SendToUser contract explains that plain assistant text is private and an acknowledgement does not discharge the obligation to deliver results. A successful acknowledgement carries `sent: true`. The receipt handler calls `markDelivered`, which increments `sentMessageCount` and records that the user was acknowledged. An ordinary progress send leaves the turn open. See [contract](../../packages/contracts/src/native-tools.json#L5), [receipt handling](../../apps/computer/src/runtime/tools.ts#L1556), and [delivery accounting](../../apps/computer/src/runtime/events.ts#L8).
2. When the final model response contains plain text, the runtime emits an `agentMessage` completion and appends the assistant conversation envelope. The worker projects the text into run activity and the internal conversation message store. The chat path goes through `sendVisible` and writes channel messages. See [event routing](../../apps/computer/src/runtime/events.ts#L121), [worker projection](../../apps/worker/src/projection.ts#L251), [SendToUser dispatch](../../apps/server/src/services/internal-tool-service.ts#L382), and [channel snapshot](../../apps/server/src/services/snapshot-service.ts#L206).
3. A closing reminder already exists. It retries up to three times for eligible turns that sent zero messages and can still proceed. The first acknowledgement makes that condition false. The runtime never uses the final assistant text to decide whether an ordinary acknowledged turn owes delivery. Current main also has a separate draft follow-up check that applies to eligible draft events with zero sends. See [turn settlement](../../apps/computer/src/runtime.ts#L881) and [draft follow-up](../../apps/computer/src/runtime/draft-followup.ts#L8).

The code deliberately permits a quiet finish after acknowledgement when work was handed to a background worker or the bot only updated memory. The broad counter check also suppresses recovery when the model has written a new answer. Commit `2135235221` documents the handoff rationale.

## Verification

- Source inspection found the same zero-send gate at line 845 in both reported revisions, `d7abe9eb16` and `v0.0.16` (`91505de46d`), and at line 887 on the worktree base, `6ef8bb25`.
- On the worktree base, a temporary Bun test extended the existing delivery-failure fixture. It simulated a successful acknowledgement via the real `markDelivered` function and fed a normal stop with “Implemented durations.py. All 15 tests passed.” through the real assistant event router. The real settlement method completed the turn with one recorded delivery, no second prompt, and the final report in an internal `agentMessage` event. All eight tests passed, including the existing no-send and acknowledgement-plus-background-work controls.
- The runtime test used a stubbed model session and a simulated acknowledgement receipt. It did not replay the reported run, call OpenRouter, or exercise the database or chat UI. The issue establishes the observed model and provider combination. The runtime behavior applies whenever a model emits the same sequence.

## Proposed behavior

Add one bounded end-of-turn reminder when an eligible foreground turn settles normally with fresh terminal assistant text after its last successful delivery and the user may still be owed a result. Ask the model to send the outstanding result through SendToUser and let it finish quietly if the text adds nothing for the user. Preserve explicit closing sends, silent routines, cancellations, and background handoffs. Cover a final report after an acknowledgement, an acknowledgement followed by empty output, and a successful closing send in regression tests.

Directly publishing raw assistant text would change the existing private-text contract and could expose internal notes or duplicate content already delivered. A reminder preserves explicit delivery but requires another inference and can still fail if the model ignores it. The RCA leaves that product decision open.

## Fix verification

The runtime now prompts once on a normal foreground stop with private final text after a successful delivery. In an isolated OpenTeam desktop session, the scripted provider sent an acknowledgement, emitted a private final report, then received one reminder and called SendToUser with the report. The actual chat timeline showed one acknowledgement and one final-result message. This exercised the desktop client, server, worker, computer runtime, and database. The scripted provider made the original failure sequence repeatable without a live OpenRouter account.

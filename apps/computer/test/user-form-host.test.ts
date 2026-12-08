import { expect, test } from "bun:test";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { formatUserFormReceipt, parseUserForm } from "@openteam/contracts";
import { FormPreparationError, UserFormHost, formVaultKey, type FormBrowser } from "../src/user-form-host";
import { tempDirs } from "./temp";
const tempDir = tempDirs();

const form = { title: "Sign in", instruction: "Complete these fields", domain: "example.com", fields: [
  { id: "email", label: "Email", type: "email", required: true, target: { kind: "ref", value: "e1" } },
  { id: "password", label: "Password", type: "password", secret: false, target: { kind: "ref", value: "e2" } },
] };
async function fixture() {
  const root = await tempDir("user-form-host-");
  const fills: string[] = []; let fail = false; let entered = 0;
  const browser: FormBrowser = {
    canSave: async (_, field) => field.type !== "password",
    prepare: async (form) => ({ binding: { pageId: "page", domain: "example.com" }, reachable: form.fields.map((field) => field.id) }),
    fill: async (_, field) => { fills.push(field.id); return !fail; },
    submit: async () => { entered++; return true; },
    snapshot: async () => "[ref=e3] Email alice@example.com [ref=e4] Password SECRET-TEST",
  };
  return { root, browser, fills, fail: (value: boolean) => { fail = value; }, entered: () => entered, host: new UserFormHost(root, async () => browser) };
}

test("form contract normalizes fields and enforces domains, secrets, unique IDs and submit scope", () => {
  expect(parseUserForm(form)).toMatchObject({ domain: "example.com", fields: [{}, { secret: true }] });
  for (const invalid of [{ ...form, domain: undefined }, { ...form, fields: [form.fields[0], form.fields[0]] }, { ...form, submitAfterFill: true }, { ...form, fields: [{ id: "x", label: "Secret", type: "otp" }] }]) expect(() => parseUserForm(invalid)).toThrow();
  expect(formVaultKey({ id: "username", label: "Username", type: "text", extra_key: "shared" }, "example.com")).toBe("username:example.com");
  expect(formVaultKey({ id: "color", label: "Color", type: "text", extra_key: "favorite color" })).toBe("extra:favorite color");
  expect(formVaultKey({ id: "cc", label: "Credit card", type: "text", extra_key: "cc" })).toBeNull();
});

test("values are host-only, encrypted at rest, and duplicate submissions after restart do not fill again", async () => {
  const f = await fixture();
  await f.host.prepare("bot", "form", form);
  const receipt = await f.host.submit("bot", "form", { email: "alice@example.com", password: "SECRET-TEST" }, true);
  expect(receipt.fields.map((field) => field.status)).toEqual(["filled", "filled"]);
  expect(formatUserFormReceipt(receipt)).not.toContain("alice@example.com");
  expect(JSON.stringify(receipt)).not.toContain("SECRET-TEST");
  const restarted = new UserFormHost(f.root, async () => f.browser);
  expect(await restarted.submit("bot", "form", {})).toEqual(receipt);
  expect(f.fills).toEqual(["email", "password"]);
  await restarted.prepare("bot", "next", form);
  expect(await restarted.prefill("bot", "next")).toEqual({ email: "alice@example.com" });
  await expect(restarted.prefill("other", "next")).rejects.toThrow();
  for (const file of await readdir(f.root)) {
    const bytes = await readFile(join(f.root, file));
    expect(bytes.toString()).not.toContain("alice@example.com"); expect(bytes.toString()).not.toContain("SECRET-TEST");
    expect((await stat(join(f.root, file))).mode & 0o077).toBe(0);
  }
});

test("failed fills return redacted refs and one-shot remap discards omitted held values", async () => {
  const f = await fixture(); f.fail(true);
  await f.host.prepare("bot", "form", form);
  const held = await f.host.submit("bot", "form", { email: "alice@example.com", password: "SECRET-TEST" });
  expect(held.fields.map((field) => field.status)).toEqual(["held", "held"]);
  expect(held.snapshot).toContain("[withheld]"); expect(JSON.stringify(held)).not.toContain("SECRET-TEST");
  expect((await f.host.remap("bot", { targets: [{ fieldId: "unknown", target: { kind: "ref", value: "e3" } }] })).unknownFieldIds).toEqual(["unknown"]);
  f.fail(false);
  const remapped = await f.host.remap("bot", { targets: [{ fieldId: "email", target: { kind: "ref", value: "e3" } }] });
  expect(remapped.fields).toEqual([{ id: "email", status: "filled" }, { id: "password", status: "dropped" }]);
  expect(await f.host.remap("bot", { targets: [{ fieldId: "email", target: { kind: "ref", value: "e3" } }] })).toEqual(remapped);
  await f.host.acknowledgeRemap("bot", "form");
  await expect(f.host.remap("bot", { targets: [{ fieldId: "email", target: { kind: "ref", value: "e3" } }] })).rejects.toThrow("No held");
});

test("no Enter on failed fill, dismissal is idempotent, and preflight refuses unreachable forms", async () => {
  const f = await fixture();
  const code = { title: "Code", instruction: "Enter code", domain: "example.com", submitAfterFill: true, fields: [{ id: "otp", label: "Code", type: "otp", target: { kind: "ref", value: "e1" } }] };
  await f.host.prepare("bot", "otp", code); f.fail(true);
  expect((await f.host.submit("bot", "otp", { otp: "123456" })).submitAttempted).toBe(false); expect(f.entered()).toBe(0);
  await f.host.prepare("bot", "dismiss", code);
  await f.host.dismiss("bot", "dismiss");
  expect((await f.host.submit("bot", "dismiss", { otp: "123456" })).status).toBe("dismissed");
  f.browser.prepare = async () => ({ binding: { pageId: "page", domain: "example.com" }, reachable: [] });
  await expect(f.host.prepare("bot", "unreachable", form)).rejects.toThrow("No requested fields");
});

test('a killed host records unknown effects and never repeats the browser operation after restart', async () => {
  const f = await fixture();
  const script = `import {UserFormHost} from ${JSON.stringify(join(import.meta.dir, '../src/user-form-host.ts'))};
    const browser={prepare:async f=>({binding:{pageId:'page',domain:'example.com'},reachable:f.fields.map(x=>x.id)}),fill:async()=>{process.kill(process.pid,'SIGKILL');return true},submit:async()=>true,snapshot:async()=>''};
    const host=new UserFormHost(${JSON.stringify(f.root)},async()=>browser);await host.prepare('bot','crash',${JSON.stringify(form)});await host.submit('bot','crash',{email:'synthetic@example.com',password:'synthetic-only'});`;
  const child = Bun.spawn([process.execPath, '-e', script], { stdout: 'ignore', stderr: 'pipe' });
  await child.exited;
  const recovered = new UserFormHost(f.root, async () => f.browser);
  const receipt = await recovered.submit('bot', 'crash', { email: 'must-not-refill@example.com' });
  expect(receipt.interrupted).toBe(true); expect(receipt.fields.every((field) => field.status === 'unknown')).toBe(true);
  expect(f.fills).toEqual([]); expect(f.entered()).toBe(0);
  expect(await recovered.submit('bot', 'crash', {})).toEqual(receipt);
});

test("held form values survive waiting for a user turn and are discarded at that turn's end", async () => {
  const f=await fixture(); f.fail(true);
  await f.host.prepare("bot","form",form);
  const receipt=await f.host.submit("bot","form",{email:"private@example.test",password:"synthetic-secret"});
  expect(receipt.heldUntil).toBeUndefined();
  expect(formatUserFormReceipt(receipt)).toContain("REMAP OFFERED");
  await f.host.endTurn("bot","requesting-turn");
  await f.host.beginTurn("bot","response-turn");
  await f.host.endTurn("bot","response-turn");
  await expect(f.host.remap("bot",{targets:[{fieldId:"email",target:{kind:"ref",value:"e3"}}]})).rejects.toThrow("No held");
});

test("opening the screen settles a form without filling or retaining submitted values", async () => {
  const f = await fixture();
  await f.host.prepare("bot", "on-screen", form);
  const receipt = await f.host.dismiss("bot", "on-screen", "escalated");
  expect(receipt.status).toBe("escalated");
  expect(receipt.fields).toEqual([]);
  expect(formatUserFormReceipt(receipt)).toContain("on the screen instead");
  expect(await f.host.submit("bot", "on-screen", { password: "never-filled" })).toEqual(receipt);
  expect(f.fills).toEqual([]); expect(f.entered()).toBe(0);
});

test("fill receipts drop values a remap cannot cure and report kinds as the reference does", async () => {
  const f = await fixture();
  const checkout = { title: "Pay", instruction: "Card", domain: "example.com", fields: [
    { id: "cc", label: "Card number", type: "text", secret: true, target: { kind: "ref", value: "e1" } },
    { id: "zip", label: "ZIP", type: "text", target: { kind: "ref", value: "e2" } },
  ] };
  const failures: Record<string, unknown> = { cc: Object.assign(new Error("Frame origin refused"), { kind: "frame_origin_refused" }), zip: new Error("target_hidden") };
  f.browser.fill = async (_, field) => { throw failures[field.id]; };
  await f.host.prepare("bot", "frames", checkout);
  const receipt = await f.host.submit("bot", "frames", { cc: "4242424242424242", zip: "94110" });
  expect(receipt.fields).toEqual([{ id: "cc", status: "dropped" }, { id: "zip", status: "held" }]);
  expect(receipt.fillFailureKinds).toEqual({ cc: "frame_origin_refused", zip: "hidden_target" });
  const text = formatUserFormReceipt(receipt);
  expect(text).toContain("- cc (text): FILL FAILED: the target sits in an embedded frame the host does not write into for the consented site");
  // The first pass reports a hidden twin as a missing target; only a remap names it hidden.
  expect(text).toContain("- zip (text): NOT FILLED: nothing on the live page matched its target. The host still HOLDS the submitted value.");
  expect(text).toContain('REMAP OFFERED: the user is NOT being asked again. The host still holds the submitted value of "zip"');
  expect(text).not.toContain("4242424242424242");

  f.browser.fill = async () => { throw Object.assign(new Error("The form page changed domain"), { kind: "domain_mismatch", liveHost: "evil.example" }); };
  await f.host.prepare("bot", "moved", checkout);
  const mismatch = await f.host.submit("bot", "moved", { cc: "4242424242424242", zip: "94110" });
  expect(mismatch.fillFailureKinds).toBeUndefined();
  expect(mismatch.fields.map(field => field.status)).toEqual(["dropped", "dropped"]);
  expect(formatUserFormReceipt(mismatch)).toContain("- cc (text): FILL FAILED (the target was gone, unresolvable, or the fill errored)");

  const offline = new UserFormHost(f.root, async () => { throw new Error("browser down"); });
  await f.host.prepare("bot", "offline", checkout);
  const unreachable = await offline.submit("bot", "offline", { cc: "4242424242424242", zip: "94110" });
  expect(unreachable.fields.map(field => field.status)).toEqual(["dropped", "dropped"]);
  expect(formatUserFormReceipt(unreachable)).toContain("FILL FAILED: the host could not reach the box browser");
});

test("preflight refusals carry status-only bodies, and an unreachable browser is retried once", async () => {
  const f = await fixture();
  f.browser.prepare = async () => ({ binding: { pageId: "page", domain: "example.com" }, reachable: [], failureKinds: { email: "in_closed_shadow", password: "in_unreachable_frame" } });
  const structural = await f.host.prepare("bot", "structural", form).catch(error => error);
  expect(structural).toBeInstanceOf(FormPreparationError);
  expect(structural.body).toEqual({ error: "form_preflight_failed", fieldKinds: { email: "in_closed_shadow", password: "in_unreachable_frame" } });
  expect(structural.message).toStartWith('The form "Sign in" was NOT shown and nothing was asked of the user');
  let attempts = 0;
  f.browser.prepare = async (requested) => {
    if (++attempts === 1) throw new Error("connect ECONNREFUSED");
    return { binding: { pageId: "page", domain: "example.com" }, reachable: requested.fields.map((field) => field.id) };
  };
  expect((await f.host.prepare("bot", "retried", form)).fields).toHaveLength(2);
  expect(attempts).toBe(2);
  f.browser.prepare = async () => { throw new Error("Browser has been closed"); };
  const down = await f.host.prepare("bot", "down", form).catch(error => error);
  expect(down.body).toEqual({ error: "form_driver_unavailable" });
  expect(down.message).toContain("the host could not reach the box browser at request time");
  f.browser.prepare = async () => { throw Object.assign(new Error("No live browser tab matches the form domain."), { kind: "tab_missing" }); };
  await expect(f.host.prepare("bot", "tab", form)).rejects.toMatchObject({ kind: "tab_missing" });
});

test("a form's page check does not hold up any bot's turn start or end", async () => {
  const f = await fixture();
  type Checked = Awaited<ReturnType<FormBrowser["prepare"]>>;
  const answers: Array<(value: Checked) => void> = [];
  f.browser.prepare = () => new Promise<Checked>((resolve) => { answers.push(resolve); });
  const first = f.host.prepare("bot", "form", form);
  const soon = <T>(work: Promise<T>) => Promise.race([work.then(() => "done"), Bun.sleep(2_000).then(() => "blocked")]);
  expect(await soon(f.host.beginTurn("other", "run"))).toBe("done");
  expect(await soon(f.host.endTurn("other", "run"))).toBe("done");
  expect(await soon(f.host.beginTurn("bot", "run"))).toBe("done");
  // The same request arriving again runs its own check; the first one saved stands.
  const second = f.host.prepare("bot", "form", form);
  while (answers.length < 2) await Bun.sleep(1);
  answers[0]!({ binding: { pageId: "page", domain: "example.com" }, reachable: ["email"] });
  expect((await first).fields.map((field) => field.id)).toEqual(["email"]);
  answers[1]!({ binding: { pageId: "page", domain: "example.com" }, reachable: ["email", "password"] });
  expect((await second).fields.map((field) => field.id)).toEqual(["email"]);
  await expect(f.host.prepare("other", "form", form)).rejects.toThrow("Form is unavailable");
});

test("a page that stops answering during a fill does not hold the queue every bot's turns wait on", async () => {
  const f = await fixture();
  const host = new UserFormHost(f.root, async () => f.browser, 100);
  await host.prepare("bot", "form", form);
  let fills = 0;
  f.browser.fill = () => { fills++; return new Promise(() => {}); };
  const soon = <T>(work: Promise<T>, ms: number) => Promise.race([work, Bun.sleep(ms).then(() => "pending" as const)]);
  const receipt = await soon(host.submit("bot", "form", { email: "alice@example.com", password: "SECRET-TEST" }), 5_000);
  if (receipt === "pending") throw new Error("the submit was still pending after 5 s");
  // The first fill is given up on; nothing more is asked of a browser that has stopped answering.
  expect(fills).toBe(1);
  expect(receipt.fields.map((field) => field.status)).toEqual(["held", "held"]);
  expect(receipt.fillFailureKinds).toEqual({ email: "fill_op_failed", password: "fill_op_failed" });
  expect(await soon(host.beginTurn("other", "run").then(() => "done" as const), 2_000)).toBe("done");
});

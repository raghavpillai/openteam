import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile, access, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildUserFormDriverUnavailableResult } from "@openteam/contracts/reference-form-results";
import {
  formFieldIsPayment,
  formFieldIsSecret,
  normalizeFormDomain,
  parseFormRemap,
  parseUserForm,
  validateUserFormValues,
  userFormSkippedFieldsNote,
  userFormUnreachableResult,
  USER_FORM_FILL_FAILURE_KINDS,
  USER_FORM_REMAP_CANNOT_CURE,
  type UserForm,
  type UserFormField,
  type UserFormReceipt,
  type UserFormValues,
} from "@openteam/contracts";

/** A refused preparation. The message is the model-facing result; body is the status-only
 * form the server rebuilds it from. */
export class FormPreparationError extends Error {
  constructor(message: string, readonly body: { error: "form_preflight_failed"; fieldKinds: Record<string, string> } | { error: "form_driver_unavailable" }) { super(message); }
}

export interface FormPageBinding {
  pageId: string;
  domain: string;
  sessionId?: string;
  url?: string;
  documentId?: string;
  fieldDocuments?: Record<string, string>;
}
export interface FormBrowser {
  prepare(form: UserForm): Promise<{ binding: FormPageBinding; reachable: string[]; failureKinds?:Record<string,string> }>;
  rebind?(binding: FormPageBinding, form: UserForm): Promise<FormPageBinding>;
  fill(binding: FormPageBinding, field: UserFormField, value: string | boolean): Promise<boolean>;
  submit(binding: FormPageBinding, field: UserFormField): Promise<boolean>;
  snapshot(binding: FormPageBinding): Promise<string>;
  canSave?(binding: FormPageBinding, field: UserFormField): Promise<boolean>;
}
interface SavedForm {
  botId: string;
  form: UserForm;
  binding?: FormPageBinding;
  createdAt: number;
  receipt?: UserFormReceipt;
  values?: UserFormValues;
  heldUntil?: number;
  heldRunId?: string;
  remapped?: boolean;
  processing?: boolean;
  remapCallId?: string;
  remapProcessing?: boolean;
  remapPending?: boolean;
  preflightNote?: string;
}
interface VaultEntry {
  key: string;
  label: string;
  value: string;
  updatedAt: number;
}
interface FormState {
  forms: Record<string, SavedForm>;
  vault: VaultEntry[];
}

export function formVaultKey(field: UserFormField, domain?: string): string | null {
  if (
    formFieldIsSecret(field) ||
    formFieldIsPayment(field) ||
    ["select", "checkbox"].includes(field.type)
  )
    return null;
  const descriptor = `${field.id} ${field.label}`.replace(/[_-]+/g, " ");
  if (/password|passcode|secret|token|api.?key|credential/i.test(descriptor)) return null;
  if (/user\s*(?:name|id)|screen\s*name/i.test(descriptor))
    return domain ? `username:${normalizeFormDomain(domain)}` : null;
  if (field.type === "email" || /\be-?mail\b/i.test(descriptor)) return "email";
  if (field.type === "tel" || /\b(?:phone|mobile|telephone|cell)\b/i.test(descriptor))
    return "phone";
  if (/\b(?:address|street|addr)\b/i.test(descriptor)) return "address";
  if (/\bname\b/i.test(descriptor) && !/company|business|account|login/i.test(descriptor)) {
    return /first|given/i.test(descriptor)
      ? "name:first"
      : /last|family|surname/i.test(descriptor)
        ? "name:last"
        : "name:full";
  }
  return `extra:${field.extra_key || field.label.trim().toLowerCase().replace(/\s+/g, " ")}`;
}

/** Only this host store sees submitted values. Encrypted state and its key are
 * private supervisor files, outside the agent UID's readable filesystem. */
/** Longest one browser call may hold the form queue. A fill takes well under a second. */
const QUEUED_BROWSER_CALL_MS = 20_000;

export class UserFormHost {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly browser: (botId: string) => Promise<FormBrowser>,
    private readonly queuedBrowserCallMs = QUEUED_BROWSER_CALL_MS
  ) {}

  /** The bot's browser for work done while holding the queue, which every bot's turn start and
   * end waits on. A call that does not answer in time fails, and so does every call after it,
   * so a page that has stopped answering cannot hold the queue. */
  private async queuedBrowser(botId: string): Promise<FormBrowser> {
    let stopped = false;
    const limited = <T>(call: () => Promise<T>): Promise<T> => {
      const unanswered = () => new Error("The browser did not answer in time");
      if (stopped) return Promise.reject(unanswered());
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        call(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { stopped = true; reject(unanswered()); }, this.queuedBrowserCallMs); }),
      ]).finally(() => clearTimeout(timer));
    };
    const browser = await limited(() => this.browser(botId));
    return {
      prepare: (form) => limited(() => browser.prepare(form)),
      rebind: browser.rebind && ((binding, form) => limited(() => browser.rebind!(binding, form))),
      fill: (binding, field, value) => limited(() => browser.fill(binding, field, value)),
      submit: (binding, field) => limited(() => browser.submit(binding, field)),
      snapshot: (binding) => limited(() => browser.snapshot(binding)),
      canSave: browser.canSave && ((binding, field) => limited(() => browser.canSave!(binding, field))),
    };
  }

  private async state<T>(
    action: (state: FormState, checkpoint: () => Promise<void>) => Promise<T>,
    write = true
  ): Promise<T> {
    const operation = this.chain
      .catch(() => {})
      .then(async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        const keyPath = join(this.directory, "key");
        const statePath = join(this.directory, "state.enc");
        let key: Buffer;
        try {
          key = await readFile(keyPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          if (
            await access(statePath).then(
              () => true,
              () => false
            )
          )
            throw new Error("The private form key is missing; existing data was preserved");
          key = randomBytes(32);
          try {
            await writeFile(keyPath, key, { flag: "wx", mode: 0o600 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            key = await readFile(keyPath);
          }
        }
        let state: FormState = { forms: {}, vault: [] };
        try {
          const encrypted = await readFile(statePath);
          const decipher = createDecipheriv("aes-256-gcm", key, encrypted.subarray(0, 12));
          decipher.setAuthTag(encrypted.subarray(12, 28));
          state = JSON.parse(
            Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString()
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw new Error("The private form store cannot be read; existing data was preserved");
        }
        for (const [id, saved] of Object.entries(state.forms)) {
          if (saved.createdAt < Date.now() - 7 * 86_400_000) {
            delete state.forms[id];
            continue;
          }

        }
        const checkpoint = async () => {
          const nonce = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", key, nonce);
          const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
          const temporary = `${statePath}.${randomUUID()}.tmp`;
          const file = await open(temporary, "wx", 0o600);
          try {
            await file.writeFile(Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]));
            await file.sync();
          } finally {
            await file.close();
          }
          try {
            await rename(temporary, statePath);
          } finally {
            await rm(temporary, { force: true });
          }
        };
        const result = await action(state, checkpoint);
        if (write) await checkpoint();
        return result;
      });
    this.chain = operation;
    return operation;
  }

  /** A form is still waiting for the user, bound to a page in this bot's browser. */
  async waitsOnBrowser(botId: string): Promise<boolean> {
    return this.state(
      async (state) => Object.values(state.forms).some((saved) => saved.botId === botId && saved.binding !== undefined && !saved.receipt),
      false
    );
  }

  /** The browser tabs (Chrome target IDs) of forms still waiting for the user. */
  async waitingTabs(botId: string): Promise<string[]> {
    return this.state(
      async (state) => Object.values(state.forms).flatMap((saved) => saved.botId === botId && saved.binding && !saved.receipt ? [saved.binding.pageId] : []),
      false
    );
  }

  async beginTurn(botId: string, runId: string) {
    return this.state(async state => {
      for (const saved of Object.values(state.forms)) if (saved.botId === botId && saved.values) {
        if (saved.heldRunId && saved.heldRunId !== runId) this.discardHold(saved);
        else saved.heldRunId = runId;
      }
    });
  }

  async endTurn(botId: string, runId: string) {
    return this.state(async state => {
      for (const saved of Object.values(state.forms)) if (saved.botId === botId && saved.heldRunId === runId) this.discardHold(saved);
    });
  }

  private discardHold(saved: SavedForm) {
    delete saved.values; delete saved.heldUntil; delete saved.heldRunId;
    if (saved.receipt) { delete saved.receipt.heldUntil; saved.receipt.fields = saved.receipt.fields.map(field => field.status === "held" ? {...field,status:"dropped"} : field); }
  }

  private receiptContext(saved: SavedForm) {
    return {title:saved.form.title,domain:saved.form.domain,fieldTypes:Object.fromEntries(saved.form.fields.map(field=>[field.id,field.type])),requestedSubmit:saved.form.submitAfterFill};
  }

  async prepare(botId: string, formId: string, raw: unknown) {
    const form = parseUserForm(raw);
    const saved = (state: FormState) => {
      const existing = state.forms[formId];
      if (!existing) return undefined;
      if (existing.botId !== botId) throw new Error("Form is unavailable");
      return {...existing.form,...(existing.preflightNote ? {preflightNote:existing.preflightNote} : {})};
    };
    const existing = await this.state(async (state) => saved(state));
    if (existing) return existing;
    // The page check runs outside the queue. Every bot's turn start and end waits
    // on that queue, so a slow or stuck check must not hold it.
    let binding: FormPageBinding | undefined;
    let preflightNote: string | undefined;
    if (form.fields.some((field) => field.target)) {
      const prepared = await this.preflight(botId, form);
      if (normalizeFormDomain(prepared.binding.domain) !== form.domain)
        throw new Error("The browser page does not match the requested domain");
      const reachable = new Set(prepared.reachable);
      const skipped = Object.fromEntries(form.fields.filter(field=>field.target&&!reachable.has(field.id)).map(field=>[field.id,prepared.failureKinds?.[field.id] ?? "target_missing"]));
      if (Object.keys(skipped).length) preflightNote = userFormSkippedFieldsNote(skipped);
      if (!form.fields.some((field) => field.target && reachable.has(field.id)))
        throw new FormPreparationError(userFormUnreachableResult(form, skipped), { error: "form_preflight_failed", fieldKinds: skipped });
      form.fields = form.fields.filter((field) => !field.target || reachable.has(field.id));
      binding = prepared.binding;
    }
    return this.state(async (state) => {
      // The same request can arrive twice; the first one saved stands.
      const raced = saved(state);
      if (raced) return raced;
      state.forms[formId] = { botId, form, binding, createdAt: Date.now(),preflightNote };
      return {...form,...(preflightNote ? {preflightNote} : {})};
    });
  }

  // A failure without a kind means the browser or its driver could not be reached. Like the
  // reference, retry once before refusing the form.
  private async preflight(botId: string, form: UserForm) {
    for (let attempt = 0; ; attempt++) {
      try { return await (await this.browser(botId)).prepare(form); }
      catch (error) {
        if ((error as { kind?: unknown } | undefined)?.kind) throw error;
        if (attempt) throw new FormPreparationError(buildUserFormDriverUnavailableResult(form), { error: "form_driver_unavailable" });
      }
    }
  }

  async prefill(botId: string, formId: string) {
    return this.state(async (state) => {
      const saved = this.requireForm(state, botId, formId);
      return Object.fromEntries(
        saved.form.fields.flatMap((field) => {
          const key = formVaultKey(field, saved.form.domain);
          if (!key) return [];
          const entry = state.vault
            .filter((entry) => entry.key === key)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
          return entry ? [[field.id, entry.value]] : [];
        })
      );
    });
  }

  async savedExtraKeys(): Promise<string[]> {
    // Keys only: values and credential-provider identifiers never reach tools.
    return this.state(async state => [...new Set(state.vault.filter(entry => entry.key.startsWith("extra:")).map(entry => entry.key.slice(6)))].sort());
  }

  async submit(botId: string, formId: string, rawValues: unknown, saveToVault = false) {
    return this.state(async (state, checkpoint) => {
      const saved = this.requireForm(state, botId, formId);
      if (saved.receipt) return saved.receipt;
      if (saved.processing) {
        delete saved.values;
        return (saved.receipt = {
          formId,
          status: "submitted",
          interrupted: true,
          fields: saved.form.fields.map((field) => ({ id: field.id, status: "unknown" })),
          submitAttempted: false,
          submitSucceeded: false,
        });
      }
      const values = validateUserFormValues(saved.form, rawValues);
      saved.processing = true;
      await checkpoint();
      const browser = saved.binding ? await this.queuedBrowser(botId).catch(() => undefined) : undefined;
      const receipt = await this.fill(formId, saved, values, false, browser);
      delete saved.processing;
      if (saveToVault)
        for (const field of saved.form.fields) {
          const value = values[field.id];
          const key = formVaultKey(field, saved.form.domain);
          if (
            field.target &&
            (!saved.binding ||
              !(await browser?.canSave?.(saved.binding, field).catch(() => false)))
          )
            continue;
          if (key && typeof value === "string" && value.trim() && value.length <= 1024) {
            state.vault = state.vault.filter(
              (entry) => !(entry.key === key && entry.value === value)
            );
            state.vault.push({ key, value, label: field.label, updatedAt: Date.now() });
            state.vault = state.vault.slice(-200);
          }
        }
      saved.receipt = receipt;
      return receipt;
    });
  }

  async dismiss(botId: string, formId: string, mode: "dismissed" | "escalated" = "dismissed") {
    return this.state(async (state) => {
      const saved = this.requireForm(state, botId, formId);
      if (saved.receipt) return saved.receipt;
      delete saved.values;
      return (saved.receipt = {
        formId,
        ...this.receiptContext(saved),
        status: mode,
        fields: [],
        submitAttempted: false,
        submitSucceeded: false,
      });
    });
  }

  async remap(botId: string, raw: unknown, callId?: string) {
    const targets = parseFormRemap(raw);
    return this.state(async (state, checkpoint) => {
      const previous = Object.values(state.forms).find(
        (form) =>
          form.botId === botId && ((callId && form.remapCallId === callId) || form.remapPending)
      );
      if (previous) {
        if (previous.remapProcessing) {
          delete previous.values;
          delete previous.heldUntil;
          delete previous.remapProcessing;
          previous.receipt = {
            formId: previous.receipt!.formId,
            status: "submitted",
            interrupted: true,
            fields: previous.receipt!.fields.map((field) =>
              field.status === "held" ? { ...field, status: "unknown" } : field
            ),
            submitAttempted: false,
            submitSucceeded: false,
          };
        }
        return previous.receipt!;
      }
      const candidate = Object.entries(state.forms)
        .filter(([, item]) => item.botId === botId && item.values && !item.remapped)
        .sort(([, a], [, b]) => b.createdAt - a.createdAt)[0];
      if (!candidate) throw new Error("No held form fields remain for this bot");
      const [formId, saved] = candidate;
      const held = saved.values!;
      const unknownFieldIds = targets.filter(target => !Object.hasOwn(held,target.fieldId)).map(target=>target.fieldId);
      if (unknownFieldIds.length) return {...saved.receipt!, unknownFieldIds, heldFieldIds:Object.keys(held)};
      const selected = new Set(targets.map((target) => target.fieldId));
      const dropped = Object.keys(held).filter((id) => !selected.has(id));
      const fields = targets.map((target) => ({
        ...saved.form.fields.find((field) => field.id === target.fieldId)!,
        target: target.target,
      }));
      saved.remapped = true;
      saved.remapCallId = callId;
      saved.remapProcessing = true;
      saved.remapPending = true;
      await checkpoint();
      const original = saved.form;
      saved.form = { ...original, fields, submitAfterFill: false };
      // A remap explicitly binds new targets on the same consented host.
      const browser = saved.binding ? await this.queuedBrowser(botId) : undefined;
      if (saved.binding && browser) {
        if (browser.rebind) {
          try { saved.binding = await browser.rebind(saved.binding, saved.form); }
          catch {
            // Keep the stale binding: its document guard refuses any write.
            saved.binding = { ...saved.binding, documentId: undefined, fieldDocuments: undefined };
          }
        } else if (saved.binding.documentId) {
          saved.binding = { ...saved.binding, documentId: undefined, fieldDocuments: undefined };
        } else delete saved.binding.url; // Legacy/mock adapters without document binding.
      }
      const receipt = await this.fill(formId, saved, held, true, browser);
      saved.form = original;
      delete saved.remapProcessing;
      receipt.fields.push(...dropped.map((id) => ({ id, status: "dropped" as const })));
      delete saved.values;
      delete saved.heldUntil;
      saved.receipt = receipt;
      return receipt;
    });
  }

  async pendingRemaps(botId: string) {
    return this.state(async (state) =>
      Object.values(state.forms)
        .filter((saved) => saved.botId === botId && saved.remapPending && saved.receipt)
        .map((saved) => {
          if (saved.remapProcessing) {
            delete saved.remapProcessing;
            delete saved.values;
            delete saved.heldUntil;
            saved.receipt = {
              ...saved.receipt!,
              interrupted: true,
              fields: saved.receipt!.fields.map((field) =>
                field.status === "held" ? { ...field, status: "unknown" } : field
              ),
              submitAttempted: false,
              submitSucceeded: false,
            };
          }
          return saved.receipt!;
        })
    );
  }
  async acknowledgeRemap(botId: string, formId: string) {
    return this.state(async (state) => {
      const saved = this.requireForm(state, botId, formId);
      delete saved.remapPending;
    });
  }

  private requireForm(state: FormState, botId: string, formId: string): SavedForm {
    const saved = state.forms[formId];
    if (!saved || saved.botId !== botId) throw new Error("Form is unavailable or expired");
    return saved;
  }

  private async fill(
    formId: string,
    saved: SavedForm,
    values: UserFormValues,
    remap: boolean,
    browser: FormBrowser | undefined
  ): Promise<UserFormReceipt> {
    const receipt: UserFormReceipt = {
      formId,
      ...this.receiptContext(saved),
      status: "submitted",
      fields: [],
      submitAttempted: false,
      submitSucceeded: false,
    };
    const held: UserFormValues = Object.create(null);
    for (const field of saved.form.fields) {
      const value = values[field.id];
      if (!field.target || value === undefined || value === "") {
        receipt.fields.push({ id: field.id, status: "unfilled" });
        continue;
      }
      let filled = false;
      // Like the reference, a field skipped after the page left the consented host carries no kind.
      let failureKind: string | undefined = receipt.domainMismatch ? undefined : receipt.pageMoved ? "page_moved" : "driver_unavailable";
      if (!receipt.domainMismatch && !receipt.pageMoved && browser && saved.binding) {
        try { filled = await browser.fill(saved.binding, field, value); failureKind = "fill_op_failed"; }
        catch (error) {
          const failure = error as {kind?:string; liveHost?:string; message?:string};
          const message = failure.message ?? "";
          if (failure.kind === "domain_mismatch" || /changed domain/.test(message)) receipt.domainMismatch = {liveHost:failure.liveHost};
          else if (failure.kind === "page_moved") receipt.pageMoved = {signal:"navigated"};
          failureKind = receipt.domainMismatch ? undefined : receipt.pageMoved ? "page_moved" : failure.kind ?? (/stale|unknown.*ref/i.test(message) ? "target_gone" : /hidden/i.test(message) ? "hidden_target" : /missing|ambiguous/i.test(message) ? "target_missing" : "fill_op_failed");
          if (failureKind && !USER_FORM_FILL_FAILURE_KINDS.includes(failureKind)) failureKind = "fill_op_failed";
        }
      }
      if (!filled && failureKind) (receipt.fillFailureKinds ??= {})[field.id] = failureKind;
      const retain = !filled && !remap && !receipt.domainMismatch && !(failureKind && USER_FORM_REMAP_CANNOT_CURE.includes(failureKind));
      receipt.fields.push({ id: field.id, status: filled ? "filled" : retain ? "held" : "dropped" });
      if (retain) held[field.id] = value;
    }
    if (
      saved.form.submitAfterFill &&
      saved.binding &&
      browser &&
      saved.form.fields
        .filter((field) => field.target)
        .every((field) =>
          receipt.fields.some((item) => item.id === field.id && item.status === "filled")
        )
    ) {
      receipt.submitAttempted = true;
      receipt.submitSucceeded = await browser
        .submit(saved.binding, saved.form.fields.filter((field) => field.target).at(-1)!)
        .catch(() => false);
    }
    if (receipt.domainMismatch) {
      for (const id of Object.keys(held)) delete held[id];
      receipt.fields = receipt.fields.map(field => field.status === "held" ? {...field,status:"dropped"} : field);
    }
    if (Object.keys(held).length) {
      saved.values = held;
      delete saved.heldUntil;
      delete saved.heldRunId;
      if (browser && saved.binding) {
        let snapshot = await browser
          .snapshot(saved.binding)
          .catch(() => "Browser snapshot unavailable; use request_box_help.");
        for (const value of Object.values(values))
          if (typeof value === "string" && value)
            snapshot = snapshot.split(value).join("[withheld]");
        receipt.snapshot = snapshot;
      }
    } else {
      delete saved.values;
      delete saved.heldUntil;
    }
    return receipt;
  }
}

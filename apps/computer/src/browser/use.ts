import { randomUUID } from "node:crypto";
import { pdfPageCount, runBrowserCode, type RunCodeRequest } from "./run-code";
import { findPageLines } from "./find";
import { saveLargeBrowserOutput } from "./output";
import { BrowserUploads, uploadPayloads } from "./uploads";
import { snapshotAcrossFrames, refHandle, frameRefsByPage, referenceFill, referenceType, editableHandle, writeTargetFrameIsHidden, WRITE_TARGET_IS_HIDDEN_FN, gotoWithRecovery, navigationNote, recoverErrorPage, settleIntoErrorPage, isChromeErrorPage, markSecretFill, SPLIT_CHAR_GROUP_FN } from "./reference-driver";
import { resolveReferenceSelectOptions, selectTheOptionMatchingSecretWithoutNamingIt } from "./reference-select";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { mkdir, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { agentWriteStream } from "../agent-file-stream";
import { join } from "node:path";
import { homedir } from "node:os";
import { BrowserDownloads } from "./downloads";
import { withTabSession } from "./tab-session";
import type { Browser, BrowserContext, CDPSession, Dialog, ElementHandle, Frame, Locator, Page } from "playwright-core";
import { outOfProcessPlaywright } from "./playwright-driver";
import { CdpConnection } from "./cdp-connection";
import { normalizeFormDomain, formFieldIsSecret, type UserForm, type UserFormField } from "@openteam/contracts";
import type { FormPageBinding } from "../user-form-host";
import type { SavedTabLease } from "../screen/restore-tabs";
import { forgetTab, markTabLoaded, markTabUsed, restoreTabUse, tabUsedAt, takeTabReloaded, unloadedTab, unloadedTabIds } from "./unloaded-tabs";
import { unloadAgain } from "../screen/tab-unload";
import { onSite, webHost, type BoxHelpPage } from "../box-help-page";
import { redactSecrets } from "@openteam/shell-jobs";

type JsonObject = Record<string, unknown>;
const textResult = (
  text: string,
  details: Record<string, unknown> = {}
): AgentToolResult<Record<string, unknown>> => ({
  content: [{ type: "text", text }],
  details,
});

/**
 * Protected values as a page or script commonly carries them: as they are, URL-encoded and in
 * base64. Short values are left as they are; their encodings are too short to tell from other text.
 */
export const secretForms = (values: Iterable<string>): string[] => {
  const forms = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    forms.add(value);
    if (value.length < 4) continue;
    const base64 = Buffer.from(value).toString("base64");
    for (const form of [encodeURIComponent(value), encodeURIComponent(value).replace(/%20/g, "+"), base64, base64.replace(/=+$/, ""),
      Buffer.from(value).toString("base64url")]) forms.add(form);
  }
  return [...forms];
};

/**
 * Redacts protected values from text, and from data string by string. Data keeps its shape, so
 * a value made of digits cannot break a number beside it; a number equal to one is replaced.
 */
export const secretRedaction = (values: readonly string[]) => {
  // Found by their first two characters: a cookie import protects hundreds of values at once,
  // and every result is searched for all of them. The longest match at a position wins.
  const single = new Set<string>(), byStart = new Map<number, string[]>();
  const start = (text: string, at: number) => text.charCodeAt(at) * 65536 + text.charCodeAt(at + 1);
  for (const secret of [...new Set(values.flatMap(value => value ? [value, JSON.stringify(value).slice(1, -1)] : []))].sort((a, b) => b.length - a.length)) {
    if (secret.length === 1) single.add(secret);
    else byStart.set(start(secret, 0), [...byStart.get(start(secret, 0)) ?? [], secret]);
  }
  const text = (value: string) => {
    if (!single.size && !byStart.size) return value;
    let result = "", copied = 0;
    for (let at = 0; at < value.length;) {
      const match = byStart.get(start(value, at))?.find(secret => value.startsWith(secret, at)) ?? (single.has(value[at]!) ? value[at]! : undefined);
      if (match === undefined) { at++; continue; }
      result += `${value.slice(copied, at)}[REDACTED]`;
      copied = at += match.length;
    }
    return copied ? result + value.slice(copied) : value;
  };
  const data = (value: unknown): unknown =>
    typeof value === "string" ? text(value)
    : typeof value === "number" ? values.includes(String(value)) ? "[REDACTED]" : value
    : Array.isArray(value) ? value.map(data)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), data(item)]))
    : value;
  return { text, data };
};

/** The model names elements by target; the driver addresses them by ref. */
const driverArguments = (toolName: string, args: JsonObject): JsonObject => {
  if (["browser_click", "browser_type", "browser_select_option"].includes(toolName)) {
    const { target, ...rest } = args;
    return target === undefined ? args : { ...rest, ref: target };
  }
  if (toolName === "browser_drag") {
    const { startTarget, endTarget, startElement, endElement, ...rest } = args;
    return { ...rest, sourceRef: startTarget, targetRef: endTarget, element: startElement, targetElement: endElement };
  }
  if (toolName === "browser_snapshot") {
    const { depth, ...rest } = args;
    return depth === undefined ? args : { ...rest, maxDepth: depth };
  }
  return args;
};

/** The tabs of an earlier connection: target IDs and last URLs by view ID, which a new one takes over. */
interface TabLease {
  targets: Map<string, string>;
  urls?: Map<string, string>;
  selected: string | null;
  nextId: number;
}

interface SnapshotElement {
  tag: string;
  role: string | null;
  name: string;
  type: string | null;
  disabled: boolean;
}

const INTERACTIVE_SELECTOR =
  'a[href],button,input:not([type="hidden"]),textarea,select,summary,[contenteditable="true"],[role],[tabindex]';

export const truncateAriaSnapshot = (snapshot: string, maxDepth: number): string => {
  const boundedDepth = Math.max(1, Math.min(40, Math.trunc(maxDepth)));
  const kept: string[] = [];
  let omitted = false;
  for (const line of snapshot.split("\n")) {
    const indentation = line.match(/^\s*/)?.[0].length ?? 0;
    const depth = Math.floor(indentation / 2) + 1;
    if (depth <= boundedDepth) kept.push(line);
    else omitted = true;
  }
  if (omitted) kept.push(`${"  ".repeat(boundedDepth)}- … deeper structure omitted`);
  return kept.join("\n").trim();
};

const LOOPBACK_FORM_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];
const parseFrameUrl = (url: string) => { try { return new URL(url.startsWith("blob:") ? url.slice(5) : url); } catch { return null; } };
/** The reference driver's write-frame rule: the top page is on the consented site, and the control's
 * frame is https (any site, so embedded card frames count) or on that site. Loopback sites take http. */
export const formWriteFrameAllowed = (consentedHost: string, topUrl: string, controlFrameUrl: string): boolean => {
  const consented = consentedHost.trim().toLowerCase();
  const loopback = LOOPBACK_FORM_HOSTS.includes(consented);
  const apex = consented.replace(/^www\./, "");
  const domains = loopback ? LOOPBACK_FORM_HOSTS : [apex.includes(".") ? apex : consented];
  const onSite = (url: string) => {
    const parsed = parseFrameUrl(url);
    if (!parsed || !(parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback))) return false;
    const host = parsed.hostname.toLowerCase();
    return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  };
  return parseFrameUrl(controlFrameUrl)?.protocol === "https:" || onSite(controlFrameUrl) ? onSite(topUrl) : false;
};
const TAB_TITLE_MS = 2_000;
const FORM_FRAME_READ_MS = 4_000;
const withinFormFrameRead = async <T>(read: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([read, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The frame could not be read in time")), FORM_FRAME_READ_MS); })]); }
  finally { clearTimeout(timer); }
};

/**
 * Pair the agent's open tabs (view ID -> last URL) with the tabs a reopened browser restored:
 * exact URL first, then the same page ignoring query and fragment. Each tab is used once.
 * A tab whose page changed as it loaded (a sign-in redirect, say) matches neither; when it is the
 * only one left on both sides it is the same tab. Restored tabs come in no particular order, so
 * two or more left over are not guessed.
 */
export function adoptRestoredTabs<T extends { url: string }>(views: ReadonlyMap<string, string>, restored: readonly T[]): Map<string, T> {
  const page = (url: string) => { try { const parsed = new URL(url); return parsed.origin + parsed.pathname; } catch { return url; } };
  const adopted = new Map<string, T>();
  const taken = new Set<T>();
  for (const same of [(a: string, b: string) => a === b, (a: string, b: string) => page(a) === page(b)])
    for (const [viewId, url] of views) {
      if (adopted.has(viewId)) continue;
      const tab = restored.find((candidate) => !taken.has(candidate) && same(candidate.url, url));
      if (tab) { adopted.set(viewId, tab); taken.add(tab); }
    }
  const viewsLeft = [...views.keys()].filter((viewId) => !adopted.has(viewId));
  const tabsLeft = restored.filter((tab) => !taken.has(tab) && /^(https?|file):/.test(tab.url));
  const [viewId, ...otherViews] = viewsLeft, [tab, ...otherTabs] = tabsLeft;
  if (viewId && tab && !otherViews.length && !otherTabs.length) adopted.set(viewId, tab);
  return adopted;
}

export class BrowserUseSession {
  private endpoint?: string;
  private readonly uploads = new BrowserUploads();
  configureUploads(workspace: string, excludedRoots: string[] = [], attachmentRoots: string[] = []) {
    this.uploads.workspace = workspace; this.uploads.excludedRoots = excludedRoots; this.uploads.attachmentRoots = attachmentRoots;
  }
  private readonly uploadReviews = new WeakMap<object, {page: Page; state: unknown}>();
  async uploadReviewTarget(args: JsonObject) {
    const page = await this.ensurePage(this.viewId(args));
    const state = await this.uploads.observe(page);
    const safeUrl = (value: string) => { const url = new URL(value); url.username = ""; url.password = "";
      return redactSecrets(url.href, [...this.privateValues]).slice(0, 2048); };
    const observation = {viewId: this.idFor(page), ...state, url: safeUrl(state.url), frameUrl: safeUrl(state.frameUrl)};
    this.uploadReviews.set(observation, {page, state});
    return observation;
  }
  async assertUploadReviewTarget(args: JsonObject, expected: unknown) {
    const binding = expected && typeof expected === "object" ? this.uploadReviews.get(expected) : undefined;
    if (!binding || binding.page !== await this.ensurePage(this.viewId(args)))
      throw new Error("File chooser changed before file attachment");
    await this.uploads.assert(binding.page, binding.state);
  }
  private async respondToUpload(args: JsonObject) {
    const page = await this.ensurePage(this.viewId(args));
    const count = await this.uploads.respond(page, args.paths);
    return this.pageState(page, count ? `Uploaded ${count} file(s)` : "Cancelled file chooser");
  }

  private readonly ids = new WeakMap<Page, string>();
  private readonly refs = new Map<string, Map<string, ElementHandle<HTMLElement>>>();
  private readonly ownedPages = new Set<Page>();
  private readonly openers = new WeakMap<Page, Page>();
  private readonly targetIds = new Map<string, string>();
  // View ID -> its last main-frame URL, for tabs still open. A browser reopened after an idle
  // close restores its tabs under new target IDs; this maps them back to the agent's view IDs.
  private readonly viewUrls = new Map<string, string>();
  // Playwright never revives a crashed Page, even after Chrome reloads the same
  // tab, so a crash makes this connection unusable: view ID -> Chrome target ID.
  private readonly crashedViews = new Map<string, Promise<string | null>>();
  // Chrome target ID -> when it was last reloaded after a crash.
  private crashReloads = new Map<string, number>();
  private recoveryNotice: string | null = null;
  /** The call in progress works without the current tab's page: navigating away, or managing tabs. */
  private loadOptional = false;
  private readonly cdpSessions = new WeakMap<Page, Promise<CDPSession>>();
  private nextViewId = 1;
  private currentViewId: string | null = null;
  private screenshotOrdinal = 0;
  private observationMode: "image" | "dom" = "dom";
  // DOM observations carry actionable references; explicit screenshots remain available.
  configureObservationMode(mode: "image" | "dom") { this.observationMode = mode; }
  private downloads?: BrowserDownloads;
  private readonly dialogs = new Map<Page, Dialog>();
  private readonly dialogObservers = new WeakMap<Page, Promise<void>>();
  private readonly dialogLiveness = new WeakMap<Dialog, Promise<void>>();
  private dialogOpened?: (page: Page) => void;
  private unfinishedOperation?: Promise<AgentToolResult<Record<string, unknown>>>;
  private dialogTimedOutOperation?: Promise<AgentToolResult<Record<string, unknown>>>;
  private cancelledNavigation?: Promise<AgentToolResult<Record<string, unknown>>>;
  private scriptDialogOpened?: (page: Page) => void;
  private scriptOperation?: Promise<AgentToolResult<Record<string, unknown>>>;
  private async drainDialogAction(): Promise<AgentToolResult<Record<string, unknown>> | undefined> {
    const operation = this.unfinishedOperation;
    try { return await operation; }
    catch (error) {
      // The dialog can arrive while the action's post-click screenshot starts.
      // Its failed observation is superseded by the fresh post-dialog snapshot.
      const expiredWhileDialogOpen = operation && operation === this.dialogTimedOutOperation &&
        /[Tt]imeout\s+\d+ms exceeded/.test(String(error));
      if (!expiredWhileDialogOpen && !/Open JavaScript dialog prevents evaluation/.test(String(error)) &&
          !(operation && operation === this.cancelledNavigation && /net::ERR_ABORTED/.test(String(error)))) throw error;
    }
    finally {
      if (this.unfinishedOperation === operation) this.unfinishedOperation = undefined;
      if (this.scriptOperation === operation) this.scriptOperation = undefined;
      if (this.cancelledNavigation === operation) this.cancelledNavigation = undefined;
      if (this.dialogTimedOutOperation === operation) this.dialogTimedOutOperation = undefined;
    }
  }

  private dialogState(page: Page, summary = "Browser action opened a dialog") {
    const dialog = this.dialogs.get(page)!;
    const pendingDialog = { type: dialog.type(), message: dialog.message(), defaultValue: dialog.defaultValue() };
    return textResult(`### Result\n${summary}\n### Modal state\n- [${JSON.stringify(pendingDialog.type)} dialog with message ${JSON.stringify(pendingDialog.message)}]: can be handled by browser_handle_dialog, or through native Computer controls. The page is paused; do not repeat the action that opened it.`,
      { viewId: this.idFor(page), url: page.url(), pendingDialog });
  }

  private async observeDialogs(page: Page): Promise<void> {
    let observer = this.dialogObservers.get(page);
    if (!observer) {
      observer = (async () => {
        const cdp = await this.cdpFor(page);
        cdp.on("Page.javascriptDialogClosed", event => {
          if (!event.result && this.dialogs.get(page)?.type() === "beforeunload")
            this.cancelledNavigation = this.unfinishedOperation;
          this.dialogs.delete(page);
        });
        const { targetInfo } = await cdp.send("Target.getTargetInfo");
        this.targetIds.set(this.idFor(page), targetInfo.targetId);
        await cdp.send("Page.enable");
      })().catch(error => { this.dialogObservers.delete(page); throw error; });
      this.dialogObservers.set(page, observer);
    }
    // A popup can pause in its first script before Page.enable finishes. Its
    // dialog must remain answerable while observation is being initialized.
    if (this.dialogs.has(page)) void observer.catch(() => {});
    else await observer;
  }

  private cdpFor(page: Page): Promise<CDPSession> {
    let connection = this.cdpSessions.get(page);
    if (!connection) {
      connection = this.context.newCDPSession(page).catch(error => {
        this.cdpSessions.delete(page);
        throw error;
      });
      this.cdpSessions.set(page, connection);
    }
    return connection;
  }

  private constructor(
    private readonly browser: Browser,
    private readonly context: BrowserContext,
    private readonly artifactDirectory: string,
    private readonly downloadDirectory: string,
    private readonly adoptDesktopPages = false
  ) {
    // Playwright otherwise auto-dismisses dialogs with no listeners, including
    // dialogs in another worker's tab on a separate connection to this Chrome.
    context.on("dialog", dialog => {
      const page = dialog.page();
      if (!page) return;
      if (this.ownedPages.has(page)) this.recordDialog(page, dialog);
      else void page.opener().then(opener => {
        if (!opener || !this.ownedPages.has(opener) || page.isClosed()) return;
        this.openers.set(page, opener);
        this.trackPage(page);
        this.currentViewId = this.idFor(page);
        this.recordDialog(page, dialog);
      }).catch(() => {});
    });
  }

  private recordDialog(page: Page, dialog: Dialog): void {
    if (this.dialogs.get(page) === dialog) return;
    this.dialogs.set(page, dialog);
    this.dialogOpened?.(page);
  }

  // The runtime endpoint belongs to one bot desktop. Native Chrome and its
  // managed workers must see the same tabs; explicit false retains an isolated
  // lease for callers that intentionally share an endpoint with unrelated work.
  static async connect(endpoint: string, artifactDirectory: string, adoptExisting = true, downloadDirectory = join(homedir(), "Downloads"), lease?: TabLease, connectTimeoutMs?: number, revived = false): Promise<BrowserUseSession> {
    const driver = await outOfProcessPlaywright();
    const attach = () => attachAfterReloads(() =>
      driver.playwright.chromium.connectOverCDP(endpoint, connectTimeoutMs ? { timeout: connectTimeoutMs } : undefined), endpoint);
    // `revived`: reconnect() has already reloaded crashed tabs.
    const crashReloads = new Map<string, number>();
    const unloaded = new Set(unloadedTabIds());
    const { browser, notice } = revived ? { browser: await attach(), notice: null } : await firstAttach(attach, endpoint, crashReloads);
    const context = browser.contexts()[0];
    if (!context) throw new Error("Chromium did not provide a default browser context");
    const session = new BrowserUseSession(browser, context, artifactDirectory, downloadDirectory, adoptExisting);
    session.endpoint = endpoint;
    session.crashReloads = crashReloads;
    session.recoveryNotice = notice;
    session.downloads = await BrowserDownloads.create(browser, context, () => session.leasedPages(), downloadDirectory);
    if (lease) {
      session.nextViewId = lease.nextId;
      session.currentViewId = lease.selected;
      const unmatched: Array<{ page: Page; targetId: string; url: string }> = [];
      const pages = context.pages();
      for (const page of pages) {
        const cdp = await context.newCDPSession(page);
        try {
          const { targetInfo } = await cdp.send("Target.getTargetInfo");
          const match = [...lease.targets].find(([, target]) => target === targetInfo.targetId);
          if (match) {
            session.ids.set(page, match[0]);
            session.targetIds.set(match[0], targetInfo.targetId);
            session.trackPage(page);
          } else unmatched.push({ page, targetId: targetInfo.targetId, url: targetInfo.url });
        } finally { await cdp.detach(); }
      }
      // No tab kept its target: the browser was reopened (after an idle close) with its tabs restored.
      if (unmatched.length && unmatched.length === pages.length && lease.urls?.size) {
        const restored = adoptRestoredTabs(lease.urls, unmatched);
        // In the agent's tab order, so the open-tabs list keeps its indices.
        for (const viewId of lease.urls.keys()) {
          const tab = restored.get(viewId);
          if (!tab) continue;
          session.ids.set(tab.page, viewId);
          session.targetIds.set(viewId, tab.targetId);
          session.trackPage(tab.page);
        }
        if (restored.size) session.recoveryNotice ??= `The browser was reopened after being idle and its tabs were restored with the same IDs (${[...restored.keys()].join(", ")}). They reloaded, so element refs from before no longer work: take a new snapshot.`;
      }
    }
    if (adoptExisting) {
      for (const page of context.pages()) session.trackPage(page);
      context.on("page", page => session.trackPage(page));
      if (!lease) {
        const latest = session.leasedPages().at(-1);
        if (latest) session.currentViewId = session.idFor(latest);
      }
    } else if (!lease) session.trackPage(await context.newPage());
    // Setting a page up for this connection loaded every unloaded tab again, as showing it would.
    // Last, since the set-up above attaches to each tab once more.
    if (unloaded.size) {
      const current = session.leasedPages().find(page => session.idFor(page) === session.currentViewId);
      await unloadAgain(Number(new URL(endpoint).port), unloaded, current && await session.targetFor(current).catch(() => undefined));
    }
    await session.ensurePage();
    return session;
  }

  /** A first connection to a bot's browser, with none to reconnect through. `lease` holds the tabs an idle close saved. */
  static open(endpoint: string, artifactDirectory: string, lease?: TabLease): Promise<BrowserUseSession> {
    return connectWithRetry(timeout => BrowserUseSession.connect(endpoint, artifactDirectory, true, undefined, lease, timeout));
  }

  async reconnect(endpoint: string): Promise<BrowserUseSession> {
    // A crashed tab blocks every new connection until it is reloaded, so revive
    // crashed tabs over raw CDP first, then drop this connection's dead Page
    // objects. Every tab is checked: a crash event can be missed, for example
    // when the old connection dropped at the same time.
    const crashReloads = new Map(this.crashReloads);
    const known = (await Promise.all(this.crashedViews.values())).filter((id): id is string => !!id);
    const { notice, reopened } = await reviveCrashedTabs(endpoint, known, crashReloads, [...this.targetIds.values()]).catch(error => ({ reopened: false,
      notice: `A browser tab crashed and could not be reloaded (${error instanceof Error ? error.message : String(error)}).` }));
    if (this.crashedViews.size || notice) await Promise.race([this.browser.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5_000))]);
    // Retain exact IDs and selection. Desktop sessions also adopt new native
    // tabs from their same scoped endpoint; isolated leases never do so.
    // The failed action is not replayed. Element refs must be observed again.
    // A reopened browser's restored tabs were left to load on their own; connect() reloads one that crashed since.
    const session = await connectWithRetry(timeout => BrowserUseSession.connect(endpoint, this.artifactDirectory, this.adoptDesktopPages,
      this.downloadDirectory, { targets: this.targetIds, urls: this.viewUrls, selected: this.currentViewId, nextId: this.nextViewId }, timeout, !reopened));
    session.registerPrivateValues([...this.privateValues]);
    session.configureObservationMode(this.observationMode);
    if (!reopened) session.crashReloads = crashReloads;
    session.recoveryNotice = notice ?? session.recoveryNotice;
    return session;
  }

  private markCrashed(page: Page): void {
    const viewId = this.idFor(page);
    if (this.crashedViews.has(viewId)) return;
    const fallback = () => this.targetIds.get(viewId) ?? null;
    this.crashedViews.set(viewId, Promise.race([
      this.targetFor(page).catch(fallback),
      new Promise<string | null>(resolve => setTimeout(() => resolve(fallback()), 3_000)),
    ]));
  }

  get connected(): boolean {
    return !this.retired && this.browser.isConnected() && this.crashedViews.size === 0;
  }

  /** Each open tab's committed URL, by Chrome target ID. */
  committedUrls(): Map<string, string> {
    const urls = new Map<string, string>();
    for (const page of this.leasedPages()) {
      const viewId = this.idFor(page), target = this.targetIds.get(viewId), url = this.viewUrls.get(viewId);
      if (target && url) urls.set(target, url);
    }
    return urls;
  }

  /** The agent's tabs (IDs, last URLs, order, selection), kept with an idle-closed browser's restore marker. */
  savedLease(): SavedTabLease {
    const views = this.leasedPages().map((page): [string, string] => [this.idFor(page), this.viewUrls.get(this.idFor(page)) ?? page.url()]);
    return { views, selected: this.currentViewId, nextId: this.nextViewId };
  }

  /** The next result opens with this instead of the reconnect's own note: the caller knows why the browser reopened. */
  replaceRecoveryNotice(notice: string): void { this.recoveryNotice = notice; }

  private retired = false;
  /** Gives up on this connection after a command that never returned. `reconnect()` replaces it. */
  retire(): void {
    this.retired = true;
    void this.browser.close().catch(() => {});
  }

  private readonly privateValues = new Set<string>();
  registerPrivateValues(values: string[]) { for (const value of values) if (value) this.privateValues.add(value); }
  private redaction?: { size: number; redact: ReturnType<typeof secretRedaction> };
  /** Redaction for what a call returns to the model. Values are only ever added, so the count dates it. */
  private outputRedaction() {
    if (this.redaction?.size !== this.privateValues.size)
      this.redaction = { size: this.privateValues.size, redact: secretRedaction(secretForms(this.privateValues)) };
    return this.redaction.redact;
  }
  // A script's result is JSON whose strings are already redacted; redacting it again as text could break a number.
  private readonly redactedParts = new WeakSet<object>();

  async importPrivateCookies(cookies: Array<Record<string, unknown>>): Promise<{injected:number;failed:number}> {
    this.registerPrivateValues(cookies.flatMap(cookie => typeof cookie.value === "string" ? [cookie.value] : []));
    const page = await this.ensurePage(); const cdp = await this.context.newCDPSession(page);
    let injected = 0;
    try {
      for (const cookie of cookies) {
        try { const result = await cdp.send("Network.setCookie", cookie as never); if (!result.success) break; injected++; }
        catch { break; }
      }
      return {injected,failed:cookies.length-injected};
    }
    finally { await cdp.detach(); }
  }

  private readonly formPageIds = new WeakMap<Page, string>();
  private async formPageId(page: Page): Promise<string> {
    const known = this.formPageIds.get(page); if (known) return known;
    const { targetInfo } = await withTabSession(this.context, page, cdp => cdp.send("Target.getTargetInfo"));
    this.formPageIds.set(page, targetInfo.targetId); return targetInfo.targetId;
  }

  async formPages(domain: string): Promise<FormPageBinding[]> {
    const pages: FormPageBinding[] = [];
    for (const page of this.leasedPages()) {
      try { if (normalizeFormDomain(page.url()) === domain) pages.push({ pageId: await this.formPageId(page), domain, url: page.url() }); } catch { /* Non-web tab. */ }
    }
    return pages;
  }

  /** Before a desktop handoff, bring a tab on the step's host or site to the front, or open the
   * step's address when no web page is open. Other tabs are left as they are. */
  async presentHandoffPage(target: BoxHelpPage): Promise<"focused" | "opened" | "unchanged"> {
    const web = this.leasedPages().flatMap((page) => {
      const host = webHost(page.url());
      return host ? [{ page, host }] : [];
    });
    const match =
      target.hosts.map((host) => web.find((candidate) => candidate.host === host)).find(Boolean) ??
      (target.domain ? web.find((candidate) => onSite(candidate.host, target.domain!)) : undefined);
    if (match) {
      await match.page.bringToFront();
      this.currentViewId = this.idFor(match.page);
      return "focused";
    }
    if (!target.url || web.length) return "unchanged";
    const page = await this.ensurePage();
    await page.bringToFront();
    // A slow page still counts as opened: the user takes over from wherever it got to.
    await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 8_000 }).catch(() => undefined);
    return "opened";
  }

  private async formPage(binding: FormPageBinding): Promise<Page> {
    // A tab that cannot be identified is not the form's tab; it must not stop the search.
    for (const page of this.leasedPages()) if (await this.formPageId(page).catch(() => undefined) === binding.pageId) {
      if (normalizeFormDomain(page.url()) !== binding.domain) throw Object.assign(new Error("The form page changed domain"), {kind:"domain_mismatch",liveHost:normalizeFormDomain(page.url())});
      if (binding.url && page.url() !== binding.url) throw Object.assign(new Error("The form page moved"), {kind:"page_moved"});
      return this.loaded(page);
    }
    throw Object.assign(new Error("The form tab is no longer available"), {kind:"page_moved"});
  }

  private async formHandle(page: Page, field: UserFormField, domain: string): Promise<ElementHandle<HTMLElement>> {
    const target = field.target; if (!target) throw new Error("No fill target");
    let handle: ElementHandle<HTMLElement>;
    if (target.kind === "ref") {
      try {handle = await this.requireRef(page, target.value.replace(/^\[?ref=|\]$/g, ""));}
      catch {
        // A stale ref can recover only by this field's own label, on the same consented page.
        const { matches } = await this.formTargetsInFrames(page, (frame) => frame.getByLabel(field.label, { exact: true }));
        if(matches.length!==1)throw Object.assign(new Error("The form control was replaced and its label is no longer unambiguous"),{kind:"page_moved"});
        handle=matches[0]!;
      }
    } else {
      const { matches, unreadable } = await this.formTargetsInFrames(page, (frame) => target.kind === "selector" ? frame.locator(target.value) : frame.getByLabel(target.value, { exact: true }));
      if (matches.length !== 1) throw Object.assign(new Error("The fill target is missing or ambiguous"), { kind: !matches.length && unreadable ? "in_unreachable_frame" : "target_missing" });
      handle = matches[0]!;
    }
    await this.refuseForeignFormFrame(page, handle, domain);
    return handle;
  }

  // Every frame counts, cross-origin ones included. A frame that cannot be read in time is
  // counted, so a miss can say the field may sit inside it.
  private async formTargetsInFrames(page: Page, locate: (frame: Frame) => Locator) {
    const matches: ElementHandle<HTMLElement>[] = []; let unreadable = 0;
    for (const frame of page.frames()) {
      if (frame.isDetached()) continue;
      const locator = locate(frame);
      const count = await withinFormFrameRead(locator.count()).catch(() => undefined);
      if (count === undefined) { unreadable++; continue; }
      if (count > 1) throw Object.assign(new Error("The fill target is ambiguous"), { kind: "target_missing" });
      if (count === 1) {
        const candidate = await withinFormFrameRead(locator.elementHandle()).catch(() => null);
        if (candidate) matches.push(candidate as ElementHandle<HTMLElement>);
      }
    }
    return { matches, unreadable };
  }

  // The reference driver's guard: read the URL inside the control's document (an about: frame
  // inherits its parent's), and write only under formWriteFrameAllowed.
  private async refuseForeignFormFrame(page: Page, handle: ElementHandle, domain: string) {
    const href = (frame: Frame) => withinFormFrameRead(frame.evaluate(() => location.href)).catch(() => "");
    let frame = await handle.ownerFrame().catch(() => null);
    let url = frame ? await href(frame) : "";
    while (frame && url.startsWith("about:")) { frame = frame.parentFrame(); url = frame ? await href(frame) : ""; }
    if (frame && formWriteFrameAllowed(domain, await href(page.mainFrame()), url)) return;
    throw Object.assign(new Error(`Frame origin refused ${JSON.stringify(parseFrameUrl(url)?.origin ?? "unknown")}: the page is not on the consented site or the control's frame is not secure, so the value was not written.`), { kind: "frame_origin_refused" });
  }

  // Stored in the encrypted host binding, never an ElementHandle. A reconnect
  // to the same live document works; a reload or browser restart cannot match.
  private async formDocumentId(frame: Frame): Promise<string> {
    return frame.evaluate(token => {
      const doc = document as Document & { __openteamFormDocumentId?: string };
      return doc.__openteamFormDocumentId ??= token;
    }, randomUUID());
  }

  private async verifyFormDocument(page: Page, binding: FormPageBinding, field: UserFormField, handle: ElementHandle<HTMLElement>) {
    const expected = binding.fieldDocuments?.[field.id];
    const live = await page.evaluate(() => (document as Document & { __openteamFormDocumentId?: string }).__openteamFormDocumentId);
    const matches = expected && binding.documentId && live === binding.documentId &&
      await handle.evaluate((node, token) => node.isConnected &&
        (node.ownerDocument as Document & { __openteamFormDocumentId?: string }).__openteamFormDocumentId === token, expected).catch(() => false);
    if (!matches) throw Object.assign(new Error("The reviewed form document changed; inspect the page and explicitly remap"), { kind: "page_moved" });
  }

  async rebindForm(binding: FormPageBinding, form: UserForm): Promise<FormPageBinding> {
    // Remapping consents to new controls on the original tab and host, never
    // another same-domain tab. It never submits automatically.
    const fresh: FormPageBinding = { pageId: binding.pageId, domain: binding.domain, sessionId: binding.sessionId };
    const page = await this.formPage(fresh);
    fresh.url = page.url();
    const prepared = await this.prepareForm(fresh, form);
    if (prepared.reachable.length !== form.fields.filter(field => field.target).length)
      throw Object.assign(new Error("Remapped controls are unavailable"), { kind: "target_missing" });
    return fresh;
  }

  async prepareForm(binding: FormPageBinding, form: UserForm): Promise<{reachable:string[];failureKinds:Record<string,string>}> {
    const page = await this.formPage(binding); const reachable: string[] = [], failureKinds:Record<string,string> = {};
    binding.documentId = await this.formDocumentId(page.mainFrame());
    binding.fieldDocuments = {};
    for (const field of form.fields) if (field.target) {
      try {
        const handle = await editableHandle(await this.formHandle(page, field, binding.domain)) as ElementHandle<HTMLElement>;
        if (await handle.evaluate(WRITE_TARGET_IS_HIDDEN_FN) || await writeTargetFrameIsHidden(page,handle)) failureKinds[field.id]="hidden_target";
        else if (await handle.evaluate((node) => node.isConnected && !node.hasAttribute("disabled") && !node.hasAttribute("readonly") && (node.matches("input,textarea,select") || node.isContentEditable))) {
          const owner = await handle.ownerFrame();
          if (!owner) throw new Error("Form frame unavailable");
          binding.fieldDocuments[field.id] = await this.formDocumentId(owner);
          await this.verifyFormDocument(page, binding, field, handle);
          reachable.push(field.id);
        }
        else failureKinds[field.id]="target_unavailable";
      } catch(error) { failureKinds[field.id]=(error as any).kind ?? "target_missing"; }
    }
    return {reachable,failureKinds};
  }

  async fillForm(binding: FormPageBinding, field: UserFormField, value: string | boolean): Promise<boolean> {
    const page = await this.formPage(binding);
    const handle = await editableHandle(await this.formHandle(page, field, binding.domain)) as ElementHandle<HTMLElement>;
    if (await handle.evaluate(WRITE_TARGET_IS_HIDDEN_FN) || await writeTargetFrameIsHidden(page, handle)) throw new Error("target_hidden");
    if (!await handle.evaluate(node => node.isConnected && !node.hasAttribute("disabled") && !node.hasAttribute("readonly"))) throw new Error("target_unavailable");
    await this.verifyFormDocument(page, binding, field, handle);
    if (field.type === "checkbox") {
      if (typeof value !== "boolean") return false;
      await handle.setChecked(value);
      return handle.isChecked().then(checked => checked === value);
    }
    if (typeof value !== "string") return false;
    this.registerPrivateValues([value]);
    const secret = true; // Every submitted form value is write-only, including nonsecret fields.
    if (field.type !== "select" && await handle.evaluate(node => node.localName === "select")) {
      await this.verifyFormDocument(page, binding, field, handle);
      await selectTheOptionMatchingSecretWithoutNamingIt(handle, value);
      return true;
    }
    if (field.type === "select") {
      await markSecretFill(handle, value);
      await this.verifyFormDocument(page, binding, field, handle);
      // The value is one of the form's own options, which the model wrote; match it to the page's.
      const resolved = await handle.evaluate(resolveReferenceSelectOptions, [value]);
      if (resolved.kind === "unmatched") throw new Error(`None of the select's ${resolved.optionCount} options matched the requested value, by value or by visible label.`);
      const chosen = resolved.kind === "matched" ? resolved.values?.[0] ?? value : value;
      await handle.selectOption(chosen);
      return handle.evaluate((node, expected) => (node as HTMLSelectElement).value === expected, chosen);
    }
    await referenceFill({ page, element: handle, request: { ref: field.target?.value, element: field.label, value, secret },
      beforeWrite: () => this.verifyFormDocument(page, binding, field, handle) });
    return true;
  }

  async formCanSave(binding: FormPageBinding, field: UserFormField): Promise<boolean> {
    const handle = await this.formHandle(await this.formPage(binding), field, binding.domain);
    return handle.evaluate((node) => {
      const attributes = ["type", "autocomplete", "name", "id", "aria-label"].map((key) => node.getAttribute(key) ?? "").join(" ");
      return node.isConnected && node.getAttribute("maxlength") !== "1" && !/password|one-time|cc-|card|cvv|cvc|ssn|secret|token|passcode|credential|api.?key/i.test(attributes);
    });
  }

  async submitForm(binding: FormPageBinding, field: UserFormField): Promise<boolean> {
    // formPage holds the tab to the consented host and formHandle the control's frame, which may be cross-origin.
    const page = await this.formPage(binding); const handle = await this.formHandle(page, field, binding.domain);
    if (!(await handle.evaluate((node) => node.isConnected))) return false;
    await this.verifyFormDocument(page, binding, field, handle);
    await handle.press("Enter"); return true;
  }

  async formSnapshot(binding: FormPageBinding): Promise<string> {
    const result = await this.captureSnapshot(await this.formPage({...binding,url:undefined}));
    return redactSecrets(result.lines.join("\n"), [...this.privateValues]);
  }

  async execute(toolName: string, raw: unknown, signal?: AbortSignal): Promise<AgentToolResult<Record<string, unknown>>> {
    try {
      const executed = await this.executeWithDialogs(toolName, raw, signal);
      const notice = this.recoveryNotice;
      this.recoveryNotice = null;
      const result = notice ? { ...executed, content: [{ type: "text" as const, text: notice }, ...executed.content] } : executed;
      const redact = this.outputRedaction();
      const redacted = !this.privateValues.size ? result : { ...result,
        content: result.content.map(part => part.type === "text" && !this.redactedParts.has(part) ? {...part, text: redact.text(part.text)} : part),
        details: redact.data(JSON.parse(JSON.stringify(result.details ?? {}))) as Record<string, unknown>,
      };
      // run_code has its own 256 KB JSON contract; do not replace it with a text-file preview.
      return toolName === "browser_run_code" ? redacted : await saveLargeBrowserOutput(redacted, this.artifactDirectory);
    } catch (error) {
      const notice = this.recoveryNotice;
      this.recoveryNotice = null;
      // The reconnect notice explains a failure here too (a file chooser or refs from before the restart).
      const message = `${notice ? `${notice}\n` : ""}${error instanceof Error ? error.message : String(error)}`;
      if (/Target crashed|Page crashed/i.test(message)) {
        const page = this.leasedPages().find(candidate => this.idFor(candidate) === this.currentViewId);
        if (page) this.markCrashed(page);
        throw new Error("The browser tab crashed (its page process exited). Your next browser call reloads it; take a new snapshot then, because element refs from before the crash no longer work.");
      }
      throw new Error(this.outputRedaction().text(message));
    }
  }

  private async refreshPendingDialog(page: Page): Promise<void> {
    const dialog = this.dialogs.get(page);
    if (!dialog) return;
    let probe = this.dialogLiveness.get(dialog);
    if (!probe) {
      // A native response can precede Page.enable on our separate observer.
      // Modal dialogs block page JavaScript; a successful, read-only probe
      // proves this recorded dialog closed even if its CDP event was missed.
      probe = page.evaluate(() => true).then(() => {
        if (this.dialogs.get(page) === dialog) this.dialogs.delete(page);
      }).catch(() => {}).finally(() => this.dialogLiveness.delete(dialog));
      this.dialogLiveness.set(dialog, probe);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([probe, new Promise<void>(resolve => { timer = setTimeout(resolve, 100); })]);
    } finally { clearTimeout(timer); }
  }
  private async executeWithDialogs(toolName: string, raw: unknown, signal?: AbortSignal): Promise<AgentToolResult<Record<string, unknown>>> {
    const args = (raw && typeof raw === "object" ? raw : {}) as JsonObject;
    this.loadOptional = toolName === "browser_navigate" || toolName === "browser_tabs";
    const page = await this.ensurePage(this.viewId(args));
    await this.refreshPendingDialog(page);
    const dialog = this.dialogs.get(page);
    if (toolName === "browser_handle_dialog") {
      if (!dialog) throw new Error("No dialog is showing");
      const params = args;
      if (typeof params?.accept !== "boolean" || (params.promptText !== undefined && typeof params.promptText !== "string"))
        throw new Error("Dialog handling requires accept: boolean and optional promptText: string");
      const opened = new Promise<AgentToolResult<Record<string, unknown>>>(resolve => {
        this.dialogOpened = openedPage => resolve(this.dialogState(openedPage));
      });
      try {
        if (!params.accept && dialog.type() === "beforeunload") this.cancelledNavigation = this.unfinishedOperation;
        if (params.accept) await dialog.accept(params.promptText as string | undefined);
        else await dialog.dismiss();
        if (this.dialogs.get(page) === dialog) this.dialogs.delete(page);
        if (this.dialogs.has(page)) return this.dialogState(page);
        // Accepting one dialog can synchronously open another. Report it without
        // waiting for the original click's JavaScript callback to finish.
        const script = this.unfinishedOperation === this.scriptOperation;
        return await Promise.race([opened, this.drainDialogAction().then(result =>
          script && result ? result : this.pageState(page, params.accept ? "Accepted browser dialog" : "Dismissed browser dialog"))]);
      } catch (error) {
        return this.recoverClosedPopup(page, error);
      } finally { this.dialogOpened = undefined; }
    }
    if (dialog) return this.dialogState(page, "Browser dialog still needs a response");
    // A native dialog response may have completed the previous browser action.
    // Drain it before a new action; never replay an action after a dialog.
    await this.drainDialogAction();
    const opened = new Promise<AgentToolResult<Record<string, unknown>>>(resolve => {
      const notify = (openedPage: Page) => resolve(this.dialogState(openedPage));
      if (toolName === "browser_run_code") this.scriptDialogOpened = notify;
      else this.dialogOpened = notify;
    });
    const operation: Promise<AgentToolResult<Record<string, unknown>>> = this.executeRaw(toolName, raw, signal).catch(error => {
      // Record when the timeout occurred, not merely that a dialog appeared.
      // An observation/navigation timeout after the dialog closed must still fail.
      if (this.dialogs.size && /[Tt]imeout\s+\d+ms exceeded/.test(String(error)))
        this.dialogTimedOutOperation = operation;
      throw error;
    });
    this.unfinishedOperation = operation;
    if (toolName === "browser_run_code") this.scriptOperation = operation;
    try {
      const result = await Promise.race([operation, opened]);
      if (!result.details?.pendingDialog) this.unfinishedOperation = undefined;
      return result;
    } catch (error) {
      this.unfinishedOperation = undefined;
      return this.recoverClosedPopup(page, error);
    } finally {
      this.dialogOpened = undefined;
      this.scriptDialogOpened = undefined;
      // A rejected input after returning the dialog must not become unhandled.
      void operation.catch(() => {});
    }
  }
  private async recoverClosedPopup(page: Page, error: unknown): Promise<AgentToolResult<Record<string, unknown>>> {
    const opener = this.openers.get(page);
    if (page.isClosed() && this.connected && opener && this.ownedPages.has(opener) && !opener.isClosed() &&
        /(?:Target|page|browser|context).*closed/i.test(String(error))) {
      this.currentViewId = this.idFor(opener);
      return this.pageState(opener, "Popup closed during the action. Showing its parent page; inspect the result before retrying. The action was not replayed.");
    }
    throw error;
  }
  private async executeRaw(toolName: string, raw: unknown, signal?: AbortSignal): Promise<AgentToolResult<Record<string, unknown>>> {
    const args = driverArguments(toolName, (raw && typeof raw === "object" ? raw : {}) as JsonObject);
    switch (toolName) {
      case "browser_navigate":
        return this.navigate(args);
      case "browser_navigate_back": {
        signal?.throwIfAborted();
        const page = await this.ensurePage();
        await page.goBack({waitUntil: "domcontentloaded", timeout: 30_000});
        signal?.throwIfAborted();
        return this.pageState(page, "Went back in browser history");
      }
      case "browser_wait_for":
        return this.waitFor(args, signal);
      case "browser_hover":
        return this.hover(args);
      case "browser_console_messages":
        return this.consoleMessages(args);
      case "browser_find":
        return this.find(args);
      case "browser_snapshot":
        return this.snapshot(args);
      case "browser_file_upload":
        return this.respondToUpload(args);
      case "browser_click":
        return this.uploads.capture(await this.ensurePage(), () => this.click(args));
      case "browser_type":
        return this.type(args);
      case "browser_fill_form":
        return this.fillBatch(args);
      case "browser_select_option":
        return this.selectOption(args);
      case "browser_press_key":
        return this.pressKey(args);
      case "browser_drag":
        return this.drag(args);
      case "browser_run_code":
        return this.runCode(args, signal);
      case "browser_tabs":
        return this.tabs(args);
      case "browser_take_screenshot":
        return this.takeScreenshot(args, signal);
      default:
        throw new Error(`Unknown browser-use tool: ${toolName}`);
    }
  }

  private async runCode(args: JsonObject, signal?: AbortSignal) {
    if (!this.endpoint) throw new Error("browser_run_code requires a connected browser endpoint");
    const page = await this.ensurePage();
    const pages = this.leasedPages();
    // A script that lists the open tabs would wait forever on an unloaded one. They load side by side.
    // Loading one shows it, which reads as use. Once the script is done each goes back to when
    // it was last really used, so the ones the agent does not go on to use can be unloaded again.
    const shown = new Map<string, number>();
    if (/\.pages\s*\(/.test(String(args.code))) {
      const unloaded = (await Promise.all(pages.map(async p => p !== page && await this.unloadedPage(p) ? p : null))).filter(p => p !== null);
      for (const p of unloaded) {
        const target = await this.targetFor(p).catch(() => undefined);
        if (target) shown.set(target, tabUsedAt(target));
      }
      await Promise.all(unloaded.map(p => this.loaded(p).catch(() => {})));
      if (unloaded.length) await page.bringToFront().catch(() => {});
    }
    await Promise.all(pages.map(async p => { if (!await this.unloadedPage(p)) await this.observeDialogs(p); }));
    for (const p of pages) this.uploads.watch(p);
    const targets = new Map<Page, string>();
    for (const p of pages) {
      const target = await this.targetFor(p).catch(() => undefined);
      if (target) targets.set(p, target);
    }
    // The script opens a blank tab itself if this one closed meanwhile.
    const selected = targets.get(page) ?? "";
    const chooser = await this.uploads.pendingChooser(pages, page);
    const synchronize = async (state: {targets: string[]; selected: string | null; dialog?: string}) => {
      for (const candidate of this.context.pages()) {
        if (candidate.isClosed()) continue;
        let target: string;
        try { target = await this.targetFor(candidate); }
        catch(error) {
          // A script can close a new tab before its queued selection update
          // reaches this connection. Do not fail otherwise-completed actions.
          if(candidate.isClosed() || /No target with given id found/.test(String(error)))continue;
          throw error;
        }
        if (state.targets.includes(target)) {
          this.trackPage(candidate);
          this.uploads.watch(candidate);
          if (target === (state.dialog ?? state.selected)) this.currentViewId = this.idFor(candidate);
          // Refs survive a script: navigation, removal and role or name
          // changes already retire them where they live, in the page.
          if (target === state.dialog && this.dialogs.has(candidate)) this.scriptDialogOpened?.(candidate);
        }
      }
    };
    // Progress and requests apply in the order the script sent them.
    let updates: Promise<unknown> = Promise.resolve();
    const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
      const next = updates.then(task);
      updates = next.catch(() => {});
      return next;
    };
    let response;
    try {
      response = await runBrowserCode({endpoint: this.endpoint, targets: [...targets.values()], selected, code: args.code as string,
        workspace: this.uploads.workspace, attachments: await this.uploads.attachmentFolders(), downloads: this.downloadDirectory,
        refPages: Object.fromEntries([...targets].flatMap(([p, target]) => {
          const owners = frameRefsByPage.get(p);
          return owners ? [[target, Object.values(owners).some(owner => typeof owner === "string")]] : [];
        })),
        chooser: chooser && targets.has(chooser.page) ? {target: targets.get(chooser.page)!, multiple: chooser.multiple} : null,
        // A new connection would load every unloaded tab again just by attaching to it.
        unloaded: unloadedTabIds(),
      }, signal, undefined, {
        progress: state => enqueue(() => synchronize(state)),
        request: request => enqueue(() => this.scriptRequest(request)),
      });
    } finally {
      await updates;
      for (const [target, lastUsedAt] of shown) restoreTabUse(target, lastUsedAt);
    }
    await synchronize(response);
    // The tab the script left selected is in use.
    const left = response.selected;
    if (left && shown.has(left)) markTabUsed(left);
    // Keep logs and a structured error together so the agent can diagnose a
    // failed script without repeating side effects. Images follow the JSON.
    // Scripts run with protected values on the page (a sign-in the user typed, imported cookies):
    // what they return, log or fail with is redacted here, as other tools' results are.
    const payload = this.outputRedaction().data(response.payload) as typeof response.payload;
    const result = textResult(JSON.stringify(payload), {...payload,
      ...(response.images.length ? {images: response.images.map(image => ({key: image.key, mimeType: image.mimeType, bytes: Buffer.byteLength(image.data, "base64")}))} : {})});
    this.redactedParts.add(result.content[0]!);
    for (const image of response.images)
      result.content.push({type: "text", text: `Image "${image.key}":`}, {type: "image", data: image.data, mimeType: image.mimeType});
    return result;
  }

  private async targetFor(page: Page): Promise<string> {
    const known = this.targetIds.get(this.idFor(page));
    if (known) return known;
    const {targetInfo} = await (await this.cdpFor(page)).send("Target.getTargetInfo");
    if (this.ownedPages.has(page)) this.targetIds.set(this.idFor(page), targetInfo.targetId);
    return targetInfo.targetId;
  }

  private async scriptPage(target: string): Promise<Page> {
    for (const page of this.context.pages()) {
      if (page.isClosed()) continue;
      if (await this.targetFor(page).catch(() => undefined) === target) {
        this.trackPage(page);
        return this.loaded(page);
      }
    }
    throw Object.assign(new Error("The browser tab closed before the script's request reached it"), {code: "job_failed"});
  }

  /** Requests from a running browser_run_code script, answered on this connection. */
  private async scriptRequest(request: RunCodeRequest): Promise<unknown> {
    const policy = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // Authority failures are policy decisions; a missing file is the script's own error.
      throw Object.assign(new Error(message), {code: /outside the allowed workspace root|absolute local file paths|private state|protected agent-data/.test(message) ? "policy_denied" : "job_failed"});
    };
    switch (request.type) {
      case "snapshot": {
        const page = await this.scriptPage(request.target);
        const result = await this.captureSnapshot(page, {}, request.scope);
        return {
          text: redactSecrets(result.lines.join("\n"), [...this.privateValues]),
          frames: Object.values(frameRefsByPage.get(page) ?? {}).some(owner => typeof owner === "string"),
        };
      }
      case "files": {
        const files = await uploadPayloads(request.paths, this.uploads.workspace, this.uploads.excludedRoots, this.uploads.attachmentRoots).catch(policy);
        return files.map(file => ({name: file.name, mimeType: file.mimeType, buffer: file.buffer.toString("base64")}));
      }
      case "chooser": {
        const page = await this.scriptPage(request.target);
        const files = request.paths
          ? await uploadPayloads(request.paths, this.uploads.workspace, this.uploads.excludedRoots, this.uploads.attachmentRoots).catch(policy)
          : (request.payloads ?? []).map(file => ({name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.buffer, "base64")}));
        return this.uploads.respondWith(page, files).catch(error => {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), {code: "job_failed"});
        });
      }
      case "uploaded":
        // The script set files itself; a chooser this connection intercepted
        // for the same click no longer needs browser_file_upload.
        await this.uploads.discard(await this.scriptPage(request.target));
        return null;
      case "pdf": {
        const bytes = Buffer.from(request.data, "base64");
        const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${request.key.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 60) || "page"}-${randomUUID().slice(0, 8)}.pdf`;
        const path = join(this.uploads.workspace, "browser-pdfs", name);
        await agentWriteStream(path, Readable.from([bytes]));
        return {path, pages: pdfPageCount(bytes), bytes: bytes.length};
      }
    }
  }

  /** An unloaded tab has no page to answer a command. Showing it loads it again, as clicking it would. */
  private async loaded(page: Page): Promise<Page> {
    const target = await this.targetFor(page).catch(() => undefined);
    if (!target) return page;
    markTabUsed(target);
    const unloadNote = () => {
      const note = `The tab ${redactSecrets(page.url(), [...this.privateValues])} had been unloaded to save memory and was loaded again from its address. Anything typed into it, or a page that came from submitting a form, may be gone. Element refs from before no longer work: take a new snapshot.`;
      this.recoveryNotice = this.recoveryNotice ? `${this.recoveryNotice}\n${note}` : note;
    };
    // A new connection had already loaded it again.
    if (takeTabReloaded(target)) {
      this.refs.delete(this.idFor(page));
      unloadNote();
      return page;
    }
    if (!unloadedTab(target)) return page;
    this.refs.delete(this.idFor(page));
    await page.bringToFront();
    for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
      const state = await Promise.race([
        page.evaluate(() => document.readyState).catch(() => undefined),
        new Promise<undefined>(resolve => setTimeout(resolve, 1_000)),
      ]);
      if (state === "interactive" || state === "complete") {
        markTabLoaded(target);
        unloadNote();
        return page;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // Going somewhere else, or to another tab, does not need this page back first.
    if (this.loadOptional) return page;
    throw new Error(`The tab ${page.url()} was unloaded to save memory and has not loaded again yet. Navigate to its address, or use another tab.`);
  }

  private async unloadedPage(page: Page) { return unloadedTab(await this.targetFor(page).catch(() => undefined)); }

  private async ensurePage(requestedViewId?: string): Promise<Page> {
    const pages = this.leasedPages();
    if (requestedViewId) {
      const requested = pages.find((page) => this.idFor(page) === requestedViewId);
      if (!requested) throw new Error(`Browser tab is unavailable: ${requestedViewId}`);
      this.currentViewId = requestedViewId;
      await this.loaded(requested);
      await this.observeDialogs(requested);
      return requested;
    }
    const selected = pages.find((page) => this.idFor(page) === this.currentViewId) ?? pages[0];
    if (selected) {
      this.currentViewId = this.idFor(selected);
      await this.loaded(selected);
      await this.observeDialogs(selected);
      return selected;
    }
    const created = await this.context.newPage();
    this.trackPage(created);
    this.currentViewId = this.idFor(created);
    await this.observeDialogs(created);
    return created;
  }

  private leasedPages(): Page[] {
    const pages = [...this.ownedPages].filter((page) => !page.isClosed());
    for (const page of [...this.ownedPages]) {
      if (page.isClosed()) this.ownedPages.delete(page);
    }
    return pages;
  }

  private readonly consoleHistory = new WeakMap<Page, {next: number; navigationStart: number; entries: Array<{id: number; level: string; text: string}>}>();

  private trackPage(page: Page): void {
    if (this.ownedPages.has(page)) return;
    this.ownedPages.add(page);
    this.idFor(page);
    const history = {next: 0, navigationStart: 0, entries: [] as Array<{id: number; level: string; text: string}>};
    this.consoleHistory.set(page, history);
    const record = (level: string, text: string) => {
      history.entries.push({id: ++history.next, level, text: redactSecrets(text, [...this.privateValues]).slice(0, 2000)});
      if (history.entries.length > 200) history.entries.shift();
    };
    page.on("console", message => {
      const location = message.location();
      const source = location.url ? ` @ ${location.url}:${(location.lineNumber ?? 0) + 1}:${(location.columnNumber ?? 0) + 1}` : "";
      record(message.type(), message.text() + source);
    });
    page.on("pageerror", error => record("error", error.stack || error.message));
    page.on("crash", () => this.markCrashed(page));
    page.on("dialog", dialog => this.recordDialog(page, dialog));
    page.on("popup", (popup) => {
      this.openers.set(popup, page);
      this.trackPage(popup);
      this.currentViewId = this.idFor(popup);
    });
    this.viewUrls.set(this.idFor(page), page.url());
    page.on("framenavigated", frame => {
      this.uploads.clear(page);
      if (frame === page.mainFrame()) {
        this.viewUrls.set(this.idFor(page), frame.url());
        history.navigationStart = history.next;
        frameRefsByPage.delete(page);
        void this.clearRefs(page);
      }
    });
    page.on("close", () => {
      this.uploads.clear(page);
      void this.cdpSessions.get(page)?.then(cdp => cdp.detach()).catch(() => {});
      this.cdpSessions.delete(page);
      this.ownedPages.delete(page);
      this.dialogs.delete(page);
      // Keep exact target IDs across transport loss (which also closes these
      // Page objects). A closed Chrome target cannot match on reconnection.
      this.refs.delete(this.idFor(page));
      // Pages also close, just before the disconnect is seen, when the browser exits. Only a tab
      // closed while the browser stays up is gone; one lost with the browser can be restored.
      const viewId = this.idFor(page);
      setTimeout(() => {
        if (!this.connected) return;
        this.viewUrls.delete(viewId);
        if (this.currentViewId === viewId) this.currentViewId = null;
      }, 1_000).unref?.();
    });
    void this.observeDialogs(page).catch(() => {});
  }

  private idFor(page: Page): string {
    const existing = this.ids.get(page);
    if (existing) return existing;
    const id = `view-${this.nextViewId++}`;
    this.ids.set(page, id);
    return id;
  }

  private viewId(args: JsonObject): string | undefined {
    return typeof args.viewId === "string" ? args.viewId : undefined;
  }

  private async clearRefs(page: Page): Promise<void> {
    const refs = this.refs.get(this.idFor(page));
    this.refs.delete(this.idFor(page));
    if (refs) await Promise.allSettled([...refs.values()].map((handle) => handle.dispose()));
  }

  private async requireRef(page: Page, value: unknown): Promise<ElementHandle<HTMLElement>> {
    if (typeof value !== "string") throw new Error("An element ref is required");
    let handle = this.refs.get(this.idFor(page))?.get(value) ?? await refHandle(page, value) as ElementHandle<HTMLElement>;
    const connected = await handle?.evaluate((node) => node.isConnected).catch(() => false);
    if (!handle || !connected) {
      throw new Error(`Element ref ${value} is stale or unknown; take a fresh browser_snapshot`);
    }
    // A same-origin snapshot can return a child frame's node through the main
    // frame's JS realm. Playwright then uses that realm's viewport for clicks.
    // Rebind to the owning frame before any pointer, geometry or input action.
    const owner = await handle.ownerFrame();
    if (!owner || owner.isDetached()) throw new Error(`Element ref ${value} belongs to a detached frame; take a fresh browser_snapshot`);
    if (owner === page.mainFrame()) return handle;
    const owned = (await owner.evaluateHandle(node => node, handle)).asElement() as ElementHandle<HTMLElement> | null;
    if (!owned) throw new Error(`Element ref ${value} is no longer an element; take a fresh browser_snapshot`);
    if (owned !== handle) await handle.dispose();
    handle = owned;
    this.refs.get(this.idFor(page))?.set(value, handle);
    return handle;
  }

  private async captureScreenshot(page: Page, fullPage: boolean, timeoutMs = 10_000, signal?: AbortSignal, target?: Locator | ElementHandle<HTMLElement>): Promise<Buffer> {
    signal?.throwIfAborted();
    // Session setup, compositor startup and capture consume the same budget.
    // Cleanup gets its own short allowance so an expired capture can release CDP.
    const deadline = performance.now() + timeoutMs;
    const remainingBudget = () => Math.max(1, Math.ceil(deadline - performance.now()));
    const bounded = async <T>(operation: Promise<T>, phase: string, budget = remainingBudget(), interruptible = true): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Browser screenshot timed out during ${phase}`)), budget);
          if (interruptible && signal) {
            abort = () => reject(signal.reason ?? new Error("Browser screenshot interrupted"));
            signal.addEventListener("abort", abort, { once: true });
            if (signal.aborted) abort();
          }
        })]);
      } finally {
        clearTimeout(timer);
        if (abort) signal?.removeEventListener("abort", abort);
      }
    };
    const capture = async () => {
      const attempt = () => {
        const remaining = remainingBudget();
        const options = {
          timeout: remaining, type: "png" as const,
          // Refresh every mask after frame churn; never drop masking to recover.
          mask: page.frames().map(frame => frame.locator('[data-openteam-private="true"]')),
        };
        return bounded(target ? target.screenshot(options) : page.screenshot({ ...options, fullPage }), "capture", remaining);
      };
      try { return await attempt(); }
      catch (error) {
        // A frame can navigate or disappear between collecting masks and the
        // capture. Retry only this read-only whole-page observation, once and
        // inside the original budget. A detached element target stays invalid.
        if (target || signal?.aborted || performance.now() >= deadline ||
            !(error instanceof Error) || !/Frame was detached|Frame is currently attempting a navigation|Execution context was destroyed, most likely because of a navigation/i.test(error.message)) throw error;
        return attempt();
      }
    };
    if (process.platform !== "linux") return capture();
    // Keep Linux Chromium delivering compositor frames while a leased tab is
    // captured, without activating it. Use a separate CDP session so existing
    // screencast clients are untouched. Frames are discarded; only the masked
    // Playwright screenshot leaves this method.
    let rendering: CDPSession | undefined;
    let finished = false;
    const pending = this.context.newCDPSession(page);
    // If session creation finishes after our timeout, release only that session;
    // never close the shared browser or the user's tab to recover an observation.
    void pending.then(session => {
      if (finished) void session.detach().catch(() => {});
    }).catch(() => {});
    try {
      rendering = await bounded(pending, "session setup");
      const session = rendering;
      session.on("Page.screencastFrame", event => {
        void session.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
      });
      await bounded(session.send("Page.startScreencast", { format: "jpeg", quality: 1 }), "render setup");
      return await capture();
    } finally {
      finished = true;
      if (rendering) {
        // Cleanup must not hide a successful capture or prevent a timeout from
        // reaching the agent, which needs the result to select a fallback.
        await bounded(rendering.send("Page.stopScreencast"), "render cleanup", Math.min(timeoutMs, 1_000), false).catch(() => {});
        await bounded(rendering.detach(), "session cleanup", Math.min(timeoutMs, 1_000), false).catch(() => {});
      }
    }
  }

  /**
   * Hosts of embedded frames from another origin that lie wholly outside the visible area.
   * Chromium paints these blank in a full-page capture (seen with a checkout's card frame
   * below the fold), so the result says so instead of leaving the agent to judge a blank box.
   */
  private async framesOutsideView(page: Page): Promise<string[]> {
    const origin = (url: string) => { try { return new URL(url).origin; } catch { return ""; } };
    const main = page.mainFrame();
    const frames = page.frames().filter(frame => frame.parentFrame() === main && !frame.isDetached() &&
      /^https?:/.test(frame.url()) && origin(frame.url()) !== origin(main.url())).slice(0, 20);
    if (!frames.length) return [];
    const opened = this.context.newCDPSession(page);
    const find = async () => {
      const view = (await (await opened).send("Page.getLayoutMetrics")).cssVisualViewport;
      const hosts = new Set<string>();
      for (const frame of frames) {
        const element = await frame.frameElement();
        const box = await element.boundingBox().finally(() => element.dispose().catch(() => {}));
        if (!box || box.width < 2 || box.height < 2) continue;
        if (box.y >= view.clientHeight || box.y + box.height <= 0 || box.x >= view.clientWidth || box.x + box.width <= 0) hosts.add(new URL(frame.url()).host);
      }
      return [...hosts];
    };
    try {
      return await Promise.race([find(), new Promise<string[]>(resolve => setTimeout(() => resolve([]), 1_500))]);
    } catch { return []; }
    finally { void opened.then(session => session.detach()).catch(() => {}); }
  }

  private async pageState(
    page: Page,
    summary: string,
    fullPage = false,
    data?: string,
    observation?: "snapshot" | "screenshot",
    signal?: AbortSignal,
    screenshotTarget?: Locator | ElementHandle<HTMLElement>
  ): Promise<AgentToolResult<Record<string, unknown>>> {
    if (this.dialogs.has(page)) return this.dialogState(page, summary);
    await this.observeDialogs(page);
    if (this.observationMode === "dom" && observation !== "screenshot") {
      const snapshot = observation === "snapshot" ? undefined : await this.captureSnapshot(page);
      const title = await page.title().catch(() => "");
      const downloads = await this.downloads?.forPage(page) ?? [];
      return textResult(await this.resultSections(page, [summary, ...(data && observation !== "snapshot" ? [data] : [])],
        observation === "snapshot" ? data : snapshot?.lines.join("\n"),
        downloads.map(download => `- ${download.state}: ${download.filename}${download.path ? ` (${download.path})` : ` (destination: ${download.directory})`}`)), {
        viewId: this.idFor(page), url: page.url(), title,
        ...(snapshot ? { refs: snapshot.refCount, unreachableFrames: snapshot.unreachableFrames } : {}),
        ...(downloads.length ? { downloads } : {}),
      });
    }
    const image = Buffer.from(await this.captureScreenshot(page, fullPage, 10_000, signal, screenshotTarget));
    await mkdir(this.artifactDirectory, { recursive: true });
    const path = join(
      this.artifactDirectory,
      `browser-${Date.now()}-${this.screenshotOrdinal++}.png`
    );
    await writeFile(path, image, { mode: 0o644 });
    const pageViewId = this.idFor(page);
    const title = await page.title().catch(() => "");
    const blankFrames = fullPage && !screenshotTarget ? await this.framesOutsideView(page) : [];
    const frameNote = blankFrames.length
      ? [`Embedded content from ${blankFrames.join(", ")} lies outside the visible area, and a full-page capture leaves such frames blank. It is not missing: the snapshot lists what is in it, and a viewport screenshot after scrolling to it shows it.`]
      : [];
    const downloads = await this.downloads?.forPage(page) ?? [];
    const downloadText = downloads.map(download => download.state === "completed"
      ? download.path ? `- Downloaded ${download.filename} to ${download.path}` : `- Download completed: ${download.filename}. Check ${download.directory} for the saved filename; the browser did not provide a verified file path.`
      : `- Download ${download.state === "canceled" ? "canceled" : "in progress"}: ${download.filename} (destination: ${download.directory})`);
    return {
      content: [
        {
          type: "text",
          text: await this.resultSections(page, [summary === "Took a screenshot" ? `Saved a screenshot to ${path}` : summary, `Capture area: ${screenshotTarget ? "element" : fullPage ? "full page" : "browser viewport"}`, ...frameNote, ...(data ? [data] : [])], undefined, downloadText),
        },
        { type: "image", data: image.toString("base64"), mimeType: "image/png" },
      ],
      details: { viewId: pageViewId, url: page.url(), title, path, coordinateSpace: screenshotTarget ? "element" : fullPage ? "page" : "browser-viewport", ...(downloads.length ? { downloads } : {}) },
    };
  }

  /** Result sections: what happened, the open tabs, the page acted on, then its snapshot and downloads. */
  private async resultSections(page: Page, result: string[], snapshot?: string, downloads: string[] = []): Promise<string> {
    const rows = await this.tabRows();
    const title = await page.title().catch(() => "");
    return redactSecrets([
      "### Result", ...result,
      ...(rows.length > 1 ? ["### Open tabs", ...rows] : []),
      "### Page", `- Page URL: ${page.url()}`, ...(title ? [`- Page Title: ${title}`] : []),
      ...(snapshot ? ["### Snapshot", snapshot] : []),
      ...(downloads.length ? ["### Downloads", "Recent download history for this tab (not necessarily triggered by this action):", ...downloads] : []),
    ].join("\n"), [...this.privateValues]);
  }

  // Every result lists every tab. A tab stuck in a script, or whose page process dies
  // as it is asked, never answers for its title; it is then listed without one.
  private async tabRows(): Promise<string[]> {
    const title = async (page: Page) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const shown = this.unloadedPage(page).then(unloaded => unloaded ? unloaded.title : page.title());
      try { return await Promise.race([shown.catch(() => ""), new Promise<string>(resolve => { timer = setTimeout(() => resolve(""), TAB_TITLE_MS); })]); }
      finally { clearTimeout(timer); }
    };
    return Promise.all(this.leasedPages().map(async (page, index) =>
      `- ${index}:${this.idFor(page) === this.currentViewId ? " (current)" : ""} [${await title(page)}](${page.url()})`));
  }

  private async navigate(args: JsonObject, page?: Page) {
    if (typeof args.url !== "string") throw new Error("url is required");
    page ??= await this.ensurePage();
    this.currentViewId = this.idFor(page);
    await this.observeDialogs(page);
    const outcome = await gotoWithRecovery(page, args.url, true);
    await this.clearRefs(page);
    const safeUrl = new URL(args.url); safeUrl.username = ""; safeUrl.password = "";
    return this.pageState(page, `Navigated to ${safeUrl.href}${navigationNote(outcome)}`);
  }

  /** scopeKey names an element a browser script registered as the snapshot root. */
  private async captureSnapshot(page: Page, args: JsonObject = {}, scopeKey?: string) {
    await this.clearRefs(page);
    const result = await snapshotAcrossFrames(this.context, page, {
      interactive: args.interactive === true,
      maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : 20,
      selector: typeof args.selector === "string" && args.selector.length ? args.selector : undefined,
      ...(scopeKey ? {scopeKey} : {}),
      stableRefs: true,
      findText: args.findText === true,
    });
    // Scoped observations must retain ownership of previously issued refs.
    frameRefsByPage.set(page, { ...frameRefsByPage.get(page), ...result.refOwners });
    return result;
  }

  private async find(args: JsonObject) {
    // Validate before touching refs or the page.
    await findPageLines([], args);
    const page = await this.ensurePage(this.viewId(args));
    const snapshot = await this.captureSnapshot(page, {findText: true, maxDepth: 100});
    const found = await findPageLines(snapshot.lines, args);
    return textResult(redactSecrets([
      `Page text search: ${found.count} matching lines${found.truncated ? " (results truncated)" : ""}.`,
      `Query (${typeof args.text === "string" ? "text" : "regex"}): ${JSON.stringify(redactSecrets(String(args.text ?? args.regex), [...this.privateValues]))}`,
      "Numbered lines are text locations, not element refs. Use only explicit [ref=...] values for element actions; a text match may have no actionable ref.",
      ...found.lines,
      ...snapshot.lines.filter(line => line.includes("truncated") || line.includes("unreachable")),
    ].join("\n"), [...this.privateValues]), {
      viewId: this.idFor(page), matches: found.count, truncated: found.truncated,
      unreachableFrames: snapshot.unreachableFrames,
    });
  }

  private async snapshot(args: JsonObject) {
    const page = await this.ensurePage();
    // A target ref scopes the snapshot to that element's subtree.
    const root = typeof args.target === "string" ? await this.requireRef(page, args.target) : undefined;
    const marker = randomUUID();
    if (root) await root.evaluate((node, value) => node.setAttribute("data-openteam-snapshot-root", value), marker);
    const result = await this.captureSnapshot(page, root ? { ...args, selector: `[data-openteam-snapshot-root="${marker}"]` } : args)
      .finally(() => root?.evaluate((node) => node.removeAttribute("data-openteam-snapshot-root")).catch(() => undefined));
    const output = await this.pageState(page, `Captured page snapshot (${result.refCount} interactive refs)`, false, result.lines.join("\n"), "snapshot");
    output.details = { ...output.details, refs: result.refCount, unreachableFrames: result.unreachableFrames, ...(result.selector ? { selectorMatched: result.selector.matched, selectorClosedShadow: result.selector.closedShadow } : {}) };
    return output;
  }

  private async snapshotFrame(
    frame: Frame,
    selector: string | undefined,
    refs: Map<string, ElementHandle<HTMLElement>>,
    startRef: number,
    maxDepth: number,
    interactiveOnly: boolean
  ): Promise<{ lines: string[]; nextRef: number }> {
    const lines: string[] = [];
    let nextRef = startRef;
    const scopes = this.deepLocator(frame, selector ?? "body");
    const scopeCount = Math.min(await scopes.count().catch(() => 0), 20);
    for (let scopeIndex = 0; scopeIndex < scopeCount && nextRef <= 500; scopeIndex += 1) {
      const scope = scopes.nth(scopeIndex);
      if (!interactiveOnly) {
        const structure = await scope.ariaSnapshot({ timeout: 5_000 }).catch(() => "");
        const truncated = truncateAriaSnapshot(structure, maxDepth);
        if (truncated) lines.push(`Structure:\n${truncated}`);
      }
      const candidateLocators: Locator[] = [];
      if (
        await scope
          .evaluate((node, match) => node.matches(match), INTERACTIVE_SELECTOR)
          .catch(() => false)
      ) {
        candidateLocators.push(scope);
      }
      const descendants = scope.locator(INTERACTIVE_SELECTOR);
      const descendantCount = Math.min(await descendants.count().catch(() => 0), 500 - nextRef + 1);
      for (let index = 0; index < descendantCount; index += 1) {
        candidateLocators.push(descendants.nth(index));
      }
      for (const locator of candidateLocators) {
        if (nextRef > 500) break;
        if (!(await locator.isVisible().catch(() => false))) continue;
        const handle = (await locator
          .elementHandle()
          .catch(() => null)) as ElementHandle<HTMLElement> | null;
        if (!handle) continue;
        const details = await this.snapshotElement(handle);
        if (!details) {
          await handle.dispose().catch(() => undefined);
          continue;
        }
        const ref = `e${nextRef++}`;
        refs.set(ref, handle);
        const metadata = [
          details.role ?? details.tag,
          details.type,
          details.disabled ? "disabled" : null,
        ]
          .filter(Boolean)
          .join(" ");
        lines.push(
          `[ref=${ref}] ${metadata}${details.name ? ` ${JSON.stringify(details.name)}` : ""}`
        );
      }
    }
    return { lines, nextRef };
  }

  private deepLocator(frame: Frame, selector: string): Locator {
    const stages = selector
      .split(/\s*>>>\s*/)
      .map((stage) => stage.trim())
      .filter(Boolean);
    const [first, ...rest] = stages;
    if (!first) throw new Error("selector must not be empty");
    let locator = frame.locator(first);
    for (const stage of rest) locator = locator.locator(stage);
    return locator;
  }

  private snapshotElement(handle: ElementHandle<HTMLElement>): Promise<SnapshotElement | null> {
    return handle
      .evaluate((node): SnapshotElement => {
        const element = node as HTMLElement;
        const input = element as HTMLInputElement;
        const type = element.getAttribute("type");
        const text =
          type === "password"
            ? ""
            : (element.getAttribute("aria-label") ??
              element.getAttribute("title") ??
              element.getAttribute("placeholder") ??
              element.innerText ??
              element.getAttribute("name") ??
              input.value ??
              "");
        return {
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role"),
          name: text.replace(/\s+/g, " ").trim().slice(0, 300),
          type,
          disabled: Boolean((element as HTMLButtonElement).disabled),
        };
      })
      .catch(() => null);
  }

  private async waitFor(args: JsonObject, signal?: AbortSignal) {
    const {time, text, textGone} = args;
    if (time !== undefined && (typeof time !== "number" || !Number.isFinite(time) || time < 0 || time > 10))
      throw new Error("time must be between 0 and 10 seconds");
    for (const value of [text, textGone])
      if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 1000))
        throw new Error("Wait text must be a non-empty string of at most 1000 characters");
    const page = await this.ensurePage();
    const pause = (ms: number) => new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted();
      const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal?.reason ?? new Error("Wait interrupted")); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
      signal?.addEventListener("abort", abort, {once: true});
    });
    // The page is quiet once it has loaded and its network has been idle for a moment.
    const quiet = (ms: number) => Promise.race([
      page.waitForLoadState("networkidle", { timeout: Math.max(1, ms) }).catch(() => undefined),
      pause(ms),
    ]);
    // Hidden templates and responsive duplicates often precede the live copy.
    // Appearance means any visible match; disappearance means none remain.
    const shown = async (value: string) => await page.getByText(value).filter({visible: true}).count() > 0;
    const seconds = typeof time === "number" ? time : undefined;
    signal?.throwIfAborted();
    if (typeof text === "string") {
      const deadline = Date.now() + Math.max(seconds ?? 0, 10) * 1000;
      while (!(await shown(text))) {
        if (page.isClosed()) throw new Error("Page closed while waiting");
        if (Date.now() >= deadline) throw new Error(`Timed out after ${Math.max(seconds ?? 0, 10)}s waiting for text to appear: ${text}`);
        await pause(100);
      }
    } else if (typeof textGone === "string") {
      const limit = Math.max(seconds ?? 0, 10) * 1000;
      const deadline = Date.now() + limit;
      await quiet(seconds === undefined ? limit : seconds * 1000);
      while (await shown(textGone)) {
        if (page.isClosed()) throw new Error("Page closed while waiting");
        if (Date.now() >= deadline) throw new Error(`Timed out after ${limit / 1000}s waiting for text to disappear: ${textGone}`);
        await pause(100);
      }
    } else {
      await quiet((seconds ?? 10) * 1000);
    }
    signal?.throwIfAborted();
    return this.pageState(page, "Wait completed");
  }

  private async hover(args: JsonObject) {
    const page = await this.ensurePage(this.viewId(args));
    if (typeof args.target !== "string" || !args.target.trim() || args.target.length > 1000) throw new Error("target must be a snapshot ref or unique CSS selector");
    if (/^e[0-9]+$/.test(args.target)) {
      await (await this.requireRef(page, args.target)).hover({timeout: 10_000});
    } else {
      // Prefix the engine explicitly; do not turn selector text into JavaScript.
      const locator = page.locator(`css=${args.target}`);
      const count = await locator.count();
      if (count !== 1) throw new Error(`Hover selector must identify exactly one element; matched ${count}`);
      await locator.hover({timeout: 10_000});
    }
    return this.pageState(page, `Hovered ${args.element ?? args.target}`);
  }

  private async consoleMessages(args: JsonObject) {
    if (args.level !== undefined && !["debug", "info", "warning", "error"].includes(String(args.level))) throw new Error("Invalid console level");
    const page = await this.ensurePage(this.viewId(args));
    const history = this.consoleHistory.get(page)!;
    const rank: Record<string, number> = {debug: 0, log: 1, info: 1, warning: 2, error: 3};
    const threshold = rank[String(args.level ?? "info")]!;
    const entries = history.entries.filter(entry => (args.all === true || entry.id > history.navigationStart) && (rank[entry.level] ?? 1) >= threshold);
    // Bound output while retaining navigation-scoped (not read-once) semantics.
    let used = 0;
    const selected = [];
    for (const entry of entries) {
      if (used + entry.text.length > 30_000) break;
      selected.push(entry); used += entry.text.length;
    }
    return textResult(selected.map(entry => `[${entry.level}] ${entry.text}`).join("\n") || "No matching console messages.", {viewId: this.idFor(page), truncated: selected.length < entries.length, retained: history.entries.length});
  }

  private async click(args: JsonObject) {
    const page = await this.ensurePage(this.viewId(args));
    const handle = await this.requireRef(page, args.ref);
    const modifiers = Array.isArray(args.modifiers)
      ? args.modifiers.map((value) => (value === "ControlOrMeta" ? "Control" : value))
      : [];
    try {
      await handle.click({
        // Match the reference driver's action budget instead of inheriting
        // Playwright's 30-second default for stale/covered controls.
        timeout: 10_000,
        button: (args.button as "left" | "right" | "middle") ?? "left",
        clickCount: args.doubleClick === true ? 2 : 1,
        modifiers: modifiers as Array<"Alt" | "Control" | "Meta" | "Shift">,
      });
    } catch (error) {
      if (error instanceof Error && /Timeout \d+ms exceeded/.test(error.message)) {
        throw new Error(`${error.message}\nTake a fresh browser_snapshot and inspect the current page before choosing another action. The click was not forced or automatically replayed; verify whether the page changed before retrying.`);
      }
      throw error;
    }
    return this.pageState(page, await this.recoverAfterAction(page, `Clicked ${args.element ?? args.ref}`));
  }

  private async type(args: JsonObject) {
    const page = await this.ensurePage();
    if (typeof args.text !== "string") throw new Error("text is required");
    // The entire text is filled in at once; slowly types one character at a time.
    let summary: string;
    if (args.slowly === true) summary = (await referenceType({ page, request: args })).summary;
    else {
      const handle = await this.requireRef(page, args.ref);
      const editable = await handle.evaluate((el) => el.isConnected && !el.matches(":disabled") &&
        el.getAttribute("aria-disabled") !== "true" && el.getAttribute("aria-readonly") !== "true" && !el.hasAttribute("readonly") &&
        ((el as HTMLElement).isContentEditable || el.matches('textarea,input:not([type]),input[type="text"],input[type="search"],input[type="email"],input[type="url"],input[type="tel"],input[type="password"],input[type="number"],input[type="date"],input[type="time"],input[type="month"],input[type="datetime-local"]')));
      if (!editable) throw new Error("Target is not an enabled editable text control. No click or typing was performed. Take a fresh browser_snapshot and choose an editable ref.");
      summary = (await referenceFill({ page, element: handle, request: { ref: args.ref, element: args.element, value: args.text } })).summary;
    }
    if (args.slowly !== true && args.submit === true) {
      await page.keyboard.press("Enter");
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
    }
    return this.pageState(page, await this.recoverAfterAction(page, summary));
  }

  private async fillBatch(args: JsonObject) {
    if (!Array.isArray(args.fields) || !args.fields.length || args.fields.length > 20)
      throw new Error("fields must contain 1–20 entries");
    const fields = args.fields as Array<{target: string; name: string; type: string; value: string | boolean}>;
    const seen = new Set<string>();
    for (const field of fields) {
      if (!field || !/^e[0-9]+$/.test(field.target) || typeof field.name !== "string" || field.name.length > 500 || seen.has(field.target))
        throw new Error("Each field needs a unique current target ref and a name");
      seen.add(field.target);
      if (field.type === "checkbox" || field.type === "radio" ? ![true, false, "true", "false"].includes(field.value)
        : !["textbox", "combobox", "slider"].includes(field.type) || typeof field.value !== "string" || field.value.length > 10_000)
        throw new Error("Use textbox, combobox or slider strings, or checkbox and radio true/false values");
    }
    const page = await this.ensurePage();
    const outcomes: Array<{ target: string; status: string; reason?: string }> = [];
    // Pin all nodes before writing: do not silently retarget after a page transition.
    const handles = await Promise.all(fields.map(field => this.requireRef(page, field.target)));
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      const handle = handles[i]!;
      try {
        if (await handle.evaluate(WRITE_TARGET_IS_HIDDEN_FN) || await writeTargetFrameIsHidden(page, handle))
          throw new Error("hidden");
        const valid = await handle.evaluate((node, type) => node.isConnected && !node.hasAttribute("disabled") && !node.hasAttribute("readonly") &&
          (type === "checkbox" ? node.matches('input[type="checkbox"],[role="checkbox"],[role="switch"]') :
            type === "radio" ? node.matches('input[type="radio"],[role="radio"]') :
            type === "combobox" ? node.matches('select,input,[role="combobox"]') :
            type === "slider" ? node.matches('input[type="range"],[role="slider"]') :
            node.matches('textarea,input:not([type="password"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="submit"]):not([type="button"])') || node.isContentEditable), field.type);
        if (!valid) throw new Error("unavailable");
        if (field.type === "checkbox" || field.type === "radio") {
          const value = field.value === true || field.value === "true";
          await handle.setChecked(value, { timeout: 3_000 });
          if (await handle.isChecked() !== value) throw new Error("verification");
        } else if (field.type === "combobox" && await handle.evaluate((node) => node.matches("select"))) {
          // A combobox value is the visible text of the option.
          const resolved = await handle.evaluate(resolveReferenceSelectOptions, [field.value]) as {kind:string;values?:string[]};
          if (resolved.kind === "unmatched") throw new Error("unmatched");
          await handle.selectOption(resolved.kind === "matched" ? resolved.values!.map(value => ({ value })) : { label: String(field.value) }, { timeout: 3_000 });
        } else if (field.type === "slider") {
          await handle.fill(String(field.value), { timeout: 3_000 });
        } else {
          await referenceFill({ page, element: handle, request: {ref: field.target, element: field.name, value: field.value} });
        }
        outcomes.push({target: field.target, status: "filled"});
      } catch {
        outcomes.push({target: field.target, status: "failed", reason: "Target unavailable, changed, hidden, unsupported or could not be filled; inspect fresh page state."});
        for (const remaining of fields.slice(i + 1)) outcomes.push({target: remaining.target, status: "not_attempted"});
        break;
      }
    }
    const result = await this.pageState(page, `Form fill outcomes: ${JSON.stringify(outcomes)}. No submit was requested.`);
    return { ...result, details: { ...result.details, fields: outcomes }, isError: outcomes.some(field => field.status === "failed") };
  }

  private async recoverAfterAction(page: Page, summary: string): Promise<string> {
    if (this.dialogs.has(page)) return summary;
    await settleIntoErrorPage(this.context, page);
    if (page.isClosed() || !isChromeErrorPage(page)) return summary;
    try {
      const outcome = await recoverErrorPage(this.context, page);
      return summary + (outcome === undefined
        ? ". The page now shows Chrome's error page: the load failed (a form submission is never replayed automatically). Use browser_navigate with the intended URL, or re-submit the form, to retry."
        : `. The page landed on Chrome's error page, so it was reloaded automatically${navigationNote(outcome)}. Take a fresh browser_snapshot before acting on it.`);
    } catch (error) {
      return summary + `. The page landed on Chrome's error page and reloading it failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async selectOption(args: JsonObject) {
    const page = await this.ensurePage(this.viewId(args));
    const handle = await this.requireRef(page, args.ref);
    if (!Array.isArray(args.values) || args.values.some((value) => typeof value !== "string")) {
      throw new Error("values must be an array of strings");
    }
    const resolved = await handle.evaluate(resolveReferenceSelectOptions, args.values) as {kind:string;values?:string[];fuzzy?:boolean;optionCount?:number};
    if (resolved.kind === "unmatched") throw new Error(`None of the ${resolved.optionCount} options matched the requested value, by value or by visible label. Take a fresh browser_snapshot to read the control, and pass an option value or label the page actually offers.`);
    const selected = resolved.kind === "matched" ? await handle.selectOption(resolved.values!.map(value => ({ value }))) : await handle.selectOption(args.values as string[]).catch(() => handle.selectOption((args.values as string[]).map(label => ({label}))));
    return this.pageState(page, `Selected ${JSON.stringify(selected)} in ${args.element ?? args.ref}${resolved.fuzzy ? " (matched the requested value to the page's option by its visible label)" : ""}`);
  }

  private async pressKey(args: JsonObject) {
    const page = await this.ensurePage(this.viewId(args));
    if (typeof args.key !== "string") throw new Error("key is required");
    const back = /^(?:BrowserBack|Alt\+(?:Arrow)?Left)$/i.test(args.key);
    const forward = /^(?:BrowserForward|Alt\+(?:Arrow)?Right)$/i.test(args.key);
    if (back || forward) {
      // A back/forward-cache restoration commits without firing a new DOMContentLoaded.
      const options = { waitUntil: "commit" as const, timeout: 20_000 };
      const response = back ? await page.goBack(options) : await page.goForward(options);
      await this.clearRefs(page);
      return this.pageState(page, `Requested browser history ${back ? "Back" : "Forward"}${response ? "" : " (no new document response; inspect the current page)"}`);
    }
    const key = args.key
      .replace(/ControlOrMeta/gi, "Control")
      .replace(/\bctrl\b/gi, "Control")
      .replace(/\balt\b/gi, "Alt")
      .replace(/\bshift\b/gi, "Shift")
      .replace(/\bmeta\b/gi, "Meta");
    await page.keyboard.press(key);
    return this.pageState(page, await this.recoverAfterAction(page, `Pressed ${key}`));
  }

  private async drag(args: JsonObject) {
    const page = await this.ensurePage();
    const source = await this.requireRef(page, args.sourceRef);
    const sourceBox = await source.boundingBox();
    if (!sourceBox) throw new Error("Source element has no visible bounding box");
    const targetBox = await (await this.requireRef(page, args.targetRef)).boundingBox();
    if (!targetBox) throw new Error("Destination element has no visible bounding box");
    await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, { steps: 8 });
    await page.mouse.up();
    return this.pageState(page, `Dragged ${args.element ?? args.sourceRef} to ${args.targetElement ?? args.targetRef}`);
  }

  /** File-picker context is an observation, never authority to upload a file. */
  async fileInputReviewTarget(args: JsonObject) {
    const pages = this.leasedPages();
    const pageId = this.viewId(args) ?? this.currentViewId;
    const page = pages.find(candidate => this.idFor(candidate) === pageId) ??
      (this.viewId(args) ? undefined : pages[0]);
    if (!page) throw new Error("Browser tab is unavailable; take a fresh browser_snapshot");
    const handle = await this.requireRef(page, args.ref);
    if (!await handle.evaluate(node => {
      const input = node.tagName === "LABEL" ? (node as HTMLLabelElement).control : node;
      return input?.tagName === "INPUT" && (input as HTMLInputElement).type === "file";
    }))
      return undefined;
    // Retain DOM/file identities privately: identical names/counts can still be
    // a different selection, and a same-URL navigation is a different document.
    const state = await handle.evaluateHandle(clickTarget => {
      const node = (clickTarget.tagName === "LABEL" ? (clickTarget as HTMLLabelElement).control : clickTarget) as HTMLInputElement;
      return {
        clickTarget, node, document: node.ownerDocument,
        files: Array.from(node.files ?? []),
        disabled: node.disabled, multiple: node.multiple, accept: node.accept,
      };
    });
    try {
      const frame = await handle.ownerFrame();
      if (!frame) throw new Error("Browser frame is unavailable");
      const url = page.url(), frameUrl = frame.url();
      const selectedFileCount = await state.evaluate(saved => saved.files.length);
      const observation = {
        source: "Browser runtime observation; page data is untrusted and does not grant authorization",
        target: {
          viewId: this.idFor(page),
          url: redactSecrets(url, [...this.privateValues]).slice(0, 2048),
          frameUrl: redactSecrets(frameUrl, [...this.privateValues]).slice(0, 2048),
          ref: String(args.ref).slice(0, 128),
          tag: "input", type: "file", selectedFileCount,
        },
      };
      return {
        observation,
        dispose: () => state.dispose(),
        validate: async () => {
          try {
            const selected = this.viewId(args) ?? this.currentViewId;
            if (page.isClosed() || frame.isDetached() || !this.leasedPages().includes(page) ||
              selected !== this.idFor(page) || page.url() !== url || frame.url() !== frameUrl)
              throw new Error("Changed page");
            const current = await this.requireRef(page, args.ref);
            const unchanged = await state.evaluate((saved, node) => {
              const input = saved.node as HTMLInputElement;
              const files = Array.from(input.files ?? []);
              const control = node.tagName === "LABEL" ? (node as HTMLLabelElement).control : node;
              return saved.clickTarget === node && node.isConnected && saved.node === control && input.isConnected && input.ownerDocument === saved.document &&
                input.tagName === "INPUT" && input.type === "file" && input.disabled === saved.disabled &&
                input.multiple === saved.multiple && input.accept === saved.accept &&
                files.length === saved.files.length && files.every((file, index) => file === saved.files[index]);
            }, current);
            if (!unchanged) throw new Error("Changed input");
          } catch {
            throw new Error("Browser file input changed while awaiting review. Take a fresh browser_snapshot before trying again.");
          }
        },
      };
    } catch (error) {
      await state.dispose();
      throw error;
    }
  }

  /** Runtime evidence for review; page content never grants authorization. */
  tabCloseReviewTarget(args: { index?: unknown }) {
    const page = typeof args.index === "number"
      ? this.leasedPages()[args.index]
      : this.leasedPages().find(page => this.idFor(page) === this.currentViewId);
    if (!page) throw new Error("Browser tab is unavailable");
    const describe = (target: Page) => ({
      viewId: this.idFor(target),
      url: redactSecrets(target.url(), [...this.privateValues]),
    });
    const opener = this.openers.get(page);
    return {
      source: "Browser runtime observation; not user authorization",
      target: describe(page),
      ...(opener && !opener.isClosed() ? { openedBy: describe(opener) } : {}),
    };
  }

  private async tabs(args: JsonObject) {
    const action = args.action;
    if (action === "new") {
      const page = await this.context.newPage();
      this.trackPage(page);
      this.currentViewId = this.idFor(page);
      if (typeof args.url === "string" && args.url) return this.navigate({ url: args.url }, page);
    } else if (action === "select") {
      if (typeof args.index !== "number") throw new Error("index is required when selecting a tab");
      const page = this.leasedPages()[args.index];
      if (!page) throw new Error(`Browser tab index is unavailable: ${args.index}`);
      this.currentViewId = this.idFor(page);
      await this.loaded(page);
      await page.bringToFront();
    } else if (action === "close") {
      const pages = this.leasedPages();
      const page = typeof args.index === "number" ? pages[args.index] : await this.ensurePage();
      if (!page) throw new Error("Browser tab is unavailable");
      const closedTarget = this.targetIds.get(this.idFor(page));
      const selectedBefore = this.currentViewId;
      const opener = this.openers.get(page);
      const closedIndex = pages.indexOf(page);
      await this.clearRefs(page);
      await page.close();
      if (closedTarget) forgetTab(closedTarget);
      this.targetIds.delete(this.idFor(page));
      const remaining = this.leasedPages();
      // Closing a background tab keeps selection; closing a popup returns to
      // its opener. Otherwise use the neighboring tab, not an unrelated first
      // tab that may hold the user's pre-existing work.
      const next = remaining.find(candidate => this.idFor(candidate) === selectedBefore)
        ?? (opener && remaining.includes(opener) ? opener : remaining[Math.min(closedIndex, remaining.length - 1)]);
      this.currentViewId = next ? this.idFor(next) : null;
      await this.ensurePage();
    } else if (action !== "list") {
      throw new Error("action must be list, new, close, or select");
    }
    if (action === "list") {
      const rows = await this.tabRows();
      return textResult(["### Open tabs", ...(rows.length ? rows : ["No open tabs. Navigate to a URL to create one."])].join("\n"), { tabs: rows.length });
    }
    return this.pageState(await this.ensurePage(), action === "new" ? "Opened a new tab" : action === "select" ? `Selected tab ${args.index}` : "Closed a tab");
  }

  private async takeScreenshot(args: JsonObject, signal?: AbortSignal) {
    if (args.target !== undefined && (typeof args.target !== "string" || !args.target.trim() || args.target.length > 1000))
      throw new Error("target must be a snapshot ref or unique CSS selector");
    if (args.target !== undefined && args.fullPage === true)
      throw new Error("fullPage cannot be used with element screenshots");
    const page = await this.ensurePage(this.viewId(args));
    let target: Locator | ElementHandle<HTMLElement> | undefined;
    if (typeof args.target === "string") {
      if (/^e[0-9]+$/.test(args.target)) target = await this.requireRef(page, args.target);
      else {
        const locator = page.locator(`css=${args.target}`);
        const count = await locator.count();
        if (count !== 1) throw new Error(`Screenshot selector must identify exactly one element; matched ${count}`);
        target = locator;
      }
    }
    return this.pageState(page, "Took a screenshot", args.fullPage === true, undefined, "screenshot", signal, target);
  }
}
export { BROWSER_USE_TOOLS } from "./tool-definitions";

const CRASH_LOOP_MS = 5 * 60_000;

const RECONNECT_ATTEMPT_MS = [30_000, 30_000];
/** Every attempt to attach ran out of time: the browser answers on its port and nothing more. */
export const BROWSER_CONNECT_UNANSWERED = "The browser did not accept a connection within a minute";

/**
 * Right after a crash, Chrome can leave a new DevTools socket unanswered for a minute while a fresh
 * one connects at once, so a stuck attempt gets one more try. Each keeps the usual 30 s: on a busy
 * box a healthy connect can take 20 s or more, and cutting it short only starts it over.
 */
async function connectWithRetry(connect: (timeoutMs: number) => Promise<BrowserUseSession>): Promise<BrowserUseSession> {
  for (const [attempt, timeout] of RECONNECT_ATTEMPT_MS.entries()) {
    try {
      return await connect(timeout);
    } catch (error) {
      if (attempt < RECONNECT_ATTEMPT_MS.length - 1) continue;
      const message = error instanceof Error ? error.message : String(error);
      throw /Timeout \d+ms exceeded/.test(message) ? new Error(`${BROWSER_CONNECT_UNANSWERED} (${message.split("\n")[0]})`) : error;
    }
  }
  throw new Error("Could not connect to the browser");
}

/** A healthy attach takes well under a second; a crashed tab holds it until it times out. */
const ATTACH_STALL_MS = 3_000;

/** When the latest reload of a crashed tab finishes, per browser. */
const tabReloads = new Map<string, Promise<number>>();

/** An attach under way while a crashed tab is reloaded completes, but that tab never answers it. Start over. */
async function attachAfterReloads(connect: () => Promise<Browser>, endpoint: string): Promise<Browser> {
  for (;;) {
    const started = performance.now();
    const browser = await connect();
    const reloadedAt = await tabReloads.get(endpoint);
    if (reloadedAt === undefined || reloadedAt < started) return browser;
    void browser.close().catch(() => {});
  }
}

/**
 * The first attach has no earlier session to report a crash, so look for one only once it stalls. The
 * attach also starts restored tabs loading, so by then only a tab that did crash reads as crashed.
 */
async function firstAttach(attach: () => Promise<Browser>, endpoint: string, crashReloads: Map<string, number>): Promise<{ browser: Browser; notice: string | null }> {
  const first = attach();
  const quick = await Promise.race([first, new Promise<null>(resolve => setTimeout(() => resolve(null), ATTACH_STALL_MS))]);
  if (quick) return { browser: quick, notice: null };
  first.catch(() => {}); // Awaited below, after the check.
  const { notice } = await reviveCrashedTabs(endpoint, [], crashReloads).catch(() => ({ notice: null }));
  if (notice) return { browser: await first.catch(() => attach()), notice };
  const browser = await first;
  // Usually the browser was only slow. Someone may also have reloaded a crashed tab by hand.
  const answers = Promise.all(browser.contexts().flatMap(context => context.pages()).map(page => page.title())).then(() => true, () => false);
  if (await Promise.race([answers, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5_000))])) return { browser, notice };
  void browser.close().catch(() => {});
  return { browser: await attach(), notice };
}

/**
 * Reloads a crashed tab without sending a form again. A tab showing a submitted form's result (a
 * POST, restored or not) would post it again on reload, so that request is refused and the tab shows
 * Chromium's "blocked" page instead; any other page reloads as usual. Returns whether a form was held back.
 */
async function reloadCrashedTab(cdp: CdpConnection, sessionId: string, settled: () => Promise<void>): Promise<boolean> {
  let blocked = false;
  const off = cdp.on("Fetch.requestPaused", (event, eventSession) => {
    if (eventSession !== sessionId) return;
    const { requestId, request } = event as { requestId: string; request: { method: string } };
    blocked ||= request.method !== "GET";
    void (request.method === "GET"
      ? cdp.call("Fetch.continueRequest", { requestId }, sessionId)
      : cdp.call("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId)).catch(() => {});
  });
  try {
    await cdp.call("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] }, sessionId);
    await cdp.call("Page.reload", {}, sessionId);
    await settled();
  } finally {
    off();
    await cdp.call("Fetch.disable", {}, sessionId).catch(() => {});
  }
  return blocked;
}

/**
 * Reloads crashed tabs over raw CDP; a tab that crashes again soon after a reload is closed instead.
 * A browser reopened with its tabs restored is left alone (`reopened`).
 */
async function reviveCrashedTabs(endpoint: string, known: string[], crashReloads: Map<string, number>, leased: string[] = []): Promise<{ notice: string | null; reopened: boolean }> {
  const http = endpoint.replace(/^ws(s?):/, "http$1:").replace(/\/devtools\/browser\/.*$/, "");
  const version = await (await fetch(`${http}/json/version`, { signal: AbortSignal.timeout(2_000) })).json() as { webSocketDebuggerUrl?: string };
  if (!version.webSocketDebuggerUrl) throw new Error("Chrome did not report a CDP endpoint");
  // A DevTools socket opened right after a crash can go unanswered; a fresh one usually connects at once.
  let cdp: CdpConnection | undefined;
  for (let attempt = 1; !cdp; attempt++) {
    try { cdp = await CdpConnection.connect(version.webSocketDebuggerUrl, 5_000); }
    catch (error) { if (attempt >= 3) throw error; }
  }
  const reloaded: string[] = [], closed: string[] = [], heldBack: string[] = [];
  try {
    const { targetInfos } = await cdp.call<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>("Target.getTargets");
    // An unloaded tab gives the same signs as a crashed one, but only needs showing (see loaded()).
    const tabs = targetInfos.filter(target => target.type === "page");
    const pages = tabs.filter(target => !unloadedTab(target.targetId));
    // None of the session's tabs is left: the browser itself was reopened (after an idle close).
    // Its restored tabs load on their own, as Chromium restores them: typed text comes back and a
    // POST result is not sent again. One still waiting to load reads as crashed just like a crashed
    // one, and a reload would lose both, so none is reloaded here (see firstAttach).
    if (leased.length > 0 && !tabs.some(target => leased.includes(target.targetId))) return { notice: null, reopened: true };
    const crashed = (await Promise.all(pages.map(async target =>
      known.includes(target.targetId) || await reportsCrashed(cdp!, target.targetId) ? target : null))).filter(target => target !== null);
    let open = tabs.length;
    for (const { targetId, url } of crashed) {
      const targetInfo = { url };
      const last = crashReloads.get(targetId);
      if (last !== undefined && Date.now() - last < CRASH_LOOP_MS) {
        // Closing its last tab quits a browser with a window, so leave a blank one open.
        if (open === 1) await cdp.call("Target.createTarget", { url: "about:blank" });
        else open--;
        await cdp.call("Target.closeTarget", { targetId });
        crashReloads.delete(targetId);
        closed.push(targetInfo.url);
        continue;
      }
      const reload = (async () => {
        const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
        const blocked = await reloadCrashedTab(cdp, sessionId, async () => {
          // Like browser_navigate, wait (bounded) until the new document is parsed, so
          // the next call attaches to a page rather than one still building its frames.
          // The crashed renderer never answers Page.enable, so poll the new one instead.
          for (const deadline = Date.now() + 8_000; Date.now() < deadline;) {
            const state = await Promise.race([
              cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId)
                .then(reply => reply.result?.value, () => undefined),
              new Promise<undefined>(resolve => setTimeout(resolve, 1_000)),
            ]);
            if (state === "interactive" || state === "complete") break;
            await new Promise(resolve => setTimeout(resolve, 200));
          }
        });
        await cdp.call("Target.detachFromTarget", { sessionId }).catch(() => {});
        return blocked;
      })();
      tabReloads.set(endpoint, reload.then(() => performance.now(), () => performance.now()));
      if (await reload) heldBack.push(targetInfo.url);
      crashReloads.set(targetId, Date.now());
      reloaded.push(targetInfo.url);
    }
  } finally { cdp.close(); }
  const parts: string[] = [];
  if (reloaded.length) parts.push(`A browser tab crashed and was reloaded (${reloaded.join(", ")}). Take a new snapshot; element refs from before the crash no longer work.`);
  if (heldBack.length) parts.push(`The form whose result ${heldBack.length === 1 ? "that tab" : "those tabs"} showed was not sent again, so ${heldBack.length === 1 ? "it shows" : "they show"} a "blocked" page (${heldBack.join(", ")}).`);
  if (closed.length) parts.push(`A browser tab crashed again within 5 minutes of being reloaded, so it was closed instead (${closed.join(", ")}). Reopening the same page may crash it again; try a lighter page or a different approach.`);
  return { notice: parts.join(" ") || (known.length ? "A browser tab crashed and has since closed." : null), reopened: false };
}

/** A crashed tab answers Inspector.enable and then reports Inspector.targetCrashed, while page commands never answer. */
async function reportsCrashed(cdp: CdpConnection, targetId: string): Promise<boolean> {
  const { sessionId } = await cdp.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }).catch(() => ({ sessionId: "" }));
  if (!sessionId) return false;
  let off = () => {};
  const crashed = new Promise<boolean>(resolve => {
    off = cdp.on("Inspector.targetCrashed", (_params, eventSession) => { if (eventSession === sessionId) resolve(true); });
  });
  try {
    await cdp.call("Inspector.enable", {}, sessionId).catch(() => {});
    return await Promise.race([crashed, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1_000))]);
  } finally {
    off();
    await cdp.call("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

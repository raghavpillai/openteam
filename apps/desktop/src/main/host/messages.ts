import { createHash } from "node:crypto";
import { iMessageCheckpoint, isIMessageTrigger, matchesIMessage, MAX_PENDING_IMESSAGE_ROWS } from "@openteam/contracts/routine-types";
import { NativeContacts } from "./contacts";
import { isoMs, messageBody, messageDate, messageMsSql, wireAttachment } from "./message-body";
import { homedir, tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { readFile, realpath, stat, mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { nativeCommand, NativeCommandError, sqliteRows, sqlText, type NativeCommand } from "./native-command";
import { validateMessageSend, validateMessagesSendFiles } from "@openteam/contracts/messages-send";

/** Page sizes and the per-result character budget every Messages read shares. */
const PAGE_LIMITS = {
  items: { default: 50, max: 200 },
  search: { default: 25, max: 100 },
  "find-chats": { default: 50, max: 500 },
} as const;
const RESULT_CHAR_BUDGET = 64_000;
const TAPBACK = "COALESCE(m.associated_message_type,0) BETWEEN 2000 AND 3999";
/** A chat's participant handles in the order Messages joined them. */
const HANDLES = "(SELECT json_group_array(id) FROM (SELECT h.id FROM chat_handle_join ch JOIN handle h ON h.ROWID=ch.handle_id WHERE ch.chat_id=c.ROWID ORDER BY ch.ROWID))";
const IN_CHAT = "FROM message m JOIN chat_message_join cmj ON cmj.message_id=m.ROWID JOIN chat c ON c.ROWID=cmj.chat_id";
/** Byte values of a one-byte blob, for reading archive lengths in SQL. */
const BYTE_TABLE = `X'${Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0")).join("")}'`;
const byteAt = (blob: string, at: string) => `(instr(${BYTE_TABLE},substr(${blob},${at},1))-1)`;
/** Lowercases like the search filter, folding the two non-ASCII letters whose lowercase is ASCII. */
const foldSql = (expression: string) =>
  `lower(replace(replace(COALESCE(${expression},''),char(304),'i'),char(8490),'k'))`;

function required(args: Record<string, any>, key: string): string {
  if (typeof args[key] !== "string" || !args[key].trim() || args[key].length > 16_000)
    throw new Error(`${key} is required and must be at most 16000 characters`);
  return args[key];
}
function clampedLimit(value: unknown, limits: { default: number; max: number }) {
  if (value !== undefined && !Number.isInteger(value)) throw new Error("limit must be a positive integer");
  return Math.min(Math.max(1, (value as number | undefined) ?? limits.default), limits.max);
}
/** Takes newest-first items up to the limit and the character budget, always keeping the first. */
function take<T>(newestFirst: T[], limit: number) {
  const taken: T[] = [];
  let chars = 2;
  for (const item of newestFirst) {
    if (taken.length >= limit) return { taken, cause: "limit" as const };
    const size = JSON.stringify(item).length + (taken.length > 0 ? 1 : 0);
    if (taken.length > 0 && chars + size > RESULT_CHAR_BUDGET) return { taken, cause: "bytes" as const };
    taken.push(item);
    chars += size;
  }
  return { taken, cause: undefined };
}
function cursor(before: unknown) {
  if (before === undefined) return undefined;
  const value = before as { date?: unknown; id?: unknown } | null;
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.id))
    throw new Error("Invalid paging cursor");
  return { ms: isoMs(value.date, "before.date"), id: value.id as number };
}
/** Keep the matching phrase in the bounded event, including matches beyond the first 32k. */
function incomingExcerpt(body: string, contains?: string) {
  const limit = 32_000;
  if (body.length <= limit) return body;
  // Overlap by more than the maximum phrase length. Case folding can change offsets.
  for (let start = 0; start < body.length; start += limit - 1024) {
    const text = body.slice(start, start + limit).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
    if (!contains || text.toLowerCase().includes(contains.toLowerCase())) return text;
  }
  return body.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

type Tapback = { type: number; fromMe: boolean; date: string; emoji?: string; handle?: string };
export class MacMessages {
  constructor(
    private readonly run: NativeCommand = nativeCommand,
    private readonly root = join(homedir(), "Library", "Messages"),
    // imagent's sandbox permits ~/Pictures, but not arbitrary Application Support
    // or process-temp paths. Keep a private directory there for every file type.
    private readonly outbox = join(homedir(), "Pictures", ".openteam-messages-outbox")
  ) {}
  people(handles: string[], signal?: AbortSignal) {
    return new NativeContacts(this.run).people(handles, signal);
  }
  private query(query: string, signal?: AbortSignal) {
    return sqliteRows(this.run, join(this.root, "chat.db"), query, signal);
  }
  /** Internal relay operation. Only matching incoming texts leave the Mac. */
  async pollIncoming(args: Record<string, any>, signal?: AbortSignal) {
    const { watches } = args;
    const { cursor, anchor, pending = [] } = iMessageCheckpoint(args);
    if (!Array.isArray(watches) || !watches.length ||
        !watches.every(w => isIMessageTrigger(w?.filter) && Number.isSafeInteger(w.since)))
      throw new Error("Invalid iMessage watches");
    const since = Math.min(...watches.map(w => w.since));
    // A restored database can reuse the same ROWIDs. Check the identity of the last
    // acknowledged row without sending an unrelated message GUID to the server.
    const fingerprint = (guid: unknown) => createHash("sha256").update(String(guid ?? "")).digest("hex");
    const [head] = await this.query(
      `SELECT COALESCE(MAX(ROWID),0) id, guid,
       (SELECT guid FROM message WHERE ROWID=${cursor}) previous FROM message`, signal);
    const end = Number(head?.id);
    if (!Number.isSafeInteger(end)) throw new Error("Invalid Messages database cursor");
    const reset = end < cursor || (anchor && fingerprint(head?.previous) !== anchor);
    const after = reset ? 0 : cursor;
    const now = Date.now();
    // Even expired entries get a final read. The database may have completed the row
    // while the Mac was disconnected, with no new message to move the watermark.
    const waiting = reset ? [] : [...pending];
    if (end === after && !waiting.length)
      return { cursor: end, ...(!reset && anchor ? { anchor } : {}), events: [] };

    // Reserve room for fresh messages even when many incomplete rows need another look.
    const retry = waiting.splice(0, end === after ? 20 : 5);
    const limit = 20 - retry.length;
    const columns = await this.columns(signal);
    const visible = columns.message.has("date_retracted") ? "AND COALESCE(m.date_retracted,0)=0" : "";
    const eligible = `m.service='iMessage' AND m.is_from_me=0 AND COALESCE(m.item_type,0)=0
        AND NOT ${TAPBACK} ${visible} AND ${messageMsSql("m.date")}>=${since}`;
    const ids = limit && end > after ? await this.query(
      `SELECT m.ROWID id,m.guid FROM message m WHERE m.ROWID>${after} AND m.ROWID<=${end}
       AND ${eligible} ORDER BY m.ROWID LIMIT ${limit}`, signal) : [];
    const full = limit > 0 && ids.length === limit;
    const last = full ? ids.at(-1)! : head!;
    const page = [...retry, ...ids].map(row => Number(row.id));
    if (!page.every(Number.isSafeInteger)) throw new Error("Invalid Messages row");
    const events = [];
    // Page by message, never by chat association. Read bodies in smaller groups so
    // large archived messages cannot exhaust the native command's output budget.
    for (let offset = 0; offset < page.length; offset += 5) {
      const rows = await this.query(
        `SELECT m.ROWID id,m.guid,h.id actor,substr(m.text,1,512000) text,
          hex(substr(m.attributedBody,1,512000)) bodyHex,CAST(m.date AS TEXT) date,
          (SELECT json_group_array(c.guid) FROM chat_message_join j JOIN chat c ON c.ROWID=j.chat_id
           WHERE j.message_id=m.ROWID) channels
         FROM message m LEFT JOIN handle h ON h.ROWID=m.handle_id
         WHERE m.ROWID IN (${page.slice(offset, offset + 5).join(",")}) AND ${eligible}
         ORDER BY m.ROWID`, signal);
      for (const row of rows) {
        const occurredAt = messageDate(row.date);
        if (!occurredAt || typeof row.guid !== "string" || !row.guid.trim() || row.guid.length > 256 ||
            (row.actor != null && (typeof row.actor !== "string" || row.actor.length > 512))) continue;
        const channels: string[] = JSON.parse(row.channels).filter((v: unknown) =>
          typeof v === "string" && v.trim() && v.length <= 512);
        const body = messageBody(row.text, row.bodyHex).text.replaceAll("\0", "");
        const actor = row.actor ?? undefined;
        const emitted = new Set<string>();
        let incomplete = !channels.length;
        for (const { filter, since: start } of watches) {
          if (Date.parse(occurredAt) < start) continue;
          const channel = filter.chatGuid ?? channels[0];
          // A matching chat can be joined after another chat is already visible.
          // Only retry if the fields already present still allow this watch to match.
          const knownFilter = {
            ...filter, chatGuid: undefined,
            from: actor ? filter.from : undefined,
            contains: body ? filter.contains : undefined,
          };
          if (!matchesIMessage(knownFilter, { actor, text: body })) continue;
          if (!channel || !channels.includes(channel) || (!actor && filter.from) || (!body && filter.contains)) {
            incomplete = true;
            continue;
          }
          const text = incomingExcerpt(body, filter.contains);
          const key = JSON.stringify([channel, text]);
          if (emitted.has(key)) continue;
          emitted.add(key);
          events.push({ id: row.guid, channel, actor, occurredAt, text });
        }
        if (incomplete) {
          const until = retry.find(item => item.id === row.id)?.until ?? now + 300_000;
          if (until > now) waiting.push({ id: Number(row.id), until });
        }
      }
    }
    return {
      cursor: Number(last.id), ...(last.id ? { anchor: fingerprint(last.guid) } : {}),
      ...(waiting.length ? { pending: waiting.slice(-MAX_PENDING_IMESSAGE_ROWS) } : {}), events,
    };
  }

  async execute(name: string, args: Record<string, any>, signal?: AbortSignal): Promise<any> {
    if (name === "CheckIMessagePermissions") {
      let fullDiskAccess = false;
      let automation: "granted" | "notAsked" | "denied" = "notAsked";
      let contacts: "granted" | "denied" = "denied";
      try {
        await this.query("SELECT ROWID FROM message LIMIT 1", signal);
        fullDiskAccess = true;
      } catch {
        /* Report each independently. */
      }
      try {
        await this.run(
          "/usr/bin/osascript",
          ["-e", 'tell application "Messages" to get version'],
          signal
        );
        automation = "granted";
      } catch {
        automation = "denied";
      }
      try {
        const status = await this.run("/usr/bin/osascript", ["-l", "JavaScript", "-e", "ObjC.import('Contacts'); Number($.CNContactStore.authorizationStatusForEntityType(0))"], signal);
        contacts = Number(status.trim()) === 3 ? "granted" : "denied";
      } catch { /* Permission metadata is unavailable. */ }
      return { kind: "check-permissions", version: "openteam-messages-1", verbs: ["find-contacts", "find-chats", "items", "search", "activity", "fetch-attachment", "send", "check-permissions"], fullDiskAccess, automation, contacts };
    }
    if (name === "FindContacts") {
      const query = required(args, "query");
      return new NativeContacts(this.run).find(query, signal);
    }
    if (name === "SendIMessage") {
      const attachments = validateMessagesSendFiles(args.attachments);
      validateMessageSend(args, { hasAttachments: attachments.length > 0 });
      if (args.attachmentPaths) throw new Error("Attachment paths must be copied from the box before sending to the Mac");
      if (
        args.chatId &&
        !(
          await this.query(
            `SELECT guid FROM chat WHERE guid=${sqlText(args.chatId)} LIMIT 1`,
            signal
          )
        ).length
      )
        throw new Error("Chat GUID is no longer available");
      const previousId = await this.query("SELECT COALESCE(MAX(ROWID),0) id FROM message", signal)
        .then((rows) => Number(rows[0]?.id ?? 0))
        .catch(() => null);
      // argv carries bodies, handles and file paths; none is executable AppleScript source.
      const script = `on run argv
set bodyText to item 1 of argv
set recipient to item 2 of argv
set targetKind to item 3 of argv
set requestedService to item 4 of argv
set payloads to {}
if bodyText is not "" then set end of payloads to bodyText
if (count of argv) > 4 then
repeat with fileIndex from 5 to (count of argv)
set end of payloads to (POSIX file (item fileIndex of argv)) as alias
end repeat
end if
set submittedCount to 0
try
tell application "Messages"
if targetKind is "chat" then
set destination to chat id recipient
else
if requestedService is "SMS" then
set targetService to first service whose service type is SMS
else
set targetService to first service whose service type is iMessage
end if
set destination to buddy recipient of targetService
end if
repeat with payload in payloads
try
send (contents of payload) to destination
on error errorMessage number errorNumber
if submittedCount is 0 and targetKind is "participant" and requestedService is "auto" and (errorMessage contains "not registered with iMessage" or errorMessage contains "not on iMessage") then
set targetService to first service whose service type is SMS
set destination to buddy recipient of targetService
send (contents of payload) to destination
else
error errorMessage number errorNumber
end if
end try
set submittedCount to submittedCount + 1
end repeat
end tell
on error errorMessage number errorNumber
if submittedCount > 0 then return "partial"
-- macOS refused Automation before anything was sent; report it on stdout instead of failing.
if errorNumber is -1743 then return "automation_denied"
error errorMessage number errorNumber
end try
return "submitted"
end run`;
      // Messages consumes file aliases asynchronously, after the AppleScript reply.
      // Keep these files outside OS temporary storage, including uncertain/partial
      // sends and app restarts. An age-based cleanup could break a queued retry.
      if (attachments.length) await mkdir(this.outbox, { recursive: true, mode: 0o700 });
      const directory = attachments.length ? await mkdtemp(join(this.outbox, "send-")) : undefined;
      let mayHaveSubmitted = false;
      let submitted: string;
      try {
        const paths: string[] = [];
        for (const [index, file] of attachments.entries()) {
          // Separate directories preserve duplicate filenames without overwriting either file.
          const parent = join(directory!, String(index));
          await mkdir(parent, { mode: 0o700 });
          const path = join(parent, file.fileName);
          await writeFile(path, Buffer.from(file.bytesBase64, "base64"), { mode: 0o600, flag: "wx" });
          paths.push(path);
        }
        try {
          signal?.throwIfAborted();
          mayHaveSubmitted = true;
          submitted = await this.run(
            "/usr/bin/osascript",
            [
              "-e",
              script,
              args.text ?? "",
              args.chatId ?? args.to,
              args.chatId ? "chat" : "participant",
              args.service ?? "auto",
              ...paths,
            ],
            signal
          );
          if (submitted.trim() === "automation_denied") mayHaveSubmitted = false;
        } catch (error) {
          // A process failure can follow an earlier successful item. Never claim nothing went out.
          if (attachments.length) throw new Error("Messages send outcome is uncertain; some items may have been sent. Check ChatItems and do not resend automatically.");
          throw error;
        }
      } finally {
        if (directory && !mayHaveSubmitted) await rm(directory, { recursive: true, force: true }).catch(() => {});
      }
      if (submitted.trim() === "automation_denied")
        throw new NativeCommandError("macOS refused to let OpenTeam control Messages (Automation)", "automation_denied");
      if (submitted.trim() !== "submitted") throw new Error("Messages send outcome is uncertain; some items may have been sent. Check ChatItems and do not resend automatically.");
      let verified = false;
      if (previousId !== null && !attachments.length) {
        try {
          const rows = await this.query(
            `SELECT m.guid,m.text,hex(m.attributedBody) bodyHex FROM message m WHERE m.ROWID>${previousId} AND m.is_from_me=1 AND ${args.chatId ? `EXISTS(SELECT 1 FROM chat_message_join cm JOIN chat c ON c.ROWID=cm.chat_id WHERE cm.message_id=m.ROWID AND c.guid=${sqlText(args.chatId)})` : `EXISTS(SELECT 1 FROM chat_message_join cm JOIN chat_handle_join ch ON ch.chat_id=cm.chat_id JOIN handle h ON h.ROWID=ch.handle_id WHERE cm.message_id=m.ROWID AND h.id=${sqlText(args.to)})`} ORDER BY m.ROWID DESC LIMIT 25`,
            signal
          );
          verified = rows.some(
            (row) => messageBody(row.text, row.bodyHex).text === args.text
          );
        } catch {
          /* A submitted send must never be repeated because history is unavailable. */
        }
      }
      return {
        kind: "send",
        text: args.text ?? "",
        ...(attachments.length ? { attachments: attachments.map(file => ({ fileName: file.fileName, byteSize: Buffer.byteLength(file.bytesBase64, "base64") })) } : {}),
        ...(args.to ? { to: args.to } : { chatId: args.chatId }),
        verified,
        via: args.chatId ? "chat_id" : "participant",
        service: args.chatId?.split(";")[0] ?? args.service ?? "auto",

      };
    }
    if (name === "FetchIMessageAttachment") {
      const rows = await this.query(
        `SELECT a.filename,a.mime_type,a.transfer_name,a.total_bytes FROM attachment a JOIN message_attachment_join ma ON ma.attachment_id=a.ROWID JOIN message m ON m.ROWID=ma.message_id WHERE m.guid=${sqlText(required(args, "messageGuid"))} AND a.guid=${sqlText(required(args, "attachmentGuid"))} LIMIT 1`,
        signal
      );
      const item = rows[0];
      if (!item?.filename)
        throw new Error("Attachment is unavailable or has not downloaded to this Mac");
      const path = await realpath(String(item.filename).replace(/^~\//, `${homedir()}/`));
      const allowed = await realpath(join(this.root, "Attachments"));
      if (!path.startsWith(allowed + sep))
        throw new Error("Attachment is outside the Messages attachment directory");
      const info = await stat(path);
      if (!info.isFile() || info.size > 100 * 1024 * 1024)
        throw new Error("Attachment is not a regular file or exceeds 100 MiB");
      if (
        /\.heic$/i.test(path) ||
        item.mime_type === "image/heic" ||
        item.mime_type === "image/heif"
      ) {
        const directory = await mkdtemp(join(tmpdir(), "openteam-message-image-"));
        try {
          const target = join(directory, "image.jpg");
          await this.run("/usr/bin/sips", ["-s", "format", "jpeg", path, "--out", target], signal);
          return {
            filename: basename(item.transfer_name || path).replace(/\.hei[cf]$/i, ".jpg"),
            mime: "image/jpeg",
            bytesBase64: (await readFile(target)).toString("base64"),
            convertedFrom: item.mime_type || "image/heic",
          };
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
      return {
        filename: basename(item.transfer_name || path),
        mime: item.mime_type || "application/octet-stream",
        bytesBase64: (await readFile(path)).toString("base64"),
      };
    }
    if (name === "FindIMessageChats") return this.findChats(args, signal);
    if (name === "IMessageActivity") return this.activity(args, signal);
    if (name === "ChatItems") return this.items(args, signal);
    if (name === "SearchIMessages") return this.search(args, signal);
    throw new Error("Unknown Messages tool");
  }

  private schema?: Promise<{ message: Set<string>; attachment: Set<string>; utf8: boolean }>;
  /** Columns vary across macOS releases; absent ones read as NULL. */
  private columns(signal?: AbortSignal) {
    this.schema ??= this.query(
      "SELECT 'message' tbl,name FROM pragma_table_info('message') UNION ALL SELECT 'attachment',name FROM pragma_table_info('attachment') UNION ALL SELECT 'encoding',encoding FROM pragma_encoding",
      signal
    ).then((rows) => ({
      message: new Set(rows.filter((r) => r.tbl === "message").map((r) => r.name)),
      attachment: new Set(rows.filter((r) => r.tbl === "attachment").map((r) => r.name)),
      utf8: rows.some((r) => r.tbl === "encoding" && r.name === "UTF-8"),
    }));
    this.schema.catch(() => (this.schema = undefined));
    return this.schema;
  }

  private async findChats(args: Record<string, any>, signal?: AbortSignal) {
    const limit = clampedLimit(args.limit, PAGE_LIMITS["find-chats"]);
    const where = ["1=1"];
    if (args.displayName !== undefined && required(args, "displayName"))
      where.push(`COALESCE(c.display_name,'')=${sqlText(args.displayName)}`);
    if (args.handle !== undefined && required(args, "handle"))
      where.push(
        `(c.chat_identifier=${sqlText(args.handle)} OR EXISTS(SELECT 1 FROM chat_handle_join ch JOIN handle h ON h.ROWID=ch.handle_id WHERE ch.chat_id=c.ROWID AND h.id=${sqlText(args.handle)}))`
      );
    const rows = await this.query(
      `SELECT COUNT(*) OVER() total,c.ROWID id,c.guid,c.chat_identifier identifier,c.display_name displayName,c.service_name service,${HANDLES} handles,l.lastDate FROM chat c LEFT JOIN (SELECT chat_id,CAST(MAX(message_date) AS TEXT) lastDate FROM chat_message_join GROUP BY chat_id) l ON l.chat_id=c.ROWID WHERE ${where.join(" AND ")} ORDER BY ${messageMsSql("l.lastDate")}=0,${messageMsSql("l.lastDate")} DESC,c.ROWID LIMIT ${limit + 1}`,
      signal
    );
    const chats = rows.map((row) => {
      const lastDate = messageDate(row.lastDate);
      return {
        id: Number(row.id),
        guid: row.guid,
        identifier: row.identifier,
        ...(row.displayName ? { displayName: row.displayName } : {}),
        service: row.service,
        handles: JSON.parse(row.handles ?? "[]"),
        ...(lastDate ? { lastDate } : {}),
      };
    });
    const { taken, cause } = take(chats, limit);
    return {
      kind: "find-chats",
      chats: taken,
      total: Number(rows[0]?.total ?? 0),
      ...(cause ? { truncated: cause } : {}),
      people: {},
    };
  }

  private async activity(args: Record<string, any>, signal?: AbortSignal) {
    const seconds = (ms: number) => ms / 1000 - 978_307_200;
    const since = seconds(isoMs(required(args, "since"), "since"));
    const until = args.until === undefined ? undefined : seconds(isoMs(args.until, "until"));
    if (until !== undefined && until <= since) throw new Error("until must be after since");
    // Tapbacks and group events are not conversation activity.
    const rows = await this.query(
      `SELECT a.chatGuid,a.count,c.display_name displayName,${HANDLES} handles FROM (SELECT chatGuid,COUNT(*) count,MAX(seconds) latest FROM (SELECT c.guid chatGuid,CASE WHEN m.date>1e12 THEN m.date/1e9 ELSE m.date END seconds ${IN_CHAT} WHERE NOT ${TAPBACK} AND COALESCE(m.item_type,0)=0) WHERE seconds>=${since}${until === undefined ? "" : ` AND seconds<${until}`} GROUP BY chatGuid) a LEFT JOIN chat c ON c.guid=a.chatGuid ORDER BY a.latest DESC`,
      signal
    );
    return {
      kind: "activity",
      items: rows.map((row) => ({
        chatGuid: row.chatGuid,
        count: Number(row.count),
        handles: JSON.parse(row.handles ?? "[]"),
        ...(row.displayName ? { displayName: row.displayName } : {}),
      })),
      people: {},
    };
  }

  private async items(args: Record<string, any>, signal?: AbortSignal) {
    const limit = clampedLimit(args.limit, PAGE_LIMITS.items);
    const before = cursor(args.before);
    const scope = args.chatGuid === undefined ? "1=1" : `c.guid=${sqlText(required(args, "chatGuid"))}`;
    const key = messageMsSql("m.date");
    const below = before ? ` AND (${key}<${before.ms} OR (${key}=${before.ms} AND m.ROWID<${before.id}))` : "";
    const rows = await this.query(
      `SELECT (SELECT COUNT(*) ${IN_CHAT} WHERE ${scope} AND NOT ${TAPBACK}) total,m.ROWID id,cmj.chat_id chatId ${IN_CHAT} WHERE ${scope} AND NOT ${TAPBACK}${below} ORDER BY ${key} DESC,m.ROWID DESC LIMIT ${limit + 1}`,
      signal
    );
    const total = rows.length
      ? Number(rows[0]!.total)
      : Number((await this.query(`SELECT COUNT(*) total ${IN_CHAT} WHERE ${scope} AND NOT ${TAPBACK}`, signal))[0]?.total ?? 0);
    const page = await this.page(rows, limit, scope, signal);
    return { kind: "items", ...this.envelope(page, total) };
  }

  private async search(args: Record<string, any>, signal?: AbortSignal) {
    const limit = clampedLimit(args.limit, PAGE_LIMITS.search);
    const before = cursor(args.before);
    const needle = required(args, "query").toLowerCase();
    const { utf8 } = await this.columns(signal);
    let matches: Array<Record<string, any>>;
    if (utf8 && /^[\x00-\x7f]*$/.test(needle)) {
      // Superset pre-filter on the raw columns, then the exact test on the text the body decodes
      // to: the archive's first string, placeholders removed, or the text column without one.
      const b = "m.attributedBody";
      const at = (offset: number) => `p+${offset}`;
      const head = byteAt("b", at(2));
      const word = (from: number, bytes: number) =>
        Array.from({ length: bytes }, (_, i) => `${byteAt("b", at(from + i))}*${256 ** i}`).join("+");
      const archived = `CAST(CASE WHEN ${head}<128 OR ${head}>=146 THEN substr(b,${at(3)},${head}) WHEN ${head}=129 THEN substr(b,${at(5)},${word(3, 2)}) WHEN ${head}=130 THEN substr(b,${at(7)},${word(3, 4)}) ELSE X'' END AS TEXT)`;
      const n = sqlText(needle);
      matches = await this.query(
        `WITH s AS (SELECT m.ROWID id,cmj.chat_id chatId,${messageMsSql("m.date")} ms,m.text text,${b} b,instr(${b},X'012B') p ${IN_CHAT} WHERE NOT ${TAPBACK} AND COALESCE(m.item_type,0)=0 AND (instr(${foldSql("m.text")},${n})>0 OR instr(${foldSql(`replace(CAST(${b} AS TEXT),char(65532),'')`)},${n})>0)), t AS (SELECT id,chatId,ms,CASE WHEN b IS NULL OR length(b)=0 THEN COALESCE(text,'') WHEN p=0 THEN '' ELSE replace(${archived},char(65532),'') END body FROM s) SELECT id,chatId,ms FROM t WHERE instr(${foldSql("body")},${n})>0`,
        signal
      );
    } else {
      // Needles SQL cannot fold exactly: decode every body in bounded batches.
      matches = [];
      for (let last = { id: 0, chatId: -1 }; ; ) {
        signal?.throwIfAborted();
        const rows = await this.query(
          `SELECT m.ROWID id,cmj.chat_id chatId,${messageMsSql("m.date")} ms,m.text,hex(m.attributedBody) bodyHex ${IN_CHAT} WHERE NOT ${TAPBACK} AND COALESCE(m.item_type,0)=0 AND (m.ROWID>${last.id} OR (m.ROWID=${last.id} AND cmj.chat_id>${last.chatId})) ORDER BY m.ROWID,cmj.chat_id LIMIT 2000`,
          signal
        );
        for (const row of rows)
          if (messageBody(row.text, row.bodyHex).text.toLowerCase().includes(needle))
            matches.push({ id: Number(row.id), chatId: Number(row.chatId), ms: Number(row.ms) });
        if (rows.length < 2000) break;
        last = { id: Number(rows.at(-1)!.id), chatId: Number(rows.at(-1)!.chatId) };
      }
    }
    const newestFirst = matches
      .map((x) => ({ id: Number(x.id), chatId: Number(x.chatId), ms: Number(x.ms) }))
      .sort((x, y) => y.ms - x.ms || y.id - x.id)
      .filter((x) => !before || x.ms < before.ms || (x.ms === before.ms && x.id < before.id));
    const page = await this.page(newestFirst.slice(0, limit + 1), limit, "1=1", signal);
    return { kind: "search", ...this.envelope(page, matches.length) };
  }

  private envelope(page: { items: any[]; cause?: "limit" | "bytes" }, total: number) {
    const oldest = page.items[0];
    return {
      items: page.items,
      total,
      ...(page.cause && oldest ? { truncated: page.cause, nextBefore: { date: oldest.date, id: oldest.id } } : {}),
      people: {},
    };
  }

  /** Builds wire items for newest-first (message, chat) keys, folds tapbacks, and applies the page budget. */
  private async page(keys: Array<Record<string, any>>, limit: number, tapbackScope: string, signal?: AbortSignal) {
    if (!keys.length) return { items: [] as any[], cause: undefined };
    // One chat lists attachments by attachment id; a cross-chat read keeps the join order.
    const attachmentOrder = tapbackScope === "1=1" ? "maj.ROWID" : "maj.attachment_id";
    const { message, attachment } = await this.columns(signal);
    const column = (name: string) => (message.has(name) ? `m.${name}` : "NULL");
    const dateColumn = (name: string) => (message.has(name) ? `CAST(m.${name} AS TEXT)` : "NULL");
    const uti = attachment.has("uti") ? "a.uti" : "NULL";
    const pairs = keys.map((k) => `(${Number(k.id)},${Number(k.chatId)})`).join(",");
    const rows = await this.query(
      `SELECT m.ROWID id,cmj.chat_id chatId,m.guid,c.guid chatGuid,m.text,hex(m.attributedBody) bodyHex,h.id handle,m.service,CAST(m.date AS TEXT) date,m.is_from_me fromMe,${column("item_type")} itemType,${column("group_title")} groupTitle,${column("group_action_type")} groupActionType,${column("thread_originator_guid")} threadOriginatorGuid,${column("reply_to_guid")} replyToGuid,${dateColumn("date_edited")} dateEdited,${dateColumn("date_retracted")} dateRetracted,(SELECT json_group_array(json_object('id',a.ROWID,'guid',a.guid,'filename',a.filename,'transferName',a.transfer_name,'mime',a.mime_type,'uti',${uti},'totalBytes',a.total_bytes)) FROM (SELECT a.*,maj.ROWID joinId FROM message_attachment_join maj JOIN attachment a ON a.ROWID=maj.attachment_id WHERE maj.message_id=m.ROWID ORDER BY ${attachmentOrder}) a) attachments ${IN_CHAT} LEFT JOIN handle h ON h.ROWID=m.handle_id WHERE (m.ROWID,cmj.chat_id) IN (VALUES ${pairs})`,
      signal
    );
    const byKey = new Map(rows.map((row) => [`${row.id}:${row.chatId}`, row]));
    const ordered = keys
      .map((k) => byKey.get(`${k.id}:${k.chatId}`))
      .filter((row): row is Record<string, any> => !!row);
    const messages = ordered.filter((row) => !Number(row.itemType ?? 0));
    const tapbacks = await this.tapbacks(messages.map((row) => row.guid), tapbackScope, signal);
    const items = ordered.map((row) => {
      const date = messageDate(row.date) ?? new Date(0).toISOString();
      const handle = row.handle ? { handle: row.handle } : {};
      if (Number(row.itemType ?? 0) !== 0)
        return {
          kind: "event",
          id: Number(row.id),
          guid: row.guid,
          chatGuid: row.chatGuid,
          date,
          itemType: Number(row.itemType),
          ...(row.groupActionType != null ? { groupActionType: Number(row.groupActionType) } : {}),
          ...(row.groupTitle ? { groupTitle: row.groupTitle } : {}),
          ...handle,
        };
      const edited = messageDate(row.dateEdited);
      const unsent = messageDate(row.dateRetracted);
      return {
        kind: "message",
        id: Number(row.id),
        guid: row.guid,
        chatGuid: row.chatGuid,
        date,
        fromMe: Number(row.fromMe) === 1,
        service: row.service,
        body: messageBody(row.text, row.bodyHex),
        tapbacks: tapbacks.get(row.guid) ?? [],
        attachments: (JSON.parse(row.attachments ?? "[]") as Array<Record<string, any>>).map(wireAttachment),
        ...handle,
        ...(row.replyToGuid ? { replyToGuid: row.replyToGuid } : {}),
        ...(row.threadOriginatorGuid ? { threadOriginatorGuid: row.threadOriginatorGuid } : {}),
        ...(edited ? { edited: { date: edited } } : {}),
        ...(unsent ? { unsent: { date: unsent } } : {}),
      };
    });
    const { taken, cause } = take(items, limit);
    return { items: taken.reverse(), cause };
  }

  /** Live tapbacks per target guid, replayed in date order so a 3000-series removal cancels its add. */
  private async tapbacks(guids: string[], scope: string, signal?: AbortSignal) {
    const folded = new Map<string, Tapback[]>();
    if (!guids.length) return folded;
    const { message } = await this.columns(signal);
    const emoji = message.has("associated_message_emoji") ? "m.associated_message_emoji" : "NULL";
    const target = `CASE WHEN instr(m.associated_message_guid,'/')>0 THEN substr(m.associated_message_guid,instr(m.associated_message_guid,'/')+1) WHEN substr(m.associated_message_guid,1,3)='bp:' THEN substr(m.associated_message_guid,4) ELSE m.associated_message_guid END`;
    const rows = await this.query(
      `SELECT ${target} target,m.associated_message_type type,m.is_from_me fromMe,CAST(m.date AS TEXT) date,${emoji} emoji,h.id handle ${IN_CHAT} LEFT JOIN handle h ON h.ROWID=m.handle_id WHERE m.associated_message_guid IS NOT NULL AND ${TAPBACK} AND ${scope} AND ${target} IN (${guids.map(sqlText).join(",")}) ORDER BY m.date,m.ROWID`,
      signal
    );
    for (const row of rows) {
      const type = Number(row.type);
      const fromMe = Number(row.fromMe) === 1;
      const list = folded.get(row.target) ?? [];
      if (type < 3000) {
        list.push({
          type,
          fromMe,
          date: messageDate(row.date) ?? new Date(0).toISOString(),
          ...(row.emoji ? { emoji: row.emoji } : {}),
          ...(row.handle ? { handle: row.handle } : {}),
        });
        folded.set(row.target, list);
        continue;
      }
      const index = list.findLastIndex(
        (t) => t.type === type - 1000 && t.fromMe === fromMe && t.handle === (row.handle ?? undefined) && t.emoji === (row.emoji ?? undefined)
      );
      if (index >= 0) list.splice(index, 1);
    }
    return folded;
  }
}

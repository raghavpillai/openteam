import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResultSchema, ToolListChangedNotificationSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { discoverAllTools, MCP_TOOL_CALL_TIMEOUT_MS, objectValue, repairedToolsPage, scopedProcessEnvironment } from "@openteam/plugin-sdk";
import { join, sep } from "node:path";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
import { PluginPackageCache } from "./plugin-package-cache";
import { ManagedRuntimeCache } from "@openteam/plugin-sdk/runtime-assets";
import { toolOutputValidator } from "@openteam/plugin-sdk/json-schema";
import type { PluginRuntimeAsset } from "@openteam/plugin-sdk";
import { SecretRedactor } from "@openteam/shell-jobs";
import { McpDiagnostics } from "./mcp-diagnostics";

interface StdioMcpConfiguration {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

interface ManagedStdioClient {
  fingerprint: string;
  launchFingerprint: string;
  client: Client;
  state: "starting" | "ready" | "error";
  tools: unknown[];
  error?: string;
  abort: AbortController;
  connected: Promise<ManagedStdioClient>;
  discovery?: Promise<unknown[]>;
  statePreparation?: Promise<void>;
}

const normalized = (value: unknown): StdioMcpConfiguration => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("stdio MCP configuration must be an object");
  }
  const config = value as Record<string, unknown>;
  if (typeof config.command !== "string" || !config.command.trim()) {
    throw new Error("stdio MCP command is required");
  }
  return {
    command: config.command,
    args: Array.isArray(config.args)
      ? config.args.filter((item): item is string => typeof item === "string")
      : [],
    env:
      config.env && typeof config.env === "object" && !Array.isArray(config.env)
        ? Object.fromEntries(
            Object.entries(config.env).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string"
            )
          )
        : {},
    cwd: typeof config.cwd === "string" && config.cwd ? config.cwd : undefined,
  };
};

const fingerprintOf = (value: unknown): string => JSON.stringify(value, (_key, entry) =>
  entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
    : entry
);

export class StdioMcpManager {
  private readonly clients = new Map<string, ManagedStdioClient>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly forgetting = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private readonly packages: PluginPackageCache;
  private readonly runtimes: ManagedRuntimeCache;

  constructor(
    private readonly cacheDirectory = join(process.env.OPENTEAM_AGENT_DATA_ROOT ?? "/agent-data", "plugin-runtimes"),
    private readonly startupTimeoutMs = 300_000
  ) {
    this.packages = new PluginPackageCache(cacheDirectory);
    this.runtimes = new ManagedRuntimeCache(join(cacheDirectory, "managed"));
  }

  async discover(connectionId: string, input: unknown, generation = 0): Promise<unknown[]> {
    const refresh = this.clients.get(connectionId)?.state === "ready";
    const managed = await this.get(connectionId, input, generation);
    this.assertCurrentGeneration(connectionId, generation);
    return refresh ? this.refreshTools(managed) : managed.tools;
  }

  /** Passive health probes never launch a process, refresh tokens, or open a login page. */
  status(connectionId: string) {
    const managed = this.clients.get(connectionId);
    return managed
      ? {
          state: managed.state,
          tools: managed.state === "ready" ? managed.tools : [],
          error: managed.error,
        }
      : { state: "stopped" as const, tools: [] };
  }

  async call(
    connectionId: string,
    input: unknown,
    toolName: string,
    args: unknown,
    generation = 0
  ): Promise<unknown> {
    const managed = await this.get(connectionId, input, generation);
    this.assertCurrentGeneration(connectionId, generation);
    return managed.client.callTool(
      {
        name: toolName,
        arguments:
          args && typeof args === "object" && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {},
      },
      undefined,
      { timeout: MCP_TOOL_CALL_TIMEOUT_MS }
    );
  }

  async close(connectionId: string, generation?: number): Promise<void> {
    if (generation !== undefined) {
      this.validateGeneration(generation);
      if (generation < (this.generations.get(connectionId) ?? 0)) return;
      this.generations.set(connectionId, generation);
    }
    const closing = this.closing.get(connectionId);
    if (closing) return closing;
    const managed = this.clients.get(connectionId);
    this.clients.delete(connectionId);
    if (!managed) return;
    managed.abort.abort(new Error("MCP connection was stopped"));
    const pending = Promise.all([
      managed.client.close().catch(() => undefined),
      managed.statePreparation?.catch(() => undefined),
    ]).then(() => {});
    this.closing.set(connectionId, pending);
    try {
      await pending;
    } finally {
      if (this.closing.get(connectionId) === pending) this.closing.delete(connectionId);
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      [...new Set([...this.clients.keys(), ...this.closing.keys()])].map((id) => this.close(id))
    );
  }

  async forget(connectionId: string, generation?: number): Promise<void> {
    const existing = this.forgetting.get(connectionId);
    if (existing) {
      await existing.catch(() => {});
      return this.forget(connectionId, generation);
    }
    const pending = (async () => {
      await this.close(connectionId, generation);
      this.assertCurrentGeneration(
        connectionId,
        generation ?? this.generations.get(connectionId) ?? 0
      );
      const directory = this.accountStateDirectory(connectionId);
      const parent = await lstat(join(this.cacheDirectory, "accounts")).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (!parent) return;
      if (!parent.isDirectory()) throw new Error("Account state parent must remain a real owned directory");
      // fs.rm removes a final symlink itself; it never traverses its target.
      await rm(directory, { recursive: true, force: true });
      await rm(this.legacyAccountStateDirectory(connectionId), { recursive: true, force: true });
    })();
    this.forgetting.set(connectionId, pending);
    try {
      await pending;
    } finally {
      if (this.forgetting.get(connectionId) === pending) this.forgetting.delete(connectionId);
    }
  }

  private accountStateDirectory(connectionId: string) {
    return join(
      this.cacheDirectory,
      "accounts",
      // 128 bits retain account isolation while leaving room for Unix sockets
      // beneath the production /agent-data/plugin-runtimes/accounts parent.
      createHash("sha256").update(connectionId).digest("hex").slice(0, 32)
    );
  }

  private legacyAccountStateDirectory(connectionId: string) {
    return join(this.cacheDirectory, "accounts", createHash("sha256").update(connectionId).digest("hex"));
  }

  private async prepareAccountState(directory: string, legacy: string) {
    const parent = join(this.cacheDirectory, "accounts");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (!(await lstat(parent)).isDirectory()) throw new Error("Account state parent must be a real directory");
    const existing = async (path: string) => lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    const [oldState, newState] = await Promise.all([existing(legacy), existing(directory)]);
    if (oldState && !oldState.isDirectory()) throw new Error("Legacy account state must be a real directory");
    if (newState && !newState.isDirectory()) throw new Error("Account state must be a real directory");
    if (oldState && newState)
      throw new Error("Both legacy and current account state exist. Resolve the conflict before reconnecting.");
    if (oldState) {
      try {
        // A single rename preserves keys/history together and never merges data.
        await rename(legacy, directory);
      } catch (error) {
        // Another manager may have completed this same migration. Accept only
        // its complete destination, never a competing legacy/current pair.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || await existing(legacy) ||
          !(await existing(directory))?.isDirectory()) throw error;
      }
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error("Account state must be a real directory");
    const [actualParent, actual] = await Promise.all([realpath(parent), realpath(directory)]);
    if (!actual.startsWith(actualParent + sep)) throw new Error("Account state escapes its owned directory");
    await chmod(directory, 0o700);
  }

  private validateGeneration(generation: number) {
    if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("Invalid MCP runtime generation");
  }

  private assertCurrentGeneration(connectionId: string, generation: number) {
    this.validateGeneration(generation);
    if (generation < (this.generations.get(connectionId) ?? 0))
      throw new Error("MCP connection changed; stale request rejected");
  }

  private async get(connectionId: string, input: unknown, generation: number): Promise<ManagedStdioClient> {
    const forgetting = this.forgetting.get(connectionId);
    if (forgetting) await forgetting.catch(() => {});
    const closing = this.closing.get(connectionId);
    if (closing) await closing;
    this.assertCurrentGeneration(connectionId, generation);
    const currentGeneration = this.generations.get(connectionId) ?? 0;
    if (generation > currentGeneration) {
      // Fence before teardown. Check again after close: a newer disconnect or
      // reconnect may arrive while this request is waiting for the old child.
      await this.close(connectionId, generation);
      return this.get(connectionId, input, generation);
    }
    const fingerprint = fingerprintOf(input);
    const { env: _env, ...launchConfiguration } = objectValue(input);
    const launchFingerprint = fingerprintOf(launchConfiguration);
    const existing = this.clients.get(connectionId);
    if (existing?.fingerprint === fingerprint) {
      if (existing.state === "error") throw new Error(existing.error);
      return existing.connected;
    }
    // Host-managed access tokens rotate in the child's environment. Replace a
    // ready process when only its environment changes, but never interrupt an
    // in-progress login or let a stale launch definition replace a newer one.
    if (existing?.state === "ready" && existing.launchFingerprint === launchFingerprint) {
      await this.close(connectionId);
      return this.get(connectionId, input, generation);
    }
    if (existing) throw new Error("MCP configuration changed; reconnect to apply it");
    const client = new Client({ name: "openteam-computer", version: "0.0.0" }, { jsonSchemaValidator: toolOutputValidator });
    const managed: ManagedStdioClient = {
      fingerprint,
      launchFingerprint,
      client,
      state: "starting",
      tools: [],
      abort: new AbortController(),
      connected: undefined!,
    };
    // Publish before package resolution or MCP initialization: every caller
    // shares this process, including callers whose HTTP request times out.
    this.clients.set(connectionId, managed);
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (managed.state === "ready") await this.refreshTools(managed).catch(() => {});
    });
    managed.connected = this.start(connectionId, managed, input);
    void managed.connected.catch(() => {});
    return managed.connected;
  }

  private async start(connectionId: string, managed: ManagedStdioClient, input: unknown) {
    const diagnostics = new McpDiagnostics();
    try {
      const configuration = normalized(await this.packages.resolve(input));
      managed.abort.signal.throwIfAborted();
      const runtimeEnvironment = await this.runtimes.resolve(
        objectValue(input).runtimeAssets as PluginRuntimeAsset[] | undefined,
        managed.abort.signal
      );
      managed.abort.signal.throwIfAborted();
      configuration.env = { ...configuration.env, ...runtimeEnvironment };
      if (objectValue(input).persistentState === true) {
        const stateDirectory = this.accountStateDirectory(connectionId);
        managed.statePreparation = this.prepareAccountState(stateDirectory, this.legacyAccountStateDirectory(connectionId));
        await managed.statePreparation;
        configuration.env.OPENTEAM_PLUGIN_STATE_DIR = stateDirectory;
      }
      managed.abort.signal.throwIfAborted();
      const { client } = managed;
      const transport = new StdioClientTransport({
        command: configuration.command,
        args: configuration.args,
        env: scopedProcessEnvironment(process.env, configuration.env),
        cwd: configuration.cwd,
        stderr: "pipe",
      });
      const redactor = new SecretRedactor(Object.values(configuration.env ?? {}).filter(value => value.length >= 4));
      const consumeStderr = (text: string) => {
        diagnostics.write(text);
        const message = text.trim();
        if (message) console.error(`[stdio-mcp:${connectionId}] ${message.slice(0, 2_000)}`);
      };
      transport.stderr?.on("data", (chunk) => consumeStderr(redactor.write(Buffer.from(chunk)).toString()));
      transport.stderr?.on("end", () => {
        consumeStderr(redactor.end().toString());
        diagnostics.end();
        if (managed.state === "error" && diagnostics.authenticationError)
          managed.error = diagnostics.authenticationError;
      });
      client.onclose = () => {
        if (managed.state === "ready") {
          managed.state = "error";
          managed.error = diagnostics.authenticationError ?? "MCP process exited. Reconnect to try again.";
        }
      };
      await client.connect(transport, {
        timeout: this.startupTimeoutMs,
        signal: managed.abort.signal,
      });
      await this.refreshTools(managed);
      managed.abort.signal.throwIfAborted();
      managed.state = "ready";
      return managed;
    } catch (error) {
      managed.state = "error";
      // Keep a failed entry until explicit reconnect. Discovery/calls must not
      // turn an expired login or broken executable into an automatic retry loop.
      managed.error = "MCP startup or sign-in failed. Reconnect to try again.";
      await managed.client.close().catch(() => undefined);
      if (diagnostics.authenticationError) {
        managed.error = diagnostics.authenticationError;
        throw new Error(managed.error, { cause: error });
      }
      throw error;
    }
  }

  private async refreshTools(managed: ManagedStdioClient): Promise<unknown[]> {
    if (managed.discovery) return managed.discovery;
    const options = { timeout: 30_000, signal: managed.abort.signal };
    const pending = discoverAllTools((cursor) => repairedToolsPage(
      () => managed.client.listTools({ cursor }, options),
      () => managed.client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, ResultSchema, options),
      (tool) => { const parsed = ToolSchema.safeParse(tool); return parsed.success ? parsed.data : undefined; },
      (name) => console.warn(`[stdio-mcp] Left out an MCP tool whose definition is invalid: ${name}`)
    ));
    managed.discovery = pending;
    try {
      return (managed.tools = await pending);
    } finally {
      if (managed.discovery === pending) managed.discovery = undefined;
    }
  }
}

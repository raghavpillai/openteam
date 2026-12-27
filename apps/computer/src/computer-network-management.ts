import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { execFile } from "node:child_process";

/** Runs only inside the marked relay worker. Docker service discovery must
 * remain available before the API server exists and before any exit lease.
 * Resolve through the underlay DNS, bypassing /etc/hosts and application DoH. */
export function startManagementDiscovery(
  serverUrl: string,
  ready: () => void,
  options: {
    intervalMs?: number;
    helper?: string;
    /** DNS servers to ask instead of the system's (tests). */
    servers?: string[];
    resolve?: (hostname: string) => Promise<string[]>;
    apply?: (addresses: string[]) => Promise<void>;
  } = {}
) {
  const hostname = new URL(serverUrl).hostname.replace(/^\[|\]$/g, "");
  let resolver: Resolver | undefined;
  const controller = new AbortController();
  let stopped = false,
    pending = false,
    started = false,
    previous = "";
  const resolve =
    options.resolve ??
    (async (host: string) => {
      if (isIP(host)) return [host];
      // A resolver remembers each answer for as long as the DNS server says it is valid,
      // and Docker's DNS says 600 seconds for a container name. One shared resolver kept a
      // recreated server's old address for up to ten minutes, with the whole computer
      // offline. A new resolver has nothing remembered, so every lookup asks the server.
      const lookup = new Resolver({ timeout: 1000, tries: 1 });
      if (options.servers) lookup.setServers(options.servers);
      resolver = lookup;
      try {
        const results = await Promise.allSettled([lookup.resolve4(host), lookup.resolve6(host)]);
        return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
      } finally {
        if (resolver === lookup) resolver = undefined;
      }
    });
  const apply =
    options.apply ??
    ((addresses: string[]) =>
      new Promise<void>((yes, no) => {
        execFile(
          "/usr/bin/python3",
          [
            "-I",
            "-S",
            options.helper ?? "/usr/lib/openteam/bin/openteam-computer-network.py",
            "--management",
            serverUrl,
            JSON.stringify(addresses),
          ],
          { timeout: 3000, signal: controller.signal, env: { PATH: process.env.PATH } },
          (error) => (error ? no(new Error("Management route unavailable")) : yes())
        );
      }));
  const refresh = async () => {
    if (stopped || pending) return;
    pending = true;
    try {
      const addresses = [...new Set(await resolve(hostname))]
        .filter((address) => isIP(address))
        .sort();
      if (stopped || !addresses.length) return;
      const key = addresses.join(",");
      if (key !== previous) {
        await apply(addresses);
        if (stopped) return;
        previous = key;
      }
      if (!started) {
        started = true;
        ready();
      }
    } catch {
      // Boot stays blocked until discovery succeeds. Transient DNS failures
      // preserve the last working management route and retry independently.
    } finally {
      pending = false;
    }
  };
  const timer = setInterval(() => void refresh(), options.intervalMs ?? 2000);
  timer.unref();
  void refresh();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      resolver?.cancel();
    },
  };
}

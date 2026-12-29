import ipaddr from "ipaddr.js";
import { lookup } from "node:dns/promises";

export function isPublicAddress(value: string): boolean {
  try {
    return ipaddr.process(value).range() === "unicast";
  } catch {
    return false;
  }
}

/**
 * The addresses of a host that a request may go to. A public site that also publishes a private
 * or link-local address stays reachable: nothing ever connects to an address dropped here.
 */
export function publicAddresses<T extends { address: string }>(addresses: readonly T[]): T[] {
  const reachable = addresses.filter((entry) => isPublicAddress(entry.address));
  if (!reachable.length) throw new Error("Private and local network destinations are not allowed");
  return reachable;
}

export function publicWebUrl(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("WebFetch requires an unauthenticated HTTP(S) URL");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // The reference's wording for literal local and private hosts.
  const display = url.port ? `${url.hostname.toLowerCase()}:${url.port}` : url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || (ipaddr.isValid(host) && ipaddr.process(host).range() === "loopback"))
    throw new Error(`Cannot fetch from localhost (${display}) because this tool runs from an isolated server.`);
  if (ipaddr.isValid(host) && !isPublicAddress(host))
    throw new Error(`Cannot fetch from private IP (${display}) because this tool runs from an isolated server.`);
  if (!host || host.endsWith(".local"))
    throw new Error("Private and local network destinations are not allowed");
  return url;
}

export async function validatePublicWebUrl(value: string, signal?: AbortSignal): Promise<URL> {
  signal?.throwIfAborted();
  const url = publicWebUrl(value);
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
  signal?.throwIfAborted();
  // The provider fetches from its own network, so this only keeps internal names from leaving.
  publicAddresses(addresses);
  return url;
}

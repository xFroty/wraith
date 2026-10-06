import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { AgentError } from "../../errors";

/**
 * Where `web_fetch` will not go: this machine and the networks behind it (§7.4).
 *
 * Not a network boundary — while bash is allowed the model has curl, and a name
 * can resolve differently a moment later. It stops the ordinary case: a page or
 * a redirect pointing a fetch at a router or a metadata service.
 */

/** Every address a host name has. Injected so tests never ask a resolver. */
export type HostLookup = (hostname: string) => Promise<readonly string[]>;

export const systemLookup: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true })).map((entry) => entry.address);

const local = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  local.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  // Both carry an IPv4 address inside, which may be any of the ones above.
  ["64:ff9b::", 96],
  ["2002::", 16],
] as const) {
  local.addSubnet(network, prefix, "ipv6");
}

/** Whether an address literal is this machine or a private network. */
export function isLocalAddress(address: string): boolean {
  const family = isIP(address);
  // The list answers for `::ffff:10.0.0.1` from its IPv4 rules.
  return family === 0 ? false : local.check(address, family === 6 ? "ipv6" : "ipv4");
}

const HINT = "web_fetch only reaches public addresses — for a local server use bash with curl.";

function refuse(url: URL, why: string): AgentError {
  return new AgentError("tool/failed", `${why} ${HINT}`, { details: { url: url.href } });
}

/** Throws unless every address the URL's host has is a public one. */
export async function assertPublicHost(url: URL, lookup: HostLookup = systemLookup): Promise<void> {
  // The URL parser has already turned `0x7f.1` and `2130706433` into dotted form.
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

  if (isIP(host) !== 0) {
    if (isLocalAddress(host)) throw refuse(url, `${host} is a local or private address.`);
    return;
  }

  if (host === "localhost" || host.endsWith(".localhost") || !host.includes(".")) {
    throw refuse(url, `"${host}" is a name on this machine or its network.`);
  }

  let addresses: readonly string[];
  try {
    addresses = await lookup(host);
  } catch (cause) {
    // Unresolved means unchecked, so it is refused rather than tried.
    throw new AgentError("tool/failed", `"${host}" could not be resolved.`, {
      cause,
      details: { url: url.href },
    });
  }

  if (addresses.length === 0) {
    throw new AgentError("tool/failed", `"${host}" could not be resolved.`, {
      details: { url: url.href },
    });
  }

  const inside = addresses.find(isLocalAddress);
  if (inside !== undefined) {
    throw refuse(url, `"${host}" resolves to ${inside}, a local or private address.`);
  }
}

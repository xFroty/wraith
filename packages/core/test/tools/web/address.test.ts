import { describe, expect, test } from "bun:test";
import { assertPublicHost, isLocalAddress } from "../../../src/tools/web/address";

/** L1 — §7.4: which addresses `web_fetch` refuses, with no resolver and no network. */

const publicLookup = async (): Promise<string[]> => ["203.0.113.10"];

async function refusal(address: string, lookup = publicLookup): Promise<string> {
  try {
    await assertPublicHost(new URL(address), lookup);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("isLocalAddress", () => {
  test.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    // An IPv4 address in IPv6 clothes is still that address.
    "::ffff:10.0.0.1",
    "::ffff:127.0.0.1",
  ])("%s is local", (address) => {
    expect(isLocalAddress(address)).toBe(true);
  });

  test.each(["93.184.216.34", "172.32.0.1", "8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8"])(
    "%s is public",
    (address) => {
      expect(isLocalAddress(address)).toBe(false);
    },
  );
});

describe("assertPublicHost", () => {
  test("a public name passes", async () => {
    expect(await refusal("https://docs.test/guide")).toBe("");
  });

  test.each(["https://localhost:3000/", "https://api.localhost/", "https://intranet/wiki"])(
    "%s is a name on this machine or its network",
    async (address) => {
      expect(await refusal(address)).toContain("this machine or its network");
    },
  );

  /** The URL parser normalises these before anything here sees them. */
  test.each(["https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://[::1]/"])(
    "%s is a local address however it is written",
    async (address) => {
      expect(await refusal(address)).toContain("local or private address");
    },
  );

  test("a public name that resolves inward is refused, and says where it leads", async () => {
    const message = await refusal("https://rebind.test/", async () => ["203.0.113.10", "10.0.0.5"]);
    expect(message).toContain('"rebind.test" resolves to 10.0.0.5');
  });

  test("a name that cannot be resolved is refused, not tried", async () => {
    const failing = async (): Promise<string[]> => {
      throw new Error("ENOTFOUND");
    };
    expect(await refusal("https://nowhere.test/", failing)).toContain("could not be resolved");
    expect(await refusal("https://empty.test/", async () => [])).toContain("could not be resolved");
  });

  test("the refusal says what to use instead", async () => {
    expect(await refusal("https://localhost/")).toContain("use bash with curl");
  });

  test("an address literal is never looked up", async () => {
    let asked = 0;
    await assertPublicHost(new URL("https://93.184.216.34/"), async () => {
      asked += 1;
      return [];
    });
    expect(asked).toBe(0);
  });
});

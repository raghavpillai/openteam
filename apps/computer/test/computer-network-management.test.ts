import { expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { startManagementDiscovery } from "../src/computer-network-management";

test("management discovery boots without a server, starts once available, and refreshes changed IPs", async () => {
  let addresses: string[] = [],
    starts = 0,
    fail = false;
  const applied: string[][] = [];
  const watch = startManagementDiscovery(
    "http://future-server:8787",
    () => {
      starts++;
    },
    {
      intervalMs: 5,
      resolve: async () => {
        if (fail) throw new Error("DNS unavailable");
        return addresses;
      },
      apply: async (value) => {
        applied.push(value);
      },
    }
  );
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(5);
    expect(check()).toBe(true);
  };
  try {
    await Bun.sleep(15);
    expect(starts).toBe(0);
    expect(applied).toEqual([]);
    addresses = ["10.0.0.2"];
    await until(() => starts === 1);
    fail = true;
    await Bun.sleep(15);
    expect(applied).toEqual([["10.0.0.2"]]);
    fail = false;
    addresses = ["10.0.0.3", "10.0.0.3", "invalid"];
    await until(() => applied.length === 2);
    expect(applied[1]).toEqual(["10.0.0.3"]);
    expect(starts).toBe(1);
  } finally {
    watch.stop();
  }
});

test("failed route publication cannot start the relay, and shutdown discards late DNS", async () => {
  let starts = 0,
    apply = 0,
    release!: (addresses: string[]) => void;
  const watch = startManagementDiscovery(
    "http://future-server:8787",
    () => {
      starts++;
    },
    {
      intervalMs: 5,
      resolve: async () => ["10.0.0.2"],
      apply: async () => {
        apply++;
        throw new Error("Kernel update failed");
      },
    }
  );
  await Bun.sleep(25);
  watch.stop();
  expect(apply).toBeGreaterThan(0);
  expect(starts).toBe(0);
  const late = startManagementDiscovery(
    "http://future-server:8787",
    () => {
      starts++;
    },
    {
      intervalMs: 5,
      resolve: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      apply: async () => {
        apply++;
      },
    }
  );
  late.stop();
  const before = apply;
  release(["10.0.0.9"]);
  await Bun.sleep(5);
  expect(starts).toBe(0);
  expect(apply).toBe(before);
});

test("a changed server address replaces one the DNS server said to keep for ten minutes", async () => {
  // Docker's DNS answers container names with a 600 second lifetime, as here.
  let address = [10, 0, 0, 2],
    queries = 0;
  const dns = createSocket("udp4");
  dns.on("message", (query, peer) => {
    queries++;
    let end = 12;
    while (query[end]) end += query[end]! + 1;
    end += 5;
    const ipv4 = query.readUInt16BE(end - 4) === 1;
    const header = Buffer.from(query.subarray(0, 12));
    header.writeUInt16BE(0x8180, 2);
    header.writeUInt16BE(ipv4 ? 1 : 0, 6);
    header.writeUInt32BE(0, 8);
    const answer = ipv4 ? [0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0x02, 0x58, 0, 4, ...address] : [];
    dns.send(Buffer.concat([header, query.subarray(12, end), Buffer.from(answer)]), peer.port, peer.address);
  });
  await new Promise<void>((resolve) => dns.bind(0, "127.0.0.1", resolve));
  const applied: string[][] = [];
  const watch = startManagementDiscovery("http://future-server:8787", () => {}, {
    intervalMs: 5,
    servers: [`127.0.0.1:${dns.address().port}`],
    apply: async (value) => {
      applied.push(value);
    },
  });
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
    expect(check()).toBe(true);
  };
  try {
    await until(() => applied.length === 1);
    expect(applied).toEqual([["10.0.0.2"]]);
    const before = queries;
    address = [10, 0, 0, 3];
    await until(() => applied.length === 2);
    expect(applied[1]).toEqual(["10.0.0.3"]);
    expect(queries).toBeGreaterThan(before);
  } finally {
    watch.stop();
    dns.close();
  }
});

import { describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDotHome } from "../test-helpers/with-dot-home.ts";
import { saveAccounts } from "./accounts-store.ts";
import {
  findChainName,
  getRpcMethodsPath,
  loadConfig,
  resolveChain,
  saveConfig,
  saveRpcMethods,
  writeFileAtomic,
} from "./store.ts";
import type { Config } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";

const config: Config = {
  chains: {
    polkadot: { rpc: "wss://rpc.polkadot.io" },
    kusama: { rpc: "wss://kusama-rpc.polkadot.io" },
  },
};

describe("resolveChain", () => {
  test("throws with helpful error when no chain flag is provided", () => {
    expect(() => resolveChain(config, undefined)).toThrow(
      /No chain specified.*--chain.*polkadot, kusama/s,
    );
  });

  test("returns the flagged chain when flag is provided", () => {
    const result = resolveChain(config, "kusama");
    expect(result).toEqual({
      name: "kusama",
      chain: { rpc: "wss://kusama-rpc.polkadot.io" },
    });
  });

  test("throws with descriptive error naming the config root for unknown chain name", () => {
    expect(() => resolveChain(config, "westend")).toThrow(
      /Unknown chain "westend" in .+\. Available chains: polkadot, kusama/,
    );
  });

  test("resolves chain name case-insensitively", () => {
    const result = resolveChain(config, "Polkadot");
    expect(result).toEqual({
      name: "polkadot",
      chain: { rpc: "wss://rpc.polkadot.io" },
    });
  });

  test("resolves chain name with all-caps", () => {
    const result = resolveChain(config, "KUSAMA");
    expect(result).toEqual({
      name: "kusama",
      chain: { rpc: "wss://kusama-rpc.polkadot.io" },
    });
  });
});

describe("findChainName", () => {
  test("returns exact match when casing matches", () => {
    expect(findChainName(config, "polkadot")).toBe("polkadot");
  });

  test("returns config key for case-insensitive match", () => {
    expect(findChainName(config, "Polkadot")).toBe("polkadot");
    expect(findChainName(config, "KUSAMA")).toBe("kusama");
  });

  test("returns undefined for unknown chain", () => {
    expect(findChainName(config, "westend")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// loadConfig merge logic (inline simulation — the same spread pattern used in loadConfig)
// ---------------------------------------------------------------------------

describe("loadConfig merge behavior", () => {
  function simulateMerge(saved: Config): Config {
    const chains: Record<string, import("./types.ts").ChainConfig> = {};
    for (const [name, defaultConfig] of Object.entries(DEFAULT_CONFIG.chains)) {
      chains[name] = saved.chains[name]
        ? { ...defaultConfig, ...saved.chains[name] }
        : defaultConfig;
    }
    for (const [name, config] of Object.entries(saved.chains)) {
      if (!(name in DEFAULT_CONFIG.chains)) {
        chains[name] = config;
      }
    }
    return { chains };
  }

  test("saved config with only custom chains still includes all built-in chains", () => {
    const saved: Config = {
      chains: { "my-chain": { rpc: "wss://my-chain.example" } },
    };
    const merged = simulateMerge(saved);
    for (const name of Object.keys(DEFAULT_CONFIG.chains)) {
      expect(merged.chains[name]).toBeDefined();
    }
    expect(merged.chains["my-chain"]).toEqual({ rpc: "wss://my-chain.example" });
  });

  test("saved config overrides for built-in chain are preserved", () => {
    const saved: Config = {
      chains: { polkadot: { rpc: "wss://my-custom-rpc.example" } },
    };
    const merged = simulateMerge(saved);
    expect(merged.chains.polkadot!.rpc).toBe("wss://my-custom-rpc.example");
    // Other built-in chains still present
    expect(merged.chains.paseo).toBeDefined();
  });

  test("empty saved chains still gets all built-in chains", () => {
    const saved: Config = { chains: {} };
    const merged = simulateMerge(saved);
    expect(Object.keys(merged.chains)).toEqual(Object.keys(DEFAULT_CONFIG.chains));
  });

  test("merge silently drops legacy defaultChain field on saved config", () => {
    const saved = { defaultChain: "kusama", chains: {} } as unknown as Config;
    const merged = simulateMerge(saved);
    expect("defaultChain" in merged).toBe(false);
  });

  test("saved config with custom RPC for built-in chain preserves default topology", () => {
    const saved: Config = {
      chains: { "polkadot-asset-hub": { rpc: "wss://my-custom-asset-hub.example" } },
    };
    const merged = simulateMerge(saved);
    expect(merged.chains["polkadot-asset-hub"]!.rpc).toBe("wss://my-custom-asset-hub.example");
    expect(merged.chains["polkadot-asset-hub"]!.relay).toBe("polkadot");
    expect(merged.chains["polkadot-asset-hub"]!.parachainId).toBe(1000);
  });

  test("user-added chain with relay and parachainId is preserved", () => {
    const saved: Config = {
      chains: {
        "my-para": { rpc: "wss://my-para.example", relay: "polkadot", parachainId: 2000 },
      },
    };
    const merged = simulateMerge(saved);
    expect(merged.chains["my-para"]).toEqual({
      rpc: "wss://my-para.example",
      relay: "polkadot",
      parachainId: 2000,
    });
  });

  test("all built-in parachains have relay and parachainId in defaults", () => {
    const parachains = [
      ["polkadot-asset-hub", "polkadot", 1000],
      ["polkadot-bridge-hub", "polkadot", 1002],
      ["polkadot-collectives", "polkadot", 1001],
      ["polkadot-coretime", "polkadot", 1005],
      ["polkadot-people", "polkadot", 1004],
      ["polkadot-bulletin", "polkadot", 1010],
      ["paseo-asset-hub", "paseo", 1000],
      ["paseo-people", "paseo", 1004],
      ["paseo-bulletin", "paseo", 1010],
    ] as const;
    for (const [name, relay, parachainId] of parachains) {
      const chain = DEFAULT_CONFIG.chains[name];
      expect(chain).toBeDefined();
      expect(chain!.relay).toBe(relay);
      expect(chain!.parachainId).toBe(parachainId);
    }
  });

  test("relay chains have no relay or parachainId in defaults", () => {
    expect(DEFAULT_CONFIG.chains.polkadot!.relay).toBeUndefined();
    expect(DEFAULT_CONFIG.chains.polkadot!.parachainId).toBeUndefined();
    expect(DEFAULT_CONFIG.chains.paseo!.relay).toBeUndefined();
    expect(DEFAULT_CONFIG.chains.paseo!.parachainId).toBeUndefined();
  });

  test("user override of topology on built-in parachain takes precedence", () => {
    const saved: Config = {
      chains: {
        "polkadot-asset-hub": {
          rpc: "wss://custom.example",
          relay: "custom-relay",
          parachainId: 9999,
        },
      },
    };
    const merged = simulateMerge(saved);
    expect(merged.chains["polkadot-asset-hub"]!.relay).toBe("custom-relay");
    expect(merged.chains["polkadot-asset-hub"]!.parachainId).toBe(9999);
    expect(merged.chains["polkadot-asset-hub"]!.rpc).toBe("wss://custom.example");
  });
});

// DOT_HOME env var behavior is exercised end-to-end by every subprocess
// test via the runCli fixture (src/commands/__fixtures__/run-cli.ts), which
// sets DOT_HOME to a per-test tmpdir. Unserialized in-process mutation of
// process.env.DOT_HOME races against other tests under `bun test
// --concurrent`, so the tests below that need a config dir go through
// withDotHome, which serializes them within this file.
//
// A dedicated subprocess-based DOT_HOME test lives in
// src/config/dot-home.test.ts.

// ---------------------------------------------------------------------------
// Atomic writes. Several `dot` processes may share one config dir (e.g. a
// script running commands in parallel on a fresh install), so a reader must
// never see a file half-written by another process.
// ---------------------------------------------------------------------------

describe("writeFileAtomic", () => {
  async function tmp(): Promise<string> {
    return await mkdtemp(join(tmpdir(), "dot-atomic-"));
  }

  test("replaces the file instead of truncating it in place", async () => {
    const dir = await tmp();
    try {
      const path = join(dir, "config.json");
      await writeFile(path, "old");
      const before = await stat(path);
      await writeFileAtomic(path, "new");
      // A new inode means the old content was never truncated: a reader that
      // opened the old file keeps reading it whole.
      expect((await stat(path)).ino).not.toBe(before.ino);
      expect(await readFile(path, "utf-8")).toBe("new");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("concurrent writers to the same path do not collide on the temp file", async () => {
    const dir = await tmp();
    try {
      const path = join(dir, "config.json");
      const payloads = Array.from({ length: 20 }, (_, i) => `payload-${i}`);
      await Promise.all(payloads.map((p) => writeFileAtomic(path, p)));
      expect(payloads).toContain(await readFile(path, "utf-8"));
      expect(await readdir(dir)).toEqual(["config.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a failed rename leaves no temp file behind", async () => {
    const dir = await tmp();
    try {
      // Renaming a file onto a non-empty directory fails after the temp file
      // has been written.
      const path = join(dir, "target");
      await mkdir(join(path, "child"), { recursive: true });
      await expect(writeFileAtomic(path, "data")).rejects.toThrow();
      expect(await readdir(dir)).toEqual(["target"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("keeps the permissions of the file it replaces", async () => {
    const dir = await tmp();
    try {
      const path = join(dir, "accounts.json");
      await writeFile(path, "old");
      await chmod(path, 0o600);
      await writeFileAtomic(path, "new");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses to replace a read-only file and leaves it untouched", async () => {
    const dir = await tmp();
    try {
      const path = join(dir, "config.json");
      await writeFile(path, "old");
      await chmod(path, 0o444);
      await expect(writeFileAtomic(path, "new")).rejects.toThrow();
      expect(await readFile(path, "utf-8")).toBe("old");
      expect(await readdir(dir)).toEqual(["config.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("writes through a symlink instead of replacing it", async () => {
    const dir = await tmp();
    try {
      const real = join(dir, "real.json");
      const link = join(dir, "config.json");
      await writeFile(real, "old");
      await symlink(real, link);
      await writeFileAtomic(link, "new");
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(real, "utf-8")).toBe("new");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("config and accounts writes are atomic", () => {
  test("saveConfig replaces config.json instead of rewriting it in place", async () => {
    const home = await mkdtemp(join(tmpdir(), "dot-atomic-home-"));
    try {
      await withDotHome(home, async () => {
        await loadConfig(); // seeds config.json on first run
        const before = await stat(join(home, "config.json"));
        await saveConfig(DEFAULT_CONFIG);
        expect((await stat(join(home, "config.json"))).ino).not.toBe(before.ino);
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  // Same-process only: the torn read between separate `dot` processes cannot
  // be provoked from one event loop. This covers the first-run seed path.
  test("parallel loadConfig calls on a fresh config dir seed it without leftovers", async () => {
    const home = await mkdtemp(join(tmpdir(), "dot-atomic-home-"));
    try {
      await withDotHome(home, async () => {
        const configs = await Promise.all(Array.from({ length: 20 }, () => loadConfig()));
        for (const c of configs)
          expect(Object.keys(c.chains)).toEqual(Object.keys(DEFAULT_CONFIG.chains));
        expect(await readdir(home)).toEqual(["config.json"]);
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("saveRpcMethods replaces the cache file instead of rewriting it in place", async () => {
    const home = await mkdtemp(join(tmpdir(), "dot-atomic-home-"));
    try {
      await withDotHome(home, async () => {
        await saveRpcMethods("polkadot", ["system_health"], 1);
        const before = await stat(getRpcMethodsPath("polkadot"));
        await saveRpcMethods("polkadot", ["system_health"], 1);
        expect((await stat(getRpcMethodsPath("polkadot"))).ino).not.toBe(before.ino);
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("saveAccounts replaces accounts.json instead of rewriting it in place", async () => {
    const home = await mkdtemp(join(tmpdir(), "dot-atomic-home-"));
    try {
      await withDotHome(home, async () => {
        await saveAccounts({ accounts: [] });
        const before = await stat(join(home, "accounts.json"));
        await saveAccounts({ accounts: [] });
        expect((await stat(join(home, "accounts.json"))).ino).not.toBe(before.ino);
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

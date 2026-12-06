import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { capabilitiesFromTable, memoryCredentialStore } from "@wraith-ai/core";
import { openaiCodex } from "@wraith-ai/core/providers/openai-codex";
import { openrouter } from "@wraith-ai/core/providers/openrouter";
import { BUNDLED_TABLES } from "../../src/providers/catalog-view";
import { bundledTable } from "../../src/snapshot/table";

/**
 * The bundled tables are written by the build, so a checkout holds empty
 * stubs and no window can be read from them here; `scripts/check-packages.ts`
 * reads one from a real build. What a checkout can check is the wiring: each
 * table a built-in type reads has a stub, the snapshot carries it, and the
 * type's constructor imports it. A JSON import is static, so these are lists;
 * this keeps them from drifting from the views.
 */

const src = resolve(import.meta.dir, "..", "..", "src");

describe("the bundled tables", () => {
  test("are the tables the built-in types read", () => {
    expect(BUNDLED_TABLES).toEqual({ openrouter: "openrouter", "openai-codex": "openai" });
  });

  for (const [type, table] of Object.entries(BUNDLED_TABLES)) {
    test(`${type}: a committed stub, carried by the snapshot, read by the constructor`, () => {
      expect(existsSync(join(src, "snapshot", "tables", `${table}.json`))).toBe(true);
      expect(readFileSync(join(src, "snapshot", "index.ts"), "utf8")).toContain(`"./tables/${table}.json"`);
      expect(readFileSync(join(src, "providers", `${type}.ts`), "utf8")).toContain(
        `"../snapshot/tables/${table}.json"`,
      );
    });
  }

  test("a table is a catalog for the table's own name only", () => {
    const capabilities = bundledTable("openrouter", { "vendor/big": { contextLimit: 200_000 } });
    expect(capabilities.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
    expect(capabilities.lookup("openai", "vendor/big")).toBeNull();
  });
});

describe("a constructor given a catalog", () => {
  test("reads that catalog, not its bundled table", () => {
    const capabilities = capabilitiesFromTable({ openrouter: { "vendor/big": { contextLimit: 64_000 } } });
    expect(openrouter({ apiKey: "k", capabilities }).model("vendor/big").contextLimit).toBe(64_000);
  });

  test("Codex reads the openai table, and the backend's window wins over it", () => {
    const capabilities = capabilitiesFromTable({ openai: { "gpt-5.5": { contextLimit: 1_000_000 } } });
    const model = openaiCodex({
      credentials: memoryCredentialStore({}),
      capabilities,
    }).model("gpt-5.5");
    expect(model.info).not.toBeNull();
    expect(model.contextLimit).toBe(272_000);
  });
});

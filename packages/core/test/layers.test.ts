import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/**
 * L0 — architectural guard (ARCHITECTURE.md §4, §10).
 *
 * These rules decide the price of every future migration, so they are enforced
 * by the test suite instead of being left to discipline.
 */

const repoRoot = resolve(import.meta.dir, "..", "..", "..");

function walk(dir: string): string[] {
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      found.push(...walk(full));
    } else if (/\.tsx?$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/** Comment stripping is heuristic on purpose: this is a guard, not a compiler. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function posix(path: string): string {
  return path.split(sep).join("/");
}

interface Rule {
  name: string;
  roots: string[];
  pattern: RegExp;
  exempt?: (relativePath: string) => boolean;
}

/** Everything in the core that a non-Node host cannot run (§4). */
const NODE_ONLY = [
  "packages/core/src/tools/",
  "packages/core/src/config/",
  "packages/core/src/session/file-store.ts",
];

const rules: Rule[] = [
  {
    name: "AI SDK is confined to agent/ and providers/",
    roots: ["packages/core/src"],
    pattern: /(?:from|import)\s*\(?\s*["'](?:ai|@ai-sdk\/[^"']+|@openrouter\/[^"']+)["']/,
    exempt: (path) =>
      path.startsWith("packages/core/src/agent/") ||
      path.startsWith("packages/core/src/providers/"),
  },
  {
    name: "packages/* stay runtime-portable (no Bun.* — §1.7)",
    roots: ["packages/core/src", "packages/ui-kit/src", "packages/testing/src"],
    pattern: /\bBun\s*\./,
  },
  {
    name: "core does not talk to a terminal",
    roots: ["packages/core/src"],
    pattern: /\bconsole\s*\.|process\s*\.\s*exit\s*\(/,
  },
  {
    name: "process.env is read only by the config loader",
    roots: ["packages/core/src"],
    pattern: /process\s*\.\s*env\b/,
    exempt: (path) => path === "packages/core/src/config/load.ts",
  },
  {
    name: "packages/* do not depend on a UI framework",
    roots: ["packages/core/src", "packages/ui-kit/src", "packages/testing/src"],
    pattern: /(?:from|import)\s*\(?\s*["'](?:react|react\/[^"']+|ink|ink\/[^"']+)["']/,
  },
  {
    // The filesystem and the process table are the two APIs a non-Node host
    // (an Edge runtime, a browser worker) does not have. The list below is
    // exactly what a portable build drops, which is what makes that split a
    // package.json change one day instead of an archaeology project (§5.10).
    name: "the filesystem and child processes stay on the allowed list",
    roots: ["packages/core/src"],
    pattern: /(?:from|import)\s*\(?\s*["']node:(?:fs|fs\/promises|child_process)["']/,
    exempt: (path) => NODE_ONLY.some((allowed) => path.startsWith(allowed)),
  },
  {
    // The rule above says where the disk may be touched; this one says the
    // touching must not spread. Only the barrel may name a Node-only module,
    // so nothing on a portable import path drags one in.
    name: "portable modules do not import the Node-only ones",
    roots: ["packages/core/src"],
    pattern: /(?:from|import)\s*\(?\s*["'][^"']*(?:file-store|tools\/bin)["']/,
    exempt: (path) =>
      path === "packages/core/src/index.ts" ||
      NODE_ONLY.some((allowed) => path.startsWith(allowed)),
  },
];

describe("L0 architectural guard", () => {
  for (const rule of rules) {
    test(rule.name, () => {
      const violations: string[] = [];

      for (const root of rule.roots) {
        for (const file of walk(join(repoRoot, root))) {
          const relativePath = posix(relative(repoRoot, file));
          if (rule.exempt?.(relativePath)) continue;
          if (rule.pattern.test(stripComments(readFileSync(file, "utf8")))) {
            violations.push(relativePath);
          }
        }
      }

      expect(violations).toEqual([]);
    });
  }

  test("guard actually scans files", () => {
    const scanned = rules.flatMap((rule) =>
      rule.roots.flatMap((root) => walk(join(repoRoot, root))),
    );
    expect(scanned.length).toBeGreaterThan(0);
  });
});

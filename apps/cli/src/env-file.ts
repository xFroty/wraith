import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether a `.env` inside the project declares a variable — the name only.
 *
 * This is not a `.env` parser and must never become one: filling `process.env`
 * belongs to the runtime (§5.14), and Bun has already done it by the time this
 * runs. The question here is a different one, and it cannot be answered from
 * `process.env` because a variable looks identical whether it came from the
 * shell or from a file: **is this key sitting inside the workspace the agent
 * reads without asking?**
 *
 * A compiled binary autoloads `.env` from the working directory (§11), which
 * makes the answer easy to miss precisely when it matters most. So we look for
 * the name, we report it, and we never read the value.
 */

const ENV_FILE_NAME = ".env";

export function dotenvDeclares(projectRoot: string, variable: string): boolean {
  let contents: string;
  try {
    contents = readFileSync(join(projectRoot, ENV_FILE_NAME), "utf8");
  } catch {
    return false;
  }

  // Anchored per line so a variable named inside someone's value or comment
  // does not count. `export` is accepted because plenty of .env files carry it.
  const declaration = new RegExp(
    `^[ \\t]*(?:export[ \\t]+)?${variable.replace(/[^A-Za-z0-9_]/g, "\\$&")}[ \\t]*=`,
    "m",
  );
  return declaration.test(contents);
}

export function dotenvPath(projectRoot: string): string {
  return join(projectRoot, ENV_FILE_NAME);
}

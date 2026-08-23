/**
 * One glob engine, shared by permission rules and the `glob` tool.
 *
 * Sharing matters more than the few lines it saves: a rule saying `src/**` and
 * a search saying `src/**` have to mean the same thing, or a user who tested
 * their permission rules with a search gets a nasty surprise.
 *
 * Paths are matched in posix form — callers normalise before asking.
 *
 * Supported: `*` (within one segment), `**` (across segments), `?`, `[abc]`,
 * `[!abc]` and `{a,b}` alternation. Matching is case-sensitive on every
 * platform, so a rule behaves the same wherever it is written.
 *
 * Two modes, because not every glob describes a path: in `"flat"` mode `/` is
 * an ordinary character, which is what a command rule like `rm *` needs — it
 * has to cover `rm -rf /`, and under path semantics it would not.
 */

export type GlobMode = "path" | "flat";

const REGEX_SPECIALS = new Set([
  ".",
  "+",
  "(",
  ")",
  "|",
  "^",
  "$",
  "\\",
  "/",
  "=",
  "!",
  "<",
  ">",
  ":",
  "-",
  "#",
]);

function escapeLiteral(char: string): string {
  return REGEX_SPECIALS.has(char) ? `\\${char}` : char;
}

const cache = new Map<string, RegExp>();

export function globToRegExp(pattern: string, mode: GlobMode = "path"): RegExp {
  const key = `${mode}:${pattern}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const anyRun = mode === "path" ? "[^/]*" : ".*";
  const anyChar = mode === "path" ? "[^/]" : ".";

  let source = "";
  let index = 0;
  let braceDepth = 0;

  while (index < pattern.length) {
    const char = pattern[index] as string;

    if (char === "*") {
      let stars = 0;
      while (pattern[index] === "*") {
        stars += 1;
        index += 1;
      }

      if (stars === 1 || mode === "flat") {
        source += anyRun;
        continue;
      }

      // `**/` swallows the separator too, so `a/**/b` still matches `a/b`.
      if (pattern[index] === "/") {
        index += 1;
        source += "(?:[^/]*/)*";
      } else {
        source += ".*";
      }
      continue;
    }

    if (char === "?") {
      source += anyChar;
      index += 1;
      continue;
    }

    if (char === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close === -1) {
        source += "\\[";
        index += 1;
        continue;
      }
      const body = pattern.slice(index + 1, close);
      const negated = body.startsWith("!") || body.startsWith("^");
      source += `[${negated ? "^" : ""}${body.slice(negated ? 1 : 0).replace(/\\/g, "\\\\")}]`;
      index = close + 1;
      continue;
    }

    if (char === "{") {
      braceDepth += 1;
      source += "(?:";
      index += 1;
      continue;
    }

    if (char === "}" && braceDepth > 0) {
      braceDepth -= 1;
      source += ")";
      index += 1;
      continue;
    }

    if (char === "," && braceDepth > 0) {
      source += "|";
      index += 1;
      continue;
    }

    source += escapeLiteral(char);
    index += 1;
  }

  // An unbalanced `{` would produce an invalid expression; close what is open.
  source += ")".repeat(braceDepth);

  const expression = new RegExp(`^${source}$`);
  cache.set(key, expression);
  return expression;
}

export function matchGlob(pattern: string, value: string, mode: GlobMode = "path"): boolean {
  return globToRegExp(pattern, mode).test(value);
}

/**
 * Directory pruning for a recursive walk: can anything below `dir` still match?
 *
 * Without this a search for `src/**` reads every node_modules on the disk. It
 * answers optimistically — a false positive only costs a wasted descent.
 */
export function couldMatchInside(pattern: string, dir: string): boolean {
  if (dir === "") return true;
  if (pattern.includes("**")) {
    const prefix = pattern.slice(0, pattern.indexOf("**"));
    if (prefix === "") return true;
    return matchPrefix(prefix, dir);
  }
  return matchPrefix(pattern, dir);
}

/** True when `dir` is consistent with the leading segments of the pattern. */
function matchPrefix(pattern: string, dir: string): boolean {
  const patternSegments = pattern.split("/").filter((segment) => segment !== "");
  const dirSegments = dir.split("/").filter((segment) => segment !== "");

  for (const [index, segment] of dirSegments.entries()) {
    const expected = patternSegments[index];
    if (expected === undefined) return true;
    if (!matchGlob(expected, segment)) return false;
  }
  return true;
}

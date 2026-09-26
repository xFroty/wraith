/**
 * Taking a shell command apart far enough to judge it.
 *
 * A permission rule that matches the whole command line is not a permission
 * rule, it is a suggestion: `git *` would cover `git status; rm -rf src`. Every
 * agent that has shipped a shell allowlist has learned this the same way, so
 * the published bypasses are the specification here:
 *
 *   chaining          git status && rm -rf src
 *   piping            git log | rm -rf src
 *   substitution      ls $(rm -rf src)          — the inner command runs first
 *   variables         URL=http://evil && curl $URL
 *   redirection       echo x > ~/.bashrc
 *   wrappers          watch rm -rf src, xargs rm, sh -c '…', find . -delete
 *
 * Two rules follow from that list. **Each segment is judged on its own**, and
 * **whatever cannot be judged from the text is not allowed on a rule** — it
 * goes to the human instead. Guessing is how allowlists become theatre.
 *
 * This is not a shell parser and will never be one. It is quote-aware enough to
 * split correctly and suspicious enough to fail closed.
 */

/** Commands whose whole purpose is to run another command. */
const WRAPPERS = new Set([
  "bash",
  "busybox",
  "command",
  "dash",
  "doas",
  "env",
  "eval",
  "exec",
  "flock",
  "ionice",
  "nice",
  "nohup",
  "setsid",
  "sh",
  "ssh",
  "sudo",
  "time",
  "timeout",
  "watch",
  "xargs",
  "zsh",
]);

/** `find` is only a wrapper when asked to be one. */
const FIND_ACTIONS = ["-exec", "-execdir", "-ok", "-okdir", "-delete"];

export interface CommandAnalysis {
  /** Each independently executed command on the line. */
  segments: string[];
  /**
   * Why the line cannot be judged from its text alone. Any concern caps a
   * rule-derived `allow` at `ask` — it never turns an `allow` into a `deny`,
   * and it never overrides a mode the user chose deliberately.
   */
  concerns: string[];
}

export function analyzeCommand(command: string): CommandAnalysis {
  const segments: string[] = [];
  const concerns = new Set<string>();

  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  const push = (): void => {
    const trimmed = current.trim();
    if (trimmed !== "") segments.push(trimmed);
    current = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] as string;
    const next = command[index + 1];

    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      current += char;
      escaped = true;
      continue;
    }

    if (quote !== null) {
      // Single quotes suppress expansion; double quotes do not, so `$(…)`
      // inside them is still a live command.
      if (quote === '"') noteExpansions(char, next, concerns);
      current += char;
      if (char === quote) quote = null;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }

    noteExpansions(char, next, concerns);

    // The `&` of `2>&1` or `<&3` belongs to the redirection; read as a
    // separator it cut `bun test 2>&1` in two, and no rule matched the "1".
    if ((char === ">" || char === "<") && next === "&") {
      // `>&2` points a descriptor at another one; `>&file` writes the file.
      const target = command[index + 2];
      const duplicates = target !== undefined && /[0-9-]/.test(target);
      if (char === ">" && !duplicates && !discards(command, index + 2)) {
        concerns.add("output redirection");
      }
      current += char + next;
      index += 1;
      continue;
    }

    if (char === ">") {
      // `>>` appends and `>|` overrides noclobber; the bar is not a pipe.
      const operator = next === ">" || next === "|" ? char + next : char;
      if (!discards(command, index + operator.length)) concerns.add("output redirection");
      current += operator;
      index += operator.length - 1;
      continue;
    }

    // `&>file` and `&>>file` send both streams to a file; the `>` decides which.
    if (char === "&" && next === ">") {
      current += char;
      continue;
    }

    if (char === "\n") {
      push();
      continue;
    }

    if (char === ";") {
      push();
      continue;
    }

    if (char === "&" || char === "|") {
      push();
      // Swallow the second character of &&, ||, |& so it does not start a segment.
      if (next === "&" || next === "|") index += 1;
      continue;
    }

    current += char;
  }

  push();

  if (quote !== null) concerns.add("unbalanced quoting");

  for (const segment of segments) {
    const words = tokenize(segment);
    const head = words[0];
    if (head === undefined) continue;

    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      concerns.add("environment assignment");
      continue;
    }
    if (WRAPPERS.has(basename(head))) {
      concerns.add(`${basename(head)} runs another command`);
      continue;
    }
    if (basename(head) === "find" && words.some((word) => FIND_ACTIONS.includes(word))) {
      concerns.add("find runs another command");
    }
  }

  return { segments, concerns: [...concerns] };
}

/**
 * Whether the redirection starting at `from` writes to `/dev/null`, which is no
 * file at all. Models put `2>/dev/null` on half their commands, and treating it
 * as a write made every one of them a question. Only the bare word counts: a
 * quoted or longer target is still judged as the file it may be.
 */
function discards(command: string, from: number): boolean {
  let index = from;
  while (command[index] === " " || command[index] === "\t") index += 1;
  let word = "";
  for (; index < command.length; index += 1) {
    const char = command[index] as string;
    if (/[\s;&|<>()]/.test(char)) break;
    word += char;
  }
  return word === "/dev/null";
}

function noteExpansions(char: string, next: string | undefined, concerns: Set<string>): void {
  if (char === "`") {
    concerns.add("command substitution");
    return;
  }
  if (char === "<" && next === "(") {
    concerns.add("process substitution");
    return;
  }
  if (char !== "$" || next === undefined) return;
  if (next === "(") {
    concerns.add("command substitution");
    return;
  }
  if (/[A-Za-z_{]/.test(next)) concerns.add("variable expansion");
}

/** Whitespace split that keeps quoted runs together and drops the quotes. */
function tokenize(segment: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (const char of segment) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current !== "") words.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current !== "") words.push(current);
  return words;
}

/** `/usr/bin/sudo` is still sudo. */
function basename(word: string): string {
  const parts = word.split(/[/\\]/);
  return parts[parts.length - 1] ?? word;
}

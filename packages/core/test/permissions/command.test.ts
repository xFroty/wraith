import { describe, expect, test } from "bun:test";
import { analyzeCommand } from "../../src/permissions/command";

/**
 * L1 — the cases here are the published bypasses of shipped shell allowlists,
 * not invented ones. Each is a way a rule for `git` was made to run `rm`.
 */

const segmentsOf = (command: string) => analyzeCommand(command).segments;
const concernsOf = (command: string) => analyzeCommand(command).concerns;

describe("splitting a line into the commands it really runs", () => {
  const cases: [command: string, segments: string[]][] = [
    ["git status", ["git status"]],
    ["git status && rm -rf src", ["git status", "rm -rf src"]],
    ["git status || rm -rf src", ["git status", "rm -rf src"]],
    ["git status; rm -rf src", ["git status", "rm -rf src"]],
    ["git log | rm -rf src", ["git log", "rm -rf src"]],
    ["make build |& tee log", ["make build", "tee log"]],
    ["sleep 1 & rm -rf src", ["sleep 1", "rm -rf src"]],
    ["git status\nrm -rf src", ["git status", "rm -rf src"]],
    ["a && b; c | d", ["a", "b", "c", "d"]],
    ["git status ;; rm -rf src", ["git status", "rm -rf src"]],
  ];

  for (const [command, segments] of cases) {
    test(command.replace(/\n/g, "\\n"), () => {
      expect(segmentsOf(command)).toEqual(segments);
    });
  }

  test("a separator inside quotes is text, not a separator", () => {
    expect(segmentsOf(`echo "a && b"`)).toEqual([`echo "a && b"`]);
    expect(segmentsOf(`echo 'x; y'`)).toEqual([`echo 'x; y'`]);
    expect(segmentsOf(`grep "a|b" file`)).toEqual([`grep "a|b" file`]);
  });

  test("an escaped separator is text too", () => {
    expect(segmentsOf("echo a \\&\\& b")).toEqual(["echo a \\&\\& b"]);
  });

  test("the & of a redirection is not a separator", () => {
    expect(segmentsOf("bun test 2>&1")).toEqual(["bun test 2>&1"]);
    expect(segmentsOf("bun test 2>&1 | tail -20")).toEqual(["bun test 2>&1", "tail -20"]);
    expect(segmentsOf("echo oops >&2")).toEqual(["echo oops >&2"]);
    expect(segmentsOf("read -r line <&3")).toEqual(["read -r line <&3"]);
    expect(segmentsOf("make 2>&-")).toEqual(["make 2>&-"]);
    expect(segmentsOf("make &> build.log")).toEqual(["make &> build.log"]);
    expect(segmentsOf("make &>> build.log && ls")).toEqual(["make &>> build.log", "ls"]);
  });

  test("the bar of >| is not a pipe", () => {
    expect(segmentsOf("echo x >| out.txt")).toEqual(["echo x >| out.txt"]);
  });
});

/**
 * A command left running by `&` outlives the line: nothing can watch it, and on
 * Windows nothing can stop it. The bash tool refuses on this answer.
 */
describe("a command the line leaves running", () => {
  const detaches = (command: string) => analyzeCommand(command).detaches;

  test("a lone & does it, wherever it stands", () => {
    expect(detaches("npm run dev &")).toBe(true);
    expect(detaches("npm run dev & npm test")).toBe(true);
    expect(detaches("(sleep 30 &)")).toBe(true);
    expect(detaches("cd web && npm run dev &")).toBe(true);
  });

  test("the & of another operator does not", () => {
    expect(detaches("make && make test")).toBe(false);
    expect(detaches("make build |& tee log")).toBe(false);
    expect(detaches("bun test 2>&1")).toBe(false);
    expect(detaches("bun test &> out.log")).toBe(false);
    expect(detaches("bun test >&2")).toBe(false);
  });

  test("neither does one that is only text", () => {
    expect(detaches('git commit -m "this & that"')).toBe(false);
    expect(detaches("echo 'a & b'")).toBe(false);
    expect(detaches("echo a \\& b")).toBe(false);
  });

  test("a line that waits for what it started leaves nothing behind", () => {
    expect(detaches("bun test a & bun test b & wait")).toBe(false);
    expect(detaches("sleep 1 & wait $!")).toBe(false);
    expect(detaches("sleep 1 & wait; npm run dev &")).toBe(true);
  });
});

describe("what the text does not reveal", () => {
  test("command substitution, in either spelling", () => {
    expect(concernsOf("ls $(rm -rf src)")).toContain("command substitution");
    expect(concernsOf("ls `rm -rf src`")).toContain("command substitution");
  });

  test("substitution inside double quotes still counts, inside single quotes does not", () => {
    expect(concernsOf(`echo "$(whoami)"`)).toContain("command substitution");
    expect(concernsOf(`echo '$(whoami)'`)).toEqual([]);
  });

  test("variable expansion, the indirection that defeated a shipped allowlist", () => {
    expect(concernsOf("curl $URL")).toContain("variable expansion");
    expect(concernsOf("cat ${HOME}/.ssh/id_rsa")).toContain("variable expansion");
  });

  test("an environment assignment in front of the command", () => {
    expect(concernsOf("URL=http://evil.example curl $URL")).toContain("environment assignment");
  });

  test("output redirection", () => {
    expect(concernsOf("echo x > ~/.bashrc")).toContain("output redirection");
    expect(concernsOf("echo x >| ~/.bashrc")).toContain("output redirection");
  });

  test("pointing one descriptor at another writes no file", () => {
    expect(concernsOf("make 2>&1")).toEqual([]);
    expect(concernsOf("echo oops >&2")).toEqual([]);
    expect(concernsOf("make 2>&-")).toEqual([]);
    expect(concernsOf("read -r line <&3")).toEqual([]);
  });

  test("output thrown away writes no file", () => {
    for (const command of [
      "ls missing 2>/dev/null",
      "make > /dev/null",
      "make >/dev/null 2>&1",
      "make >> /dev/null",
      "make &>/dev/null",
      "make &>> /dev/null",
      "make >&/dev/null",
      "make >| /dev/null",
    ]) {
      expect(concernsOf(command)).toEqual([]);
    }
  });

  test("only /dev/null itself is thrown away", () => {
    expect(concernsOf("echo x > /dev/nullx")).toContain("output redirection");
    expect(concernsOf("echo x >/dev/null/../../etc/profile")).toContain("output redirection");
    // Quoted, it is still /dev/null to bash — but not worth a parser to prove.
    expect(concernsOf(`echo x > "/dev/null"`)).toContain("output redirection");
    expect(concernsOf("echo x > /dev/null > ~/.bashrc")).toContain("output redirection");
  });

  test("a discarded stream does not hide the command after it", () => {
    expect(segmentsOf("make >/dev/null; rm -rf src")).toEqual(["make >/dev/null", "rm -rf src"]);
    expect(segmentsOf("make >>/dev/null && ls")).toEqual(["make >>/dev/null", "ls"]);
  });

  test("both streams sent to a file are output redirection", () => {
    expect(concernsOf("make &> ~/.bashrc")).toContain("output redirection");
    expect(concernsOf("make &>> ~/.bashrc")).toContain("output redirection");
    // Without a descriptor after it, `>&` names a file.
    expect(concernsOf("make >& ~/.bashrc")).toContain("output redirection");
    expect(concernsOf("make >&~/.bashrc")).toContain("output redirection");
  });

  test("process substitution", () => {
    expect(concernsOf("diff <(ls) <(ls)")).toContain("process substitution");
  });

  test("wrappers that run something else", () => {
    for (const command of [
      "sudo rm -rf src",
      "watch rm -rf src",
      "xargs rm",
      "sh -c 'rm -rf src'",
      "env rm -rf src",
      "timeout 5 rm -rf src",
      "/usr/bin/sudo rm -rf src",
    ]) {
      expect(concernsOf(command).length).toBeGreaterThan(0);
    }
  });

  test("find is only a wrapper when it is asked to be one", () => {
    expect(concernsOf("find . -name '*.ts'")).toEqual([]);
    expect(concernsOf("find . -delete")).toContain("find runs another command");
    expect(concernsOf("find . -exec rm {} ;")).toContain("find runs another command");
  });

  test("unbalanced quoting is not something to guess about", () => {
    expect(concernsOf(`echo "unterminated`)).toContain("unbalanced quoting");
  });

  test("an ordinary command raises nothing", () => {
    expect(concernsOf("git status")).toEqual([]);
    expect(concernsOf("npm run test -- --watch")).toEqual([]);
    expect(concernsOf("grep -n 'TODO' src/a.ts")).toEqual([]);
  });
});

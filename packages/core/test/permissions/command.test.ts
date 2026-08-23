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
    expect(concernsOf("make 2>&1")).toEqual([]);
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

/**
 * Ink front end (milestone M7).
 *
 * This module must never start rendering as a side effect of being imported:
 * `wraith run` loads the CLI only, and pulling React into that path would slow
 * down every non-interactive invocation (§4).
 *
 * What is here now is the milestone's step 0 — the spike that answers whether
 * Ink survives `bun build --compile --bytecode` and whether the alternate
 * screen behaves inside the compiled binary (§13, risk 7). It renders, takes a
 * key, and leaves. The real front end grows in its place.
 */
import { Box, Text, render, useApp, useInput, useStdout } from "ink";

export interface TuiDeps {
  /** Workspace root the agent acts in. */
  cwd: string;
  /** Which frame to draw (§8.3.2). Fullscreen is the default mode. */
  mode: "fullscreen" | "classic";
  /** Reported by the CLI, which is the only side that knows it. */
  version: string;
}

function Spike({ cwd, mode, version }: TuiDeps) {
  const { exit } = useApp();
  const { stdout } = useStdout();

  useInput((input, key) => {
    if (input === "q" || key.escape || key.return) exit();
  });

  // Bun sets this only in a compiled binary, so it answers "am I the binary or
  // the sources" without guessing from `import.meta.dir` — which lies in an
  // imported module (§M6, lesson 2).
  const packaged = Bun.embeddedFiles.length > 0;

  return (
    <Box flexDirection="column" padding={1} borderStyle="round">
      <Text bold>wraith {version} — TUI spike</Text>
      <Box height={1} />
      <Text>
        frame <Text color="cyan">{mode}</Text>
        {"   "}
        running from <Text color="cyan">{packaged ? "binary" : "sources"}</Text>
      </Text>
      <Text>
        terminal{" "}
        <Text color="cyan">
          {stdout.columns}×{stdout.rows}
        </Text>
        {"   "}
        platform <Text color="cyan">{process.platform}</Text>
      </Text>
      <Text dimColor>{cwd}</Text>
      <Box height={1} />
      <Text dimColor>
        Raw-mode input is live: press <Text bold>q</Text>, <Text bold>Esc</Text> or{" "}
        <Text bold>Enter</Text> to leave. The screen you came from must come back intact.
      </Text>
    </Box>
  );
}

export async function startTui(deps: TuiDeps): Promise<number> {
  const instance = render(<Spike {...deps} />, {
    alternateScreen: deps.mode === "fullscreen",
  });
  await instance.waitUntilExit();
  return 0;
}

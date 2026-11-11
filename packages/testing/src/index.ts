/**
 * Fixtures shared across test suites: scripted models, event collectors and
 * deterministic clocks. Tests build them from here, never by reaching into
 * another package's internals.
 */

export {
  scriptedAnswers,
  scriptedModel,
  scriptedSummary,
  type ScriptedAnswer,
  type ScriptedModel,
  type ScriptedRequest,
  type ScriptedStep,
  type ScriptedSummaryOptions,
  type ScriptedToolCall,
} from "./mock-model";

export { testModel } from "./test-model";

export { collect, eventsOfType, type Collected } from "./collect";

export {
  fakeTerminal,
  plainText,
  type FakeTerminal,
  type FakeTerminalOptions,
} from "./fake-tty";

export { screenOf, type Screen, type ScreenOptions } from "./screen";

export { fixedClock, sequentialIds } from "./determinism";

export { stubToolRunner, type StubToolOptions, type StubToolRunner } from "./stub-tools";

export { makeTempDir, posixPath, type TempDir } from "./tmp-dir";

export { toolContext, type ToolContextOptions } from "./tool-context";

export { jpegBytes, pngAttachment, pngBytes } from "./images";

export {
  sessionBackendContract,
  type SessionBackendCheck,
  type SessionBackendHarness,
} from "./session-backend-contract";

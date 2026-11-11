import { describe, expect, test } from "bun:test";
import { createInbox } from "../../src/agent/inbox";
import { hostMessage, userMessage } from "../../src/agent/messages";

/**
 * L1 — the queue between the outside world and the loop.
 */

const note = (text: string) => ({ type: "message" as const, message: hostMessage(text) });

describe("createInbox", () => {
  test("hands over what waits in the order it came, and forgets it", () => {
    const inbox = createInbox();
    inbox.push(note("first"));
    inbox.push(note("second"));

    expect(inbox.take()).toEqual([note("first"), note("second")]);
    expect(inbox.take()).toEqual([]);
  });

  test("only a record pushed with the flag is worth a run, and taking it settles that", () => {
    const inbox = createInbox();
    expect(inbox.wakes()).toBe(false);

    inbox.push(note("quiet"));
    expect(inbox.wakes()).toBe(false);

    inbox.push(note("loud"), { wake: true });
    expect(inbox.wakes()).toBe(true);

    // Everything goes, not just what asked for the run.
    expect(inbox.take()).toHaveLength(2);
    expect(inbox.wakes()).toBe(false);
  });

  test("a line the user typed is a user message, and always worth a run", () => {
    const inbox = createInbox();
    inbox.send("skip the e2e tests");

    expect(inbox.wakes()).toBe(true);
    expect(inbox.take()).toEqual([{ type: "message", message: userMessage("skip the e2e tests") }]);
  });

  test("what was typed can be taken back, and nothing else goes with it", () => {
    const inbox = createInbox();
    inbox.send("skip the e2e tests");
    inbox.push(note("task k3f9qa finished"), { wake: true });
    inbox.send("and lint it");

    expect(inbox.recall()).toEqual([
      { text: "skip the e2e tests", attachments: [] },
      { text: "and lint it", attachments: [] },
    ]);
    // The notice is still there, and still worth a run.
    expect(inbox.wakes()).toBe(true);
    expect(inbox.take()).toEqual([note("task k3f9qa finished")]);
  });

  test("a line the loop already took does not come back", () => {
    const inbox = createInbox();
    inbox.send("too late");
    inbox.take();

    expect(inbox.recall()).toEqual([]);
  });

  test("a listener hears every push until it leaves", () => {
    const inbox = createInbox();
    let heard = 0;
    const leave = inbox.subscribe(() => {
      heard += 1;
    });

    inbox.push(note("one"));
    inbox.send("two");
    expect(heard).toBe(2);

    leave();
    inbox.push(note("three"));
    expect(heard).toBe(2);
  });
});

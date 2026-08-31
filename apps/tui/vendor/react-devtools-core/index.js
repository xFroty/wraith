/**
 * A stand-in for the real `react-devtools-core`, which we deliberately do not
 * ship.
 *
 * Ink imports it from `build/devtools.js`, and reaches that file only from a
 * branch guarded by `process.env['DEV'] === 'true'` — a branch we never take.
 * The bundler still walks the edge, though, so the package has to resolve to
 * *something* or `bun build --compile` fails on a dependency nobody installed.
 *
 * The two alternatives were worse. Installing the real package puts a devtools
 * websocket client inside a binary that must never open a socket. Passing
 * `--external react-devtools-core` builds, but the resulting binary dies at
 * startup on every invocation, `wraith --version` included — measured on Bun
 * 1.4.0, not assumed. `--define process.env.DEV="false"` does not help either:
 * Ink reads it as `process.env['DEV']`, and the bracket form is not folded, so
 * resolution happens before the branch can be eliminated.
 *
 * Nothing here is ever called. If something does call it, the shape below fails
 * loudly rather than pretending devtools are attached.
 */

function unavailable() {
  throw new Error(
    "react-devtools-core is stubbed out in this build (apps/tui/vendor). " +
      "Ink's devtools branch is not shipped.",
  );
}

export default { connectToDevTools: unavailable, connectWithCustomMessagingProtocol: unavailable };
export { unavailable as connectToDevTools };

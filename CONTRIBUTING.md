# Contributing

Thanks for looking. Wraith is a side project kept by one person, so a few ground rules keep it
manageable.

## Open an issue before a big change

Small fixes are welcome as pull requests straight away: a bug with a test that shows it, a typo,
a missing example.

Anything larger starts as an issue: a new feature, a change to a public API, anything that
reshapes `@wraith-ai/core`. The core is kept small and readable on purpose, and right now I am
not looking for changes that turn the project around. If you see something that could be
better, describe it in an issue: what is wrong, where in the code, and what you would do. I will
read it and decide.

In general I prefer issues to pull requests. Writing a pull request is quick now; reviewing one
properly is not, and the review is the part only I can do. A clear issue lets me fix it in a
way that fits the rest of the code, often faster than I could check someone else's version.

## Setting up

```bash
bun install
bun test
bun run typecheck
bun run wraith --help    # the CLI from source
```

`AGENTS.md` describes how the code is laid out and the rules it follows, and
`docs/internals/` explains the decisions behind it. Both are written for people as much as for
coding agents; read the page for the area you are changing.

## A pull request

- One change per pull request.
- The full `bun test` and `bun run typecheck` pass, not a subset.
- A bug fix comes with a test that fails without the fix.
- Run what you changed: the CLI, `wraith tools call`, the TUI. Tests alone have missed things here.
- Tests never touch the network or call a paid model.
- Commit title: one plain sentence saying what changed. The body says why.

Code written with an AI assistant is fine; you are still the one who checked it.

## Licence

By contributing you agree that your contribution is released under the [MIT licence](./LICENSE).

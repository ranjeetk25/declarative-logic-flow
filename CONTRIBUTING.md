# Contributing to `declarative-logic-flow`

Thank you for contributing! This project uses **Bun** (`>=1.4.0`) and **Biome** for formatting/linting.

## Local Setup & Verification

```sh
bun install
bun run typecheck   # tsgo --noEmit && tsgo -p tsconfig.core.json --noEmit
bun run lint        # biome check src tests
bun test            # Bun test suite
bun run build       # tsup + studio browser bundle
bun run verify:pack # build + publint + attw --pack
```

> **Note on `src/core/`:** Core files must remain zero-DOM and zero-Node (`tsconfig.core.json` and Biome overrides enforce no Node built-ins and no `window`/`document`/`process`/`Buffer`).

## Changesets & Releases

If your PR changes runtime behavior, types, or exports, add a changeset before opening the PR:

```sh
bun run changeset
```

Commit the generated `.changeset/*.md` file with your PR. Docs-only, test-only, or internal CI changes do not require a changeset.

## Pull Request Checklist

1. Run `bun run typecheck && bun run lint && bun test && bun run build`.
2. Add or update unit tests under `tests/` for new logic, operators, or bug fixes.
3. Keep `README.md` and JSDoc comments aligned with exported symbols.

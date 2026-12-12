# Contributing

## From the clone to the first `check`

Bun 1.4.0 is required.

```bash
bun install --frozen-lockfile
bun run check
```

## Map

`docs/architecture.md` has the design and the review guide; `SPEC.md` the behavior; `docs/adr/` why it is so;
`AGENTS.md` where each change goes.

## A change

1. A test that fails first.
2. The smallest change that makes it pass.
3. `bun run check`.
4. `CHANGELOG.md`, when users notice.

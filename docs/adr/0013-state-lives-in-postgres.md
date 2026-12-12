# State lives in PostgreSQL

Status: accepted (2026-12-07)

The 1.0 suite keeps all persistent state in PostgreSQL 17, in one instance shared by the modules with one database and
one role each. OmniPatrol reads its URL from `PATROL_OMNIPATROL_DATABASE_URL` in its secrets file, written by the deploy's
`db provision`; any PostgreSQL 17 works, so a module runs alone.

SQL is written by hand through Bun's `SQL`, with no ORM. Each module applies one numbered `0001_init.sql` through the
shared `database` contract: `schema_migrations`, an advisory lock, one transaction per file, no reverse migration. The
convention fixes `snake_case`, plural tables, `id` as the primary key (`bigint identity`, or `text` for a contract key),
`timestamptz` instants, `boolean`, `jsonb`, and `text` with a `check` for enumerations.

This supersedes the earlier single-file decision: one install no longer implies one file. The bridge stays the only writer of the
rules, but concurrency now comes from transactions and row locks instead of a file lock, and a read-only role replaces a
read-only file handle. Backup is `pg_dump` by the deploy, not a copy of a file.

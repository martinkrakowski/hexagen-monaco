# @hexagen/ontology

Turns a domain ontology into a Drizzle `schema.ts`, Zod `contracts.ts` and
Postgres row-level security policies (`rls.sql`).

[`__tests__/fixtures/example`](./__tests__/fixtures/example) is a small workspace: a
manifest with an `ontology` key, the ontology source and the generated files.
After changing the source or a generator, rebuild and run from the repository
root:

```sh
node packages/sync/dist/cli.js ontology generate --root packages/ontology/__tests__/fixtures/example
```

## What the database enforces for a link

A linked row always belongs to the same tenant. For each cardinality:

- `one_to_one`: `<to>_id` on the `from` table. No two rows of a tenant link to
  the same row. Not every row has to be linked to (every `from` row must have a
  link), except for a link of an entity to itself or two such links in opposite
  directions.
- `many_to_one`: `<to>_id` on the `from` table. Any number of rows link to the
  same row.
- `one_to_many`: `<from>_id` on the `to` table. Each row there links to one
  `from` row.
- `many_to_many`: a link table that holds each pair once per tenant.

A link column is `NOT NULL`, except while a migration that added it to an
existing table has left it to be filled. So rows whose links form a closed
circle must be inserted in one statement.

A database that already has a `one_to_one` link gets no unique index from a
migration. A newly generated `verify.ts` refuses it until the index is there.
Resolve the rows that share a target, then run `hexagen ontology push`, or
create the index with the name `schema.ts` gives it.

## Using the policies

The policies read two settings, `app.tenant_id` and `app.role`. The application
must set both inside each transaction, with `SET LOCAL` or its parameterised
form, so that the values end with the transaction and never stay on a pooled
connection:

```sql
BEGIN;
SELECT set_config('app.tenant_id', $1, true), set_config('app.role', $2, true);
-- queries
COMMIT;
```

Take both values from the authenticated session, not from request input.

The database user the application connects as must not own the tables, must not
be a superuser and must not have `BYPASSRLS`.

The generated policies allow reads only: an ordinary user's inserts are refused,
and its updates and deletes change no rows.

## Reading SQL table definitions

`parseSqlDdl` reads `CREATE TABLE` statements and returns the schema snapshot
with a list of what the snapshot cannot hold, counted per table and kind.
`parseSqlDdlToSchemaSnapshot` uses the same parser and refuses such input. No
command calls either yet.

- **Read:** column names and types (with length, precision and array brackets),
  single-column and composite primary keys, single-column foreign keys
  (`REFERENCES u` without a column means the primary key of `u`), quoted names,
  `IF NOT EXISTS`, `DEFAULT` (dropped), schema prefixes (dropped).
- **Left out and listed:** `NOT NULL`, `NULL`, `UNIQUE`, `CHECK`, referential
  actions and deferral, identity and computed columns, collations, `UNLOGGED`
  and storage options, composite foreign keys, a key whose target column is
  unknown, and any table or column name that does not match
  `[A-Za-z][A-Za-z0-9_]{0,62}`. One such column name leaves out its whole table.
- **Refused:** other statements, `LIKE`, `EXCLUDE`, `INHERITS`, `PARTITION OF`,
  `AS SELECT`, temporary tables and unknown words.

Names are compared as written, with no case folding: `t` and `T` are two tables,
and `"t"` is the same table as `t`.

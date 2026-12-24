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

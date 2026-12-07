# @metabolism/db

PostgreSQL schema for metabolism, as plain-SQL [dbmate](https://github.com/amacneil/dbmate)
migrations, plus Kysely types generated from the live schema.

```sh
export DATABASE_URL='postgres://metabolism:metabolism@localhost:5432/metabolism_dev?sslmode=disable'
pnpm db:up                                # apply migrations
pnpm --filter @metabolism/db run codegen  # regenerate src/types.ts after changing the schema
pnpm db:new add_something                 # new migration file
```

`date` columns are returned as `YYYY-MM-DD` strings and `numeric` columns as
strings: the server installs `pg` type parsers to that effect (see `apps/server/src/db.ts`).

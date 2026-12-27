---
name: API or backend
about: Services with a database and other programs that depend on them
group: Software
---
# API or backend

Language and framework: <for example Python 3.13 with FastAPI>. Database: <for example PostgreSQL 17>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<install>`
- Start for development: `<start>`
- Test: `<test>`
- Style and types: `<lint and type check>`
- New migration: `<create migration>`; apply it to the test database: `<migrate>`

## Interfaces
- Other programs depend on the existing addresses, fields and status codes. Add, don't rename or remove; if something must go, ask first.
- Check every input at the edge: type, length, range. Answer a wrong input with a 4xx status and one clear sentence, never with a stack trace.
- Check permissions on the server for each request and each record, not only that somebody is logged in.
- Lists have a limit and pages. Calls to other services have a timeout and a plan for when they fail.
- An operation that may be sent twice must not do its work twice.

## Data
- Change tables only through migrations, forwards in small steps that the running version survives. Never edit a migration that has been applied elsewhere.
- Queries always use parameters, never text put together from input.
- Several writes that belong together are one transaction.
- Work on the test database only. Never connect to live data.

## Logs
- Log what happened, for which request, and how long it took. Never log passwords, tokens or personal data.

## Tests
- For each endpoint: the normal case, wrong input, no permission, not found.
- Tests bring their own data and do not depend on each other's order.

## Limits
- Ask first: new dependencies, migrations that delete or rewrite data, changes to login or permissions, breaking changes.
- Never: commit keys, print secrets, switch off a security check to make something work.

## Done means
Tests and checks pass, the migration ran on an empty and on a filled test database, the API description is up to date, and the report lists every change that other programs can notice.

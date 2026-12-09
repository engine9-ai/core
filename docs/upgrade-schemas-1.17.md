# Upgrading to @engine9/schemas 1.17

Works with `@engine9/core` as it is. Run the usual three steps for every
database: install, deploy, `e9core upgrade` (or the server's MCP `plugin`
`upgrade`). The general process is in [upgrading.md](upgrading.md).

## What changes

A segment tracked from a remote platform is `build_type` `remote`, and two
columns on `segment` say what the standard flows load for it:

| Column | The flow that reads it | What it loads |
| --- | --- | --- |
| `load_counts` | the counts flow | the remote count of people, into `reported_people` |
| `load_people` | the people flow | who is in the segment |

Both can be on. A segment with neither stays, and no flow loads it.

`build_type` is one of `list`, `definition`, `scheduled_definition`,
`remote`, `manual`. `remote_count` is retired: it is `remote` with
`load_counts` on.

## The upgrade: `segment_remote_load`

| Row before | Row after |
| --- | --- |
| `remote` | `remote`, `load_people` on (what `auto_remote` loaded) |
| `remote_count` | `remote`, `load_counts` on |
| `search` / `scheduled_search` with a definition | `definition` / `scheduled_definition` |
| `search` / `scheduled_search` without one, with a `remote_segment_id` | `remote`, no flags |
| `search` / `scheduled_search` without either | `list` |
| `''` or null, with a definition | `definition` |
| `''` or null, without one | `list` |

Older MySQL databases declare `build_type` as
`enum('list','search','scheduled_search','remote_count','remote','manual')`.
A reinstall never changes a column's type, so `definition` segments saved
there were stored as `''`. On MySQL the upgrade widens the enum, moves the
rows, then narrows it to the five current values. SQLite and D1 store the
column as text: only the rows move.

`remote` rows that were not `remote_count` get no `load_counts`. Which
remote segments are counted is in each account's counts flow; moving those
flows to the flags sets it (`segment` MCP `track` with `load_counts`).

Run the dry run first and read `moves`:

```bash
npx e9core upgrade --url https://www.example.com --dry-run
```

## What a site changes

| Where | Find | Change to |
| --- | --- | --- |
| `package.json` | `@engine9/schemas` 1.15.x | `^1.17.0` |
| Code that writes segments | `build_type: 'remote_count'` | `build_type: 'remote'`, `load_counts: true` |
| Code that selects remote segments | `build_type = 'remote_count'` | `build_type = 'remote' and load_counts = 1` |
| Code that selects people segments | `build_type = 'remote'` | `build_type = 'remote' and load_people = 1` |

# Errors and Exit Codes

Every failure has an exit code, a code name, a retry verdict and a next command. This page lists
them and shows what `--json` prints when a command fails.

## Exit Codes

| Code | Meaning                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| `0`  | OK. The command finished.                                                                                          |
| `1`  | The check could not run. A network call failed, a tool was missing, or a step broke.                               |
| `2`  | Bad input: a malformed flag, a missing required value or an unknown mode.                                          |
| `3`  | The check ran and found something: blockers, a credential in a dump, drift, or an operation that is still running. |

A CI step can read the exit code instead of grepping the output. Treat `3` as a result to review
and `1` as a run that did not finish.

## The Error Object

Under `--json`, a failed command prints one object to stdout, so the output parses whether the
command worked or not:

```json
{ "ok": false, "error": { "code": "probe", "message": "...", "retryable": true, "next": null } }
```

| Field       | Meaning                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`      | A fixed name from the table below. Match on this in scripts.                                                                                                                                      |
| `message`   | A sentence for people. The wording can change between releases.                                                                                                                                   |
| `retryable` | Whether running the same command later could succeed with nothing else changed. This is about the operation, not the network. A 503 from a site that is still warming is retryable. A 401 is not. |
| `next`      | The command to run next, or `null`. It is always a command, never advice.                                                                                                                         |

A dashboard command that fails under `--json` puts the operation or health report inside the
object as `report`.

## Unexpected Errors

drangler does not print stack traces by default. An error that drangler did not raise itself shows as
`internal`, with its message and a line that says to re-run with `--verbose`. Verbose mode prints
every subprocess and request on stderr, so it also shows where the failure came from.

## Error Codes

| Code                     | Exit | Retryable | Next command                                  |
| ------------------------ | ---- | --------- | --------------------------------------------- |
| `usage`                  | 2    | no        |                                               |
| `repair-refused`         | 2    | no        |                                               |
| `checkpoint-mismatch`    | 2    | no        |                                               |
| `checkpoint-unreadable`  | 2    | no        |                                               |
| `internal`               | 1    | no        |                                               |
| `probe`                  | 1    | yes       |                                               |
| `transport`              | 1    | yes       |                                               |
| `convert`                | 1    | no        | `drangler migrate convert --skip-unsupported` |
| `workspace`              | 1    | no        | `drangler build`                              |
| `auth`                   | 1    | no        | `wrangler login`                              |
| `backup`                 | 1    | no        |                                               |
| `restore`                | 1    | no        |                                               |
| `refresh`                | 1    | yes       |                                               |
| `refresh-dirty`          | 1    | no        |                                               |
| `refresh-diverged`       | 1    | no        |                                               |
| `build-step`             | 1    | yes       |                                               |
| `repack`                 | 1    | yes       |                                               |
| `wrangler`               | 1    | yes       |                                               |
| `modify`                 | 1    | no        |                                               |
| `claim`                  | 1    | no        |                                               |
| `recover-token`          | 1    | no        |                                               |
| `invalidate`             | 1    | yes       |                                               |
| `reconcile`              | 1    | yes       |                                               |
| `sweep`                  | 1    | yes       |                                               |
| `audit`                  | 1    | no        |                                               |
| `git`                    | 1    | no        |                                               |
| `guard`                  | 1    | no        |                                               |
| `bastion`                | 1    | no        |                                               |
| `export-unauthorized`    | 1    | no        | `drangler recover-token`                      |
| `export-missing`         | 1    | no        | `drangler update`                             |
| `export-unreplayable`    | 1    | no        |                                               |
| `export-failed`          | 1    | yes       |                                               |
| `export-torn`            | 1    | no        |                                               |
| `eligibility-unmeasured` | 1    | no        | `drangler migrate eligibility --assume-worst` |
| `rig-unavailable`        | 1    | yes       |                                               |
| `export-stalled`         | 3    | no        | `drangler migrate export --resume`            |
| `source-broken`          | 3    | no        |                                               |
| `push-refused`           | 3    | no        |                                               |
| `site-quarantined`       | 3    | no        |                                               |
| `site-degraded`          | 3    | yes       |                                               |
| `updb-halted`            | 3    | no        |                                               |
| `updb-stalled`           | 3    | no        |                                               |
| `reconcile-failed`       | 3    | no        |                                               |
| `reconcile-refused`      | 3    | no        |                                               |
| `sweep-refused`          | 3    | yes       |                                               |
| `audit-broken`           | 3    | no        |                                               |
| `replay-stalled`         | 3    | no        |                                               |

Some codes are raised without a row in this table, such as `unhealthy`, `unreachable` and
`project-upload`. A finding exits `3`. Any other error exits `1`. Those codes report `retryable`
as `false` and `next` as `null` unless the code that raised them sets a value.

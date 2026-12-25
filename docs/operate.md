# Check and Repair

This page covers the commands you run against a site after it is live: checking its state, repairing it, keeping the Drupal pack current, reading the audit log, managing the owner token, and exporting the data.

## Pick the Right Command

| Question                                   | Command                          |
| ------------------------------------------ | -------------------------------- |
| What is deployed, and has it been claimed? | `drangler status <site>`         |
| Is it up, and which tier answered?         | `drangler health <site>`         |
| Is anything wrong with it?                 | `drangler heal <site>`           |
| Is it on the pack that ships today?        | `drangler reconcile <site>`      |
| How much of it has a stored page?          | `drangler sweep <site>`          |
| Who changed it, and is the log intact?     | `drangler audit <site> --verify` |
| Get my data out                            | `drangler migrate export`        |

Replace `<site>` with the origin, such as `https://my-site.example`. If you set a site in `drangler.json` or with `--site`, you can leave it out.

## Check Status and Health

`status` reads the deployed site with one public request. It needs no token, and it does not change anything:

```sh
drangler status https://my-site.example
```

It reports whether the site is claimed. A site that answers before drangler can ask reports `unknown`, which means drangler could not tell.

`health` probes the site and reports what answered. Use it in a monitor:

```sh
drangler health https://my-site.example --skip-edge
```

`--skip-edge` sends the request to the site itself, past the edge cache. Without it, a cached copy can hide a site that is down.

## Repair a Site

`heal` reads the repair ladder and the rollback decision. It changes nothing unless you ask it to:

```sh
drangler heal https://my-site.example
```

It exits `3` when the site is quarantined or a rollback is pending. A quarantined site still serves pages. Writes and the fill lane stop.

Each repair has a class:

- **Safe** repairs change nothing a visitor sees.
- **Rebuild** repairs discard derived state that comes back by itself. They re-render part or all of the site.
- **Stateful** repairs change what the site serves.

Every repair needs `--yes`. Run `heal` without a repair flag to see the current state first.

| Repair                | Class    | What it does                                                |
| --------------------- | -------- | ----------------------------------------------------------- |
| `--release`           | stateful | Clears the quarantine.                                      |
| `--replay`            | stateful | Drives the packed database replay forward.                  |
| `--unpin <remote>`    | stateful | Gives the branch back to the poller. Makes no network call. |
| `--armfill`           | rebuild  | Re-arms a stalled fill. Spends the rows the drain writes.   |
| `--invalidate <tags>` | rebuild  | Re-renders the tagged pages.                                |
| `--bump`              | rebuild  | Re-renders the whole site.                                  |

Rebuild repairs are refused while the site is degraded, and the refusal names the cause. A site that is already shedding load should not spend more of its daily meter.

To clear a quarantine:

```sh
drangler heal https://my-site.example --release --yes
```

`--auto --yes` performs only the repairs that can run without a person watching, and it stops at the first one that cannot:

```sh
drangler heal https://my-site.example --auto --yes
```

`--watch` re-reads the state until the site is clean or `--wait` runs out. It writes nothing.

Two things stay on the site and are not commands you can run:

- Rollbacks. The site decides when to roll back, using a dwell timer and a restore point. `heal` prints the decision and its reason. It does not offer an override.
- Point-in-time recovery. Use `drangler recover` to read the 30-day window. It is not a repair.

## Keep the Pack Current

Drupal's pack ships at provisioning and does not change on existing sites. A fix that lands in a new pack reaches new sites only. `reconcile` shows what an existing site still owes:

```console
$ drangler reconcile https://my-site.example
site         https://my-site.example
version      1 of 2 (1 behind)
outstanding  1 owed, 1 deferred, 0 failed

step                     since  state     detail
-----------------------  -----  --------  -----------------------------------------------
page-max-age             1      applied   page cache max_age
bake-clock               1      deferred  never claimed, so there is no real birthday yet
container-driver-digest  2      owed      driver digest moved; 4 container rows to drop
```

Each step has one of five states:

- `applied`: the site ran the step, or it already matched.
- `satisfied`: the site already matched, and nothing ran.
- `owed`: the site does not match yet. The site's alarm drives it on the next firing. This is not a fault, and the report exits `0`.
- `deferred`: the step cannot be decided yet, usually because the site is unclaimed. Waiting is correct.
- `failed`: the step ran and the site still owes it. Act on this one. The report exits `3`.

To drive a step now instead of waiting for the alarm:

```sh
drangler reconcile https://my-site.example --run
drangler reconcile https://my-site.example --all
```

`--run` drives one step. `--all` drives steps until the site has nothing left to do or one reports `failed`. Both change the site, so drangler asks you to confirm. So does `sweep --run`. In a script, add `--yes`.

If you asked for a step and the site drove none while it is still behind, the report exits `3` as `reconcile-refused`. The site gives the reason. The two reasons are that `RECONCILE` is switched off, and that the site is a replica lane, which serves a copy and does not reconcile.

## Check Stored Pages

`sweep` reports how much of the site has a stored page, and what the sweep decided on its last run:

```sh
drangler sweep https://my-site.example
drangler sweep https://my-site.example --run
```

The sweep runs by default. Setting `SWEEP` to `0` turns it off. `--run` forces a step now instead of waiting for the interval. The sweep spends at most a share of each daily meter, set by `SWEEP_ROWS_FRACTION`. See [Configuration](configuration.md) for where these variables live.

Read the output carefully. It names four states: the sweep is off, the sweep is on and no step has come due, the report is from the step you forced, or the step was skipped and `skipped` says why.

## Read the Audit Log

The site records every owner call that changes state or reads a secret. Each entry names the call, its route, its status and its time. It names the caller by the first 8 hex characters of the token's SHA-256 hash.

```sh
drangler audit https://my-site.example
drangler audit https://my-site.example --verify
```

`--verify` recomputes every hash on your machine, so it does not trust the site's own answer. A broken chain exits `3` and names the first entry that fails. The site keeps the newest 1,000 entries. `--limit <n>` sets how many the text report lists, and `--json` lists all of them.

Failed token attempts are counted, not logged. The log helps you catch someone who misuses the site's owner routes. It can't vouch for anything against a person with access to the Cloudflare account, who can edit the stored data.

## Manage the Owner Token

drangler finds the owner token in this order:

1. The `--token` flag.
2. The `DRUPFLARE_OWNER_TOKEN` environment variable.
3. The system keychain, under the service `drupflare-owner-token`.
4. The global config, at `~/.config/drangler/config.json`, mode `0600`.

Keep the token out of `drangler.json` and out of git. The site keeps only a hash of the token, so nobody can read it back.

If you lose the token, replace it. You need a `wrangler login` (or `CLOUDFLARE_API_TOKEN`) that can edit KV in the account where the site is deployed:

```sh
drangler recover-token https://my-site.example --store
```

The command writes a one-minute proof into the site's `CONFIG_KV` namespace, then presents it to the site. The site accepts the proof, rotates the token, and returns the new one.

Replacing the token has consequences:

- The old token stops working at once, for every machine and CI secret that holds it.
- The output lists each place that still holds the old token. Update each one.
- A new proof can take up to a minute to reach the site, because KV is eventually consistent. The command retries on its own.
- `--store` saves the new token to the keychain and to the global config entry for this site. `--write <file>` writes it to a file with mode `600`, and `--account <id>` picks the account when your login reaches several.

`recover-token` is not `recover`. `recover` reads the 30-day database recovery window.

## Get Your Data Out

`migrate export` pulls the site's database through the owner route. It needs the owner token:

```sh
drangler migrate export --url https://my-site.example --out worker.sql
```

The dump holds the database. Regenerable tables keep only their structure, unless you pass `--all`, which adds their rows. For a large site, pull the dump in chunks, and resume an interrupted pull:

```sh
drangler migrate export --chunked --out worker.sql
drangler migrate export --resume --out worker.sql
```

Chunked pulls record a cursor in `.drangler/migration.json`. A resume against a checkpoint from a different migration exits `2`. There is no flag to force it, because two dumps spliced together look whole and are not.

To move the site to your own server, see [Move Back to a Server](migrate/back-to-server.md).

## Exit Codes

These commands follow the same exit codes everywhere. `0` means the check ran and found nothing wrong. `3` means it ran and found a problem, such as a failed step or a broken audit chain. `2` means the input was wrong. `1` means the check could not run. See [Errors and Exit Codes](errors.md).

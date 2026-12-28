# Commands

Every drangler command, grouped by what it works on, with what each one writes. Run
`drangler <command> --help` for the flags. Add `--json` to any command to get one JSON object
on stdout.

## Start a Site

| Command           | What it does                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `init`            | Connect this machine to a site and write down where the answers went.                    |
| `build`           | Clone `drupflare/worker` and build it. `--project` builds a composer project.            |
| `validate`        | Check that everything `dev` or `deploy` needs is in place.                               |
| `dev`             | Build if needed, validate, then run a local Drupal under `wrangler dev`.                 |
| `deploy`          | Deploy to your Cloudflare account, or send a Worker project to a dashboard site.         |
| `update [worker]` | Move a checkout to another drupflare version, and the worker running it.                 |
| `status [target]` | Report what is deployed: plan, generation, header contract, claim state.                 |
| `doctor`          | Check the toolchain, the credentials and the config. `--source` and `--site` add checks. |

## Run a Site

| Command                  | What it does                                                                  |
| ------------------------ | ----------------------------------------------------------------------------- |
| `health [target]`        | Probe a deployed worker or a VPS Drupal and report what answered.             |
| `site claim`             | Mint the administrator password and the owner token.                          |
| `site upgrade [target]`  | Bring a site to the current release and run its database updates.             |
| `site health`            | Read a site's health.                                                         |
| `site revisions`         | List the code history, newest first.                                          |
| `site revert <revision>` | Put an earlier revision back.                                                 |
| `site rollback`          | Go back to an earlier release. Needs the dashboard.                           |
| `site admin-password`    | Set a new Drupal administrator password and print it once.                    |
| `site rename`, `cleanup` | Rename a site, or clean up a failed create. Needs the dashboard.              |
| `site updb [target]`     | Read the Drupal update chain, and drive one step of it.                       |
| `site invalidate`        | Purge a site cache, by tag or by bumping the generation.                      |
| `heal [target]`          | Report the repair ladder. `--release` clears a quarantine.                    |
| `reconcile [target]`     | Show what the site still owes the shipping pack. `--run` drives one step.     |
| `sweep [target]`         | Show how much of the site has a stored page. `--run` takes one sweep step.    |
| `audit [target]`         | Read the owner audit log. `--verify` recomputes its hash chain.               |
| `recover [target]`       | Read the 30-day recovery window, or schedule a restore with `--bookmark`.     |
| `recover-token [target]` | Replace a lost owner token by proving write access to its Cloudflare account. |

## Set Up Accounts and Hostnames

| Command                | What it does                                                                     |
| ---------------------- | -------------------------------------------------------------------------------- |
| `setup cloudflare`     | Show whether a Cloudflare account grant is connected. `--disconnect` removes it. |
| `setup mail`           | Show the sending-domain stage. `--apply` takes the next step.                    |
| `setup identity`       | Read, set (`--issuer`, `--client-id`) or clear (`--clear`) the sign-in provider. |
| `domain add <host>`    | Map a hostname to the site and add its Custom Domain route.                      |
| `domain remove <host>` | Remove a hostname's mapping and route.                                           |
| `domain list`          | List every mapped hostname and every route.                                      |

## Run a Site on Your Own Server

| Command                 | What it does                                                             |
| ----------------------- | ------------------------------------------------------------------------ |
| `bastion deploy <host>` | Add a site to a bastion server, or deploy a new version to it, over SSH. |

## Develop a Module

| Command                  | What it does                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `modify init [dir]`      | Link a module project to a site.                                                     |
| `modify list`            | List uploaded packages and followed repositories on the site.                        |
| `modify status`          | Show what is live on the site, against this disk.                                    |
| `modify diff`            | Show which files differ, file by file. `--against <rev>` compares a stored revision. |
| `modify check`           | Run every check that works before bytes leave the machine.                           |
| `modify upload`          | The same as `push`, for one module project.                                          |
| `modify revisions`       | List the stored revisions of a package, newest first.                                |
| `modify activate <rev>`  | Make a stored revision live.                                                         |
| `modify rollback`        | Activate the revision before the live one.                                           |
| `modify drop <rev>`      | Delete a stored revision and the files nothing else uses.                            |
| `modify release --tag`   | Upload from a tagged commit. Refuses a dirty tree.                                   |
| `modify require <names>` | Install a package from a registry. `--enable` turns it on.                           |
| `modify enable <names>`  | Turn modules on, once their files are on the site.                                   |
| `modify dev`             | Same as `dev --modify .`.                                                            |

## Use the Dashboard

These commands use a dashboard API key. They need no owner token. Run `drangler login` first.

| Command                                                                   | What it does                                                            |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `login`, `logout`, `whoami`                                               | Sign in, sign out, and show the account and key in use.                 |
| `sites list`, `info`, `create`, `upgrade`                                 | List, read, create and upgrade sites.                                   |
| `sites rollback`, `health`                                                | Roll back to an earlier release. Read a site's health tree.             |
| `sites link`, `unlink`                                                    | Write or remove the dashboard site in `drangler.json`.                  |
| `push [path]`, `sites push`                                               | Make a site's Drupal custom code match a folder.                        |
| `sites revisions`, `revert`                                               | List the code history, or put an earlier revision back.                 |
| `sites rename`, `cleanup`                                                 | Rename a site found on a box, or clean up after a failed create.        |
| `ops list`, `watch`, `retry`                                              | List, follow and retry dashboard operations.                            |
| `backups list`, `create`, `verify`, `restore`, `export`                   | Manage backups of a site.                                               |
| `restore-points list`, `restore`                                          | Show saved copies and the recovery window. Restore is in the dashboard. |
| `modules search`, `check`, `install`, `enable`, `remove`, `theme-default` | Manage Drupal modules and themes.                                       |
| `config get`, `set`, `history`, `revert`                                  | Read and change runtime settings.                                       |
| `environments list`, `create`, `delete`                                   | Manage staging and dev copies.                                          |
| `previews list`, `create`, `delete`                                       | Manage temporary previews.                                              |
| `remotes list`, `pull`                                                    | List attached repositories and pull one.                                |
| `repairs list`, `run`, `undo`                                             | List the repairs made on a site, run one, or undo one.                  |
| `sites admin-password`                                                    | Set a new Drupal administrator password and print it once.              |
| `budget get`, `set`, `usage`                                              | Read and set the spend budget, and read usage.                          |
| `domains list`, `attach`, `release`                                       | List a site's domains. `attach` and `release` print the dashboard link. |
| `keys list`                                                               | List the organization's API keys. Secrets are never shown.              |

## Work With Cloudflare

| Command                       | What it does                                                            |
| ----------------------------- | ----------------------------------------------------------------------- |
| `cf whoami`                   | Show which Cloudflare credential drangler would use.                    |
| `cf plane`                    | Show which plane the credential reaches, and what it cannot do.         |
| `cf workers`                  | List the account's Workers. `--save` and `--compare` track a baseline.  |
| `cf cpu <capture>`            | Summarize a `wrangler tail` capture. Refuses a capture it cannot trust. |
| `cf deploy <worker>`          | Upload a built Worker. The module set is replaced whole.                |
| `cf delete <worker>`          | Delete a Worker.                                                        |
| `cf fork <src> <dest>`        | Copy a Worker's configuration onto a new name.                          |
| `cf settings`, `bindings`     | Show a Worker's compatibility settings, tags and bindings.              |
| `cf secret <worker> <action>` | List, set or remove a secret. Values are never printed.                 |
| `cf assets <worker>`          | Upload a whole asset tree. A path left out of it is deleted.            |
| `cf versions`, `rollback`     | List the versions the platform holds, or point a Worker at one.         |

## Move a Site

| Command                   | What it does                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `preview`                 | Make a working duplicate of a VPS site. Every command sent to the VPS is read-only. |
| `migrate survey`          | Read a VPS Drupal over SSH: versions, database, modules and files.                  |
| `migrate plan`            | Score a survey and order the work, in either direction.                             |
| `migrate eligibility`     | Say whether this site can move in a direction today, and what would change.         |
| `migrate export`          | Pull a deployed site's database through `/export`.                                  |
| `migrate convert`         | Convert a dump between MySQL and SQLite, or PostgreSQL into SQLite.                 |
| `migrate install`         | Land a migrated database or asset in a workspace, with a backup.                    |
| `migrate delta`           | Produce the second dump table set, and the re-seed step.                            |
| `migrate cutover`         | List the steps a person confirms before the switch.                                 |
| `migrate files`           | Write the managed files from a dump back onto a filesystem.                         |
| `migrate restore`         | Put a backup set back where it came from.                                           |
| `secrets scan <paths...>` | Find credentials in a dump, a `settings.php` or a tree, without printing them.      |

## What Writes and Where

Most commands only read. These write:

- **A local workspace.** `build`, `migrate install` and `update` write to the workspace. `build
--project` without `--dry-run` also uploads to the site.
- **Your Cloudflare account.** `dev` and `deploy` hand the terminal to your own `wrangler`.
  `domain add` and `domain remove` edit the workspace's `wrangler.jsonc` and write the worker's
  `CONFIG_KV` through your `wrangler`. `setup mail --apply` and `setup cloudflare --disconnect`
  change the account too.
- **A live site, with the owner token.** `site`, `heal --release`, `modify`, `reconcile --run` and
  `sweep --run` write to the site.
- **Your own server.** `bastion deploy` runs `bastion` on it over SSH.
- **A dashboard site, with an API key.** `sites create`, `sites upgrade`, `sites rollback`,
  `push`, `deploy --to`, `sites revert`, `ops retry` and the owner commands. `sites link` and
  `sites unlink` write the project's `drangler.json`.

Nothing in drangler deletes a file or a directory on your machine.

## Dry Runs and Consent

**`--dry-run`** prints the plan and sends nothing. On `sites` commands it prints the request and
leaves the `{site}` placeholder in the path. A dry run still reads local files, so it can show you
what a push would send.

**Nothing live changes without your confirmation.** In a terminal, drangler says what the command
will do and waits for `y` or `n`. In a script or CI there's nobody to ask, so the command stops.
Pass `--yes` (or `-y`) to confirm in advance.

These commands ask:

- **Deploys:** `deploy`, `update <worker>`, `site upgrade`, `cf deploy`, `cf assets`, `cf fork`,
  `cf rollback`
- **A live site:** `site claim`, `site updb --step` and `--steps`, `site invalidate`,
  `reconcile --run` and `--all`, `sweep --run`, `modify release`, `require` and `enable`,
  `build --project`
- **A site's code:** `push`, and its aliases `sites push` and `modify upload`
- **Accounts and access:** `recover-token`, `setup cloudflare --disconnect`, `setup mail --apply`,
  `setup identity --issuer` and `--clear`, `domain add`, `domain remove`
- **Removals and secrets:** `cf delete`, `cf secret put` and `delete`
- **Dashboard:** `ops retry`

A `wrangler dev` site on your own machine is not live, so the site commands don't ask for
`localhost`.

These commands need `--yes` even in a terminal: `recover --bookmark`, `heal` repairs,
`bastion deploy`, `modify activate`, `rollback` and `drop`, and the dashboard commands that change a
site, such as `sites upgrade`, `config set` and `backups restore`.

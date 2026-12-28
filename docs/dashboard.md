# Dashboard Commands

Sign in to the Drupflare dashboard, then list, create, upgrade and roll back sites from a terminal.
These commands use an API key. They need no owner token and no project checkout.

`drangler site` holds the commands for one site, whether the dashboard runs it or you do. See
[Where a Site Lives](#where-a-site-lives).

## Sign In

```sh
drangler login
```

Your browser opens. Choose the organization, approve the permissions, and pick how long the key
lasts. The default is 30 days. drangler stores an API key named for your machine, limited to that
organization and those permissions. The key appears on the dashboard's API Keys page as a connected
app.

Nothing is stored if you cancel, or if the sign-in does not finish.

| Flag                  | Meaning                                                                  |
| --------------------- | ------------------------------------------------------------------------ |
| `--read`              | Ask only to read. `--scope` adds to it.                                  |
| `--scope <scopes...>` | The permissions to ask for, separated by spaces or commas.               |
| `--no-browser`        | Print the sign-in address on stderr instead of opening a browser.        |
| `--code`              | Sign in from a machine with no browser. See below.                       |
| `--org <id>`          | The organization to ask for. You still choose it in the browser.         |
| `--api-key <key>`     | Store this key instead of signing in. `DRUPFLARE_API_KEY` does the same. |
| `--dashboard-url`     | A different dashboard. Also `DRUPFLARE_DASHBOARD_URL`.                   |

Without `--scope`, `login` asks for permission to:

- read, create, update and roll back sites
- change a site's code
- see, run and undo repairs
- run maintenance on a site, which includes changing its sign-in provider
- see and install modules, see restore points, and make backups
- read and retry operations

Untick any of them in the browser. A key you paste with `--api-key` is checked against the dashboard
before it is stored.

Use `--read` where a saved key should change nothing:

```sh
drangler login --read
```

### Without a Browser

On a server you reach over SSH, `--code` prints an address. Open it in a browser on any machine,
approve, and paste the code the page shows back into the terminal.

```sh
drangler login --code
```

Only paste the code into a terminal where you ran `drangler login --code` yourself, and never send it
to anyone. Whoever holds the code and started that sign-in gets a key for your organization. If a
dashboard does not offer code sign-in yet, the command says so.

### In CI

CI needs no sign-in. Make a key on the dashboard's API Keys page, keep it in your CI secrets, and set
`DRUPFLARE_API_KEY`. Every command uses it. `drangler login --api-key` also works with no terminal,
and stores the key. With `CI` set and no key, `login` stops at once instead of waiting for a browser.

Check the result with:

```sh
drangler whoami
```

`whoami` shows the account, the organization, the key's name, its scopes and its expiry. The key
itself appears only in shortened form, such as `dfk_ab12...`.

To sign out, run:

```sh
drangler logout
```

`logout` revokes the key and deletes every local copy. If the dashboard cannot be reached, the local
copies are still deleted, and the command says so. When a key has expired, a command stops and asks
you to run `drangler login` again.

### Access Service Token

A dashboard behind Cloudflare Access rejects plain requests before the dashboard sees them. Set
`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` to an Access service token. drangler then sends
both headers on every call to that dashboard, and on no other host. If only one of the two is set,
drangler sends neither.

## Sites

| Command                           | Dashboard route                                    | Needs   |
| --------------------------------- | -------------------------------------------------- | ------- |
| `sites list`                      | `GET /api/v1/orgs/{org}/sites`                     |         |
| `sites info <site>`               | `GET /api/v1/sites/{id}`                           |         |
| `sites create --name <name>`      | `POST /api/v1/orgs/{org}/sites`                    |         |
| `sites upgrade <site>`            | `POST /api/v1/orgs/{org}/sites/{id}/upgrade`       | `--yes` |
| `sites rollback <site> --release` | `GET .../rollback-check`, then `POST .../rollback` | `--yes` |
| `sites health <site>`             | `GET /api/v1/orgs/{org}/sites/{id}/health`         |         |

A site argument is either an ID or a name. A key belongs to one organization, so you rarely need
`--org`. If a key reaches more than one organization, drangler asks for `--org`.

Create, upgrade and roll back start an operation. The command prints the operation ID and the
`ops watch` command to follow it. Add `--wait` to follow the operation to the end.

```sh
drangler sites create --name "Campus News" --template news --wait
drangler sites upgrade campus-news --yes --wait
drangler sites rollback campus-news --release 2026.10.3 --yes
drangler sites health campus-news --json
```

`--wait-timeout <ms>` sets how long `--wait` follows an operation. The default is 600000. `--interval
<ms>` sets the first pause between reads. The pause grows by half each round, up to 10 seconds.

`--dry-run` prints the request and sends nothing.

Every command that starts an operation sends an `Idempotency-Key`. drangler retries a `429`
after its `Retry-After`, up to three times. It retries a read after a network error, twice. It never
retries a write after a network error, because the write may have run. Check the state with
`ops list` first.

## Operations

```sh
drangler ops list campus-news
drangler ops watch <id>
drangler ops retry <id>
```

`ops list` shows a site's operations, newest first. The dashboard lists operations per site, so
`ops list` needs one. `ops watch` follows an operation until it ends. `ops retry` starts a failed
operation again as a new one.

## Link a Project

```sh
drangler sites link campus-news
drangler sites unlink
```

`sites link` looks up the site and writes its ID and organization into `drangler.json`. It also
writes the dashboard address when that address is not the default. The key is never written there.

After you link, every `sites`, `ops` and owner command uses the linked site when you name none. A
site named on the command line wins over the link. `sites unlink` removes the block and keeps the
rest of the file.

## Where a Site Lives

You type the same command for every site. drangler works out how to reach it.

A site the dashboard lists, managed or self-managed, is reached through the dashboard. It takes a
restore point before a change and keeps the history. drangler finds the site by the project link, by
a site id or name you give, or, when you are signed in, by its hostname. A linked project needs you
signed in. A self-hosted site, and any site the dashboard does not list, is reached directly with its
owner token and your `wrangler` login. If you are signed out, have no owner token, and the site says
it is managed, drangler tells you to run `drangler login`.

| Command                              | For a site in the dashboard                 |
| ------------------------------------ | ------------------------------------------- |
| `site upgrade`                       | The dashboard upgrade                       |
| `site health`                        | The dashboard health tree                   |
| `site revisions`, `modify revisions` | The dashboard code history                  |
| `site revert`, `modify activate`     | Put an earlier revision back                |
| `modify require`, `enable`           | The dashboard module install and enable     |
| `push`, `modify release`             | Send code through the dashboard             |
| `site admin-password`                | A new administrator password, printed once  |
| `domain add`, `remove`, `list`       | The hosting domains                         |
| `recover`                            | Restore points; a restore is in the browser |

These send the same calls to the site as before, with the dashboard making them for you:

- `heal`, `audit`, `reconcile`, `sweep`
- `site updb`, `site invalidate`
- `setup cloudflare`, `mail` and `identity`
- `modify list`, `status`, `diff`, `drop`
- `migrate export`, always in chunks

Reading needs the `site.maintenance.read` permission and a change needs `site.maintenance.run`;
`login` asks for both. Two need a permission you name with `--scope`: the export needs
`site.database.export`, and setting a sign-in provider needs `site.identity.set`, which only an
organization owner or admin can hold. If the dashboard holds no owner token for your self-managed
site, drangler uses yours. `--site-name` does not apply to these.

`site claim` and `recover-token` refuse a site in the dashboard, which already holds its owner token.
`site rollback`, `rename` and `cleanup` need the site in the dashboard. A local `dev` site and
`domain --local` are never looked up.

`sites upgrade`, `rollback`, `health`, `revisions`, `revert`, `rename`, `cleanup`, `admin-password`
and `domains list`, `attach`, `release` are the same commands under their older names.

## Administrator Password

```sh
drangler site admin-password --yes
```

This sets a new password for the Drupal administrator and prints the username and password once.
Nothing stores it. Run it again to get a new one. For a site in the dashboard the key needs
`site.admin-password.reset`, which `login` does not ask for by default:

```sh
drangler login --read --scope site.admin-password.reset
```

The dashboard drops this permission, `site.database.export` and `site.identity.set` from a key that
has been idle for an hour. Sign in again when it asks.

## Push Code

```sh
drangler push --dry-run
drangler push --yes --wait
```

`push` makes the site's code match a folder. It takes a single module or theme, or a Drupal project
with `modules/custom`, `themes/custom` or `profiles/custom`, also under `web/`. In a linked project
it goes through the dashboard. Anywhere else it goes to `--site` with the site's owner token; see
[Add Code](add-code.md). `sites push` and `modify upload` are the same command.

Each module, theme or profile is sent whole. A file the site holds but your folder lacks is removed
from the site, and a module your folder does not contain is left alone. Tests and other files the
site cannot mount are left out. Through the dashboard, a module with more than 500 files or more
than 1 MiB of JSON is refused, and so is a file that is not UTF-8 text. `--only <name...>` pushes
some modules. `--message` sets the note kept in the code history.

A real push asks for confirmation, or takes `--yes`. It reads the code history first, to show what
the site runs now, and it checks that the site kind matches the project.

A site has one source of code. When a repository is connected to it, `push` refuses and names the
repository; commit there, and the site pulls the change.

## Deploy a Worker Project

```sh
drangler deploy --to campus-app --dry-run
drangler deploy --to campus-app --yes --wait
```

`deploy` sends a Worker project to a `custom` site when you name one with `--to`, or when the folder
is linked to a site and holds a `wrangler.jsonc` or `wrangler.json`. `--project <dir>` picks another
folder. A `drupflare/worker` checkout still deploys to your own Cloudflare account.

drangler sends the config, `main`, the folder that holds `main`, and the folder named by
`assets.directory`, as one `.tar.gz`. It never includes `node_modules`, `.git`, `.wrangler`, `.env*`
or `.dev.vars*`. The archive can be up to 16 MiB, or 40 MiB unpacked with 20,000 files; a larger
build is refused before it uploads. The dashboard checks the bundle, and a blocking finding stops
the deploy. The earlier bundle stays in the code history.

```sh
drangler sites revisions # the code history, newest first
drangler sites revert rev_... --yes
```

`sites revert` puts an earlier edit or release back.

## Owner Commands

These commands act on one site. Pick it with `--in <site>`, or use the linked site. A write needs
`--yes`. Each write starts an operation, so add `--wait` to follow it. Every command takes
`--json` and `--dry-run`.

| Command                                                          | What it does                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `backups list`, `create`, `verify <id>`, `restore <id> --target` | Back up a site, test a backup in a scratch copy, or replace a database.  |
| `restore-points list`                                            | Saved copies and the point-in-time window.                               |
| `modules search`, `check`, `install`, `enable`, `remove`         | Find a module, ask the site whether it fits, and change what it runs.    |
| `modules theme-default <name> --target default\|admin`           | Choose the default or admin theme.                                       |
| `config get`, `set KEY=VALUE`, `history`, `revert <change>`      | Read runtime settings, change them, and undo a change.                   |
| `environments list`, `create --kind`, `delete <id>`              | Staging and dev copies.                                                  |
| `previews list`, `create`, `delete <id>`                         | Temporary copies. `--ttl-hours` sets when one is deleted, from 1 to 336. |
| `remotes list`, `pull <id>`                                      | Repositories attached to the site.                                       |
| `repairs list`, `run <repair>`, `undo <id>`                      | See what was repaired, run a repair, or undo one.                        |
| `budget get`, `set --percent --enforcement`                      | The spend budget. `--org-wide` covers the organization.                  |
| `usage [--month YYYY-MM]`                                        | Views per day. `--org-wide` covers the organization.                     |
| `domains list`                                                   | The domains that serve the site.                                         |
| `keys list`                                                      | The organization's keys. Secrets are never shown.                        |
| `sites rename <name>`, `sites cleanup`                           | Rename a site found on a box, or clean up after a failed create.         |

`config set` reads the site's settings first and sends their etag. If someone changed a setting
since, the command notices. It changes only settings in the runtime group, and each one must be
editable. A setting in another group is refused with a link to the dashboard page that changes it.

## What a Key Cannot Do

A key cannot delete a site, change domains, adopt or import a site, reveal an owner token, create or
revoke keys, or perform any action that asks for a fresh sign-in. drangler does not retry these. It
prints one line with the reason and the dashboard page that does the job, then exits `3`:

```text
drangler: attaching a domain needs a fresh sign-in, which a key cannot give; do it in the dashboard: https://app.drupflare.com/sites/site_.../domain
```

| To do this                             | Do it here                     | Why                                 |
| -------------------------------------- | ------------------------------ | ----------------------------------- |
| Download a backup                      | The site's Restore Points page | Needs a signed-in session.          |
| Restore to a moment in time            | The site's Restore Points page | Needs a fresh sign-in.              |
| Attach or release a domain             | The site's Domain page         | Needs a fresh sign-in.              |
| Raise a budget                         | The Budget page                | Needs a fresh sign-in.              |
| Change a setting outside runtime       | The site's Config page         | Outside what a key may change.      |
| Delete a site, adopt, import, cut over | The site page                  | Needs a fresh sign-in.              |
| Reveal an owner token                  | The site page                  | Needs a fresh sign-in.              |
| Create or revoke a key                 | The API Keys page              | Needs a fresh sign-in or a session. |

`backups export`, `restore-points restore`, `domains attach` and `domains release` print that line
without sending a request, so the command you type gives you the page to open. `drangler whoami`
shows the scopes your key holds.

## Exit Codes

| Exit | Meaning                                                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Done.                                                                                                                                    |
| `1`  | The operation failed or was rolled back, the key was refused or expired, or the dashboard did not answer.                                |
| `2`  | Bad input, no key, or an unknown site.                                                                                                   |
| `3`  | The operation is still running after `--wait-timeout`, the site is not healthy, a rollback was refused, or the action needs the browser. |

Under `--json`, a failure prints the error object, with the operation or health report inside it as
`report`. See [Errors and Exit Codes](errors.md).

## Check the Setup

```sh
drangler doctor
```

`doctor` reports the dashboard too. It says whether you are signed in, where the key came from, the
organization, when the key expires, and whether the dashboard answers and accepts this version of
drangler. Being signed out is reported and leaves the exit code alone. An expired or refused key, an
unreachable dashboard, or a version the dashboard rejects exits `3`.

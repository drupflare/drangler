# drangler

> Start, maintain and migrate a drupflare site, in either direction

[![Build](https://github.com/drupflare/drangler/actions/workflows/build.yml/badge.svg)](https://github.com/drupflare/drangler/actions/workflows/build.yml)
[![Prettier](https://github.com/drupflare/drangler/actions/workflows/prettier.yml/badge.svg)](https://github.com/drupflare/drangler/actions/workflows/prettier.yml)
[![codecov](https://codecov.io/gh/drupflare/drangler/branch/master/graph/badge.svg)](https://codecov.io/gh/drupflare/drangler)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Stands a Drupal site up on Cloudflare Workers in one line, moves an existing one on or off, develops
a module against it, and tells you what will break before you start.

---

## Install

```sh
bun add -g @drupflare/drangler
npm i -g @drupflare/drangler
```

Every release also carries a single-file binary that needs no runtime, for Linux, macOS and Windows
on x64 and arm64. Download the archive for your platform from the
[releases page](https://github.com/drupflare/drangler/releases), verify it against the `SHA256SUMS`
beside it, and put `drangler` on your `PATH`.

From a checkout, `bun run build:binary` writes the same thing to `dist/drangler`.

`ssh` and `wrangler` are required on the machine running drangler; `git`, `bun` and `rsync` are used
by some commands and optional for the rest. `drangler doctor` reports which are present, how to
install the ones that are not, and which config file supplied each setting.

---

## Quick Start

drangler runs on your own computer. It needs `ssh` and `wrangler`, Cloudflare's CLI, and a
Cloudflare sign-in for anything that deploys. `wrangler login` opens a browser to approve access,
and `drangler doctor` checks all three and says how to fix what is missing:

```sh
npm i -g wrangler
wrangler login
drangler doctor
```

On a machine with no browser, such as CI, set `CLOUDFLARE_API_TOKEN` instead of signing in.

A local Drupal to click around in, from nothing:

```sh
drangler dev
```

That clones `drupflare/worker`, downloads the generated Drupal tree and the PHP interpreter, checks
the result, and runs `wrangler dev`. Run it again and it reuses the workspace instead of starting
over. When you like what you see:

```sh
drangler deploy
drangler site claim my-site.example
```

Moving an existing site starts by reading it. `--host` is the server as you would type it for
`ssh`, and `--root` is the directory on it that holds Drupal's `index.php`. drangler runs read-only
commands there over SSH and copies the answers back:

```sh
ssh deploy@old.example 'cd /var/www/html && drush status' # if this works, drangler can read it
drangler migrate survey --host deploy@old.example --root /var/www/html --out survey.json
drangler migrate plan --survey survey.json --to workers
```

If the site's code is in git, `git status --short` in that root shows edits nobody committed. The
survey reads them and `preview` copies them, because both read the disk, not the repository.

Check the destination once it is up:

```sh
drangler status drupflare.example             # what is deployed
drangler health drupflare.example --skip-edge # is it serving, and from which tier
```

`status` answers "what am I running" from a single public request: no credential, no diagnostic
route, and nothing on disk. `health` answers "is it up and which tier answered", which is the one to
put in a monitor.

---

## Configuration

Every setting resolves in the same order, most specific first: a flag, then the environment
variable, then a `drangler.json` in the nearest ancestor of the working directory, then
`$XDG_CONFIG_HOME/drangler/config.json` (or `~/.config/drangler/config.json`), then the built-in
default. `drangler config where` prints which file supplied each value.

```jsonc
{
  "site": { "origin": "https://my-site.example", "name": "site" },
  "module": { "root": ".", "package": "mantle2" },
  "workspace": ".drupflare/worker"
}
```

`--profile <name>` selects a named block inside either file; `--config-file <path>` replaces the
search. `drangler init` writes the file after asking at most five questions, and `drangler modify
init` writes the module half of it.

**The owner token never goes in `drangler.json`.** That file is committed. `site claim` stores it in
the system keychain (the login keychain on macOS, Credential Manager on Windows, the Secret Service
on Linux) under the service `drupflare-owner-token`, with the site origin as the account. The global
config under `sites["<origin>"].ownerToken`, at mode `0600`, still works and is where the token goes
on a machine with no keychain.

A command finds the token in this order: `--token`, `DRUPFLARE_OWNER_TOKEN`, the keychain, then the
global config. A config-stored token is not copied into the keychain on first use. A read command
that quietly writes to a credential store, or deletes a token another tool reads from the file,
would be a surprise; `drangler recover-token --store` is the explicit way to replace one. With no
keychain backend (a headless Linux box with no secret service), drangler prints one line on stderr
and uses the config file.

These flags are inherited by every command:

| Flag                | Meaning                                                        |
| ------------------- | -------------------------------------------------------------- |
| `--json`            | stdout is one JSON object, the same one the text is built from |
| `--quiet`, `-q`     | suppress progress on stderr; the report still prints           |
| `--verbose`, `-v`   | every subprocess argv and every request line, on stderr        |
| `--site <origin>`   | the site to act on, always an origin                           |
| `--site-name <n>`   | the Durable Object identity, when the site does not resolve it |
| `--profile <name>`  | which config block to read                                     |
| `--config-file <p>` | a config file, which replaces the search                       |
| `--yes`, `-y`       | consent for anything that writes to a live site                |
| `--dry-run`         | print the plan, execute nothing                                |
| `--timeout <ms>`    | per-request timeout                                            |
| `--token <token>`   | the owner token; also read from `DRUPFLARE_OWNER_TOKEN`        |

`--site` takes an origin and refuses a bare word by naming `--site-name`, which is the Durable
Object identity. It has no default. A site resolves its own identity from the host it was reached
on, and `/firstrun` ignores the parameter, so a name drangler supplied would put the claim and every
owner call after it on different objects.

---

## Site Lifecycle

What happens between a `deploy` and a site you can log in to. The same sequence runs for
`drangler dev`, the one-click Deploy to Cloudflare button, and `wrangler deploy` in a checkout.

### First Boot

A fresh site has an empty Durable Object, and the first request is what starts it. Until the packed
database has finished replaying, every request gets a 503 carrying `x-cfw-migrate` and
`x-cfw-migrate-state`; a browser sees a self-refreshing page and lands on the site by itself.

Measured on a deployed worker: 4 to 7 polls at 2 s, so 8 to 14 seconds from the first request to the
first 200. `health` calls that `warming` and exits `0`, and names the chunk it is on:

```sh
drangler health my-site.example --skip-edge
# verdict  warming
# notes
#   - replaying the database, chunk 31/62 (running); a fresh site does this once, and a 503
#     until it finishes is expected
```

`drangler site upgrade` polls that to completion and then runs the Drupal update chain, so a deploy
and the two things that follow it are one command.

### Claiming

The pack ships an **installed** database, so Drupal's `install.php` never runs and uid 1 carries a
hash no password matches. `/firstrun` is what sets the administrator password, and until it does,
whoever reaches the URL first can claim the site.

```sh
drangler site claim my-site.example --title "My Site" --save
# claimed         yes, by this run
# admin password  <shown once>
# owner token     <shown once>
# token saved to  ~/.config/drangler/config.json
```

A claim waits for a fresh site's database replay to finish first, up to `--wait` (ten minutes by
default). A claim sent during the replay would write rows the replay then collides with, leaving the
site unable to finish provisioning, so drangler refuses to send one and names the chunk it reached.

The site keeps only a hash of the owner token, so only the claim that mints it can show it. On a
current worker a repeat claim, or `--force`, answers with no `ownerToken` and says so; the token you
hold is unchanged and still works. An older worker returns the existing token and drangler stores it
as before.

The password goes in a JSON body. The route refuses `?pass=` outright, because a query string lands
in tail, in observability and in every intermediary between the terminal and the object. The token is
stored in the system keychain without asking. `--save` also writes it to the global config. With no
keychain and no `--save`, drangler asks whether to write the config, and in a pipe it prints the
token and writes nothing.

### Replacing the owner token

The token is shown once, and it is easy to lose. The site keeps only a hash of it, so nothing can
read it back, and a repeat `site claim` or `--force` returns no token. If you can write to the
Cloudflare account the site is deployed on, you can replace it:

```sh
drangler recover-token my-site.example --store
```

drangler generates a random nonce and writes its sha256, bound to the site's host, into the site's
`CONFIG_KV` namespace through `wrangler kv key put`, with a 60-second TTL. It then presents the
nonce to the site's public `/recover-token` route. The site checks it, spends it, deletes the KV
record, rotates the owner token and answers with the new one. Only someone with KV edit rights on
that account can write the record, so the proof is no weaker than redeploying the worker.

- It needs a `wrangler login`, or `CLOUDFLARE_API_TOKEN`, that can edit KV. `--account` picks the
  account when the login reaches several.
- The namespace is `--kv-namespace`, else the `CONFIG_KV` binding in a `wrangler.jsonc` in the
  working directory, else the one account namespace with `CONFIG_KV` in its title.
- A new proof can take up to a minute to reach the site, since KV is eventually consistent. drangler
  retries with growing pauses, at most eight times, because the site refuses an address after 12
  failed attempts in a minute.
- Recovery rotates the token. The previous one stops working at once, for every machine and CI
  secret that holds it. The output says `rotated: yes`, and `--json` carries `rotated: true`.
- Anything still holding the old token is listed in the output and in the `stale` field of
  `--json`: the `--token` flag, `DRUPFLARE_OWNER_TOKEN`, the keychain and the global config. Rotate,
  then update each of them.
- `--store` replaces the token in the keychain and in the global config's entry for the site. It
  does not add an entry to the config file that was not there. The command also works with
  `--json`, which puts the token in the `ownerToken` field.
- A worker that predates rotation returns its existing token with no `rotated: true`. drangler says
  it did not rotate, stores nothing differently, and lists no stale holder, since the old token still
  works. Run `drangler update`, then the command again.
- It is not `drangler recover`, which reads the 30-day database recovery window.

A migrated site already has an administrator, and a normal claim would overwrite uid 1. `--migrated`
mints the owner token and changes nothing else: no password, mail, name or site title. It needs a
worker that supports it; an older one refuses the claim.

```sh
drangler site claim migrated.example --migrated --save
```

`site claim` exits `3` when the site was already claimed, so a script can tell "I claimed it" from
"somebody else did". `status` reports the same state before anything is spent:

```sh
drangler status my-site.example
# claimed  unclaimed
```

A site that answered `/firstrun` before drangler could ask reports `unknown` rather than `unclaimed`,
because "I could not tell" and "nobody has claimed it" are different answers.

### The Owner Token

Log in at `/user/login` as `admin` with the `adminPass`. That is the Drupal account.

**The `ownerToken` is a separate credential and is not a login.** It goes in an `Authorization:
Bearer` header and reaches the owner routes without exposing the diagnostic ones. Everything under
`drangler site`, `drangler heal` and `drangler modify` needs it, and so does `migrate export`:

```sh
export DRUPFLARE_OWNER_TOKEN=...
drangler migrate export --url my-site.example --out worker.sql
```

`secrets scan` knows the shape of both that token and a pasted `CF_EMAIL_TOKEN`, so a dump or a
`.env` carrying either is a finding rather than a surprise.

### Running Day to Day

| Question                                     | Command                             |
| -------------------------------------------- | ----------------------------------- |
| What is deployed, and has it been claimed?   | `drangler status <target>`          |
| Is it up, and which tier answered?           | `drangler health <target>`          |
| Is anything wrong with it?                   | `drangler heal <target>`            |
| Is it on the pack that ships today?          | `drangler reconcile <target>`       |
| How much of it has a stored page?            | `drangler sweep <target>`           |
| Who changed it, and is the log intact?       | `drangler audit <target> --verify`  |
| Is anything wrong with the VPS I am leaving? | `drangler doctor --source <target>` |
| Can this site move, and what breaks?         | `drangler migrate eligibility`      |
| Is my machine set up to work on it?          | `drangler doctor`                   |
| Will this config deploy?                     | `drangler config check <file>`      |
| Which optional levers does it declare?       | `drangler config levers <file>`     |
| Which Cloudflare credential am I using?      | `drangler cf whoami`                |
| Did a throwaway deploy leave anything?       | `drangler cf workers --compare <f>` |
| Is there a credential in this artifact?      | `drangler secrets scan <paths...>`  |
| Move to a newer Drupflare                    | `drangler update [worker]`          |
| Deploy and finish the upgrade                | `drangler site upgrade <target>`    |
| Clear a cache                                | `drangler site invalidate <target>` |
| Get my data out                              | `drangler migrate export`           |

`update` picks what it is updating from what it was given. With no argument it fast-forwards the
local checkout and rebuilds the artifacts belonging to the version it left behind; naming a worker
updates the checkout and deploys it there. `--to <ref>` moves to a named version rather than the
latest, and a dirty tree is refused before anything is fetched.

```sh
drangler update             # the local checkout, to the latest
drangler update --to v0.3.0 # or to a named version
drangler update my-site     # and deploy it to an existing worker
```

### Connecting Cloudflare and Sending Mail

Both are HTTP flows on the site itself rather than drangler commands, because both are
owner-authenticated and one of them is an OAuth consent screen that has to complete in a browser:

- **`GET /setup/cf?action=connect&client_id=<id>`** returns an authorize URL; `?action=status` and
  `?action=disconnect` are the other two actions. Pasting `CF_EMAIL_ACCOUNT_ID` and `CF_EMAIL_TOKEN`
  is the alternative and needs no OAuth client.
- **`GET /setup/mail?zone=<zone-id>`** reports which of five stages the sending domain is waiting on;
  `?action=apply` creates the subdomain and writes the DNS.

The contracts live in
[`worker/docs/configuration/index.md`](https://github.com/drupflare/worker/blob/master/docs/configuration/index.md)
under **Connecting a Cloudflare Account** and **Onboarding a Sending Domain**. drangler does not
restate the stage vocabulary; that has one implementation, in the worker.

### Adding a Hostname

```sh
drangler domain add www.example.org https://example.org
drangler deploy
```

`domain add` does two things in your workspace:

- writes a `site:host:www.example.org` entry to the worker's `CONFIG_KV`, naming the site, with your
  own wrangler login;
- adds `{ "pattern": "www.example.org", "custom_domain": true }` to `routes` in `wrangler.jsonc`.

The site is `--site-name`, or the deployment's primary, read with the owner token. Links, redirects
and the login cookie on the new host point at that host, and one login works on every host the site
answers on.

On a zone in the same Cloudflare account, the deploy creates the DNS record and the certificate. A
hostname that already has a DNS record is refused until you delete the record. A zone hosted
elsewhere needs its DNS moved to Cloudflare first.

Adding routes makes wrangler turn off the `workers.dev` URL unless the config says otherwise, so
`domain add` writes `"workers_dev": true` when the key is absent. Set it to `false` yourself to drop
that URL.

`domain remove <host>` deletes the entry and the route, and `domain list` shows both. For a local
`wrangler dev`, pass `--local` (and `--persist-to <dir>` if dev was given one) with a `.localhost`
host and its port; no route is written:

```sh
drangler domain add alias.localhost:8787 --local --site-name example.org
```

---

## Dashboard

These commands work against the Drupflare dashboard with an API key, the way `wrangler` works
against Cloudflare from a project directory. They need no owner token and no checkout.
`drangler site` is the other path: it talks to one site directly with that site's owner token.

### Signing In

```sh
drangler login
```

The browser opens. You pick the organization, the permissions and how long the key lasts (30 days
unless you choose another), and approve from your signed-in session. drangler then holds an API key named
for your machine, limited to that organization and those permissions. It appears on the API Keys
page as a connected app. Nothing is stored if you cancel or the sign-in takes longer than 5 minutes.

The flow is OAuth with PKCE. drangler listens on `127.0.0.1` on a random port for the one redirect
and closes the listener when it arrives.

| Flag                  | Meaning                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `--no-browser`        | print the sign-in address on stderr instead of opening it                                               |
| `--scope <scopes...>` | the permissions to ask for, separated by spaces or commas                                               |
| `--org <id>`          | the organization to ask for; you choose in the browser                                                  |
| `--api-key <key>`     | store this key instead of signing in; `DRUPFLARE_API_KEY` does the same                                 |
| `--dashboard-url`     | another dashboard; also `DRUPFLARE_DASHBOARD_URL`, `https` only, except for `127.0.0.1` and `localhost` |

With no `--scope`, `login` asks to read, create, update and roll back sites, and to read and retry
operations. Untick any of them in the browser. A key pasted with `--api-key` is checked with
`GET /api/v1/me` before it is stored.

A command finds the key in this order: `--dashboard-key`, `DRUPFLARE_API_KEY`, the system keychain
under the service `drupflare-dashboard` with the dashboard origin as the account, then the global
config under `dashboards["<origin>"]` at mode `0600`. The key never goes in `drangler.json`. The
organization, scopes and expiry are stored beside it.

```sh
drangler whoami # account, organization, key name, scopes and expiry; the key shows as dfk_ab12...
drangler logout # revoke the key, then delete every local copy
```

`logout` deletes the local copies even when the dashboard cannot be reached, and says so. An expired
key stops the command with a request to sign in again.

A dashboard that sits behind Cloudflare Access (a staging copy, for example) turns a plain request
away before the dashboard sees it. Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` to an
Access service token and drangler sends both headers on every call to that dashboard, and to no other
host. If only one of the two is set, it sends neither.

### Sites and Operations

| Command                           | Dashboard route                                         | Needs   |
| --------------------------------- | ------------------------------------------------------- | ------- |
| `sites list`                      | `GET /api/v1/orgs/{org}/sites`                          |         |
| `sites info <site>`               | `GET /api/v1/sites/{id}`                                |         |
| `sites create --name <name>`      | `POST /api/v1/orgs/{org}/sites`                         |         |
| `sites upgrade <site>`            | `POST /api/v1/orgs/{org}/sites/{id}/upgrade`            | `--yes` |
| `sites rollback <site> --release` | `GET .../rollback-check`, then `POST .../rollback`      | `--yes` |
| `sites health <site>`             | `GET /api/v1/orgs/{org}/sites/{id}/health`              |         |
| `ops list <site>`                 | `GET /api/v1/sites/{id}/operations`                     |         |
| `ops watch <id>`                  | `GET /api/v1/orgs/{org}/operations/{id}`, until it ends |         |
| `ops retry <id>`                  | `POST /api/v1/orgs/{org}/operations/{id}/retry`         |         |

A site argument is an id or a name. A key belongs to one organization, so `--org` is rarely needed;
a key that reaches several asks for it. The dashboard lists operations per site, so `ops list` takes
one.

Creating, updating and rolling back a site start an operation. The command prints its id and
`drangler ops watch <id>`. Add `--wait` to follow it to the end, `--wait-timeout <ms>` to bound that
(default 600000) and `--interval <ms>` to set the first pause between reads. The pause grows by half
each round up to 10 seconds. The global `--timeout` stays the per-request limit.

```sh
drangler sites create --name "Campus News" --template news --wait
drangler sites upgrade campus-news --yes --wait
drangler sites rollback campus-news --release 2026.10.3 --yes
drangler sites health campus-news --json
```

`--dry-run` prints the request and sends nothing, so a site name stays a `{site}` placeholder in the
path. Every call that starts an operation carries an `Idempotency-Key`, one per command and the same
on every retry. A `429` is retried after its `Retry-After`, up to three times. A read that hits a
network error is retried twice. A write is never retried after a network error, since it may have
run; read the state with `ops list` first.

`--json` prints one object. A failure under `--json` prints the error object with the operation or
health tree inside it as `report`.

| Exit | Meaning                                                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | done                                                                                                                                    |
| `1`  | the operation failed or was rolled back, the key was refused or expired, or the dashboard did not answer                                |
| `2`  | bad input, no key, or an unknown site                                                                                                   |
| `3`  | the operation is still running after `--wait-timeout`, the site is not healthy, a rollback was refused, or the action needs the browser |

### Linking a Project

```sh
drangler sites link campus-news
```

This looks the site up and writes its id and organization to the project `drangler.json`, plus the
dashboard address when it is not the default. A key is never written there. From then on every
`sites`, `ops` and owner command takes that site when you name none, and `--org` and `--dashboard-url`
fall back to the link. A site named on the command line wins over the link.

`drangler sites unlink` removes the block and keeps the rest of the file. The owner commands below
take `--in <site>` for a site other than the linked one; `sites` and `ops` commands take it as the
last argument.

### Pushing

```sh
drangler sites push --dry-run
drangler sites push --yes --wait
```

`push` looks at the folder (the current one, or the path you give) and picks a route from what is
on disk. It prints that route before it sends anything.

| Project                                                                   | Route                                                       | Site kind |
| ------------------------------------------------------------------------- | ----------------------------------------------------------- | --------- |
| A `wrangler.jsonc` or `wrangler.json` whose `main` is a built `.js` file  | `POST /orgs/{org}/custom-bundles`, then `POST .../bundle`   | `custom`  |
| `modules/custom`, `themes/custom` or `profiles/custom`, also under `web/` | `POST .../modify`, one request per module, theme or profile | `drupal`  |

If a folder fits both, `--kind worker` or `--kind drupal` settles it.

A worker push sends the config, `main`, the folder `main` sits in, and the folder `assets.directory`
names, as one `.tar.gz`. If `main` is at the top level, only that file goes, never the project root.
`node_modules`, `.git`, `.wrangler`, `.env*` and `.dev.vars*` are never included. The archive can be
16 MiB, 40 MiB unpacked and 20,000 files; drangler refuses a larger build before uploading it. The
dashboard answers with findings. A blocking finding stops the push and is printed. The earlier
bundle stays in the code history.

A Drupal push sends each module, theme or profile whole. A file of it that your folder lacks is
removed from the site, and a module that is not in your folder is left alone. A module cannot be
split across requests, so one with more than 500 files or more than 1 MiB of JSON is refused, and a
file that is not UTF-8 text is refused with its name. `--only <name...>` pushes some of them and
`--note` sets the note kept in the code history. With more than one module, each request waits for
the one before it, and the push stops at the first that fails.

`--dry-run` lists every file with its size and every request, and sends nothing, not even a read.
A real push needs `--yes`, reads the code history to say what the site runs now, and checks that the
site kind matches the project.

```sh
drangler sites revisions      # the code history, newest first
drangler sites revert rev_... # put an edit or a release back; needs --yes
```

### Owner Commands

These act on one site, `--in <site>` or the linked one. A write needs `--yes`, starts an operation
(add `--wait`), carries an `Idempotency-Key` and takes `--dry-run`. Every command takes `--json`.

| Command                                                          | What it does                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------- |
| `backups list`, `create`, `verify <id>`, `restore <id> --target` | Back up, test a backup in a scratch copy, or replace a database     |
| `restore-points list`                                            | Saved copies and the point-in-time window                           |
| `modules search`, `check`, `install`, `enable`, `remove`         | Find a module, ask the site if it fits, and change what it runs     |
| `modules theme-default <name> --target default\|admin`           | Choose the default or admin theme                                   |
| `config get`, `set KEY=VALUE`, `history`, `revert <change>`      | Read runtime settings, change them, and undo a change               |
| `environments list`, `create --kind`, `delete <id>`              | Staging and dev copies                                              |
| `previews list`, `create`, `delete <id>`                         | Temporary copies; `--ttl-hours` sets when one is deleted (1 to 336) |
| `remotes list`, `pull <id>`                                      | Repositories attached to the site                                   |
| `budget get`, `set --percent --enforcement`                      | The spend budget; `--org-wide` for the organization                 |
| `usage [--month YYYY-MM]`                                        | Views per day; `--org-wide` for the organization                    |
| `domains list`                                                   | The domains that serve the site                                     |
| `keys list`                                                      | The keys of the organization; secrets are never shown               |
| `sites rename <name>`, `sites cleanup`                           | Rename a site found on a box; clean up a failed create              |

`config set` reads the site's settings first and sends their etag, so a change made elsewhere since
is noticed. It changes only settings in the runtime group, and each one must be editable; a setting
in another group is refused with the dashboard link. Numbers are sent as numbers where the setting
takes one.

### What a Key Cannot Do

A key never deletes a site, changes domains, adopts or imports a site, reveals an owner token,
creates or revokes keys from the keys screen, or does anything that asks for a fresh sign-in.
drangler does not retry these. It prints one line with the reason and the dashboard page that does
the job, and exits `3`:

```text
drangler: attaching a domain needs a fresh sign-in, which a key cannot give; do it in the dashboard: https://app.drupflare.com/sites/site_.../domain
```

| To do this                             | Do it here                     | Why                                |
| -------------------------------------- | ------------------------------ | ---------------------------------- |
| Download a backup                      | the site's Restore Points page | needs a signed-in session          |
| Restore to a moment in time            | the site's Restore Points page | needs a fresh sign-in              |
| Attach or release a domain             | the site's Domain page         | needs a fresh sign-in              |
| Raise a budget                         | the Budget page                | needs a fresh sign-in              |
| Change a setting outside runtime       | the site's Config page         | outside what a key may change      |
| Delete a site, adopt, import, cut over | the site page                  | needs a fresh sign-in              |
| Reveal an owner token                  | the site page                  | needs a fresh sign-in              |
| Create or revoke a key                 | the API Keys page              | needs a fresh sign-in or a session |

`backups export`, `restore-points restore`, `domains attach` and `domains release` exist so the
command you would type prints that line without sending a request. A refusal the dashboard does not
mark is recognized by its route, and reads as a missing permission or scope on any other. `drangler
whoami` shows the scopes the key holds.

### Checking the Setup

`drangler doctor` also reports the dashboard: whether you are signed in, where the key came from,
the organization, when the key expires, whether the dashboard answers and whether it accepts this
version. Not being signed in is reported and does not change the exit code. An expired or refused
key, an unreachable dashboard or a version the dashboard rejects exits `3`.

---

## Modify

`drangler modify` develops a custom module against a deployed site. A revision is an immutable,
content-addressed manifest of one package's files, stored in that site's Durable Object: uploading a
one-file edit sends one file, and rolling back sends nothing at all.

```console
$ cd ~/work/mantle2
$ drangler modify init --site https://my-site.example
detected      module-project (/work/mantle2/mantle2.info.yml)
package       mantle2
mounts to     modules/custom/mantle2
files         412
site          https://my-site.example (claimed)
owner token   set

wrote
  /work/mantle2/drangler.json
  /home/me/.config/drangler/config.json (mode 0600)

$ drangler modify check --php php --deps
package     mantle2
mounts to   modules/custom/mantle2
files       412 kept, 1908 skipped
bytes       1.8 MB in 2 batch(es)
lint        412 of 412 ok (php 8.4.12)
paths       no collision inside this project

$ drangler modify upload --message "add the streak service"
package     mantle2
plan        412 files, 6 not on the site, 406 already there
rows        6
uploading   6 blob(s), 41.2 kB, 1 batch(es)
commit      rev 9f2c1ab4
verify      kernel booted

$ drangler modify rollback --yes
package   mantle2
active    rev 3d81ee07
verify    kernel booted
```

| Subcommand              | What it does                                                   |
| ----------------------- | -------------------------------------------------------------- |
| `modify init [dir]`     | link a project to a site and write down where the answers went |
| `modify status`         | what is live on the site, against what is on this disk         |
| `modify diff`           | which files would be sent; exits 3 on a difference             |
| `modify check`          | everything knowable before bytes leave the machine             |
| `modify upload`         | send what the site is missing and make the result live         |
| `modify revisions`      | the stored revisions of a package, newest first                |
| `modify activate <rev>` | make a stored revision live, with no bytes on the wire         |
| `modify rollback`       | activate the revision before the active one                    |
| `modify drop <rev>`     | delete a stored revision and the blobs nothing else names      |
| `modify release --tag`  | upload from a tagged commit, refusing a dirty tree             |
| `modify list`           | uploaded packages, and the repositories the site follows       |
| `modify require <name>` | install a package from a registry, and optionally turn it on   |
| `modify enable <name>`  | turn a module on, once its files are on the site               |
| `modify dev`            | `drangler dev --modify .`                                      |

**A commit is verified by a real kernel boot.** A module that installs cleanly and fatals on boot
would take the whole site down, so the site restores the previous file set and the upload exits `1`
saying so. A syntax check cannot see that: a missing service fails when the container is built, not
when the file is written.

Four project shapes are detected, and detection names the file it decided from. A module or theme
project, a Drupal source tree (`modules/custom/*`, `themes/custom/*`, `profiles/custom/*` only), a
bare module directory, and a directory of patches, which is refused by name. Applying a patch needs
the thing it patches, which lives on the site rather than on the developer's disk; patch the checkout
and upload the result, or use `composer-patches` in a source tree and upload the patched directory.

Contrib is not uploaded by `modify`. A package with a registry entry belongs to the registry:

```sh
drangler modify require drupal/key drupal/redis --enable
drangler modify require phpmailer/phpmailer --constraint v6.12.0
```

The version flag is `--constraint`. `--version` belongs to the root command, which reads it wherever
it appears and would print drangler's own version.

`modify list` shows what the site holds apart from its own code: packages uploaded with `modify
upload`, and each followed repository with its mount, the commit installed and how often it is
polled. A module carried over by `preview` and followed from git appears there.

A project with patches, private repositories or VCS-only dependencies goes through
[`build --project`](#build-a-project).

`drangler dev --modify <dir>` mounts a local project into the local dev site and re-uploads on
change. The dev site's owner token is minted for the process and never written to disk.

---

## Build a Project

`drangler build --project <dir>` takes a composer project the registry cannot resolve on its own
(patches, a private repository, a VCS-only dependency) and sends the site what its pack lacks.

```console
$ drangler build --project ../mysite --dry-run
project       /work/mysite
shipped lock  https://raw.githubusercontent.com/drupflare/worker/master/composer.lock (core 11.4.11)
core          11.4.11, patched
delivered     3
skipped       2

package          version   why             mount                    files
---------------  --------  --------------  -----------------------  -----
drupal/token     1.15.0    missing         modules/contrib/token    41
acme/widget      1.4.0     missing         vendor/acme/widget       12
symfony/console  v7.4.21   pack has 7.4.19 vendor/symfony/console   96
```

1. `composer install` runs in the `composer:2` image, so the project's own plugins apply its patches
   and `auth.json` or `COMPOSER_AUTH` authenticates private repositories. `--composer host` uses the
   composer on `PATH`, and `--no-install` reads the project as it stands.
2. The resulting `composer.lock` is compared with the worker's. The worker checkout named by
   `--workspace` supplies that lock, then `--shipped-lock <file>`, then the published one at `--ref`.
3. A package is delivered when the pack lacks it, holds an older version, or holds it unpatched.
   Extensions mount under `modules/contrib`, `themes/contrib` or `profiles/contrib`, libraries under
   `libraries/`, everything else under `vendor/<name>`.
4. Delivered files go up as `modify` revisions: `project_vendor` (with each package's composer
   autoload, which the site registers before it boots the kernel), `project_contrib`, `project_custom`
   for the project's own modules, themes and profiles, and `project_core` for patched core. A group
   over the request limit splits into `project_vendor_2` and so on, and a package is never split. A
   rebuild replaces each group, so a package dropped from the lock leaves with it, and unchanged
   files are not sent again.

`--dry-run` reads the lock as it stands and prints the delivery set without running composer or
contacting the site.

**Patched core is an overlay.** With a core at the pack's version and a patch on it, drangler installs a
pristine copy in `.drangler/pristine`, diffs the two, and uploads the changed files as `project_core`.
A site revision shadows the packed file. A changed core `.yml` makes the site drop its cached container
and plugin discovery, so the next boot pays one rebuild. `--no-core` leaves the overlay out. Files the
pack rewrites for the interpreter are never overlaid, and a file a patch deletes stays in the pack.

**What the pack keeps.** A project on another minor of core than the pack's gets no core and keeps the pack's
version of every package the pack already holds. `guzzlehttp/guzzle` is always the pack's, which
patches it for the interpreter. A package the pack holds at a newer version keeps the pack's copy. One the
project locks newer is delivered over it, and files that only the pack's version has stay mounted
beside it.

Set `DRANGLER_DOCKER_ARGS` to change the container limits (default `--memory 4g`).

---

## Healing

`drangler heal` reads the repair ladder, the tripwire findings, the health ledger and the rollback
decision, and exits `3` when a site is quarantined or a rollback is pending.

```sh
drangler heal my-site.example
# rung        quarantine
# code        bridge.asyncify_called
# strikes     3 of 3
# since       2026-09-08T04:12:09Z (48m)
# rollback    no -- quarantined 2880s of 1800s for bridge.asyncify_called
# advisories  current: nothing outstanding
# degraded    reduced (rows-written 0.83)
```

`--watch` re-reads until the site is clean or `--wait` runs out and writes nothing either way. A
quarantined site still serves; writes and the fill lane are what stop.

### Repairs

Every repair carries the class the worker documents for its route: **safe** changes nothing a visitor
sees, **rebuild** discards derived state that comes back on its own, **stateful** changes what the
site serves.

| repair                         | class    | gate                          | blast radius                            |
| ------------------------------ | -------- | ----------------------------- | --------------------------------------- |
| `--release` clear a quarantine | stateful | `--yes`                       | the site serves what quarantine stopped |
| `--replay` drive the replay    | stateful | `--yes`                       | none; the cursor only advances          |
| `--unpin <remote>`             | stateful | `--yes`                       | the poller owns the branch again        |
| `--armfill` re-arm a fill      | rebuild  | `--yes`, not while degraded   | the rows the drain writes               |
| `--invalidate <tags>`          | rebuild  | `--yes`, not while degraded   | the tagged pages re-render              |
| `--bump`                       | rebuild  | `--yes`, not while degraded   | **the whole site re-renders**           |
| `site updb --steps <n>`        | stateful | `--yes` + a snapshot decision | one site's schema                       |

A site already shedding load refuses the rebuild class with the driver named, because spending the
meter it is already shedding on is how a repair becomes the outage. A beat of the update chain needs
`--snapshot <dir>` or `--no-snapshot` on top of consent, and there is no default: `updbRollback()`
exists on the worker and no route reaches it, so the snapshot is the only rollback a CLI has.

`--unpin` reaches no network. `unpreview` re-syncs to the branch head and needs the remote to answer,
so a remote that is down holds its own pin in place while a pinned site takes no pushes and no polls.
Releasing without a sync leaves the site serving what it already serves and gives the poller the
branch back, so the next successful poll converges it.

`--auto` is the closest thing to unattended repair. It performs only the repairs that may run
unattended, still needs `--yes`, and stops at the first that may not:

```sh
drangler heal my-site.example --auto --yes
```

**A withdrawn replica lane is not on this list and does not need to be.** A lane that withdrew asks
the primary for a fresh copy itself and the primary queues it, so there is nothing to drive.
`/replica` stays diagnostic-only, and lane state is read through `/health` and `/serve-stats`.

Three things stay on the site by design. A rollback is a decision the object makes with a dwell timer
and a restore point it can see, and `heal` prints that decision and its reason without offering to
override it. Point-in-time recovery reaches a 30-day window with no undo and is diagnostic-only.
Recycling the interpreter has to happen between invocations, so a request that triggered one would
hold both allocations at once.

---

## Reconciling

The Drupal pack delivers at provisioning and never again, so a fix that lands in it reaches new sites
and no existing one. A site records which pack version it has reached; `drangler reconcile` reports
what it still owes and drives the steps it owes.

```console
$ drangler reconcile my-site.example
site         https://my-site.example
version      1 of 2 (1 behind)
outstanding  1 owed, 1 deferred, 0 failed

step                     since  state     detail
-----------------------  -----  --------  -----------------------------------------------
page-max-age             1      applied   page cache max_age
bake-clock               1      deferred  never claimed, so there is no real birthday yet
container-driver-digest  2      owed      driver digest moved; 4 container rows to drop

notes
  - the alarm chain drives one step per firing on its own; --run drives one now, --all drives until the site drives nothing
  - a deferred step cannot be decided yet and waiting is correct
```

The site's alarm chain already drives a step per firing, so an owed step is a site converging rather
than a fault, and the status view exits 0. `--run` drives one step now; `--all` drives until the site
answers that it drove nothing, or a step reports `failed`.

Each step is an observation of the site's end state, asked before the step runs and again after, so
a site provisioned after a fix is marked done without doing any work. Five states appear:

| state       | what it means                                    |
| ----------- | ------------------------------------------------ |
| `applied`   | the site ran it, or already matched              |
| `satisfied` | the end state matches and nothing has to run     |
| `owed`      | the site does not match yet                      |
| `deferred`  | it cannot be decided yet, and waiting is correct |
| `failed`    | it ran and left the site still owing it          |

A `deferred` step is not a problem: two of the shipped steps compare against the moment the site was
claimed, and an unclaimed site has no such moment. A `failed` step is, and it exits 3 with the site's
own detail. So does a run that asked for a step and got none while the site is still behind, which is
`reconcile-refused`: the site says why, and the two reasons are `RECONCILE` switched off and a replica
lane, which serves a copy and reconciles nothing.

The version a run reports is the version reached, not the version that ships. A step that has spent
its three attempts stops being retried and stays visible here instead of owning the alarm chain.

---

## Coverage

Page coverage is demand-driven: a URL renders when somebody asks for it, and that visitor waits. The
sweep enumerates the addressable space from the site's `router` and entity tables, ranks it by
observed views then recency then path depth, and queues the top of the list for the fill batch the
alarm already runs. It queues and never renders.

```console
$ drangler sweep my-site.example
site            https://my-site.example
sweep           on
coverage        120 of 500 addressable (24.0%), 380 pending
last step       refused
queued          0
bound by        daily-cap
reason          the sweep's 25% share of today is spent (12408 rows over 762 pages); resumes at 00:00 UTC
cost            0 rows, 0 DO request(s)
last queued at  2026-09-04T15:33:20.000Z
spent today     12408 rows over 762 pages

notes
  - the sweep's declared share of today is spent; it resumes at 00:00 UTC
  - the sweep queues and never renders; the fill batch the alarm already runs drains what it queued
```

`bound by` and `reason` come from the site's governor, so a step that queued nothing says which of
six bounds stopped it rather than reporting an empty result:

| bound       | what stopped it                                                   |
| ----------- | ----------------------------------------------------------------- |
| `floor`     | a daily meter is past the point where the quota ladder stops cron |
| `daily-cap` | the declared share of today is spent; it resumes at 00:00 UTC     |
| `remaining` | the share of what is left this step is spent                      |
| `batch`     | one step queues at most one fill batch                            |
| `backlog`   | the fill queue still has work, so the sweep yields to it          |
| `covered`   | every addressable path is stored, queued or proven unstorable     |

`floor` exits 3, because it is the one an operator acts on: the site is spending enough of a daily
meter that the ladder has already stopped cron, the queue and image regeneration. The other five are
the governor working and exit 0.

The sweep is off unless the site sets `SWEEP` to anything other than `0`, and it spends at most
`SWEEP_ROWS_FRACTION` of each daily meter, 0.25 by default and clamped to 0.01-0.5. The `sweep` line
reads the site's own switch, so a sweep that is off and one that is on with no step yet are two
different answers rather than one empty report.

`--run` forces a step off the interval the alarm chain waits out, and the report says whether it got
one: a forced call that took no step is showing you an earlier firing, and the site names the reason.

---

## Auditing Owner Calls

The site records every owner call that changes state or reads a secret: an install, a module upload,
a git pull, an export, a restore, a settings write, a token recovery. `drangler audit` prints them
with who made each call (the first 8 hex characters of the SHA-256 of the token, `proof` for a
recovery), the route, the status and the time. Each entry carries the hash of the one before it.

```sh
drangler audit my-site.example
drangler audit my-site.example --verify
```

`--verify` recomputes every hash on this machine and does not use the site's own `verified` field, so
a site holding an edited log cannot vouch for it. A broken chain exits 3 and names the first `seq`
that fails; an edit shows at the edited entry, and an edit that also rewrites its hash shows at the
next one. `--json` carries every retained entry (the site keeps the last 1,000), and `--limit <n>`
sets how many the text report lists.

Failed token attempts are a count on the report and never an entry. The log is evidence against an
attacker on the site and not against whoever holds the Cloudflare account, who can edit Durable
Object storage. Each entry's `seq` and `hash` are also written to Workers observability, and that
copy is the one to compare when the log itself is in doubt. A point-in-time restore is expected to
rewind the log with the database, since the key-value table is part of the same SQLite file. The
chain then still verifies and ends earlier than the anchor.

## Optional Levers

`drangler config levers <file>` reads the optional levers out of a wrangler config and reports the
state of each. Every one is off by default and the site is correct without it, so an unset lever is
reported rather than warned about; `config check` is where a deployment is scored.

```console
$ drangler config levers wrangler.jsonc --check
config  wrangler.jsonc

lever                declared               state
-------------------  ---------------------  ---------------------------------------------------------
FILES_PUBLIC_URL     https://files.example  mirrored public files are linked at https://files.example
ASSET_AGGREGATES     unset                  a stored page keeps the tags Drupal emitted
SWEEP                1                      on
SWEEP_ROWS_FRACTION  unset                  0.25 of each daily meter

files origin  https://files.example
answered      yes, HTTP 404

notes
  - any status counts as an answer here; an R2 bucket origin has no object at / and a 404 there is normal
```

**`FILES_PUBLIC_URL` is an option, not a recommendation.** Unset, every file is served through the
Worker, which is correct and costs one Worker request per file. Set to an R2 custom domain fronting
the `FILES` bucket, a public file that has already mirrored is linked at that origin and costs no
Worker request. A `private://` file never gets the external URL at any setting, and a public file
that has not mirrored yet keeps its Worker URL. Nothing else in drangler depends on it.

`--check` requests the configured origin and reports what answered. Any status counts as an answer: a
bucket origin holds no object at `/`, so a 404 there proves DNS, TLS and the custom domain are
working. An origin that does not answer is reported and the command still exits 0, because the site
serves those files through the Worker either way.

`ASSET_AGGREGATES` substitutes the build's per-library CSS and JS aggregates into a stored page, and
only the value `1` turns it on. It needs `bun run assets:agg` to have written `assets/agg/`; without
that manifest no library matches and the substitution changes nothing, which the report notes when
the lever is on and the manifest is not beside the assets directory.

Anything else in `vars` is echoed as declared, without a verdict. A var whose name looks like a
credential is reported as `set` and never printed.

**This reads the config, so it reports what a deployment declares.** `ASSET_AGGREGATES` is the one of
the four on the worker's `KV_OVERRIDABLE` list, so a `settings` key in the `CONFIG_KV` namespace can
turn it on or off on a running site without a redeploy, and that override wins over the value here.
The other three reach the site only as deployed vars.

---

## Eligibility

`drangler migrate eligibility` answers whether a site can move in a given direction today, and what
would have to change first. Four verdicts, and the fourth is why the exit set has four values.

| verdict           | means                                                             | exit |
| ----------------- | ----------------------------------------------------------------- | ---- |
| `GO`              | no blocker, no warning, and every criterion reached a measurement | `0`  |
| `GO WITH CHANGES` | no blocker, at least one warning, every criterion measured        | `3`  |
| `NO`              | at least one blocker                                              | `3`  |
| no verdict        | a criterion could not be measured at all                          | `1`  |

```sh
drangler migrate eligibility --survey survey.json
drangler migrate eligibility --to vps --survey survey.json --json
```

A criterion that could not be measured is exit `1`, never a `GO` with a caveat. `--assume-worst`
scores each one as a blocker and produces a `NO` with a reason, for a script that must have an
answer. **Every finding names the field it was read from**, so a verdict can be followed back to a
byte.

The `to vps` direction reads a real `/export` envelope: whether the route is reachable with the owner
token, whether the worker itself calls the dump replayable, which tables come back as schema, and how
many `cfw_file_chunk` rows are in it. It also emits the substitution table as data, because a user
changes every entry by hand:

| what the site runs on drupflare                    | what a VPS uses                        |
| -------------------------------------------------- | -------------------------------------- |
| `Drupal\drupflare\Cache\CfwCacheBackendFactory`    | `cache.backend.database`               |
| `Drupal\drupflare\Lock\CfwLockBackend`             | `Drupal\Core\Lock\DatabaseLockBackend` |
| `Drupal\drupflare\Plugin\Mail\CfwMail`             | `php_mail`, or the `smtp` module       |
| the `cfw_do_sqlite` driver block in `settings.php` | a real `$databases` entry              |

`drangler migrate eligibility --to vps --json` carries the whole list.

---

## Migrating Under Traffic

A migration that assumes a quiet source is a migration for a site nobody uses. What makes it safe is
a read-only window with a delta pass that narrows it, not a delta pass that removes it.

```sh
drangler migrate cutover --checklist
```

That prints the steps and ticks none of them. Every item is something only the person doing the
cutover can observe, and a checklist that ticks itself is one nobody reads.

The second dump carries the tables Drupal's own state inventory calls authoritative, minus the ones
that must never cross:

```sh
drangler migrate delta
```

`sessions` is dropped and everybody logs in again; rows minted on the source are signed against a
different `hash_salt`, so on the target they neither work nor fail visibly. `semaphore`, `flood`,
`queue` and `batch` go for their own reasons, each printed with the table.

**`sequences` is copied and then re-seeded.** That is the one arithmetic step in the procedure and
the one that fails silently if it is skipped: the first new node on the target collides with a row
the delta brought over, and nothing errors until the two meet. `migrate delta` prints the statement.

Three things no mechanism catches, and the checklist says so rather than implying otherwise: writes
the source accepted between the last dump read and maintenance mode, a visitor mid-form whose
`form_build_id` was minted against the source's salt, and anything the source's cron was part way
through.

### Resuming

Every long step records where it got to, in `.drangler/migration.json`:

```sh
drangler migrate survey --host deploy@old.example --root /var/www/html --out survey.json --resume
drangler migrate export --chunked --out worker.sql
drangler migrate export --resume --out rest.sql
drangler migrate install --db site.sqlite --resume
```

`export --chunked` pulls the dump through the worker's own cursor, so a dropped connection loses a
chunk rather than the dump. A resume against a checkpoint from a different migration exits `2` and
names both fingerprints; there is no `--force`, because two migrations spliced together produce a
database that looks whole and is not.

Every retry terminates on an OBSERVATION rather than on a count. An export chunk that comes back with
the cursor it was given is `export-stalled`; an updb beat that leaves the cursor where it was is
`updb-stalled`; ssh retries only a transport failure and stops the moment the step produced output.

---

## Diagnosing

`drangler doctor` is unchanged and looks at nothing on disk. Two flags widen it:

```sh
drangler doctor --source deploy@old.example --root /var/www/html
drangler doctor --site https://my-site.example
```

`--source` runs the same read-only survey `migrate survey` issues and scores what came back: a dead
PHP, an absent drush, a Drupal that did not bootstrap, a database that reported a driver and then
refused a connection, a files directory that is not there, and a root drush bootstrapped somewhere
else. None of them is auto-repairable, because drangler is read-only against a VPS by construction.

`--site` reads every owner route that reports a state and scores thirteen of them. **A check that did
not run gets its own block**: an owner route that did not answer and a check that passed are
different facts, and collapsing them is what makes a report a guess.

---

## Errors

Every error carries a code, an exit, whether a retry could work, and what to run next.

```sh
drangler status my-site.example --json
# {"ok":false,"error":{"code":"probe","message":"...","retryable":true,"next":null}}
```

Under `--json` stdout parses on the failure path too, so a CI step does not have to branch on the
exit code before it can parse. `retryable` is about the operation rather than the network: a 503 from
a warming site is retryable, a 401 is not. `next` is a command, never advice.

No stack traces. An exception that is not one drangler raised becomes `internal` with its message and
a line saying `--verbose` prints the rest.

---

## Commands

| Command                    | What it does                                                                 |
| -------------------------- | ---------------------------------------------------------------------------- |
| `init`                     | Connect this machine to a site and write down where it went                  |
| `build`                    | Clone `drupflare/worker` and build it; `--project` builds a composer project |
| `validate`                 | Everything that has to hold before `dev` or `deploy` will work               |
| `dev`                      | Build if needed, check, then run a local Drupal                              |
| `deploy`                   | Build if needed, check, then deploy to your Cloudflare account               |
| `update [worker]`          | Move a checkout to another version, and the worker running it                |
| `status <target>`          | What is deployed: plan, generation, claim state, diagnostics                 |
| `doctor`                   | Preflight the toolchain, the credential and the config resolution            |
| `health <target>`          | Probe a deployed worker or a VPS Drupal and report what answered             |
| `heal <target>`            | Report the repair ladder, and perform the repairs a route allows             |
| `reconcile <target>`       | What a site still owes the shipping pack, and drive the steps                |
| `sweep <target>`           | Coverage of the addressable space, and what the governor decided             |
| `audit <target>`           | The site's owner audit log, and `--verify` to recompute its hash chain       |
| `site claim <target>`      | Mint the administrator password and the owner token                          |
| `recover-token <target>`   | Replace a lost owner token by proving write access to the account            |
| `site updb <target>`       | Read the Drupal update chain, and drive one beat of it                       |
| `site invalidate`          | Purge a site cache, by tag or by bumping the generation                      |
| `login`                    | Sign in to the dashboard in the browser, or store an API key                 |
| `logout`                   | Revoke the stored dashboard key and delete every local copy                  |
| `whoami`                   | The dashboard account, organization and key in use                           |
| `sites list`               | The sites of the organization, through the dashboard                         |
| `sites info <site>`        | One site, by id or name                                                      |
| `sites create`             | Create a site; the dashboard answers with an operation                       |
| `sites upgrade <site>`     | Update a site to the current release, through the dashboard                  |
| `sites rollback <site>`    | Put the code of an earlier release back, through the dashboard               |
| `sites health <site>`      | The dashboard's health tree for a site; exit 3 unless healthy                |
| `sites link <site>`        | Write the dashboard site into `drangler.json`; `sites unlink` removes it     |
| `sites push [path]`        | Push a worker build or Drupal custom code to the linked site                 |
| `sites revisions`          | The code history of a site; `sites revert <id>` puts one back                |
| `sites rename`, `cleanup`  | Rename a site found on a box; remove what a failed create left               |
| `backups …`                | List, create, verify and restore backups of a dashboard site                 |
| `restore-points …`         | Saved copies and the point-in-time window                                    |
| `modules …`                | Search, check, install, enable and remove modules; set the default theme     |
| `config get`, `set`, …     | Read, change and undo the runtime settings of a dashboard site               |
| `environments …`           | List, create and delete staging and dev copies                               |
| `previews …`               | List, create and delete temporary previews                                   |
| `remotes …`                | List the repositories attached to a site and pull one                        |
| `budget …`, `usage`        | The spend budget and the views of a site or the organization                 |
| `domains …`                | List a site's domains; attach and release print the dashboard link           |
| `keys list`                | The API keys of the organization                                             |
| `ops list <site>`          | The operations of a site, newest first                                       |
| `ops watch <id>`           | Follow an operation until it ends                                            |
| `ops retry <id>`           | Start a failed operation again as a new one                                  |
| `site upgrade <target>`    | Deploy, wait for the replay, then run the update chain                       |
| `modify …`                 | Develop a module against a site, one revision at a time                      |
| `domain add <host>`        | Map a hostname to the site and add its Custom Domain route                   |
| `domain remove <host>`     | Remove a hostname's mapping and route                                        |
| `domain list`              | Every mapped hostname and every route                                        |
| `config check <file>`      | Score a wrangler config against known-bad deployments                        |
| `config levers <file>`     | The optional levers a config declares, and the state of each                 |
| `config where`             | Which file supplied each setting, and which files were searched              |
| `cf whoami`                | Which Cloudflare credential drangler would use                               |
| `cf workers`               | List the account workers, and compare against a saved baseline               |
| `cf cpu <capture>`         | Summarise a `wrangler tail` capture, refusing an untrustworthy one           |
| `cf plane`                 | Which plane the credential reaches, and what it cannot do                    |
| `cf deploy <worker>`       | Upload a built Worker; the module set is replaced whole                      |
| `cf delete <worker>`       | Delete a Worker from the account                                             |
| `cf fork <src> <dest>`     | Copy a Worker configuration onto a new name                                  |
| `cf settings <worker>`     | Compatibility settings, tags and bindings                                    |
| `cf bindings <worker>`     | List a Worker bindings                                                       |
| `cf secret <worker> …`     | List, set or remove a secret; values are never printed                       |
| `cf assets <worker>`       | Upload a whole asset tree; a path left out of it is deleted                  |
| `cf versions <worker>`     | List the versions the platform still holds                                   |
| `cf rollback <worker> <v>` | Re-point a Worker at a version it already holds                              |
| `secrets scan <paths...>`  | Find credentials in a dump or a tree, without printing them                  |
| `preview`                  | Make a working duplicate of a VPS site with read-only commands on the VPS    |
| `migrate eligibility`      | Can this site move in this direction today, and what would change            |
| `migrate delta`            | The second dump table set, and the re-seed that fails silently               |
| `migrate cutover`          | The steps a human confirms, ticked by nobody                                 |
| `migrate files`            | Write the managed files in a dump back onto a filesystem                     |
| `migrate survey`           | Read a VPS Drupal over SSH: versions, database, modules, files               |
| `migrate plan`             | Score a survey and order the work, in either direction                       |
| `migrate export`           | Pull a deployed site's database out through `/export`                        |
| `migrate convert`          | Convert a dump between MySQL and SQLite, or PostgreSQL into SQLite           |
| `migrate install`          | Land a migrated database or asset in a workspace, with a backup              |
| `migrate restore`          | Put a backup set back where it came from                                     |

Every command takes `--json` and prints the same object its text render is built from.

**What writes, and where.** `build`, `migrate install` and `update` write to a local workspace;
`domain add` and `domain remove` edit the workspace's `wrangler.jsonc` and write `CONFIG_KV` through
your own `wrangler`;
`dev` and `deploy` hand the terminal to your own `wrangler`. `site`, `heal --release`, `modify`,
`reconcile --run` and `sweep --run` write to a live site, each needs the owner token, and each one
that changes what visitors get needs `--yes` as well. `sites create`, `sites upgrade`,
`sites rollback`, `sites push`, `sites revert`, `ops retry` and the owner commands write through the
dashboard with an API key and need no owner token. `sites link` and `sites unlink` write the
project `drangler.json`. Nothing in drangler deletes a file or a directory.

`reconcile --run` and `sweep --run` are the two exceptions to the `--yes` rule, and both do exactly
what the site's own alarm chain does unattended: drive one reconciliation step, take one sweep step.
A consent flag on either would gate an operator out of accelerating work the site is already doing on
its own schedule.

---

## Workspaces

A workspace is a checkout of [`drupflare/worker`](https://github.com/drupflare/worker) with its
generated tree in place: the Drupal packs and the PHP interpreter, neither of which is in the
repository. `drangler build` produces one in four steps, of which `refresh` is opt-in.

| Step      | Command                          | Skipped when                        |
| --------- | -------------------------------- | ----------------------------------- |
| `clone`   | `git clone --depth 1 --branch …` | the workspace is already a checkout |
| `refresh` | `git fetch` + `merge --ff-only`  | not asked for, with `--refresh`     |
| `install` | `bun install`                    | `node_modules` is populated         |
| `hydrate` | `bun run hydrate`                | every generated artifact is on disk |

**Each step asks the disk whether its output exists, not a lock file whether it ran.** So an
interrupted build resumes at the step that did not finish, a finished one downloads nothing, and
`drangler dev` twice in a row clones once.

Where the workspace goes, in order: `--workspace`, then `DRANGLER_WORKSPACE`, then the working
directory when that is itself a worker checkout, then `.drupflare/worker` under it. `--source` and
`DRANGLER_WORKER_SOURCE` change where the clone comes from and take a local path as readily as a
URL, which is how a fork or an offline copy is used.

`--refresh` runs `git fetch` and `git merge --ff-only`, and refuses outright when the checkout has
uncommitted changes in it. `--force` re-runs `install` and `hydrate`; it never re-clones, because
that would mean deleting a tree.

### Prerelease builds

An unstated build clones the newest release tag, because a release always has its payload.
`--edge [branch]` (or `DRANGLER_WORKER_EDGE`) takes a prerelease instead: it clones the tip of the
branch, `master` when none is named, and runs `bun run hydrate --dev=<branch>`, which downloads the
worker's rolling payload for that branch from the CDN (`payloads/dev-master/` and its siblings,
replaced on every push) instead of building the artifacts from source. It works on `build`, `dev`,
`deploy` and `preview`, and `DRANGLER_PREVIEW_EDGE` answers it for `preview`.

The bytes are a branch tip, so the next push replaces them and two runs an hour apart can differ.
`--edge` refuses `--from` and `--from-source`, which name other bytes, and a `--ref` that names
another branch. It combines with `--payload-only`, which fails the build when the dev line has no
payload for the branch. A checkout older than the worker's `--dev` flag ignores it and resolves its
payload the ordinary way, which lands the dev line only when no release answers.

---

## Validation

`drangler validate` runs five checks against a workspace. Each one reports a fix, and a check that
could not be made is reported as such rather than as a pass.

| Check       | What it proves                                                            | Runs for    |
| ----------- | ------------------------------------------------------------------------- | ----------- |
| `workspace` | `package.json` names `@drupflare/worker`                                  | dev, deploy |
| `artifacts` | every generated path is on disk, interpreter included                     | dev, deploy |
| `config`    | the wrangler config carries none of the blockers this project has shipped | dev, deploy |
| `scrub`     | the per-file pack carries no seeded secret                                | deploy      |
| `bundle`    | `wrangler deploy --dry-run` fits the Worker size limit                    | deploy      |

**`dev` gates on three of them and `deploy` on all five**, because `wrangler dev` bundles locally and
never uploads: the size ceiling does not apply to it and it publishes no pack. `--only` runs a
subset; `--skip-validate` on `dev` or `deploy` bypasses the gate entirely.

The size figure is the one `wrangler deploy` prints, not a local gzip. The interpreter list is read
out of the config's own `php-binary` alias and the seam it points at, so a checkout whose alias
resolves to the fallback binary is reported rather than deployed. The pack check runs the checkout's
own `assets:scrub:check`; drangler does not open the pack.

Exit `3` means a check ran and found something, and `1` means a check could not run. A CI step can
read the status instead of grepping the output.

---

## Preview

`preview` makes a working duplicate of a VPS site on drupflare in one command. Every command it sends
to the VPS is read-only. Drupal on the VPS may still refresh its own caches and rebuild its theme list
when drush starts. A `--source-url` check views pages the way any visitor does, so a Drupal that has
never rendered them creates its cache tables, its private key and a log entry on the first view, and
automated cron can run.

```sh
drangler preview --host deploy@old.example
```

`--root` is optional. Without it, preview finds the Drupal docroot from the host's web server
configuration, so a site that lives in an unusual place, runs from a composer root above the docroot,
or sits under a multisite `sites/` directory is found from evidence on the host, not from a
convention. It runs twelve steps, and asks before each one:

1. Find the site on the host: read the Apache or nginx virtual hosts, take the docroot that looks
   like Drupal, find the composer root and the project's `vendor/bin/drush`, work out the web user
   and the site directory, and name the source with a short id. `--site <hostname>` picks one when
   the host serves several.
2. Survey the source over SSH, the same read-only commands as `migrate survey`, run as the web
   user.
3. Score the move. A blocker stops the run here.
4. Stream the database back with `drush sql:dump` on stdout.
5. Stream `sites/<dir>/files` back as a tar, and the private files directory when drush reports one.
6. Stream `modules/`, `themes/`, `profiles/` and `libraries/`. Text files travel as the site's
   installed code; binaries are listed in `code-skipped.txt`.
7. Read `$config` and `$settings` from `settings.php` and `settings.local.php`, the source's
   `composer.lock`, the site's `.htaccess`, and the docroot files a browser fetches by name, such as
   verification pages, `ads.txt` and `.well-known/`. The streamed code is scored here for Drupal 11
   support, extension calls and the settings below; a blocker stops the run.
8. Read the application state kept in Redis. The database dump cannot hold it, so one fixed
   read-only script lists the keys outside Drupal's cache bins (at most 5,000 keys, 64 KiB each).
9. Convert the dump to SQLite (MySQL, MariaDB or PostgreSQL), store the uploads and the code in the
   same database, put the Redis keys into `key_value_expire` for the worker's `\Redis` stand-in, and
   blank the credentials the database holds (see below).
10. Install that database into a preview workspace of its own and repack it.
11. Bring the duplicate up on `wrangler dev`, or deploy it with `--deploy`, then claim it with
    `--migrated` semantics and run its database updates. Composer libraries the duplicate lacks are
    installed from the registry, and `--follow` repositories are added and pulled. The owner token
    is kept in `owner-token` under `--out`.
12. Check it: node and managed-file counts against the survey, then `/`, `/user/login`, one public
    file and every `--check` path against the running duplicate.

`--dry-run` prints the plan in three parts: the numbered steps it will ask about, the **read-only
commands on the host**, which run on the server over SSH, and the **local commands**, which run on
your computer. Nothing is executed. A host command marked with a placeholder, such as the private
files stream, names a path only the live run discovers.

Every command sent to the host passes a read-only allow-list first: `php`, `du`, `find`, `readlink -f`, `tar`
creating to stdout, `cat` of the settings files, `composer.lock` and `.htaccess`, and the read-only drush
commands, with `sql:query` limited to `SELECT`. Redirection, `--result-file` and anything else not on
the list are refused before they reach the host.

| Flag                        | What it does                                                                                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run`                 | Print every step and command, and run none of them                                                                          |
| `--root <path>`             | The Drupal docroot, when you would rather not have it found                                                                 |
| `--site <hostname>`         | Which site to take when the host serves several                                                                             |
| `--full`                    | Run every step after typing the host name once                                                                              |
| `--confirm <host>`          | Run every step with no prompt; the value must name the host, as typing it would                                             |
| `--check <path...>`         | Pages to compare with the source, beside `/` and the login page                                                             |
| `--follow <module=repo...>` | Keep a module current from a git repository, as `mantle2=earth-app/mantle2`                                                 |
| `--follow-interval <min>`   | Minutes between polls of a followed repository (default 5, the least the worker allows)                                     |
| `--carry-key <name...>`     | Carry a credential into the duplicate instead of blanking it                                                                |
| `--hold-mail`               | Local only: queue the duplicate's mail and never send it                                                                    |
| `--edge [branch]`           | Build the duplicate's worker from a branch tip and its CDN payload, not a release                                           |
| `--plan <free\|paid>`       | The Workers plan the duplicate models; read from the account with `--deploy`                                                |
| `--deploy`                  | Deploy as `drupflare-preview-<host>-<source id>` behind Cloudflare Access                                                   |
| `--access-email <email>`    | With `--deploy`, who may open the copy; defaults to the wrangler login                                                      |
| `--source-url <origin>`     | The live site; each checked page must answer with the same status as there (`{host}` is each site name under `--all-sites`) |
| `--out <dir>`               | Where the dump, the files and the workspace go (`.drangler/preview/<host>-<source id>`)                                     |
| `--all-sites`               | Preview every site the docroot serves, one duplicate each; needs `--login`                                                  |
| `--login <user>`            | Sign in on the duplicate and drive create, edit, upload twice and logout                                                    |
| `--expect-uuid <uuid>`      | Refuse unless the source site has this UUID                                                                                 |
| `--workspace-from <dir>`    | With `--all-sites`, a hydrated worker checkout copied for each site                                                         |
| `--port <n>`                | The local port for `wrangler dev`                                                                                           |

`preview` needs worker 1.0.4 or later in its workspace and refuses an older checkout before
installing, naming the `drangler update` command that moves it. The duplicate uses its own workspace
under `--out`, so the checkout you deploy your own site from is not touched. A deployed preview is
removed with `wrangler delete --name drupflare-preview-<host>-<source id>`.

The source id is a short hash of the host, composer root, docroot and site directory, so two sites
behind one SSH alias get two workers. A host deployed under v0.3.0 was named
`drupflare-preview-<host>`. Redeploying it now creates a second worker with the id suffix, and the
old one keeps running. Nothing migrates it; delete it with `wrangler delete --name
drupflare-preview-<host>` once the new one is checked. A `--dry-run` prints the name with
`<source-id>` in place of the id, which only a live run can read.

### Several sites and the workflow check

`--all-sites` reads every site under the docroot from `sites.php` and the `sites/` directories.
A host name that `sites.php` maps to a site already listed is an alias of it and gets no duplicate.
Each site is previewed in its own folder under `--out`, and `fleet.json` there records every site
as pending, running, done, failed or unknown, under a plan digest and an epoch. Run the same command
again after a failure or a kill: sites whose `receipt.json` says `verified` are left alone, and the
rest run again in a new `attempt-N` folder. A state file written for a different set of sites is
refused.

`--login <user>` reads the password from `DRANGLER_PREVIEW_PASSWORD`. After the status checks it
signs in, creates a node, edits it, uploads two images in separate saves, compares each stored file
with the bytes sent, and logs out. The run writes content into the duplicate, never the source.
`receipt.json` moves from `sealed` to `claimed`, and to `verified` only when every step passed.

When ssh exits 255 the command may or may not have run. drangler sends it again and reports the
outcome as unknown, with the checksum of what the first attempt wrote and whether the retry
matches it.

### Answering without a prompt

Every decision has a flag, a `DRANGLER_PREVIEW_<NAME>` variable, and a prompt on a terminal. A flag
wins over a variable, and anything still open is asked on a terminal and refused without one, so a
CI step never hangs. Lists are comma separated and booleans are `1`.

| Variable                           | Same as                    |
| ---------------------------------- | -------------------------- |
| `DRANGLER_PREVIEW_ROOT`            | `--root`                   |
| `DRANGLER_PREVIEW_SITE`            | `--site`                   |
| `DRANGLER_PREVIEW_CONFIRM`         | `--confirm`                |
| `DRANGLER_PREVIEW_PLAN`            | `--plan`                   |
| `DRANGLER_PREVIEW_CHECK`           | `--check`                  |
| `DRANGLER_PREVIEW_FOLLOW`          | `--follow`                 |
| `DRANGLER_PREVIEW_FOLLOW_INTERVAL` | `--follow-interval`        |
| `DRANGLER_PREVIEW_CARRY_KEYS`      | `--carry-key`              |
| `DRANGLER_PREVIEW_ACCESS_EMAIL`    | `--access-email`           |
| `DRANGLER_PREVIEW_DEPLOY`          | `--deploy` (set to `1`)    |
| `DRANGLER_PREVIEW_HOLD_MAIL`       | `--hold-mail` (set to `1`) |
| `DRANGLER_PREVIEW_EDGE`            | `--edge` (`1` or a branch) |
| `DRANGLER_PREVIEW_LOGIN`           | `--login`                  |
| `DRANGLER_PREVIEW_EXPECT_UUID`     | `--expect-uuid`            |
| `DRANGLER_PREVIEW_PASSWORD`        | the `--login` password     |

```sh
DRANGLER_PREVIEW_CONFIRM=old.example DRANGLER_PREVIEW_FOLLOW=mantle2=earth-app/mantle2 \
  drangler preview --host deploy@old.example
```

### What preview decides for you

**Credentials are blanked.** Sites that keep secrets in Drupal config, through the Key module's
`config` provider or in `smtp.settings` and OAuth client settings, carry them in the database, and a
copy holding live keys can act as production: write to a cloud API, call a payment provider, push to
real devices. Preview finds every credential-bearing value in the converted database and in the
literal `$config` overrides, empties each one through the `DRUPAL_CONFIG` override at runtime, and
lists them by name. Nothing is rewritten in the database, and a public certificate is left alone.
`--carry-key mantle2_api_key` restores one by key id, config name or `config:leaf`. A copy with a
blank key can still read, and anything that needs the key fails closed.

**CSS and JS aggregation is turned off.** Drupal's own aggregation reads stylesheets with the
interpreter's file functions, and those files are served by the asset layer, so an aggregate comes
back as a licence header and the page loses its theme. A production site has aggregation on, often in
`settings.php`, and `$config` outranks anything the worker registers, so preview sets
`system.performance` `css.preprocess` and `js.preprocess` to false in `DRUPAL_CONFIG` every time and
says so when the source had them on. The worker aggregates at the edge instead.

**Mail leaves through the worker.** A Mail System sender such as `SMTPMailSystem` opens its own
socket, which a Worker cannot do, so preview points `mailsystem.settings` at the worker's mail layer.
With the credentials blank that layer has no relay, so a copy sends nothing until you configure one.
`--hold-mail` goes further for a local run: messages queue in `cfw_mail_queue` and are never sent, so
a verification code can be read from the queue. It is refused with `--deploy`, where the queue would
grow without limit.

**Redis state comes along.** Keys outside the cache bins, such as mailed tokens and markers that stop
a notification repeating, are read with a fixed script and written into the site's own database, where
the worker's `\Redis` stand-in serves them. The stand-in answers the phpredis calls a module makes; a
command it cannot answer throws `RedisException`.

**A deploy is private.** `--deploy` creates a Cloudflare Access application on the `workers.dev`
hostname, with a service token and a policy for one email, before the first upload. A placeholder
with no data goes up first, the real worker follows only once the edge turns visitors away from the
placeholder, and the secrets and the claim wait for a second check. The copy is claimed with the
service token. The copy joins no fleet: the worker's `FLEET_DB` binding is removed from the preview's
own workspace config, so it never registers in, or warms sites from, a fleet database on your account.
The token needs Access: Service Tokens Edit and Access: Apps and Policies Edit
on the account. Nothing in DNS changes. If the source answers a path from your own Cloudflare Access, that path is reported as
not compared, since the edge answered for the source there.

**A first boot can take a few tries.** A fresh Durable Object replays the whole database on its first
boot, and a wrangler older than 4.129.1 ends `wrangler dev` with an empty error when a request
arrives while the site is still booting its second interpreter. The replay resumes, so preview starts
wrangler again, up to five boots, and counts the site up after two answers in a row. A worker
checkout of 1.0.4 or later installs a wrangler without the defect and needs no second boot.

**A followed module stays current.** `--follow mantle2=earth-app/mantle2` adds the repository to the
duplicate after it is claimed, mounted where the carried module already sits, and the worker polls it
every five minutes. A public repository needs no token. The repository's `vendor/` is never
delivered, so a commit that adds a composer dependency needs `drangler build --project` in the
module's own CI.

**Missing libraries are installed.** Composer libraries the source locks and the duplicate lacks are
installed from the registry after the claim; any that fail are listed in `composer-missing.txt` as
`drangler modify require` commands.

Literal `$config` values are carried as a `DRUPAL_CONFIG` secret: in the workspace's `.dev.vars` for
`wrangler dev`, and through `wrangler secret bulk` on `--deploy`. They are never printed. An override
set by an expression, such as `getenv()`, is named in the report and left for you to set.

A literal `$settings['redis.connection']` (host, port, password) becomes `REDIS_URL`, written the same
way; the port defaults to 6379 when unset. Memcache settings are dropped, since the worker picks its
own cache backends. `s3fs` and flysystem settings are reported and not translated: the files move to
the drupflare file store or an R2 binding. Only literal assignments are read, and a value set by an
expression is named in the report.

Redirects and headers in the site's `.htaccess` become the worker's `REDIRECTS` and
`RESPONSE_HEADERS` levers, carried the same way as `DRUPAL_CONFIG`. The headers are also written to
`assets/_headers`, because static files are answered before the worker runs. Lines identical to the
`.htaccess` drupal/core ships are skipped. What translates:

| Source                                     | Becomes                                |
| ------------------------------------------ | -------------------------------------- |
| `RewriteRule ^old$ /new [R=301,L]`         | a redirect from `/old`                 |
| `RewriteRule ^blog/(.*)$ /news/$1 [R=301]` | a redirect from `/blog/*` to `/news/*` |
| `Redirect 301 /a /b`, `RedirectPermanent`  | `/a` and everything under it           |
| `RedirectMatch 301 ^/promo$ https://...`   | a redirect from `/promo`               |
| `Header [always] set Name "value"`         | a header on every response             |

A rewrite with a `RewriteCond`, a real regular expression, an internal rewrite, `Header` inside
`<Files>` or `<If>`, `ErrorDocument` and anything else are written verbatim to
`server-rules-unparsed.txt`. nginx configuration is not read.

Composer libraries the source uses and the duplicate's tree lacks are listed in
`composer-missing.txt` as ready `drangler modify require` commands. Drupal modules and themes are not
in that list, because their code travels in step 5.

The hostnames the source trusted are read from `$settings['trusted_host_patterns']` and written to
`domains.txt` as `drangler domain add` commands. A pattern that matches more than one host, such as
`^.+\.example\.com$`, is listed for you to choose a hostname by hand.

Derived image styles and the aggregated CSS and JS are not copied; Drupal rebuilds them on demand. Of
the docroot files, only static types are carried, so a stray `backup.sql` or `.env` in a docroot is
never republished.

---

## Migrating to Workers

`migrate survey` runs fourteen read-only commands over SSH and folds them into one record: PHP version and
loaded extensions, Drupal version and install profile, database driver and size (MySQL or PostgreSQL), the public files
directory, the enabled module list, the node count and the image style count.

`--dry-run` prints the command plan and connects to nothing, so the list can be reviewed before an
SSH key is handed over:

```sh
drangler migrate survey --host deploy@old.example --root /var/www/html --dry-run
```

`--replay <transcript.json>` drives the same survey from recorded output, which is how a survey
captured on a machine that can reach the host gets re-planned anywhere.

`migrate plan` scores that survey. Findings come in three severities and each one carries its
mechanism:

| Finding                 | Severity | What it means                                                                     |
| ----------------------- | -------- | --------------------------------------------------------------------------------- |
| `db-driver`             | varies   | MySQL, MariaDB and PostgreSQL convert; SQLite needs nothing; anything else blocks |
| `incompatible-modules`  | blocker  | MongoDB storage, and Memcache until it is uninstalled: native extensions          |
| `handled-modules`       | warning  | ImageMagick, optimisation binaries, composer updaters, the MongoDB logger         |
| `service-modules`       | warning  | Redis, Solr, Backup & Migrate: runnable, nothing provisions them                  |
| `php-version`           | warning  | the source runs older than the interpreter the destination runs                   |
| `drupal-version`        | varies   | Drupal 10 warns, 9 and below block, a different 11.x pin is a note                |
| `module-core-compat`    | warning  | enabled modules whose `.info.yml` does not admit Drupal 11 (needs `--code`)       |
| `extensions-called`     | varies   | a called extension the build lacks; blocks when composer declares it, unguarded   |
| `extensions-declared`   | note     | `ext-*` in composer that no call site uses                                        |
| `settings-memcache`     | note     | memcache settings are dropped                                                     |
| `settings-redis`        | varies   | `redis.connection` becomes `REDIS_URL`; a value set by expression warns           |
| `settings-s3`           | warning  | `s3://` settings are not translated                                               |
| `ext-archive`           | varies   | `zip` is a note, because a stand-in serves `ZipArchive`; `Phar` warns             |
| `image-transforms`      | warning  | styles times files against a 5,000/month Cloudflare Images cap                    |
| `files-payload`         | warning  | public files exceed the 25 MiB per-asset ceiling the pack is built to             |
| `database-size`         | warning  | large enough to meet the 100,000-character statement ceiling                      |
| `regeneration-ceiling`  | varies   | nodes against the free plan's rows-written budget                                 |
| `drush-absent`          | warning  | without drush most of the survey is blank and the plan scores nothing             |
| `shellout-undetectable` | note     | a module calling `exec()` cannot be found from a survey                           |
| `cron`                  | note     | system cron becomes a `*/5` Cron Trigger                                          |

Fields the survey did not measure are listed under **NOT MEASURED** rather than scored as passes.

A Drupal 10 source is a supported starting point. The worker runs Drupal 11, and its update chain
applies the schema updates: `drangler site updb` drives them, and `preview` runs them after the
claim. Each enabled contrib module needs a Drupal 11 release, which the plan can only check against a
code tree.

`--code <dir>` reads that tree from disk: `modules/`, `themes/`, `profiles/` and `libraries/`, the
nearest `composer.lock`, and `sites/default/settings.php`, from a Drupal root or a `preview` output
folder. With it the plan names modules without `^11` in `core_version_requirement`, and separates
each `ext-*` that composer declares from the ones the code calls. Calls are found by function and
class name and reported as `file:line`; a call through a variable or an alias is not seen.

**The destination's PHP version is stated on every plan, with where it came from.** Only `/php`
reports it and that route is diagnostic-gated, so on a correctly configured deployment it cannot be
read and the plan says `assumed`. `--target-php <version>` states it; `--site <origin>` reads it from
a deployment that does expose it. A figure that was not measured is never printed as though it was.

---

## Migrating Back to a VPS

```sh
drangler migrate plan --to vps
drangler migrate export --url drupflare.example --out worker.sql
drangler migrate convert --from sqlite --to mysql --in worker.sql --out vps.sql
```

`migrate export` reads `/export?body=1`, which is `dumpDatabase()` in `drupflare/worker`. Four things
about that path are worth knowing before relying on it:

- **`/export` needs the site owner token.** It sits on the owner tier: pass `--token`, or set
  `DRUPFLARE_OWNER_TOKEN`. The token is minted per site and returned once by `drangler site claim`;
  a lost one is replaced with `drangler recover-token`, which makes the old one stale. Without one
  the route answers 401 with a `WWW-Authenticate: Bearer` challenge, and drangler reports that as a
  missing credential rather than a missing route. `/restore` and `/sql` remain
  diagnostic-only, which is why there is no import counterpart to this command.
- **Some tables come back as schema with no rows.** Which ones is reported in the envelope's
  `structureOnly` field and printed verbatim; drangler does not restate the rule. `--all` includes
  their rows, and the worker answers 409 when that produces a dump it knows cannot be replayed.
- **Managed files are not in the export.** User uploads live outside the database and outside the
  Drupal pack; copy them separately.
- **The hash salt does not travel.** The shipped tree assigns an empty `$settings['hash_salt']` and
  the object mints one per site. A restored VPS needs its own, and links minted by the worker stop
  validating. A dump taken directly with `?secrets=1` is the exception: it also carries the SHA-256
  of the owner token, the Cloudflare OAuth token and the git tokens and webhook secrets, and an
  import onto a new site brings the same owner token and credentials with it. Store such a dump
  like a credential. A default dump carries none of them.

---

## Installing a Migrated Site

`migrate convert` writes a dump; `migrate install` puts the result into a workspace and backs up
whatever it replaces.

```sh
sqlite3 site.sqlite < vps.sql
drangler migrate install --db site.sqlite --repack
```

`--db` takes a SQLite database file, not a SQL dump, and `--repack` runs the checkout's
`bun run assets:sql` afterwards, which is what turns the database into the chunks the worker
replays. Without it the database is on disk and the site still serves the old one, which the report
says. `--asset <from>=<to>` lands any other file at a workspace-relative destination.

`--code <docroot>` carries the source's `modules/`, `themes/`, `profiles/` and `libraries/` inside the
database, the same way `preview` does. Use it when the site runs on a custom install profile or
custom modules: Drupal cannot boot without that code, a site that cannot boot cannot be claimed, and
the owner-authenticated `modify upload` needs a claimed site. Binary files are listed and left out.

Installing a database also empties its `cache_*` tables and stops the workspace publishing
`prefill.json`. A source site's cache bins hold a service container compiled against its own
docroot, and the prefill holds pages rendered from the site the worker ships with; either one would
be served in place of the migrated site. Drupal rebuilds the bins, and the site starts cold.

Three rules govern every write:

- **Backups come first, all of them, before a single byte is written.** Each one is verified by
  digest against the file it copied; a backup that does not read back stops the run before anything
  is overwritten.
- **A byte-identical file is neither backed up nor written.** Re-running an install does not fill a
  backup directory with files that never changed.
- **A backup set is restorable with one command.** `.drangler-backup/<timestamp>/backup.json`
  records every original path and digest, and `migrate restore --backup <dir>` verifies the whole
  set before it writes any of it.

```sh
drangler migrate install --db site.sqlite --dry-run # what would be written, and what backed up
drangler migrate restore --backup .drupflare/worker/.drangler-backup/20260815T031500000Z
```

---

## Dialect Conversion

`migrate convert` reads a `mysqldump` or a SQLite dump and writes the other, and reads a `pg_dump`
into SQLite. It refuses rather than
guesses: an unconvertible statement is an error naming the statement, and `--skip-unsupported`
downgrades that to a recorded skip.

| Handled                | Detail                                                                        |
| ---------------------- | ----------------------------------------------------------------------------- |
| statement splitting    | a scanner, so a semicolon inside serialized PHP does not split a row          |
| type mapping           | MySQL widths onto SQLite's storage classes, and SQLite's back out wide        |
| `AUTO_INCREMENT`       | becomes `INTEGER PRIMARY KEY AUTOINCREMENT`, with no duplicate key            |
| `KEY` and `UNIQUE KEY` | lifted into `CREATE INDEX`, renamed `<table>__<index>`                        |
| key prefix lengths     | added on the way to MySQL, which cannot index a TEXT column without one       |
| string escaping        | MySQL backslash escapes decoded, then re-encoded for the target               |
| values carrying NUL    | `CAST(x'..' AS TEXT)` into SQLite, a bare hex literal into MySQL              |
| blob literals          | `0xAB` and `x'AB'` swapped both ways, including the empty one                 |
| charset declaration    | `SET NAMES utf8mb4`, without which a 4-byte character is refused              |
| multi-row `INSERT`     | split one row per statement into SQLite, under `--no-split-rows`              |
| the statement ceiling  | a row over 100,000 characters is refused, because a Durable Object refuses it |

| Refused                                           | Why                                                   |
| ------------------------------------------------- | ----------------------------------------------------- |
| `CREATE TRIGGER`, `VIEW`, `PROCEDURE`, `FUNCTION` | the body is dialect-specific                          |
| `ALTER TABLE`                                     | SQLite supports a subset and the difference is silent |
| `INSERT ... ON DUPLICATE KEY UPDATE`              | no SQLite equivalent                                  |
| a type with no storage class, such as `geometry`  | mapping it would change what the column holds         |
| a row wider than the target accepts               | `--skip-unsupported` drops it and names the table     |

**A real Drupal 11 dump does not fit a Durable Object.** `cache_container` holds a single row far
over the 100,000-character statement ceiling, so a converted dump that looks complete replays into a
plain SQLite and dies part-way into the destination that matters. Conversion refuses those rows by
width and names them; `--skip-unsupported` keeps their schema and drops the rows. Which tables
breach it is a property of the site, so the ceiling is the rule rather than a table list.

Conversions that succeed but do not round-trip are reported as **lossy**: a dropped index prefix
length, a dropped `FULLTEXT` index, a SQLite `NUMERIC` given an invented scale, and a MySQL key
narrowed to the first 191 characters of a text column, which changes what uniqueness means.

### PostgreSQL

`--from pgsql --to sqlite` reads a plain-format `pg_dump`, with data as `COPY` blocks (the default)
or as `--inserts`. PostgreSQL is a source only.

```sh
pg_dump --format=plain --no-owner drupal > site.pg.sql
drangler migrate convert --from pgsql --to sqlite --in site.pg.sql --out site.sqlite.sql
```

pg_dump spreads a table across several statements, so the whole dump is read before anything is
written. A column whose default is `nextval(...)` and which is the whole primary key becomes
`INTEGER PRIMARY KEY AUTOINCREMENT`; the next insert continues from the largest stored id, so the
`setval` lines are not carried. `bytea` values in either output format become blob literals,
`boolean` becomes 0 or 1, and `::type` casts are removed outside string literals.

Reported as lossy: `CHECK` and foreign key constraints, expression and partial indexes, and the
compatibility functions Drupal's PostgreSQL driver installs. Refused: array types, triggers, and any
statement it does not recognise.

---

## Cloudflare Access

`cf whoami` resolves the credential in the order wrangler itself resolves it: `CLOUDFLARE_API_TOKEN`
first, then the `wrangler login` OAuth session. When there is neither it says which command to run.

`cf workers` lists the account's workers and compares them against a saved baseline:

```sh
drangler cf workers --save baseline.json
# deploy a throwaway worker, measure, tear it down
drangler cf workers --compare baseline.json
```

It exits 3 when the list differs, naming what was added and what went missing. The REST call needs a
token; the OAuth credential `wrangler login` writes cannot be read by anything but wrangler.

The Worker operations run on [`@drupflare/workforce`](https://github.com/drupflare/workforce), which
owns the envelope reading, the retry and the account-wide request budget.

```sh
drangler cf plane
drangler cf deploy api --directory dist
drangler cf settings api
drangler cf secret api put TOKEN --value "$TOKEN"
drangler cf versions api
drangler cf rollback api <version-id>
```

`cf rollback` re-points the deployment at a version the platform still holds and creates no new
version. Only the 100 most recent are reachable, and a rollback across a Durable Object lifecycle
change is refused rather than attempted.

`cf assets` uploads a whole tree. There is no partial form: a manifest that omits a path carries it
forward instead of deleting it, so a tree is the only shape that can express a removal.

`cf fork` copies a Worker's compatibility settings and bindings onto a new name, with the modules
taken from a local build. Secrets are never carried, because the API returns no value for one; the
report names the ones the fork will not have.

`cf cpu` reads a saved `wrangler tail --format json` capture and summarises cpuTime per execution
model, reporting the spread rather than a median alone. It refuses a capture holding stateless events
and no `durableObject` event: tail has been measured dropping those silently while the Workers
Observability API reported the same invocations, so a capture in that shape is an instrument failure
rather than a measurement.

---

## Exit Codes

| Code | Meaning                                                       |
| ---- | ------------------------------------------------------------- |
| `0`  | ok                                                            |
| `1`  | the check could not run                                       |
| `2`  | bad input                                                     |
| `3`  | the check ran and found something: blockers, secrets, a drift |

---

## Out of Scope

- **It does not delete.** No command removes a file, a directory, a worker, a site or a remote
  object. `logout` revokes the key drangler holds and removes its own stored copy.
  `build --force` re-runs the build steps and never re-clones; a workspace holding something other
  than a worker checkout is refused rather than cleared.
- **It does not hold a Cloudflare deploy credential.** `deploy` runs your `wrangler`, which uses the
  login you already have. drangler never reads it.
- **It does not force a rollback.** A site refuses one far more often than it agrees, and every
  refusal names its mechanism. `heal` prints the decision and stops there.
- **It does not write to a remote host.** The survey command plan is read-only by construction, and
  there is no counterpart to `migrate export` that posts to `/restore`.
- **Only `preview` moves files and code**, and only into the duplicate's own database.
  `migrate plan` emits the `rsync` line for a real move; `migrate install` lands a database and
  named assets, not a Drupal file system.
- **It does not build the Drupal packs.** Those are generated in `drupflare/worker`, where the
  hand-trimmed database that feeds them lives. `drangler build` runs that repository's own pipeline
  inside a checkout of it.
- **It does not read a per-file pack.** That format has one implementation, in `drupflare/worker`,
  and a second copy would drift from it. The pack check runs that repository's own scrubber.

---

## Testing

Two lanes. The gate is hermetic; the integration lane needs Docker.

```sh
bun run typecheck
bun run test # no network, no daemon
bun run test:coverage

bun run test:e2e       # against a real Drupal
bun run test:e2e:clone # the clone lane alone; no Docker, about ten seconds
bun run e2e:down       # remove the containers and their volumes
```

The gate covers argument parsing, config resolution, workspace resolution, step ordering, every
check's verdict and every command's report, with every external effect behind an injected seam: the
terminal, the filesystem, subprocesses, `fetch`, and the environment. No gate test opens a socket,
reaches a VPS, contacts Cloudflare, or clones a repository.

The integration lane boots MariaDB and a real Drupal 11 in Docker, runs the survey over a real SSH
connection, and drives a real Durable Object under `wrangler dev`. Both migration directions are
asserted byte for byte, and the comparator reads hex through a different path from the one that moved
the data. Alongside it, the clone lane builds a workspace out of the published `drupflare/worker`
with the real runner and the real filesystem, and the modify lane uploads a module into a site
running under `wrangler dev` and reads it back. `tests/e2e/README.md` covers the topology, the seed
corpus and its gaps, and the planted defects that prove the lane can fail.

Each lane skips when what it needs is absent and fails when the lane declares it: `REQUIRE_DOCKER=1`
for the Drupal half, `REQUIRE_CLONE=1` for the clone and modify halves, `REQUIRE_SIBLINGS=1` for the
checks that read `drupflare/worker`'s source beside this one.

---

## Related Repositories

| Repository                                                          | What it is                                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------------- |
| [`drupflare/worker`](https://github.com/drupflare/worker)           | Drupal 11 on Cloudflare Workers; the thing this migrates to |
| [`drupflare/cartridge`](https://github.com/drupflare/cartridge)     | running a blocking interpreter inside a Durable Object      |
| [`drupflare/durabledb`](https://github.com/drupflare/durabledb)     | the measured limits of Durable Object SQLite                |
| [`drupflare/untarl`](https://github.com/drupflare/untarl)           | tar and tar.gz extraction with no Node APIs                 |
| [`drupflare/stream-http`](https://github.com/drupflare/stream-http) | an `https://` stream wrapper for PHP builds with no sockets |

---

## License

MIT (c) Gregory Mitchell 2026. See [LICENSE](LICENSE).

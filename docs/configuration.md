# Configuration

Set global flags, environment variables and a project config file, and find where each token is
stored. This page also covers workspaces, `validate`, and the config checks.

## How a Setting Resolves

Every setting resolves in the same order, most specific first:

1. A flag, such as `--site`.
2. The environment variable for that setting, such as `DRANGLER_SITE`.
3. A `drangler.json` in the nearest directory above the working directory.
4. The global config at `$XDG_CONFIG_HOME/drangler/config.json`, or `~/.config/drangler/config.json`
   when `XDG_CONFIG_HOME` is not set.
5. The built-in default.

`drangler config where` prints which file or variable supplied each value and lists the files it
searched.

## The Project File

`drangler.json` holds the settings a project shares. It is meant to be committed, so it never holds
a token.

```jsonc
{
  "site": { "origin": "https://my-site.example", "name": "site" },
  "module": { "root": ".", "package": "mantle2" },
  "workspace": ".drupflare/worker"
}
```

| Key                                                         | Meaning                                                                |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| `site.origin`                                               | The site's origin, such as `https://my-site.example`.                  |
| `site.name`                                                 | The Durable Object identity, when the site does not resolve it.        |
| `module.root`, `module.package`                             | Where a module project lives and its package name, for `modify`.       |
| `workspace`                                                 | The `drupflare/worker` checkout to build in.                           |
| `account`                                                   | The Cloudflare account ID to act on.                                   |
| `dashboard.site`, `dashboard.organization`, `dashboard.url` | The dashboard site this project is linked to, written by `sites link`. |

`drangler init` writes this file after asking at most five questions. `drangler modify init` writes
the `module` block, and `drangler sites link` writes the `dashboard` block.

## Profiles

A profile is a named block that overrides settings for one environment. Put it under `profiles` in
either config file and select it with `--profile <name>` or `DRANGLER_PROFILE`.

```jsonc
{
  "site": { "origin": "https://my-site.example" },
  "profiles": {
    "staging": { "site": { "origin": "https://staging.example.org" } }
  }
}
```

If you name a profile that no config file defines, drangler stops and names the files it checked.
That error catches a typo before a command runs against the wrong site.

## Global Flags

These flags work on every command:

| Flag                | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `--json`            | Stdout is one JSON object, the same one the text output comes from. |
| `--quiet`, `-q`     | Suppress progress on stderr. The report still prints.               |
| `--verbose`, `-v`   | Print every subprocess and request line on stderr.                  |
| `--site <origin>`   | The site to act on. Always an origin, never a bare name.            |
| `--site-name <n>`   | The Durable Object identity, when the site does not resolve it.     |
| `--profile <name>`  | Which profile block to read.                                        |
| `--config-file <p>` | A config file to read instead of the search.                        |
| `--workspace <dir>` | The `drupflare/worker` checkout to work in.                         |
| `--account <id>`    | The Cloudflare account to act on.                                   |
| `--yes`, `-y`       | Confirm a change to something live without being asked.             |
| `--dry-run`         | Print the plan and execute nothing.                                 |
| `--timeout <ms>`    | The per-request timeout. Default 15000.                             |
| `--token <token>`   | The owner token. Also read from `DRUPFLARE_OWNER_TOKEN`.            |

`--quiet` and `--verbose` together is a usage error. Pass one of them.

`--site` takes an origin and has no default. A site works out its own identity from the host it
answers on. If you pass a bare word, drangler asks for `--site-name` instead.

## Environment Variables

| Variable                                         | Sets                                                                                            |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `DRANGLER_SITE`                                  | `--site`                                                                                        |
| `DRANGLER_SITE_NAME`                             | `--site-name`                                                                                   |
| `DRANGLER_PROFILE`                               | `--profile`                                                                                     |
| `DRANGLER_WORKSPACE`                             | `--workspace`                                                                                   |
| `DRANGLER_WORKER_SOURCE`                         | `--source`, where the worker is cloned from.                                                    |
| `DRANGLER_WORKER_REF`                            | `--ref`, the branch or tag to clone.                                                            |
| `DRANGLER_WORKER_EDGE`                           | `--edge`, the prerelease branch.                                                                |
| `DRANGLER_DOCKER_ARGS`                           | Extra arguments for the composer container in `build --project`. Default `--memory 4g`.         |
| `CLOUDFLARE_ACCOUNT_ID`, `CF_ACCOUNT_ID`         | `--account`                                                                                     |
| `DRUPFLARE_OWNER_TOKEN`                          | `--token`                                                                                       |
| `DRUPFLARE_API_KEY`                              | `--dashboard-key`                                                                               |
| `DRUPFLARE_DASHBOARD_URL`                        | `--dashboard-url`. Must be `https`, except for `127.0.0.1` and `localhost`.                     |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | A Cloudflare Access service token for a dashboard behind Access. Both must be set.              |
| `DRANGLER_PREVIEW_*`                             | The answers `preview` reads when a flag is not given. See [Preview a Copy](migrate/preview.md). |

## Where Tokens Live

drangler keeps two kinds of credential. Neither one goes in `drangler.json`.

**The owner token** authorizes the owner routes on one site. A command looks for it in this order:

1. `--token`
2. `DRUPFLARE_OWNER_TOKEN`
3. The system keychain, under the service `drupflare-owner-token` with the site origin as the account.
4. The global config, under `sites["<origin>"].ownerToken`, at mode `0600`.

`drangler site claim` stores the token in the keychain. A token already in the config file is not
copied into the keychain on first use. `drangler recover-token --store` replaces a lost token
explicitly. With no keychain on the machine, drangler prints one line on stderr and uses the config
file.

**The dashboard key** signs you in to the Drupflare dashboard. A command looks for it in this
order:

1. `--dashboard-key`
2. `DRUPFLARE_API_KEY`
3. The system keychain, under the service `drupflare-dashboard` with the dashboard origin as the
   account.
4. The global config, under `dashboards["<origin>"]`, at mode `0600`.

## Workspaces

A workspace is a checkout of [`drupflare/worker`](https://github.com/drupflare/worker) with its
generated files in place. The generated files are the Drupal packs and the PHP interpreter. Neither
is in the repository. The `build`, `dev`, `deploy` and `validate` commands use a workspace.

drangler finds the workspace in this order:

1. `--workspace`
2. `DRANGLER_WORKSPACE`
3. The working directory, when it is already a worker checkout.
4. `.drupflare/worker` under the working directory.

`drangler build` runs four steps. Each step checks the disk for its own output, so an interrupted
build resumes at the step that did not finish.

| Step      | Command                            | Skipped when                         |
| --------- | ---------------------------------- | ------------------------------------ |
| `clone`   | `git clone --depth 1 --branch ...` | The workspace is already a checkout. |
| `refresh` | `git fetch` and `merge --ff-only`  | Not asked for. Pass `--refresh`.     |
| `install` | `bun install`                      | `node_modules` is populated.         |
| `hydrate` | `bun run hydrate`                  | Every generated file is on disk.     |

`--source` takes a local path as well as a URL, which is how you build from a fork or an offline
copy. `--refresh` fetches and fast-forwards an existing checkout. It stops when the checkout has
uncommitted changes. `--force` runs `install` and `hydrate` again. It never re-clones, and drangler
never deletes a workspace. For a fresh tree, point `--workspace` at a new directory.

At the `hydrate` step, drangler writes the payload itself: the `--from` tarball, a
`dist/drupflare-worker-<version>.tar.gz` in the checkout, or the published download. It refuses a
payload whose pack doesn't match the checkout's source, before writing anything. `bun run hydrate`
runs only when no payload is published, or under `--from-source`.

The payload replaces its generated directories under `assets/` as a whole, so don't keep your own
files there. Files git tracks are left alone. If `assets/drupal/site.sqlite` holds your own database,
drangler leaves its chunks in place and then rebuilds them from that database.

A release build is the default. `--edge [branch]` builds from a branch instead, and takes its
rolling payload from the CDN. The payload changes on every push to that branch, so two builds an
hour apart can differ. `--edge` works on `build`, `dev`, `deploy` and `preview`. It refuses
`--from` and `--from-source`, because those name other bytes.

## Validate

`drangler validate` runs five checks against a workspace. A check that could not run is reported as
such, not as a pass.

| Check       | What it proves                                                              | Runs for    |
| ----------- | --------------------------------------------------------------------------- | ----------- |
| `workspace` | `package.json` names `@drupflare/worker`.                                   | dev, deploy |
| `artifacts` | Every generated path is on disk, the interpreter included.                  | dev, deploy |
| `config`    | The wrangler config has none of the blockers this project has shipped with. | dev, deploy |
| `scrub`     | The per-file pack holds no seeded secret.                                   | deploy      |
| `bundle`    | `wrangler deploy --dry-run` fits the Worker size limit.                     | deploy      |

`dev` runs three checks and `deploy` runs all five. `dev` never uploads, so the size limit does not
apply to it. `--only workspace,config` runs a subset. `--skip-validate` on `dev` or `deploy` skips
the gate entirely.

Run it on its own with `drangler validate`. Exit `3` means a check found a problem, and exit `1`
means a check could not run.

## Config Checks

These commands read a `wrangler.jsonc` file.

### config check

```sh
drangler config check wrangler.jsonc
drangler config check wrangler.jsonc --plan paid
```

Scores the config against deployments that shipped wrong before. `--plan free`, `paid` or `unknown`
states the Cloudflare plan instead of looking it up. The plan is compared only when the config sets
`PLAN`, which workers before 1.1.0 read.

### config levers

`drangler config levers <file>` reports the optional levers the config declares and the state of
each. Every lever is off by default, and the site runs correctly without any of them. An unset lever
is reported, not warned about.

| Lever                 | Unset                                                         | Set                                              |
| --------------------- | ------------------------------------------------------------- | ------------------------------------------------ |
| `FILES_PUBLIC_URL`    | Every file is served through the Worker, at one request each. | Mirrored public files link to that origin.       |
| `ASSET_AGGREGATES`    | A stored page keeps the tags Drupal emitted.                  | Only `1` turns it on. It needs `assets/agg/`.    |
| `SWEEP`               | On, which is the default.                                     | `0` switches the sweep off.                      |
| `SWEEP_ROWS_FRACTION` | 0.25 of each daily meter.                                     | The share of the day's rows one sweep may spend. |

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

`--check` requests the origin that `FILES_PUBLIC_URL` names and reports what answered. Any HTTP
status counts as an answer, because a bucket origin has no object at `/`. An origin that does not
answer is reported, and the command still exits `0`. The site serves those files through the Worker
either way.

The levers reflect the config file, not the live site. `ASSET_AGGREGATES` can also be set in the
site's `CONFIG_KV` namespace, and that value wins on a running site. The other three apply only when
you deploy.

Any other `vars` entry is echoed as declared. A variable whose name looks like a credential shows as
`set` and is never printed.

### config where

```sh
drangler config where
```

Prints which file or variable supplied each setting, and every file it searched.

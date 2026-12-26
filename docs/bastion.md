# Self-Hosting with bastion

Use drangler's owner-token commands with a site you host on your own server. This page assumes that
server runs [bastion](https://github.com/drupflare/bastion).

## What bastion Is

bastion turns a bare Linux host into a hardened operating environment for self-hosted workerd. It
runs one workerd process per tenant behind a single front door, with CPU and memory limits
enforced through cgroups. bastion manages the host. The site's content and its database belong to
the CMS that runs there.

## Manage a Site With drangler

A claimed site on bastion answers the owner routes, the same as a Cloudflare-hosted site. Give
drangler the site's origin with `--site`, and the owner token from its claim.

```sh
export DRUPFLARE_OWNER_TOKEN=...
drangler status --site https://your-host
drangler health --site https://your-host
drangler heal --site https://your-host
drangler modify status --site https://your-host
```

The commands that work this way are `status`, `health`, `site`, `heal` and `modify`. Check which
commands write in [Commands](commands.md#dry-runs-and-consent) before you run them against a live
site.

`drangler site claim` prints the owner token once, so keep it. drangler reads it from `--token`,
`DRUPFLARE_OWNER_TOKEN`, the keychain, or the global config. See
[Configuration](configuration.md#where-tokens-live).

## Add a Site

`bastion deploy` builds a Worker project on your computer and sends it to the server, where
`bastion` reads its `wrangler.jsonc`. Without `--project`, the project is the drupflare workspace,
so this deploys Drupal.

You need a server with **bastion 1.1.0 or later**, SSH access to it and DNS for your hostname
pointing at it. drangler checks the version and stops if it's older. The server doesn't need
wrangler.

1. On the server, set bastion up if you haven't, and create the tenant that will own the site.
   One tenant can hold several sites, which then share its process and limits:

   ```sh
   bastion init
   bastion doctor
   bastion tenant add acme --cpu 2 --memory 4Gi
   ```

   `bastion up` also needs the `workerd` version your config pins and a certificate for the HTTPS
   listener. `bastion update apply` and `bastion cert issue` provide them.

2. On your computer, check what drangler would run. `--dry-run` connects to nothing:

   ```sh
   drangler bastion deploy www.example.org --on admin@server.example.com --tenant acme --dry-run
   ```

3. Add the site. drangler builds the workspace, checks it the way `deploy` does, uploads it and
   reloads bastion:

   ```sh
   drangler bastion deploy www.example.org --on admin@server.example.com --tenant acme --yes
   ```

4. If bastion wasn't running yet, drangler says so. Start it on the server with `bastion up`. With
   more than one tenant, `bastion up` asks you to choose: `--mode isolated`, or
   `--i-understand-this-is-not-multi-tenant-safe` when every tenant is yours.

5. Claim the site:

   ```sh
   drangler site claim www.example.org
   ```

The SSH user needs to be able to run `bastion` against the server's configuration. If bastion
doesn't find its `bastion.yml` by itself, pass `--bastion-config <path>`.

## Deploy a New Version

Run the same command again. drangler sees the site is already there and deploys to it:

```sh
drangler bastion deploy www.example.org --on admin@server.example.com --yes
```

To go back, use bastion on the server. A rollback puts back that version's code, variables and
assets:

```sh
bastion versions list www.example.org
bastion rollback www.example.org
```

## Deploy Another Worker

Any Worker with a `wrangler.jsonc` works the same way, a static site included. Give its folder
with `--project`:

```sh
drangler bastion deploy docs.example.org --on admin@server.example.com --tenant docs --project ./docs --yes
```

drangler builds it with `bunx wrangler deploy --dry-run`, so run the project's own build first if
it has one, as Nuxt does. Cron triggers run on bastion in UTC, and it names any binding it can't
provide. As on Cloudflare, the assets folder's `_headers` and `_redirects` apply, and files listed
in its `.assetsignore` aren't published. D1 migration files travel with the Worker, and bastion
applies the new ones before the site starts.

## Variables and Secrets

Variables come from the `vars` block in `wrangler.jsonc`. They end up in `bastion.yml`, which other
users on the server can read. Keep secrets out of it and set them on the server:

```sh
bastion secrets set SMTP_PASSWORD --tenant acme --value ...
```

`--bundle` sends a bundle that's already on the server, or at an https URL, in place of building
one. `--checksum` pins its digest.

Run `bastion manual <topic>` on the server for the full reference.

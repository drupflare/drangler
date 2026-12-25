# Self-Hosting with bastion

Use drangler's owner-token commands with a site you host on your own server. This page assumes that
server runs [bastion](https://github.com/drupflare/bastion).

## What bastion Is

bastion turns a bare Linux host into a hardened operating environment for self-hosted workerd. It
runs each tenant's sites in its own workerd process, with CPU and memory limits enforced through
cgroups. It runs one workerd process per tenant behind a single front door. bastion manages the
host. The site's content and its database belong to the CMS that runs there.

## Manage a Site With drangler

A site that bastion has claimed answers the owner routes, the same as a Cloudflare-hosted site. Give
drangler the site's origin with `--site`, and the owner token that bastion issued for it.

```sh
export DRUPFLARE_OWNER_TOKEN=...
drangler status --site https://your-host
drangler health --site https://your-host
drangler heal --site https://your-host
drangler modify status --site https://your-host
```

The commands that work this way are `status`, `health`, `site`, `heal` and `modify`. The bastion
manual says drangler works against a bastion site unchanged. Check which commands write in
[Commands](commands.md#dry-runs-and-consent) before you run them against a live site.

bastion mints the owner token when the site is claimed and hands it over once. The bastion manual
does not show that handover step, so keep the token when you receive it. drangler reads it from
`--token`, `DRUPFLARE_OWNER_TOKEN`, the keychain, or the global config. See
[Configuration](configuration.md#where-tokens-live).

## Add a Site

`bastion` runs a release's **box bundle**, `drupflare-box-bundle-<version>.tar.gz`. No drupflare
release carries one yet, the latest being v1.0.5, so until one does this command stops and says so.
The other release archive, `drupflare-worker-<version>.tar.gz`, has no JavaScript and can't run on
`bastion`. If you have a box bundle, pass it with `--bundle`.

You need a server with bastion installed, SSH access to it and DNS for your hostname pointing at
it.

1. On the server, set bastion up if you haven't, and create the tenant that will own the site:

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

3. Add the site. drangler takes the box bundle of the latest drupflare release, hands `bastion` its published
   checksum, sets the variables the site needs and reloads bastion:

   ```sh
   drangler bastion deploy www.example.org --on admin@server.example.com --tenant acme --yes
   ```

4. If bastion wasn't running yet, drangler says so. Start it on the server with `bastion up`.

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

`--bundle` takes an https URL or a path on the server when you want something other than the latest
release, and `--checksum` pins its digest.

`--vars <file>` adds variables from a JSON file when a site is first added. It needs a bastion
whose `site add` has `--vars-file`; 1.0.1 doesn't, and drangler stops before writing anything.
Variables end up in `bastion.yml`, which other users on the server can read, so keep secrets out of
them and use `bastion secrets set <name> --tenant <tenant>`.

To go back, use bastion on the server:

```sh
bastion versions list www.example.org
bastion rollback www.example.org
```

Run `bastion manual <topic>` on the server for the full reference.

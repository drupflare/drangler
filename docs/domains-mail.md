# Domains and Mail

Map a hostname to your site, connect a Cloudflare account, set up sending mail, and configure a
sign-in provider. Each step is one command.

The commands here that change something live ask you to confirm first. In a script, add `--yes`.

## Add a Hostname

1. Map the hostname to the site. Run this from the project directory, so the workspace is found.

   ```sh
   drangler domain add www.example.org https://example.org
   ```

   The second argument names the site origin. Leave it out to use `--site` or the project file.

2. Deploy, so the route and DNS record go live.

   ```sh
   drangler deploy
   ```

`domain add` changes two things in your workspace. It writes a `site:host:www.example.org` entry to
the worker's `CONFIG_KV`, with your own `wrangler` login. It also adds a route to `wrangler.jsonc`:

```json
{ "pattern": "www.example.org", "custom_domain": true }
```

Links, redirects and the login cookie on the new host point at that host. One login works on every
host the site answers on.

**DNS.** On a zone in the same Cloudflare account, the next deploy creates the DNS record and the
certificate. A hostname that already has a DNS record is refused until you delete that record. A
zone hosted elsewhere needs its DNS moved to Cloudflare first.

**workers.dev.** Adding a route turns off the `workers.dev` address, unless the config says
otherwise. `domain add` writes `"workers_dev": true` when the key is absent, so the `workers.dev`
address stays on. Set the key to `false` to turn it off.

## List and Remove Hostnames

```sh
drangler domain list
drangler domain remove www.example.org
```

`domain list` shows every mapped hostname and every route. `domain remove` deletes the mapping and
the route. Pass `--no-route` to keep the route, or `--config <file>` to name a wrangler config other
than `wrangler.jsonc`.

## Map a Local Hostname

To test a hostname with `wrangler dev`, pass `--local` and include the port. No route is written.

```sh
drangler domain add alias.localhost:8787 --local --site-name example.org
```

If `wrangler dev` was started with `--persist-to`, pass the same directory to `--persist-to`.
`domain list --local` and `domain remove --local` read and change the same state.

## Connect Cloudflare

```sh
drangler setup cloudflare
```

This reports whether a Cloudflare account grant is connected to the site. Sending mail needs one.

Connecting the account starts an OAuth consent screen that must finish in a browser. drangler does
not start that flow. The site serves it at `/setup/cf`. For the route contracts, see the worker's
[configuration reference](https://github.com/drupflare/worker/blob/master/docs/configuration/index.md).

To remove the grant, run:

```sh
drangler setup cloudflare --disconnect
```

`--disconnect` revokes the grant at Cloudflare and clears it from the site.

## Set Up Sending Mail

```sh
drangler setup mail
```

With no flags, this command reads the sending-domain setup and reports which stage it is waiting
on. It changes nothing, so you can run it again while DNS propagates.

To take the next step, pass the zone and the subdomain you want, and add `--apply`:

```sh
drangler setup mail --zone your-zone-id --name mail --apply
```

`--apply` creates the sending subdomain and writes its DNS records. The stage names come from the
worker. drangler does not define them, so check the worker's configuration reference for what each
stage means.

## Set Up Sign-In

People sign in to the site at `<site>/oidc`. Use `setup identity` to point the site at an OpenID
Connect provider.

```sh
drangler setup identity
drangler setup identity --issuer https://accounts.example.com --client-id abc
drangler setup identity --clear
```

- With no flags, the command shows the provider the site uses now.
- `--issuer` and `--client-id` save a provider. Saving fetches the provider's discovery document.
- `--clear` removes the stored configuration.

Register the client ID with your provider before you save it here.

## Next

- [Commands](commands.md) lists every `setup` and `domain` command.

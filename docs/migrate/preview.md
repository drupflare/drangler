# Preview a Copy

`drangler migrate preview` makes a working duplicate of a Drupal site that runs on your own server. The copy runs on drupflare. The server is only read, never changed.

## What You Need

- drangler installed (see [Install](../install.md)).
- SSH access to the server. The key must work without a password prompt. Pass the key file with `--identity` if it is not your default key.
- Drupal on the server with drush in the project, at `vendor/bin/drush`. Without drush, most of the survey comes back blank and the plan scores nothing.
- For `--deploy` only: a Cloudflare login (`wrangler login`), or a `CLOUDFLARE_API_TOKEN` with Access: Apps and Policies Edit and Access: Service Tokens Edit on the account.

The copy needs worker 1.0.4 or later. Preview refuses an older checkout before it installs anything and prints the `drangler update` command that moves it.

## Dry Run

Run preview with `--dry-run` first:

```sh
drangler preview --host deploy@old.example --dry-run
```

The dry run prints three parts: the numbered steps preview will ask about, the read-only commands it would send to the server, and the local commands it would run on your computer. It runs nothing and connects to nothing. A command with a placeholder, such as the private files path, shows a path that only a live run can discover.

Every command sent to the server passes a read-only allow-list first. Redirects, writes and any command not on the list are refused before they reach the server. Drupal on the server can still refresh its own caches when drush starts. A `--source-url` check loads pages the way a visitor does, so a page Drupal has never rendered will create cache tables and a log entry on the server.

## Run a Preview

```sh
drangler preview --host deploy@old.example
```

`--root` is optional. Without it, preview reads the Apache or nginx configuration on the server and finds the Drupal docroot there. Pass `--root /var/www/html` if the lookup picks the wrong directory. Pass `--site <hostname>` when the server hosts more than one site.

Preview runs twelve steps and asks before each one:

1. Find the Site on the Host
2. Survey the Source
3. Score the Move
4. Stream the Database
5. Stream the Public Files
6. Stream the Modules, Themes and Libraries
7. Read Config Overrides and Root Files
8. Read the App State Kept in Redis
9. Build the SQLite Database
10. Install Into a Preview Workspace
11. Bring Up the Duplicate
12. Check the Duplicate

A blocker found in step 3 or step 7 stops the run there, and preview prints the finding. Fix the source or the finding, then run preview again.

The copy has its own workspace under `--out`, which defaults to `.drangler/preview/<host>-<source id>`. Your own site checkout is not touched.

## Answer Without a Prompt

Each decision preview asks about has a flag and an environment variable. A flag wins over a variable. Anything still open is asked on a terminal. Without a terminal, preview stops with an error instead of waiting, so a script never hangs.

Two shortcuts cover most runs. `--full` asks you to type the host name once and then runs every step. `--confirm <host>` runs every step with no prompt, and the value must match the host name.

```sh
drangler preview --host deploy@old.example --confirm old.example --deploy
```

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

Lists are comma separated. Switches take `1`.

## What Preview Changes on the Copy

Preview changes the copy so it behaves the same on drupflare and so it cannot reach live services by accident.

Credentials are blanked. Many sites keep API keys, SMTP logins and OAuth secrets in Drupal config. A copy that holds those keys can act as the live site: it can call a payment provider or push to a device. Preview finds each credential-bearing value, empties it at runtime, and lists the names in its report. The values are never printed, and the database is not rewritten. Restore a key you need with `--carry-key`, by key id, config name or `config:leaf`. A copy with a blank key still loads, and anything that needs the key fails until you set it.

CSS and JS aggregation is turned off. Drupal's aggregates do not survive the Worker's file layer, and the theme loses its styles. Drupflare aggregates at the edge instead. Preview sets `system.performance` to turn both off, and it says so when the source had them on.

Mail goes through the Worker. A sender such as `SMTPMailSystem` opens its own socket, which a Worker cannot do. Preview points the mail system at the Worker's mail layer. Until you configure a relay, the copy sends nothing. Use `--hold-mail` on a local run to queue mail in `cfw_mail_queue` instead. A verification code can then be read from that table. `--hold-mail` is refused with `--deploy`.

Redis state comes across. Keys outside the cache bins, such as one-time login tokens, are copied into the site's database. The Worker answers the phpredis calls a module makes. A call it cannot answer throws `RedisException`.

Settings translate where they can. A literal `redis.connection` becomes `REDIS_URL`. Memcache settings are dropped. `s3fs` and flysystem settings are reported and not translated, because the files move to the drupflare file store instead. Redirects and headers from the site's `.htaccess` become the Worker's `REDIRECTS` and `RESPONSE_HEADERS` settings. A rewrite with a condition, and anything else preview cannot read, is written verbatim to `server-rules-unparsed.txt`. nginx configuration is not read.

Preview writes three files to `--out` that need your attention. `domains.txt` lists the hostnames the source trusted, as `drangler domain add` commands. `composer-missing.txt` lists Composer libraries the copy lacks, as `drangler modify require` commands. `server-rules-unparsed.txt` holds the rules preview did not translate.

The copy leaves the fleet. Preview removes the `FLEET_DB` binding from the copy's own workspace config, so the copy never registers in a fleet database on your account.

Derived image styles and the aggregated CSS and JS are not copied. Drupal rebuilds them on demand. Of the docroot files, only static types are carried, so a stray `.env` or `backup.sql` is never published.

## Deploy Behind Cloudflare Access

`--deploy` puts the copy on a `workers.dev` address with Cloudflare Access in front of it:

```sh
drangler preview --host deploy@old.example --deploy --access-email you@example.com
```

The copy is named `drupflare-preview-<host>-<source id>`. Preview creates an Access application for that name and a policy for the email you give, before the first upload. Then it deploys a placeholder with no data. The real worker goes up only after the edge turns a visitor away from the placeholder. Preview checks again after the real deploy and before it sends any secret.

`--access-email` defaults to the email on your wrangler login. The Cloudflare credential needs Access: Apps and Policies Edit and Access: Service Tokens Edit on the account. If it lacks one, the run stops and names the missing permission. Nothing is created.

Nothing in DNS changes. If the source answers a path from its own Cloudflare Access, preview reports that path as not compared.

`--plan free` or `--plan paid` sets the Workers plan the copy models. With `--deploy`, preview reads the plan from your account. For a local run, the plan is `paid` unless you pass `--plan free`. Workers before 1.1.0 read this setting; later ones have no plan setting.

## Keep a Module Current

`--follow` keeps a module in step with a Git repository after the copy is up:

```sh
drangler preview --host deploy@old.example --follow mantle2=earth-app/mantle2
```

The Worker polls the repository every five minutes. Set another interval with `--follow-interval <minutes>`. A public repository needs no token. The repository's `vendor/` directory is never delivered, so a commit that adds a Composer dependency needs `drangler build --project` in that module's own CI.

## Check the Copy

Preview compares the copy with the source. It checks the node and managed-file counts, then `/`, `/user/login`, one public file, and each page you pass with `--check`. Add `--source-url <origin>` to require each checked page to return the same status as the live site. With `--all-sites`, `{host}` stands for each site name in the URL.

```sh
drangler preview --host deploy@old.example --check /about /contact --source-url https://old.example
```

Each run writes a `receipt.json` in its output folder. The receipt moves from `sealed` to `claimed`, and to `verified` only when every step passed.

Pass `--login <user>` to have preview sign in to the copy. It then creates a node, edits it, uploads two images in separate saves, compares each stored file with the bytes it sent, and signs out. The password comes from `DRANGLER_PREVIEW_PASSWORD`. These writes go to the copy only.

The owner token for the copy is saved in `owner-token` under `--out`. Store that file as a credential.

`--all-sites` previews every site the docroot serves, one copy each. It needs `--login`. Each site gets its own folder, and `fleet.json` records whether each site is pending, running, done, failed or unknown. Run the same command again after a failure. Sites with a `verified` receipt are skipped, and the rest run again in a new `attempt-N` folder.

If the connection to the server drops during an SSH command, preview sends the command again and reports the outcome as unknown. It also reports whether the retry wrote the same bytes as the first attempt.

## Remove a Preview

Preview never deletes anything. Remove a deployed copy with Wrangler:

```sh
wrangler delete --name drupflare-preview-<host>-<source-id>
```

Use the name your run printed. A dry run prints `<source-id>` in place of the real id, so read the name from a live run.

A copy deployed by drangler 0.3.0 was named `drupflare-preview-<host>`. A new run creates a second worker with the id suffix, and the old one keeps running. Delete the old one with `wrangler delete --name drupflare-preview-<host>` after you check the new copy.

For a local copy, delete the `--out` folder yourself when you no longer need it. It holds a database dump, the site's files and the owner token, so treat it as sensitive.

## Related

- [Move to Drupflare](to-workers.md) for a full move, with the survey and plan steps.
- [Errors and Exit Codes](../errors.md) for what a failed run prints.

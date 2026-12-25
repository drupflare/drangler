# Move Back to a Server

This guide moves a site off drupflare onto a server you run: plan the move, export the site's database and files, convert the database to MySQL or MariaDB, and load it on the server. drangler reads the site and converts the dump. It does not load anything onto your server, so the last step is yours.

## Before You Start

- drangler installed (see [Install](../install.md)).
- The site's owner token. Export needs it. The token is returned once by `drangler site claim`. If you lost it, `drangler recover-token` replaces it, and the old token stops working.
- A server with MySQL or MariaDB, and PHP and Drupal ready to run the site.

## 1. Check the Direction

```sh
drangler migrate eligibility --to vps
```

Eligibility reads the site set by `--site` or in your config, and reports whether it can move to a server today. It uses the same verdicts as the move to drupflare: `GO`, `GO WITH CHANGES`, `NO`, or no verdict when a criterion could not be measured. Pass `--json` for the whole list, including the substitutions in step 5.

For a full plan, run:

```sh
drangler migrate plan --to vps
```

## 2. Export the Database

```sh
drangler migrate export --url https://my-site.example --token "$OWNER_TOKEN" --out worker.sql
```

`--url` takes the origin of the deployed site. Without it, export uses `--site` or your config. Set `DRUPFLARE_OWNER_TOKEN` in place of `--token` if you prefer. Without a token, the Worker answers 401, and drangler reports a missing credential.

Some tables come back as schema with no rows. drangler prints their names from the `structureOnly` field of the export. Drupal rebuilds their contents on the server. Pass `--all` to include the rows of those tables too. The Worker refuses that export with 409 when the dump it would produce cannot be replayed.

For a large site, pull the dump in chunks:

```sh
drangler migrate export --chunked --out worker.sql
drangler migrate export --resume --out worker.sql
```

A dropped connection loses one chunk, not the whole dump. `--resume` continues from the cursor in `.drangler/migration.json`. `--chunk-chars <n>` sets the chunk size.

## 3. Copy the Files

Managed files, such as user uploads, are stored in the database dump. Write them out to a directory:

```sh
drangler migrate files --from-dump worker.sql --out ./files
```

Copy the resulting tree into the server's public files directory.

## 4. Convert to MySQL

```sh
drangler migrate convert --from sqlite --to mysql --in worker.sql --out vps.sql
```

Conversion refuses a statement it cannot translate, and it names the statement. These are refused: `CREATE TRIGGER`, `VIEW`, `PROCEDURE` and `FUNCTION`, `ALTER TABLE`, `INSERT ... ON DUPLICATE KEY UPDATE`, and a column type with no MySQL equivalent, such as `geometry`. Pass `--skip-unsupported` to record the skip and continue. A row too wide for the target is dropped in that case, and the report names the table.

Conversions that succeed but lose something are reported as lossy. A narrowed key is one example.

## 5. Load It on the Server

Load the converted dump with your MySQL or MariaDB client:

```sh
mysql -u <user> -p <database> < vps.sql
```

Then update the server before it serves the site:

1. Add a `$databases` entry in `settings.php` that points at the database you loaded.
2. Replace each drupflare service with the server equivalent. Use the table below.
3. Set `$settings['hash_salt']` in `settings.php` to a value of your own.

The substitutions are listed in the eligibility output. Edit each one by hand.

| What the site runs on drupflare                    | What a server uses                     |
| -------------------------------------------------- | -------------------------------------- |
| `Drupal\drupflare\Cache\CfwCacheBackendFactory`    | `cache.backend.database`               |
| `Drupal\drupflare\Lock\CfwLockBackend`             | `Drupal\Core\Lock\DatabaseLockBackend` |
| `Drupal\drupflare\Plugin\Mail\CfwMail`             | `php_mail`, or the `smtp` module       |
| the `cfw_do_sqlite` driver block in `settings.php` | a real `$databases` entry              |

### The Hash Salt Does Not Travel

The default export carries no `hash_salt`. The Worker assigns an empty one in the shipped tree and mints its own for each site. Set a salt on the server before it serves the site. Links the Worker minted stop validating on the server.

A request to `/export` with `?secrets=1` carries more. It includes the hash salt, the SMTP settings with the SMTP password, the SHA-256 of the owner token, the Cloudflare OAuth token, and the git tokens and webhook secrets. An import of that dump onto a new site brings the same owner token and credentials with it. `migrate export` does not set this parameter. Treat any dump that contains these values like a credential, and do not store it where a normal backup goes.

## Related

- [Move to Drupflare](to-workers.md) for the forward direction.
- [Errors and Exit Codes](../errors.md) for each exit code.

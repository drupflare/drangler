# Move to Drupflare

This guide moves a server Drupal site onto drupflare in stages: survey it, score it, convert the database, install it into a workspace, and cut over. To make a working copy first, without touching the live site, use [Preview a Copy](preview.md).

## Before You Start

- drangler installed (see [Install](../install.md)).
- SSH access to the server, and the Drupal root path on it.
- A Drupal site. Drupal 10 gets a warning from the plan, and Drupal 9 or older is blocked.

The survey and the plan do not write to the server. Run the survey with `--dry-run` first to review the commands it will send.

## 1. Survey the Server

```sh
drangler migrate survey --host deploy@old.example --root /var/www/html --out survey.json
```

The survey makes fourteen read-only commands over SSH and writes one JSON record. The record holds the PHP version and extensions, the Drupal version and install profile, the database driver and size, the public files directory, the enabled modules, and the node and image style counts.

Pass `--identity <file>` to use a key file other than your default. Pass `--dry-run` to print the command list without connecting. Pass `--replay <transcript.json>` to run the survey from recorded output on a machine that cannot reach the server.

If the survey stops partway, run the same command with `--resume`. It repeats only the steps that have no value and no recorded error.

## 2. Score the Plan

```sh
drangler migrate plan --survey survey.json --to workers
```

The plan compares the survey with the platform limits and lists the work in order. Each finding has one of three severities:

| Severity | Meaning                                                             |
| -------- | ------------------------------------------------------------------- |
| blocker  | The move cannot go ahead until this changes.                        |
| warning  | The move can go ahead, but the site needs work or a decision first. |
| note     | Information for you. No action is needed to move.                   |

Some findings are marked `varies`. Their severity depends on the case, and the finding names the case.

Plan can check module compatibility only against code on disk. Add `--code <dir>` with a Drupal root or a preview folder. Plan then reads `modules/`, `themes/`, `profiles/`, `libraries/`, the nearest `composer.lock` and `sites/default/settings.php`. Without it, plan cannot tell whether a contrib module has a Drupal 11 release.

Plan also states the PHP version the destination runs and where that number came from. Only a diagnostic route reports it, and a normal deployment does not expose that route, so the plan says `assumed`. Pass `--target-php <version>` to state the version yourself.

Fields the survey did not measure appear under NOT MEASURED. They are not counted as passes.

## 3. Check Eligibility

```sh
drangler migrate eligibility --survey survey.json
```

Eligibility gives one verdict for the direction you chose:

| Verdict           | Meaning                                                         | Exit |
| ----------------- | --------------------------------------------------------------- | ---- |
| `GO`              | No blocker and no warning. Every criterion was measured.        | 0    |
| `GO WITH CHANGES` | No blocker. At least one warning. Every criterion was measured. | 3    |
| `NO`              | At least one blocker.                                           | 3    |
| no verdict        | A criterion could not be measured.                              | 1    |

Pass `--require go` in a script to exit 3 unless the verdict is `GO`. Pass `--assume-worst` to score every unmeasured criterion as a blocker, so the script gets a `NO` with a reason instead of exit 1.

Each finding names the survey field it came from.

## 4. Convert the Database

The survey does not write the database out. Dump the server's database to a SQL file with your database tool, such as `mysqldump` for MySQL or MariaDB or `pg_dump` for PostgreSQL. Then convert the dump to SQLite:

```sh
drangler migrate convert --from mysql --to sqlite --in site.mysql.sql --out site.sqlite.sql
```

Use `--from pgsql` for a plain-format `pg_dump`. Use `--from sqlite` to convert from a SQLite dump.

Conversion refuses a statement it cannot translate, and it names the statement. Pass `--skip-unsupported` to record the skip and continue. Conversions that succeed but lose something are reported as lossy, such as a dropped index prefix or a narrowed key.

Drupflare refuses a row longer than 100,000 characters in one statement, because a Durable Object refuses it. Conversion names the table that holds such a row. With `--skip-unsupported`, the table keeps its schema and loses those rows. Drupal's `cache_container` table is the usual case. The limit applies to conversions into SQLite. `--max-statement-chars 0` turns it off.

## 5. Build the SQLite Database

Turn the converted SQL into a SQLite file. The `sqlite3` command does this:

```sh
sqlite3 site.sqlite < site.sqlite.sql
```

## 6. Install into the Workspace

```sh
drangler migrate install --db site.sqlite --repack
```

`--db` takes a SQLite database file. It does not take a SQL dump. `--repack` runs the workspace's SQL pack script afterwards, which builds the chunks the Worker replays. Without `--repack`, the database sits on disk and the site keeps serving the old one. The report says so.

Use `--code <docroot>` when the site runs custom modules, themes or a custom install profile. Drupal cannot boot without that code, and a site that cannot boot cannot be claimed. Binary files in the tree are listed and left out.

Use `--asset <from>=<to>` to place any other file at a path inside the workspace. Repeat the flag for each file.

Installing a database also empties its `cache_*` tables and stops the workspace publishing `prefill.json`. The cache bins hold a container compiled against the source's docroot, and the prefill holds pages from the stock site. Drupal rebuilds the bins, so the site starts cold.

Install follows three rules. It makes a backup of every file it will replace before it writes anything, and it checks each backup against its digest. It skips a file that is already byte-identical, so it neither backs it up nor writes it. Each backup set is listed in `.drangler-backup/<timestamp>/backup.json`.

To preview what install would write and back up, add `--dry-run`, which is a global flag.

## 7. Restore a Backup

If you need to undo an install, point restore at the backup set:

```sh
drangler migrate restore --backup .drupflare/worker/.drangler-backup/20260815T031500000Z
```

Restore checks every file in the set against its recorded digest before it writes any of them.

## 8. Delta and Cutover

A site that keeps taking writes changes between the first dump and the cutover. The delta step builds the second dump, which holds the tables Drupal treats as authoritative state:

```sh
drangler migrate delta --survey survey.json
```

Delta leaves some tables out. `sessions` is left out, so every user signs in again. `semaphore`, `flood`, `queue` and `batch` are left out for their own reasons. Delta prints each excluded table with its reason.

Delta also copies `sequences` and re-seeds them. Skipping the re-seed fails silently. The first new node on drupflare collides with a row the delta brought over, and nothing shows the error until the two meet. Delta prints the re-seed statement.

Print the cutover checklist:

```sh
drangler migrate cutover --checklist
```

The checklist lists the steps a person confirms, and it ticks none of them. It also names three things no step can detect: writes the source accepted between the last dump and maintenance mode, a visitor partway through a form whose form build ID was minted with the source's hash salt, and a cron run the source had not finished.

## Resume a Long Run

Each long step records its position in `.drangler/migration.json`:

```sh
drangler migrate survey --host deploy@old.example --root /var/www/html --out survey.json --resume
drangler migrate export --chunked --out worker.sql
drangler migrate export --resume --out rest.sql
drangler migrate install --db site.sqlite --resume
```

`--resume` on `install` reports the backup set an earlier run took. It does not refuse because of that set.

A resume against a checkpoint from a different migration exits 2 and names both fingerprints. There is no flag to force it. Two migrations spliced into one database look complete and are not.

## Related

- [Move Back to a Server](back-to-server.md) for the reverse direction.
- [Errors and Exit Codes](../errors.md) for each exit code.

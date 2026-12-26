# Add Code

Add a contrib module, develop a module of your own against a live site, or send a composer project
with patches. Each path ends with the site running the new code.

Most steps here need the site's owner token. Set it with `DRUPFLARE_OWNER_TOKEN`, or store it with
`drangler site claim`. See [Configuration](configuration.md#where-tokens-live).

## Add a Contrib Module

Contrib modules come from a package registry, not from your disk. `modify` installs them on the
site and does not upload them.

1. Install the module. Add `--enable` to turn it on after its files land.

   ```sh
   drangler modify require drupal/key --enable
   ```

2. Pin a version with `--constraint`. The flag is `--constraint`, not `--version`, because
   `--version` belongs to drangler itself.

   ```sh
   drangler modify require phpmailer/phpmailer --constraint v6.12.0
   ```

3. Turn on a module you installed without `--enable`.

   ```sh
   drangler modify enable key
   ```

`--registry composer` or `--registry npm` chooses where the package is fetched from. If the site
refuses a package in its `/installable` check, the command stops. Read the refusal before you add
`--force`, which installs anyway.

## Develop a Module of Your Own

Use this path for a module or theme you write. Each upload sends only the files the site does not
already hold.

1. Link the project to the site once. Run this from the project directory.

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
   ```

   `modify init` names the file it decided from. Pass `--name` to override the package name, or
   `--global` to write the link to the global config instead of `drangler.json`.

2. Check the project before any bytes leave your machine. `--php` runs `php -l` on each file.
   `--deps` asks the registry about every declared dependency.

   ```console
   $ drangler modify check --php php --deps
   package     mantle2
   mounts to   modules/custom/mantle2
   files       412 kept, 1908 skipped
   bytes       1.8 MB in 2 batch(es)
   lint        412 of 412 ok (php 8.4.12)
   paths       no collision inside this project
   ```

3. Push. Give the revision a label with `--message`. The label defaults to the git subject line.
   `modify upload` is the same command. A project linked to a dashboard site pushes through the
   dashboard instead; see [Dashboard](dashboard.md#push-code).

   ```console
   $ drangler push --message "add the streak service"
   package     mantle2
   plan        412 files, 6 not on the site, 406 already there
   rows        6
   uploading   6 blob(s), 41.2 kB, 1 batch(es)
   commit      rev 9f2c1ab4
   verify      kernel booted
   ```

   The site boots its Drupal kernel to check each commit. If the boot fails, the site restores the
   previous file set and the push exits `1`. A syntax check cannot catch that, because a missing
   service fails when the container is built, not when the file is written.

   `push` makes the new revision live, so drangler asks you to confirm first. In a script, add
   `--yes`. Add `--dry-run` to see which files would change.

   A site with a connected git repository takes its code only from that repository. `push` and
   `modify release` refuse it with exit `3`; commit there instead.

4. Compare before you push. `modify status` shows what is live. `modify diff` lists the files
   that differ, and `--name-only` prints paths only.

5. Go back if a revision is wrong. `modify rollback` activates the revision before the live one.
   `modify activate <rev>` makes any stored revision live. Both need `--yes`, because they change
   what visitors see. They send no files.

   ```sh
   drangler modify rollback --yes
   ```

6. Clean up old revisions with `modify drop <rev> --yes`. The site keeps five revisions per
   package. Drop removes the files that no other stored revision uses.

### Edit Live With dev

`drangler dev --modify .` mounts the project into a local dev site and uploads again on each
change. `drangler modify dev` runs the same command. Pass `--no-watch` to upload the tree once
instead. The dev site's owner token lives in memory for the run and is never written to disk.

### Release From a Tag

`modify release --tag v1.2.0` uploads from a tagged commit. It refuses a tree with uncommitted
changes. `--message` defaults to the tag name.

```sh
drangler modify release --tag v1.2.0
```

## Ship a Composer Project

Use `build --project` for a composer project that the registry cannot resolve by itself. Typical
cases are patches, a private repository, or a package that only a VCS source provides.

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

drangler runs the project's `composer install` in the `composer:2` container, so the project's own
patch plugin applies its patches. It then compares the resulting `composer.lock` with the worker's
lock. Each package that the pack lacks, or holds in an older or unpatched form, gets delivered to
the site.

Add `--dry-run` to read the lock and print the delivery list. It does not run composer and does not
contact the site. Run it first, then drop the flag to upload.

| Flag                 | Meaning                                                       |
| -------------------- | ------------------------------------------------------------- |
| `--composer host`    | Use the composer on your `PATH` instead of the container.     |
| `--no-install`       | Read the project as it stands. Do not run composer.           |
| `--no-core`          | Leave patched core files out of the upload.                   |
| `--shipped-lock <f>` | Compare against this `composer.lock` instead of the worker's. |

The container gets `--memory 4g` by default. Set `DRANGLER_DOCKER_ARGS` to change that.

Patched core goes up as an overlay. drangler installs a pristine copy of core, diffs it against
the patched one, and uploads only the changed files. The site serves those files in place of the
packed ones. A changed `.yml` file in core makes the site rebuild its container on the next boot.

## Next

- [Commands](commands.md) lists every `modify` and `build` option.
- [Configuration](configuration.md) covers the project file and where tokens are stored.
- [Errors and Exit Codes](errors.md) explains the codes these commands return.

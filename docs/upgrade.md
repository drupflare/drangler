# Upgrade

This page moves your local checkout to a newer drupflare release, deploys it, and finishes the Drupal update chain on the site. It also covers prerelease builds from a branch.

Before you upgrade a live site, take a database dump. Section [Export Before an Upgrade](#export-before-an-upgrade) explains why.

## Move the Checkout

`update` moves the local workspace to a newer version. With no argument, it moves to the latest release:

```sh
drangler update
```

It fast-forwards the checkout and rebuilds the generated files that belong to the new version. A checkout with uncommitted changes is refused before anything is fetched. Commit or stash the changes first.

To move to a named version, pass a tag, a branch or a commit:

```sh
drangler update --to <tag>
```

To update a deployed Worker as well, name it. drangler updates the checkout and deploys it to that Worker:

```sh
drangler update my-site
```

The name is the Worker's name in your Cloudflare account, not a URL.

## Deploy and Finish the Upgrade

`site upgrade` deploys the new version to a site, waits for the database replay to finish, and then drives the Drupal update chain until it ends:

```sh
drangler site upgrade https://my-site.example
```

The command runs in this order:

1. It deploys the workspace, the same way `drangler deploy` does.
2. It waits for the replay of the database to finish. The default wait is ten minutes. Use `--wait <ms>` to change it, and `--interval <ms>` for the time between checks.
3. It drives the update chain one beat at a time. Each beat can run a Drupal `hook_update_N`.

If the wait runs out, the command exits with an error and says the site has not finished upgrading. Run the same command again. It continues where it stopped.

If the chain halts, the command exits with an error and names the reason. Read the reason before you run it again.

To wait on a site someone else deployed, pass `--no-deploy`:

```sh
drangler site upgrade https://my-site.example --no-deploy
```

## Run the Update Chain by Hand

`site updb` reads the update chain without changing anything:

```sh
drangler site updb https://my-site.example
```

To drive it yourself, use `--step` for one beat, or `--steps <n>` for up to `n` beats:

```sh
drangler site updb https://my-site.example --step
drangler site updb https://my-site.example --steps 5 --snapshot ./backups/before-upgrade
```

Driving more than one beat needs a snapshot decision. Pass one of these:

- `--snapshot <dir>` exports the database into `<dir>` as `updb-before-<time>.sql` before the first
  step. If the export fails, no update runs.
- `--no-snapshot` runs without a copy.

There's no default, because a step can run a `hook_update_N` and you can't undo it from drangler.
Keep the file until you've checked the site. Loading it back isn't a drangler command.

## Export Before an Upgrade

There is no rollback command for the update chain. A database dump taken before the upgrade is the only copy to fall back on.

```sh
mkdir -p backups/before-upgrade
drangler migrate export --url https://my-site.example --out backups/before-upgrade/worker.sql
```

Keep the dump until you have checked the upgraded site.

`site upgrade` asks you to confirm before it deploys, but it doesn't take a copy of the database. Export before you run it. In CI, pass `--yes`.

## Try a Prerelease Build

A release is a tagged version with a published payload. A branch tip is not a release. To build from the tip of a branch, pass `--edge`:

```sh
drangler build --edge
drangler dev --edge my-branch
drangler deploy --edge my-branch
```

With no name, `--edge` uses `master`. With a name, it uses that branch. The build downloads the branch's rolling payload from the CDN, not a release.

Use it to test a fix before a release is cut. Do not use it for a production site. The next push to the branch replaces the bytes, so two builds an hour apart can differ. `--edge` also refuses `--from` and `--from-source`, because those name other bytes.

A checkout older than this feature ignores `--edge` and uses the usual release payload.

## Next Steps

- [Check and Repair](operate.md) covers the status, health and repair commands to run after the upgrade.
- [Commands](commands.md) lists every command and what it writes.

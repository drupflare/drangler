# Install

This page puts drangler on your machine, signs you in to Cloudflare, and runs `drangler doctor` to confirm the setup works.

## Check the Requirements

drangler runs on your own computer. These tools need to be on your `PATH`:

- `ssh` is required. Commands that read a server use it.
- `wrangler` is required. It is Cloudflare's command-line tool, and drangler uses it for deploys and account commands.
- `git`, `bun` and `rsync` are optional. Some commands use them, and the rest work without them.

You also need a Cloudflare account to deploy. You do not need one to run a site on your own machine.

## Install drangler

Install it with bun or npm:

```sh
bun add -g @drupflare/drangler
```

```sh
npm i -g @drupflare/drangler
```

Check that the command runs:

```sh
drangler --version
```

### Use the Single-File Binary

Each release also includes a standalone binary, so you do not need bun or npm.

1. Open the [releases page](https://github.com/drupflare/drangler/releases) and download the archive for your platform. The names look like `drangler-v<version>-darwin-arm64.tar.gz`. The platforms are `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64` and `windows-x64`. Windows archives are `.zip` files.
2. Download `SHA256SUMS` from the same release and check the archive. On macOS and Linux:

   ```sh
   grep 'drangler-v<version>-darwin-arm64.tar.gz' SHA256SUMS | shasum -a 256 -c -
   ```

   The command prints `OK` when the file matches. A `FAILED` line means the download is damaged or altered. Download it again before you go on.

3. Extract the archive and move `drangler` into a folder on your `PATH`:

   ```sh
   tar -xzf drangler-v < version > -darwin-arm64.tar.gz
   ```

## Sign In to Cloudflare

drangler deploys through your own `wrangler` login, so install `wrangler` if you do not have it:

```sh
npm i -g wrangler
wrangler login
```

`wrangler login` opens a browser window. Approve the access and return to the terminal.

On a machine with no browser, such as a CI runner, set an API token instead:

```sh
export CLOUDFLARE_API_TOKEN=<your token>
```

If the login reaches more than one Cloudflare account, pass `--account <id>` to the command that acts on one account.

## Check the Machine

Run the preflight check:

```sh
drangler doctor
```

`doctor` prints a table with one row per tool. It shows whether each tool was found, its version, and which command uses it. It also reports the Cloudflare credential it found and whether you are signed in to the Drupflare dashboard.

- A required tool marked `NO` is a problem. `doctor` prints the package or command to install it under the table.
- A missing dashboard sign-in is reported. It does not fail the check, and you do not need the dashboard for this guide.
- The exit code tells a script the result. `0` means the check ran and the required tools are present. `3` means it ran and found a missing required tool. `1` means a check could not run at all. See [Errors and Exit Codes](errors.md).

## Set Up a Config File (Optional)

`drangler init` records the site and the account in a config file, so you do not repeat `--site` on every command. It asks at most five questions:

```sh
drangler init
```

Pick `--intent local` if you only want a site on your machine. The answers go to a `drangler.json` in the project folder with `--write project`, or to your global config with `--write global`. The owner token never goes in `drangler.json`, because that file is usually committed to git.

## Next Steps

Go to [Start a New Site](new-site.md) to run a Drupal site on your machine, then deploy it.

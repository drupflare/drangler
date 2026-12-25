# Start a New Site

This guide runs a Drupal site on your machine, deploys it to your Cloudflare account, claims it and logs in as the administrator. Finish [Install](install.md) first.

## Run the Site Locally

1. Start the local site:

   ```sh
   drangler dev
   ```

   The first run does most of the work. drangler clones `drupflare/worker` into a workspace, installs its packages, and downloads the generated Drupal tree and the PHP interpreter from the latest release. It then checks the result and starts `wrangler dev`. The site listens on port `8787`. Use `--port <n>` to pick another port.

   The workspace goes in the first of these that applies: the `--workspace` flag, the `DRANGLER_WORKSPACE` variable, the current folder if it is already a `drupflare/worker` checkout, or `.drupflare/worker` under the current folder. Each step checks whether its output already exists, so a second run reuses the workspace and downloads nothing that is already there.

   If the run fails, read the message it prints. Most errors name the next command to run. Run `drangler validate` to see every check that failed without starting the site.

2. Wait for the first boot. A new site replays its database before it serves pages. Until the replay finishes, the site answers `503`, and a browser shows a page that refreshes itself. This happens once, and a `503` during that time is expected.

3. Leave `drangler dev` running and open a second terminal. Claim the local site (step 4 explains the claim):

   ```sh
   drangler site claim http://localhost:8787 --title "My Site" --save
   ```

   `site claim` waits for the replay to finish before it sends anything, so you do not need to watch the first boot yourself. Use `--wait <ms>` to change how long it waits. The default is ten minutes.

4. Read the output. It prints the administrator password once and the owner token once. Copy the password now. You can set your own with `--admin-pass <pass>`.

Stop the site with Ctrl+C in the first terminal.

## Log In as the Administrator

Open `http://localhost:8787/user/login`, sign in as `admin`, and use the password from the claim.

The owner token is a separate credential. drangler uses it for its own commands, and it does not work as a login.

## Check the Configuration

`drangler dev` runs `drangler validate` for you. Run it yourself when you want to see the result before you start:

```sh
drangler validate
```

`dev` checks the workspace, the generated files and the wrangler config. `deploy` also checks the pack for seeded secrets and the size of the Worker bundle. A check that fails exits `3`. A check that could not run exits `1`.

## Deploy

Deploy to your own Cloudflare account:

```sh
drangler deploy
```

drangler asks you to confirm, because this changes something live. In CI, pass `--yes`. `deploy` then builds the workspace if it is not ready, validates it, and runs `wrangler deploy`. Anything after `--` goes to wrangler. Wrangler prints the URL of the new Worker when the deploy finishes.

## Claim the Deployed Site

Claim the site as soon as it is deployed. Until it is claimed, whoever reaches the URL first can set the administrator password. Use the URL that wrangler printed:

```sh
drangler site claim https://my-site.example --title "My Site" --save
```

Replace `my-site.example` with your own address. The claim prints the administrator password and the owner token. It shows each of them once.

- The owner token is what drangler uses for commands that read or change a live site, such as `site`, `heal` and `migrate export`.
- drangler stores the token in the system keychain. `--save` also writes it to the global config. With no keychain and no `--save`, drangler asks before it writes the config file.
- Never put the token in `drangler.json`. That file goes into git.
- If you lose the token, you can replace it. See [Check and Repair](operate.md).

If the site was already claimed, the claim exits `3`. That means someone else claimed it, or you already did.

## Log In and Check the Site

Open `https://my-site.example/user/login` and sign in as `admin`. Then check the state of the deployment:

```sh
drangler status https://my-site.example
drangler health https://my-site.example --skip-edge
```

`status` reports whether the site is claimed. `health` reports whether it answers, and it prints `warming` while the replay runs. Use `--skip-edge` to send the request to the site and bypass the edge cache.

## What to Do Next

- [Domains and Mail](domains-mail.md) adds your own hostname and sets up sending mail.
- [Add Code](add-code.md) adds contributed modules and your own module.
- [Check and Repair](operate.md) covers the commands you run day to day.
- [Upgrade](upgrade.md) moves the checkout and the site to a newer release.
- [Move to Drupflare](migrate/to-workers.md) moves an existing server site onto Cloudflare.

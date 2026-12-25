# drangler

> Start, run and move a Drupflare site from your terminal

[![Release](https://img.shields.io/github/v/release/drupflare/drangler)](https://github.com/drupflare/drangler/releases)
[![Build](https://github.com/drupflare/drangler/actions/workflows/build.yml/badge.svg)](https://github.com/drupflare/drangler/actions/workflows/build.yml)
[![Prettier](https://github.com/drupflare/drangler/actions/workflows/prettier.yml/badge.svg)](https://github.com/drupflare/drangler/actions/workflows/prettier.yml)
[![codecov](https://codecov.io/gh/drupflare/drangler/branch/master/graph/badge.svg)](https://codecov.io/gh/drupflare/drangler)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Stars](https://img.shields.io/github/stars/drupflare/drangler?style=flat)](https://github.com/drupflare/drangler/stargazers)

drangler is the command line tool for [Drupflare](https://github.com/drupflare/worker), Drupal 11 on
Cloudflare Workers. It runs a site locally, deploys it to your own Cloudflare account or your own
server, develops modules against it, and moves an existing Drupal site on or off.

The guides are at [cli.drupflare.com](https://cli.drupflare.com).

---

## Table of Contents

- [Install](#install)
- [Quick Start](#quick-start)
- [Guides](#guides)
- [Out of Scope](#out-of-scope)
- [Development](#development)
- [License](#license)

---

## Install

```sh
bun add -g @drupflare/drangler
npm i -g @drupflare/drangler
```

Each release also has a single-file binary for Linux and macOS on x64 and arm64, and for Windows on
x64. Download
it from the [releases page](https://github.com/drupflare/drangler/releases), check it against the
`SHA256SUMS` beside it and put `drangler` on your `PATH`.

---

## Quick Start

```sh
npm i -g wrangler
wrangler login
drangler doctor
```

`doctor` reports which tools are present and how to install the missing ones. Then start a local
Drupal:

```sh
drangler dev
```

When you're happy with it, deploy and claim it:

```sh
drangler deploy
drangler site claim my-site.example
```

`site claim` prints the administrator password and the owner token once. The
[new site guide](docs/new-site.md) walks through each step.

---

## Guides

| Guide                                                   | What you'll do                                 |
| ------------------------------------------------------- | ---------------------------------------------- |
| [Install](docs/install.md)                              | Set up the tool and your Cloudflare sign-in    |
| [Start a New Site](docs/new-site.md)                    | Run, deploy and claim a site                   |
| [Add Code](docs/add-code.md)                            | Add modules and develop your own               |
| [Check and Repair](docs/operate.md)                     | Watch a site and fix what's wrong              |
| [Upgrade](docs/upgrade.md)                              | Move to a newer release                        |
| [Domains and Mail](docs/domains-mail.md)                | Add hostnames and send mail                    |
| [Self-Hosting with bastion](docs/bastion.md)            | Run a site on your own server                  |
| [Dashboard Commands](docs/dashboard.md)                 | Manage dashboard sites from the terminal       |
| [Preview a Copy](docs/migrate/preview.md)               | Duplicate an existing site without changing it |
| [Move to Drupflare](docs/migrate/to-workers.md)         | Migrate a server site                          |
| [Move Back to a Server](docs/migrate/back-to-server.md) | Take your site with you                        |
| [Commands](docs/commands.md)                            | Every command and what it writes               |
| [Configuration](docs/configuration.md)                  | Flags, config files, variables and workspaces  |
| [Errors and Exit Codes](docs/errors.md)                 | Read a failure in a script                     |

---

## Out of Scope

- **Deleting local files.** No command removes a file or a directory on your computer. A few
  remove things remotely and are named for it, such as `cf delete`, `domain remove`, `modify drop`
  and `environments delete`.
- **Holding a Cloudflare deploy credential.** `deploy` runs your `wrangler` with the login you
  already have.
- **Writing to a source server.** The commands drangler sends to a site you're migrating only read.
- **Building the Drupal packs.** `drangler build` runs `drupflare/worker`'s own build in a checkout.

---

## Development

```sh
bun run typecheck
bun run test       # no network, no daemon
bun run test:e2e   # a real Drupal in Docker and a local Durable Object
bun run docs:build # the documentation site
```

[`tests/e2e/README.md`](tests/e2e/README.md) covers the integration lane.

---

## License

MIT (c) Gregory Mitchell 2026. See [LICENSE](LICENSE).

# Crevv

**Create, revenue, meet your best crew**

Crevv is a local-first desktop workbench for creators and small teams. Bring your own AI CLI tools or API keys, create and organize content on your machine, schedule repeatable workflows, and publish to your own social accounts.

> **Status:** Active development (`v0.1.0` preview). Signed installers and GitHub Releases have not been published yet. macOS builds produced from source are currently **unsigned**.

## What Crevv does

### 1. Create locally with your own CLI tools or API keys
Connect the local AI CLIs you already use or plug in your own API keys. Draft text and generate image, video, audio, or music assets across **Home**, **Project**, **Canvas**, **Studio**, **Library**, and **Persona**. Your keys stay in your OS keychain, and your drafts stay on your machine.

### 2. Publish to your own social accounts
Connect your accounts with your own credentials or OAuth tokens and review every post before it goes out. Crevv never posts silently — live publishing always requires your explicit confirmation.

Supported platforms in the current codebase:
- **Social & microblogging:** Bluesky, X, Mastodon, Nostr, Lemmy, Farcaster
- **Blogs & articles:** WordPress, Ghost, Dev.to, Hashnode, Medium *(defaults to Copy Markdown + Medium Import; legacy token optional)*, Tumblr
- **Channels & chat:** Telegram Channel, Discord Channel, Slack Channel

### 3. Schedule posts & automate workflows
Plan upcoming posts on **Calendar** and chain multi-step **Workflows** from idea to draft to publish-ready output. Scheduled items run preflight checks, log activity, and flag posts when they are ready for your confirmation.

### 4. Plugins & workflow sharing
Extend your workspace with built-in plugin definitions and explore or remix setups in **Community** *(currently local-only inside the app — see [Current status](#current-status))*.

## Screenshots

> _Screenshots are coming soon._ No preview images are included in this repository yet.
>
> Planned captures once real desktop screenshots are taken:
> - **Home** — getting started, connected tools, and recent activity
> - **Studio & Canvas** — drafting and visual workflow building
> - **Calendar & Campaigns** — scheduling and preflight status
> - **Workflows, Plugins & Settings** — automation, API keys, and social account connections

## Why local-first?

- **Bring your own keys:** No Crevv subscription or hosted model relay required.
- **Credentials stay local:** API keys and social secrets are stored in your OS credential store (macOS Keychain on macOS; the core keyring wrapper also supports Linux Secret Service and Windows Credential Manager).
- **You control publishing:** Drafts live under `~/.crevv/`, and every live publish step waits for your approval.

## Quick start

### Download

Prebuilt signed installers and GitHub Releases are **not published yet**.

If you receive a local macOS preview disk image (`Crevv_0.1.0_macos_x86_64.dmg` with `SHA256SUMS`), follow [docs/install.md](docs/install.md) to verify the checksum, drag `Crevv.app` into `/Applications`, and allow the unsigned build through macOS Privacy & Security on first launch.

### Build from source

**macOS desktop app & DMG** (requires macOS 12.0+, Rust stable with `x86_64-apple-darwin`, Node.js/npm, and Xcode Command Line Tools; Apple Silicon runs the `x86_64` build via Rosetta 2):

```bash
./scripts/package-macos.sh
./scripts/verify-macos-package.sh
```

This writes `Crevv.app`, `Crevv_0.1.0_macos_x86_64.dmg`, and `SHA256SUMS` to `dist-release/`. See [docs/install.md](docs/install.md) for details.

**Local core & tests** (Rust stable, macOS or Linux):

```bash
cargo test --workspace
```

**Desktop UI dev & tests** (Node.js):

```bash
cd apps/desktop
npm ci --legacy-peer-deps
npm test
```

## Current status

Crevv is under active development and not yet ready as a general public release.

| Area | Status |
| --- | --- |
| **Releases & installers** | Not published yet (no GitHub Releases, tags, or signed installers) |
| **macOS packaging** | Local scripts build `.app` and `.dmg` (`x86_64`, macOS 12.0+, Rosetta 2 on Apple Silicon), **unsigned and unnotarized** |
| **Windows support** | Not supported yet |
| **Desktop shell & UI** | Present under `apps/desktop/` (Tauri 2 + React, English UI) |
| **Local CLI & API keys** | Implemented in source with OS keychain storage and connection testing |
| **Social publishing** | Bluesky, X, and 13 additional platform adapters implemented in source; live-account testing across platforms is ongoing |
| **Calendar & Workflows** | Implemented with preflight checks, reconciliation, and explicit publish confirmation (no unattended auto-posting) |
| **Plugins & Community** | UI, built-in definitions, and local remix/share are implemented; out-of-process plugin execution and remote Community sync are planned |
| **QA & benchmarks** | Automated tests exist; full manual desktop smoke tests and end-to-end performance checks are still in progress |

## Technical details

<details>
<summary>For developers: repository layout, local core, and protocols</summary>

```
apps/desktop/     Desktop shell (Tauri 2) and React + TypeScript UI
crates/core/      Resident local core process (crevv-core)
crates/ipc/       Newline-delimited JSON-RPC over a Unix domain socket
crates/adapters/  Supervisor for local CLI and MCP sessions (stdio & Streamable HTTP)
crates/plugins/   Deterministic execution helpers and host skeleton
crates/store/     Local data layout and persistence helpers
docs/             Install guide and architecture reference
scripts/          macOS packaging and verification scripts
```

`crevv-core` runs locally on a Unix domain socket without opening a network listening port. It keeps CLI and MCP sessions warm (supporting both stdio and Streamable HTTP `2026-07-28`), manages OS keychain storage, handles local backup/restore, and exposes the `crevv-bench` benchmark binary.

Full protocol notes, environment variables, data directory profiles (`crevv` vs `crevv-dev`), and current adapter limits are documented in [docs/architecture.md](docs/architecture.md).

</details>

- [docs/install.md](docs/install.md) — macOS packaging, verification, and unsigned first-launch guide
- [docs/architecture.md](docs/architecture.md) — Local core, IPC, CLI/MCP protocols, benchmarks, and data directories
- [apps/desktop/README.md](apps/desktop/README.md) — Desktop shell and bridge workspace notes

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).

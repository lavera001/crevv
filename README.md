# Crevv

**Create, revenue, meet your best crew**

Crevv is a desktop app for creators and small teams that keeps your work on your own computer. Connect the AI tools or API keys you already use, draft and organize content, plan repeatable workflows, and publish to your own social accounts.

> **Status:** Early preview (`v0.1.0`). Official downloads and signed installers are not available yet. Builds made from source on macOS are currently **unsigned**.

## What Crevv does

### 1. Create with your own AI tools or API keys
Connect AI tools already installed on your computer or add your own API keys. Write posts and create images, video, audio, or music across **Home**, **Project**, **Canvas**, **Studio**, **Library**, and **Persona**. Your keys stay in your computer's password manager, and your drafts stay on your machine.

### 2. Publish to your own social accounts
Connect your accounts using your own logins or keys, and review every post before it goes live. Crevv never posts behind your back — publishing always waits for your approval.

Supported platforms:
- **Social & microblogging:** Bluesky, X, Mastodon, Nostr, Lemmy, Farcaster
- **Blogs & articles:** WordPress, Ghost, Dev.to, Hashnode, Medium *(uses Copy Markdown + Medium Import by default)*, Tumblr
- **Channels & chat:** Telegram Channel, Discord Channel, Slack Channel

### 3. Schedule posts & automate workflows
Plan upcoming posts on **Calendar** and link steps together in **Workflows** — from rough idea to finished draft ready to share. Scheduled items run readiness checks, keep a history of activity, and let you know when they are ready for your approval.

### 4. Plugins & workflow sharing
Customize your workspace with built-in plugins and remix setups in **Community** *(currently saved only on your computer — see [Current status](#current-status))*.

## Screenshots

> _Screenshots are coming soon._ No preview images are included yet.
>
> Planned captures:
> - **Home** — getting started, connected tools, and recent activity
> - **Studio & Canvas** — drafting and visual workflow building
> - **Calendar & Campaigns** — scheduling and post readiness
> - **Workflows, Plugins & Settings** — automation, API keys, and social accounts

## Why local-first?

- **Bring your own keys:** No Crevv subscription or middleman server required.
- **Passwords stay on your device:** API keys and account logins are saved in your computer's built-in password manager (such as macOS Keychain).
- **You stay in control:** Drafts live in `~/.crevv/` on your computer, and nothing is published until you confirm it.

## Quick start

### Download

Official signed installers and GitHub Releases are **not published yet**.

If you have a local macOS preview disk image (`Crevv_0.1.0_macos_x86_64.dmg` and `SHA256SUMS`), follow [docs/install.md](docs/install.md) to verify the file, drag `Crevv.app` into **Applications**, and allow it in macOS **Privacy & Security** on first launch.

### Build from source

Requires macOS 12.0+ (Intel, or Apple Silicon via Rosetta 2), Rust, Node.js, and Xcode Command Line Tools:

```bash
./scripts/package-macos.sh
./scripts/verify-macos-package.sh
```

This creates `Crevv.app`, `Crevv_0.1.0_macos_x86_64.dmg`, and `SHA256SUMS` in `dist-release/`. See [docs/install.md](docs/install.md) for step-by-step details, or [docs/architecture.md](docs/architecture.md) for developer setup and test commands.

## Current status

Crevv is still in active development and is not ready for general release yet.

| Area | Status |
| --- | --- |
| **Downloads & installers** | Not published yet (no GitHub Releases or signed installers) |
| **macOS app** | Can be built locally for Intel Macs (macOS 12.0+, Apple Silicon via Rosetta 2); currently unsigned |
| **Windows support** | Not supported yet |
| **Desktop app** | Available in English |
| **AI tools & API keys** | Supported with built-in password storage and connection testing |
| **Social publishing** | Bluesky, X, and 13 more platforms built in; live-account testing is ongoing |
| **Calendar & Workflows** | Readiness checks, activity tracking, and manual approval before posting (no automatic unattended posting) |
| **Plugins & Community** | Built-in plugins and local remixing work today; third-party plugins and online Community sync are planned |
| **Testing** | Automated tests exist; full manual testing and speed checks are still in progress |

## Documentation

- [docs/install.md](docs/install.md) — How to install, verify, and build Crevv on macOS
- [docs/architecture.md](docs/architecture.md) — Technical architecture and developer guide
- [apps/desktop/README.md](apps/desktop/README.md) — Desktop app developer notes

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).

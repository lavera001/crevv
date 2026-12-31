# Crevv

Crevv is a local-first AI social content workbench: a desktop app powered by a Rust core that helps you write, plan, and publish content while keeping your data on your computer.

> Early preview for macOS. There are no official downloads yet, so build it from source.

## Features

- **Write and rewrite:** Draft posts and rewrite them naturally using a local AI CLI or your own API key.
- **Adapt for each platform:** Get platform-specific writing guidance and check your posts before publishing.
- **Plan campaigns:** Schedule, reschedule, and delete posts in Campaigns, or build repeatable Workflows.
- **Create with media:** Generate images, video, and audio, and organize your content in the Library.
- **Privacy:** Store your drafts and credentials locally. Nothing is published without your approval.

## Supported platforms

Crevv currently supports 23 platforms, with more being added:

- **Social:** Bluesky, X, Threads, Facebook Pages, Instagram, LinkedIn, Farcaster
- **Federated and communities:** Mastodon, Nostr, Lemmy, Reddit
- **Blogs:** WordPress (self-hosted), Ghost, Dev.to, Hashnode, Medium, Tumblr
- **Chat channels:** Telegram, Discord, Slack
- **Visual and live:** Pinterest, Dribbble, Twitch

Some platforms have limitations. For example, Medium mainly uses copy-and-import, Twitch supports only chat announcements and clips, and Facebook publishing is limited to Pages.

## Quick start

**Requirements:** macOS 12 or later (Intel, or Apple Silicon with Rosetta 2), Rust stable with the `x86_64-apple-darwin` target, Node.js 22, npm, and Xcode Command Line Tools. Windows is not supported yet.

### Run the app

```bash
git clone https://github.com/lavera001/crevv.git
cd crevv
./scripts/package-macos.sh
./scripts/verify-macos-package.sh
open dist-release/Crevv.app
```

This builds an unsigned app and a disk image in `dist-release/`. See the [installation guide](docs/install.md) for first-launch steps.

### Run tests

```bash
cargo test --workspace
cd apps/desktop
npm ci --legacy-peer-deps
npm test
```

## Repository structure

- `crates/core/` — Local Rust core for content generation, planning, and publishing.
- `crates/` — Other Rust crates for storage, IPC, AI adapters, and plugins.
- `apps/desktop/` — Tauri desktop app with a React and TypeScript UI.
- `docs/` and `scripts/` — Installation and architecture guides, plus macOS packaging scripts.

## License

[Apache-2.0](LICENSE)

# Crevv

Crevv is a local-first AI social content workbench: a desktop app powered by a Rust core that takes your content from first idea to published post.

**Write once, shape it for each platform, and keep your work on your own computer.**

> Early preview for macOS. There are no official downloads yet, so build it from source.

## Why Crevv

### Platform-aware, not generic cross-posting
Create a separate version of your post for each destination. Crevv checks each version against that platform's text, media, and formatting rules, and reminds you when AI-generated media may need a label. You decide whether to add one.

### Bring your own AI
Use AI tools already installed on your computer — Antigravity, OpenCode, or pi — or bring your own API key for an OpenAI-compatible provider. Crevv connects from your computer directly, without a Crevv cloud relay or subscription.

### Private by default, and you approve every post
Your drafts, personas, brand styles, and content calendar are stored on your computer. Social account credentials and OAuth tokens are kept in your operating system's keychain, and AI and media API keys are stored in encrypted local files. Nothing is published until you explicitly approve it.

### From idea to publishing in one desktop app
Built with **Rust and Tauri**, Crevv brings writing, AI rewriting, image, video, and audio generation, publishing checks, and **Campaigns** scheduling into one place. Schedule, reschedule, or delete posts, manage your assets in the Library, and save repeatable processes as Workflows.

### Open source and auditable
Crevv is fully open source under **Apache-2.0**. Read the code, build it yourself, and see exactly how your content and credentials are handled.

## Supported platforms

Crevv currently supports **23 platforms**, with more being added:

- **Social:** Bluesky, X, Threads, Facebook Pages, Instagram, LinkedIn, Farcaster
- **Federated and communities:** Mastodon, Nostr, Lemmy, Reddit
- **Blogs:** WordPress (self-hosted), Ghost, Dev.to, Hashnode, Medium, Tumblr
- **Chat channels:** Telegram, Discord, Slack
- **Visual and live:** Pinterest, Dribbble, Twitch

Some platforms have limitations. For example, Medium mainly uses copy-and-import, Twitch supports only chat announcements and clips, and Facebook publishing is limited to Pages.

## Quick start

**Requirements:** macOS 12 or later (Intel, or Apple Silicon with Rosetta 2), Rust stable with the `x86_64-apple-darwin` target, Node.js 22, npm, and Xcode Command Line Tools. Windows is not supported yet.

### Build and run

```bash
git clone https://github.com/lavera001/crevv.git
cd crevv
./scripts/package-macos.sh
./scripts/verify-macos-package.sh
open dist-release/Crevv.app
```

This builds an unsigned app and a disk image in `dist-release/`. See the [installation guide](docs/install.md) for first-launch steps.

### Run tests

Run the Rust tests from the repository root:

```bash
cargo test --workspace
```

Then run the desktop tests:

```bash
cd apps/desktop
npm ci --legacy-peer-deps
npm test
```

## Repository structure

- `crates/core/` — Local Rust core for content generation, planning, and publishing.
- `crates/` — Other Rust crates for storage, IPC, AI adapters, and plugins.
- `apps/desktop/` — Tauri desktop app with a React and TypeScript UI.
- `docs/` and `scripts/` — Installation and [architecture](docs/architecture.md) guides, plus macOS packaging scripts.

## License

[Apache-2.0](LICENSE)

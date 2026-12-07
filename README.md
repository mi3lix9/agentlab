![agentlab: AI coding agents that live on your own machine](docs/assets/banner-dark.png)

<p align="center">
  <b>Always-on AI coding agents on a machine you own: just for you, or shared with friends, family or a team.</b>
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2fbf6c">
  <img alt="Status: beta" src="https://img.shields.io/badge/status-beta-5b8cff">
  <img alt="Claude Code and Codex" src="https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex-5b8cff">
</p>

---

## ✨ What you get

- 🧠 **Agents that keep going.** Chats live on the machine in [T3](https://github.com/pingdotgg/t3code). Close the
  laptop, check in from your phone.
- 🔑 **Your own AI accounts.** Sign in with your Claude or Codex subscription; connect GitHub, Linear, Notion…
- 🛠️ **A real workshop.** A browser you can watch, Docker, a terminal, a file manager and an Android emulator.
- 🗂️ **As many agents as you want.** Work, side projects, experiments: each with its own files and logins.
- 🌱 **Companions, with or without chat apps.** Roles you write ("QA", "Release"), asked by @mention on Docket, each
  with only the board tools you enable for it. Give one Slack, Telegram, WhatsApp or Discord and it is also a bot in those apps:
  it hands work to your agent, reviews pull requests as its own GitHub App, and only acts for you where you called it.
  Your agent sets them up and changes them on request.
- 📋 **Docket, a board per agent.** Issues with statuses, comments and mentions, synced both ways with Linear. Assign
  one to your agent and it plans, opens a draft PR, gets it reviewed and merges after your OK.
- 📱 **A hub you can install.** One app for what needs you, live work, usage, devices, storage and settings; push
  notifications on your phone; light and dark, built on [Liquid Glass UI](https://github.com/Radwan-Albahrani/liquid-glass-ui).
- ⚡ **Code mode, if you want it.** Your agent can script its connectors in one go; anything that needs your OK still
  asks first.
- 🌍 **Public URLs when you need them.** Turn on `[public]` in `cluster.toml` once; then any agent runs
  `agentlab expose 3000 demo` and gets `https://demo-<agent>.example.com` for a webhook or a demo. Only the ports
  agents expose are public; the Cloudflare token stays on the host.
- 🔄 **Keeps itself up to date.** T3, Claude and Codex update inside each agent; agentlab updates itself nightly,
  never mid-task. Disks move to btrfs on their own, with progress on the hub.

## 🤝 Share it safely

- 🔐 Sign in through **Tailscale**, **Cloudflare** (only devices on your Cloudflare One client, over HTTPS with a real
  certificate and nothing to install on devices, or a sign-in page with Google, Microsoft or an email code) or a
  **Google login**.
- 🚪 Everyone gets their own sealed-off agents: no peeking at each other's files, chats or logins.
- 👀 Admins see everyone's status, never their chats, devices or companion insides. Whoever runs the machine itself
  can still reach everything, so make sure everyone knows who that is.

## 🚀 Get started

**Easiest:** give Claude Code or Codex access to the machine and say:

> *Set up agentlab from https://github.com/Radwan-Albahrani/agentlab using its skill.*

**Yourself:**

```sh
git clone https://github.com/Radwan-Albahrani/agentlab.git && agentlab/cli/agentctl setup
```

A few questions (how you'll reach it, your email, your agents), then it installs and starts everything. It only
stops when it needs you for something, like a token to paste or a link to open, and carries on from there.

New agent later? `agentctl agent add side-project you@example.com && agentctl apply`.
Ways to reach it from anywhere: [access guide](skills/agentlab/references/access.md).

## 📦 You'll need

- 🐧 Linux with Docker (or Windows with WSL)
- 💾 About 12 GB RAM and 30–60 GB disk per busy agent
- 🌐 Tailscale, Cloudflare, or a domain pointing at the machine

> 🧪 **Beta:** in daily use with Tailscale and Cloudflare. Please report what breaks.

## 📚 More

[How it works](docs/architecture.md) · [Operating it](skills/agentlab/references/operate.md) ·
[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md) ·
[MIT License](LICENSE)

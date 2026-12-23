# Security

agentlab guards people's code, chats and AI logins, so security reports get priority.

## Reporting a vulnerability

**Please don't open a public issue.** Use GitHub's private reporting instead: the repository's **Security** tab →
**Report a vulnerability**. Include what you found, how to reproduce it, and what an attacker could do with it.

You'll get an acknowledgement within a few days. Once a fix is ready we'll agree on a disclosure date and credit you
in the release notes unless you'd rather stay anonymous.

## What's in scope

Anything that lets someone do more than agentlab means to allow, for example:

- reaching another person's agent, chats, files, hub pages or companion (gate, hub scoping, routing)
- getting past sign-in or spoofing an identity in any access mode
- an agent reaching shared services or the host past the firewall, or escaping its container
- an agent making the host's root services (watcher, throttle, janitor, backups) read or write files they shouldn't
- secrets leaking into logs, results, the browser or another person's view

Not in scope: an admin opening other people's agents once `[auth] admin_open_agents` is turned on (off by default; by
design, documented, and written to the admin audit log), and attacks that need root on the host already.

## Verifying a release

The `agentlab-local` releases (tags `local-v<version>`) carry GitHub build provenance: an attestation, signed by the
release workflow's identity, that a file was built from this repository by `.github/workflows/local-release.yml`. The
release publishes it as `attestations.jsonl`. The install scripts check it when `gh` (GitHub CLI 2.55 or newer) is
installed and refuse a file that fails; without `gh` they warn and check the SHA-256 only. By hand:

```sh
gh attestation verify <file> --repo Radwan-Albahrani/agentlab --bundle attestations.jsonl \
  --signer-workflow Radwan-Albahrani/agentlab/.github/workflows/local-release.yml
```

The cluster itself is built from the git checkout (`agentctl update`), not from a release download.

## Supported versions

agentlab is early; fixes go to `main`. Run the latest `main` and `agentctl apply` to pick them up.

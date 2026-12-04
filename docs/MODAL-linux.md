# Running davai in a Modal Linux Session

`davai --modal` (or `davai-modal` / `npm run modal --`) provisions an on-demand Debian
Bookworm Linux container on Modal with Node 22+, Linux CLI/build tools (`git`, `ripgrep`,
`fd`, `jq`, `tmux`, `build-essential`, `python3`), and your local `davai` tree baked in.

Every `da_ops` file operation and `/bin/sh` shell command then runs natively inside Linux.

## Quick start

```bash
# Start (or reuse) a Linux davai session and attach your terminal to it:
davai --modal

# Start in the background and print the authenticated HTTPS Web UI URL:
davai --modal up -d

# Upload a local project folder into /workspace/<name> on launch:
davai --modal up -d --sync ./my-service

# Attach your terminal to the live Linux davai REPL (shared with the Web UI via tmux):
davai --modal shell

# Open a raw Linux bash shell in /workspace on the same container:
davai --modal shell --bash

# Run a one-shot Linux command inside the running sandbox:
davai --modal exec -- uname -a

# List active sandboxes and their HTTPS URLs:
davai --modal ls

# Terminate the active Linux sandbox (flushes persistent volumes first):
davai --modal down
```

## Storage & security model

- **Persistent volumes by default:** `/workspace` mounts the `davai-workspace` Modal
  Volume, and `/root/.davai/sessions` + `history.jsonl` link to `davai-state`. Pass
  `--ephemeral` for a zero-persistence scratch container.
- **RAM-only credentials:** Provider API keys from your local `~/.davai/.env` are
  filtered to platform-portable keys (excluding host Windows paths like `DAVAI_RO_DIRS`)
  and passed strictly via `modal.Secret.from_dict` into container memory. Keys are never
  baked into image layers or written onto persistent volumes.
- **Bounded lifetime:** Sandboxes default to `--idle-timeout 1800` (30 minutes idle
  auto-stop) and `--timeout 14400` (4 hours max) so forgotten sessions cannot leak spend.
- **Optional GPUs & sizing:** Pass `--cpu 8 --memory 16384` or `--gpu l40s` / `--gpu h100` /
  `--gpu b200` on `davai --modal up`.
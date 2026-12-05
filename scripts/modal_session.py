#!/usr/bin/env python3
"""Provision and manage ephemeral/persistent Linux `davai` sessions on Modal.

Architecture & Security Invariants:
  1. Uses `modal.Sandbox` (Modal >= 1.6) rather than standing `modal deploy` apps:
     every sandbox carries an explicit `idle_timeout` (default 30m) and max `timeout`
     (default 4h) so forgotten containers self-terminate cleanly.
  2. API keys from the operator's local `~/.davai/.env` (passed via stdin JSON from the
     Node launcher or read locally) are injected strictly via `modal.Secret.from_dict`
     into container RAM (`process.env`). They are NEVER baked into a `modal.Image` layer
     and NEVER written onto a persistent `modal.Volume`.
  3. Inside the Linux container, `tmux` hosts two windows on a real PTY:
       - window 0 (`davai`): `davai --web --host 0.0.0.0 --port 7878`
       - window 1 (`bash`):  interactive `bash -l` in `/workspace`
     Modal's `encrypted_ports=[7878]` exposes `davai`'s bearer-authenticated web UI over
     TLS (`https://...modal.run/?token=...`), while `modal shell <sb_id>` attaches a
     local terminal straight into the same live `tmux` session.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import secrets
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import modal

APP_NAME = "davai-linux"
WORKSPACE_VOL_NAME = "davai-workspace"
STATE_VOL_NAME = "davai-state"
WEB_PORT = 7878

SCRIPT_DIR = Path(__file__).resolve().parent
DAVAI_ROOT = SCRIPT_DIR.parent

PORTABLE_ENV_KEYS = (
    # Provider keys
    "DAVAI_ANTHROPIC_API_KEY",
    "ANTHROPIC_API_KEY",
    "DAVAI_OPENAI_API_KEY",
    "OPENAI_API_KEY",
    "DAVAI_GEMINI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "DAVAI_GROK_API_KEY",
    "XAI_API_KEY",
    "GROK_API_KEY",
    "DAVAI_OPENROUTER_API_KEY",
    "OPENROUTER_API_KEY",
    # Model & runtime behaviour (platform-neutral)
    "DAVAI_PROVIDER",
    "DAVAI_MODEL",
    "DAVAI_EFFORT",
    "DAVAI_MAX_TOKENS",
    "DAVAI_CONTEXT_LIMIT",
    "DAVAI_COMPACT_AT",
    "DAVAI_MAX_COST",
    "DAVAI_AGENTS_BUDGET",
    "DAVAI_TEMPERATURE",
    "DAVAI_SHELL_TIMEOUT",
    "DAVAI_STREAM_TIMEOUT",
    "DAVAI_SUDO_TTL",
    "DAVAI_THINKING",
    "DAVAI_STRICT_EVENTS",
    "DAVAI_CODE_MODE",
    "DAVAI_OPENAI_SURFACE",
    "DAVAI_OPENAI_API",
    "DAVAI_BASE_URL",
    "OPENAI_BASE_URL",
)

GPU_ALIASES = {
    "t4": "T4",
    "l4": "L4",
    "a10g": "A10G",
    "l40s": "L40S",
    "1xl40s": "L40S",
    "a100": "A100",
    "a100-80gb": "A100-80GB",
    "h100": "H100",
    "1xh100": "H100",
    "2xh100": "H100:2",
    "4xh100": "H100:4",
    "8xh100": "H100:8",
    "h200": "H200",
    "1xh200": "H200",
    "2xh200": "H200:2",
    "4xh200": "H200:4",
    "b200": "B200",
    "1xb200": "B200",
    "2xb200": "B200:2",
    "4xb200": "B200:4",
    "b300": "B300",
    "1xb300": "B300",
    "rtx-pro-6000": "RTX-PRO-6000",
}

SYNC_IGNORE_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".davai",
    "dist",
    "build",
}
SYNC_IGNORE_FILES = {".env", ".DS_Store"}


def resolve_gpu(raw: str | None) -> str | None:
    if not raw:
        return None
    key = raw.strip().lower()
    return GPU_ALIASES.get(key, raw.strip())


def parse_dotenv_simple(path: Path) -> dict[str, str]:
    """Minimal fallback .env parser when invoked directly without Node wrapper."""
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        if k and v:
            out[k] = v
    return out


def collect_portable_env(extra_json_env: dict[str, str] | None = None) -> dict[str, str]:
    """Gather portable API keys & settings, deliberately excluding Windows host paths."""
    home_dir = Path(os.environ.get("DAVAI_HOME") or (Path.home() / ".davai"))
    file_vars = parse_dotenv_simple(home_dir / ".env")
    merged: dict[str, str] = {}
    for k in PORTABLE_ENV_KEYS:
        val = os.environ.get(k) or file_vars.get(k)
        if val:
            merged[k] = val
    if extra_json_env:
        for k, v in extra_json_env.items():
            if v is not None and str(v) != "":
                merged[k] = str(v)
    return merged


def build_davai_image() -> modal.Image:
    """Build a cached Debian Bookworm + Node 22 + Linux dev tools + `davai` image."""
    img = (
        modal.Image.debian_slim(python_version="3.12")
        .apt_install(
            "bash",
            "tmux",
            "git",
            "curl",
            "ca-certificates",
            "gnupg",
            "ripgrep",
            "fd-find",
            "jq",
            "less",
            "procps",
            "psmisc",
            "lsof",
            "iproute2",
            "openssh-client",
            "build-essential",
            "pkg-config",
            "sudo",
            "locales",
            "nano",
            "unzip",
            "zip",
        )
        .run_commands(
            "sed -i '/en_US.UTF-8/s/^# //g' /etc/locale.gen && locale-gen",
            "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
            "apt-get install -y nodejs && apt-get clean && rm -rf /var/lib/apt/lists/*",
            "ln -sf /usr/bin/fdfind /usr/local/bin/fd || true",
            "mkdir -p /opt/davai /workspace",
        )
        .pip_install("pynacl>=1.5.0", "httpx>=0.27.0")
        .env(
            {
                "LANG": "en_US.UTF-8",
                "LC_ALL": "en_US.UTF-8",
                "TERM": "xterm-256color",
                "COLORTERM": "truecolor",
            }
        )
    )

    # Layer 2: Cache npm dependencies separately from source edits.
    img = img.add_local_file(DAVAI_ROOT / "package.json", "/opt/davai/package.json", copy=True)
    lock_file = DAVAI_ROOT / "package-lock.json"
    if lock_file.is_file():
        img = img.add_local_file(lock_file, "/opt/davai/package-lock.json", copy=True)
        img = img.run_commands("cd /opt/davai && npm ci --omit=dev --no-audit --no-fund")
    else:
        img = img.run_commands("cd /opt/davai && npm install --omit=dev --no-audit --no-fund")

    # Layer 3: Copy davai runtime source (fast rebuild on local edits).
    for sub in ("bin", "src", "docs", "scripts"):
        src_dir = DAVAI_ROOT / sub
        if src_dir.is_dir():
            img = img.add_local_dir(src_dir, f"/opt/davai/{sub}", copy=True)
    for fname in (".daignore", "README.md", "DAVAI.md"):
        fpath = DAVAI_ROOT / fname
        if fpath.is_file():
            img = img.add_local_file(fpath, f"/opt/davai/{fname}", copy=True)

    # Strip Windows CRLF from bin entrypoints and install an explicit `node` wrapper so
    # Windows checkouts (`#!/usr/bin/env node\r\n`) never fail Linux kernel shebang exec.
    img = img.run_commands(
        "sed -i 's/\\r$//' /opt/davai/bin/*.js && chmod +x /opt/davai/bin/*.js",
        "printf '#!/usr/bin/env bash\\nexec node /opt/davai/bin/davai.js \"$@\"\\n' > /usr/local/bin/davai && chmod +x /usr/local/bin/davai",
    )
    return img


BOOTSTRAP_SH = r"""#!/usr/bin/env bash
set -euo pipefail

mkdir -p /root/.davai /workspace

# Link persistent session/history storage if /data/davai volume is mounted,
# while keeping /root/.davai/.env strictly off the volume (RAM-only env vars).
if [ -d /data/davai ]; then
  mkdir -p /data/davai/sessions
  ln -sfn /data/davai/sessions /root/.davai/sessions
  if [ ! -e /data/davai/history.jsonl ]; then
    touch /data/davai/history.jsonl
  fi
  ln -sfn /data/davai/history.jsonl /root/.davai/history.jsonl
  if [ -f /data/davai/settings.json ]; then
    ln -sfn /data/davai/settings.json /root/.davai/settings.json
  fi
else
  mkdir -p /root/.davai/sessions
fi

WORKDIR="${DAVAI_MODAL_WORKDIR:-/workspace}"
mkdir -p "$WORKDIR"
cd "$WORKDIR"

# Configure comfortable tmux defaults (mouse scroll, 50k scrollback, UTF-8, status bar).
cat > /root/.tmux.conf <<'EOF'
set -g mouse on
set -g history-limit 50000
set -g default-terminal "xterm-256color"
set -ga terminal-overrides ",*256col*:Tc"
set -g status-style "bg=#111827,fg=#9ca3af"
set -g status-left "#[fg=#38bdf8,bold] modal:davai #[default] "
set -g status-right "#[fg=#6b7280]Ctrl+B n: bash/davai · Ctrl+B d: detach "
EOF

# If `--baffle` attached a Modal E2EE GPU worker, start the container-local 127.0.0.1:8090 E2EE proxy!
if [ -n "${DAVAI_BAFFLE_WORKER_URL:-}" ] && [ -n "${DAVAI_BAFFLE_PUBKEY:-}" ]; then
  python3 /opt/davai/scripts/baffle_e2ee_proxy.py >/tmp/baffle_e2ee_proxy.log 2>&1 &
  for _ in $(seq 1 20); do
    if curl -sf http://127.0.0.1:8090/health >/dev/null 2>&1; then break; fi
    sleep 0.2
  done
fi

# Build davai launch command inside tmux window 0 (`davai`), keeping window open on exit.
DAVAI_CMD="davai --web --host 0.0.0.0 --port 7878 ${DAVAI_MODAL_EXTRA_ARGS:-}"
tmux new-session -d -s davai -n davai -c "$WORKDIR" -x 140 -y 42 \
  "bash -lc '$DAVAI_CMD; code=\$?; echo \"[davai exited with \$code — dropping to bash]\"; exec bash -l'"
tmux new-window -t davai:1 -n bash -c "$WORKDIR" "bash -l"
tmux select-window -t davai:0

echo "DAVAI_SANDBOX_BOOTED $(uname -srm)"

# Keep sandbox PID 1 alive as long as the tmux session exists.
while tmux has-session -t davai 2>/dev/null; do
  sleep 2
done
"""


def capture_tmux_pane(sb: modal.Sandbox) -> str:
    try:
        p = sb.exec("bash", "-lc", "tmux capture-pane -p -t davai:0 2>&1 || true")
        p.wait()
        return "\n".join(ln for ln in p.stdout.read().splitlines() if ln.strip())
    except Exception:
        return ""


def wait_for_web_ready(base_url: str, token: str, sb: modal.Sandbox, timeout_sec: float = 45.0) -> dict[str, Any]:
    """Poll `GET /api/session` over Modal's HTTPS tunnel until `davai --web` is ready."""
    deadline = time.monotonic() + timeout_sec
    last_err = "waiting for server"
    target = f"{base_url.rstrip('/')}/api/session"
    polls = 0

    while time.monotonic() < deadline:
        polls += 1
        rc = sb.poll()
        if rc is not None:
            out = sb.stdout.read() if sb.stdout else ""
            err = sb.stderr.read() if sb.stderr else ""
            raise RuntimeError(
                f"Sandbox exited prematurely (code {rc}) before davai web server started.\n"
                f"stdout:\n{out}\nstderr:\n{err}"
            )
        # Check inside the container first so we fail fast if davai exited inside tmux.
        if polls >= 3 and polls % 3 == 0:
            pane = capture_tmux_pane(sb)
            if "[davai exited with " in pane:
                raise RuntimeError(f"davai exited during startup inside Linux container:\n{pane}")

        req = urllib.request.Request(
            target,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=4.0) as resp:
                if resp.status == 200:
                    return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            last_err = f"HTTP {e.code}"
        except Exception as e:
            last_err = str(e)
        time.sleep(0.5)

    pane = capture_tmux_pane(sb)
    raise RuntimeError(
        f"Timed out waiting for davai web server at {target} ({last_err})"
        + (f"\ntmux pane:\n{pane}" if pane else "")
    )


def sync_local_dir_to_sandbox(sb: modal.Sandbox, local_dir: Path, remote_dir: str) -> dict[str, int]:
    """Stream a local directory into the running Linux sandbox as a single gzipped tar archive."""
    local_dir = local_dir.resolve()
    if not local_dir.is_dir():
        raise FileNotFoundError(f"Local sync path is not a directory: {local_dir}")

    buf = io.BytesIO()
    file_count = 0

    def _filter(ti: tarfile.TarInfo) -> tarfile.TarInfo | None:
        nonlocal file_count
        parts = Path(ti.name).parts
        for p in parts:
            if p in SYNC_IGNORE_DIRS:
                return None
        if parts and parts[-1] in SYNC_IGNORE_FILES:
            return None
        if ti.isfile():
            file_count += 1
        return ti

    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        tf.add(str(local_dir), arcname=".", filter=_filter)

    payload = buf.getvalue()
    proc = sb.exec("bash", "-lc", f"mkdir -p '{remote_dir}' && tar -xzf - -C '{remote_dir}'")
    proc.stdin.write(payload)
    proc.stdin.write_eof()
    proc.stdin.drain()
    proc.wait()
    if proc.returncode != 0:
        err = proc.stderr.read()
        raise RuntimeError(f"Failed syncing {local_dir} -> {remote_dir}: {err}")
    return {"files": file_count, "bytes": len(payload)}


def list_davai_sandboxes() -> list[dict[str, Any]]:
    """Return active `davai` Modal sandboxes with tunnel and metadata."""
    rows: list[dict[str, Any]] = []
    try:
        app = modal.App.lookup(APP_NAME, create_if_missing=False)
    except Exception:
        return rows

    for sb in modal.Sandbox.list(app_id=app.app_id):
        if sb.poll() is not None:
            continue
        tags = {}
        try:
            tags = sb.get_tags() or {}
        except Exception:
            pass
        tunnel_url = None
        try:
            tunnels = sb.tunnels(timeout=3)
            if WEB_PORT in tunnels:
                tunnel_url = tunnels[WEB_PORT].url
        except Exception:
            pass
        rows.append(
            {
                "id": sb.object_id,
                "tunnelUrl": tunnel_url,
                "workdir": tags.get("workdir", "/workspace"),
                "gpu": tags.get("gpu", "cpu"),
                "ephemeral": tags.get("ephemeral") == "1",
                "createdAt": tags.get("created_at", ""),
            }
        )
    return rows


def probe_linux_specs(sb: modal.Sandbox) -> dict[str, str]:
    proc = sb.exec(
        "bash",
        "-lc",
        (
            "uname -srm; "
            "node --version; "
            "nproc; "
            "awk '/MemTotal/ {printf \"%.1f GiB\\n\", $2/1048576}' /proc/meminfo; "
            "if command -v nvidia-smi >/dev/null 2>&1; then "
            "nvidia-smi --query-gpu=name --format=csv,noheader | paste -sd ', ' -; "
            "else echo 'none'; fi"
        ),
    )
    proc.wait()
    lines = [ln.strip() for ln in proc.stdout.read().splitlines()]
    return {
        "kernel": lines[0] if len(lines) > 0 else "Linux",
        "node": lines[1] if len(lines) > 1 else "",
        "cpus": lines[2] if len(lines) > 2 else "",
        "memory": lines[3] if len(lines) > 3 else "",
        "gpu": lines[4] if len(lines) > 4 else "none",
    }


def attach_modal_shell(sb_id: str, bash_only: bool = False) -> int:
    cmd_inside = "cd /workspace && exec bash -l" if bash_only else "tmux attach -t davai || exec bash -l"
    cmd = [
        sys.executable,
        "-W",
        "ignore",
        "-m",
        "modal",
        "shell",
        sb_id,
        "--cmd",
        f"bash -lc '{cmd_inside}'",
    ]
    env = {**os.environ, "PYTHONWARNINGS": "ignore::DeprecationWarning"}
    return subprocess.call(cmd, env=env)


def cmd_up(args: argparse.Namespace) -> int:
    if not args.new:
        existing = list_davai_sandboxes()
        if existing:
            cur = existing[0]
            if args.json:
                print(json.dumps({"reused": True, **cur}), flush=True)
            else:
                print(f"Reusing running Modal Linux session: {cur['id']}")
                if cur.get("tunnelUrl"):
                    print(f"  tunnel  -> {cur['tunnelUrl']} (token from initial launch)")
                print(f"  workdir -> {cur['workdir']}  ({cur['gpu']})")
            if args.attach:
                return attach_modal_shell(cur["id"], bash_only=args.bash)
            return 0

    extra_env: dict[str, str] = {}
    if args.env_stdin:
        raw = sys.stdin.read()
        if raw.strip():
            extra_env = json.loads(raw)

    portable_env = collect_portable_env(extra_env)
    if args.provider:
        portable_env["DAVAI_PROVIDER"] = args.provider
    if args.model:
        portable_env["DAVAI_MODEL"] = args.model
    if args.effort:
        portable_env["DAVAI_EFFORT"] = args.effort
    if args.code_mode:
        portable_env["DAVAI_CODE_MODE"] = "true"

    if getattr(args, "baffle", False):
        baffle_home = Path(os.environ.get("BAFFLE_HOME") or (Path.home() / ".baffle"))
        bridge_file = baffle_home / "active_bridge.json"
        if not bridge_file.is_file():
            raise RuntimeError(
                f"No active Baffle bridge found at {bridge_file}.\n"
                "  Start one first in another terminal:  baffle serve -m inkling-2-mini --modal 1xb200"
            )
        bridge = json.loads(bridge_file.read_text(encoding="utf-8"))
        if not bridge.get("workerUrl") or not bridge.get("pubkeyBase64"):
            raise RuntimeError(f"Bridge file {bridge_file} is missing Modal E2EE workerUrl/pubkeyBase64.")
        portable_env["DAVAI_BAFFLE_WORKER_URL"] = str(bridge["workerUrl"])
        portable_env["DAVAI_BAFFLE_PUBKEY"] = str(bridge["pubkeyBase64"])
        portable_env["DAVAI_BAFFLE_MODEL"] = str(args.model or bridge.get("model") or "inkling-2-mini")
        portable_env["DAVAI_BAFFLE_HF_MODEL"] = str(bridge.get("hfModel") or portable_env["DAVAI_BAFFLE_MODEL"])
        portable_env["DAVAI_BAFFLE_LORA"] = str(bridge.get("lora") or "")
        portable_env["DAVAI_BAFFLE_CTX"] = str(bridge.get("maxModelLen") or 65536)
        portable_env["DAVAI_PROVIDER"] = "openai"
        portable_env["DAVAI_OPENAI_SURFACE"] = "chat"
        portable_env["DAVAI_BASE_URL"] = "http://127.0.0.1:8090/v1"
        portable_env["DAVAI_OPENAI_API_KEY"] = "baffle-modal-e2ee"
        portable_env["DAVAI_MODEL"] = portable_env["DAVAI_BAFFLE_MODEL"]
        portable_env.setdefault("DAVAI_THINKING", "true")

    web_token = secrets.token_urlsafe(20)
    workdir = args.workdir
    if args.sync and workdir == "/workspace":
        workdir = f"/workspace/{Path(args.sync).resolve().name}"

    extra_cli_flags: list[str] = []
    if args.code_mode:
        extra_cli_flags.append("--code-mode")
    if args.resume:
        extra_cli_flags.append("--resume" if args.resume is True else f"--resume {args.resume}")

    container_env = {
        **portable_env,
        "DAVAI_WEB_TOKEN": web_token,
        "DAVAI_RO_DIRS": "/etc:/var/log:/opt/davai:/tmp",
        "DAVAI_MODAL_WORKDIR": workdir,
        "DAVAI_MODAL_EXTRA_ARGS": " ".join(extra_cli_flags),
    }

    gpu_spec = resolve_gpu(args.gpu)
    app = modal.App.lookup(APP_NAME, create_if_missing=True)
    image = build_davai_image()

    volumes: dict[str, modal.Volume] = {}
    if not args.ephemeral:
        volumes["/workspace"] = modal.Volume.from_name(WORKSPACE_VOL_NAME, create_if_missing=True)
        volumes["/data/davai"] = modal.Volume.from_name(STATE_VOL_NAME, create_if_missing=True)

    if not args.json:
        sys.stderr.write(
            f"Provisioning Modal Linux sandbox (cpu={args.cpu}, mem={args.memory}MiB"
            f"{f', gpu={gpu_spec}' if gpu_spec else ''}"
            f"{', ephemeral' if args.ephemeral else ', persistent volumes'})...\n"
        )
        sys.stderr.flush()

    t0 = time.monotonic()
    tags = {
        "davai-session": "1",
        "workdir": workdir,
        "gpu": gpu_spec or "cpu",
        "ephemeral": "1" if args.ephemeral else "0",
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }

    sb = modal.Sandbox.create(
        "bash",
        "-lc",
        BOOTSTRAP_SH,
        app=app,
        image=image,
        secrets=[modal.Secret.from_dict(container_env)],
        volumes=volumes,
        workdir="/workspace",
        cpu=args.cpu,
        memory=args.memory,
        gpu=gpu_spec,
        encrypted_ports=[WEB_PORT],
        timeout=args.timeout,
        idle_timeout=args.idle_timeout,
        tags=tags,
    )

    try:
        sync_stats = None
        if args.sync:
            if not args.json:
                sys.stderr.write(f"Syncing {args.sync} -> {workdir} ...\n")
            sync_stats = sync_local_dir_to_sandbox(sb, Path(args.sync), workdir)

        tunnel = sb.tunnels()[WEB_PORT]
        web_url = f"{tunnel.url}/?token={web_token}"
        session_info = wait_for_web_ready(tunnel.url, web_token, sb)
    except Exception:
        try:
            sb.terminate()
        except Exception:
            pass
        raise
    specs = probe_linux_specs(sb)
    boot_ms = round((time.monotonic() - t0) * 1000)

    result = {
        "id": sb.object_id,
        "sessionId": session_info.get("id"),
        "provider": session_info.get("provider"),
        "model": session_info.get("model"),
        "writeRoot": session_info.get("writeRoot"),
        "webUrl": web_url,
        "tunnelUrl": tunnel.url,
        "token": web_token,
        "bootMs": boot_ms,
        "specs": specs,
        "ephemeral": bool(args.ephemeral),
        "sync": sync_stats,
        "idleTimeoutSec": args.idle_timeout,
        "timeoutSec": args.timeout,
    }

    if args.json:
        print(json.dumps(result), flush=True)
    else:
        print("")
        print(f"  davai · modal linux session ready ({boot_ms}ms)")
        print(f"  sandbox -> {sb.object_id}  ({specs['kernel']} · {specs['cpus']} vCPU · {specs['memory']} · gpu: {specs['gpu']} · node {specs['node']})")
        print(f"  model   -> {result['provider']}/{result['model']}  (session {result['sessionId']})")
        print(f"  write   -> {result['writeRoot']}{'  (persistent volume: davai-workspace)' if not args.ephemeral else '  (ephemeral)'}")
        if sync_stats:
            print(f"  synced  -> {sync_stats['files']} files ({sync_stats['bytes']} bytes compressed)")
        print(f"  web     -> {web_url}")
        print(f"  attach  -> davai --modal shell {sb.object_id}")
        print(f"  bash    -> davai --modal shell {sb.object_id} --bash")
        print(f"  stop    -> davai --modal down {sb.object_id}   (auto-idle stop: {args.idle_timeout // 60}m)")
        print("")

    if args.attach:
        return attach_modal_shell(sb.object_id, bash_only=args.bash)
    return 0


def cmd_ls(args: argparse.Namespace) -> int:
    rows = list_davai_sandboxes()
    if args.json:
        print(json.dumps(rows), flush=True)
        return 0
    if not rows:
        print("No active davai Modal Linux sessions.")
        return 0
    for r in rows:
        mode = "ephemeral" if r["ephemeral"] else "persistent"
        print(
            f"{r['id']}  {r['gpu']:<10}  {mode:<10}  {r['workdir']:<24}  "
            f"{r['tunnelUrl'] or '(no tunnel)'}  {r['createdAt']}"
        )
    return 0


def cmd_shell(args: argparse.Namespace) -> int:
    target = args.sandbox_id
    if not target:
        rows = list_davai_sandboxes()
        if not rows:
            sys.stderr.write("No active davai Modal session found. Start one with: davai --modal up\n")
            return 1
        target = rows[0]["id"]
    return attach_modal_shell(target, bash_only=args.bash)


def cmd_exec(args: argparse.Namespace) -> int:
    target = args.id
    if not target:
        rows = list_davai_sandboxes()
        if not rows:
            sys.stderr.write("No active davai Modal session found. Start one with: davai --modal up -d\n")
            return 1
        target = rows[0]["id"]

    if not args.command:
        sys.stderr.write("Usage: davai --modal exec [--id sb-...] -- <command...>\n")
        return 2

    sb = modal.Sandbox.from_id(target)
    tags = {}
    try:
        tags = sb.get_tags() or {}
    except Exception:
        pass
    workdir = args.workdir or tags.get("workdir") or "/workspace"
    if len(args.command) == 1:
        proc = sb.exec("bash", "-lc", args.command[0], workdir=workdir)
    else:
        proc = sb.exec(*args.command, workdir=workdir)

    for chunk in proc.stdout:
        sys.stdout.write(chunk)
        sys.stdout.flush()
    err_out = proc.stderr.read()
    if err_out:
        sys.stderr.write(err_out)
        sys.stderr.flush()
    proc.wait()
    return proc.returncode or 0


def cmd_down(args: argparse.Namespace) -> int:
    rows = list_davai_sandboxes()
    if args.sandbox_id and not args.all:
        targets = [args.sandbox_id]
    else:
        targets = [r["id"] for r in rows]

    if not targets:
        print("No active davai Modal Linux sessions to stop.")
        return 0

    for sid in targets:
        sb = modal.Sandbox.from_id(sid)
        # Flush any open files onto persistent volumes before terminating.
        try:
            flush = sb.exec("bash", "-lc", "sync")
            flush.wait()
        except Exception:
            pass
        sb.terminate()
        print(f"Terminated Modal Linux session {sid}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="davai --modal",
        description="Provision and control Linux davai sessions on Modal.",
    )
    sub = p.add_subparsers(dest="subcmd")

    up = sub.add_parser("up", help="Start (or reuse) a Linux davai session on Modal")
    up.add_argument("-d", "--detach", action="store_true", help="Start in background and print Web URL")
    up.add_argument("--attach", dest="attach_flag", action="store_true", help="Attach interactive terminal")
    up.add_argument("--bash", action="store_true", help="Attach to raw Linux bash instead of davai TUI")
    up.add_argument("--new", action="store_true", help="Always create a fresh sandbox even if one is running")
    up.add_argument("--ephemeral", action="store_true", help="Do not mount persistent Modal volumes")
    up.add_argument("--sync", metavar="DIR", help="Upload local directory into /workspace/<name>")
    up.add_argument("--workdir", default="/workspace", help="Container working directory (default: /workspace)")
    up.add_argument("--cpu", type=float, default=4.0, help="vCPU count (default: 4)")
    up.add_argument("--memory", type=int, default=8192, help="Memory in MiB (default: 8192)")
    up.add_argument("--gpu", help="Optional GPU preset (t4, l4, l40s, a100, h100, 4xh100, b200, ...)")
    up.add_argument("--idle-timeout", type=int, default=1800, help="Auto-terminate idle seconds (default: 1800)")
    up.add_argument("--timeout", type=int, default=14400, help="Max lifetime seconds (default: 14400)")
    up.add_argument("-m", "--model", help="Override DAVAI_MODEL inside Linux session")
    up.add_argument("--provider", help="Override DAVAI_PROVIDER inside Linux session")
    up.add_argument("--effort", help="Override DAVAI_EFFORT inside Linux session")
    up.add_argument("--code-mode", action="store_true", help="Enable transactional JS (`tx`) op")
    up.add_argument("--baffle", action="store_true", help="Point Linux davai at active `baffle serve` E2EE Modal worker")
    up.add_argument("--resume", nargs="?", const=True, help="Resume most recent or specified session ID")
    up.add_argument("--json", action="store_true", help="Emit machine-readable JSON output")
    up.add_argument("--env-stdin", action="store_true", help=argparse.SUPPRESS)

    ls_p = sub.add_parser("ls", aliases=["list", "status"], help="List active Linux davai sandboxes")
    ls_p.add_argument("--json", action="store_true", help="Emit JSON")

    sh_p = sub.add_parser("shell", aliases=["attach"], help="Attach interactive PTY to a running sandbox")
    sh_p.add_argument("sandbox_id", nargs="?", help="Sandbox ID (sb-...); defaults to most recent")
    sh_p.add_argument("--bash", action="store_true", help="Open raw bash shell instead of tmux davai session")

    ex_p = sub.add_parser("exec", help="Execute a command inside a running Linux sandbox")
    ex_p.add_argument("--id", help="Sandbox ID (sb-...); defaults to active sandbox")
    ex_p.add_argument("-C", "--workdir", help="Working directory inside Linux container")
    ex_p.add_argument("command", nargs=argparse.REMAINDER, help="Command (prefix with `-- `)")

    dn_p = sub.add_parser("down", aliases=["stop", "kill", "teardown"], help="Terminate active sandbox(es)")
    dn_p.add_argument("sandbox_id", nargs="?", help="Specific sb-... ID to terminate")
    dn_p.add_argument("-a", "--all", action="store_true", help="Terminate all active davai sandboxes")

    rs_p = sub.add_parser("restart", aliases=["reload"], help="Restart the Linux davai session (picks up .env/model changes)")
    rs_p.add_argument("-d", "--detach", action="store_true", help="Restart in background and print Web URL")
    rs_p.add_argument("--attach", dest="attach_flag", action="store_true", help="Attach interactive terminal after restart")
    rs_p.add_argument("--bash", action="store_true", help="Attach to raw Linux bash instead of davai TUI")
    rs_p.add_argument("--ephemeral", action="store_true", help="Do not mount persistent Modal volumes")
    rs_p.add_argument("--sync", metavar="DIR", help="Upload local directory into /workspace/<name>")
    rs_p.add_argument("--workdir", default="/workspace", help="Container working directory (default: /workspace)")
    rs_p.add_argument("--cpu", type=float, default=4.0, help="vCPU count (default: 4)")
    rs_p.add_argument("--memory", type=int, default=8192, help="Memory in MiB (default: 8192)")
    rs_p.add_argument("--gpu", help="Optional GPU preset (t4, l4, l40s, a100, h100, 4xh100, b200, ...)")
    rs_p.add_argument("--idle-timeout", type=int, default=1800, help="Auto-terminate idle seconds (default: 1800)")
    rs_p.add_argument("--timeout", type=int, default=14400, help="Max lifetime seconds (default: 14400)")
    rs_p.add_argument("-m", "--model", help="Override DAVAI_MODEL inside Linux session")
    rs_p.add_argument("--provider", help="Override DAVAI_PROVIDER inside Linux session")
    rs_p.add_argument("--effort", help="Override DAVAI_EFFORT inside Linux session")
    rs_p.add_argument("--code-mode", action="store_true", help="Enable transactional JS (`tx`) op")
    rs_p.add_argument("--baffle", action="store_true", help="Point Linux davai at active `baffle serve` E2EE Modal worker")
    rs_p.add_argument("--resume", nargs="?", const=True, help="Resume most recent or specified session ID")
    rs_p.add_argument("--json", action="store_true", help="Emit machine-readable JSON output")
    rs_p.add_argument("--env-stdin", action="store_true", help=argparse.SUPPRESS)

    return p


def main(argv: list[str] | None = None) -> int:
    raw = list(sys.argv[1:] if argv is None else argv)
    known_sub = {
        "up", "restart", "reload", "ls", "list", "status",
        "shell", "attach", "exec", "down", "stop", "kill", "teardown",
        "-h", "--help",
    }
    if not raw or raw[0] not in known_sub:
        raw = ["up", *raw]

    parser = build_parser()
    args = parser.parse_args(raw)

    if args.subcmd in ("restart", "reload"):
        cmd_down(argparse.Namespace(sandbox_id=None, all=True))
        args.new = True
        is_tty = sys.stdin.isatty() and sys.stdout.isatty()
        args.attach = bool(args.attach_flag or (is_tty and not args.detach and not args.json))
        return cmd_up(args)
    if args.subcmd == "up":
        is_tty = sys.stdin.isatty() and sys.stdout.isatty()
        args.attach = bool(args.attach_flag or (is_tty and not args.detach and not args.json))
        return cmd_up(args)
    if args.subcmd in ("ls", "list", "status"):
        return cmd_ls(args)
    if args.subcmd in ("shell", "attach"):
        return cmd_shell(args)
    if args.subcmd == "exec":
        if args.command and args.command[0] == "--":
            args.command = args.command[1:]
        return cmd_exec(args)
    if args.subcmd in ("down", "stop", "kill", "teardown"):
        return cmd_down(args)

    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
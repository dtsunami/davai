#!/usr/bin/env python3
"""Container-local (`127.0.0.1:8090`) E2EE OpenAI Bridge inside a Modal Linux Sandbox.

Used when `davai --modal [up|restart] --baffle` connects a remote Linux `davai` container
directly to a running `baffle` E2EE Modal GPU worker (`X25519 SealedBox` outbound +
`XChaCha20-Poly1305` `baffle-stream-seq:<n>` NDJSON inbound) inside Modal's datacenter.
"""

from __future__ import annotations

import base64
import json
import os
import secrets
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx
from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_decrypt
from nacl.public import PublicKey, SealedBox

WORKER_URL = os.environ["DAVAI_BAFFLE_WORKER_URL"].rstrip("/")
WORKER_PUBKEY = PublicKey(base64.b64decode(os.environ["DAVAI_BAFFLE_PUBKEY"]))
MODEL_ID = os.environ.get("DAVAI_BAFFLE_MODEL", "inkling-2-mini")
HF_MODEL = os.environ.get("DAVAI_BAFFLE_HF_MODEL", MODEL_ID)
LORA_NAME = os.environ.get("DAVAI_BAFFLE_LORA", "")
MAX_MODEL_LEN = int(os.environ.get("DAVAI_BAFFLE_CTX", "65536"))
LISTEN_PORT = int(os.environ.get("DAVAI_BAFFLE_PORT", "8090"))


def split_think_tags(text: str, state: dict[str, Any]) -> list[tuple[str, str]]:
    """Minimal streaming `<think>...</think>` splitter matching baffle's ThinkTagStreamSplitter."""
    state["buf"] += text
    out: list[tuple[str, str]] = []
    while True:
        buf = state["buf"]
        if not state["in_think"]:
            idx = buf.find("<think>")
            cidx = buf.find("</think>")
            if cidx != -1 and (idx == -1 or cidx < idx):
                if cidx > 0:
                    out.append(("thinking", buf[:cidx]))
                state["buf"] = buf[cidx + 8 :].lstrip("\r\n")
                continue
            if idx != -1:
                if idx > 0:
                    out.append(("text", buf[:idx]))
                state["buf"] = buf[idx + 7 :]
                state["in_think"] = True
                continue
            hold = max(
                (k for k in range(1, 8) if buf.endswith("<think>"[:k]) or buf.endswith("</think>"[:k])),
                default=0,
            )
            safe = len(buf) - hold
            if safe > 0:
                out.append(("text", buf[:safe]))
                state["buf"] = buf[safe:]
            break
        else:
            cidx = buf.find("</think>")
            if cidx != -1:
                if cidx > 0:
                    out.append(("thinking", buf[:cidx]))
                state["buf"] = buf[cidx + 8 :].lstrip("\r\n")
                state["in_think"] = False
                continue
            hold = max((k for k in range(1, 8) if buf.endswith("</think>"[:k])), default=0)
            safe = len(buf) - hold
            if safe > 0:
                out.append(("thinking", buf[:safe]))
                state["buf"] = buf[safe:]
            break
    return out


class BaffleProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def _send_json(self, code: int, obj: Any) -> None:
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/health":
            self._send_json(200, {"ok": True, "model": MODEL_ID, "hfModel": HF_MODEL, "maxModelLen": MAX_MODEL_LEN})
            return
        if path in ("/v1/models", "/models"):
            ids = list(dict.fromkeys([m for m in (MODEL_ID, HF_MODEL, LORA_NAME) if m]))
            max_out = min(65536, max(4096, MAX_MODEL_LEN // 2))
            data = [
                {
                    "id": mid,
                    "object": "model",
                    "created": int(time.time()),
                    "owned_by": "baffle-modal-e2ee",
                    "name": mid,
                    "context_length": MAX_MODEL_LEN,
                    "top_provider": {"context_length": MAX_MODEL_LEN, "max_completion_tokens": max_out},
                    "pricing": {"prompt": "0", "completion": "0"},
                    "architecture": {"input_modalities": ["text"], "output_modalities": ["text"]},
                    "supported_parameters": ["reasoning", "include_reasoning", "temperature", "max_tokens"],
                }
                for mid in ids
            ]
            self._send_json(200, {"object": "list", "data": data})
            return
        self._send_json(404, {"error": {"message": "Not found"}})

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path not in ("/v1/chat/completions", "/chat/completions"):
            self._send_json(404, {"error": {"message": "Not found"}})
            return

        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}

        flat_msgs = []
        for m in body.get("messages") or []:
            content = m.get("content", "")
            if isinstance(content, list):
                content = "\n".join(p if isinstance(p, str) else (p.get("text") or "") for p in content)
            row: dict[str, Any] = {"role": m.get("role", "user"), "content": str(content)}
            if m.get("role") == "assistant" and m.get("reasoning_content"):
                row["reasoning_content"] = m["reasoning_content"]
            flat_msgs.append(row)

        total_chars = sum(len(m["content"]) + 16 for m in flat_msgs)
        est_in = total_chars // 3 + 1
        req_max = int(body.get("max_completion_tokens") or body.get("max_tokens") or 16384)
        safe_max = max(1, min(req_max, MAX_MODEL_LEN - est_in - 512))
        effort = body.get("reasoning_effort") or (body.get("reasoning") or {}).get("effort") or "medium"

        reply_key = secrets.token_bytes(32)
        inner: dict[str, Any] = {
            "model": HF_MODEL,
            "max_tokens": safe_max,
            "temperature": float(body.get("temperature", 0.2)),
            "reasoning_effort": effort,
            "replyKey": base64.b64encode(reply_key).decode("ascii"),
            "messages": flat_msgs,
        }
        if LORA_NAME:
            inner["lora"] = LORA_NAME

        sealed = SealedBox(WORKER_PUBKEY).encrypt(json.dumps(inner).encode("utf-8"))
        envelope = {
            "scheme": "libsodium-seal",
            "payload": base64.b64encode(sealed).decode("ascii"),
        }

        cmpl_id = f"chatcmpl-{secrets.token_hex(12)}"
        created = int(time.time())
        served_model = body.get("model") or MODEL_ID
        want_stream = bool(body.get("stream", False))
        include_usage = (body.get("stream_options") or {}).get("include_usage", True) is not False

        if want_stream:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("Connection", "close")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            def emit_sse(payload: dict[str, Any]) -> None:
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
                self.wfile.flush()

            emit_sse({
                "id": cmpl_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": served_model,
                "choices": [{"index": 0, "delta": {"role": "assistant"}, "finish_reason": None}],
            })

        seq_expected = 0
        saw_native_reasoning = False
        split_state: dict[str, Any] = {"in_think": False, "buf": ""}
        acc_text: list[str] = []
        acc_think: list[str] = []
        last_usage = None
        finish_reason = "stop"
        sent_finish = False

        with httpx.Client(timeout=None) as client:
            with client.stream("POST", f"{WORKER_URL}/e2ee/chat/stream", json=envelope) as resp:
                resp.raise_for_status()
                for raw_line in resp.iter_lines():
                    line = raw_line.strip()
                    if not line:
                        continue
                    row_env = json.loads(line)
                    seq = int(row_env["seq"])
                    if seq != seq_expected:
                        raise RuntimeError(f"E2EE seq mismatch: expected {seq_expected}, got {seq}")
                    seq_expected += 1
                    pt = crypto_aead_xchacha20poly1305_ietf_decrypt(
                        base64.b64decode(row_env["ciphertext"]),
                        f"baffle-stream-seq:{seq}".encode("ascii"),
                        base64.b64decode(row_env["nonce"]),
                        reply_key,
                    )
                    ev = json.loads(pt.decode("utf-8"))
                    t = ev.get("t")
                    if t == "thinking" and ev.get("delta"):
                        saw_native_reasoning = True
                        d = ev["delta"]
                        if want_stream:
                            emit_sse({
                                "id": cmpl_id,
                                "object": "chat.completion.chunk",
                                "created": created,
                                "model": served_model,
                                "choices": [{"index": 0, "delta": {"reasoning_content": d}, "finish_reason": None}],
                            })
                        else:
                            acc_think.append(d)
                    elif t == "text" and ev.get("delta"):
                        parts = [("text", ev["delta"])] if saw_native_reasoning else split_think_tags(ev["delta"], split_state)
                        for kind, delta in parts:
                            if not delta:
                                continue
                            if want_stream:
                                field = "reasoning_content" if kind == "thinking" else "content"
                                emit_sse({
                                    "id": cmpl_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": served_model,
                                    "choices": [{"index": 0, "delta": {field: delta}, "finish_reason": None}],
                                })
                            else:
                                (acc_think if kind == "thinking" else acc_text).append(delta)
                    elif t == "usage":
                        p_tok = int(ev.get("in") or 0)
                        c_tok = int(ev.get("out") or 0)
                        last_usage = {"prompt_tokens": p_tok, "completion_tokens": c_tok, "total_tokens": p_tok + c_tok}
                    elif t == "error":
                        raise RuntimeError(ev.get("message") or "Upstream E2EE worker error")
                    elif t == "stop":
                        if split_state["buf"]:
                            kind = "thinking" if split_state["in_think"] else "text"
                            rem = split_state["buf"]
                            split_state["buf"] = ""
                            if want_stream:
                                field = "reasoning_content" if kind == "thinking" else "content"
                                emit_sse({
                                    "id": cmpl_id,
                                    "object": "chat.completion.chunk",
                                    "created": created,
                                    "model": served_model,
                                    "choices": [{"index": 0, "delta": {field: rem}, "finish_reason": None}],
                                })
                            else:
                                (acc_think if kind == "thinking" else acc_text).append(rem)
                        finish_reason = "length" if ev.get("reason") == "max_tokens" else "stop"
                        if want_stream:
                            sent_finish = True
                            emit_sse({
                                "id": cmpl_id,
                                "object": "chat.completion.chunk",
                                "created": created,
                                "model": served_model,
                                "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                            })

        if want_stream:
            if not sent_finish:
                emit_sse({
                    "id": cmpl_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": served_model,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                })
            if include_usage and last_usage:
                emit_sse({
                    "id": cmpl_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": served_model,
                    "choices": [],
                    "usage": last_usage,
                })
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        else:
            msg: dict[str, Any] = {"role": "assistant", "content": "".join(acc_text)}
            if acc_think:
                msg["reasoning_content"] = "".join(acc_think)
            self._send_json(200, {
                "id": cmpl_id,
                "object": "chat.completion",
                "created": created,
                "model": served_model,
                "choices": [{"index": 0, "message": msg, "finish_reason": finish_reason}],
                "usage": last_usage or {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            })


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", LISTEN_PORT), BaffleProxyHandler)
    srv.serve_forever()
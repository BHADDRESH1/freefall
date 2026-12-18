"""Local voice & desktop-action bridge for Freefall + Parakeet v3 + Ollama.

Runs on Windows using Freefall's bundled Python (no extra pip packages):
  "C:\\Program Files\\Freefall\\brain\\python\\python.exe" -I -B bridge/server.py

Provides:
  - GET  /api/health        Check Parakeet v3, Ollama qwen3.5:2b, and Freefall brain
  - POST /api/transcribe    Transcribe WAV audio locally via Parakeet v3 (CPU, offline)
  - POST /api/run           Stream `freefall run` (dry-run preview or confirmed live) as NDJSON
  - POST /api/stop          Stop any active Freefall task immediately
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from starlette.applications import Starlette
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route

FREEFALL_PYTHON = os.environ.get(
    "FREEFALL_PYTHON",
    r"C:\Program Files\Freefall\brain\python\python.exe",
)
OLLAMA_TAGS_URL = os.environ.get("OLLAMA_TAGS_URL", "http://127.0.0.1:11434/api/tags")
OLLAMA_MODEL = os.environ.get("FREEFALL_OLLAMA_MODEL", "qwen3.5:2b")
PROVIDER_SPEC = os.environ.get("FREEFALL_PROVIDER", f"ollama:{OLLAMA_MODEL}")
DECIDER_SPEC = os.environ.get("FREEFALL_DECIDER", "local")
STT_SPEC = os.environ.get("FREEFALL_STT", "parakeet:v3")
BRIDGE_HOST = os.environ.get("FREEFALL_BRIDGE_HOST", "127.0.0.1")
BRIDGE_PORT = int(os.environ.get("FREEFALL_BRIDGE_PORT", "8787"))
BRIDGE_TOKEN = os.environ.get("FREEFALL_BRIDGE_TOKEN", "").strip()
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.environ.get("FREEFALL_ALLOWED_ORIGINS", "").split(",")
    if o.strip()
]

RUNS_DIR = Path(tempfile.gettempdir()) / "freefall-bridge-runs"
RUNS_DIR.mkdir(parents=True, exist_ok=True)

_asr_lock = threading.Lock()
_asr_model: Any = None
_run_lock = asyncio.Lock()
_active_proc: asyncio.subprocess.Process | None = None

_CMD_RE = re.compile(r"^\[\s*[\d.]+\]\s+cmd\s+(\S+)\s+(.*)$")
_GATE_RE = re.compile(r"^\[\s*[\d.]+\]\s+gate:\s+(.*)$")
_RESULT_RE = re.compile(r"^\[\s*[\d.]+\]\s+result:\s+(.*)$")


def _origin_allowed(origin: str) -> bool:
    if not origin:
        return True
    if origin in ALLOWED_ORIGINS:
        return True
    if origin.startswith(("http://localhost:", "http://127.0.0.1:", "http://localhost", "http://127.0.0.1")):
        return True
    if origin.startswith("https://") and origin.endswith(".vercel.app"):
        return True
    return False


class CorsAndAuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        origin = request.headers.get("origin", "")
        cors_origin = origin if _origin_allowed(origin) else ""

        def add_cors(resp: Response) -> Response:
            if cors_origin:
                resp.headers["Access-Control-Allow-Origin"] = cors_origin
                resp.headers["Vary"] = "Origin"
            elif not origin:
                resp.headers["Access-Control-Allow-Origin"] = "*"
            resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            resp.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Bridge-Token"
            resp.headers["Access-Control-Allow-Private-Network"] = "true"
            return resp

        if request.method == "OPTIONS":
            return add_cors(Response(status_code=204))

        if BRIDGE_TOKEN and request.url.path != "/api/health":
            auth = request.headers.get("authorization", "")
            token = auth[7:].strip() if auth.lower().startswith("bearer ") else request.headers.get("x-bridge-token", "").strip()
            if token != BRIDGE_TOKEN:
                return add_cors(JSONResponse({"error": "Unauthorized: invalid or missing bridge token"}, status_code=401))

        resp = await call_next(request)
        return add_cors(resp)


def _get_asr():
    global _asr_model
    with _asr_lock:
        if _asr_model is None:
            from freefall.audio import local_speech

            why = local_speech.problem(STT_SPEC)
            if why:
                raise RuntimeError(why)
            _asr_model = local_speech.Model(STT_SPEC)
        return _asr_model


def _transcribe_wav_bytes(wav_bytes: bytes) -> tuple[str, float, float]:
    t0 = time.perf_counter()
    with wave.open(io.BytesIO(wav_bytes), "rb") as w:
        channels = w.getnchannels()
        sampwidth = w.getsampwidth()
        rate = w.getframerate()
        frames = w.readframes(w.getnframes())
    if sampwidth != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got {sampwidth * 8}-bit")
    if channels == 2:
        import numpy as np

        arr = np.frombuffer(frames, dtype=np.int16).reshape(-1, 2).mean(axis=1).astype(np.int16)
        frames = arr.tobytes()
    elif channels != 1:
        raise ValueError(f"Expected mono or stereo WAV, got {channels} channels")

    duration_s = (len(frames) / 2) / max(1, rate)
    model = _get_asr()
    text = model.transcribe(frames, rate)
    latency_ms = (time.perf_counter() - t0) * 1000
    return text, latency_ms, duration_s


async def health(request: Request) -> JSONResponse:
    from freefall.audio import local_speech

    parakeet_problem = local_speech.problem(STT_SPEC)
    ollama_ok = False
    has_qwen = False
    ollama_err = None
    try:
        async with httpx.AsyncClient(timeout=2.5, trust_env=False) as client:
            r = await client.get(OLLAMA_TAGS_URL)
            if r.status_code == 200:
                ollama_ok = True
                models = [m.get("name") for m in r.json().get("models", [])]
                has_qwen = OLLAMA_MODEL in models
    except Exception as exc:
        ollama_err = str(exc)

    return JSONResponse(
        {
            "ok": parakeet_problem is None and ollama_ok and has_qwen,
            "parakeet": {
                "spec": STT_SPEC,
                "ready": parakeet_problem is None,
                "problem": parakeet_problem,
                "local": True,
            },
            "ollama": {
                "reachable": ollama_ok,
                "model": OLLAMA_MODEL,
                "has_model": has_qwen,
                "error": ollama_err,
            },
            "provider": PROVIDER_SPEC,
            "decider": DECIDER_SPEC,
            "auth_required": bool(BRIDGE_TOKEN),
            "busy": _run_lock.locked(),
        }
    )


async def transcribe(request: Request) -> JSONResponse:
    body = await request.body()
    if not body:
        return JSONResponse({"error": "Empty audio payload"}, status_code=400)
    try:
        text, latency_ms, duration_s = await asyncio.to_thread(_transcribe_wav_bytes, body)
        return JSONResponse(
            {
                "text": text,
                "latency_ms": round(latency_ms, 1),
                "duration_s": round(duration_s, 2),
                "stt": STT_SPEC,
                "local": True,
            }
        )
    except Exception as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)


async def run_task(request: Request) -> Response:
    global _active_proc
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON body"}, status_code=400)

    text = str(payload.get("text", "")).strip()
    mode = str(payload.get("mode", "dry-run")).strip().lower()
    max_turns = int(payload.get("max_turns", 3 if mode == "dry-run" else 5))
    max_turns = max(1, min(max_turns, 10))

    if not text:
        return JSONResponse({"error": "Task text is required"}, status_code=400)
    if len(text) > 500:
        return JSONResponse({"error": "Task text too long (max 500 chars)"}, status_code=400)
    if mode not in ("dry-run", "live"):
        return JSONResponse({"error": "mode must be 'dry-run' or 'live'"}, status_code=400)
    if _run_lock.locked():
        return JSONResponse({"error": "Another Freefall task is currently running"}, status_code=409)

    async def event_stream():
        global _active_proc
        async with _run_lock:
            args = [
                FREEFALL_PYTHON,
                "-I",
                "-B",
                "-m",
                "freefall",
                "run",
                "--provider",
                PROVIDER_SPEC,
                "--decider",
                DECIDER_SPEC,
                "--stt",
                STT_SPEC,
                "--text",
                text,
                "--max-turns",
                str(max_turns),
                "--runs-dir",
                str(RUNS_DIR),
            ]
            if mode == "live":
                args.extend(["--live", "--yes-live"])
            else:
                args.extend(["--dry-run", "--no-tap"])

            yield json.dumps({"type": "start", "text": text, "mode": mode, "provider": PROVIDER_SPEC}) + "\n"
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            _active_proc = proc
            result_line = ""
            try:
                assert proc.stdout is not None
                while True:
                    raw = await proc.stdout.readline()
                    if not raw:
                        break
                    line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                    if not line:
                        continue
                    yield json.dumps({"type": "log", "line": line}) + "\n"
                    if m := _CMD_RE.match(line):
                        yield json.dumps({"type": "cmd", "id": m.group(1), "command": m.group(2)}) + "\n"
                    elif m := _GATE_RE.match(line):
                        yield json.dumps({"type": "gate", "verdict": m.group(1)}) + "\n"
                    elif m := _RESULT_RE.match(line):
                        result_line = m.group(1)
                rc = await proc.wait()
                yield json.dumps({"type": "done", "exit_code": rc, "result": result_line, "mode": mode}) + "\n"
            finally:
                if _active_proc is proc:
                    _active_proc = None

    return StreamingResponse(event_stream(), media_type="application/x-ndjson")


async def stop_task(request: Request) -> JSONResponse:
    proc = _active_proc
    if proc is not None and proc.returncode is None:
        proc.terminate()
        return JSONResponse({"stopped": True})
    return JSONResponse({"stopped": False, "message": "No active task"})


app = Starlette(
    routes=[
        Route("/api/health", health, methods=["GET"]),
        Route("/api/transcribe", transcribe, methods=["POST"]),
        Route("/api/run", run_task, methods=["POST"]),
        Route("/api/stop", stop_task, methods=["POST"]),
    ],
)
app.add_middleware(CorsAndAuthMiddleware)


def main() -> None:
    print(f"Starting Freefall Local Voice Bridge on http://{BRIDGE_HOST}:{BRIDGE_PORT}")
    print(f"Preloading {STT_SPEC} on CPU...")
    try:
        _get_asr()
        print(f"{STT_SPEC} loaded and ready (100% offline).")
    except Exception as exc:
        print(f"Warning: {STT_SPEC} preload failed: {exc}", file=sys.stderr)
    uvicorn.run(app, host=BRIDGE_HOST, port=BRIDGE_PORT, log_level="info")


if __name__ == "__main__":
    main()

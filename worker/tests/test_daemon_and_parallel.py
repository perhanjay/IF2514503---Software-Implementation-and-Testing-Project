import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src")))

import daemon as daemon_mod
import worker as worker_mod
from worker_tasks import storage


def test_dispatch_worker_mode_rejects_unknown_mode():
    with pytest.raises(ValueError, match="Unsupported worker mode"):
        worker_mod.dispatch_worker_mode("--unknown", {})


def test_daemon_server_health_auth_and_run_dispatch():
    started_port = []
    calls = []

    def fake_dispatch(mode, payload):
        calls.append((mode, payload))
        if mode == "--bad-input":
            raise ValueError("Input tidak valid")
        return {"ok": True, "echo": payload.get("val")}

    from http.server import ThreadingHTTPServer

    orig_serve = ThreadingHTTPServer.serve_forever
    server_holder = {}

    def capture_serve(self):
        server_holder["server"] = self
        started_port.append(self.server_address[1])
        orig_serve(self)

    ThreadingHTTPServer.serve_forever = capture_serve
    try:
        thread = threading.Thread(
            target=daemon_mod.run_daemon_server,
            args=(fake_dispatch,),
            kwargs={
                "health_fn": lambda: {"models": {"demucsLoaded": True}},
                "host": "127.0.0.1",
                "port": 0,
                "auth_token": "secret-tok",
            },
            daemon=True,
        )
        thread.start()

        deadline = time.time() + 5.0
        while not started_port and time.time() < deadline:
            time.sleep(0.02)
        assert started_port, "Daemon did not start in time"
        port = started_port[0]

        # 1. Unauthorized without token
        with pytest.raises(urllib.error.HTTPError) as unauth_err:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=3)
        assert unauth_err.value.code == 401

        # 2. Authorized /health
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/health",
            headers={"X-Polaris-Worker-Token": "secret-tok"},
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            assert resp.status == 200
            health = json.loads(resp.read().decode("utf-8"))
            assert health["status"] == "ok"
            assert health["models"]["demucsLoaded"] is True

        # 3. Authorized /run success
        run_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/run",
            data=json.dumps({"mode": "--classify-stdin", "payload": {"val": 42}}).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "X-Polaris-Worker-Token": "secret-tok",
            },
            method="POST",
        )
        with urllib.request.urlopen(run_req, timeout=3) as resp:
            assert resp.status == 200
            body = json.loads(resp.read().decode("utf-8"))
            assert body == {"ok": True, "echo": 42}

        # 4. Validation ValueError -> 400
        bad_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/run",
            data=json.dumps({"mode": "--bad-input", "payload": {}}).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "X-Polaris-Worker-Token": "secret-tok",
            },
            method="POST",
        )
        with pytest.raises(urllib.error.HTTPError) as bad_err:
            urllib.request.urlopen(bad_req, timeout=3)
        assert bad_err.value.code == 400
        assert calls[0] == ("--classify-stdin", {"val": 42})
    finally:
        ThreadingHTTPServer.serve_forever = orig_serve
        if "server" in server_holder:
            server_holder["server"].shutdown()


def test_mono_preservation_repair_and_generate_session_previews(monkeypatch):
    import io
    import numpy as np
    import soundfile as sf

    sr = 48000
    t = np.linspace(0, 0.2, int(sr * 0.2), endpoint=False, dtype=np.float32)
    mono = (0.3 * np.sin(2.0 * np.pi * 220.0 * t)).astype(np.float32)
    buf = io.BytesIO()
    sf.write(buf, mono, sr, format="WAV", subtype="PCM_24")
    mono_bytes = buf.getvalue()

    uploads = {}

    class FakeS3:
        def get_object(self, Bucket, Key):
            return {"Body": io.BytesIO(mono_bytes)}

        def put_object(self, Bucket, Key, Body, ContentType=None):
            uploads[Key] = {"body": Body, "content_type": ContentType}

    monkeypatch.setattr(storage, "get_s3_client", lambda: FakeS3())

    rep = worker_mod.repair_session_tracks(
        "sess-mono",
        [{"id": "t1", "fileName": "mono_vox.wav", "originalStorageKey": "raw/mono.wav", "instrumentLabel": "Vocals: Lead"}],
    )
    rep_key = rep["tracksRepaired"][0]["repairedStorageKey"]
    assert rep_key.endswith(".flac")
    info = sf.info(io.BytesIO(uploads[rep_key]["body"]))
    assert info.format == "FLAC"
    assert info.subtype == "PCM_24"
    assert info.channels == 1

    prev = worker_mod.generate_session_previews({
        "sessionId": "sess-mono",
        "tracks": [{"id": "t1", "fileName": "mono_vox.wav", "originalStorageKey": "raw/mono.wav"}],
    })
    assert len(prev["previews"]) == 1
    prev_key = prev["previews"][0]["rawPreviewKey"]
    assert prev_key == "sessions/sess-mono/preview/raw_t1.mp3"
    assert uploads[prev_key]["content_type"] == "audio/mpeg"
    assert len(uploads[prev_key]["body"]) > 0

import json
import os
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable


def run_daemon_server(
    dispatch_fn: Callable[[str, dict], dict],
    health_fn: Callable[[], dict] | None = None,
    host: str = "127.0.0.1",
    port: int | None = None,
    auth_token: str | None = None,
) -> None:
    """Run a persistent localhost HTTP JSON worker keeping AI models warm in memory."""
    resolved_port = int(port if port is not None else os.getenv("PYTHON_WORKER_PORT", "5055"))
    expected_token = (
        auth_token
        if auth_token is not None
        else os.getenv("PYTHON_WORKER_TOKEN", "").strip()
    )

    class WorkerRequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        # Keep HTTP access logs off the daemon's structured output.
        def log_message(self, format, *args):
            # Keep stdout clean for structured readiness signals
            return

        # Compare the request token with the token configured for this worker.
        def _is_authorized(self) -> bool:
            if not expected_token:
                return True
            provided = self.headers.get("X-Polaris-Worker-Token", "")
            return provided == expected_token

        # Send a UTF-8 JSON response with the HTTP status and length.
        def _send_json(self, status_code: int, body: dict) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)

        # Handle the health endpoint and return readiness and model state.
        def do_GET(self):
            if self.path != "/health":
                self._send_json(404, {"error": "Not found"})
                return
            if not self._is_authorized():
                self._send_json(401, {"error": "Unauthorized"})
                return
            info = health_fn() if health_fn else {"status": "ok"}
            self._send_json(200, {"status": "ok", "pid": os.getpid(), **info})

        # Validate a worker request, dispatch its operation, and report the result as JSON.
        def do_POST(self):
            if self.path != "/run":
                self._send_json(404, {"error": "Not found"})
                return
            if not self._is_authorized():
                self._send_json(401, {"error": "Unauthorized"})
                return

            try:
                content_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length"})
                return

            if content_length <= 0:
                self._send_json(400, {"error": "Empty request body"})
                return

            try:
                # Read the exact request body size before decoding the operation payload.
                raw_body = self.rfile.read(content_length)
                req_json = json.loads(raw_body.decode("utf-8"))
                mode = req_json.get("mode")
                payload = req_json.get("payload", {})
                if not isinstance(mode, str) or not isinstance(payload, dict):
                    self._send_json(400, {"error": "Invalid mode or payload"})
                    return

                # Use the same dispatcher as the command-line worker.
                result = dispatch_fn(mode, payload)
                self._send_json(200, result)
            except ValueError as err:
                self._send_json(400, {"error": str(err)})
            except KeyError as err:
                self._send_json(400, {"error": f"Missing required field: {err}"})
            except Exception as err:
                traceback.print_exc(file=sys.stderr)
                self._send_json(500, {"error": str(err) or "Worker execution failed"})

    class ReusableThreadingHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    server = ReusableThreadingHTTPServer((host, resolved_port), WorkerRequestHandler)
    bound_port = server.server_address[1]
    if os.getenv("PYTHON_WORKER_PRINT_READY") == "1":
        sys.stdout.write(f"POLARIS_WORKER_READY {bound_port}\n")
        sys.stdout.flush()
    else:
        sys.stderr.write(f"[Polaris Worker Daemon] Listening on http://{host}:{bound_port}\n")
        sys.stderr.flush()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()

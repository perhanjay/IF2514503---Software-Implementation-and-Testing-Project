import json
import sys

import numpy as np

if __package__:
    from .worker_tasks.classification import classify_session_tracks
    from .worker_tasks.diagnostics import diagnose_session_tracks, inspect_session_integrity
    from .worker_tasks.previews import generate_session_previews
    from .worker_tasks.repair import repair_session_tracks
    from .worker_tasks.storage import enable_daemon_mode, get_s3_client, test_connections
    from .worker_tasks.workbench import export_workbench_audio, separate_workbench_audio, split_workbench_audio
else:
    from worker_tasks.classification import classify_session_tracks
    from worker_tasks.diagnostics import diagnose_session_tracks, inspect_session_integrity
    from worker_tasks.previews import generate_session_previews
    from worker_tasks.repair import repair_session_tracks
    from worker_tasks.storage import enable_daemon_mode, get_s3_client, test_connections
    from worker_tasks.workbench import export_workbench_audio, separate_workbench_audio, split_workbench_audio


# Convert NumPy values to JSON-safe values and replace non-finite numbers with zero.
def sanitize_floats(obj):
    if isinstance(obj, bool):
        return obj
    elif isinstance(obj, (float, np.floating)):
        val = float(obj)
        if np.isnan(val) or np.isinf(val):
            return 0.0
        return val
    elif isinstance(obj, (int, np.integer)):
        return int(obj)
    # Clean nested worker output as well as top-level numbers.
    elif isinstance(obj, dict):
        return {k: sanitize_floats(v) for k, v in obj.items()}
    elif isinstance(obj, list):
        return [sanitize_floats(v) for v in obj]
    return obj


def dispatch_worker_mode(mode, payload):
    """Execute a worker operation by CLI mode name and return JSON-safe output."""
    # Use one operation dispatch table for both stdin and daemon HTTP requests.
    if mode == "--classify-stdin":
        output = classify_session_tracks(payload.get("tracks", []))
    elif mode == "--verify-integrity-stdin":
        output = inspect_session_integrity(payload["tracks"])
    elif mode == "--diagnose-stdin":
        output = diagnose_session_tracks(payload.get("tracks", []), payload.get("pairs", []))
    elif mode == "--repair-stdin":
        output = repair_session_tracks(
            session_id=payload.get("sessionId", "session"),
            tracks_data=payload.get("tracks", []),
            pairs_data=payload.get("pairs", []),
            repair_mode=payload.get("repairMode", "AUTO"),
            custom_settings=payload.get("customSettings", {}),
            repair_job_id=payload.get("repairJobId"),
            refresh_source_diagnostics=payload.get("refreshSourceDiagnostics", False),
        )
    elif mode == "--separate-stdin":
        output = separate_workbench_audio(payload)
    elif mode == "--split-stdin":
        output = split_workbench_audio(payload)
    elif mode == "--export-stdin":
        output = export_workbench_audio(payload)
    elif mode == "--preview-stdin":
        output = generate_session_previews(payload)
    else:
        raise ValueError(f"Unsupported worker mode: {mode}")
    return sanitize_floats(output)


# Report whether the Demucs and audio classification models are loaded.
def _get_daemon_health():
    try:
        from .workbench import stem_separator as _sep_mod
        from .ai import huggingface_client as _hf_mod
    except (ImportError, ValueError):
        from workbench import stem_separator as _sep_mod
        from ai import huggingface_client as _hf_mod

    return {
        "models": {
            "demucsLoaded": _sep_mod._DEMUCS_MODEL is not None,
            "astLoaded": _hf_mod._LOCAL_PIPELINE is not None,
        }
    }


if __name__ == "__main__":
    if "--test" in sys.argv or "--test-connection" in sys.argv:
        success = test_connections()
        sys.exit(0 if success else 1)

    # Start the persistent HTTP worker; other modes handle one stdin request and exit.
    elif "--serve" in sys.argv:
        enable_daemon_mode()
        try:
            from .daemon import run_daemon_server
        except (ImportError, ValueError):
            from daemon import run_daemon_server

        run_daemon_server(dispatch_worker_mode, health_fn=_get_daemon_health)
        sys.exit(0)

    elif "--classify-stdin" in sys.argv:
        input_data = sys.stdin.read()
        payload = json.loads(input_data)
        print(json.dumps(dispatch_worker_mode("--classify-stdin", payload)))
        sys.exit(0)

    elif "--diagnose-stdin" in sys.argv:
        input_data = sys.stdin.read()
        payload = json.loads(input_data)
        print(json.dumps(dispatch_worker_mode("--diagnose-stdin", payload)))
        sys.exit(0)

    elif "--verify-integrity-stdin" in sys.argv:
        payload = json.load(sys.stdin)
        print(json.dumps(dispatch_worker_mode("--verify-integrity-stdin", payload)))
        sys.exit(0)

    elif "--repair-stdin" in sys.argv:
        input_data = sys.stdin.read()
        payload = json.loads(input_data)
        print(json.dumps(dispatch_worker_mode("--repair-stdin", payload)))
        sys.exit(0)

    elif "--separate-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--separate-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    elif "--split-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--split-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    elif "--export-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--export-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    elif "--preview-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--preview-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    else:
        print("[Polaris Audio Worker] Background worker ready.")
        test_connections()

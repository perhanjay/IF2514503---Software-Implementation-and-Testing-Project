import io
import json
import os
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import pytest
import soundfile as sf

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src")))

import worker as worker_mod


def _make_audio(channels=2, duration_sec=0.1, sample_rate=48000):
    t = np.linspace(0, duration_sec, int(sample_rate * duration_sec), endpoint=False, dtype=np.float32)
    signal = (0.2 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    return np.column_stack([signal, signal]).astype(np.float32) if channels == 2 else signal


def _wav_bytes(audio, sample_rate=48000):
    buf = io.BytesIO()
    sf.write(buf, audio, sample_rate, format="WAV", subtype="FLOAT")
    return buf.getvalue()


class FakeS3:
    def __init__(self, objects=None):
        self.objects = objects or {}
        self.uploads = {}

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise KeyError(Key)
        return {"Body": io.BytesIO(self.objects[Key])}

    def put_object(self, Bucket, Key, Body, ContentType=None):
        self.uploads[Key] = {"body": Body, "content_type": ContentType}


def test_connection_check_handles_success_and_both_dependency_failures(monkeypatch, capsys):
    class GoodRedis:
        def __init__(self, **kwargs):
            pass

        def ping(self):
            return True

    monkeypatch.setattr(worker_mod.redis, "Redis", GoodRedis)
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: type("S3", (), {
        "list_buckets": lambda self: {"Buckets": [{"Name": "test"}]}
    })())
    assert worker_mod.test_connections() is True
    assert "Worker Environment Ready" in capsys.readouterr().out

    class BadRedis:
        def __init__(self, **kwargs):
            pass

        def ping(self):
            raise ConnectionError("redis unavailable")

    monkeypatch.setattr(worker_mod.redis, "Redis", BadRedis)
    assert worker_mod.test_connections() is False
    assert "Redis Connection ERROR" in capsys.readouterr().out

    monkeypatch.setattr(worker_mod.redis, "Redis", GoodRedis)
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: type("S3", (), {
        "list_buckets": lambda self: (_ for _ in ()).throw(ConnectionError("s3 unavailable"))
    })())
    assert worker_mod.test_connections() is False
    assert "MinIO / S3 Connection ERROR" in capsys.readouterr().out


def test_classify_session_skips_missing_keys_and_returns_fallback_for_failed_tracks(monkeypatch, capsys):
    audio = _make_audio()
    s3 = FakeS3({"good.wav": _wav_bytes(audio)})
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: s3)
    monkeypatch.setattr(worker_mod, "classify_track", lambda data, sr, file_name: {
        "detected_label": "Kick",
        "confidence_score": 0.91,
        "needs_review": False,
        "spectral_summary": {"centroid": 220.0},
    })
    monkeypatch.setattr(worker_mod, "detect_track_pairs", lambda tracks: [{"trackAId": "a", "trackBId": "good"}])

    result = worker_mod.classify_session_tracks([
        {"id": "missing-key", "fileName": "skip.wav"},
        {"id": "good", "fileName": "kick.wav", "originalStorageKey": "good.wav"},
        {"id": "failed", "fileName": "lost.wav", "originalStorageKey": "absent.wav"},
    ])

    assert [track["trackId"] for track in result["classifiedTracks"]] == ["good", "failed"]
    assert result["classifiedTracks"][0]["detectedLabel"] == "Kick"
    assert result["classifiedTracks"][1]["detectedLabel"] == "Other"
    assert result["classifiedTracks"][1]["needsReview"] is True
    assert result["detectedPairs"] == [{"trackAId": "a", "trackBId": "good"}]
    assert "Error processing track failed" in capsys.readouterr().err


def test_diagnose_session_covers_mono_stereo_pair_and_error_fallbacks(monkeypatch, capsys):
    audio_stereo = _make_audio(channels=2)
    audio_mono = _make_audio(channels=1)
    s3 = FakeS3({
        "stereo.wav": _wav_bytes(audio_stereo),
        "mono.wav": _wav_bytes(audio_mono),
    })
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: s3)
    monkeypatch.setattr(worker_mod, "analyze_track_signals", lambda *args, **kwargs: {
        "true_peak_dbfs": -2.0,
        "is_clipping": False,
        "clamped_event_count": 0,
        "crest_factor_db": 10.0,
        "has_dc_offset": False,
        "dc_offset_pct": 0.0,
        "has_sub_rumble": False,
        "sub_energy_ratio": 0.0,
        "peak_dbfs": -2.0,
        "rms_dbfs": -12.0,
    })
    monkeypatch.setattr(worker_mod, "compute_stereo_correlation", lambda left, right: 0.99)
    monkeypatch.setattr(worker_mod, "detect_fake_stereo", lambda *args: {
        "has_fake_stereo": False,
        "is_haas_effect": False,
        "haas_delay_ms": 0.0,
    })
    monkeypatch.setattr(worker_mod, "analyze_track_pair_phase", lambda *args, **kwargs: {
        "correlation": 0.9,
        "peak_correlation": 0.95,
        "has_polarity_invert": False,
        "delay_samples": 3,
        "delay_ms": 0.0625,
        "has_comb_filtering": False,
    })

    def track_health(metric_eval, pair_assoc):
        return {
            "has_polarity_invert": False,
            "has_comb_filtering": False,
            "has_fake_stereo": metric_eval["has_fake_stereo"],
            "has_clipping": metric_eval["is_clipping"],
            "has_dc_offset": metric_eval["has_dc_offset"],
            "has_sub_rumble": metric_eval["has_sub_rumble"],
            "health_status": "Clean",
            "recommendations": [],
        }

    monkeypatch.setattr(worker_mod, "calculate_track_health", track_health)
    monkeypatch.setattr(worker_mod, "calculate_session_health", lambda health, pairs: {
        "health_score": 92,
        "status": "EXCELLENT",
    })

    result = worker_mod.diagnose_session_tracks([
        {"id": "stereo", "fileName": "stereo.wav", "originalStorageKey": "stereo.wav"},
        {"id": "mono", "fileName": "mono.wav", "originalStorageKey": "mono.wav"},
        {"id": "lost", "fileName": "lost.wav", "originalStorageKey": "lost.wav"},
        {"id": "no-key", "fileName": "skip.wav"},
    ], [
        {"id": "pair-ok", "trackAId": "stereo", "trackBId": "mono"},
        {"id": "pair-missing", "trackAId": "stereo", "trackBId": "lost"},
    ])

    assert result["sessionHealth"]["health_score"] == 92
    assert [track["trackId"] for track in result["tracksDiagnostics"]] == ["stereo", "mono", "lost"]
    assert result["tracksDiagnostics"][0]["rawMetrics"]["pairDelayMs"] == -0.0625
    assert result["tracksDiagnostics"][1]["rawMetrics"]["pairDelayMs"] == 0.0625
    assert result["tracksDiagnostics"][2]["rawMetrics"]["channels"] == 1
    assert len(result["pairsDiagnostics"]) == 1
    assert "Error diagnosing track lost" in capsys.readouterr().err


def test_repair_session_auto_options_align_pairs_and_skip_missing_objects(monkeypatch):
    audio = _make_audio()
    s3 = FakeS3({"a.wav": _wav_bytes(audio), "b.wav": _wav_bytes(audio)})
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: s3)
    monkeypatch.setattr(worker_mod, "align_pair_microdelay", lambda *args, **kwargs: (audio, 4, 0.8))
    calls = []

    def apply_repairs(track_audio, sample_rate, **kwargs):
        calls.append(kwargs)
        return track_audio, ["gain staging"]

    monkeypatch.setattr(worker_mod, "execute_track_repairs", apply_repairs)
    result = worker_mod.repair_session_tracks("session-1", [
        {
            "id": "a",
            "fileName": "kick in.wav",
            "originalStorageKey": "a.wav",
            "diagnostic": {
                "hasPolarityInvert": True,
                "hasCombFiltering": False,
                "hasFakeStereo": True,
                "hasDcOffset": True,
                "hasSubRumble": True,
                "hasClipping": True,
                "truePeakDbfs": -0.5,
            },
        },
        {
            "id": "b",
            "fileName": "kick out.wav",
            "originalStorageKey": "b.wav",
            "instrumentLabel": "Kick",
            "diagnostic": {"hasCombFiltering": False},
        },
        {"id": "skip", "fileName": "skip.wav"},
    ], [{"trackAId": "a", "trackBId": "b"}, {"trackAId": "a", "trackBId": "absent"}])

    assert len(result["tracksRepaired"]) == 2
    assert result["tracksRepaired"][0]["repairedStorageKey"] == "sessions/session-1/repaired/FIXED_kick_in.flac"
    assert result["tracksRepaired"][0]["repairedPreviewKey"] == "sessions/session-1/preview/repaired_a.mp3"
    assert result["sessionHealth"]["clean_tracks"] == 2
    assert calls[0]["options"] == {
        "flipPolarity": True,
        "alignDelay": False,
        "fixFakeStereo": True,
        "removeDcOffset": True,
        "filterSubRumble": True,
        "gainStaging": True,
    }
    assert calls[1]["options"]["alignDelay"] is True
    assert calls[1]["pair_lag_samples"] == 4
    assert calls[1]["instrument_label"] == "Kick"
    repaired_uploads = [item for k, item in s3.uploads.items() if "/repaired/" in k]
    preview_uploads = [item for k, item in s3.uploads.items() if "/preview/" in k]
    assert len(repaired_uploads) == 2
    assert len(preview_uploads) == 2
    assert all(item["content_type"] == "audio/flac" for item in repaired_uploads)
    assert all(sf.info(io.BytesIO(item["body"])).format == "FLAC" for item in repaired_uploads)
    assert all(sf.info(io.BytesIO(item["body"])).subtype == "PCM_24" for item in repaired_uploads)
    assert all(item["content_type"] == "audio/mpeg" for item in preview_uploads)


def test_repair_session_custom_settings_and_default_custom_options(monkeypatch):
    audio = _make_audio()
    s3 = FakeS3({"one.wav": _wav_bytes(audio), "two.wav": _wav_bytes(audio)})
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: s3)
    calls = []
    monkeypatch.setattr(worker_mod, "execute_track_repairs", lambda track_audio, sr, **kwargs: (
        calls.append(kwargs) or (track_audio, [])
    ))

    worker_mod.repair_session_tracks("session-2", [
        {"id": "one", "originalStorageKey": "one.wav", "diagnostic": {"hasPolarityInvert": True}},
        {"id": "two", "originalStorageKey": "two.wav"},
    ], repair_mode="CUSTOM", custom_settings={"one": {"flipPolarity": True}})

    assert calls[0]["options"] == {"flipPolarity": True}
    assert calls[1]["options"] == {
        "flipPolarity": False,
        "alignDelay": False,
        "fixFakeStereo": False,
        "removeDcOffset": True,
        "filterSubRumble": True,
        "gainStaging": True,
    }


def test_workbench_progress_updates_json_or_hash_and_swallows_redis_failures(monkeypatch, capsys):
    initial = {"jobId": "job-1", "status": "QUEUED"}
    values = {"job:json": json.dumps(initial)}
    sets = []

    class JsonRedis:
        def __init__(self, **kwargs):
            pass

        def get(self, key):
            return values.get(key)

        def set(self, key, value, ex=None):
            values[key] = value
            sets.append((key, ex))

    monkeypatch.setattr(worker_mod.redis, "Redis", JsonRedis)
    worker_mod._update_workbench_redis_progress("", 10, "ignored")
    worker_mod._update_workbench_redis_progress("job:json", 50, "Working", "PROCESSING")
    worker_mod._update_workbench_redis_progress("job:new", 20, "Queued")
    assert json.loads(values["job:json"]) == {
        "jobId": "job-1", "status": "PROCESSING", "progress": 50, "stepMessage": "Working"
    }
    assert json.loads(values["job:new"]) == {
        "status": "PROCESSING", "progress": 20, "stepMessage": "Queued"
    }
    assert sets == [("job:json", 86400), ("job:new", 86400)]

    class ResponseError(Exception):
        pass

    monkeypatch.setattr(worker_mod.redis, "exceptions", SimpleNamespace(ResponseError=ResponseError))
    hash_calls = []

    class HashRedis:
        def __init__(self, **kwargs):
            pass

        def get(self, key):
            raise ResponseError("wrong Redis key type")

        def hset(self, key, mapping):
            hash_calls.append((key, mapping))

    monkeypatch.setattr(worker_mod.redis, "Redis", HashRedis)
    worker_mod._update_workbench_redis_progress("job:hash", 75, "Uploading", "COMPLETED")
    assert hash_calls == [("job:hash", {
        "status": "COMPLETED", "progress": "75", "stepMessage": "Uploading"
    })]

    class BrokenRedis:
        def __init__(self, **kwargs):
            raise ConnectionError("offline")

    monkeypatch.setattr(worker_mod.redis, "Redis", BrokenRedis)
    worker_mod._update_workbench_redis_progress("job:broken", 90, "Finishing")
    assert "Redis progress update failed" in capsys.readouterr().err


def test_sanitize_floats_recurses_and_preserves_finite_and_boolean_values():
    value = {
        "bool": True,
        "float": np.float32(0.5),
        "nan": float("nan"),
        "inf": np.float64("inf"),
        "integer": np.int64(7),
        "nested": [False, np.float64(-2.5), {"bad": -float("inf")}],
        "text": "unchanged",
    }
    assert worker_mod.sanitize_floats(value) == {
        "bool": True,
        "float": 0.5,
        "nan": 0.0,
        "inf": 0.0,
        "integer": 7,
        "nested": [False, -2.5, {"bad": 0.0}],
        "text": "unchanged",
    }


def test_export_workbench_audio_validates_items_and_writes_transcoded_files(monkeypatch, tmp_path):
    s3 = FakeS3({"source.wav": b"source"})
    monkeypatch.setattr(worker_mod, "get_s3_client", lambda: s3)
    monkeypatch.setattr(worker_mod, "transcode_audio_bytes", lambda raw, **kwargs: {
        "bytes": b"converted",
        "ext": ".flac",
        "mime": "audio/flac",
        "format": "FLAC 24-bit",
    })

    with pytest.raises(ValueError, match="Daftar berkas ekspor"):
        worker_mod.export_workbench_audio({"items": []})

    output_file = tmp_path / "exports" / "stem.flac"
    result = worker_mod.export_workbench_audio({"items": [{
        "sourceStorageKey": "source.wav",
        "outputPath": str(output_file),
        "name": "stem",
    }]})
    assert output_file.read_bytes() == b"converted"
    assert result["items"] == [{
        "name": "stem",
        "outputPath": str(output_file),
        "ext": ".flac",
        "mime": "audio/flac",
        "format": "FLAC 24-bit",
        "sizeBytes": 9,
    }]


@pytest.mark.parametrize("mode, payload, expected", [
    ("--classify-stdin", {"tracks": []}, {"classifiedTracks": [], "detectedPairs": []}),
    ("--diagnose-stdin", {"tracks": [], "pairs": []}, {
        "sessionHealth": {"health_score": 100.0, "session_rating": "EXCELLENT",
                          "rating_label": "Optimal & Siap Mix", "total_tracks": 0,
                          "clean_tracks": 0, "warning_tracks": 0, "critical_tracks": 0,
                          "estimated_tokens": 5},
        "tracksDiagnostics": [], "pairsDiagnostics": [],
    }),
    ("--repair-stdin", {"tracks": [], "pairs": []}, {
        "sessionHealth": {"health_score": 98.0, "status": "EXCELLENT", "clean_tracks": 0,
                          "warning_tracks": 0, "critical_tracks": 0, "estimated_tokens": 0},
        "tracksRepaired": [],
    }),
])
def test_worker_cli_stdin_modes_emit_json(monkeypatch, capsys, mode, payload, expected):
    class EmptyS3:
        pass

    monkeypatch.setattr(worker_mod.boto3, "client", lambda *args, **kwargs: EmptyS3())
    monkeypatch.setattr(sys, "argv", ["worker.py", mode])
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(payload)))

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(os.path.join(os.path.dirname(__file__), "..", "src", "worker.py"),
                       run_name="__main__")

    assert exit_info.value.code == 0
    output = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    if mode == "--diagnose-stdin":
        assert output["tracksDiagnostics"] == []
        assert output["pairsDiagnostics"] == []
        assert output["sessionHealth"]["health_score"] == 100.0
        assert output["sessionHealth"]["session_rating"] == "EXCELLENT"
    else:
        assert output == expected


@pytest.mark.parametrize("mode", ["--separate-stdin", "--split-stdin", "--export-stdin"])
def test_worker_cli_workbench_modes_report_invalid_payload(monkeypatch, capsys, mode):
    monkeypatch.setattr(worker_mod.boto3, "client", lambda *args, **kwargs: FakeS3())
    monkeypatch.setattr(sys, "argv", ["worker.py", mode])
    monkeypatch.setattr(sys, "stdin", io.StringIO("{}"))

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(os.path.join(os.path.dirname(__file__), "..", "src", "worker.py"),
                       run_name="__main__")

    captured = capsys.readouterr()
    assert exit_info.value.code == 1
    assert captured.err

import os
import runpy

from src.ai.pairing_detector import detect_track_pairs


def test_unrelated_generic_tracks_are_not_paired():
    tracks = [
        {"id": "a", "fileName": "stem one.wav", "detectedLabel": "Other"},
        {"id": "b", "fileName": "stem two.wav", "detectedLabel": "Other"},
    ]
    assert detect_track_pairs(tracks) == []


def test_pairing_detector_demo_executes_and_reports_expected_pair_count(capsys):
    source = os.path.join(os.path.dirname(__file__), "..", "src", "ai", "pairing_detector.py")
    runpy.run_path(source, run_name="__main__")
    output = capsys.readouterr().out
    assert "Detected 4 pairs" in output
    assert "Pairing Detector PASSED" in output

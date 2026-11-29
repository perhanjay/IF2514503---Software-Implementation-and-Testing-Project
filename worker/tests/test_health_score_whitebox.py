import os
import runpy

import pytest

from src.dsp.health_score import (
    PENALTY_WEIGHTS,
    calculate_session_health,
    calculate_track_health,
    generate_track_recommendations,
)


def test_recommendations_include_every_enabled_anomaly_with_pair_details():
    metrics = {
        "fileName": "Snare Bottom.wav",
        "has_fake_stereo": True,
        "haas_delay_ms": 12.5,
        "is_clipping": True,
        "true_peak_dbfs": 1.2,
        "has_sub_rumble": True,
        "sub_energy_ratio": 0.125,
        "has_dc_offset": True,
        "dc_offset_pct": 2.5,
        "crest_factor_db": 5.0,
        "peak_dbfs": -10.0,
    }
    pair = {
        "has_polarity_invert": True,
        "has_comb_filtering": True,
        "pairedTrackName": "Snare Top.wav",
        "delay_ms": 2.25,
        "delay_samples": 108,
    }

    recommendations = generate_track_recommendations(metrics, pair)

    assert [item["type"] for item in recommendations] == [
        "POLARITY_INVERT", "FAKE_STEREO", "CLIPPING", "COMB_FILTERING",
        "SUB_RUMBLE", "DC_OFFSET", "LOW_DYNAMICS",
    ]
    assert [item["severity"] for item in recommendations] == [
        "CRITICAL", "CRITICAL", "CRITICAL", "WARNING", "WARNING", "WARNING", "INFO",
    ]
    assert "Snare Top.wav" in recommendations[0]["message"]
    assert "12.5 ms" in recommendations[1]["message"]
    assert "1.7 dBFS" in recommendations[2]["message"]
    assert "108 sampel" in recommendations[3]["message"]
    assert "12.5%" in recommendations[4]["message"]
    assert "2.50%" in recommendations[5]["message"]
    assert "5.0 dB" in recommendations[6]["message"]


def test_recommendation_defaults_and_non_actionable_low_dynamics_are_empty():
    assert generate_track_recommendations({}) == []
    assert generate_track_recommendations({"crest_factor_db": 5.0, "peak_dbfs": -30.0}) == []
    assert generate_track_recommendations({"crest_factor_db": 6.0, "peak_dbfs": -10.0}) == []


@pytest.mark.parametrize(
    ("metrics", "pair", "expected"),
    [
        ({"is_clipping": True}, None, "Critical"),
        ({"has_fake_stereo": True}, None, "Critical"),
        ({}, {"has_polarity_invert": True}, "Critical"),
        ({}, {"has_comb_filtering": True}, "Warning"),
        ({"has_sub_rumble": True}, None, "Warning"),
        ({"has_dc_offset": True}, None, "Warning"),
        ({"crest_factor_db": 5.99}, None, "Warning"),
        ({"crest_factor_db": 6.0}, None, "Clean"),
        ({}, None, "Clean"),
    ],
)
def test_track_health_status_precedence_and_thresholds(metrics, pair, expected):
    result = calculate_track_health(metrics, pair)
    assert result["health_status"] == expected
    assert 0.0 <= result["track_score"] <= 100.0
    assert isinstance(result["recommendations"], list)


def test_track_penalties_sum_all_critical_and_warning_flags():
    metrics = {
        "has_fake_stereo": True,
        "is_clipping": True,
        "has_sub_rumble": True,
        "has_dc_offset": True,
    }
    pair = {"has_polarity_invert": True, "has_comb_filtering": True}

    result = calculate_track_health(metrics, pair)
    expected_penalty = sum(PENALTY_WEIGHTS[name] for name in PENALTY_WEIGHTS if name != "squashed_crest")

    assert result["penalty"] == expected_penalty == 90.0
    assert result["track_score"] == 10.0
    assert result["health_status"] == "Critical"
    assert all(result[key] for key in (
        "has_polarity_invert", "has_comb_filtering", "has_fake_stereo",
        "has_clipping", "has_sub_rumble", "has_dc_offset",
    ))


def test_empty_session_uses_one_track_denominator_and_returns_clean_summary():
    result = calculate_session_health([], [])

    assert result == {
        "health_score": 100.0,
        "session_rating": "EXCELLENT",
        "rating_label": "Optimal & Siap Mix",
        "total_tracks": 1,
        "clean_tracks": 0,
        "warning_tracks": 0,
        "critical_tracks": 0,
        "estimated_tokens": 5,
    }


@pytest.mark.parametrize(
    ("tracks", "score", "rating", "label"),
    [
        ([{"health_status": "Warning", "penalty": 10.0}], 90.0, "EXCELLENT", "Optimal & Siap Mix"),
        ([{"health_status": "Warning", "penalty": 11.0}], 89.3, "WARNING", "Perlu Penyesuaian"),
        ([{"health_status": "Critical", "penalty": 50.0}], 57.0, "CRITICAL", "Kritis & Butuh Perbaikan Fasa"),
        ([{"health_status": "Critical", "penalty": 200.0}], 5.0, "CRITICAL", "Kritis & Butuh Perbaikan Fasa"),
    ],
)
def test_session_score_threshold_ratings_and_floor(tracks, score, rating, label):
    result = calculate_session_health(tracks, [])

    assert result["health_score"] == score
    assert result["session_rating"] == rating
    assert result["rating_label"] == label


def test_session_counts_clean_warning_and_critical_tracks_independently():
    tracks = [
        {"health_status": "Clean", "penalty": 0.0},
        {"health_status": "Warning", "penalty": 8.0},
        {"health_status": "Critical", "penalty": 25.0},
        {"health_status": "Other", "penalty": 0.0},
    ]

    result = calculate_session_health(tracks, [{"unused": True}])

    assert result["total_tracks"] == 4
    assert result["clean_tracks"] == 1
    assert result["warning_tracks"] == 1
    assert result["critical_tracks"] == 1
    assert result["estimated_tokens"] == 5


def test_health_score_module_demo_executes(capsys):
    source = os.path.join(os.path.dirname(__file__), "..", "src", "dsp", "health_score.py")
    runpy.run_path(source, run_name="__main__")
    output = capsys.readouterr().out
    assert "Clean Session Result" in output
    assert "Problematic Session Result" in output
    assert "PASSED All Tests" in output

import os
import runpy
import sys
from pathlib import Path

import numpy as np
import pytest

# Match the existing worker test convention: src is not installed as a package.
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "src")))

from dsp.signal_metrics import (
    analyze_track_signals,
    compute_crest_factor_and_dynamics,
    compute_true_peak,
    detect_clipping,
    detect_dc_offset,
    detect_sub_rumble,
)


def test_true_peak_handles_empty_channels_and_silence():
    dbfs, peak = compute_true_peak(np.zeros((2, 0)), 48_000)
    assert dbfs == -120.0
    assert peak == 0.0

    # Channels-last data with zero frames creates empty per-channel arrays.
    dbfs, peak = compute_true_peak(np.zeros((0, 2)), 48_000)
    assert dbfs == -120.0
    assert peak == 0.0

    dbfs, peak = compute_true_peak(np.zeros(16), 48_000)
    assert dbfs == -120.0
    assert peak == 0.0


@pytest.mark.parametrize(
    "audio",
    [
        np.array([[0.2, 0.8, 0.1], [0.4, 0.3, 0.2]]),  # channels first
        np.array([[0.2, 0.4], [0.8, 0.3], [0.1, 0.2]]),  # channels last
    ],
)
def test_true_peak_reads_both_supported_stereo_orientations(audio):
    _, peak = compute_true_peak(audio, 48_000)
    assert peak > 0.8


def test_true_peak_chunks_audio_longer_than_ten_seconds():
    audio = np.zeros(21)
    audio[20] = 0.75
    _, peak = compute_true_peak(audio, sample_rate=2, oversample=1)
    assert peak == pytest.approx(0.75)


def test_clipping_counts_only_runs_at_configured_length_but_tracks_short_run():
    audio = np.array([0.0, 1.0, 1.0, 0.0, -1.0, 0.0])
    result = detect_clipping(audio, 48_000, threshold_dbfs=1.0, consecutive_samples=2)
    assert result["clamped_event_count"] == 1
    assert result["max_consecutive_clamped"] == 2
    assert result["is_clipping"] is True  # the qualifying two-sample run


def test_clipping_reports_short_clamped_run_without_classifying_it_as_clipping():
    audio = np.array([0.0, 1.0, 0.0])
    result = detect_clipping(audio, 48_000, threshold_dbfs=1.0, consecutive_samples=2)
    assert result["clamped_event_count"] == 0
    assert result["max_consecutive_clamped"] == 1
    assert result["is_clipping"] is False


@pytest.mark.parametrize(
    "audio",
    [
        np.array([[0.0, 1.0, 1.0, 0.0], [0.0, -1.0, -1.0, 0.0]]),
        np.array([[0.0, 0.0], [1.0, -1.0], [1.0, -1.0], [0.0, 0.0]]),
    ],
)
def test_clipping_reads_both_stereo_channel_orientations(audio):
    result = detect_clipping(audio, 48_000, threshold_dbfs=1.0, consecutive_samples=2)
    assert result["clamped_event_count"] == 2
    assert result["max_consecutive_clamped"] == 2
    assert result["is_clipping"] is True


def test_dynamics_handles_empty_and_constant_signal():
    assert compute_crest_factor_and_dynamics(np.array([])) == {
        "crest_factor_db": 0.0,
        "peak_dbfs": -120.0,
        "rms_dbfs": -120.0,
    }
    dynamics = compute_crest_factor_and_dynamics(np.full(4, 0.25))
    assert dynamics["crest_factor_db"] == pytest.approx(0.0, abs=0.01)
    assert dynamics["peak_dbfs"] == pytest.approx(-12.04, abs=0.01)


def test_dc_offset_threshold_is_inclusive_and_handles_negative_bias():
    assert detect_dc_offset(np.array([])) == {
        "has_dc_offset": False,
        "dc_offset_val": 0.0,
        "dc_offset_pct": 0.0,
    }
    assert detect_dc_offset(np.full(4, -0.005))["has_dc_offset"] is True
    result = detect_dc_offset(np.full(4, -0.0049))
    assert result["has_dc_offset"] is False
    assert result["dc_offset_val"] == -0.0049


def test_sub_rumble_short_input_returns_early_and_normalizes_null_label():
    short = detect_sub_rumble(np.ones(23), sample_rate=48, instrument_label=None)
    assert short == {
        "has_sub_rumble": False,
        "sub_energy_ratio": 0.0,
        "is_exempt": False,
    }


@pytest.mark.parametrize("label", ["Bass DI", "Drums: Kick", "DRUMS overhead"])
def test_sub_rumble_exemption_uses_case_insensitive_instrument_substrings(label):
    sample_rate = 200
    time = np.arange(sample_rate) / sample_rate
    audio = 0.5 * np.sin(2 * np.pi * 10 * time)
    result = detect_sub_rumble(audio, sample_rate, label)
    assert result["is_exempt"] is True
    assert result["has_sub_rumble"] is False


def test_sub_rumble_uses_clamped_cutoff_for_low_sample_rate_stereo_input():
    sample_rate = 80
    time = np.arange(80) / sample_rate
    stereo = np.column_stack([
        0.5 * np.sin(2 * np.pi * 5 * time),
        0.5 * np.sin(2 * np.pi * 5 * time),
    ])
    result = detect_sub_rumble(stereo, sample_rate, "Vocal")
    assert result["sub_energy_ratio"] > 0.5
    assert result["has_sub_rumble"] is True


def test_combined_track_analysis_returns_flat_metric_contract():
    result = analyze_track_signals(np.zeros(64), sample_rate=48_000, instrument_label="Vocal")
    assert set(result) == {
        "true_peak_dbfs", "is_clipping", "clamped_event_count",
        "max_consecutive_clamped", "peak_dbfs", "rms_dbfs",
        "crest_factor_db", "has_dc_offset", "dc_offset_val",
        "dc_offset_pct", "has_sub_rumble", "sub_energy_ratio",
        "is_exempt_sub_rumble",
    }
    assert result["is_clipping"] is False
    assert result["has_dc_offset"] is False


def test_signal_metrics_module_demo_examples_run(capsys):
    module_path = Path(__file__).parents[1] / "src" / "dsp" / "signal_metrics.py"
    runpy.run_path(str(module_path), run_name="__main__")
    assert "Signal Metrics PASSED All Tests" in capsys.readouterr().out


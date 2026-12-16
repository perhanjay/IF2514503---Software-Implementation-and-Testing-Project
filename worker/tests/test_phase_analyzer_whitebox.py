"""White-box coverage for phase detector decisions and supported input layouts."""

import runpy
from pathlib import Path

import numpy as np

from src.dsp.phase_analyzer import (
    analyze_track_pair_phase,
    compute_stereo_correlation,
    detect_fake_stereo,
)


def test_fake_stereo_detector_accepts_clean_in_phase_mono():
    rng = np.random.default_rng(314)
    left = rng.normal(size=4096).astype(np.float32)
    result = detect_fake_stereo(left, left.copy(), 48_000)
    assert result["has_fake_stereo"] is False
    assert result["is_haas_effect"] is False
    assert result["haas_delay_ms"] == 0.0


def test_fake_stereo_detector_uses_mono_cancellation_fallback():
    rng = np.random.default_rng(2718)
    left = rng.normal(size=4096).astype(np.float32)
    result = detect_fake_stereo(left, -left, 48_000)
    assert result["has_fake_stereo"] is True
    assert result["is_haas_effect"] is False
    assert result["cancellation_db"] < -100.0


def test_correlation_returns_pearson_value_for_nonconstant_signals():
    left = np.array([-2.0, -1.0, 1.0, 2.0])
    right = np.array([2.0, 1.0, -1.0, -2.0])
    assert compute_stereo_correlation(left, right) == -1.0


def test_fake_stereo_detector_skips_unusable_correlation_window(monkeypatch):
    left = np.arange(64, dtype=np.float32)
    monkeypatch.setattr(
        "src.dsp.phase_analyzer.scipy.signal.correlate",
        lambda *_args, **_kwargs: np.array([1.0]),
    )
    result = detect_fake_stereo(left, left.copy(), 48_000)
    assert result["is_haas_effect"] is False
    assert result["has_fake_stereo"] is False


def test_pair_phase_analyzer_downmixes_stereo_and_aligns_unequal_lengths():
    rng = np.random.default_rng(7)
    mono = rng.normal(size=2048).astype(np.float32)
    delayed = np.r_[np.zeros(12, dtype=np.float32), mono[:-12]]
    pair = analyze_track_pair_phase(
        np.column_stack((mono, mono * 0.8)),
        np.column_stack((delayed, delayed * 0.6))[:-20],
        48_000,
    )
    assert pair["delay_samples"] in (12, -12)
    assert pair["has_comb_filtering"] is True
    assert pair["has_polarity_invert"] is False


def test_pair_phase_distinguishes_a_delay_from_a_polarity_inversion():
    sample_rate = 48_000
    delay = 60
    reference = np.zeros(24_000)
    time = np.arange(8_000) / sample_rate
    reference[3_000:11_000] = np.hanning(time.size) * (
        np.cos(2 * np.pi * 400 * time) + 0.4 * np.cos(2 * np.pi * 681 * time)
    )
    delayed = np.r_[np.zeros(delay), reference[:-delay]]
    result = analyze_track_pair_phase(reference, delayed, sample_rate)

    assert result["correlation"] < -0.7
    assert result["peak_correlation"] > 0.99
    assert result["delay_samples"] == -delay
    assert result["has_comb_filtering"] is True
    assert result["has_polarity_invert"] is False


def test_pair_phase_keeps_zero_lag_when_a_periodic_half_cycle_has_similar_correlation():
    sample_rate = 44_100
    time = np.arange(sample_rate // 2) / sample_rate
    tone = np.sin(2 * np.pi * 200 * time)
    reference = -np.floor(tone * 20_000) / 32_768
    near_aligned = np.r_[np.zeros(110), -np.floor(-tone[:-110] * 20_000) / 32_768]
    result = analyze_track_pair_phase(reference, near_aligned, sample_rate)

    assert result["correlation"] > 0.99
    assert result["delay_samples"] == 0
    assert result["has_polarity_invert"] is False
    assert result["has_comb_filtering"] is False


def test_module_demo_examples_execute_with_deterministic_noise(monkeypatch, capsys):
    def seeded_noise(mean, std, size):
        return np.random.default_rng(123).normal(mean, std, size)

    monkeypatch.setattr(np.random, "normal", seeded_noise)
    module_path = Path(__file__).parents[1] / "src" / "dsp" / "phase_analyzer.py"
    runpy.run_path(str(module_path), run_name="__main__")
    output = capsys.readouterr().out
    assert "Phase Analyzer PASSED" in output

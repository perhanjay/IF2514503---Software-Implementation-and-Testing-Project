"""Branch-focused checks for DSP repair helpers and their orchestration."""

import numpy as np

from src.dsp.repair_engine import (
    align_pair_microdelay,
    apply_gain_staging,
    collapse_to_true_mono,
    eliminate_dc_offset,
    execute_track_repairs,
    filter_sub_rumble,
)


def test_dc_offset_handles_stereo_and_unsupported_dimensions():
    stereo = np.array([[1.0, 4.0], [3.0, 8.0]], dtype=np.float32)
    cleaned = eliminate_dc_offset(stereo)
    np.testing.assert_allclose(cleaned.mean(axis=0), [0.0, 0.0])

    volume = np.ones((2, 2, 2), dtype=np.float32)
    assert eliminate_dc_offset(volume) is volume


def test_mono_collapse_returns_unmodified_non_stereo_shapes():
    mono = np.array([1.0, -1.0], dtype=np.float32)
    one_channel = mono[:, None]
    assert collapse_to_true_mono(mono) is mono
    assert collapse_to_true_mono(one_channel) is one_channel
    volume = np.ones((1, 2, 2))
    assert collapse_to_true_mono(volume) is volume


def test_filter_sub_rumble_empty_invalid_rate_low_cutoff_and_dimensions():
    empty = np.array([], dtype=np.float32)
    assert filter_sub_rumble(empty, 44100) is empty

    # A non-positive sample rate falls back to 44.1 kHz; both channel layouts filter.
    audio = np.array([1.0, 0.0, -1.0, 0.0], dtype=np.float32)
    filtered = filter_sub_rumble(audio, 0)
    assert filtered.dtype == np.float32
    stereo = np.column_stack((audio, audio))
    assert filter_sub_rumble(stereo, 44100).shape == stereo.shape

    assert filter_sub_rumble(audio, 44100, cutoff_hz=0) is audio
    volume = np.ones((2, 2, 2), dtype=np.float32)
    assert filter_sub_rumble(volume, 44100) is volume


def test_alignment_returns_early_for_empty_and_zero_search_window():
    audio = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    shifted, lag, delay_ms = align_pair_microdelay(np.array([]), audio, 44100)
    assert shifted is audio
    assert (lag, delay_ms) == (0, 0.0)

    # At a non-positive sample rate the analyzed prefix is empty, so no lags qualify.
    shifted, lag, delay_ms = align_pair_microdelay(audio, audio, 0)
    assert shifted is audio
    assert (lag, delay_ms) == (0, 0.0)


def test_alignment_preserves_audio_when_best_lag_is_zero():
    audio = np.array([0.0, 0.75, -0.25, 0.1], dtype=np.float32)
    shifted, lag, delay_ms = align_pair_microdelay(audio, audio.copy(), 1000, max_delay_ms=2)
    assert lag == 0
    assert delay_ms == 0.0
    np.testing.assert_array_equal(shifted, audio)


def test_alignment_handles_an_empty_lag_search_result(monkeypatch):
    audio = np.array([0.0, 0.5, -0.5], dtype=np.float32)
    monkeypatch.setattr(
        "src.dsp.repair_engine.scipy.signal.correlation_lags",
        lambda *_args, **_kwargs: np.array([], dtype=int),
    )
    shifted, lag, delay_ms = align_pair_microdelay(audio, audio, 1000)
    assert shifted is audio
    assert (lag, delay_ms) == (0, 0.0)

    shifted, lag, delay_ms = align_pair_microdelay(audio, audio, 44100, max_delay_ms=0)
    assert shifted is audio
    assert (lag, delay_ms) == (0, 0.0)


def test_alignment_advances_ahead_track_and_supports_stereo_inputs():
    base = np.array([0.0, 0.8, -0.2, 0.3, 0.0], dtype=np.float32)
    ahead = np.r_[base[1:], 0.0].astype(np.float32)
    shifted, lag, _ = align_pair_microdelay(base, ahead, 1000, max_delay_ms=2)
    assert lag == -1
    np.testing.assert_allclose(shifted, np.r_[0.0, ahead[:-1]])

    stereo = np.column_stack((np.r_[0.0, base[:-1]], np.zeros_like(base)))
    shifted_stereo, lag, _ = align_pair_microdelay(np.column_stack((base, base)), stereo, 1000, max_delay_ms=2)
    assert lag == 1
    assert shifted_stereo.shape == stereo.shape


def test_gain_staging_clamps_boost_and_hard_limits_output():
    quiet = np.array([1e-4, -1e-4], dtype=np.float32)
    boosted = apply_gain_staging(quiet, target_peak_dbfs=-3.0, max_gain_db=6.0)
    assert np.isclose(np.max(np.abs(boosted)), 1e-4 * 10 ** (6.0 / 20.0))

    over_target = apply_gain_staging(np.array([0.8, -0.8]), target_peak_dbfs=6.0)
    assert np.max(np.abs(over_target)) == np.float32(0.9999)


def test_orchestration_default_and_custom_switches_cover_transform_paths():
    mono = np.array([0.1, 0.5, -0.1, -0.5], dtype=np.float32)
    audio = np.column_stack((mono, mono * 0.5))
    default_result, default_actions = execute_track_repairs(audio, 44100)
    assert default_result.dtype == np.float32
    assert "Sub-Rumble High-Pass Filter (<35 Hz)" in default_actions

    custom, actions = execute_track_repairs(
        audio,
        44100,
        instrument_label="808 Bass",
        options={
            "removeDcOffset": False,
            "flipPolarity": True,
            "alignDelay": True,
            "fixFakeStereo": True,
            "filterSubRumble": True,
            "gainStaging": False,
        },
        pair_lag_samples=1,
    )
    assert custom.ndim == 2
    assert "Polarity Inverted (180°)" in actions
    assert "Micro-delay Aligned (0.02 ms)" in actions
    assert "Collapsed Fake Stereo to True Mono" in actions
    assert not any("Sub-Rumble" in action for action in actions)
    assert "Headroom Staged to -3.0 dBFS Peak" not in actions


def test_orchestration_negative_pair_lag_and_zero_dc_skip():
    audio = np.array([0.2, -0.2], dtype=np.float32)
    repaired, actions = execute_track_repairs(
        audio,
        1000,
        options={"removeDcOffset": True, "alignDelay": True, "filterSubRumble": False, "gainStaging": False},
        pair_lag_samples=-1,
    )
    assert "DC Offset Eliminated" not in actions
    assert "Micro-delay Aligned (-1.0 ms)" in actions
    np.testing.assert_allclose(repaired, [0.0, 0.2])

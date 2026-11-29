"""Branch-focused tests for audio normalization, decoding, trimming, and region validation."""

import os
import subprocess
import tempfile
from types import SimpleNamespace

import numpy as np
import pytest

from src.workbench import silence_trimmer as trimmer


def test_ensure_stereo_normalizes_mono_and_truncates_extra_channels():
    mono = np.array([0.25, -0.5], dtype=np.float64)
    duplicated = trimmer._ensure_stereo_2d(mono)
    np.testing.assert_array_equal(duplicated, [[0.25, 0.25], [-0.5, -0.5]])
    assert duplicated.dtype == np.float32 and duplicated.flags.c_contiguous

    one_channel = trimmer._ensure_stereo_2d(np.array([[0.1], [0.2]]))
    assert one_channel.shape == (2, 2)
    assert np.array_equal(one_channel[:, 0], one_channel[:, 1])

    extra_channels = trimmer._ensure_stereo_2d(np.arange(24).reshape(6, 4))
    assert extra_channels.shape == (6, 2)

    with pytest.raises(ValueError, match="rusak"):
        trimmer._ensure_stereo_2d(np.zeros((2, 2, 2)))


def test_decode_rejects_empty_and_invalid_decoded_audio(monkeypatch):
    with pytest.raises(ValueError, match="rusak"):
        trimmer.decode_audio_bytes(b"", "empty.wav")

    monkeypatch.setattr(trimmer.sf, "read", lambda *_args, **_kwargs: (np.empty((0, 2)), 48_000))
    with pytest.raises(ValueError, match="rusak"):
        trimmer.decode_audio_bytes(b"nonempty", "empty-content.wav")

    monkeypatch.setattr(trimmer.sf, "read", lambda *_args, **_kwargs: (np.ones((2, 2)), 0))
    with pytest.raises(ValueError, match="rusak"):
        trimmer.decode_audio_bytes(b"nonempty", "bad-rate.wav")


def test_decode_replaces_nonfinite_samples_and_returns_contiguous_stereo(monkeypatch):
    raw_audio = np.array([[np.nan, np.inf], [-np.inf, 0.5]], dtype=np.float32)
    monkeypatch.setattr(trimmer.sf, "read", lambda *_args, **_kwargs: (raw_audio, 48_000))
    decoded, sr = trimmer.decode_audio_bytes(b"audio", "finite.wav")
    assert sr == 48_000
    assert decoded.flags.c_contiguous
    np.testing.assert_array_equal(decoded, [[0.0, 1.0], [-1.0, 0.5]])


@pytest.mark.parametrize("failure", [FileNotFoundError("ffmpeg"), RuntimeError("decoder")])
def test_ffmpeg_fallback_normalizes_missing_or_unexpected_decoder_errors(monkeypatch, failure):
    monkeypatch.setattr(trimmer.subprocess, "run", lambda *_args, **_kwargs: (_ for _ in ()).throw(failure))
    with pytest.raises(ValueError, match="rusak"):
        trimmer._decode_with_ffmpeg(b"bad", "audio.mp3")


def test_ffmpeg_fallback_sanitizes_extension_reads_output_and_removes_temps(monkeypatch):
    created = []
    real_named_temp = tempfile.NamedTemporaryFile

    def tracking_temp(*args, **kwargs):
        file = real_named_temp(*args, **kwargs)
        created.append(file.name)
        return file

    commands = []
    monkeypatch.setattr(trimmer.tempfile, "NamedTemporaryFile", tracking_temp)
    monkeypatch.setattr(
        trimmer.subprocess,
        "run",
        lambda command, **_kwargs: commands.append(command) or SimpleNamespace(returncode=0),
    )
    expected = np.ones((3, 2), dtype=np.float32)
    monkeypatch.setattr(trimmer.sf, "read", lambda *_args, **_kwargs: (expected, 48_000))
    decoded, sr = trimmer._decode_with_ffmpeg(b"compressed", "bad/name?ext")

    assert commands[0][commands[0].index("-i") + 1].endswith(".bin")
    assert sr == 48_000
    np.testing.assert_array_equal(decoded, expected)
    assert all(not os.path.exists(path) for path in created)


def test_encode_wav_stereo_conversion_clamps_pcm_and_preserves_float_headroom():
    pcm_bytes = trimmer.encode_wav_bytes(np.array([1.5, -1.5]), 48_000)
    pcm, _ = trimmer.sf.read(__import__("io").BytesIO(pcm_bytes), dtype="float32")
    assert pcm.shape == (2, 2)
    assert np.max(np.abs(pcm)) <= 1.0

    float_bytes = trimmer.encode_wav_bytes(np.array([1.5, -1.5]), 48_000, subtype="FLOAT")
    floating, _ = trimmer.sf.read(__import__("io").BytesIO(float_bytes), dtype="float32")
    assert np.max(np.abs(floating)) == pytest.approx(1.5)


def test_extract_waveform_peaks_empty_input_and_more_bins_than_samples():
    assert trimmer.extract_waveform_peaks(np.zeros(5), num_bins=0) == []
    assert trimmer.extract_waveform_peaks(np.empty((0, 2)), num_bins=3) == [0.0, 0.0, 0.0]
    assert trimmer.extract_waveform_peaks(np.array([0.1, -0.9]), num_bins=4) == [0.1, 0.1, 0.9, 0.9]


def test_slice_and_fade_pads_requested_tail_and_supports_zero_fade():
    audio = np.ones((4, 2), dtype=np.float32)
    result = trimmer._slice_and_fade(audio, 100, 1, 6, fade_ms=0)
    assert result["trimmed_audio"].shape == (5, 2)
    np.testing.assert_array_equal(result["trimmed_audio"][:3], np.ones((3, 2)))
    np.testing.assert_array_equal(result["trimmed_audio"][3:], np.zeros((2, 2)))
    assert result["original_duration_sec"] == pytest.approx(0.06)
    assert len(result["peaks"]) == 200

    with pytest.raises(ValueError, match="batas"):
        trimmer._slice_and_fade(audio, 100, 2, 2)


def test_active_regions_handles_subframe_tail_invalid_sample_rate_and_nonfinite_config():
    one_active_sample = np.array([0.0, 0.0, 0.75], dtype=np.float32)
    regions = trimmer.detect_active_regions(
        one_active_sample,
        sample_rate=1000,
        threshold_db=-6.0,
        min_silence_gap_ms=0,
        min_asset_ms=0,
        pad_ms=0,
    )
    assert len(regions) == 1
    assert regions[0]["start_sec"] == pytest.approx(0.0)
    assert regions[0]["end_sec"] == pytest.approx(0.003)

    with pytest.raises(ValueError, match="hening"):
        trimmer.detect_active_regions(np.ones(4), sample_rate=0)
    with pytest.raises(ValueError, match="batas"):
        trimmer.detect_active_regions(np.ones(4), 1000, pad_ms=float("inf"))


@pytest.mark.parametrize(
    "regions",
    [None, [], [{}] * 101, [None], [{"start_sec": "bad", "end_sec": 0.5}],
     [{"start_sec": 0.3, "end_sec": 0.3}], [{"start_sec": 2.0, "end_sec": 3.0}]],
)
def test_split_rejects_invalid_region_collections_and_bounds(regions):
    audio = np.ones((48_000, 2), dtype=np.float32)
    with pytest.raises(ValueError):
        trimmer.split_audio_by_regions(audio, 48_000, regions)


def test_split_accepts_camel_case_bounds_overshoot_and_sanitizes_names():
    audio = np.ones((100, 2), dtype=np.float32)
    assets = trimmer.split_audio_by_regions(
        audio,
        sample_rate=100,
        regions=[
            {"name": "..unsafe.wav", "startSec": 0.0, "endSec": 1.05},
            {"name": "!!!", "startSec": 0.2, "endSec": 0.4},
        ],
        fade_ms=0,
    )
    assert [asset["name"] for asset in assets] == ["unsafe", "asset_2"]
    assert assets[0]["end_sec"] == 1.0


@pytest.mark.parametrize("fade_ms", [-1, float("nan")])
def test_split_rejects_invalid_fade_values(fade_ms):
    with pytest.raises(ValueError, match="batas"):
        trimmer.split_audio_by_regions(
            np.ones((100, 2)), 100, [{"start_sec": 0.0, "end_sec": 0.5}], fade_ms=fade_ms
        )

"""Focused format, bitrate, subprocess-failure, and cleanup tests for audio export."""

import os
import io
import subprocess
import tempfile
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf

from src.workbench import audio_exporter as exporter


@pytest.mark.parametrize(
    ("requested_format", "expected_format", "expected_container", "expected_subtype"),
    [
        (None, "wav24", "WAV", "PCM_24"),
        (" WAV16 ", "wav16", "WAV", "PCM_16"),
        ("wav24", "wav24", "WAV", "PCM_24"),
        ("flac16", "flac16", "FLAC", "PCM_16"),
        ("flac24", "flac24", "FLAC", "PCM_24"),
    ],
)
def test_transcode_wav_and_flac_variants_normalize_format_and_subtype(
    monkeypatch, requested_format, expected_format, expected_container, expected_subtype
):
    audio = np.array([[1.2, -1.2], [0.25, -0.25]], dtype=np.float32)
    monkeypatch.setattr(exporter, "decode_audio_bytes", lambda *_args: (audio, 48_000))

    result = exporter.transcode_audio_bytes(b"source", requested_format)
    assert result["format"] == expected_format
    assert result["ext"] == (".flac" if expected_container == "FLAC" else ".wav")
    info = sf.info(io.BytesIO(result["bytes"]))
    assert info.format == expected_container
    assert info.subtype == expected_subtype


@pytest.mark.parametrize("bitrate, expected", [(None, "320k"), (64, "128k"), (999, "320k")])
def test_mp3_encoder_clamps_bitrate_and_cleans_successful_temp_files(
    monkeypatch, bitrate, expected
):
    created = []
    real_named_temp = tempfile.NamedTemporaryFile

    def tracking_temp(*args, **kwargs):
        file = real_named_temp(*args, **kwargs)
        created.append(file.name)
        return file

    commands = []

    def successful_ffmpeg(command, **_kwargs):
        commands.append(command)
        with open(command[-1], "wb") as output:
            output.write(b"encoded mp3")
        return SimpleNamespace(returncode=0, stderr=b"")

    monkeypatch.setattr(exporter.tempfile, "NamedTemporaryFile", tracking_temp)
    monkeypatch.setattr(exporter.subprocess, "run", successful_ffmpeg)
    audio = np.array([[1.5, -1.5]], dtype=np.float32)
    encoded = exporter._encode_mp3_bytes(audio, 48_000, bitrate)

    assert encoded == b"encoded mp3"
    assert commands[0][commands[0].index("-b:a") + 1] == expected
    assert len(created) == 2
    assert all(not os.path.exists(path) for path in created)


@pytest.mark.parametrize(
    ("failure", "message"),
    [
        ("ffmpeg-error", "Gagal mengonversi"),
        ("empty-output", "kosong"),
        ("timeout", "melebihi batas waktu"),
        ("missing", "tidak tersedia"),
    ],
)
def test_mp3_encoder_errors_are_normalized_and_temp_files_removed(
    monkeypatch, failure, message
):
    created = []
    real_named_temp = tempfile.NamedTemporaryFile

    def tracking_temp(*args, **kwargs):
        file = real_named_temp(*args, **kwargs)
        created.append(file.name)
        return file

    def failing_ffmpeg(command, **_kwargs):
        if failure == "timeout":
            raise subprocess.TimeoutExpired(command, timeout=90)
        if failure == "missing":
            raise FileNotFoundError("ffmpeg")
        if failure == "empty-output":
            return SimpleNamespace(returncode=0, stderr=b"")
        return SimpleNamespace(returncode=1, stderr=b"invalid audio")

    monkeypatch.setattr(exporter.tempfile, "NamedTemporaryFile", tracking_temp)
    monkeypatch.setattr(exporter.subprocess, "run", failing_ffmpeg)
    with pytest.raises(ValueError, match=message):
        exporter._encode_mp3_bytes(np.zeros((4, 2), dtype=np.float32), 48_000, 192)
    assert len(created) == 2
    assert all(not os.path.exists(path) for path in created)


@pytest.mark.parametrize("fmt, expected_bitrate", [("mp3", 192), ("mp3_320", 320)])
def test_transcode_mp3_selects_requested_or_fixed_bitrate(monkeypatch, fmt, expected_bitrate):
    monkeypatch.setattr(exporter, "decode_audio_bytes", lambda *_args: (np.zeros((2, 2)), 48_000))
    seen = []
    monkeypatch.setattr(
        exporter,
        "_encode_mp3_bytes",
        lambda _audio, _rate, bitrate: seen.append(bitrate) or b"mp3",
    )
    result = exporter.transcode_audio_bytes(b"source", fmt, bitrate_kbps=192)
    assert seen == [expected_bitrate]
    assert result["bytes"] == b"mp3"

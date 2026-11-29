import os
import runpy

import numpy as np
import pytest

from src.ai.mel_spectrogram import create_mel_filterbank, extract_spectral_features


def test_filterbank_supports_explicit_frequency_bounds_and_repeated_bins():
    bank = create_mel_filterbank(12, 256, 8000, f_min=100, f_max=3000)
    assert bank.shape == (12, 129)
    assert np.all(np.isfinite(bank))
    assert np.all(bank >= 0)


@pytest.mark.parametrize("audio", [
    np.zeros(64, dtype=np.float32),
    np.column_stack([np.zeros(64, dtype=np.float32), np.zeros(64, dtype=np.float32)]),
])
def test_spectral_features_keep_silent_mono_and_stereo_inputs_finite(audio):
    features = extract_spectral_features(audio, 48000)
    assert features
    assert all(np.isfinite(value) for value in features.values())
    assert features["spectral_centroid_hz"] == 0.0
    assert features["crest_factor_db"] == 0.0


def test_spectral_features_handle_signal_shorter_than_pitch_lag_window():
    audio = np.array([0.0, 0.4, -0.2, 0.1, -0.1, 0.2, -0.3, 0.15, 0.0, 0.1], dtype=np.float32)
    features = extract_spectral_features(audio, sample_rate=1000)
    assert features["harmonicity"] == 0.0
    assert all(np.isfinite(value) for value in features.values())


def test_mel_spectrogram_module_demo_executes(capsys):
    source = os.path.join(os.path.dirname(__file__), "..", "src", "ai", "mel_spectrogram.py")
    runpy.run_path(source, run_name="__main__")
    output = capsys.readouterr().out
    assert "Mel-Spectrogram Shape" in output
    assert "Extraction PASSED" in output

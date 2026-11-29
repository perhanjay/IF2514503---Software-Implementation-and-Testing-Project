from unittest.mock import Mock

import numpy as np
import pytest

from src.ai import instrument_classifier as classifier


@pytest.fixture
def neutral_features():
    return {
        "sub_energy_ratio": 0.08,
        "low_energy_ratio": 0.2,
        "mid_energy_ratio": 0.25,
        "high_mid_energy_ratio": 0.12,
        "air_energy_ratio": 0.08,
        "spectral_centroid_hz": 1200.0,
        "spectral_rolloff_hz": 4000.0,
        "crest_factor_db": 9.0,
        "harmonicity": 0.3,
        "zcr": 0.04,
    }


def test_filename_prior_normalizes_matches_from_sanitized_and_raw_names():
    priors, matched = classifier.compute_filename_prior("Kick-In.wav")
    assert matched is True
    assert priors["Drums: Kick"] > priors["Other"]
    assert sum(priors.values()) == pytest.approx(1.0)

    generic_priors, generic_matched = classifier.compute_filename_prior("session stem 04.wav")
    assert generic_matched is False
    assert len(set(generic_priors.values())) == 1


def test_acoustic_scores_cover_low_end_transient_and_high_band_rules():
    scores = classifier.compute_acoustic_scores({
        "sub_energy_ratio": 0.25,
        "low_energy_ratio": 0.4,
        "mid_energy_ratio": 0.35,
        "high_mid_energy_ratio": 0.3,
        "air_energy_ratio": 0.3,
        "spectral_centroid_hz": 5000,
        "crest_factor_db": 12,
        "harmonicity": 0.7,
        "zcr": 0.1,
    })
    assert scores["Drums: Kick"] > 1
    assert scores["Drums: Snare"] > 1
    assert scores["Drums: Hi-Hat"] > 1
    assert scores["Drums: Overhead"] > 1
    assert scores["Bass"] == pytest.approx(0.1)


def test_acoustic_scores_raise_vocal_guitar_and_tom_candidates():
    scores = classifier.compute_acoustic_scores({
        "sub_energy_ratio": 0.0,
        "low_energy_ratio": 0.35,
        "mid_energy_ratio": 0.5,
        "high_mid_energy_ratio": 0.3,
        "air_energy_ratio": 0.2,
        "spectral_centroid_hz": 850,
        "crest_factor_db": 12,
        "harmonicity": 0.7,
        "zcr": 0.02,
    })
    assert scores["Vocals: Lead"] > 1
    assert scores["Vocals: Backing"] > 1
    assert scores["Drums: Toms"] > 1

    guitar_scores = classifier.compute_acoustic_scores({
        "mid_energy_ratio": 0.4, "high_mid_energy_ratio": 0.3,
        "spectral_centroid_hz": 1500, "air_energy_ratio": 0.2,
        "crest_factor_db": 12,
    })
    assert guitar_scores["Guitars: Electric"] > 1
    assert guitar_scores["Guitars: Acoustic"] > 1


def test_classifier_returns_trusted_huggingface_result_and_review_flag(monkeypatch, neutral_features):
    monkeypatch.setattr(classifier, "query_huggingface_model", lambda *args, **kwargs: {
        "detected_label": "Bass", "confidence_score": 0.72,
    })
    monkeypatch.setattr(classifier, "extract_spectral_features", lambda *_args: neutral_features)

    result = classifier.classify_track(np.ones(64), 16000, "Bass_DI.wav")

    assert result["detected_label"] == "Bass"
    assert result["confidence_score"] == 0.72
    assert result["needs_review"] is True
    assert result["inference_source"] == "huggingface"
    assert result["spectral_summary"]["high_energy_pct"] == 20.0


@pytest.mark.parametrize("hf_result", [
    {"detected_label": "Other", "confidence_score": 0.99},
    {"detected_label": "Bass", "confidence_score": 0.59},
    None,
])
def test_classifier_uses_acoustic_fallback_for_untrusted_hf_result(monkeypatch, neutral_features, hf_result):
    monkeypatch.setattr(classifier, "query_huggingface_model", lambda *args, **kwargs: hf_result)
    monkeypatch.setattr(classifier, "extract_spectral_features", lambda *_args: neutral_features)

    result = classifier.classify_track(np.ones(64), 16000, "generic stem.wav")

    assert result["detected_label"] in classifier.INSTRUMENT_CLASSES
    assert result["inference_source"] in {"acoustic_spectral_prior", "huggingface+bayesian_fusion"}
    assert sum(result["class_probabilities"].values()) == pytest.approx(1.0, abs=5e-4)


def test_classifier_recovers_from_huggingface_exception_and_fuses_partial_hint(monkeypatch, neutral_features):
    features = dict(neutral_features)
    features.update({"low_energy_ratio": 0.5, "spectral_centroid_hz": 300,
                     "harmonicity": 0.8, "crest_factor_db": 12})
    monkeypatch.setattr(classifier, "query_huggingface_model", Mock(side_effect=RuntimeError("offline")))
    monkeypatch.setattr(classifier, "extract_spectral_features", lambda *_args: features)
    result = classifier.classify_track(np.ones(64), 16000, "Bass_DI.wav")
    assert result["inference_source"] == "acoustic_spectral_prior"

    monkeypatch.setattr(classifier, "query_huggingface_model", lambda *args, **kwargs: {
        "detected_label": "Bass", "confidence_score": 0.4, "inference_source": "mock_hf",
    })
    fused = classifier.classify_track(np.ones(64), 16000, "Bass_DI.wav")
    assert fused["detected_label"] == "Bass"
    assert fused["inference_source"] == "mock_hf+bayesian_fusion"


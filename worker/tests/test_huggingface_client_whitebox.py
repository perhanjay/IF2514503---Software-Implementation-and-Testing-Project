import sys
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest

from src.ai import huggingface_client as client


@pytest.fixture(autouse=True)
def reset_local_pipeline_cache():
    client._LOCAL_PIPELINE = None
    client._LOCAL_PIPELINE_ATTEMPTED = False
    yield
    client._LOCAL_PIPELINE = None
    client._LOCAL_PIPELINE_ATTEMPTED = False


def test_prediction_mapper_rejects_non_list():
    assert client.map_hf_predictions_to_polaris({"label": "Drum", "score": 0.9}) is None


def test_local_pipeline_failure_is_cached_and_logged(monkeypatch, capsys):
    monkeypatch.delenv("HUGGINGFACE_MODEL_ID", raising=False)
    broken_pipeline = Mock(side_effect=RuntimeError("model files missing"))
    monkeypatch.setitem(sys.modules, "transformers", SimpleNamespace(pipeline=broken_pipeline))

    assert client.get_local_ast_pipeline() is None
    assert client.get_local_ast_pipeline() is None
    assert broken_pipeline.call_count == 1
    assert "model files missing" in capsys.readouterr().err


def test_local_inference_error_returns_none_and_logs(monkeypatch, capsys):
    monkeypatch.setattr(client, "get_local_ast_pipeline", lambda _model_id: Mock(side_effect=RuntimeError("inference failed")))
    result = client.query_local_huggingface_model(np.ones(160, dtype=np.float32), 16000, "test/model")
    assert result is None
    assert "inference failed" in capsys.readouterr().err


def test_remote_fallback_without_token_returns_none(monkeypatch):
    monkeypatch.setattr(client, "query_local_huggingface_model", lambda *args, **kwargs: None)
    monkeypatch.delenv("HUGGINGFACE_API_KEY", raising=False)
    monkeypatch.setattr(client.requests, "post", Mock(side_effect=AssertionError("must not call remote")))
    assert client.query_huggingface_model(np.ones(160, dtype=np.float32), 16000) is None


def test_remote_fallback_retries_endpoint_after_bad_json_and_http_error(monkeypatch, capsys):
    monkeypatch.setattr(client, "query_local_huggingface_model", lambda *args, **kwargs: None)
    monkeypatch.setenv("HUGGINGFACE_API_KEY", "test-token")
    first = Mock(status_code=200)
    first.json.side_effect = ValueError("invalid JSON")
    second = Mock(status_code=200)
    second.json.return_value = [{"label": "Bass guitar", "score": 0.95}]
    post = Mock(side_effect=[first, second])
    monkeypatch.setattr(client.requests, "post", post)

    result = client.query_huggingface_model(np.ones(160, dtype=np.float32), 16000)

    assert result["detected_label"] == "Bass"
    assert result["inference_source"].startswith("huggingface_remote:")
    assert post.call_count == 2
    logged = capsys.readouterr().err
    assert "invalid JSON" in logged


def test_remote_non_200_responses_exhaust_fallback_endpoints(monkeypatch, capsys):
    monkeypatch.setattr(client, "query_local_huggingface_model", lambda *args, **kwargs: None)
    monkeypatch.setenv("HUGGINGFACE_API_KEY", "test-token")
    monkeypatch.setattr(client.requests, "post", Mock(side_effect=[
        Mock(status_code=503, text="router unavailable"),
        Mock(status_code=404, text="model missing"),
    ]))

    assert client.query_huggingface_model(np.ones(160, dtype=np.float32), 16000) is None
    logged = capsys.readouterr().err
    assert "router unavailable" in logged
    assert "model missing" in logged


def test_local_success_returns_before_remote_even_with_api_key(monkeypatch):
    local_result = {"detected_label": "Drums: Kick", "confidence_score": 0.8}
    monkeypatch.setattr(client, "query_local_huggingface_model", lambda *args, **kwargs: local_result)
    monkeypatch.setenv("HUGGINGFACE_API_KEY", "test-token")
    monkeypatch.setattr(client.requests, "post", Mock(side_effect=AssertionError("local result should short-circuit")))
    assert client.query_huggingface_model(np.ones(160, dtype=np.float32), 16000) is local_result

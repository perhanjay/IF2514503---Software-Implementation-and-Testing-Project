"""Dependency-isolated tests for the Demucs separation branches."""

import contextlib
import sys
import types

import numpy as np

from src.workbench import stem_separator as separator


class _Tensor:
    def __init__(self, value):
        self.value = np.asarray(value)

    def float(self):
        return self

    def unsqueeze(self, axis):
        return _Tensor(np.expand_dims(self.value, axis))

    def to(self, _device):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return self.value

    @property
    def T(self):
        return _Tensor(self.value.T)

    def __getitem__(self, key):
        return _Tensor(self.value[key])


class _Model:
    def __init__(self, samplerate, sources):
        self.samplerate = samplerate
        self.sources = sources
        self.evaluated = False
        self.devices = []

    def eval(self):
        self.evaluated = True

    def to(self, device):
        self.devices.append(device)


def _install_fake_demucs(monkeypatch, model, *, cuda=False, resample_calls=None):
    torch = types.ModuleType("torch")
    torch.cuda = types.SimpleNamespace(is_available=lambda: cuda)
    torch.from_numpy = lambda value: _Tensor(value)
    torch.no_grad = contextlib.nullcontext

    torchaudio = types.ModuleType("torchaudio")
    calls = resample_calls if resample_calls is not None else []

    def resample(tensor, old_rate, new_rate):
        calls.append((old_rate, new_rate))
        return tensor

    torchaudio.functional = types.SimpleNamespace(resample=resample)

    apply_module = types.ModuleType("demucs.apply")
    apply_module.apply_model = lambda _model, batch, **_kwargs: _Tensor(
        np.stack([np.full((2, getattr(model, "output_samples", batch.value.shape[-1])), i + 1, dtype=np.float32)
                  for i, _ in enumerate(model.sources)])[None, ...]
    )
    pretrained_module = types.ModuleType("demucs.pretrained")
    pretrained_module.get_model = lambda _name: model
    demucs_package = types.ModuleType("demucs")
    demucs_package.__path__ = []
    demucs_package.apply = apply_module
    demucs_package.pretrained = pretrained_module

    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "torchaudio", torchaudio)
    monkeypatch.setitem(sys.modules, "demucs", demucs_package)
    monkeypatch.setitem(sys.modules, "demucs.apply", apply_module)
    monkeypatch.setitem(sys.modules, "demucs.pretrained", pretrained_module)
    return calls


def test_demucs_cache_missing_sources_and_length_padding(monkeypatch):
    separator._DEMUCS_MODEL = None
    model = _Model(48_000, ["vocals", "bass"])
    model.output_samples = 4
    _install_fake_demucs(monkeypatch, model)
    progress = []
    audio = np.zeros((5, 2), dtype=np.float32)

    stems = separator._demucs_separate(audio, 48_000, lambda *event: progress.append(event))
    assert model.evaluated
    assert model.devices == ["cpu"]
    assert progress == [(15, "Loading Model"), (35, "Separating Stems")]
    assert set(stems) == set(separator.STEM_ORDER)
    assert stems["vocals"].shape == (5, 2)
    assert stems["vocals"].dtype == np.float32
    np.testing.assert_array_equal(stems["vocals"][:4], np.ones((4, 2)))
    np.testing.assert_array_equal(stems["vocals"][4], [0.0, 0.0])
    assert np.count_nonzero(stems["drums"]) == 0
    assert np.count_nonzero(stems["other"]) == 0

    # A cached model is reused without loading or preparing another instance.
    again = separator._demucs_separate(audio, 48_000)
    assert model.devices == ["cpu"]
    assert again["bass"].shape == (5, 2)


def test_demucs_gpu_resampling_and_length_trimming(monkeypatch):
    separator._DEMUCS_MODEL = None
    model = _Model(44_100, list(separator.STEM_ORDER))
    model.output_samples = 5
    calls = _install_fake_demucs(monkeypatch, model, cuda=True)
    stems = separator._demucs_separate(np.zeros((3, 2), dtype=np.float32), 48_000)

    assert model.devices == ["cuda"]
    assert calls == [(48_000, 44_100), *[(44_100, 48_000)] * 4]
    assert all(stem.shape == (3, 2) for stem in stems.values())
    assert all(stem.dtype == np.float32 for stem in stems.values())


def test_public_separator_defaults_to_demucs_and_forwards_progress(monkeypatch):
    audio = np.zeros((6, 2), dtype=np.float32)
    encoded = {}
    events = []
    monkeypatch.delenv("POLARIS_FAST_STEM_MODE", raising=False)
    monkeypatch.setattr(separator, "decode_audio_bytes", lambda *_args: (audio, 48_000))

    def demucs(data, sample_rate, progress_callback=None):
        assert data is audio
        assert sample_rate == 48_000
        progress_callback(15, "Loading Model")
        return {name: np.ones((4, 2), dtype=np.float32) for name in separator.STEM_ORDER}

    monkeypatch.setattr(separator, "_demucs_separate", demucs)
    monkeypatch.setattr(
        separator,
        "encode_flac_bytes",
        lambda value, sample_rate, **_kwargs: encoded.setdefault(sample_rate, []).append(value.copy()) or b"flac",
    )
    monkeypatch.setattr(separator, "encode_preview_mp3_bytes", lambda *_args, **_kwargs: b"mp3")
    result = separator.separate_audio_stems(
        b"input", "session.wav", progress_callback=lambda *event: events.append(event)
    )

    assert events == [(15, "Loading Model")]
    assert result["ext"] == ".flac"
    assert result["previews"]["vocals"] == b"mp3"
    assert result["sample_rate"] == 48_000
    assert result["duration_sec"] == 6 / 48_000
    assert list(result["stems"]) == list(separator.STEM_ORDER)
    assert all(blob == b"flac" for blob in result["stems"].values())
    assert len(encoded[48_000]) == 4
    assert all(value.shape == (6, 2) for value in encoded[48_000])

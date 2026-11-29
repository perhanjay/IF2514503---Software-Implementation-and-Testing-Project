# E2E-04 Workbench Preflight

**Checked:** 2026-11-28 12:16 UTC
**Environment:** running `polaris_backend` Docker container. No workbench separation request was started.

| Precondition | Observation |
|---|---|
| Demucs/PyTorch runtime packages | Installed (`demucs`, `torch`, `torchaudio`, NumPy, and SoundFile import specs found) |
| Demucs model weights | No `.th` checkpoint found in the live container's Torch Hub checkpoint directory |
| `POLARIS_FAST_STEM_MODE` | Unset (`None`); the worker therefore selects its Demucs path rather than deterministic crossover fallback |

The live E2E path calls `get_model("htdemucs")`. With no cached checkpoint, executing the browser flow would require fetching external model weights. No download or separation was started during this preflight. This was a historical block; weights were later made available and E2E-04 passed for its scoped real-separation and positive Studio handoff flow. See [the resumed live run](e2e-04-workbench-live-20261128.md).

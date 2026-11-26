---
type: reference
title: Audio processing capabilities
description: Audio analysis and transformation operations visible in the Python worker and workbench source.
tags: [audio, dsp, ai, worker]
status: draft
sources:
  - resource: ../../worker/src/worker.py
    id: worker-entry
    title: Worker orchestration and imported processing functions
  - resource: ../../worker/src/dsp/signal_metrics.py
    id: signal-metrics
    title: Signal metric implementation
  - resource: ../../worker/src/dsp/phase_analyzer.py
    id: phase-analysis
    title: Phase analysis implementation
  - resource: ../../worker/src/dsp/repair_engine.py
    id: repair-engine
    title: Repair implementation
  - resource: ../../worker/src/workbench/stem_separator.py
    id: stem-separator
    title: Workbench stem separation
  - resource: ../../worker/src/workbench/silence_trimmer.py
    id: silence-tools
    title: Workbench silence processing
---

# Audio processing capabilities

## Observed in code

The worker imports instrument classification and track-pair detection, phase analysis, signal metrics, health scoring, repair functions, stem separation, silence-region processing, and audio transcoding/export. Session routes expose classification, diagnostics, repair, and download operations; workbench routes expose separation and splitting operations.

The signal and phase modules are the implementation sources for precise algorithm behavior. This note intentionally does not claim conformance to a particular standard or numerical accuracy without a separate implementation review.

## Open / needs confirmation

- Confirm supported input/output formats, sample-rate policy, channel handling, and file-size limits as product contracts.
- Validate DSP claims and thresholds against the implementation and audio fixtures before treating the README/SRS claims as current guarantees.
- Confirm job lifecycle, failure handling, object retention, and cleanup behavior end to end.

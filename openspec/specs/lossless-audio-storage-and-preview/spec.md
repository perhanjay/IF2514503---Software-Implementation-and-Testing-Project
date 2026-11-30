# lossless-audio-storage-and-preview Specification

## Purpose

Reduce deployed object storage footprint and browser Web Audio payload sizes by storing and exporting processed audio in compressed-lossless `FLAC 24-bit` by default, preserving mono channel layout where appropriate, and generating lightweight compressed preview proxies for browser playback.

## Requirements

### Requirement: Lossless FLAC 24-bit default storage and selectable export formats
Processed audio outputs (Studio repaired stems, Workbench separated stems, and Workbench split assets) SHALL be encoded and stored as lossless `FLAC 24-bit` by default, while Studio ZIP and Workbench downloads SHALL support selectable `auto` (default lossless `.flac`, or `mp3` for MP3-sourced Workbench exports), `flac24`, `wav24`, and `mp3_320` formats.

#### Scenario: Studio repair stores FLAC 24-bit and defaults ZIP download to FLAC while allowing WAV export
- **WHEN** a session completes `repair-auto` or `repair-custom` and the owner requests `GET /api/v1/sessions/:id/download` without a `format` query parameter or with `?format=wav24`
- **THEN** repaired objects in S3/R2 SHALL be valid 24-bit FLAC files (`FIXED_*.flac`), default ZIP download SHALL package lossless `.flac` stems, and `?format=wav24` SHALL transcode and package 24-bit PCM `.wav` stems on demand

#### Scenario: Workbench stem separation and asset split store lossless FLAC 24-bit masters
- **WHEN** a user runs AI Stem Separation or Asset Splitter
- **THEN** the worker SHALL store 4 zero-aligned lossless 24-bit FLAC stems (or named split FLAC assets) in S3/R2 and `send-to-session` SHALL copy those lossless FLAC stems into `sessions/<sessionId>/raw/` without re-expanding to uncompressed WAV

### Requirement: Mono channel preservation during repair, split, and export
When an input Studio track or Workbench audio source is single-channel mono (`channels === 1`), DSP repair, split slicing, and lossless export SHALL preserve 1-channel mono output rather than duplicating mono audio into 2-channel stereo, while Demucs stem separation continues producing stereo stems matching the stereo mix separation model.

#### Scenario: Mono input track remains mono after Studio repair
- **WHEN** a 1-channel mono WAV or FLAC track undergoes `repair_session_tracks` without stereo-only transforms
- **THEN** the repaired FLAC output SHALL remain 1-channel mono (`channels === 1`) with identical sample length and sample rate

### Requirement: Lightweight compressed audio preview proxies for browser playback
The backend and worker SHALL generate lightweight compressed preview proxies (MP3 192 kbps) alongside lossless masters for Studio tracks and Workbench stems/split assets, exposing `previewAudioUrl` / `rawPreviewUrl` / `repairedPreviewUrl` in API responses (with lossless fallback) so Web Audio players stream proxies while downloads and `send-to-session` use lossless masters.

#### Scenario: Audition player and Workbench preview stream lightweight proxies while downloads stay lossless
- **WHEN** a Studio session or Workbench separation job finishes and the frontend requests `audio-sources` or `jobs/:jobId`
- **THEN** the API SHALL include presigned preview URLs (`rawPreviewUrl` / `repairedPreviewUrl` / `previewUrl`) in addition to lossless URLs, the Web Audio player SHALL decode the lightweight preview URLs, and downloading stems or ZIPs SHALL always deliver lossless masters (or the user's explicitly requested export format)

#### Scenario: Session deletion and cleanup purge preview proxies alongside raw and repaired keys
- **WHEN** a user deletes a Studio session or expired retention cleanup runs
- **THEN** `cleanupSessionStorageKeys` SHALL delete all associated preview proxy objects in addition to `originalStorageKey` and `repairedStorageKey`

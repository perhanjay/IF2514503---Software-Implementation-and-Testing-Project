import io
import os

import numpy as np
import soundfile as sf

if "." in __package__:
    from ..dsp.phase_analyzer import analyze_track_pair_phase
    from ..dsp.repair_engine import align_pair_microdelay, execute_track_repairs
    from ..workbench.audio_exporter import encode_preview_mp3_bytes
    from ..workbench.silence_trimmer import encode_flac_bytes
else:
    from dsp.phase_analyzer import analyze_track_pair_phase
    from dsp.repair_engine import align_pair_microdelay, execute_track_repairs
    from workbench.audio_exporter import encode_preview_mp3_bytes
    from workbench.silence_trimmer import encode_flac_bytes

from . import storage
from .diagnostics import _diagnose_track_audio


def repair_session_tracks(
    session_id, tracks_data, pairs_data=None, repair_mode="AUTO", custom_settings=None,
    repair_job_id=None, refresh_source_diagnostics=False
):
    """
    UC-14 & UC-15: Executes deterministic DSP repair operations on session tracks:
    1. Downloads audio stems from MinIO S3 bucket in parallel.
    2. Runs polarity flip, micro-delay alignment, fake stereo collapse, DC offset removal,
       sub-rumble filter, and headroom gain staging.
    3. Diagnoses the encoded 24-bit FLAC masters before publishing them to object storage.
    """
    s3 = storage.get_s3_client()
    pairs_data = pairs_data or []
    custom_settings = custom_settings or {}
    repair_directory = f"sessions/{session_id}/repaired"
    if repair_job_id:
        repair_directory = f"{repair_directory}/{repair_job_id}"

    # 1. Download and decode all tracks into memory cache in parallel
    valid_items = [item for item in tracks_data if item.get("originalStorageKey")]
    downloaded = storage.download_objects_parallel(
        s3, [item.get("originalStorageKey") for item in valid_items]
    )
    source_diagnostics = {}
    # Recheck original stems when automatic repair needs fresh settings.
    if repair_mode == "AUTO" and refresh_source_diagnostics:
        original = _diagnose_track_audio(valid_items, pairs_data, downloaded)
        source_diagnostics = {item["trackId"]: item for item in original["tracksDiagnostics"]}

    audio_cache = {}
    sample_rates = {}

    for item in valid_items:
        track_id = item.get("id")
        storage_key = item.get("originalStorageKey")
        audio_bytes, dl_err = downloaded.get(storage_key, (None, KeyError(storage_key)))
        if dl_err is not None:
            raise dl_err

        with sf.SoundFile(io.BytesIO(audio_bytes)) as snd:
            sr = snd.samplerate
            audio = snd.read(dtype='float32')
            audio_cache[track_id] = audio
            sample_rates[track_id] = sr

    # 2. Plan alignment against each pair's reference microphone (track A).
    pair_lags = {}
    polarity_flips = set()
    for pair in pairs_data:
        track_a_id = pair.get("trackAId")
        track_b_id = pair.get("trackBId")

        if track_a_id in audio_cache and track_b_id in audio_cache:
            sig_a = audio_cache[track_a_id]
            sig_b = audio_cache[track_b_id]
            sr = sample_rates[track_a_id]
            if repair_mode == "CUSTOM":
                options_b = custom_settings.get(track_b_id) or {}
                if not options_b.get("alignDelay"):
                    continue
                options_a = custom_settings.get(track_a_id) or {}
                flip_relative_polarity = bool(options_a.get("flipPolarity")) != bool(options_b.get("flipPolarity"))
                _, lag_samples, _ = align_pair_microdelay(
                    sig_a, sig_b, sr, invert_for_correlation=flip_relative_polarity
                )
                pair_lags[track_b_id] = lag_samples
            else:
                phase = analyze_track_pair_phase(sig_a, sig_b, sr, pair_type=pair.get("pairType", "MIC_PAIR"))
                if phase["has_polarity_invert"]:
                    polarity_flips.add(track_b_id)
                if phase["has_comb_filtering"]:
                    # The correlation lag is negative when B is late. A positive
                    # repair shift advances B to match A.
                    pair_lags[track_b_id] = -phase["delay_samples"]

    # 3. Apply repairs in deterministic track order, then upload fixed stems to S3 in parallel
    tracks_repaired = []
    masters_to_diagnose = []
    encoded_masters = {}
    custom_audio_changed = False
    upload_items = []

    for item in tracks_data:
        track_id = item.get("id")
        file_name = item.get("fileName", f"track_{track_id}.wav")
        instrument_label = item.get("instrumentLabel") or item.get("detectedLabel") or "Other"

        if track_id not in audio_cache:
            continue

        audio = audio_cache[track_id]
        sr = sample_rates[track_id]

        # Determine repair options
        if repair_mode == "CUSTOM":
            options = custom_settings.get(track_id, {
                "flipPolarity": False,
                "alignDelay": False,
                "fixFakeStereo": False,
                "removeDcOffset": True,
                "filterSubRumble": True,
                "gainStaging": True
            })
        else:
            # AUTO mode: determine from diagnostic findings
            diag = source_diagnostics.get(track_id) or item.get("diagnostic") or {}
            options = {
                "flipPolarity": track_id in polarity_flips,
                "alignDelay": track_id in pair_lags,
                "fixFakeStereo": bool(diag.get("hasFakeStereo")),
                "removeDcOffset": bool(diag.get("hasDcOffset")),
                "filterSubRumble": bool(diag.get("hasSubRumble")),
                "gainStaging": bool(diag.get("hasClipping") or (diag.get("truePeakDbfs") and diag.get("truePeakDbfs") > -1.0))
            }

        pair_lag = pair_lags.get(track_id, 0)
        repaired_audio, actions = execute_track_repairs(
            audio,
            sr,
            instrument_label=instrument_label,
            options=options,
            pair_lag_samples=pair_lag
        )
        if repair_mode == "CUSTOM" and actions and not custom_audio_changed:
            custom_audio_changed = not np.array_equal(audio, repaired_audio)

        # Encode repaired audio into lossless 24-bit FLAC while preserving mono/stereo channels
        repaired_bytes = encode_flac_bytes(repaired_audio, sr, subtype="PCM_24", preserve_mono=True)

        # Distinct tracks can share a FLAC filename. Each job also owns its own outputs.
        safe_name = os.path.basename(file_name.replace(" ", "_"))
        base_stem = os.path.splitext(safe_name)[0] or f"track_{track_id}"
        track_directory = f"{repair_directory}/{track_id}"
        repaired_key = f"{track_directory}/FIXED_{base_stem}.flac"

        masters_to_diagnose.append({**item, "originalStorageKey": repaired_key})
        encoded_masters[repaired_key] = (repaired_bytes, None)
        upload_items.append((repaired_key, repaired_bytes, "audio/flac"))

        preview_bytes = encode_preview_mp3_bytes(repaired_audio, sr, bitrate_kbps=192, best_effort=True)
        repaired_preview_key = None
        if preview_bytes:
            repaired_preview_key = (
                f"{track_directory}/preview.mp3" if repair_job_id
                else f"sessions/{session_id}/preview/repaired_{track_id}.mp3"
            )
            upload_items.append((repaired_preview_key, preview_bytes, "audio/mpeg"))

        tracks_repaired.append({
            "trackId": track_id,
            "fileName": file_name,
            "repairedStorageKey": repaired_key,
            "repairedPreviewKey": repaired_preview_key,
            "actionsApplied": actions
        })

    if repair_mode == "CUSTOM" and not custom_audio_changed:
        raise ValueError("Modul perbaikan kustom yang dipilih tidak menghasilkan perubahan audio.")

    downloaded.clear()
    audio_cache.clear()
    # Measure the encoded masters that the user will actually download.
    diagnostics = _diagnose_track_audio(masters_to_diagnose, pairs_data, encoded_masters)
    diagnostics["sessionHealth"]["estimated_tokens"] = 0
    diagnostics["sessionHealth"]["status"] = diagnostics["sessionHealth"]["session_rating"]
    track_health = {item["trackId"]: item["healthStatus"] for item in diagnostics["tracksDiagnostics"]}
    for track in tracks_repaired:
        track["newHealthStatus"] = track_health[track["trackId"]]

    storage.upload_objects_parallel(s3, upload_items)

    return {
        **diagnostics,
        "tracksRepaired": tracks_repaired
    }

import os
import sys
import json
import io
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from shutil import copyfileobj
from tempfile import TemporaryFile
import redis
import boto3
from botocore.config import Config as BotoConfig
import soundfile as sf
import numpy as np
from dotenv import load_dotenv

try:
    from .ai.instrument_classifier import classify_track
    from .ai.pairing_detector import detect_track_pairs
    from .dsp.phase_analyzer import (
        compute_stereo_correlation,
        compute_mono_cancellation_loss,
        detect_fake_stereo,
        analyze_track_pair_phase
    )
    from .dsp.signal_metrics import analyze_track_signals
    from .dsp.health_score import calculate_track_health, calculate_session_health
    from .dsp.repair_engine import execute_track_repairs, align_pair_microdelay
    from .workbench.silence_trimmer import (
        decode_audio_bytes,
        decode_audio_preserving_channels,
        encode_flac_bytes,
        split_audio_by_regions,
    )
    from .workbench.stem_separator import STEM_ORDER, separate_audio_stems
    from .workbench.audio_exporter import encode_preview_mp3_bytes, transcode_audio_bytes
except (ImportError, ValueError):
    from ai.instrument_classifier import classify_track
    from ai.pairing_detector import detect_track_pairs
    from dsp.phase_analyzer import (
        compute_stereo_correlation,
        compute_mono_cancellation_loss,
        detect_fake_stereo,
        analyze_track_pair_phase
    )
    from dsp.signal_metrics import analyze_track_signals
    from dsp.health_score import calculate_track_health, calculate_session_health
    from dsp.repair_engine import execute_track_repairs, align_pair_microdelay
    from workbench.silence_trimmer import (
        decode_audio_bytes,
        decode_audio_preserving_channels,
        encode_flac_bytes,
        split_audio_by_regions,
    )
    from workbench.stem_separator import STEM_ORDER, separate_audio_stems
    from workbench.audio_exporter import encode_preview_mp3_bytes, transcode_audio_bytes

load_dotenv()

REDIS_HOST = os.getenv("REDIS_HOST", "localhost")
REDIS_PORT = int(os.getenv("REDIS_PORT", 6379))
S3_ENDPOINT = os.getenv("S3_ENDPOINT", "http://localhost:9000")
S3_ACCESS_KEY = os.getenv("S3_ACCESS_KEY_ID", "minioadmin")
S3_SECRET_KEY = os.getenv("S3_SECRET_ACCESS_KEY", "minioadmin")
S3_BUCKET = os.getenv("S3_BUCKET_NAME", "polaris-audio-stems")
S3_IO_WORKERS = max(1, min(8, int(os.getenv("POLARIS_S3_WORKERS", "4"))))

_DAEMON_MODE = False
_DAEMON_S3_CLIENT = None
_DAEMON_S3_LOCK = threading.Lock()
_DAEMON_REDIS_POOL = None
_DAEMON_REDIS_LOCK = threading.Lock()
_CLASSIFY_LOCK = threading.Lock()
_SEPARATION_LOCK = threading.Lock()


def get_s3_client():
    if _DAEMON_MODE:
        global _DAEMON_S3_CLIENT
        if _DAEMON_S3_CLIENT is None:
            with _DAEMON_S3_LOCK:
                if _DAEMON_S3_CLIENT is None:
                    _DAEMON_S3_CLIENT = boto3.client(
                        "s3",
                        endpoint_url=S3_ENDPOINT,
                        aws_access_key_id=S3_ACCESS_KEY,
                        aws_secret_access_key=S3_SECRET_KEY,
                        region_name="us-east-1",
                        config=BotoConfig(max_pool_connections=16),
                    )
        return _DAEMON_S3_CLIENT

    return boto3.client(
        "s3",
        endpoint_url=S3_ENDPOINT,
        aws_access_key_id=S3_ACCESS_KEY,
        aws_secret_access_key=S3_SECRET_KEY,
        region_name="us-east-1",
        config=BotoConfig(max_pool_connections=16),
    )


def _get_redis_client():
    if _DAEMON_MODE:
        global _DAEMON_REDIS_POOL
        if _DAEMON_REDIS_POOL is None:
            with _DAEMON_REDIS_LOCK:
                if _DAEMON_REDIS_POOL is None:
                    _DAEMON_REDIS_POOL = redis.ConnectionPool(
                        host=REDIS_HOST,
                        port=REDIS_PORT,
                        decode_responses=True,
                        max_connections=16,
                    )
        return redis.Redis(connection_pool=_DAEMON_REDIS_POOL)
    return redis.Redis(host=REDIS_HOST, port=REDIS_PORT, decode_responses=True)


def _download_s3_objects_parallel(s3, keys, max_workers=S3_IO_WORKERS):
    """Fetch unique S3 object keys in parallel while preserving per-key error isolation."""
    unique_keys = list(dict.fromkeys(k for k in keys if k))
    if not unique_keys:
        return {}

    def fetch_one(key):
        try:
            s3_obj = s3.get_object(Bucket=S3_BUCKET, Key=key)
            return key, s3_obj["Body"].read(), None
        except Exception as err:
            return key, None, err

    results = {}
    if len(unique_keys) == 1 or max_workers <= 1:
        for k in unique_keys:
            key, data, err = fetch_one(k)
            results[key] = (data, err)
        return results

    with ThreadPoolExecutor(max_workers=min(max_workers, len(unique_keys))) as executor:
        for key, data, err in executor.map(fetch_one, unique_keys):
            results[key] = (data, err)
    return results


def _upload_s3_objects_parallel(s3, upload_items, max_workers=S3_IO_WORKERS):
    """Upload (key, body_bytes, content_type) tuples to S3 in parallel."""
    if not upload_items:
        return

    def put_one(item):
        key, body_bytes, content_type = item
        s3.put_object(
            Bucket=S3_BUCKET,
            Key=key,
            Body=body_bytes,
            ContentType=content_type,
        )

    if len(upload_items) == 1 or max_workers <= 1:
        for item in upload_items:
            put_one(item)
        return

    with ThreadPoolExecutor(max_workers=min(max_workers, len(upload_items))) as executor:
        list(executor.map(put_one, upload_items))

def test_connections():
    print("--- [Polaris Audio Worker Sanity Check] ---")
    # 1. Test Redis
    try:
        r = redis.Redis(host=REDIS_HOST, port=REDIS_PORT, decode_responses=True)
        r.ping()
        print("✓ Redis Connection: CONNECTED (Queue ready)")
    except Exception as e:
        print(f"✗ Redis Connection ERROR: {e}")
        return False

    # 2. Test S3 / MinIO
    try:
        s3 = get_s3_client()
        buckets = [b["Name"] for b in s3.list_buckets().get("Buckets", [])]
        print(f"✓ MinIO / S3 Connection: CONNECTED (Found buckets: {buckets})")
    except Exception as e:
        print(f"✗ MinIO / S3 Connection ERROR: {e}")
        return False

    print("--- Worker Environment Ready for Phase 4 DSP/AI Engines ---")
    return True

def classify_session_tracks(tracks_data):
    """
    Processes audio stems for a session (UC-12):
    1. Fetches audio from MinIO S3 bucket in parallel.
    2. Runs Mel-Spectrogram & Audio Instrument Classifier.
    3. Runs Pairing Detector to find multi-mic pairs.
    """
    s3 = get_s3_client()
    valid_items = [item for item in tracks_data if item.get("originalStorageKey")]
    downloaded = _download_s3_objects_parallel(
        s3, [item.get("originalStorageKey") for item in valid_items]
    )

    classified_tracks = []

    for item in valid_items:
        track_id = item.get("id")
        file_name = item.get("fileName", "track.wav")
        storage_key = item.get("originalStorageKey")

        try:
            audio_bytes, dl_err = downloaded.get(storage_key, (None, KeyError(storage_key)))
            if dl_err is not None:
                raise dl_err

            with sf.SoundFile(io.BytesIO(audio_bytes)) as snd:
                sample_rate = snd.samplerate
                audio_data = snd.read(dtype='float32')

            # Serialize local AST pipeline inference across daemon threads
            with _CLASSIFY_LOCK:
                result = classify_track(audio_data, sample_rate, file_name=file_name)
            classified_tracks.append({
                "trackId": track_id,
                "fileName": file_name,
                "detectedLabel": result["detected_label"],
                "confidenceScore": result["confidence_score"],
                "needsReview": result["needs_review"],
                "spectralSummary": result["spectral_summary"]
            })
        except Exception as err:
            sys.stderr.write(f"Error processing track {track_id} ({file_name}): {err}\n")
            classified_tracks.append({
                "trackId": track_id,
                "fileName": file_name,
                "detectedLabel": "Other",
                "confidenceScore": 0.50,
                "needsReview": True,
                "error": str(err)
            })

    # Detect pairs across all classified tracks
    detected_pairs = detect_track_pairs(classified_tracks)

    return {
        "classifiedTracks": classified_tracks,
        "detectedPairs": detected_pairs
    }

def inspect_session_integrity(tracks):
    """Read original stem formats and detect digital silence with bounded decoding memory."""
    s3 = get_s3_client()
    bit_depth_by_subtype = {
        "PCM_S8": 8, "PCM_U8": 8, "PCM_16": 16, "PCM_24": 24, "PCM_32": 32,
        "FLOAT": 32, "DOUBLE": 64,
    }

    def inspect_track(track):
        with TemporaryFile() as source:
            with closing(s3.get_object(Bucket=S3_BUCKET, Key=track["originalStorageKey"])["Body"]) as body:
                copyfileobj(body, source, length=1024 * 1024)
            source.seek(0)
            try:
                with sf.SoundFile(source) as audio:
                    if audio.frames <= 0:
                        raise ValueError("Audio tidak memiliki sampel")
                    audible = False
                    for block in audio.blocks(blocksize=65536, dtype="float64"):
                        if not np.isfinite(block).all():
                            raise ValueError("Audio memuat sampel tidak valid")
                        audible |= bool(np.any(block))
                    return {
                        "sampleRate": audio.samplerate,
                        "bitDepth": bit_depth_by_subtype.get(audio.subtype),
                        "frames": audio.frames,
                        "audible": audible,
                    }
            except (RuntimeError, ValueError) as err:
                raise ValueError(f'Berkas audio "{track["fileName"]}" tidak dapat diperiksa.') from err

    with ThreadPoolExecutor(max_workers=min(S3_IO_WORKERS, max(1, len(tracks)))) as executor:
        return {"tracks": list(executor.map(inspect_track, tracks))}


def diagnose_session_tracks(tracks_data, pairs_data=None):
    """
    Executes Core DSP Diagnostics Engine for Session Tracks (UC-13):
    1. Downloads audio stems from MinIO in parallel.
    2. Computes True-Peak (4x oversampled), Clipping, Crest Factor, DC Offset, Sub-Rumble.
    3. Computes Stereo Correlation & Haas Fake Stereo for stereo files.
    4. Computes Multi-mic cross-correlation, polarity inversion, comb filtering for pairs.
    5. Calculates Mix Health Score (0-100) and actionable recommendations.

    Every source must be readable to publish a session score.
    """
    if pairs_data is None:
        pairs_data = []

    s3 = get_s3_client()
    downloaded = _download_s3_objects_parallel(
        s3, [item.get("originalStorageKey") for item in tracks_data]
    )
    return _diagnose_track_audio(tracks_data, pairs_data, downloaded)


def _diagnose_track_audio(tracks_data, pairs_data, downloaded):
    audio_map = {}
    raw_track_metrics = {}

    # 1. Decode & Compute Single Track Metrics (parallelizable across CPU cores)
    def analyze_single_track(item):
        track_id = item.get("id")
        file_name = item.get("fileName", "track.wav")
        storage_key = item.get("originalStorageKey")
        instrument_label = item.get("instrumentLabel") or item.get("detectedLabel") or "Other"

        error_message = f'Berkas audio "{file_name}" tidak dapat dibaca untuk diagnosis.'
        audio_bytes, download_error = downloaded.get(storage_key, (None, None))
        if audio_bytes is None:
            raise ValueError(error_message) from download_error

        try:
            with sf.SoundFile(io.BytesIO(audio_bytes)) as snd:
                sample_rate = snd.samplerate
                audio_data = snd.read(dtype='float32')
                channels = snd.channels
        except (RuntimeError, ValueError) as err:
            raise ValueError(error_message) from err
        if audio_data.size == 0:
            raise ValueError(error_message)

        sig_metrics = analyze_track_signals(audio_data, sample_rate, instrument_label=instrument_label)

        stereo_corr = 1.0
        fake_stereo_info = {"has_fake_stereo": False, "is_haas_effect": False, "haas_delay_ms": 0.0}
        if channels == 2 and audio_data.ndim == 2:
            left = audio_data[:, 0]
            right = audio_data[:, 1]
            stereo_corr = compute_stereo_correlation(left, right)
            fake_stereo_info = detect_fake_stereo(left, right, sample_rate)

        return track_id, {
            "audio": audio_data,
            "sr": sample_rate,
            "fileName": file_name,
            "channels": channels
        }, {
            "trackId": track_id,
            "fileName": file_name,
            "channels": channels,
            "phaseCorrelation": stereo_corr,
            "hasFakeStereo": fake_stereo_info.get("has_fake_stereo", False),
            "haasDelayMs": fake_stereo_info.get("haas_delay_ms", 0.0),
            "truePeakDbfs": sig_metrics["true_peak_dbfs"],
            "isClipping": sig_metrics["is_clipping"],
            "clampedEventCount": sig_metrics["clamped_event_count"],
            "crestFactor": sig_metrics["crest_factor_db"],
            "hasDcOffset": sig_metrics["has_dc_offset"],
            "dcOffsetPct": sig_metrics["dc_offset_pct"],
            "hasSubRumble": sig_metrics["has_sub_rumble"],
            "subEnergyRatio": sig_metrics["sub_energy_ratio"],
            "peakDbfs": sig_metrics["peak_dbfs"],
            "rmsDbfs": sig_metrics["rms_dbfs"]
        }

    if len(tracks_data) > 1 and S3_IO_WORKERS > 1:
        with ThreadPoolExecutor(max_workers=min(S3_IO_WORKERS, len(tracks_data))) as executor:
            analyzed = list(executor.map(analyze_single_track, tracks_data))
    else:
        analyzed = [analyze_single_track(item) for item in tracks_data]

    for track_id, audio_entry, metric_entry in analyzed:
        audio_map[track_id] = audio_entry
        raw_track_metrics[track_id] = metric_entry

    # 2. Compute Paired Track Metrics (Multi-mic, Snare Top/Btm, Kick In/Sub, Bass DI/Mic)
    pairs_diagnostics = []
    track_pair_associations = {}

    for pair in pairs_data:
        pair_id = pair.get("id")
        track_a_id = pair.get("trackAId")
        track_b_id = pair.get("trackBId")
        pair_type = pair.get("pairType", "MIC_PAIR")

        if track_a_id in audio_map and track_b_id in audio_map:
            item_a = audio_map[track_a_id]
            item_b = audio_map[track_b_id]

            pair_res = analyze_track_pair_phase(
                item_a["audio"],
                item_b["audio"],
                item_a["sr"],
                pair_type=pair_type
            )

            diag_entry = {
                "pairId": pair_id,
                "trackAId": track_a_id,
                "trackBId": track_b_id,
                "pairType": pair_type,
                "trackAName": item_a["fileName"],
                "trackBName": item_b["fileName"],
                "correlation": pair_res["correlation"],
                "peakCorrelation": pair_res["peak_correlation"],
                "hasPolarityInvert": pair_res["has_polarity_invert"],
                "delaySamples": pair_res["delay_samples"],
                "delayMs": pair_res["delay_ms"],
                "hasCombFiltering": pair_res["has_comb_filtering"]
            }
            pairs_diagnostics.append(diag_entry)

            # Associate to track B (secondary microphone) and track A
            track_pair_associations[track_b_id] = {
                "pairedTrackId": track_a_id,
                "pairedTrackName": item_a["fileName"],
                "has_polarity_invert": pair_res["has_polarity_invert"],
                "has_comb_filtering": pair_res["has_comb_filtering"],
                "delay_ms": pair_res["delay_ms"],
                "delay_samples": pair_res["delay_samples"]
            }
            track_pair_associations[track_a_id] = {
                "pairedTrackId": track_b_id,
                "pairedTrackName": item_b["fileName"],
                "has_polarity_invert": pair_res["has_polarity_invert"],
                "has_comb_filtering": pair_res["has_comb_filtering"],
                "delay_ms": -pair_res["delay_ms"],
                "delay_samples": -pair_res["delay_samples"]
            }

    # 3. Compute Track Health & Recommendations
    tracks_diagnostics = []
    track_health_list = []

    for track_id, m in raw_track_metrics.items():
        pair_assoc = track_pair_associations.get(track_id)
        metric_eval = {
            "fileName": m["fileName"],
            "true_peak_dbfs": m["truePeakDbfs"],
            "is_clipping": m["isClipping"],
            "has_fake_stereo": m["hasFakeStereo"],
            "haas_delay_ms": m["haasDelayMs"],
            "crest_factor_db": m["crestFactor"],
            "has_dc_offset": m["hasDcOffset"],
            "dc_offset_pct": m["dcOffsetPct"],
            "has_sub_rumble": m["hasSubRumble"],
            "sub_energy_ratio": m["subEnergyRatio"],
            "peak_dbfs": m.get("peakDbfs", -12.0)
        }

        health_res = calculate_track_health(metric_eval, pair_assoc)
        track_health_list.append(health_res)

        tracks_diagnostics.append({
            "trackId": track_id,
            "fileName": m["fileName"],
            "phaseCorrelation": m["phaseCorrelation"],
            "hasPolarityInvert": health_res["has_polarity_invert"],
            "hasCombFiltering": health_res["has_comb_filtering"],
            "hasFakeStereo": health_res["has_fake_stereo"],
            "truePeakDbfs": m["truePeakDbfs"],
            "hasClipping": health_res["has_clipping"],
            "crestFactor": m["crestFactor"],
            "hasDcOffset": health_res["has_dc_offset"],
            "hasSubRumble": health_res["has_sub_rumble"],
            "healthStatus": health_res["health_status"],
            "rawMetrics": {
                "channels": m["channels"],
                "peakDbfs": m.get("peakDbfs"),
                "rmsDbfs": m.get("rmsDbfs"),
                "clampedEventCount": m["clampedEventCount"],
                "dcOffsetPct": m["dcOffsetPct"],
                "subEnergyRatio": m["subEnergyRatio"],
                "haasDelayMs": m["haasDelayMs"],
                "pairDelayMs": pair_assoc.get("delay_ms") if pair_assoc else None
            },
            "recommendations": health_res["recommendations"]
        })

    # 4. Calculate Aggregate Mix Health Score
    session_health = calculate_session_health(track_health_list, pairs_diagnostics)

    return {
        "sessionHealth": session_health,
        "tracksDiagnostics": tracks_diagnostics,
        "pairsDiagnostics": pairs_diagnostics
    }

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
    s3 = get_s3_client()
    pairs_data = pairs_data or []
    custom_settings = custom_settings or {}
    repair_directory = f"sessions/{session_id}/repaired"
    if repair_job_id:
        repair_directory = f"{repair_directory}/{repair_job_id}"

    # 1. Download and decode all tracks into memory cache in parallel
    valid_items = [item for item in tracks_data if item.get("originalStorageKey")]
    downloaded = _download_s3_objects_parallel(
        s3, [item.get("originalStorageKey") for item in valid_items]
    )
    source_diagnostics = {}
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
    diagnostics = _diagnose_track_audio(masters_to_diagnose, pairs_data, encoded_masters)
    diagnostics["sessionHealth"]["estimated_tokens"] = 0
    diagnostics["sessionHealth"]["status"] = diagnostics["sessionHealth"]["session_rating"]
    track_health = {item["trackId"]: item["healthStatus"] for item in diagnostics["tracksDiagnostics"]}
    for track in tracks_repaired:
        track["newHealthStatus"] = track_health[track["trackId"]]

    _upload_s3_objects_parallel(s3, upload_items)

    return {
        **diagnostics,
        "tracksRepaired": tracks_repaired
    }

_WORKBENCH_STEM_LABELS = {
    "vocals": "Vocals",
    "drums": "Drums",
    "bass": "Bass",
    "other": "Other",
}


def _update_workbench_redis_progress(redis_key, progress, step_message, status="PROCESSING"):
    """Update workbench job progress JSON (or hash) in Redis if redisKey is provided."""
    if not redis_key:
        return
    try:
        client = _get_redis_client()
        existing_raw = client.get(redis_key)
        if existing_raw:
            payload = json.loads(existing_raw)
            if isinstance(payload, dict):
                payload["status"] = status
                payload["progress"] = progress
                payload["stepMessage"] = step_message
                client.set(redis_key, json.dumps(payload), ex=86400)
                return
        client.set(
            redis_key,
            json.dumps({
                "status": status,
                "progress": progress,
                "stepMessage": step_message,
            }),
            ex=86400,
        )
    except redis.exceptions.ResponseError:
        try:
            client = _get_redis_client()
            client.hset(
                redis_key,
                mapping={
                    "status": str(status),
                    "progress": str(progress),
                    "stepMessage": str(step_message),
                },
            )
        except Exception as err:
            sys.stderr.write(f"Warning: Redis hash progress update failed: {err}\n")
    except Exception as err:
        sys.stderr.write(f"Warning: Redis progress update failed: {err}\n")


def separate_workbench_audio(payload):
    """Download mix audio from S3, separate into 4 zero-aligned stems, and upload stems to S3 in parallel."""
    s3 = get_s3_client()
    job_id = payload.get("jobId") or uuid.uuid4().hex
    user_id = payload.get("userId") or "anonymous"
    file_name = payload.get("fileName") or "audio.wav"
    source_key = payload["sourceStorageKey"]
    redis_key = payload.get("redisKey")
    use_fast = payload.get("useFastFallback")

    s3_obj = s3.get_object(Bucket=S3_BUCKET, Key=source_key)
    audio_bytes = s3_obj["Body"].read()

    def on_progress(pct, msg):
        _update_workbench_redis_progress(redis_key, pct, msg)

    with _SEPARATION_LOCK:
        result = separate_audio_stems(
            audio_bytes,
            file_name,
            use_fast_fallback=use_fast,
            progress_callback=on_progress,
        )

    _update_workbench_redis_progress(redis_key, 80, "Uploading to S3")
    upload_items = []
    stems_meta = []
    previews_map = result.get("previews") or {}
    stem_ext = result.get("ext") or ".flac"
    stem_mime = result.get("mime") or "audio/flac"

    for name in STEM_ORDER:
        stem_key = f"workbench/{user_id}/{job_id}/stems/{name}{stem_ext}"
        upload_items.append((stem_key, result["stems"][name], stem_mime))

        preview_key = None
        preview_bytes = previews_map.get(name)
        if preview_bytes:
            preview_key = f"workbench/{user_id}/{job_id}/preview/{name}.mp3"
            upload_items.append((preview_key, preview_bytes, "audio/mpeg"))

        stems_meta.append({
            "name": name,
            "label": _WORKBENCH_STEM_LABELS.get(name, name.title()),
            "storageKey": stem_key,
            "previewStorageKey": preview_key,
            "durationSec": result["duration_sec"],
        })

    _upload_s3_objects_parallel(s3, upload_items)

    return {
        "status": "COMPLETED",
        "durationSec": result["duration_sec"],
        "stems": stems_meta,
    }


def split_workbench_audio(payload):
    """Download source audio from S3 once, slice confirmed regions into 24-bit FLACs + MP3 previews, and upload in parallel."""
    s3 = get_s3_client()
    split_id = payload.get("splitId") or uuid.uuid4().hex
    user_id = payload.get("userId") or "anonymous"
    source_key = payload["sourceStorageKey"]
    file_name = payload.get("fileName") or os.path.basename(source_key) or "audio.wav"
    regions = payload.get("regions") or []
    fade_ms = float(payload.get("fadeMs", 15.0))

    raw_bytes = s3.get_object(Bucket=S3_BUCKET, Key=source_key)["Body"].read()
    audio_data, sr = decode_audio_preserving_channels(raw_bytes, file_name)
    duration_sec = round(float(len(audio_data) / sr), 6)

    split_assets = split_audio_by_regions(
        audio_data,
        sr,
        regions,
        fade_ms=fade_ms,
        output_format="flac24",
        preserve_channels=True,
    )

    upload_items = []
    assets_meta = []
    for idx, asset in enumerate(split_assets, start=1):
        storage_key = f"workbench/{user_id}/split-{split_id}/{idx:03d}_{asset['file_name']}"
        master_bytes = asset.get("audio_bytes") or asset["wav_bytes"]
        upload_items.append((storage_key, master_bytes, "audio/flac"))

        preview_key = None
        preview_bytes = encode_preview_mp3_bytes(
            asset.get("trimmed_audio"),
            asset.get("sample_rate", sr),
            bitrate_kbps=192,
            best_effort=True,
        )
        if preview_bytes:
            preview_key = f"workbench/{user_id}/split-{split_id}/preview/{idx:03d}_{asset['name']}.mp3"
            upload_items.append((preview_key, preview_bytes, "audio/mpeg"))

        assets_meta.append({
            "name": asset["name"],
            "fileName": asset["file_name"],
            "storageKey": storage_key,
            "previewStorageKey": preview_key,
            "durationSec": asset["duration_sec"],
        })

    _upload_s3_objects_parallel(s3, upload_items)

    return {
        "splitId": split_id,
        "durationSec": duration_sec,
        "assets": assets_meta,
    }


def export_workbench_audio(payload):
    """Fetch S3 audio objects in parallel, transcode to targetFormat, and write to outputPath."""
    s3 = get_s3_client()
    items = payload.get("items", [])
    if not items:
        raise ValueError("Daftar berkas ekspor tidak boleh kosong")

    downloaded = _download_s3_objects_parallel(
        s3, [item["sourceStorageKey"] for item in items]
    )

    def process_export_item(item):
        source_key = item["sourceStorageKey"]
        output_path = item["outputPath"]
        target_format = item.get("targetFormat", "wav24")
        bitrate_kbps = item.get("bitrateKbps")
        file_name = item.get("fileName") or os.path.basename(source_key) or "audio.wav"

        raw_bytes, dl_err = downloaded.get(source_key, (None, KeyError(source_key)))
        if dl_err is not None:
            raise dl_err

        result = transcode_audio_bytes(
            raw_bytes,
            target_format=target_format,
            bitrate_kbps=bitrate_kbps,
            file_name=file_name,
            preserve_channels=True,
        )

        os.makedirs(os.path.dirname(output_path), exist_ok=True)
        with open(output_path, "wb") as f:
            f.write(result["bytes"])

        return {
            "name": item.get("name"),
            "outputPath": output_path,
            "ext": result["ext"],
            "mime": result["mime"],
            "format": result["format"],
            "sizeBytes": len(result["bytes"]),
        }

    if len(items) > 1 and S3_IO_WORKERS > 1:
        with ThreadPoolExecutor(max_workers=min(S3_IO_WORKERS, len(items))) as executor:
            exported = list(executor.map(process_export_item, items))
    else:
        exported = [process_export_item(item) for item in items]

    return {"items": exported}


def generate_session_previews(payload):
    """Generate lightweight MP3 192 kbps preview proxies for Studio raw tracks and upload to S3."""
    s3 = get_s3_client()
    session_id = payload.get("sessionId") or "session"
    tracks_data = payload.get("tracks") or []
    valid_items = [item for item in tracks_data if item.get("originalStorageKey") and item.get("id")]
    if not valid_items:
        return {"previews": []}

    downloaded = _download_s3_objects_parallel(
        s3, [item["originalStorageKey"] for item in valid_items]
    )

    upload_items = []
    previews_meta = []

    def encode_one(item):
        track_id = item["id"]
        file_name = item.get("fileName") or f"track_{track_id}.wav"
        storage_key = item["originalStorageKey"]
        raw_bytes, dl_err = downloaded.get(storage_key, (None, KeyError(storage_key)))
        if dl_err is not None or not raw_bytes:
            return track_id, None, None
        try:
            audio_data, sr = decode_audio_preserving_channels(raw_bytes, file_name)
            mp3_bytes = encode_preview_mp3_bytes(audio_data, sr, bitrate_kbps=192, best_effort=True)
            if not mp3_bytes:
                return track_id, None, None
            preview_key = f"sessions/{session_id}/preview/raw_{track_id}.mp3"
            return track_id, preview_key, mp3_bytes
        except Exception as err:
            sys.stderr.write(f"Warning: preview generation skipped for track {track_id}: {err}\n")
            return track_id, None, None

    if len(valid_items) > 1 and S3_IO_WORKERS > 1:
        with ThreadPoolExecutor(max_workers=min(S3_IO_WORKERS, len(valid_items))) as executor:
            encoded = list(executor.map(encode_one, valid_items))
    else:
        encoded = [encode_one(item) for item in valid_items]

    for track_id, preview_key, mp3_bytes in encoded:
        if preview_key and mp3_bytes:
            upload_items.append((preview_key, mp3_bytes, "audio/mpeg"))
        previews_meta.append({
            "trackId": track_id,
            "rawPreviewKey": preview_key,
        })

    _upload_s3_objects_parallel(s3, upload_items)
    return {"previews": previews_meta}


def sanitize_floats(obj):
    if isinstance(obj, bool):
        return obj
    elif isinstance(obj, (float, np.floating)):
        val = float(obj)
        if np.isnan(val) or np.isinf(val):
            return 0.0
        return val
    elif isinstance(obj, (int, np.integer)):
        return int(obj)
    elif isinstance(obj, dict):
        return {k: sanitize_floats(v) for k, v in obj.items()}
    elif isinstance(obj, list):
        return [sanitize_floats(v) for v in obj]
    return obj


def dispatch_worker_mode(mode, payload):
    """Execute a worker operation by CLI mode name and return JSON-safe output."""
    if mode == "--classify-stdin":
        output = classify_session_tracks(payload.get("tracks", []))
    elif mode == "--verify-integrity-stdin":
        output = inspect_session_integrity(payload["tracks"])
    elif mode == "--diagnose-stdin":
        output = diagnose_session_tracks(payload.get("tracks", []), payload.get("pairs", []))
    elif mode == "--repair-stdin":
        output = repair_session_tracks(
            session_id=payload.get("sessionId", "session"),
            tracks_data=payload.get("tracks", []),
            pairs_data=payload.get("pairs", []),
            repair_mode=payload.get("repairMode", "AUTO"),
            custom_settings=payload.get("customSettings", {}),
            repair_job_id=payload.get("repairJobId"),
            refresh_source_diagnostics=payload.get("refreshSourceDiagnostics", False),
        )
    elif mode == "--separate-stdin":
        output = separate_workbench_audio(payload)
    elif mode == "--split-stdin":
        output = split_workbench_audio(payload)
    elif mode == "--export-stdin":
        output = export_workbench_audio(payload)
    elif mode == "--preview-stdin":
        output = generate_session_previews(payload)
    else:
        raise ValueError(f"Unsupported worker mode: {mode}")
    return sanitize_floats(output)


def _get_daemon_health():
    try:
        from .workbench import stem_separator as _sep_mod
        from .ai import huggingface_client as _hf_mod
    except (ImportError, ValueError):
        from workbench import stem_separator as _sep_mod
        from ai import huggingface_client as _hf_mod

    return {
        "models": {
            "demucsLoaded": _sep_mod._DEMUCS_MODEL is not None,
            "astLoaded": _hf_mod._LOCAL_PIPELINE is not None,
        }
    }


if __name__ == "__main__":
    if "--test" in sys.argv or "--test-connection" in sys.argv:
        success = test_connections()
        sys.exit(0 if success else 1)

    elif "--serve" in sys.argv:
        _DAEMON_MODE = True
        try:
            from .daemon import run_daemon_server
        except (ImportError, ValueError):
            from daemon import run_daemon_server

        run_daemon_server(dispatch_worker_mode, health_fn=_get_daemon_health)
        sys.exit(0)

    elif "--classify-stdin" in sys.argv:
        input_data = sys.stdin.read()
        payload = json.loads(input_data)
        print(json.dumps(dispatch_worker_mode("--classify-stdin", payload)))
        sys.exit(0)

    elif "--diagnose-stdin" in sys.argv:
        input_data = sys.stdin.read()
        payload = json.loads(input_data)
        print(json.dumps(dispatch_worker_mode("--diagnose-stdin", payload)))
        sys.exit(0)

    elif "--verify-integrity-stdin" in sys.argv:
        payload = json.load(sys.stdin)
        print(json.dumps(dispatch_worker_mode("--verify-integrity-stdin", payload)))
        sys.exit(0)

    elif "--repair-stdin" in sys.argv:
        input_data = sys.stdin.read()
        payload = json.loads(input_data)
        print(json.dumps(dispatch_worker_mode("--repair-stdin", payload)))
        sys.exit(0)

    elif "--separate-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--separate-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    elif "--split-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--split-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    elif "--export-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--export-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    elif "--preview-stdin" in sys.argv:
        try:
            input_data = sys.stdin.read()
            payload = json.loads(input_data)
            print(json.dumps(dispatch_worker_mode("--preview-stdin", payload)))
            sys.exit(0)
        except Exception as err:
            sys.stderr.write(f"{err}\n")
            sys.exit(1)

    else:
        print("[Polaris Audio Worker] Background worker ready.")
        test_connections()

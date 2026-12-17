import io
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from shutil import copyfileobj
from tempfile import TemporaryFile

import numpy as np
import soundfile as sf

if "." in __package__:
    from ..dsp.health_score import calculate_session_health, calculate_track_health
    from ..dsp.phase_analyzer import (
        analyze_track_pair_phase,
        compute_stereo_correlation,
        detect_fake_stereo,
    )
    from ..dsp.signal_metrics import analyze_track_signals
else:
    from dsp.health_score import calculate_session_health, calculate_track_health
    from dsp.phase_analyzer import (
        analyze_track_pair_phase,
        compute_stereo_correlation,
        detect_fake_stereo,
    )
    from dsp.signal_metrics import analyze_track_signals

from . import storage


def inspect_session_integrity(tracks):
    """Read original stem formats and detect digital silence with bounded decoding memory."""
    s3 = storage.get_s3_client()
    bit_depth_by_subtype = {
        "PCM_S8": 8, "PCM_U8": 8, "PCM_16": 16, "PCM_24": 24, "PCM_32": 32,
        "FLOAT": 32, "DOUBLE": 64,
    }

    # Read one object's audio header and scan it in blocks for a non-silent sample.
    def inspect_track(track):
        with TemporaryFile() as source:
            with closing(s3.get_object(Bucket=storage.S3_BUCKET, Key=track["originalStorageKey"])["Body"]) as body:
                copyfileobj(body, source, length=1024 * 1024)
            source.seek(0)
            try:
                with sf.SoundFile(source) as audio:
                    if audio.frames <= 0:
                        raise ValueError("Audio tidak memiliki sampel")
                    audible = False
                    # Scan the full file so a valid stem with leading silence is still recognized.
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

    with ThreadPoolExecutor(max_workers=min(storage.S3_IO_WORKERS, max(1, len(tracks)))) as executor:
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
    # Treat a session without pair data as a scan of individual stems.
    if pairs_data is None:
        pairs_data = []

    s3 = storage.get_s3_client()
    downloaded = storage.download_objects_parallel(
        s3, [item.get("originalStorageKey") for item in tracks_data]
    )
    return _diagnose_track_audio(tracks_data, pairs_data, downloaded)


# Combine individual stem metrics, pair analysis, and the session health score.
def _diagnose_track_audio(tracks_data, pairs_data, downloaded):
    audio_map = {}
    raw_track_metrics = {}

    # 1. Decode & Compute Single Track Metrics (parallelizable across CPU cores)
    # Decode one stem and gather the metrics used to calculate its health.
    def analyze_single_track(item):
        track_id = item.get("id")
        file_name = item.get("fileName", "track.wav")
        storage_key = item.get("originalStorageKey")
        instrument_label = item.get("instrumentLabel") or item.get("detectedLabel") or "Other"

        error_message = f'Berkas audio "{file_name}" tidak dapat dibaca untuk diagnosis.'
        audio_bytes, download_error = downloaded.get(storage_key, (None, None))
        # Reject an unreadable stem before computing a session score.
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
        # Only stereo tracks have a left and right channel to compare.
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

    if len(tracks_data) > 1 and storage.S3_IO_WORKERS > 1:
        with ThreadPoolExecutor(max_workers=min(storage.S3_IO_WORKERS, len(tracks_data))) as executor:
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

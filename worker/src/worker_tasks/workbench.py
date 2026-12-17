import json
import os
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor

import redis

if "." in __package__:
    from ..workbench.audio_exporter import encode_preview_mp3_bytes, transcode_audio_bytes
    from ..workbench.silence_trimmer import decode_audio_preserving_channels, split_audio_by_regions
    from ..workbench.stem_separator import STEM_ORDER, separate_audio_stems
else:
    from workbench.audio_exporter import encode_preview_mp3_bytes, transcode_audio_bytes
    from workbench.silence_trimmer import decode_audio_preserving_channels, split_audio_by_regions
    from workbench.stem_separator import STEM_ORDER, separate_audio_stems

from . import storage


_SEPARATION_LOCK = threading.Lock()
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
        client = storage.get_redis_client()
        # Keep the API's owner and source metadata when updating progress.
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
            client = storage.get_redis_client()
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
    s3 = storage.get_s3_client()
    job_id = payload.get("jobId") or uuid.uuid4().hex
    user_id = payload.get("userId") or "anonymous"
    file_name = payload.get("fileName") or "audio.wav"
    source_key = payload["sourceStorageKey"]
    redis_key = payload.get("redisKey")
    use_fast = payload.get("useFastFallback")

    s3_obj = s3.get_object(Bucket=storage.S3_BUCKET, Key=source_key)
    audio_bytes = s3_obj["Body"].read()

    # Write separator progress under the job's Workbench Redis key.
    def on_progress(pct, msg):
        _update_workbench_redis_progress(redis_key, pct, msg)

    # Allow only one thread at a time to use the separation engine.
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

    storage.upload_objects_parallel(s3, upload_items)

    return {
        "status": "COMPLETED",
        "durationSec": result["duration_sec"],
        "stems": stems_meta,
    }


def split_workbench_audio(payload):
    """Download source audio from S3 once, slice confirmed regions into 24-bit FLACs + MP3 previews, and upload in parallel."""
    s3 = storage.get_s3_client()
    split_id = payload.get("splitId") or uuid.uuid4().hex
    user_id = payload.get("userId") or "anonymous"
    source_key = payload["sourceStorageKey"]
    file_name = payload.get("fileName") or os.path.basename(source_key) or "audio.wav"
    regions = payload.get("regions") or []
    fade_ms = float(payload.get("fadeMs", 15.0))

    # Read the source once and use that decoded audio for all requested regions.
    raw_bytes = s3.get_object(Bucket=storage.S3_BUCKET, Key=source_key)["Body"].read()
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

    storage.upload_objects_parallel(s3, upload_items)

    return {
        "splitId": split_id,
        "durationSec": duration_sec,
        "assets": assets_meta,
    }


def export_workbench_audio(payload):
    """Fetch S3 audio objects in parallel, transcode to targetFormat, and write to outputPath."""
    s3 = storage.get_s3_client()
    items = payload.get("items", [])
    if not items:
        raise ValueError("Daftar berkas ekspor tidak boleh kosong")

    downloaded = storage.download_objects_parallel(
        s3, [item["sourceStorageKey"] for item in items]
    )

    # Transcode one stored item and return metadata for the generated file.
    def process_export_item(item):
        source_key = item["sourceStorageKey"]
        output_path = item["outputPath"]
        target_format = item.get("targetFormat", "wav24")
        bitrate_kbps = item.get("bitrateKbps")
        file_name = item.get("fileName") or os.path.basename(source_key) or "audio.wav"

        raw_bytes, dl_err = downloaded.get(source_key, (None, KeyError(source_key)))
        if dl_err is not None:
            raise dl_err

        # Use the requested encoding while preserving the source channel count.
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

    if len(items) > 1 and storage.S3_IO_WORKERS > 1:
        with ThreadPoolExecutor(max_workers=min(storage.S3_IO_WORKERS, len(items))) as executor:
            exported = list(executor.map(process_export_item, items))
    else:
        exported = [process_export_item(item) for item in items]

    return {"items": exported}

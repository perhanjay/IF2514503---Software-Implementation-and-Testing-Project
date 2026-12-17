import sys
from concurrent.futures import ThreadPoolExecutor

if "." in __package__:
    from ..workbench.audio_exporter import encode_preview_mp3_bytes
    from ..workbench.silence_trimmer import decode_audio_preserving_channels
else:
    from workbench.audio_exporter import encode_preview_mp3_bytes
    from workbench.silence_trimmer import decode_audio_preserving_channels

from . import storage


def generate_session_previews(payload):
    """Generate lightweight MP3 192 kbps preview proxies for Studio raw tracks and upload to S3."""
    s3 = storage.get_s3_client()
    session_id = payload.get("sessionId") or "session"
    tracks_data = payload.get("tracks") or []
    valid_items = [item for item in tracks_data if item.get("originalStorageKey") and item.get("id")]
    if not valid_items:
        return {"previews": []}

    downloaded = storage.download_objects_parallel(
        s3, [item["originalStorageKey"] for item in valid_items]
    )

    upload_items = []
    previews_meta = []

    # Encode one original stem and return its preview key and MP3 bytes.
    def encode_one(item):
        track_id = item["id"]
        file_name = item.get("fileName") or f"track_{track_id}.wav"
        storage_key = item["originalStorageKey"]
        raw_bytes, dl_err = downloaded.get(storage_key, (None, KeyError(storage_key)))
        # One missing original should not stop preview generation for the other tracks.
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

    if len(valid_items) > 1 and storage.S3_IO_WORKERS > 1:
        with ThreadPoolExecutor(max_workers=min(storage.S3_IO_WORKERS, len(valid_items))) as executor:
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

    storage.upload_objects_parallel(s3, upload_items)
    return {"previews": previews_meta}

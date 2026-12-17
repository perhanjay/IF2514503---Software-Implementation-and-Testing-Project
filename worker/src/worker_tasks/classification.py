import io
import sys
import threading

import soundfile as sf

if "." in __package__:
    from ..ai.instrument_classifier import classify_track
    from ..ai.pairing_detector import detect_track_pairs
else:
    from ai.instrument_classifier import classify_track
    from ai.pairing_detector import detect_track_pairs

from . import storage


_CLASSIFY_LOCK = threading.Lock()


def classify_session_tracks(tracks_data):
    """
    Processes audio stems for a session (UC-12):
    1. Fetches audio from MinIO S3 bucket in parallel.
    2. Runs Mel-Spectrogram & Audio Instrument Classifier.
    3. Runs Pairing Detector to find multi-mic pairs.
    """
    s3 = storage.get_s3_client()
    valid_items = [item for item in tracks_data if item.get("originalStorageKey")]
    downloaded = storage.download_objects_parallel(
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

import os
import threading
from concurrent.futures import ThreadPoolExecutor

import boto3
import redis
from botocore.config import Config as BotoConfig
from dotenv import load_dotenv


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


def enable_daemon_mode():
    """Reuse S3 and Redis clients across requests in the daemon process."""
    global _DAEMON_MODE
    _DAEMON_MODE = True


# Return an S3 client, reusing a single client when the worker runs as a daemon.
def get_s3_client():
    if _DAEMON_MODE:
        global _DAEMON_S3_CLIENT
        if _DAEMON_S3_CLIENT is None:
            # Serialize the first client initialization across daemon threads.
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


# Return a Redis client backed by a shared pool in daemon mode.
def get_redis_client():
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


def download_objects_parallel(s3, keys, max_workers=S3_IO_WORKERS):
    """Fetch unique S3 object keys in parallel while preserving per-key error isolation."""
    # Fetch each object once and preserve the order of its first request.
    unique_keys = list(dict.fromkeys(k for k in keys if k))
    if not unique_keys:
        return {}

    # Read an S3 object and capture errors alongside its key.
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


def upload_objects_parallel(s3, upload_items, max_workers=S3_IO_WORKERS):
    """Upload (key, body_bytes, content_type) tuples to S3 in parallel."""
    if not upload_items:
        return

    # Upload one audio object and set its content type.
    def put_one(item):
        key, body_bytes, content_type = item
        s3.put_object(
            Bucket=S3_BUCKET,
            Key=key,
            Body=body_bytes,
            ContentType=content_type,
        )

    # Use the direct upload path when another thread would provide no benefit.
    if len(upload_items) == 1 or max_workers <= 1:
        for item in upload_items:
            put_one(item)
        return

    with ThreadPoolExecutor(max_workers=min(max_workers, len(upload_items))) as executor:
        list(executor.map(put_one, upload_items))


# Check whether the local worker can reach Redis and object storage.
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

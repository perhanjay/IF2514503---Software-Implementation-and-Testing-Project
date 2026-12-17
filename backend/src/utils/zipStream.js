import { PassThrough } from 'stream';
import { ZipArchive } from 'archiver';

/**
 * Convert an AWS SDK v3 S3 GetObjectCommand Body (Readable stream, Uint8Array, or mock)
 * into a source acceptable by archiver.append().
 */
export async function s3BodyToArchiveSource(body) {
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof body.pipe === 'function') {
    return body;
  }
  if (typeof body.transformToByteArray === 'function') {
    const arr = await body.transformToByteArray();
    return Buffer.from(arr);
  }
  return Buffer.alloc(0);
}

/**
 * Create a streaming PKZIP archive PassThrough stream from lazy or eager entries.
 * Each item can be `{ name, source }` or `{ name, loadSource: async () => Buffer | Readable }`.
 */
export function createStreamingZip(entries, { level = 1, onCleanup = null } = {}) {
  const output = new PassThrough();
  const archive = new ZipArchive({ zlib: { level } });
  let cleanedUp = false;

  /** Run the archive cleanup at most once. */
  const runCleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (typeof onCleanup === 'function') {
      try {
        await onCleanup();
      } catch {
        // best-effort cleanup
      }
    }
  };

  output.on('close', () => {
    void runCleanup();
  });
  output.on('end', () => {
    void runCleanup();
  });
  output.on('error', () => {
    try {
      archive.abort();
    } catch {
      // ignore
    }
    void runCleanup();
  });

  archive.on('warning', (err) => {
    // Treat serious archiver warnings as failures of the download.
    if (err?.code !== 'ENOENT') {
      output.destroy(err);
    }
  });
  archive.on('error', (err) => {
    // Forward archive errors to the output stream.
    output.destroy(err);
  });

  archive.pipe(output);

  (async () => {
    try {
      for (const entry of entries) {
        if (output.destroyed) break;
        // Load each audio source only when the archive is ready to append it.
        const source = typeof entry.loadSource === 'function'
          ? await entry.loadSource()
          : entry.source;
        if (output.destroyed) {
          if (source && typeof source.destroy === 'function') {
            source.destroy();
          }
          break;
        }
        await new Promise((resolve, reject) => {
          /** Resolve once the archiver has consumed the entry. */
          const onEntry = () => {
            archive.off('error', onErr);
            resolve();
          };
          /** Reject the pending archive entry when its source or archiving fails. */
          const onErr = (err) => {
            archive.off('entry', onEntry);
            reject(err);
          };
          archive.once('entry', onEntry);
          archive.once('error', onErr);
          archive.append(source, { name: entry.name });
        });
      }
      if (!output.destroyed) {
        await archive.finalize();
      }
    } catch (err) {
      output.destroy(err);
    }
  })();

  return output;
}

/**
 * Collect a streaming ZIP into a single Buffer for non-streaming callers/tests.
 */
export function collectZipBuffer(entries, options = {}) {
  return new Promise((resolve, reject) => {
    const stream = createStreamingZip(entries, options);
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/**
 * Pipe a Readable/ZIP stream into an Express HTTP response with abort safety.
 */
export function pipeZipStreamToResponse(stream, res) {
  return new Promise((resolve, reject) => {
    let settled = false;

    /** Handle a response that closed before the ZIP finished sending. */
    const onClose = () => {
      if (!res.writableEnded && typeof stream.destroy === 'function') {
        stream.destroy();
      }
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    /** Complete the ZIP response when its output stream finishes. */
    const onFinish = () => {
      res.off('close', onClose);
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    /** Handle a ZIP stream error while the response is open. */
    const onError = (err) => {
      res.off('close', onClose);
      res.off('finish', onFinish);
      if (!settled) {
        settled = true;
        // Return a JSON error only before bytes have started streaming to the client.
        if (!res.headersSent) {
          if (typeof res.removeHeader === 'function') {
            res.removeHeader('Content-Type');
            res.removeHeader('Content-Disposition');
          }
          reject(err);
        } else {
          res.destroy(err);
          resolve();
        }
      }
    };

    res.once('close', onClose);
    res.once('finish', onFinish);
    stream.once('error', onError);
    stream.pipe(res);
  });
}

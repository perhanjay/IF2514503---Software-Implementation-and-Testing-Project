import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchService } from '../src/services/workbenchService.js';

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

describe('Workbench upload validation white-box branches', () => {
  it('rejects oversized file metadata and oversized buffers before storage or billing', async () => {
    const oversizedFiles = [
      {
        originalname: 'oversized-by-size.wav',
        size: MAX_FILE_SIZE_BYTES + 1,
        buffer: Buffer.from('x')
      },
      {
        originalname: 'oversized-by-buffer.wav',
        size: 1,
        buffer: { length: MAX_FILE_SIZE_BYTES + 1 }
      }
    ];

    for (const file of oversizedFiles) {
      await assert.rejects(
        WorkbenchService.startSeparation('whitebox-user', file),
        (err) =>
          err.statusCode === 400 &&
          /Ukuran berkas melebihi batas maksimal 100 MB/.test(err.message)
      );
    }
  });
});

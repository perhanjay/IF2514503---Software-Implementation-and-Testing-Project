import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchService } from '../src/services/workbenchService.js';
import { WalletService } from '../src/services/walletService.js';

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

function makeMiniWavBuffer() {
  const buf = Buffer.alloc(44 + 4800);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + 4800, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(48000, 24);
  buf.writeUInt32LE(96000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(4800, 40);
  return buf;
}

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

  it('supports disk-backed Multer files (path without buffer) and rejects empty temp files', async () => {
    const emptyPath = path.join(os.tmpdir(), `wb-empty-${Date.now()}.wav`);
    const validPath = path.join(os.tmpdir(), `wb-valid-${Date.now()}.wav`);
    await fs.writeFile(emptyPath, Buffer.alloc(0));
    await fs.writeFile(validPath, makeMiniWavBuffer());

    const origCheck = WalletService.ensureSufficientBalance;
    WalletService.ensureSufficientBalance = async () => {
      const err = new Error('Saldo token tidak mencukupi');
      err.statusCode = 402;
      throw err;
    };

    try {
      await assert.rejects(
        WorkbenchService.startSeparation('whitebox-user', {
          originalname: 'empty.wav',
          mimetype: 'audio/wav',
          size: 0,
          path: emptyPath
        }),
        (err) => err.statusCode === 400
      );

      await assert.rejects(
        WorkbenchService.startSeparation('whitebox-user', {
          originalname: 'valid.wav',
          mimetype: 'audio/wav',
          size: 4844,
          path: validPath
        }),
        (err) => err.statusCode === 402
      );
    } finally {
      WalletService.ensureSufficientBalance = origCheck;
      await fs.unlink(emptyPath).catch(() => {});
      await fs.unlink(validPath).catch(() => {});
    }
  });

  it('cleans temporary uploaded files when HTTP /api/v1/workbench/separate fails validation or billing', async () => {
    const request = (await import('supertest')).default;
    const jwt = (await import('jsonwebtoken')).default;
    const { default: app } = await import('../src/app.js');
    const { default: prisma } = await import('../src/config/prisma.js');
    const { getJwtSecret } = await import('../src/config/jwt.js');
    const { UPLOAD_TEMP_DIR } = await import('../src/middlewares/upload.js');

    const beforeFiles = await fs.readdir(UPLOAD_TEMP_DIR).catch(() => []);
    const origFindUnique = prisma.user.findUnique;
    const origCheck = WalletService.ensureSufficientBalance;
    try {
      prisma.user.findUnique = async () => ({
        id: 'wb-http-1',
        email: 'wb@example.test',
        role: 'AUDIO_ENGINEER',
        status: 'ACTIVE'
      });
      WalletService.ensureSufficientBalance = async () => {
        const err = new Error('Saldo tidak mencukupi');
        err.statusCode = 402;
        throw err;
      };
      const token = jwt.sign({ userId: 'wb-http-1', role: 'AUDIO_ENGINEER', authTime: Date.now() }, getJwtSecret());

      const res402 = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${token}`)
        .attach('audio', makeMiniWavBuffer(), 'test-sep.wav');
      assert.equal(res402.status, 402);

      const res400 = await request(app)
        .post('/api/v1/workbench/separate')
        .set('Authorization', `Bearer ${token}`)
        .attach('audio', Buffer.from('not-audio'), 'bad.txt');
      assert.equal(res400.status, 400);

      await new Promise((r) => setTimeout(r, 40));
      const afterFiles = await fs.readdir(UPLOAD_TEMP_DIR).catch(() => []);
      assert.equal(afterFiles.length, beforeFiles.length);
    } finally {
      prisma.user.findUnique = origFindUnique;
      WalletService.ensureSufficientBalance = origCheck;
    }
  });
});

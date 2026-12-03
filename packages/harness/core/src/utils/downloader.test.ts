/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: downloader.ts の Downloader（ストリーミングでファイルをディスクに保存する HTTP ダウンローダー）の単体テスト。
// 環境準備（envprep/gitBashPreparer.ts の Git Bash 取得など）や cli の skillUtils.ts から使われる。
// 安全なダウンロードの要点:
// 1. まず「<保存先>.part」に書き込み、完了・検証後に本来の名前へリネームする（途中で落ちても壊れたファイルが残らない）
// 2. Content-Length と実際の受信バイト数が合わなければ失敗として .part を削除する
// 3. Content-Length が無くても、実際に流れてきたバイト数で上限（maxSize）を強制する
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Downloader } from './downloader.js';

// 【補足】ログ出力をモックして、テスト中にログが出力されないようにする。
vi.mock('./runLogger.js', () => ({
  runLogger: {
    debug: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('Downloader', () => {
  let tmpDir: string;

  // 【補足】テストごとに一時ディレクトリを作り、終了後に削除する。vi.stubGlobal で差し替えたグローバル fetch も元に戻す。
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'envprep-download-test-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】グローバルの fetch を偽物に差し替え（vi.stubGlobal）、ネットワークに出ずに Response を返す。
  // 成功時は保存先に内容が書かれ、一時ファイル .part は残らないことを確認する。
  it('writes to .part and renames to destination on success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('hello', { headers: { 'content-length': '5' } })),
    );
    const destPath = path.join(tmpDir, 'download.bin');

    await new Downloader().download('https://example.test/file', destPath);

    expect(fs.readFileSync(destPath, 'utf8')).toBe('hello');
    expect(fs.existsSync(destPath + '.part')).toBe(false);
  });

  // 【補足】Content-Length（6）と実際の本文（5 バイト）が一致しない＝途中で切れたダウンロードとみなし、
  // 'Download incomplete' で失敗し、保存先も .part も残さないことを確認する。
  it('throws and removes .part when content-length does not match', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('hello', { headers: { 'content-length': '6' } })),
    );
    const destPath = path.join(tmpDir, 'download.bin');

    await expect(
      new Downloader().download('https://example.test/file', destPath),
    ).rejects.toThrow('Download incomplete');

    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(destPath + '.part')).toBe(false);
  });

  it('enforces a streaming hard cap even without a Content-Length header', async () => {
    // Body streams 300 bytes in chunks, but no content-length header is sent,
    // so the cap must be enforced on actual streamed bytes.
    // （日本語）本文は 300 バイトをチャンク（分割）で流すが、content-length ヘッダーは送らない。
    // そのため上限はヘッダーではなく、実際にストリームで受け取ったバイト数に対して適用されなければならない。
    // 【補足】ReadableStream（Web Streams API）で 100 バイト × 3 のチャンクを流す本文を作る。上限 150 を超えた時点で 'File too large' になる。
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(100));
        controller.enqueue(new Uint8Array(100));
        controller.enqueue(new Uint8Array(100));
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body)),
    );
    const destPath = path.join(tmpDir, 'download.bin');

    await expect(
      new Downloader({ maxSize: 150 }).download(
        'https://example.test/file',
        destPath,
      ),
    ).rejects.toThrow('File too large');

    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(destPath + '.part')).toBe(false);
  });
});

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TINY_PNG_BASE64 as PNG_BASE64,
  TINY_PNG_BYTES as PNG_BYTES,
} from '../test-utils/image.js';

// 【補足】このファイルの役割: generated-image.ts（画像生成モデルが返した画像を受け取り、検証・ダウンロード・保存する
// ユーティリティ。パッケージの index.ts から公開され、画像生成機能から使われる）の「境界」＝安全性のテスト。
// 外部（LLM プロバイダー）から来るデータは信用できないため、次を検証している:
//   - 本当に画像かどうか（先頭バイトのシグネチャ）を確認する
//   - ダウンロード時はリダイレクトを自前で 1 段ずつ処理し、各段で接続先を検査する
//   - プライベートネットワーク（127.0.0.1 など）への接続を拒否する（SSRF＝サーバー側リクエスト偽造の防止）
//   - サイズ上限（MAX_GENERATED_IMAGE_BYTES）を超える応答を拒否する
//   - 保存ファイル名のパストラバーサル（'../'）を無害化し、同名ファイルを上書きしない

// 【補足】vi.hoisted でモック関数を先に作る。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて
// import より前に実行されるため、通常の const で宣言した変数は参照できない。
// fetch.js は本物を読み込んだうえで unmanagedRequest（実際の HTTP 通信関数）だけを差し替える。
const mockRequest = vi.hoisted(() => vi.fn());

vi.mock('./fetch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fetch.js')>()),
  unmanagedRequest: mockRequest,
}));

// 【補足】モック登録後に動的 import（トップレベル await）で対象モジュールを読み込み、モックが確実に効くようにしている。
const {
  MAX_GENERATED_IMAGE_BYTES,
  decodeGeneratedImageBase64,
  downloadGeneratedImage,
  saveGeneratedImage,
} = await import('./generated-image.js');

describe('generated image boundaries', () => {
  let tempDir: string;

  beforeEach(async () => {
    mockRequest.mockReset();
    tempDir = await mkdtemp(join(tmpdir(), 'generated-image-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】'data:image/png;base64,...' 形式の data URL を正しくデコードし、画像でないバイト列は
  // 'unsupported or invalid format' で拒否すること。
  it('decodes a valid image data URL and rejects non-images', () => {
    expect(
      decodeGeneratedImageBase64(`data:image/png;base64,${PNG_BASE64}`),
    ).toEqual(PNG_BYTES);
    expect(() =>
      decodeGeneratedImageBase64(
        Buffer.from('not-an-image').toString('base64'),
      ),
    ).toThrow('unsupported or invalid format');
  });

  // 【補足】1 回目の応答で 302 リダイレクトを返し、2 回目で画像を返すモック。redirect: 'manual'（HTTP クライアントに
  // 自動追従させない）で 2 回リクエストし、2 回目がリダイレクト先 URL に向いていることを確認する。
  // 自動追従だと、公開アドレスから内部アドレスへ転送される攻撃を検査できないため。
  // 8.8.8.8 は「公開 IP アドレス」の例として使っている（実通信はモックなので発生しない）。
  it('downloads a public image with manual redirect handling', async () => {
    mockRequest
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://8.8.8.8/final.png' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(PNG_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );

    await expect(
      downloadGeneratedImage('https://8.8.8.8/start'),
    ).resolves.toEqual(PNG_BYTES);
    expect(mockRequest).toHaveBeenCalledTimes(2);
    expect(mockRequest).toHaveBeenNthCalledWith(
      2,
      new URL('https://8.8.8.8/final.png'),
      expect.objectContaining({ redirect: 'manual' }),
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });

  // 【補足】(1) ループバックアドレスはリクエストを送る前に拒否される（mockRequest が呼ばれない）。
  // (2) content-length ヘッダーが上限超過なら、本文を読む前にエラーにする。
  it('rejects private destinations and oversized responses', async () => {
    await expect(
      downloadGeneratedImage('http://127.0.0.1/image.png'),
    ).rejects.toThrow('private network');
    expect(mockRequest).not.toHaveBeenCalled();

    mockRequest.mockResolvedValueOnce(
      new Response(PNG_BYTES, {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(MAX_GENERATED_IMAGE_BYTES + 1),
        },
      }),
    );
    await expect(
      downloadGeneratedImage('https://8.8.8.8/image.png'),
    ).rejects.toThrow(`too large: ${MAX_GENERATED_IMAGE_BYTES + 1} bytes`);
  });

  // 【補足】'../../../unsafe name' のような名前でも出力ディレクトリ（vibe_images）の外に書かれず、
  // 'unsafe-name_<一意な接尾辞>.png' に無害化されること。同じ名前で 2 回保存しても別ファイルになり、
  // 先に保存した画像が上書きされないこと。
  it('sanitizes traversal names and never overwrites a same-name image', async () => {
    const first = await saveGeneratedImage(
      tempDir,
      'vibe_images',
      '../../../unsafe name',
      PNG_BYTES,
    );
    const second = await saveGeneratedImage(
      tempDir,
      'vibe_images',
      '../../../unsafe name',
      PNG_BYTES,
    );
    const outputDir = join(tempDir, 'vibe_images');

    expect(relative(outputDir, first)).toMatch(/^unsafe-name_.*\.png$/);
    expect(relative(outputDir, first)).not.toContain('..');
    expect(dirname(first)).toBe(outputDir);
    expect(second).not.toBe(first);
    await expect(readFile(first)).resolves.toEqual(PNG_BYTES);
    await expect(readFile(second)).resolves.toEqual(PNG_BYTES);
  });
});

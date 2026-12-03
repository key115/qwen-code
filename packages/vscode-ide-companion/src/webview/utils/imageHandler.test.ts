/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  normalizeImageAttachment,
  escapePath,
  unescapePath,
} from '../../utils/imageSupport.js';

// 【補足】このファイルの役割: imageHandler.ts（Webview に貼り付けられた画像を一時ファイルに保存し、
// ACP のプロンプトに添付する処理）と、関連する utils/imageSupport.ts の関数のテスト。
// 本番では webview/handlers/SessionMessageHandler.ts が processImageAttachments / buildPromptBlocks を呼び、
// 画像を <グローバル一時ディレクトリ>/clipboard/ に保存してから、そのパスを CLI（エージェント）に渡す。
// 実ディスクへ書き込まないよう fs/promises をモックし、書き込まれた内容・パスを検査する。

// 【補足】モック関数の定義。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に
// 実行されるため、そこから参照する変数も vi.hoisted() で同じく先に作っておく必要がある。
// mkdir / writeFile / unlink は成功（undefined）、readdir は空配列を返すのが既定動作。
const mockMkdir = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockWriteFile = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockReaddir = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const mockStat = vi.hoisted(() => vi.fn());
const mockUnlink = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

// 【補足】imageHandler.ts が使う fs/promises をモックに差し替え、実ファイル操作を発生させない。
vi.mock('fs/promises', () => ({
  mkdir: mockMkdir,
  writeFile: mockWriteFile,
  readdir: mockReaddir,
  stat: mockStat,
  unlink: mockUnlink,
}));

// 【補足】core は本物（importOriginal）をベースにしつつ、Storage.getGlobalTempDir だけを固定パス '/mock/tmp' に
// 置き換える。これで保存先が clipboard ディレクトリ '/mock/tmp/clipboard' になることを検証できる。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    Storage: { getGlobalTempDir: () => '/mock/tmp' },
  };
});

// 【補足】'vscode' モジュールは VS Code 拡張ホスト内でしか存在しないため、テストでは最小限のスタブにする。
vi.mock('vscode', () => ({
  workspace: {
    workspaceFolders: [],
  },
}));

// 【補足】テスト対象の import は vi.mock の宣言より後に書いているが、vi.mock は巻き上げられるので
// いずれにせよモック適用後の imageHandler.js が読み込まれる。
import {
  processImageAttachments,
  saveImageToFile,
  buildPromptBlocks,
} from './imageHandler.js';

// 【補足】画像保存（saveImageToFile）と添付処理（processImageAttachments）のテスト。
// beforeEach の clearAllMocks で呼び出し履歴をリセットし、afterEach の restoreAllMocks で
// vi.spyOn（Date.now や console.error）による差し替えを元に戻して、テスト間の干渉を防ぐ。
describe('imageHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】'data:image/png;base64,YWJj' の 'YWJj' は 'abc' を base64 にしたもの。データ URL の接頭辞を外して
  // 正しくデコードされたバイト列が書き込まれ、ファイル名が clipboard-<時刻>-<UUID>.png 形式になることを確認する。
  it('decodes base64 data URL and writes correct buffer to disk', async () => {
    const filePath = await saveImageToFile(
      'data:image/png;base64,YWJj',
      'image/png',
    );

    expect(filePath).toBeTruthy();
    expect(mockMkdir).toHaveBeenCalledWith(
      path.join('/mock/tmp', 'clipboard'),
      { recursive: true },
    );
    expect(mockWriteFile).toHaveBeenCalledOnce();

    const [writtenPath, buffer] = mockWriteFile.mock.calls[0];
    expect(buffer).toEqual(Buffer.from('abc'));
    expect(path.basename(writtenPath)).toMatch(
      /^clipboard-\d+-[a-f0-9-]+\.png$/,
    );
  });

  it('decodes raw base64 (without data URL prefix)', async () => {
    const filePath = await saveImageToFile('YWJj', 'image/png');

    expect(filePath).toBeTruthy();
    const [, buffer] = mockWriteFile.mock.calls[0];
    expect(buffer).toEqual(Buffer.from('abc'));
  });

  // 【補足】保存のたびに古い画像の削除処理（上限枚数を超えたら古い順に削除）が走ることを、readdir の呼び出しで確認する。
  it('prunes old clipboard images after saving', async () => {
    mockReaddir.mockResolvedValueOnce(['clipboard-1.png', 'clipboard-2.png']);
    mockStat
      .mockResolvedValueOnce({ mtimeMs: 100 })
      .mockResolvedValueOnce({ mtimeMs: 200 });

    await saveImageToFile('data:image/png;base64,YWJj', 'image/png');

    expect(mockReaddir).toHaveBeenCalled();
  });

  // 【補足】Date.now を固定して同一ミリ秒の保存を再現し、ファイル名にランダムな UUID が含まれるため
  // 衝突（上書き）しないことを確認する。
  it('generates unique file names for images saved in the same millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234567890);

    await saveImageToFile('data:image/png;base64,YWJj', 'image/png');
    await saveImageToFile('data:image/png;base64,ZGVm', 'image/png');

    const firstName = path.basename(mockWriteFile.mock.calls[0][0]);
    const secondName = path.basename(mockWriteFile.mock.calls[1][0]);
    expect(firstName).not.toBe(secondName);
  });

  // 【補足】書き込み失敗（ディスクフル等）でも例外を外に投げず null を返し、console.error にログを出すことを確認する。
  // console.error はモックで黙らせてテスト出力を汚さないようにしている。
  it('returns null when file write throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockWriteFile.mockRejectedValueOnce(new Error('disk full'));
    const result = await saveImageToFile(
      'data:image/png;base64,YWJj',
      'image/png',
    );
    expect(result).toBeNull();
    expect(error).toHaveBeenCalledWith(
      '[ImageHandler] Failed to save image:',
      expect.objectContaining({ message: 'disk full' }),
    );
  });

  // 【補足】processImageAttachments: 添付を検証・保存し、保存枚数・保存先パス等のメタデータと、
  // 画像を `@パス` 形式で参照するテキスト（CLI の @ 参照記法）を返すことを確認する。
  it('returns saved prompt image metadata for validated attachments', async () => {
    const result = await processImageAttachments('Inspect this image', [
      {
        id: 'img-1',
        name: 'pasted.png',
        type: 'image/png',
        size: 3,
        data: 'data:image/png;base64,YWJj',
        timestamp: Date.now(),
      },
    ]);

    expect(result.savedImageCount).toBe(1);
    expect(result.promptImages).toEqual([
      expect.objectContaining({
        name: 'pasted.png',
        mimeType: 'image/png',
        path: expect.stringContaining(`${path.sep}clipboard-`),
      }),
    ]);
    expect(result.formattedText).toContain('@');
  });
});

// 【補足】buildPromptBlocks: ACP（Agent Client Protocol）の session/prompt に渡す ContentBlock 配列を組み立てる。
// テキストは text ブロック、画像は file:// URI の resource_link ブロックになる。パス中の空白は %20 に
// エンコードされ、Windows パス（C:\Users\...）も正しい file:///C:/... 形式になること、テキストが空なら
// text ブロックを省くことを確認する。
describe('buildPromptBlocks', () => {
  it('builds ACP resource_link blocks from saved image attachments', () => {
    const imagePath = path.resolve('/tmp/My Images/pasted image.png');
    expect(
      buildPromptBlocks('Please inspect this screenshot.', [
        {
          path: imagePath,
          name: 'pasted image.png',
          mimeType: 'image/png',
        },
      ]),
    ).toEqual([
      { type: 'text', text: 'Please inspect this screenshot.' },
      {
        type: 'resource_link',
        name: 'pasted image.png',
        mimeType: 'image/png',
        uri: pathToFileURL(imagePath).href,
      },
    ]);
  });

  it('builds valid file URIs from Windows image paths', () => {
    expect(
      buildPromptBlocks('', [
        {
          path: 'C:\\Users\\Me\\Pictures\\screen shot.png',
          name: 'screen shot.png',
          mimeType: 'image/png',
        },
      ]),
    ).toEqual([
      {
        type: 'resource_link',
        name: 'screen shot.png',
        mimeType: 'image/png',
        uri: 'file:///C:/Users/Me/Pictures/screen%20shot.png',
      },
    ]);
  });

  it('returns only resource links when the prompt has images only', () => {
    const imagePath = path.resolve('/tmp/clipboard/pasted.webp');
    expect(
      buildPromptBlocks('', [
        {
          path: imagePath,
          name: 'pasted.webp',
          mimeType: 'image/webp',
        },
      ]),
    ).toEqual([
      {
        type: 'resource_link',
        name: 'pasted.webp',
        mimeType: 'image/webp',
        uri: pathToFileURL(imagePath).href,
      },
    ]);
  });
});

// 【補足】normalizeImageAttachment（utils/imageSupport.ts）: 貼り付け画像の検証と正規化。
// - SVG のように SUPPORTED_PASTED_IMAGE_MIME_TYPES に無い MIME タイプは拒否（null）する。
// - GIF は受け付け、data URL の接頭辞を外した素の base64 を data に入れる。
// - 申告された size ではなく、実際にデコードしたバイト数で上限（maxBytes）を判定する（size の偽装対策）。
describe('normalizeImageAttachment', () => {
  it('rejects attachments with unsupported image mime types', () => {
    expect(
      normalizeImageAttachment({
        id: 'img-unsupported',
        name: 'vector.svg',
        type: 'image/svg+xml',
        size: 114,
        data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        timestamp: Date.now(),
      }),
    ).toBeNull();
  });

  it('accepts GIF attachments when normalizing pasted images', () => {
    expect(
      normalizeImageAttachment({
        id: 'img-1',
        name: 'animated.gif',
        type: 'image/gif',
        size: 43,
        data: 'data:image/gif;base64,R0lGODdhAQABAIAAAP///////ywAAAAAAQABAAACAkQBADs=',
        timestamp: Date.now(),
      }),
    ).toMatchObject({
      name: 'animated.gif',
      type: 'image/gif',
      data: 'R0lGODdhAQABAIAAAP///////ywAAAAAAQABAAACAkQBADs=',
    });
  });

  it('rejects attachments whose decoded payload exceeds the enforced byte limit', () => {
    expect(
      normalizeImageAttachment(
        {
          id: 'img-2',
          name: 'oversized.png',
          type: 'image/png',
          size: 1,
          data: 'data:image/png;base64,QUJDREU=',
          timestamp: Date.now(),
        },
        { maxBytes: 4 },
      ),
    ).toBeNull();
  });
});

// 【補足】escapePath / unescapePath: 空白や括弧を含むパスをシェル風にエスケープし、元に戻せる（往復で一致する）ことを確認する。
// `@パス` 参照で空白入りのパスを 1 つの引数として扱うために必要。
describe('pathEscaping', () => {
  it('round-trips shell-escaped file paths', () => {
    const originalPath = '/tmp/My Images/(draft) final.png';
    expect(unescapePath(escapePath(originalPath))).toBe(originalPath);
  });
});

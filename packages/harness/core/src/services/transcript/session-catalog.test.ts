/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readTranscriptSessionCatalogMetadata,
  SESSION_CATALOG_MAX_READ_BYTES,
} from './session-catalog.js';

// 【補足】このファイルの役割: session-catalog.ts の readTranscriptSessionCatalogMetadata() の
// 単体テスト。この関数はセッション一覧（/resume の候補リストなど）に表示するメタデータ
// （表示名・最初のユーザー発言・AI が付けたタイトル・git ブランチ・cwd・再開可否）を、
// トランスクリプト JSONL ファイルから「上限付きのバイト数だけ」読んで取り出す。
// 本番の呼び出し元は packages/harness/core/src/services/transcriptSessionService.ts。
// 巨大なファイルでも一覧表示が遅くならないよう、ファイルが SESSION_CATALOG_MAX_READ_BYTES
// （64KiB×2）を超える場合は先頭 64KiB と末尾 64KiB だけを読む設計になっている。

// 【補足】各テストは一時ディレクトリに本物のファイルを書いて関数に読ませる（fs のモックは使わない）。

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-catalog-'));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// 【補足】エントリの配列を 1 行 1 JSON の JSONL 形式で書き出し、パスとバイト数を返すヘルパー。
// サイズは文字数ではなく UTF-8 のバイト数（Buffer.byteLength）で返す点に注意。
async function writeEntries(
  sessionId: string,
  entries: readonly unknown[],
): Promise<{ filePath: string; size: number }> {
  const filePath = path.join(tempDir, `${sessionId}.jsonl`);
  const content = `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
  await fs.writeFile(filePath, content, 'utf8');
  return { filePath, size: Buffer.byteLength(content) };
}

describe('transcript session catalog', () => {
  // 【補足】小さいファイル（全体を読める）で、既存のエントリ種別（user / ai-title /
  // last-prompt / workspace-directories）から各メタデータが正しく抽出されることを確認する。
  // 「一覧専用の新しいエントリ種別を追加せずに」既存データだけで足りる、という設計の確認でもある。
  // displayName は ai-title が優先されている点に注目。
  it('extracts existing metadata without adding a catalog entry type', async () => {
    const sessionId = 'session-small';
    const { filePath, size } = await writeEntries(sessionId, [
      {
        type: 'user',
        uuid: 'user-1',
        parentUuid: null,
        isSidechain: false,
        timestamp: '2026-09-03T00:00:00.000Z',
        cwd: '/workspace/demo',
        sessionId,
        userType: 'external',
        version: '1.0.0',
        gitBranch: 'feature/catalog',
        message: { role: 'user', content: 'first prompt' },
      },
      { type: 'ai-title', sessionId, aiTitle: 'Generated title' },
      { type: 'last-prompt', sessionId, lastPrompt: 'latest prompt' },
      {
        type: 'workspace-directories',
        sessionId,
        directories: ['/workspace/demo'],
      },
    ]);

    const metadata = await readTranscriptSessionCatalogMetadata(
      filePath,
      sessionId,
      size,
    );

    expect(metadata).toMatchObject({
      displayName: 'Generated title',
      firstUserMessage: 'first prompt',
      aiTitle: 'Generated title',
      lastPrompt: 'latest prompt',
      gitBranch: 'feature/catalog',
      cwd: '/workspace/demo',
      directories: ['/workspace/demo'],
      resumability: 'yes',
      bytesRead: size,
    });
  });

  // 【補足】ユーザー発言が /resume などのスラッシュコマンドだけ（<command-name> タグのみ）の
  // セッションは、再開しても意味がないため resumability が 'no' になることを確認する。
  // ファイル全体が読み取り上限内に収まり「全部見た上で」判断できるケース。
  it('filters a complete command-only transcript within the fixed budget', async () => {
    const sessionId = 'session-command-only';
    const { filePath, size } = await writeEntries(sessionId, [
      {
        type: 'user',
        uuid: 'user-1',
        parentUuid: null,
        isSidechain: false,
        timestamp: '2026-09-03T00:00:00.000Z',
        cwd: '/workspace/demo',
        sessionId,
        userType: 'external',
        version: '1.0.0',
        message: {
          role: 'user',
          content:
            '<command-name>/resume</command-name>\n<command-message>resume</command-message>\n<command-args></command-args>',
        },
      },
    ]);

    const metadata = await readTranscriptSessionCatalogMetadata(
      filePath,
      sessionId,
      size,
    );

    expect(metadata.resumability).toBe('no');
  });

  // 【補足】最初のプロンプトが読み取り上限の 2 倍もある巨大ファイルの場合。
  // 1 行目の JSON が先頭チャンクで途切れていても、途中までの文字列から表示名を取り出せること、
  // かつ実際に読んだバイト数がちょうど上限（先頭＋末尾）で止まっていることを確認する。
  it('extracts a giant first prompt while reading at most the head and tail', async () => {
    const sessionId = 'session-large';
    const { filePath, size } = await writeEntries(sessionId, [
      {
        type: 'user',
        uuid: 'user-1',
        parentUuid: null,
        isSidechain: false,
        timestamp: '2026-09-03T00:00:00.000Z',
        cwd: '/workspace/demo',
        sessionId,
        userType: 'external',
        version: '1.0.0',
        message: {
          role: 'user',
          content: `large prompt marker ${'x'.repeat(
            SESSION_CATALOG_MAX_READ_BYTES * 2,
          )}`,
        },
      },
      {
        type: 'user',
        uuid: 'user-2',
        parentUuid: 'user-1',
        isSidechain: false,
        timestamp: '2026-09-03T00:01:00.000Z',
        cwd: '/workspace/demo',
        sessionId,
        userType: 'external',
        version: '1.0.0',
        message: { role: 'user', content: 'later prompt' },
      },
    ]);

    const metadata = await readTranscriptSessionCatalogMetadata(
      filePath,
      sessionId,
      size,
    );

    expect(metadata.resumability).toBe('yes');
    expect(metadata.displayName).toMatch(/^large prompt marker/);
    expect(metadata.bytesRead).toBe(SESSION_CATALOG_MAX_READ_BYTES);
  });

  // 【補足】大きなファイルで、読めた範囲にユーザー発言が見つからず判断がつかない場合は、
  // 'no' と決めつけて一覧から消すのではなく 'unknown'（不明）として残すことを確認する。
  // 古い形式（legacy）のトランスクリプトを誤って隠さないための保守的な挙動。
  it('keeps a large legacy transcript when bounded metadata is inconclusive', async () => {
    const sessionId = 'session-unknown';
    const { filePath, size } = await writeEntries(sessionId, [
      {
        type: 'file-history-snapshot',
        messageId: 'message-1',
        snapshot: { files: { '/tmp/file': 'x'.repeat(300_000) } },
        isSnapshotUpdate: false,
      },
    ]);

    const metadata = await readTranscriptSessionCatalogMetadata(
      filePath,
      sessionId,
      size,
    );

    expect(metadata.resumability).toBe('unknown');
    expect(metadata.bytesRead).toBe(SESSION_CATALOG_MAX_READ_BYTES);
  });
});

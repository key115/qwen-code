/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: canonicalizeTranscriptPath()（transcript-path-canonicalizer.ts）のテスト。
// transcript ファイルのパスを「正規パス（シンボリックリンクを解決した実パス）」に揃える関数で、
// WriterCoordinator が同じファイルを別名パス（例: macOS の /tmp → /private/tmp）で開いても
// 同一ファイルとして扱い、二重に書き込み口を作らないようにするために使う。
// ファイルシステムはモック（realpath だけを持つ偽物）に差し替えている。
import { describe, expect, it, vi } from 'vitest';
import { canonicalizeTranscriptPath } from './transcript-path-canonicalizer.js';
import type { TranscriptPathFileSystem } from './transcript-path-file-system.js';

// 【補足】realpath の偽物。realpaths に対応表があればその実パスを返し、missing に含まれるパスでは
// Node.js と同じく code='ENOENT'（ファイルが存在しない）のエラーを投げる。
function createMockFileSystem(
  realpaths: Record<string, string>,
  missing: string[] = [],
): TranscriptPathFileSystem {
  return {
    realpath: vi.fn(async (p) => {
      if (missing.includes(p)) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return realpaths[p] ?? p;
    }),
  };
}

describe('canonicalizeTranscriptPath', () => {
  // 【補足】ファイルが存在する場合は realpath の結果（実パス）をそのまま返す。
  it('returns the realpath for existing files', async () => {
    const fs = createMockFileSystem({ '/tmp/t.jsonl': '/real/t.jsonl' });
    const result = await canonicalizeTranscriptPath('/tmp/t.jsonl', fs);
    expect(result).toBe('/real/t.jsonl');
  });

  // 【補足】まだ作られていないファイル（新規セッションなど）の場合の手順:
  //   1. ファイル自身の realpath が ENOENT になる。
  //   2. 親ディレクトリへ 1 つずつ遡り、存在する最も近い祖先（/work）を見つけて実パス化する。
  //   3. その実パスに、存在しなかった残りの部分（missing/file.jsonl）を付け直す。
  it('falls back to canonicalizing the nearest existing ancestor', async () => {
    const fs = createMockFileSystem(
      { '/work': '/real/work' },
      ['/work/missing/file.jsonl', '/work/missing'],
    );
    const result = await canonicalizeTranscriptPath('/work/missing/file.jsonl', fs);
    expect(fs.realpath).toHaveBeenCalledWith('/work/missing/file.jsonl');
    expect(fs.realpath).toHaveBeenCalledWith('/work/missing');
    expect(fs.realpath).toHaveBeenCalledWith('/work');
    expect(result).toBe('/real/work/missing/file.jsonl');
  });

  // 【補足】どの祖先も解決できない場合は、入力の絶対パスをそのまま返す（例外にはしない）。
  it('returns the absolute path when no ancestor exists', async () => {
    const fs = createMockFileSystem({}, ['/noent/entirely/file.jsonl', '/noent/entirely', '/noent']);
    const result = await canonicalizeTranscriptPath('/noent/entirely/file.jsonl', fs);
    expect(result).toBe('/noent/entirely/file.jsonl');
  });
});

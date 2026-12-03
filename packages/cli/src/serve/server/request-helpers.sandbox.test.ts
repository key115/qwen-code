/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: request-helpers.ts の parseOptionalWorkspaceCwd() を、
// POSIX のコンテナサンドボックス（SANDBOX 環境変数あり）内で動く daemon を想定して検証する。
// Windows ホストから渡された `C:\\…` 形式の cwd が、コンテナ内のバインドマウント先 `/c/…` に
// 変換されて受理されるか（#7139）を、実際の REST ルート用パーサー経由で確かめる。
// 本番の呼び出し元: packages/cli/src/serve/routes/session.ts のセッション作成系ルート。
// 変換本体は packages/acp-bridge/src/workspacePaths.ts の translateAndCheckAbsoluteWorkspacePath()。
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _setSandboxMountExistsForTest } from '@qwen-code/acp-bridge/workspacePaths';
import { parseOptionalWorkspaceCwd } from './request-helpers.js';

// Regression for the #7228 review finding: every workspace-ingestion path
// validates with `path.isAbsolute` BEFORE canonicalization, and on POSIX
// `isAbsolute('C:\\…')` is false — so a translation that only lives inside
// canonicalizeWorkspace never runs on the real request path. This test
// drives the real exported REST-route parser (guard included), not the
// canonicalization choke point. The mount-existence probe is stubbed via
// the acp-bridge test seam (the `/c/…` target sits at the filesystem root,
// which tests cannot create).
//
// 日本語
// #7228 のレビュー指摘に対する回帰テスト: ワークスペースを受け付けるすべての経路は、正規化
// （canonicalization）の「前」に `path.isAbsolute` で検証しており、POSIX では
// `isAbsolute('C:\\…')` が false になる。そのため canonicalizeWorkspace の中だけにある変換は、
// 実際のリクエスト経路では一度も実行されない。このテストは正規化の集約点ではなく、実際に
// export されている REST ルート用パーサー（ガード込み）を動かす。マウント存在確認（mount-existence
// probe）は acp-bridge のテスト用差し込み口（test seam）でスタブ化する（`/c/…` はファイルシステムの
// ルート直下にあり、テストからは作成できないため）。

// 【補足】Express の Response の最小モック。`res.status(400).json(...)` の連鎖呼び出しを受け止め、
// status が呼ばれたか（= エラー応答を返したか）だけを検査できるようにする。
// `as unknown as Response` は型を強制変換する二段キャスト（Java のダウンキャストに近いが実行時検査なし）。
function mockRes(): { res: Response; status: ReturnType<typeof vi.fn> } {
  const status = vi.fn().mockReturnValue({ json: vi.fn() });
  return { res: { status } as unknown as Response, status };
}

describe('parseOptionalWorkspaceCwd inside a POSIX container sandbox (#7139)', () => {
  // 【補足】各テスト後に SANDBOX 環境変数のスタブとマウント存在確認の差し替えを元に戻し、
  // テスト間で状態が漏れないようにする。
  afterEach(() => {
    vi.unstubAllEnvs();
    _setSandboxMountExistsForTest(undefined);
  });

  // 【補足】Windows 上では `C:\\…` 自体が絶対パスなので前提が成り立たず、各テストは win32 でスキップする。
  // 検証内容: サンドボックス内で `/c/qwen-repro` が存在する場合、`C:\\qwen-repro` が
  // `/c/qwen-repro` に変換されて返り、400 応答は送られないこと。
  it.skipIf(process.platform === 'win32')(
    'accepts a Windows-shaped cwd and returns its bind-mount location',
    () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest((p) => p === '/c/qwen-repro');
      const { res, status } = mockRes();
      const cwd = parseOptionalWorkspaceCwd(
        { cwd: 'C:\\qwen-repro' },
        '/c/qwen-repro',
        res,
      );
      expect(cwd).toBe('/c/qwen-repro');
      expect(status).not.toHaveBeenCalled();
    },
  );

  // 【補足】検証内容: SANDBOX が空（サンドボックス外）なら変換は行われず、従来どおり
  // 絶対パスでないとして 400 で拒否されること（変換がサンドボックス限定であることの確認）。
  it.skipIf(process.platform === 'win32')(
    'still rejects a Windows-shaped cwd outside a sandbox',
    () => {
      vi.stubEnv('SANDBOX', '');
      const { res, status } = mockRes();
      const cwd = parseOptionalWorkspaceCwd(
        { cwd: 'C:\\qwen-repro' },
        '/tmp',
        res,
      );
      expect(cwd).toBeUndefined();
      expect(status).toHaveBeenCalledWith(400);
    },
  );

  // 【補足】検証内容: サンドボックス内でも変換先 `/d/never-mounted` が実在しなければ 400 で拒否すること。
  // 存在しないパスを勝手に作り出して受理しない（no invented paths）ための確認。
  it.skipIf(process.platform === 'win32')(
    'rejects when the translated mount does not exist (no invented paths)',
    () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      const { res, status } = mockRes();
      const cwd = parseOptionalWorkspaceCwd(
        { cwd: 'D:\\never-mounted' },
        '/tmp',
        res,
      );
      expect(cwd).toBeUndefined();
      expect(status).toHaveBeenCalledWith(400);
    },
  );
});

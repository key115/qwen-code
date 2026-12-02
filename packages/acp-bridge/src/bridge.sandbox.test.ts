/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Windows ホストが `qwen serve` を Linux コンテナのサンドボックス内で動かす構成で、
// Windows 形式の workspaceCwd（例: `C:\qwen-repro`）が spawnOrAttach() に届いたときに、コンテナ内の
// マウント先（`/c/qwen-repro`）へ変換されて受け付けられることを検証する（Issue #7139 の回帰テスト）。
// 変換処理は workspacePaths.ts の translateWindowsWorkspaceForPosixSandbox()、受け口は
// session-control-plane.ts の spawnOrAttach() → resolveWorkspaceKey()。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBridge, makeChannel } from './internal/testUtils.js';
import { _setSandboxMountExistsForTest } from './workspacePaths.js';

// #7139 wiring for the bridge ingestion site: `resolveWorkspaceKey` guards
// with `path.isAbsolute` before canonicalizing, so a Windows-shaped
// `workspaceCwd` arriving via spawnOrAttach (clients, persisted
// registrations) must be translated to its bind mount first — the sibling
// of the dispatch/request-helpers/route/boot-validator wiring tests.
//
// 日本語
// #7139 の配線のうち、ブリッジの取り込み箇所に対するもの: `resolveWorkspaceKey` は正規化する前に
// `path.isAbsolute` で入力を検査するので、spawnOrAttach 経由で届く Windows 形式の `workspaceCwd`
// （クライアントや永続化された登録情報から来るもの）は、先にバインドマウント先へ変換されていなければならない。
// dispatch / request-helpers / route / boot-validator の配線テストの兄弟にあたる。
describe('bridge spawnOrAttach inside a POSIX container sandbox (#7139)', () => {
  // 【補足】各テスト後に vi.stubEnv で差し替えた環境変数と、マウント存在確認のテスト用差し替えを元に戻す。
  afterEach(() => {
    vi.unstubAllEnvs();
    _setSandboxMountExistsForTest(undefined);
  });

  // 【補足】SANDBOX 環境変数が設定され（コンテナ内）、変換先 `/c/qwen-repro` が存在する（と差し替えた）場合、
  // `C:\qwen-repro` が変換されて boundWorkspace と一致し、セッションが作成されることを確認する。
  // it.skipIf(条件) は条件が真ならテストをスキップする（Windows 上ではそもそも Windows パスが絶対パスなので対象外）。
  it.skipIf(process.platform === 'win32')(
    'accepts a Windows-shaped workspaceCwd bound to its mount location',
    async () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest((p) => p === '/c/qwen-repro');
      const handle = makeChannel();
      const bridge = makeBridge({
        boundWorkspace: '/c/qwen-repro',
        channelFactory: vi.fn().mockResolvedValue(handle.channel),
      });
      try {
        const session = await bridge.spawnOrAttach({
          workspaceCwd: 'C:\\qwen-repro',
        });
        expect(session.sessionId).toBeTruthy();
      } finally {
        await bridge.shutdown();
      }
    },
  );

  // 【補足】サンドボックス外（SANDBOX が空）では変換されず、POSIX 上で Windows 形式のパスは絶対パスではないため
  // 'workspaceCwd must be an absolute path' で拒否されることを確認する（変換が保守的であることの検証）。
  it.skipIf(process.platform === 'win32')(
    'still rejects a Windows-shaped workspaceCwd outside a sandbox',
    async () => {
      vi.stubEnv('SANDBOX', '');
      const handle = makeChannel();
      const bridge = makeBridge({
        boundWorkspace: '/c/qwen-repro',
        channelFactory: vi.fn().mockResolvedValue(handle.channel),
      });
      try {
        await expect(
          bridge.spawnOrAttach({ workspaceCwd: 'C:\\qwen-repro' }),
        ).rejects.toThrow('workspaceCwd must be an absolute path');
      } finally {
        await bridge.shutdown();
      }
    },
  );
});

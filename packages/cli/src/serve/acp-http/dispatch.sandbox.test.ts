/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { _setSandboxMountExistsForTest } from '@qwen-code/acp-bridge/workspacePaths';
import { parseOptionalWorkspaceCwd } from './dispatch.js';

// #7139 wiring: the ACP JSON-RPC `cwd` entry point must translate a
// Windows-shaped path to its bind mount BEFORE its absolute-path guard —
// this is the dispatch-side sibling of request-helpers.sandbox.test.ts.
//
// 日本語
// #7139 の配線確認: ACP JSON-RPC の `cwd`（作業ディレクトリ）の入口では、絶対パス判定より「前に」
// Windows 形式のパスをバインドマウント先へ変換しなければならない。
// これは REST 側（server/request-helpers.sandbox.test.ts）に対応する、ディスパッチ側の兄弟テスト。
//
// 【補足】このファイルの役割: dispatch.ts の parseOptionalWorkspaceCwd() が、POSIX（Linux）コンテナの
// サンドボックス内で動いているときに `C:\qwen-repro` のような Windows 形式の cwd を
// コンテナ内のマウント先 `/c/qwen-repro` に読み替えることを検証する。
// 背景: Windows ホストからサンドボックスコンテナ内のデーモンへ接続すると、クライアントはホスト側の
// Windows パスを送ってくる。変換しないと「絶対パスではない」と弾かれ、セッションを開始できない。
// 変換処理本体は @qwen-code/acp-bridge/workspacePaths の translateWindowsWorkspaceForPosixSandbox()。
describe('ACP dispatch parseOptionalWorkspaceCwd inside a POSIX container sandbox (#7139)', () => {
  // 【補足】各テスト後に、vi.stubEnv で差し替えた環境変数と、マウント存在確認関数の差し替えを元に戻す。
  // 戻さないと他のテストファイル（同じワーカーで動く場合）にサンドボックス状態が漏れる。
  afterEach(() => {
    vi.unstubAllEnvs();
    _setSandboxMountExistsForTest(undefined);
  });

  // 【補足】SANDBOX 環境変数が設定されている（＝コンテナサンドボックス内）状態で、
  // マウント先 `/c/qwen-repro` が存在するとみなすようにすると、Windows 形式の cwd が
  // そのマウント先パスに変換されて受け付けられることを確認する。
  // Windows 上では `C:\...` がそもそも正当な絶対パスなので変換の検証にならず、skipIf で除外している。
  it.skipIf(process.platform === 'win32')(
    'accepts a Windows-shaped cwd and returns its bind-mount location',
    () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest((p) => p === '/c/qwen-repro');
      expect(
        parseOptionalWorkspaceCwd({ cwd: 'C:\\qwen-repro' }, '/c/qwen-repro'),
      ).toBe('/c/qwen-repro');
    },
  );

  // 【補足】逆に、サンドボックス外（SANDBOX が空）では変換は行われず、Windows 形式のパスは従来どおり
  // 「絶対パスではない」として拒否されることを確認する。変換がサンドボックス限定であることの保証。
  it.skipIf(process.platform === 'win32')(
    'still rejects a Windows-shaped cwd outside a sandbox',
    () => {
      vi.stubEnv('SANDBOX', '');
      expect(() =>
        parseOptionalWorkspaceCwd({ cwd: 'C:\\qwen-repro' }, '/tmp'),
      ).toThrow('`cwd` must be an absolute path when provided');
    },
  );
});

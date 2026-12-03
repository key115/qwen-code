/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspacePaths.ts の canonicalizeWorkspace() が、POSIX（Linux）の
// コンテナサンドボックス内で Windows 形式のワークスペースパス（`C:\…`）をバインドマウント先
// （`/c/…`）へ変換してから正規化することを検証する（Issue #7139 の回帰テスト）。
// `/c/qwen-repro` は実ホストに存在しないため node:fs の existsSync をモックして「マウントが存在する」状況を作る。
// 実ファイルシステムを使うテストは workspacePaths.test.ts 側にある。
// canonicalizeWorkspace() は bridge.ts の spawnOrAttach() などワークスペース照合の経路から呼ばれる。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalizeWorkspace } from './workspacePaths.js';

// Isolated from workspacePaths.test.ts because it mocks node:fs — the other
// file drives real filesystem fixtures.
// 日本語
// node:fs をモックするため workspacePaths.test.ts から分離している — あちらのファイルは
// 実際のファイルシステム上のフィクスチャを使う。
// 【補足】vi.mock() はファイル先頭へ巻き上げ（hoist）られ、import より前に適用される（モジュール単位で効く）。
// importOriginal() で本物の node:fs を取得し、existsSync だけを差し替えて `/c/qwen-repro` を「存在する」と答えさせる。
// それ以外のパスは本物の existsSync に委譲する。Java でいえば Mockito の spy で 1 メソッドだけ stub する感覚。
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs');
  return {
    ...actual,
    existsSync: (p: unknown) =>
      p === '/c/qwen-repro' ? true : actual.existsSync(p as never),
  };
});

// 【補足】SANDBOX 環境変数は vi.stubEnv() で書き換え、各テスト後に vi.unstubAllEnvs() で元に戻す。
// Windows 上ではパス形式がそもそも異なり変換対象外なので it.skipIf(win32) でスキップする。
describe('canonicalizeWorkspace inside a POSIX container sandbox (#7139)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】コンテナサンドボックス内では、Windows 形式のパスがバインドマウント先へ変換されることを確認する。
  it.skipIf(process.platform === 'win32')(
    'resolves a Windows-shaped workspace to its bind-mount location',
    () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      // The mount exists (mocked), realpath on it ENOENTs on this host, so
      // the fallback returns the translated absolute path — NOT the cwd
      // concatenation `path.resolve` alone would produce.
      // 日本語
      // マウントは（モック上）存在するが、このホストでは realpath が ENOENT になるため、
      // フォールバックは変換後の絶対パスを返す — `path.resolve` 単独なら生じる「cwd との連結」ではない。
      // 【補足】SANDBOX をサンドボックス名に設定して「コンテナ内」を再現し、`C:\qwen-repro` が `/c/qwen-repro` になることを確認する。
      expect(canonicalizeWorkspace('C:\\qwen-repro')).toBe('/c/qwen-repro');
    },
  );

  // 【補足】サンドボックス外では変換せず、従来どおり cwd 相対で解決されることを確認する。
  it.skipIf(process.platform === 'win32')(
    'keeps Windows-shaped input untouched outside a sandbox',
    () => {
      // Explicitly clear SANDBOX: when this suite itself runs inside the
      // project's Docker sandbox the launcher sets it, and unstubAllEnvs
      // would not remove a genuinely inherited value.
      // 日本語
      // SANDBOX を明示的に空にする: このテスト自体がプロジェクトの Docker サンドボックス内で動く場合は
      // 起動スクリプトがこの変数を設定しており、unstubAllEnvs では本当に継承された値は消せないため。
      vi.stubEnv('SANDBOX', '');
      const result = canonicalizeWorkspace('C:\\qwen-repro');
      // Unsandboxed POSIX behavior is unchanged: the string resolves
      // relative to the cwd (and stays broken — which is what the
      // pre-#7139 sandbox path produced too).
      // 日本語
      // サンドボックス外の POSIX での挙動は変わらない: 文字列は cwd 相対として解決される
      // （そして壊れたまま — #7139 修正前のサンドボックス経路も同じ結果を生んでいた）。
      // 【補足】つまり変換はサンドボックス内に限定されており、通常の Linux/macOS 実行には影響しないことを保証する。
      expect(result.endsWith('C:\\qwen-repro')).toBe(true);
      expect(result.startsWith('/')).toBe(true);
    },
  );
});

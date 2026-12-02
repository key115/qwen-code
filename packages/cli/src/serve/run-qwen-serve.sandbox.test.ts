/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: run-qwen-serve.ts の validateAndCanonicalizeWorkspaceInput()（`qwen serve
// --workspace` で渡されたパスの検証・正規化）が、Docker サンドボックス（環境変数 SANDBOX が設定された
// POSIX コンテナ）内で Windows 形式のパスをバインドマウント先（C:\qwen-repro → /c/qwen-repro）へ
// 変換してから受け付けることを検証するテスト（Issue #7139 の回帰テスト）。
// パスの変換ロジック自体は @qwen-code/acp-bridge/workspacePaths にあり、
// _setSandboxMountExistsForTest() でマウント先の存在判定をテスト用に差し替えている。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { _setSandboxMountExistsForTest } from '@qwen-code/acp-bridge/workspacePaths';
import { validateAndCanonicalizeWorkspaceInput } from './run-qwen-serve.js';

// #7139 wiring for the PRIMARY reproduction path: `qwen serve --workspace
// C:\qwen-repro` relaunched into a Linux Docker sandbox. The boot validator
// must translate to the bind mount BEFORE its absolute-path guard. statSync
// is mocked so the (root-level, uncreatable) translated mount stats as a
// directory; acp-bridge's canonicalizeWorkspace then falls back to the
// resolved path on ENOENT, matching a real container where the mount exists.
//
// 日本語
// #7139 の主要な再現経路に対する配線の検証: `qwen serve --workspace C:\qwen-repro` が Linux の Docker
// サンドボックス内で再起動されるケース。起動時の検証処理は、絶対パスかどうかのチェックより「前に」
// パスをバインドマウント先へ変換しなければならない。変換後のマウント先（ルート直下で、テストでは作成できない）
// がディレクトリとして stat されるよう statSync をモックしている。acp-bridge の canonicalizeWorkspace は
// ENOENT（存在しない）の場合に解決済みパスへフォールバックするので、マウントが実在する本物のコンテナと同じ結果になる。
// 【補足】Windows 形式のパス（C:\...）は Linux 上では絶対パスとみなされないため、変換を先にしないと拒否されてしまう。
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs');
  return {
    ...actual,
    statSync: ((p: unknown, ...rest: unknown[]) =>
      p === '/c/qwen-repro'
        ? ({ isDirectory: () => true } as ReturnType<typeof actual.statSync>)
        : (actual.statSync as (...a: unknown[]) => unknown)(
            p,
            ...rest,
          )) as typeof actual.statSync,
  };
});

// 【補足】各テスト後に環境変数（SANDBOX）とマウント存在判定の差し替えを元に戻す。
describe('validateAndCanonicalizeWorkspaceInput inside a POSIX container sandbox (#7139)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    _setSandboxMountExistsForTest(undefined);
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】サンドボックス内（SANDBOX 設定あり）では C:\qwen-repro が /c/qwen-repro に変換されて受け付けられることを検証する。
    // Windows 上ではパスの解釈が異なるため skipIf で実行をスキップする。
    'boots a Windows-shaped --workspace via its bind-mount location',
    () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest((p) => p === '/c/qwen-repro');
      expect(validateAndCanonicalizeWorkspaceInput('C:\\qwen-repro')).toBe(
        '/c/qwen-repro',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】サンドボックス外（SANDBOX が空）では変換されず、絶対パスでないとして拒否されることを検証する。
    'still rejects a Windows-shaped --workspace outside a sandbox',
    () => {
      vi.stubEnv('SANDBOX', '');
      expect(() =>
        validateAndCanonicalizeWorkspaceInput('C:\\qwen-repro'),
      ).toThrow('must be an absolute path');
    },
  );

  // 【補足】拒否時のエラーメッセージに、変換結果ではなく運用者が入力したそのままの値が含まれることを検証する。
  it('echoes the operator-typed input in the rejection, not the translation result', () => {
    vi.stubEnv('SANDBOX', '');
    // The extraction renamed the parameter; the message must interpolate
    // the RAW input ("relative/path"), never the null translation result.
    // 抽出（関数の切り出し）の際に引数名が変わったが、エラーメッセージには変換結果（null）ではなく、
    // 生の入力値（"relative/path"）を埋め込まなければならない。
    expect(() =>
      validateAndCanonicalizeWorkspaceInput('relative/path'),
    ).toThrow('Invalid --workspace "relative/path": must be an absolute path.');
  });
});

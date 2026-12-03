/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _setSandboxMountExistsForTest,
  canonicalizeWorkspaces,
  translateAndCheckAbsoluteWorkspacePath,
  translateWindowsWorkspaceForPosixSandbox,
} from './workspacePaths.js';

// 【補足】このファイルの役割: workspacePaths.ts のワークスペースパス正規化関数群を、実ファイルシステム
// （OS の一時ディレクトリに作るスクラッチ領域）と注入可能なオプションを使って検証する。
// - canonicalizeWorkspaces(): シンボリックリンク等で同一実体になるパスの重複除去と順序保持
// - translateAndCheckAbsoluteWorkspacePath(): サンドボックス変換 → 絶対パス判定の順序を一か所で強制する関数
// - translateWindowsWorkspaceForPosixSandbox(): Windows 形式パスをコンテナ内マウント先へ変換する純粋寄りの関数
// node:fs をモックする版は workspacePaths.sandbox.test.ts に分離されている。
// 本番での主な呼び出し元: packages/cli/src/serve/server/request-helpers.ts、packages/cli/src/serve/run-qwen-serve.ts。

// 【補足】テストごとに作った一時ディレクトリを記録し、afterEach でまとめて削除するための配列。
const scratches: string[] = [];

async function mkScratch(): Promise<string> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-wp-'));
  scratches.push(scratch);
  return scratch;
}

// 【補足】splice(0) は配列の全要素を取り出して元配列を空にする（次のテストへ持ち越さないため）。
// 削除は Promise.all で並行に行い、force: true で既に無いパスもエラーにしない。
afterEach(async () => {
  await Promise.all(
    scratches
      .splice(0)
      .map((scratch) => fsp.rm(scratch, { recursive: true, force: true })),
  );
});

describe('canonicalizeWorkspaces', () => {
  // 【補足】first への シンボリックリンク first-alias を作り、[alias, second, first] を渡す。
  // alias と first は realpath が同じなので 1 つにまとまり、最初に現れた位置（先頭）に残ることを確認する。
  // 期待値に realpathSync.native() を使うのは、macOS の /var → /private/var のように tmpdir 自体がリンクの場合に備えるため。
  it('deduplicates canonical-equivalent inputs and preserves order', async () => {
    const scratch = await mkScratch();
    const first = path.join(scratch, 'first');
    const second = path.join(scratch, 'second');
    await fsp.mkdir(first);
    await fsp.mkdir(second);
    const firstAlias = path.join(scratch, 'first-alias');
    await fsp.symlink(first, firstAlias, 'dir');

    expect(canonicalizeWorkspaces([firstAlias, second, first])).toEqual([
      realpathSync.native(first),
      realpathSync.native(second),
    ]);
  });

  // 【補足】空配列を渡したら空配列を返す（境界値の確認）。
  it('returns an empty array for empty input', () => {
    expect(canonicalizeWorkspaces([])).toEqual([]);
  });
});

// The single ingestion-ordering enforcement point: translation before the
// absolute-path check, shared by all five workspace-ingestion sites.
// 日本語
// 取り込み時の処理順序を強制する唯一の箇所: 絶対パスチェックの前に変換を行う。
// ワークスペースを取り込む 5 箇所すべてで共有される。
describe('translateAndCheckAbsoluteWorkspacePath', () => {
  // 【補足】サンドボックス内では Windows 形式の入力がマウント先の POSIX 絶対パスに変換されてから絶対パス判定を通ることを確認する。
  it.skipIf(process.platform === 'win32')(
    'returns the translated mount for Windows-shaped input in a sandbox',
    () => {
      // 【補足】SANDBOX を設定してコンテナ内を再現し、テスト用フックでマウント存在確認を差し替える。
      // `/c/…` はルート直下でテストから作れず、また別パッケージからの node:fs モックはこのモジュールに届かないため、
      // _setSandboxMountExistsForTest() という専用の差し替え口を使う。finally で必ず元に戻す。
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest((p) => p === '/c/qwen-repro');
      try {
        expect(translateAndCheckAbsoluteWorkspacePath('C:\\qwen-repro')).toBe(
          '/c/qwen-repro',
        );
      } finally {
        vi.unstubAllEnvs();
        _setSandboxMountExistsForTest(undefined);
      }
    },
  );

  // 【補足】サンドボックス外では `C:\…` は変換されず、POSIX では相対パス扱いなので null になる
  // （Windows ホスト上では正当な絶対パスなのでそのまま返る）。呼び出し元は null を HTTP 400 等に変換する。
  it('returns null for non-absolute input (untranslated Windows shape included)', () => {
    vi.stubEnv('SANDBOX', '');
    try {
      expect(translateAndCheckAbsoluteWorkspacePath('C:\\qwen-repro')).toBe(
        process.platform === 'win32' ? 'C:\\qwen-repro' : null,
      );
      expect(translateAndCheckAbsoluteWorkspacePath('relative/dir')).toBe(null);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】通常の POSIX 絶対パスは変換対象外なので、そのまま返る。
  it('passes POSIX absolute paths through unchanged', () => {
    expect(translateAndCheckAbsoluteWorkspacePath('/work/a')).toBe('/work/a');
  });
});

// Regression for #7139: a Windows host relaunching `qwen serve` into a Linux
// Docker sandbox forwards `--workspace C:\…` (and client/persisted workspace
// registrations) in host shape; every ACP child then failed with
// `chdir(2) ENOENT`. These tests pin the container-side translation.
// 日本語
// #7139 の回帰テスト: Windows ホストが `qwen serve` を Linux の Docker サンドボックス内で再起動すると、
// `--workspace C:\…`（およびクライアント登録／永続化されたワークスペース）をホスト形式のまま転送し、
// すべての ACP 子プロセスが `chdir(2) ENOENT` で失敗していた。これらのテストはコンテナ側の変換を固定する。
describe('translateWindowsWorkspaceForPosixSandbox', () => {
  // 【補足】platform / sandboxEnv / exists を明示注入するオプションを作るヘルパー。
  // 実 OS や環境変数に依存せず「Linux コンテナ内で、マウントが存在する／しない」を再現できる。
  // `as NodeJS.Platform` は文字列リテラル 'linux' を Node の Platform 型として扱わせる型アサーション。
  const sandboxOpts = (exists: boolean) => ({
    platform: 'linux' as NodeJS.Platform,
    sandboxEnv: 'qwen-code-sandbox-0',
    exists: () => exists,
  });

  // 【補足】バックスラッシュ区切り・スラッシュ区切り・空白入り・深い階層のいずれも、
  // ドライブ文字を小文字化した `/<drive>/…` 形式に変換されることを確認する。
  it('maps a Windows-absolute path to its bind-mount location', () => {
    expect(
      translateWindowsWorkspaceForPosixSandbox(
        'C:\\qwen-repro',
        sandboxOpts(true),
      ),
    ).toBe('/c/qwen-repro');
    expect(
      translateWindowsWorkspaceForPosixSandbox(
        'D:/Work/proj sub',
        sandboxOpts(true),
      ),
    ).toBe('/d/Work/proj sub');
    expect(
      translateWindowsWorkspaceForPosixSandbox(
        'C:\\nested\\dir\\leaf',
        sandboxOpts(true),
      ),
    ).toBe('/c/nested/dir/leaf');
  });

  // 【補足】そのドライブがコンテナにマウントされていなければ、誤った変換をせず入力をそのまま返す。
  it('leaves the path alone when the translated mount does not exist', () => {
    expect(
      translateWindowsWorkspaceForPosixSandbox(
        'C:\\qwen-repro',
        sandboxOpts(false),
      ),
    ).toBe('C:\\qwen-repro');
  });

  // 【補足】`..` でドライブのマウント（/c）の外へ出るパスは変換を拒否し、入力をそのまま返すことを確認する（パストラバーサル対策）。
  it('refuses ..-laden input that escapes the drive mount', () => {
    // existsSync would resolve /c/../../etc to /etc and return true — the
    // guard must refuse before the probe can bless an out-of-mount path.
    // 日本語
    // existsSync は /c/../../etc を /etc に解決して true を返してしまう — ガードは、存在確認が
    // マウント外のパスにお墨付きを与える前に拒否しなければならない。
    expect(
      translateWindowsWorkspaceForPosixSandbox(
        'C:\\..\\..\\etc',
        sandboxOpts(true),
      ),
    ).toBe('C:\\..\\..\\etc');
    // In-mount .. that stays under the drive prefix is still fine.
    // 日本語
    // ドライブ接頭辞の下に留まるマウント内の `..` は問題ない（返り値は正規化前の `/c/work/../proj`）。
    expect(
      translateWindowsWorkspaceForPosixSandbox(
        'C:\\work\\..\\proj',
        sandboxOpts(true),
      ),
    ).toBe('/c/work/../proj');
  });

  // 【補足】POSIX 絶対パス、相対パス、ドライブ文字だけ（`C:`）、2 文字ドライブ（`CC:\x`）、空文字は
  // Windows 絶対パスの正規表現にマッチしないので変換されない。
  it('leaves non-Windows-shaped paths alone', () => {
    for (const p of ['/c/qwen-repro', 'relative/dir', 'C:', 'CC:\\x', '']) {
      expect(
        translateWindowsWorkspaceForPosixSandbox(p, sandboxOpts(true)),
      ).toBe(p);
    }
  });

  // 【補足】変換が働かない 3 条件: Windows ホスト自身で動く場合、SANDBOX 未設定の場合、
  // macOS の seatbelt（sandbox-exec。パスを読み替えないので変換不要）の場合。
  it('is inert on Windows hosts, outside sandboxes, and under seatbelt', () => {
    expect(
      translateWindowsWorkspaceForPosixSandbox('C:\\qwen-repro', {
        platform: 'win32',
        sandboxEnv: 'qwen-code-sandbox-0',
        exists: () => true,
      }),
    ).toBe('C:\\qwen-repro');
    expect(
      translateWindowsWorkspaceForPosixSandbox('C:\\qwen-repro', {
        platform: 'linux',
        sandboxEnv: undefined,
        exists: () => true,
      }),
    ).toBe('C:\\qwen-repro');
    expect(
      translateWindowsWorkspaceForPosixSandbox('C:\\qwen-repro', {
        platform: 'darwin',
        sandboxEnv: 'sandbox-exec',
        exists: () => true,
      }),
    ).toBe('C:\\qwen-repro');
  });
});

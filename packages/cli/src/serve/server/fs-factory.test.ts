/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseNewFileModePolicy,
  resolveBridgeFsFactory,
  resolveBoundWorkspacesFromIdeEnv,
} from './fs-factory.js';

// 【補足】このファイルの役割: ./fs-factory.ts の 3 関数の単体テスト。
//   - resolveBoundWorkspacesFromIdeEnv(): IDE 連携の環境変数 QWEN_CODE_IDE_WORKSPACE_PATH から
//     ワークスペースルート一覧を決める（先頭が常にプライマリ、古い情報・入れ子・相対パスは除外）
//   - parseNewFileModePolicy(): 環境変数 QWEN_SERVE_NEW_FILE_MODE を新規ファイルのパーミッション方針へ変換
//   - resolveBridgeFsFactory(): SSH / 注入 / ローカル既定のどのファイルシステムファクトリーを使うかの選択
// いずれも packages/cli/src/serve/run-qwen-serve.ts がランタイム生成時に呼ぶ。
// 実ファイルシステム上に一時ディレクトリを作って検証する（realpath による正規化や実際のファイルモードを確かめるため）。

// 【補足】stderr 警告の出力をモック化し、警告が出たか・何回出たかを検証できるようにする。
// vi.mock のファクトリから参照するので vi.hoisted で先に作る。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

const isPosix = process.platform !== 'win32';

// 【補足】テスト中に作った一時ディレクトリを記録し、afterEach でまとめて削除する。
const scratches: string[] = [];

async function mkScratch(): Promise<string> {
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-fs-factory-'));
  scratches.push(scratch);
  return scratch;
}

// 【補足】scratch 配下に複数のディレクトリを作り、{ 名前: 絶対パス } のオブジェクトで返すヘルパー。
// `<const Names extends readonly string[]>` は const 型パラメータ（TypeScript 5.0+）で、
// 引数の文字列を 'first' | 'second' のようなリテラル型として推論させる。これにより戻り値の
// `dirs.first` などがキー名の補完・型チェック付きで使える（Java のジェネリクスには無い機能）。
async function mkdirs<const Names extends readonly string[]>(
  scratch: string,
  ...names: Names
): Promise<Record<Names[number], string>> {
  const out = {} as Record<Names[number], string>;
  for (const name of names) {
    const dir = path.join(scratch, name);
    await fsp.mkdir(dir, { recursive: true });
    out[name as Names[number]] = dir;
  }
  return out;
}

afterEach(async () => {
  await Promise.all(
    scratches
      .splice(0)
      .map((scratch) => fsp.rm(scratch, { recursive: true, force: true })),
  );
});

describe('resolveBoundWorkspacesFromIdeEnv', () => {
  // 【補足】環境変数の 2 形式（旧形式: OS のパス区切り文字で連結 / 新形式: JSON 文字列配列）の両方で、
  // 選択中のワークスペース（第 1 引数）が先頭に来ることを確認する。JSON 形式なら、パス区切り文字
  // （POSIX の `:`）を名前に含むディレクトリ（tool:chain）も分割されずに扱える。
  // realpathSync.native() は実パス（シンボリックリンク解決済み）。macOS の /tmp → /private/tmp 等に備える。
  it('keeps the selected workspace first for legacy and JSON encoded roots', async () => {
    const scratch = await mkScratch();
    const dirs = await mkdirs(scratch, 'first', 'second');
    const withDelimiter = path.join(scratch, `tool${path.delimiter}chain`);
    await fsp.mkdir(withDelimiter);

    expect(
      resolveBoundWorkspacesFromIdeEnv(
        dirs.second,
        [dirs.first, dirs.second].join(path.delimiter),
      ),
    ).toEqual([
      realpathSync.native(dirs.second),
      realpathSync.native(dirs.first),
    ]);

    expect(
      resolveBoundWorkspacesFromIdeEnv(
        dirs.second,
        JSON.stringify([dirs.second, withDelimiter]),
      ),
    ).toEqual([
      realpathSync.native(dirs.second),
      realpathSync.native(withDelimiter),
    ]);
  });

  // 【補足】次の場合はいずれもプライマリだけを返す:
  //   - IDE のパスがプライマリと重ならない（親子関係に無い）→ 別プロジェクトの古い（stale）情報とみなす
  //   - 壊れた JSON（'[not json'）→ 旧形式として解釈し直すが、絶対パスではないので空になる
  //   - 文字列でない JSON 配列 / 相対パスのみ → 有効な候補が無い
  it('falls back to the primary workspace for stale or malformed IDE env', async () => {
    const scratch = await mkScratch();
    const dirs = await mkdirs(scratch, 'primary', 'stale');
    const primary = realpathSync.native(dirs.primary);

    expect(resolveBoundWorkspacesFromIdeEnv(dirs.primary, dirs.stale)).toEqual([
      primary,
    ]);
    expect(resolveBoundWorkspacesFromIdeEnv(dirs.primary, '[not json')).toEqual(
      [primary],
    );
    expect(
      resolveBoundWorkspacesFromIdeEnv(dirs.primary, JSON.stringify([1, 2, 3])),
    ).toEqual([primary]);
    expect(
      resolveBoundWorkspacesFromIdeEnv(
        dirs.primary,
        JSON.stringify(['relative']),
      ),
    ).toEqual([primary]);
  });

  // 【補足】realpathSync.native をスパイ（vi.spyOn）で差し替え、'blocked' だけ EACCES（権限エラー）で
  // 失敗させる。1 つの失敗でリスト全体を捨てず、そのルートだけを飛ばして他（sibling）は残すことを確認する。
  // 呼び出し 4 回 = プライマリの正規化 1 回 + 環境変数の 3 エントリ。finally で mockRestore() して元に戻す。
  it('keeps valid sibling roots when one env workspace fails canonicalization', async () => {
    const scratch = await mkScratch();
    const dirs = await mkdirs(scratch, 'primary', 'blocked', 'sibling');
    const realpathSpy = vi
      .spyOn(realpathSync, 'native')
      .mockImplementation((p: Parameters<typeof realpathSync.native>[0]) => {
        if (String(p).endsWith(`${path.sep}blocked`)) {
          const err = new Error('blocked') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return String(p);
      });
    try {
      expect(
        resolveBoundWorkspacesFromIdeEnv(
          dirs.primary,
          JSON.stringify([dirs.primary, dirs.blocked, dirs.sibling]),
        ),
      ).toEqual([dirs.primary, dirs.sibling]);
      expect(realpathSpy).toHaveBeenCalledTimes(4);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  // 【補足】旧形式の中に相対パス（'relative'）が混ざっていても、正規化前に取り除かれる
  // （【推測】相対パスはデーモンの cwd 次第で意味が変わるため受け付けない）。
  it('drops relative delimiter entries before canonicalization', async () => {
    const scratch = await mkScratch();
    const dirs = await mkdirs(scratch, 'primary', 'secondary');

    expect(
      resolveBoundWorkspacesFromIdeEnv(
        dirs.primary,
        [dirs.primary, 'relative', dirs.secondary].join(path.delimiter),
      ),
    ).toEqual([
      realpathSync.native(dirs.primary),
      realpathSync.native(dirs.secondary),
    ]);
  });

  // 【補足】プライマリ自体の正規化に失敗したら、渡された文字列そのままの 1 件だけを返す（起動は継続できる）。
  it('falls back to the primary string when primary canonicalization fails', async () => {
    const scratch = await mkScratch();
    const dirs = await mkdirs(scratch, 'primary');
    const realpathSpy = vi
      .spyOn(realpathSync, 'native')
      .mockImplementation((p: Parameters<typeof realpathSync.native>[0]) => {
        if (p === dirs.primary) {
          const err = new Error('blocked') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return String(p);
      });
    try {
      expect(resolveBoundWorkspacesFromIdeEnv(dirs.primary)).toEqual([
        dirs.primary,
      ]);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  // 【補足】環境変数にプライマリの親（parent）が含まれていても、プライマリより広い範囲に境界を広げないよう
  // 親は除外し、プライマリと重ならない兄弟（sibling）は残す。
  it('drops env parents without losing sibling roots', async () => {
    const scratch = await mkScratch();
    const parent = path.join(scratch, 'parent');
    const primary = path.join(parent, 'primary');
    const sibling = path.join(parent, 'sibling');
    await fsp.mkdir(primary, { recursive: true });
    await fsp.mkdir(sibling);

    expect(
      resolveBoundWorkspacesFromIdeEnv(
        primary,
        [parent, sibling].join(path.delimiter),
      ),
    ).toEqual([realpathSync.native(primary), realpathSync.native(sibling)]);
  });

  // 【補足】プライマリ以外のルート同士が入れ子（parent と parent/child）なら、親が子をカバーするので子を除く。
  it('drops nested non-primary roots', async () => {
    const scratch = await mkScratch();
    const primary = path.join(scratch, 'primary');
    const parent = path.join(scratch, 'parent');
    const child = path.join(parent, 'child');
    await fsp.mkdir(primary, { recursive: true });
    await fsp.mkdir(child, { recursive: true });

    expect(
      resolveBoundWorkspacesFromIdeEnv(
        primary,
        [primary, parent, child].join(path.delimiter),
      ),
    ).toEqual([realpathSync.native(primary), realpathSync.native(parent)]);
  });
});

describe('parseNewFileModePolicy (QWEN_SERVE_NEW_FILE_MODE)', () => {
  // Earlier suites in this file legitimately warn through the same
  // helper; reset before AND after so call-count assertions here only
  // see this suite's own invocations.
  // このファイルの前半のスイートも同じヘルパー経由で正当に警告を出す。呼び出し回数の検証が
  // このスイート自身の呼び出しだけを見るよう、前後の両方でリセットする。
  beforeEach(() => {
    mockWriteStderrLine.mockClear();
  });
  afterEach(() => {
    mockWriteStderrLine.mockClear();
  });

  // 【補足】未設定・空・空白のみは既定の 'owner'（新規ファイルは 0600＝所有者のみ読み書き）で、警告は出さない。
  it('defaults to owner when unset or empty', () => {
    expect(parseNewFileModePolicy({})).toBe('owner');
    expect(parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: '' })).toBe(
      'owner',
    );
    expect(parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: '   ' })).toBe(
      'owner',
    );
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】'owner' / '0600' / 前後空白付きの大文字 ' OWNER ' はどれも owner として受理する。
  it('accepts explicit owner spellings', () => {
    expect(parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: 'owner' })).toBe(
      'owner',
    );
    expect(parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: '0600' })).toBe(
      'owner',
    );
    expect(
      parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: ' OWNER ' }),
    ).toBe('owner');
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】'system'（umask に従う標準の POSIX モード）も大文字小文字・前後空白を無視して受理する。
  it('accepts system case-insensitively with surrounding whitespace', () => {
    expect(parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: 'system' })).toBe(
      'system',
    );
    expect(
      parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: ' System ' }),
    ).toBe('system');
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】'0644' や 'everyone' のような未知の値は、可視範囲を広げる方向へ黙って倒さず（フェイルクローズド）、
  // owner に戻したうえで、変数名と「0600 default」を含む警告を 1 値につき 1 回 stderr に出す。
  it('rejects unknown values with a warning and keeps the 0600 default', () => {
    expect(parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: '0644' })).toBe(
      'owner',
    );
    expect(
      parseNewFileModePolicy({ QWEN_SERVE_NEW_FILE_MODE: 'everyone' }),
    ).toBe('owner');
    expect(mockWriteStderrLine).toHaveBeenCalledTimes(2);
    expect(mockWriteStderrLine.mock.calls[0]?.[0]).toContain(
      'QWEN_SERVE_NEW_FILE_MODE',
    );
    expect(mockWriteStderrLine.mock.calls[0]?.[0]).toContain('0600 default');
  });
});

describe('resolveBridgeFsFactory env-var wiring (QWEN_SERVE_NEW_FILE_MODE)', () => {
  // 【補足】SSH ワークスペースの判定と制約を確認する。手順:
  //   1. vi.stubEnv で QWEN_HOME を一時ディレクトリに向け、`<QWEN_HOME>/ssh-workspaces/<URL の SHA-256>/workspace`
  //      というアンカー（SSH 接続用ローカルディレクトリ）と、その親に connection.json（接続先 URL）を置く。
  //   2. 先頭ワークスペースがアンカーなら SSH 用ファクトリーになり、sshWorkspace に host/directory が入る。
  //      trusted: false なので書き込み（assertCanWrite）は 'not trusted' で拒否される。
  //   3. SSH は独自のファイルシステム境界を必要とするため、注入ファクトリーとの併用や
  //      複数ワークスペースとの併用はエラー（'own filesystem boundary'）。
  //   4. connection.json を消して壊れたアンカーにすると、ファクトリー生成自体が例外になる。
  // finally の vi.unstubAllEnvs() で環境変数を元に戻す。
  it('selects the SSH boundary and rejects injected, multiple or broken anchor boundaries', async () => {
    const root = await fsp.realpath(await mkScratch());
    vi.stubEnv('QWEN_HOME', root);
    try {
      const url = 'ssh://host/srv/project';
      const anchor = path.join(
        root,
        'ssh-workspaces',
        createHash('sha256').update(url).digest('hex'),
        'workspace',
      );
      await fsp.mkdir(anchor, { recursive: true });
      const descriptor = path.join(anchor, '..', 'connection.json');
      await fsp.writeFile(descriptor, JSON.stringify({ url }));
      const input = {
        boundWorkspaces: [anchor],
        trusted: false,
        emit: vi.fn(),
      };
      const factory = resolveBridgeFsFactory(input);
      expect(factory.sshWorkspace).toEqual({
        host: 'host',
        directory: '/srv/project',
      });
      expect(() => factory.assertCanWrite()).toThrow('not trusted');
      expect(() =>
        resolveBridgeFsFactory({ ...input, injected: factory }),
      ).toThrow('own filesystem boundary');
      expect(() =>
        resolveBridgeFsFactory({ ...input, boundWorkspaces: [anchor, root] }),
      ).toThrow('own filesystem boundary');
      await fsp.unlink(descriptor);
      expect(() => resolveBridgeFsFactory(input)).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Guards the seam between the documented env var and the daemon: every
  // production call site omits `newFileMode`, so `resolveBridgeFsFactory`
  // must derive the policy from `process.env` itself. A regression that
  // hard-codes the default here would silently disable the knob while every
  // injected-`newFileMode` unit test stayed green.
  //
  // 日本語
  // ドキュメント化された環境変数とデーモンの間の継ぎ目（seam）を守るテスト: 本番の呼び出し元はすべて
  // `newFileMode` を省略するので、`resolveBridgeFsFactory` 自身が `process.env` から方針を導出しなければならない。
  // ここで既定値を直書きするような退行が起きると、`newFileMode` を注入する単体テストはすべて緑のまま、
  // この設定項目（knob）だけが黙って無効になってしまう。
  // 【補足】umask を 0o002 に一時変更し、system 方針で新規作成したファイルのモードが 0o664 になることを
  // 実ファイルの lstat で確認する。process.umask() は変更前の値を返すので、finally で元に戻す。
  // Windows ではファイルモードの概念が異なるため、POSIX 以外では何もせず終える。
  it('derives the policy from process.env when newFileMode is not injected', async () => {
    if (!isPosix) return;
    const scratch = await mkScratch();
    const prevEnv = process.env['QWEN_SERVE_NEW_FILE_MODE'];
    const prevUmask = process.umask(0o002);
    process.env['QWEN_SERVE_NEW_FILE_MODE'] = 'system';
    try {
      const factory = resolveBridgeFsFactory({
        boundWorkspaces: [scratch],
        trusted: true,
      });
      const fs = factory.forRequest({ route: 'TEST /op' });
      const resolved = await fs.resolve('env-wired.txt', 'write');
      const out = await fs.writeTextOverwrite(resolved, 'hello\n');
      expect(out.created).toBe(true);
      const st = await fsp.lstat(resolved as string);
      // system policy: 0o666 & ~umask(0o002) = 0o664, not the 0o600 default.
      // system 方針: 0o666 & ~umask(0o002) = 0o664 となり、既定の 0o600 ではない。
      expect(st.mode & 0o7777).toBe(0o664);
    } finally {
      if (prevEnv === undefined) {
        delete process.env['QWEN_SERVE_NEW_FILE_MODE'];
      } else {
        process.env['QWEN_SERVE_NEW_FILE_MODE'] = prevEnv;
      }
      process.umask(prevUmask);
    }
  });

  it('keeps the fail-closed 0600 default when the env var is unset', async () => {
    // Mirror half of the seam guard above: with the variable unset the SAME
    // production seam must resolve to the fail-closed `owner` policy. A
    // regression that makes the unset default resolve to `system` flips
    // every agent-created new file to umask-derived modes (0o664 under
    // umask 0o002) with no warning — and only this test catches it.
    // 上の継ぎ目ガードと対になる半分: 環境変数が未設定のとき、同じ本番の継ぎ目はフェイルクローズドな
    // `owner` 方針に解決されなければならない。未設定時の既定が `system` に解決されるような退行が起きると、
    // エージェントが新規作成するすべてのファイルが警告なしに umask 由来のモード（umask 0o002 なら 0o664）に
    // 変わってしまう — そしてそれを検知できるのはこのテストだけである。
    if (!isPosix) return;
    const scratch = await mkScratch();
    const prevEnv = process.env['QWEN_SERVE_NEW_FILE_MODE'];
    const prevUmask = process.umask(0o002);
    delete process.env['QWEN_SERVE_NEW_FILE_MODE'];
    try {
      const factory = resolveBridgeFsFactory({
        boundWorkspaces: [scratch],
        trusted: true,
      });
      const fs = factory.forRequest({ route: 'TEST /op' });
      const resolved = await fs.resolve('default-policy.txt', 'write');
      const out = await fs.writeTextOverwrite(resolved, 'default\n');
      expect(out.created).toBe(true);
      const st = await fsp.lstat(resolved as string);
      expect(st.mode & 0o7777).toBe(0o600);
    } finally {
      if (prevEnv === undefined) {
        delete process.env['QWEN_SERVE_NEW_FILE_MODE'];
      } else {
        process.env['QWEN_SERVE_NEW_FILE_MODE'] = prevEnv;
      }
      process.umask(prevUmask);
    }
  });
});

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ShellSnapshot.ts の結合寄りテスト。spawn をモックせず、実際に /bin/bash を起動して
// スナップショットファイルを作り、その中身と「source して本当に使えるか」を確認する。
// 対象: 保存先ディレクトリの設定、createAndSaveSnapshot、deleteSnapshot、snapshotExists、
// ripgrep（rg）のシェル統合（createRipgrepShellIntegration）、PATH の取り込み。
// スナップショットは utils/shell/bashProvider.ts がシェルコマンド実行の高速化に使う。
// プロセス起動方法やタイムアウトのモックテストは ShellSnapshot.spawn.test.ts を参照。
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { getConfigHomeDir } from '../paths.js';

import {
  createAndSaveSnapshot,
  createRipgrepShellIntegration,
  deleteSnapshot,
  snapshotExists,
  setSnapshotsDir,
  getSnapshotsDir,
  _resetSnapshotsDirForTest,
} from './ShellSnapshot.js';

// Skip on Windows — snapshot targets POSIX shells.
// Windows ではスキップする。スナップショットは POSIX シェル（bash/zsh）向けの機能のため。
const isWindows = os.platform() === 'win32';
// 【補足】条件に応じて describe / describe.skip を切り替える小技。describeUnix(...) は Windows では丸ごとスキップされる。
const describeUnix = isWindows ? describe.skip : describe;

describeUnix('ShellSnapshot', () => {
  let tmpDir: string;

  // 【補足】テストごとに一時ディレクトリを作り、そこをスナップショット保存先にする（ユーザーの設定ディレクトリを汚さない）。
  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'snapshot-test-'));
    setSnapshotsDir(tmpDir);
  });

  afterEach(async () => {
    _resetSnapshotsDirForTest();
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  // ── getSnapshotsDir / setSnapshotsDir ──────────────────────────────
  // 保存先ディレクトリの取得・設定

  // 【補足】既定は <設定ルート>/shell-snapshots/、setSnapshotsDir で上書き、テスト用リセットで既定に戻ることを確認する。
  describe('getSnapshotsDir / setSnapshotsDir', () => {
    it('defaults to <config-root>/shell-snapshots/', () => {
      _resetSnapshotsDirForTest();
      const dir = getSnapshotsDir();
      expect(dir).toBe(path.join(getConfigHomeDir(), 'shell-snapshots'));
    });

    it('uses custom dir when set', () => {
      setSnapshotsDir('/tmp/custom-snapshots');
      expect(getSnapshotsDir()).toBe('/tmp/custom-snapshots');
    });

    it('resets to default after _resetSnapshotsDirForTest', () => {
      setSnapshotsDir('/tmp/custom');
      _resetSnapshotsDirForTest();
      expect(getSnapshotsDir()).toBe(
        path.join(getConfigHomeDir(), 'shell-snapshots'),
      );
    });
  });

  // ── createAndSaveSnapshot ──────────────────────────────────────────
  // スナップショット作成

  describe('createAndSaveSnapshot', () => {
    // 【補足】成功時は保存先配下に snapshot-bash-<時刻>-<乱数>.sh というファイルパスが返ることを確認する。
    it('creates a snapshot file for bash', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      expect(result).toContain(tmpDir);
      expect(result).toContain('snapshot-bash-');
      expect(result).toMatch(/\.sh$/);
    });

    it('creates a snapshot file for zsh (if available)', async () => {
      // Check if zsh exists on this system
      // このシステムに zsh があるか確認する
      try {
        await access('/bin/zsh');
      } catch {
        // zsh not available, skip
        // zsh がなければスキップ（何も検証せず終了）
        return;
      }
      const result = await createAndSaveSnapshot('/bin/zsh');
      expect(result).toBeDefined();
      expect(result).toContain('snapshot-zsh-');
    });

    // 【補足】以降のコマンドが同じ PATH で動くよう、export PATH= が書かれることを確認する。
    it('snapshot file contains PATH export', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      expect(content).toContain('export PATH=');
    });

    // 【補足】スナップショットは既存のエイリアスを全消去（unalias -a）してから再定義するので、その行があることを確認する。
    it('snapshot file contains unalias -a', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      expect(content).toContain('unalias -a');
    });

    it('snapshot file contains shell options or expand_aliases', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      // When config file exists: has "# Shell Options" section
      // When no config file: has "shopt -s expand_aliases" directly
      // （日本語）設定ファイルがある場合は「# Shell Options」セクションを持つ。
      // 設定ファイルがない場合は「shopt -s expand_aliases」を直接持つ。
      // 【補足】expand_aliases は非対話 bash でエイリアスを有効にするのに必要。
      expect(
        content.includes('# Shell Options') ||
          content.includes('shopt -s expand_aliases'),
      ).toBe(true);
    });

    it('snapshot file contains functions section when config exists', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      // Functions section is only present when user has a config file
      // Just verify the snapshot is not empty and has expected structure
      // （日本語）関数セクションはユーザーが設定ファイルを持っているときだけ存在する。
      // ここではスナップショットが空でなく、期待される構造（ヘッダー行）を持つことだけを確認する。
      expect(content).toContain('# Snapshot file');
      expect(content.length).toBeGreaterThan(50);
    });

    it('snapshot file contains unalias line', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      expect(content).toContain('unalias -a');
    });

    // 【補足】存在しないシェルを指定すると例外ではなく undefined（＝失敗、呼び出し側は login シェルにフォールバック）を返すことを確認する。
    it('returns undefined for non-existent shell', async () => {
      const result = await createAndSaveSnapshot('/nonexistent/shell/binary');
      expect(result).toBeUndefined();
    });

    // 【補足】タイムスタンプ＋乱数でファイル名を作るため、連続呼び出しでも別のファイルになることを確認する。
    it('creates unique filenames per call', async () => {
      const result1 = await createAndSaveSnapshot('/bin/bash');
      const result2 = await createAndSaveSnapshot('/bin/bash');
      expect(result1).toBeDefined();
      expect(result2).toBeDefined();
      expect(result1).not.toBe(result2);
    });
  });

  // ── deleteSnapshot ─────────────────────────────────────────────────
  // スナップショット削除

  describe('deleteSnapshot', () => {
    // 【補足】既存ファイルが削除されること、存在しないファイルでも例外を投げないこと（後始末で安全に呼べるように）を確認する。
    it('deletes an existing snapshot file', async () => {
      const filePath = path.join(tmpDir, 'test-snapshot.sh');
      await writeFile(filePath, '# test snapshot');

      await deleteSnapshot(filePath);

      let exists = true;
      try {
        await access(filePath);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
    });

    it('does not throw for non-existent file', async () => {
      await expect(
        deleteSnapshot('/nonexistent/snapshot.sh'),
      ).resolves.toBeUndefined();
    });
  });

  // ── snapshotExists ─────────────────────────────────────────────────
  // スナップショットの存在確認

  describe('snapshotExists', () => {
    it('returns true for an existing file', async () => {
      const filePath = path.join(tmpDir, 'existing.sh');
      await writeFile(filePath, '# test');
      expect(await snapshotExists(filePath)).toBe(true);
    });

    it('returns false for a non-existent file', async () => {
      expect(await snapshotExists(path.join(tmpDir, 'nonexistent.sh'))).toBe(
        false,
      );
    });

    it('returns false after deleteSnapshot', async () => {
      const filePath = path.join(tmpDir, 'to-delete.sh');
      await writeFile(filePath, '# test');
      expect(await snapshotExists(filePath)).toBe(true);

      await deleteSnapshot(filePath);
      expect(await snapshotExists(filePath)).toBe(false);
    });
  });

  // ── Snapshot sourcing integration ──────────────────────────────────
  // スナップショットを source する結合テスト

  describe('snapshot sourcing', () => {
    it('created snapshot is sourceable by bash', async () => {
      const snapshotPath = await createAndSaveSnapshot('/bin/bash');
      expect(snapshotPath).toBeDefined();

      // Verify the snapshot can be sourced without error
      // スナップショットがエラーなく source できることを確認する
      const { stderr } = await promisify(execFile)('/bin/bash', [
        '-c',
        `source '${snapshotPath}'`,
      ]);
      // No fatal errors expected (warnings are OK)
      // 致命的なエラーは出ないこと（警告は許容）
      expect(stderr).not.toContain('syntax error');
    });

    // 【補足】.bashrc の関数がスナップショットに正しく保存されるかを、実際に source して実行することで確認する。
    // - 引用符・$・バックスラッシュ・ヒアドキュメントを含む関数も壊れずに再現される
    // - _ で始まる補完用の内部関数（_private_completion）は除外される一方、__git_ のようなヘルパーは残る
    // - 関数ごとに base64 デコード用プロセスを起動しない（大量の関数があっても遅くならない）
    // - 一時ファイル .capture が後片付けされている
    // os.homedir を一時ディレクトリに差し替えて、テスト用 .bashrc を読ませている。
    it('preserves bash functions without per-function base64 processes', async () => {
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      await writeFile(
        path.join(tmpDir, '.bashrc'),
        [
          'snapshot_special() {',
          `  local value='single "double" $dollar \\slash'`,
          `  printf '%s\\n' "$value"`,
          `  cat <<'SNAPSHOT_HEREDOC'`,
          `literal $HOME "$(not-run)" 'single' \\slash`,
          'SNAPSHOT_HEREDOC',
          '}',
          '_private_completion() { printf "excluded\\n"; }',
          '__git_snapshot_helper() { printf "double-helper\\n"; }',
          '',
        ].join('\n'),
      );

      const snapshotPath = await createAndSaveSnapshot('/bin/bash');
      expect(snapshotPath).toBeDefined();

      const content = await readFile(snapshotPath!, 'utf-8');
      expect(content).toMatch(/snapshot_special \(\)\s*\{/);
      expect(content).toMatch(/__git_snapshot_helper \(\)\s*\{/);
      expect(content).not.toContain('_private_completion');
      expect(content).not.toContain('base64 -d');
      await expect(access(`${snapshotPath}.capture`)).rejects.toThrow();

      const { stdout, stderr } = await promisify(execFile)(
        '/bin/bash',
        [
          '--noprofile',
          '--norc',
          '-c',
          [
            'source "$1"',
            'snapshot_special',
            '__git_snapshot_helper',
            'if builtin declare -F _private_completion >/dev/null; then exit 42; fi',
          ].join('; '),
          '_',
          snapshotPath!,
        ],
      );

      expect(stderr).not.toContain('syntax error');
      expect(stdout).toBe(
        [
          'single "double" $dollar \\slash',
          `literal $HOME "$(not-run)" 'single' \\slash`,
          'double-helper',
          '',
        ].join('\n'),
      );
    });

    // 【補足】shopt / set -o のシェルオプションとエイリアスが保存され、source 後に有効になることを確認する。
    // --noprofile --norc で実行し、ユーザーの設定ではなくスナップショットだけで再現されていることを確かめる。
    it('preserves bash options and aliases captured with builtins', async () => {
      vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
      await writeFile(
        path.join(tmpDir, '.bashrc'),
        [
          'shopt -s nullglob',
          'set -o noclobber',
          `alias snapshot_alias='printf "%s\\\\n" "value with spaces"'`,
          '',
        ].join('\n'),
      );

      const snapshotPath = await createAndSaveSnapshot('/bin/bash');
      expect(snapshotPath).toBeDefined();

      const content = await readFile(snapshotPath!, 'utf-8');
      expect(content).toContain('shopt -s nullglob');
      expect(content).toContain('set -o noclobber');
      expect(content).toContain('alias -- snapshot_alias=');

      const { stdout, stderr } = await promisify(execFile)(
        '/bin/bash',
        [
          '--noprofile',
          '--norc',
          '-c',
          [
            'source "$1"',
            'shopt -q nullglob || exit 40',
            '[[ -o noclobber ]] || exit 41',
            'eval snapshot_alias',
          ].join('; '),
          '_',
          snapshotPath!,
        ],
      );

      expect(stderr).not.toContain('syntax error');
      expect(stdout).toBe('value with spaces\n');
    });
  });

  // ── createRipgrepShellIntegration ──────────────────────────────────
  // ripgrep のシェル統合

  describe('createRipgrepShellIntegration', () => {
    // 【補足】rg を使えるようにする方法は 2 種類: 通常は alias、Bun 単一実行ファイル同梱時は ARGV0 を切り替えて
    // 同梱の rg を呼ぶシェル関数。どちらになるかは実行環境次第なので、両方を許容して検証する。
    it('returns an alias or function type', () => {
      const result = createRipgrepShellIntegration();
      expect(['alias', 'function']).toContain(result.type);
      expect(result.snippet).toBeTruthy();
    });

    it('alias snippet contains a path-like string', () => {
      const result = createRipgrepShellIntegration();
      if (result.type === 'alias') {
        // Should be a quoted path or bare command name (e.g. 'rg' or '/path/to/rg')
        // （日本語）クォートされたパス、または裸のコマンド名（例: 'rg' や '/path/to/rg'）であるべき
        expect(result.snippet.length).toBeGreaterThan(0);
      }
    });

    it('function snippet contains ARGV0 dispatch when type is function', () => {
      const result = createRipgrepShellIntegration();
      if (result.type === 'function') {
        expect(result.snippet).toContain('function rg {');
        expect(result.snippet).toContain('ARGV0=');
        expect(result.snippet).toContain('"$@"');
      }
    });
  });

  // ── ripgrep integration in snapshot content ────────────────────────
  // スナップショット内容に含まれる ripgrep 統合

  describe('ripgrep integration in snapshot', () => {
    // 【補足】ユーザー環境に rg が既にあれば上書きしないよう、「command -v rg」で有無を確認する条件分岐が入ることを確認する。
    it('snapshot contains rg availability check', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      expect(content).toContain('# Check for rg availability');
      expect(content).toContain('command -v rg');
    });

    it('snapshot contains rg alias or function inside conditional', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      // Should contain either an alias or a function definition for rg
      // rg のエイリアスか関数定義のどちらかを含むべき
      const hasAlias = content.includes('alias rg=');
      const hasFunction = content.includes('function rg {');
      expect(hasAlias || hasFunction).toBe(true);
    });

    it('rg conditional block is properly closed with fi', async () => {
      const result = await createAndSaveSnapshot('/bin/bash');
      expect(result).toBeDefined();
      const content = await readFile(result!, 'utf-8');
      // The 'if ! ...; then' block must be closed with 'fi'
      // 'if ! ...; then' ブロックは 'fi' で閉じられていなければならない（構文エラー防止）
      const ifIndex = content.indexOf('if ! (unalias rg');
      const fiIndex = content.indexOf('fi', ifIndex);
      expect(ifIndex).toBeGreaterThan(-1);
      expect(fiIndex).toBeGreaterThan(ifIndex);
    });
  });
});

// ── PATH capture in snapshot script ────────────────────────────────
// スナップショットスクリプトにおける PATH の取り込み

// 【補足】getPlatform は本物の実装を呼ぶ vi.fn() で包む（必要なら個別テストで戻り値を差し替えられるようにする）。
vi.mock('../platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../platform.js')>();
  return { ...actual, getPlatform: vi.fn(() => actual.getPlatform()) };
});

describeUnix('ShellSnapshot — PATH capture', () => {
  // 【補足】空白や $ を含む「壊れやすい」PATH を番兵値（sentinel）として使い、クォート処理を検証する。
  const sentinel =
    '/sentinel/bin:/test/with spaces:/test/with$dollar:/usr/bin:/bin';
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'snapshot-path-'));
    setSnapshotsDir(tmpDir);
  });

  afterEach(async () => {
    _resetSnapshotsDirForTest();
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】PATH はシェル内部で .bashrc により書き換えられた $PATH ではなく、Node プロセスの process.env.PATH から取ることを確認する。
  // vi.stubEnv で環境変数を一時的に差し替える（afterEach の restoreAllMocks とは別に vitest が戻す）。
  it('snapshot PATH comes from process.env.PATH, not shell-internal $PATH', async () => {
    vi.stubEnv('PATH', sentinel);

    const result = await createAndSaveSnapshot('/bin/bash');
    expect(result).toBeDefined();
    const content = await readFile(result!, 'utf-8');

    expect(content).toContain('/sentinel/bin');
    expect(content).toContain('/test/with spaces');
    expect(content).toContain('/test/with$dollar');
  });

  // 【補足】source 後の $PATH が番兵値と 1 文字も違わないこと（空白・$ が正しくエスケープされている）を確認する。
  it('snapshot PATH is sourceable and reproduces the exact value', async () => {
    vi.stubEnv('PATH', sentinel);

    const snapshotPath = await createAndSaveSnapshot('/bin/bash');
    expect(snapshotPath).toBeDefined();

    const { stdout } = await promisify(execFile)('/bin/bash', [
      '-c',
      `source '${snapshotPath}' && printf '%s' "$PATH"`,
    ]);
    expect(stdout).toBe(sentinel);
  });

  // 【補足】export PATH= の行が $PATH 参照を含まない（実行時に展開されず、固定値が書かれている）ことを確認する。
  it('snapshot does not contain un-expanded $PATH variable reference', async () => {
    const result = await createAndSaveSnapshot('/bin/bash');
    expect(result).toBeDefined();
    const content = await readFile(result!, 'utf-8');
    const pathLine = content
      .split('\n')
      .find((line) => line.trimStart().startsWith('export PATH='));

    expect(pathLine).toBeDefined();
    expect(pathLine).not.toMatch(/\$PATH\b/);
    expect(pathLine).not.toContain('${PATH}');
  });
});

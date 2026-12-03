/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import * as tar from 'tar';
import {
  acquireLock,
  rollbackStandaloneUpdate,
  ensureBinWrapper,
  ensurePathInShellRc,
  cleanupFirstTimeMigrationArtifacts,
  performStandaloneUpdate,
  prepareStandaloneUpdate,
  isSafeTarEntryPath,
  isSafeTarEntry,
  isSafeTarLinkTarget,
} from './standalone-update.js';
import { getInstallationInfo } from '../utils/installationInfo.js';

// 【補足】このファイルの役割: ./standalone-update.ts（npm を使わない「スタンドアロン版」インストール
// ＝Node/Bun ランタイム同梱アーカイブを ~/.local/lib/qwen-code などに展開したもの、の自己更新）を、
// 実際の一時ディレクトリ・実際の tar アーカイブを使って検証する大規模な結合寄りの単体テスト。
// 主な検証対象:
//   - rollbackStandaloneUpdate: 更新前の版（<dir>.old）への巻き戻し（/doctor から使われる）
//   - ensureBinWrapper / ensurePathInShellRc: ~/.local/bin/qwen ラッパーとシェルの PATH 設定
//   - performStandaloneUpdate / prepareStandaloneUpdate: ダウンロード → チェックサム・署名検証 →
//     安全な展開 → スモークテスト → 入れ替え、の全体フローと各種失敗時の後始末
//   - isSafeTarEntryPath / isSafeTarEntry / isSafeTarLinkTarget: パストラバーサル等の攻撃対策
//   - acquireLock: 同時更新を防ぐロックファイル
// ネットワークは undici の fetch をモックして差し替え、HOME は一時ディレクトリに向けて
// 実ユーザーの環境を汚さないようにしている。

// 【補足】ダウンロードに使う fetch のモック。本体は ../utils/load-undici.js 経由で undici を
// 遅延読み込みするので、そのローダーごと差し替える。
const mockFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/load-undici.js', () => ({
  loadUndici: async () => ({ fetch: mockFetch }),
}));

// Arms rmSync failures for specific paths only; every other call delegates.
// (The ESM namespace cannot be spied on directly, so this is the seam.)
// 特定のパスに対してだけ rmSync を失敗させる仕掛け。それ以外の呼び出しは本物に委譲する。
// （ESM の名前空間オブジェクトは直接 spyOn できないので、ここを差し込み口にしている。）
// 【補足】Windows でファイルがロックされて削除できない（EBUSY）状況を再現し、後始末に失敗しても
// 更新処理が正しく振る舞うかを検証するために使う。smoke=true にすると、スモークテスト用の
// 一時ディレクトリ（接頭辞 qwen-code-smoke-）が作られた時点で自動的に失敗対象に加える。
// allocations.prefixes は mkdtempSync に渡された接頭辞の記録（どの一時ディレクトリが作られたかの検証用）。
const rmSyncFailures = vi.hoisted(() => ({
  targets: [] as string[],
  smoke: false,
}));
const allocations = vi.hoisted(() => ({ prefixes: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdtempSync: (...args: Parameters<typeof actual.mkdtempSync>) => {
      allocations.prefixes.push(String(args[0]));
      const directory = actual.mkdtempSync(...args);
      if (
        rmSyncFailures.smoke &&
        String(args[0]).endsWith('qwen-code-smoke-')
      ) {
        rmSyncFailures.targets.push(directory);
      }
      return directory;
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      const target = String(args[0]);
      if (rmSyncFailures.targets.includes(target)) {
        throw new Error(`EBUSY: resource busy or locked at ${target}`);
      }
      return actual.rmSync(...args);
    },
  };
});

describe('standalone-update', () => {
  let testRoot: string;
  let tempDir: string;

  // 【補足】各テストごとに新しい一時ディレクトリを作り、HOME をそこへ向ける（vi.stubEnv）。
  // SHELL を空にしてシェル rc ファイルへの追記を抑止し、更新元 URL や署名必須の環境変数も
  // 未設定にして、開発者の環境変数がテスト結果に影響しないようにする。
  beforeEach(() => {
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-update-test-'));
    tempDir = path.join(testRoot, 'work');
    fs.mkdirSync(tempDir);
    vi.stubEnv('HOME', testRoot);
    vi.stubEnv('SHELL', '');
    vi.stubEnv('QWEN_UPDATE_BASE_URL', undefined);
    vi.stubEnv('QWEN_REQUIRE_SIGNATURE', undefined);
    mockFetch.mockReset();
  });

  afterEach(() => {
    fs.rmSync(testRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  // 【補足】rollbackStandaloneUpdate: 更新時に退避した旧版 <dir>.old と現在の版を入れ替える。
  // /doctor コマンド（ui/commands/doctorCommand.ts）から呼ばれる。結果は
  // { ok: true } または { ok: false, reason } の判別可能なユニオン型（discriminated union）。
  describe('rollbackStandaloneUpdate', () => {
    // 【補足】巻き戻し先（.old）が無ければ 'no-old' で失敗する。
    it('returns no-old when .old directory does not exist', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      fs.mkdirSync(standaloneDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
        }),
      );

      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(false);
      expect(result).toHaveProperty('reason', 'no-old');
    });

    // 【補足】.old はあっても manifest.json が無ければ、正規のインストールと判断できないので失敗する。
    it('returns no-manifest when .old directory has no manifest.json', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
        }),
      );

      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(false);
      expect(result).toHaveProperty('reason', 'no-manifest');
    });

    // 【補足】正常系: 現在（0.17.0, marker=new）と .old（0.16.2, marker=old）を入れ替え、
    // 巻き戻し後は .old が残らないことを確認する。
    it('swaps current with .old directory on valid rollback', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);

      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
          version: '0.17.0',
        }),
      );
      fs.writeFileSync(path.join(standaloneDir, 'marker.txt'), 'new');

      fs.writeFileSync(
        path.join(oldDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
          version: '0.16.2',
        }),
      );
      fs.writeFileSync(path.join(oldDir, 'marker.txt'), 'old');

      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(true);

      const manifest = JSON.parse(
        fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf-8'),
      );
      expect(manifest.version).toBe('0.16.2');
      expect(
        fs.readFileSync(path.join(standaloneDir, 'marker.txt'), 'utf-8'),
      ).toBe('old');
      expect(fs.existsSync(oldDir)).toBe(false);
    });

    // 【補足】.old の manifest.json が空オブジェクトでも、存在すれば巻き戻しは成功する。
    it('succeeds even with minimal manifest in .old', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);

      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.17.0' }),
      );
      fs.writeFileSync(path.join(oldDir, 'manifest.json'), '{}');

      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(true);
    });
  });

  // 【補足】ensureBinWrapper: ~/.local/bin/qwen（Windows は qwen.cmd）というラッパースクリプトを作る。
  // ラッパーはインストール先のランタイム（node / bun）とエントリポイントを起動するだけの小さな
  // スクリプトで、PATH 上に置かれることでユーザーが `qwen` と打てるようになる。
  describe('ensureBinWrapper', () => {
    // 【補足】ソースコード自体を読み、Windows の遅延入れ替え用 .bat スクリプトに、ランチャー終了待ち
    // 専用のリトライカウンター（LAUNCHER_TRIES）があることを確認する。Windows では実行中の exe を
    // 置き換えられないため、終了を待ってから入れ替える。その待ち回数を他の待ちと共有すると
    // 早期に打ち切られる恐れがあるので、独立した予算にしていることを固定する。
    it('uses an independent launcher wait budget in the deferred Windows swap script', () => {
      const source = fs.readFileSync(
        path.resolve('src/ui/standalone-update.ts'),
        'utf8',
      );

      expect(source).toContain('set /a TRIES=0');
      expect(source).toContain('set /a LAUNCHER_TRIES=0');
      expect(source).toContain('goto wait_launcher');
    });

    // Unix wrapper test relies on POSIX file permissions (mode bits) and
    // the SHELL env var, neither of which behave consistently on Windows.
    // Unix ラッパーのテストは POSIX のファイル権限（モードビット）と SHELL 環境変数に依存するが、
    // どちらも Windows では一貫して動かない。
    // 【補足】it.skipIf(条件) は条件が真ならそのテストをスキップする vitest の構文。
    it.skipIf(process.platform === 'win32')(
      'creates a Unix shell wrapper script',
      () => {
        const libDir = path.join(tempDir, '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        fs.mkdirSync(standaloneDir, { recursive: true });

        // Isolate HOME so ensurePathInShellRc doesn't touch real shell rc
        // HOME を隔離し、ensurePathInShellRc が本物のシェル rc ファイルに触れないようにする。
        const origHome = process.env['HOME'];
        const origShell = process.env['SHELL'];
        process.env['HOME'] = tempDir;
        process.env['SHELL'] = '/bin/zsh';
        try {
          ensureBinWrapper(standaloneDir, 'darwin-arm64');
        } finally {
          process.env['HOME'] = origHome;
          process.env['SHELL'] = origShell;
        }

        const wrapperPath = path.join(tempDir, '.local', 'bin', 'qwen');
        expect(fs.existsSync(wrapperPath)).toBe(true);
        const content = fs.readFileSync(wrapperPath, 'utf-8');
        expect(content).toContain('#!/usr/bin/env sh');
        expect(content).toContain(standaloneDir);
        // 【補足】0o111 は実行権限ビット（owner/group/other の x）。いずれかが立っていれば実行可能。
        const mode = fs.statSync(wrapperPath).mode;
        expect(mode & 0o111).toBeGreaterThan(0);
      },
    );

    // 【補足】ターゲットが win-x64 なら、.cmd 形式（バッチファイル）のラッパーを作る。
    it('creates a Windows cmd wrapper', () => {
      const libDir = path.join(tempDir, '.local', 'lib');
      const standaloneDir = path.join(libDir, 'qwen-code');
      fs.mkdirSync(standaloneDir, { recursive: true });

      ensureBinWrapper(standaloneDir, 'win-x64');

      const wrapperPath = path.join(tempDir, '.local', 'bin', 'qwen.cmd');
      expect(fs.existsSync(wrapperPath)).toBe(true);
      const content = fs.readFileSync(wrapperPath, 'utf-8');
      expect(content).toContain('@echo off');
    });

    it.skipIf(process.platform === 'win32')(
      // 【補足】パスはシェルのシングルクォートで囲んで埋め込むので、パス中の ' は '\'' に
      // エスケープする必要がある（シェルインジェクションと起動失敗の防止）。
      'escapes single quotes in Unix wrapper paths',
      () => {
        const libDir = path.join(tempDir, "o'brien", '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        fs.mkdirSync(standaloneDir, { recursive: true });

        const origHome = process.env['HOME'];
        const origShell = process.env['SHELL'];
        process.env['HOME'] = tempDir;
        process.env['SHELL'] = '/bin/zsh';
        try {
          ensureBinWrapper(standaloneDir, 'linux-x64');
        } finally {
          process.env['HOME'] = origHome;
          process.env['SHELL'] = origShell;
        }

        const wrapperPath = path.join(
          tempDir,
          "o'brien",
          '.local',
          'bin',
          'qwen',
        );
        const content = fs.readFileSync(wrapperPath, 'utf-8');
        expect(content).toContain("o'\\''brien");
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】シングルクォート内では $ などのメタ文字は展開されないので、そのまま埋め込んでよい。
      'allows shell metacharacters in single-quoted Unix wrapper paths',
      () => {
        const libDir = path.join(tempDir, 'with$dollar', '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        fs.mkdirSync(standaloneDir, { recursive: true });

        const origHome = process.env['HOME'];
        const origShell = process.env['SHELL'];
        process.env['HOME'] = tempDir;
        process.env['SHELL'] = '/bin/zsh';
        try {
          ensureBinWrapper(standaloneDir, 'linux-x64');
        } finally {
          process.env['HOME'] = origHome;
          process.env['SHELL'] = origShell;
        }

        const wrapperPath = path.join(
          tempDir,
          'with$dollar',
          '.local',
          'bin',
          'qwen',
        );
        const content = fs.readFileSync(wrapperPath, 'utf-8');
        expect(content).toContain('with$dollar');
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】ユーザーが自分で置いた（または既に正しい）ラッパーは上書きしない。
      'does not overwrite existing wrapper',
      () => {
        const libDir = path.join(tempDir, '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        const binDir = path.join(tempDir, '.local', 'bin');
        fs.mkdirSync(standaloneDir, { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        const origHome = process.env['HOME'];
        const origShell = process.env['SHELL'];
        process.env['HOME'] = tempDir;
        process.env['SHELL'] = '/bin/zsh';

        const wrapperPath = path.join(binDir, 'qwen');
        fs.writeFileSync(wrapperPath, 'existing-content', { mode: 0o755 });

        try {
          ensureBinWrapper(standaloneDir, 'linux-x64');
          expect(fs.readFileSync(wrapperPath, 'utf-8')).toBe(
            'existing-content',
          );
        } finally {
          process.env['HOME'] = origHome;
          process.env['SHELL'] = origShell;
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】既存ラッパーが、新しいインストールには存在しないランチャー（bin/qwen）を指している場合は、
      // 起動できなくなるのでラッパーを作り直し、ランタイム + lib/cli-entry.js を直接起動する形にする。
      'refreshes a wrapper that targets a launcher the activated tree lacks',
      () => {
        const libDir = path.join(tempDir, '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        const binDir = path.join(tempDir, '.local', 'bin');
        fs.mkdirSync(path.join(standaloneDir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(standaloneDir, 'lib', 'cli-entry.js'), '');
        fs.mkdirSync(path.join(standaloneDir, 'node', 'bin'), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(standaloneDir, 'node', 'bin', 'node'),
          '#!/bin/sh\n',
          { mode: 0o755 },
        );
        fs.mkdirSync(binDir, { recursive: true });
        const wrapperPath = path.join(binDir, 'qwen');
        fs.writeFileSync(
          wrapperPath,
          `#!/usr/bin/env sh\nexec '${standaloneDir}/bin/qwen' "$@"\n`,
          { mode: 0o755 },
        );

        const origHome = process.env['HOME'];
        const origShell = process.env['SHELL'];
        process.env['HOME'] = tempDir;
        process.env['SHELL'] = '/bin/zsh';
        try {
          ensureBinWrapper(standaloneDir, 'linux-x64');
        } finally {
          process.env['HOME'] = origHome;
          process.env['SHELL'] = origShell;
        }

        const content = fs.readFileSync(wrapperPath, 'utf-8');
        expect(content).toContain(
          path.join(standaloneDir, 'lib', 'cli-entry.js'),
        );
        expect(content).not.toContain(path.join(standaloneDir, 'bin', 'qwen'));
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】ランチャーの無いアーカイブ構成でも、生成したラッパーを実際に実行して、
      // node に「エントリポイント + ユーザーの引数」がそのまま渡ることを確認する。偽の node は
      // 受け取った引数をファイル（argv.txt）に書き出すだけのシェルスクリプト。
      'launches the installed entry point when the archive has no launcher',
      () => {
        const libDir = path.join(tempDir, '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        fs.mkdirSync(path.join(standaloneDir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(standaloneDir, 'lib', 'cli-entry.js'), '');
        fs.mkdirSync(path.join(standaloneDir, 'node', 'bin'), {
          recursive: true,
        });
        const marker = path.join(tempDir, 'argv.txt');
        fs.writeFileSync(
          path.join(standaloneDir, 'node', 'bin', 'node'),
          `#!/bin/sh\nprintf '%s\\n' "$@" > '${marker}'\n`,
          { mode: 0o755 },
        );

        const origHome = process.env['HOME'];
        const origShell = process.env['SHELL'];
        process.env['HOME'] = tempDir;
        process.env['SHELL'] = '/bin/zsh';
        try {
          ensureBinWrapper(standaloneDir, 'linux-x64');
        } finally {
          process.env['HOME'] = origHome;
          process.env['SHELL'] = origShell;
        }

        execFileSync(path.join(tempDir, '.local', 'bin', 'qwen'), [
          '--target-version',
          '1.2.3',
        ]);
        expect(fs.readFileSync(marker, 'utf8').trim().split('\n')).toEqual([
          path.join(standaloneDir, 'lib', 'cli-entry.js'),
          '--target-version',
          '1.2.3',
        ]);
      },
    );

    // 【補足】Windows + Bun ランタイムの場合: bun.exe でエントリポイントを起動し、OpenTUI レンダラーを
    // 指定する環境変数を設定する。`call "...` で別バッチを呼ぶ形ではないことも確認する。
    it('writes a cmd wrapper that runs the entry point when the launcher is absent', () => {
      const libDir = path.join(tempDir, '.local', 'lib');
      const standaloneDir = path.join(libDir, 'qwen-code');
      fs.mkdirSync(path.join(standaloneDir, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(standaloneDir, 'lib', 'cli-entry.js'), '');
      fs.mkdirSync(path.join(standaloneDir, 'bun'), { recursive: true });
      fs.writeFileSync(path.join(standaloneDir, 'bun', 'bun.exe'), '');

      ensureBinWrapper(standaloneDir, 'win-x64', 'bun');

      const wrapperPath = path.join(tempDir, '.local', 'bin', 'qwen.cmd');
      const content = fs.readFileSync(wrapperPath, 'utf-8');
      expect(content).toContain(path.join(standaloneDir, 'bun', 'bun.exe'));
      expect(content).toContain(
        path.join(standaloneDir, 'lib', 'cli-entry.js'),
      );
      expect(content).toContain('QWEN_TUI_RENDERER=opentui');
      expect(content).not.toContain('call "');
    });

    it.skipIf(process.platform === 'win32')(
      // 【補足】改行を含むパスはスクリプトに安全に埋め込めないので、ラッパー作成を拒否して例外を投げる。
      'throws when wrapper creation fails safety validation',
      () => {
        const libDir = path.join(tempDir, 'bad\npath', '.local', 'lib');
        const standaloneDir = path.join(libDir, 'qwen-code');
        fs.mkdirSync(standaloneDir, { recursive: true });

        expect(() => ensureBinWrapper(standaloneDir, 'linux-x64')).toThrow(
          'Failed to create bin wrapper',
        );
      },
    );
  });

  // 【補足】performStandaloneUpdate の入力検証とロック処理のテスト（ダウンロード前に弾くべきケース）。
  describe('performStandaloneUpdate', () => {
    // 【補足】バージョン文字列は semver 形式でなければならない（URL やパスに埋め込まれるため）。
    it('rejects invalid version format', async () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      fs.mkdirSync(standaloneDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
        }),
      );

      await expect(
        performStandaloneUpdate(standaloneDir, 'not-a-version'),
      ).rejects.toThrow('Invalid version format');
    });

    it('rejects directory without manifest as non-managed install', async () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      fs.mkdirSync(standaloneDir);
      // No manifest.json — could be user data
      // manifest.json が無い — ユーザーのデータかもしれない
      // 【補足】更新は既存ディレクトリを丸ごと入れ替えるので、qwen が管理するインストールと
      // 確認できないディレクトリには絶対に手を出さない。

      await expect(
        performStandaloneUpdate(standaloneDir, '1.0.0'),
      ).rejects.toThrow('not a Qwen Code standalone install');
    });

    // 【補足】未知のターゲット（OS-CPU の組み合わせ）ではダウンロードするファイル名が決まらないので拒否する。
    it('rejects unknown target in manifest', async () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      fs.mkdirSync(standaloneDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'freebsd-mips',
        }),
      );

      await expect(
        performStandaloneUpdate(standaloneDir, '1.0.0'),
      ).rejects.toThrow('Unknown target');
    });

    it('fails gracefully when another update is in progress', async () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const parentDir = path.dirname(standaloneDir);
      fs.mkdirSync(standaloneDir, { recursive: true });
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'darwin-arm64',
        }),
      );

      // Simulate held lock from a live process (current PID)
      // 生きているプロセス（現在のプロセスの PID）がロックを保持している状況を模擬する。
      const lockPath = path.join(parentDir, '.qwen-update.lock');
      fs.writeFileSync(lockPath, String(process.pid));

      await expect(
        performStandaloneUpdate(standaloneDir, '1.0.0'),
      ).rejects.toThrow('Another update is already in progress');

      // Clean up lock
      // ロックを片付ける
      fs.unlinkSync(lockPath);
    });

    // 【補足】前回の更新が途中で終わり、古いロック（存在しない PID 999999999）と入れ替え待ちの
    // <dir>.new が残っている状況。これを自動修復（self-heal）して更新を続行できることを確認する。
    it('self-heals a leftover pending swap behind a stale lock', async () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const parentDir = path.dirname(standaloneDir);
      fs.mkdirSync(standaloneDir, { recursive: true });
      fs.mkdirSync(`${standaloneDir}.new`);
      // Age the residue past the staleness bound: a marker-less .new only
      // heals when no in-flight swap can still own it.
      // 残骸のタイムスタンプを古さの閾値（15 分）より前にする。マーカーの無い .new は、
      // 実行中の入れ替え処理がまだ所有している可能性がない場合にだけ修復される。
      const aged = new Date(Date.now() - 16 * 60 * 1000);
      fs.utimesSync(`${standaloneDir}.new`, aged, aged);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({
          name: '@qwen-code/qwen-code',
          target: 'win-x64',
        }),
      );

      const lockPath = path.join(parentDir, '.qwen-update.lock');
      fs.writeFileSync(lockPath, '999999999');

      // No deferred bat process is alive, so the stale .new residue must not
      // block the update; it is removed and the run proceeds past the swap
      // check (it then fails for an unrelated reason: no fetch mock here).
      // 遅延実行の .bat プロセスは生きていないので、古い .new の残骸が更新を妨げてはならない。
      // 残骸は削除され、処理は入れ替えチェックの先まで進む（その後は無関係な理由、つまり
      // ここでは fetch をモックしていないために失敗する）。
      const err = await performStandaloneUpdate(standaloneDir, '1.0.0').catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain('pending swap');
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(false);
    });
  });

  // 【補足】ここから下が更新処理の本体（ダウンロード〜入れ替え）のテスト群。serveArchive() で
  // 本物の tar.gz アーカイブと SHA256SUMS を作り、mockFetch で配信するので、実際の更新フローを
  // ネットワークなしで通しで実行できる。
  describe('download sources', () => {
    const baseUrl = 'https://downloads.example.com/qwen-code';
    const filename = 'qwen-code-linux-x64.tar.gz';
    const bunFilename = 'qwen-code-linux-x64-opentui-preview.tar.gz';
    let standaloneDir: string;
    let originalManifest: string;

    beforeEach(() => {
      standaloneDir = path.join(tempDir, 'installed');
      originalManifest = JSON.stringify({
        target: 'linux-x64',
        version: '0.1.0',
      });
      fs.mkdirSync(standaloneDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        originalManifest,
      );
    });

    // 【補足】更新が失敗・中止されたときに「既存インストールが無傷で、ゴミが残っていない」ことを
    // まとめて確認するヘルパー: manifest が元のまま、.old（退避先）が作られていない、
    // ロックファイルが解放されている、一時展開ディレクトリ（.qwen-code-update-*）が残っていない。
    function expectInstallationPreserved(expectedManifest = originalManifest) {
      expect(
        fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
      ).toBe(expectedManifest);
      expect(fs.existsSync(`${standaloneDir}.old`)).toBe(false);
      expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
        false,
      );
      expect(
        fs
          .readdirSync(tempDir)
          .some((entry) => entry.startsWith('.qwen-code-update-')),
      ).toBe(false);
    }

    // 【補足】テスト用のリリースアーカイブを組み立て、mockFetch で配信するようにするヘルパー。
    // 手順:
    //   1. tempDir/fixture/qwen-code/ に manifest.json を書く（options で中身を細工できる）。
    //   2. runnable 等が指定されたら、偽のランタイム（node/bin/node などのシェルスクリプト）、
    //      lib/cli.js、lib/cli-entry.js、bin/qwen ランチャーを置き、実行可能なツリーにする。
    //      偽ランタイムは `-e`（ランタイム識別の問い合わせ）ならランタイム情報の JSON を、
    //      それ以外（スモークテストでのバージョン確認）なら reportedVersion を出力する。
    //   3. interpreterPath 指定時は本物の node/bun 実行ファイルをコピーして本当に実行させる。
    //   4. tar.gz に固め、SHA256 を計算（badChecksum なら不正な値）して SHA256SUMS を作る。
    //   5. mockFetch を、アーカイブ名や SHA256SUMS の URL に応じて応答し、それ以外は 404 を返すよう設定する。
    // options の主な意味: badChecksum=チェックサム不一致、reportedVersion=スモークテストで報告する版、
    // nameless=manifest の name を削除、binless/entryless=ランチャーやエントリポイントを省いた再梱包版、
    // omitRuntime=runtime フィールドの無い旧形式 manifest。
    async function serveArchive(
      options: {
        badChecksum?: boolean;
        runnable?: boolean;
        reportedVersion?: string;
        manifestVersion?: string;
        nameless?: boolean;
        target?: string;
        runtime?: 'node' | 'bun';
        manifest?: Record<string, unknown>;
        rawManifest?: string;
        interpreterIdentity?: string;
        interpreterPath?: string;
        interpreterExitCode?: number;
        cliSource?: string;
        binless?: boolean;
        entryless?: boolean;
        omitRuntime?: boolean;
      } = {},
    ) {
      const fixtureTarget = options.target ?? 'linux-x64';
      const archiveFilename =
        options.target || options.runtime === 'bun'
          ? `qwen-code-${fixtureTarget}${options.runtime === 'bun' ? '-opentui-preview' : ''}.tar.gz`
          : filename;
      const fixture = path.join(tempDir, 'fixture');
      fs.mkdirSync(path.join(fixture, 'qwen-code'), { recursive: true });
      const manifest: Record<string, unknown> = {
        target: fixtureTarget,
        version: options.manifestVersion ?? '1.2.3',
        name: '@qwen-code/qwen-code',
        ...(options.omitRuntime
          ? {
              nodeArchive: 'node-v22.23.2-linux-x64.tar.xz',
              createdAt: '2026-08-22T00:00:00.000Z',
            }
          : { runtime: options.runtime ?? 'node' }),
      };
      if (options.nameless) delete manifest['name'];
      fs.writeFileSync(
        path.join(fixture, 'qwen-code', 'manifest.json'),
        options.rawManifest ??
          JSON.stringify({ ...manifest, ...options.manifest }),
      );
      const runtime = options.runtime ?? 'node';
      // A runnable tree exists whenever the caller stages a working CLI or a
      // deliberately wrong version; `runnable` alone prints the expected one.
      // 呼び出し側が動作する CLI か、わざと違うバージョンを用意する場合は実行可能なツリーを作る。
      // `runnable` だけなら期待どおりのバージョンを出力する。
      if (options.runnable || options.reportedVersion !== undefined) {
        fs.mkdirSync(path.join(fixture, 'qwen-code', runtime, 'bin'), {
          recursive: true,
        });
        fs.mkdirSync(path.join(fixture, 'qwen-code', 'lib'));
        fs.writeFileSync(
          path.join(fixture, 'qwen-code', runtime, 'bin', runtime),
          `#!/bin/sh\nif [ "$1" = "-e" ]; then\n  printf '%s\\n' '${options.interpreterIdentity ?? JSON.stringify({ runtime, platform: fixtureTarget.split('-')[0], arch: fixtureTarget.split('-')[1] })}'\n  exit ${options.interpreterExitCode ?? 0}\nelse\n  printf '%s\\n' '${options.reportedVersion ?? '1.2.3'}'\nfi\n`,
          { mode: 0o755 },
        );
        fs.writeFileSync(path.join(fixture, 'qwen-code', 'lib', 'cli.js'), '');
        // The shipped launcher execs lib/cli-entry.js; `entryless` stages a
        // repacked archive without it.
        // 配布されるランチャーは lib/cli-entry.js を exec する。`entryless` はそれを含まない
        // 再梱包されたアーカイブを用意する。
        if (!options.entryless) {
          fs.writeFileSync(
            path.join(fixture, 'qwen-code', 'lib', 'cli-entry.js'),
            'import "./cli.js";',
          );
        }
        if (runtime === 'bun') {
          // Mirror installBunRuntime in scripts/create-standalone-package.js:
          // official bun archives ship the node/bin/node compatibility shim
          // alongside the real bun/bin/bun interpreter the smoke test runs.
          // scripts/create-standalone-package.js の installBunRuntime と同じ構成にする:
          // 公式の bun 版アーカイブは、スモークテストが実行する本物の bun/bin/bun インタープリターと
          // 並べて、node/bin/node 互換シム（bun へ転送するだけのスクリプト）を同梱している。
          fs.mkdirSync(path.join(fixture, 'qwen-code', 'node', 'bin'), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(fixture, 'qwen-code', 'node', 'bin', 'node'),
            '#!/usr/bin/env sh\nexec "$(dirname "$0")/../../bun/bin/bun" "$@"\n',
            { mode: 0o755 },
          );
        }
        // Official archives ship an executable launcher; `binless` stages a
        // repacked archive without one.
        // 公式アーカイブは実行可能なランチャーを同梱する。`binless` はそれを含まない再梱包アーカイブを用意する。
        if (!options.binless) {
          fs.mkdirSync(path.join(fixture, 'qwen-code', 'bin'));
          fs.writeFileSync(
            path.join(fixture, 'qwen-code', 'bin', 'qwen'),
            '#!/bin/sh\nexec "$(dirname "$0")/../node/bin/node" "$(dirname "$0")/../lib/cli.js" "$@"\n',
            { mode: 0o755 },
          );
        }
      }
      if (options.interpreterPath) {
        const interpreter = path.join(
          fixture,
          'qwen-code',
          runtime,
          'bin',
          runtime,
        );
        fs.copyFileSync(options.interpreterPath, interpreter);
        fs.chmodSync(interpreter, 0o755);
        fs.writeFileSync(
          path.join(fixture, 'qwen-code', 'lib', 'cli.js'),
          options.cliSource ?? 'console.log("1.2.3");',
        );
      }
      const archivePath = path.join(tempDir, 'release.tar.gz');
      await tar.c({ gzip: true, cwd: fixture, file: archivePath }, [
        'qwen-code',
      ]);
      const archive = fs.readFileSync(archivePath);
      const checksum = options.badChecksum
        ? '0'.repeat(64)
        : createHash('sha256').update(archive).digest('hex');
      // A release root hosts every flavor under one SHA256SUMS, so the
      // staged archive answers every candidate name; the updater requests the
      // one matching the installed runtime.
      // リリースのルートは 1 つの SHA256SUMS ですべての種類（node 版・bun 版）を扱うので、
      // 用意したアーカイブはどの候補名にも応答する。更新処理はインストール済みランタイムに
      // 合ったものを要求する。
      // 【補足】`new Response(...)` は Node.js 組み込みの Fetch API の Response で、undici の
      // fetch が返す値の代わりとして使っている。
      const servedFilenames = [archiveFilename, filename, bunFilename];
      mockFetch.mockImplementation(async (url: string) => {
        if (servedFilenames.some((name) => url.endsWith(`/${name}`))) {
          return new Response(new Uint8Array(archive));
        }
        if (url.endsWith('/SHA256SUMS')) {
          return new Response(
            `${servedFilenames.map((name) => `${checksum}  ${name}`).join('\n')}\n`,
          );
        }
        return new Response('', { status: 404 });
      });
    }

    // 【補足】manifest の runtime が未知（'deno'）や null の場合、ダウンロード前に拒否し、
    // 既存インストール・バックアップ（.old）に一切触れないことを確認する。
    // 'direct' は performStandaloneUpdate（一括実行）、'prepared' は prepareStandaloneUpdate
    // （準備と有効化を分ける 2 段階 API）の経路。
    it.each([
      ['direct', 'deno'],
      ['direct', null],
      ['prepared', 'deno'],
      ['prepared', null],
    ])(
      'rejects an unknown installed runtime before download (%s, %s)',
      async (mode, runtime) => {
        originalManifest = JSON.stringify({ target: 'linux-x64', runtime });
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          originalManifest,
        );
        fs.writeFileSync(path.join(standaloneDir, 'sentinel'), 'live');
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'backup');
        await expect(
          mode === 'prepared'
            ? prepareStandaloneUpdate(standaloneDir, '1.2.3')
            : performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow('Unknown standalone runtime');
        expect(mockFetch).not.toHaveBeenCalled();
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(originalManifest);
        expect(
          fs.readFileSync(path.join(standaloneDir, 'sentinel'), 'utf8'),
        ).toBe('live');
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'backup',
        );
        expect(fs.readdirSync(tempDir).sort()).toEqual([
          'installed',
          'installed.old',
        ]);
      },
    );

    it.each(['direct', 'prepared'] as const)(
      // 【補足】インストール済み manifest.json が壊れている（JSON でない、オブジェクトでない等）場合、
      // 一時ディレクトリを 1 つも作らず（allocations が空）、ダウンロードもせずに、復旧手順を含む
      // エラーメッセージで失敗することを確認する。最後に、正常な manifest なら一時ディレクトリが
      // 実際に作られる（観測の仕組みが機能している）ことを陽性対照（positive control）として確認する。
      'rejects malformed installed manifests before allocations (%s)',
      async (mode) => {
        const downloadTmp = path.join(tempDir, 'download-tmp');
        fs.mkdirSync(downloadTmp);
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
          vi.stubEnv(name, downloadTmp);
        }
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'backup');
        for (const raw of [
          'null',
          '123',
          '[]',
          'true',
          '"private manifest content"',
          '{',
        ]) {
          fs.writeFileSync(path.join(standaloneDir, 'manifest.json'), raw);
          const start = allocations.prefixes.length;
          await expect(
            mode === 'prepared'
              ? prepareStandaloneUpdate(standaloneDir, '1.2.3')
              : performStandaloneUpdate(standaloneDir, '1.2.3'),
          ).rejects.toThrow(
            `Invalid installed standalone manifest at ${path.join(standaloneDir, 'manifest.json')}. ` +
              "Restore this installation's manifest from a known-good backup, or " +
              'reinstall the same runtime flavor in a new directory. ' +
              'Keep the current installation and backup until recovery is verified.',
          );
          expect(allocations.prefixes.slice(start)).toEqual([]);
          expect(mockFetch).not.toHaveBeenCalled();
          expect(
            fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
          ).toBe(raw);
          expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
            'backup',
          );
          expect(fs.readdirSync(downloadTmp)).toEqual([]);
          expect(fs.readdirSync(tempDir).sort()).toEqual([
            'download-tmp',
            'installed',
            'installed.old',
          ]);
        }
        // Positive control for both allocation families on the same observer.
        // 同じ観測手段で、2 種類の一時ディレクトリ確保の両方が起きることを確かめる陽性対照。
        // 【補足】'qwen-code-update-' は OS の一時領域へのダウンロード用、'.qwen-code-update-' は
        // インストール先の隣に作る展開用（同じファイルシステム上なので rename で入れ替えられる）。
        await serveArchive({ reportedVersion: '9.9.9' });
        const start = allocations.prefixes.length;
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          originalManifest,
        );
        const pending = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
        try {
          await expect(pending.activate()).rejects.toThrow(
            'Smoke test failed:',
          );
          expect(
            allocations.prefixes
              .slice(start)
              .some((p) => path.basename(p) === 'qwen-code-update-'),
          ).toBe(true);
          expect(
            allocations.prefixes
              .slice(start)
              .some((p) => path.basename(p) === '.qwen-code-update-'),
          ).toBe(true);
        } finally {
          pending.cleanup();
        }
        expect(fs.readdirSync(downloadTmp)).toEqual([]);
      },
    );

    // 【補足】runtime フィールドの無い旧形式の manifest は Node 版とみなし、Node 版アーカイブを取得する。
    it('retains the legacy Node fallback when the installed runtime is absent', async () => {
      await serveArchive();
      const pending = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
      try {
        expect(mockFetch.mock.calls[0][0]).toContain(
          '/qwen-code-linux-x64.tar.gz',
        );
        expectInstallationPreserved();
      } finally {
        pending.cleanup();
      }
    });

    it.skipIf(process.platform === 'win32')(
      // 【補足】Bun（OpenTUI プレビュー）版のインストールは、更新でも Bun 版アーカイブを取得し、
      // 有効化後も runtime: 'bun' のまま、ロールバックで元の manifest に戻ることを確認する。
      'keeps the Bun preview runtime through activation and rollback',
      async () => {
        const installed = path.join(tempDir, 'installed');
        fs.mkdirSync(installed, { recursive: true });
        const oldManifest = JSON.stringify({
          target: 'linux-x64',
          runtime: 'bun',
          version: '1.0.0',
        });
        fs.writeFileSync(path.join(installed, 'manifest.json'), oldManifest);
        await serveArchive({ runnable: true, runtime: 'bun' });
        const prepared = await prepareStandaloneUpdate(installed, '1.2.3');
        expect(mockFetch.mock.calls[0][0]).toContain(
          'qwen-code-linux-x64-opentui-preview.tar.gz',
        );
        expect(await prepared.activate()).toBe('done');
        expect(
          JSON.parse(
            fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
          ).runtime,
        ).toBe('bun');
        expect(rollbackStandaloneUpdate(installed)).toEqual({ ok: true });
        expect(
          fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
        ).toBe(oldManifest);
      },
    );

    it.skipIf(process.platform === 'win32').each(['front', 'exit'])(
      // 【補足】本物の node/bun 実行ファイルを使った通しのテスト。ユーザー環境の NODE_OPTIONS /
      // BUN_OPTIONS に preload スクリプト（起動時や終了時に余計な出力をする）が設定されていても、
      // スモークテストのバージョン判定が惑わされないこと、また子プロセスには
      // QWEN_UPDATE_TEST_ENV のような通常の環境変数は引き継ぎつつ、CLI_VERSION や
      // QWEN_CODE_RELAUNCH_ARGS（大文字小文字問わず）のような内部用変数は渡さないことを確認する
      // （cliSource がそれらを検査し、違反なら exit 9 する）。親プロセスの環境変数は変更しない。
      'updates with a real interpreter despite inherited %s preload output',
      async (mode) => {
        const runtime = process.versions['bun'] ? 'bun' : 'node';
        const target = `${os.platform()}-${os.arch()}`;
        const preload = path.join(tempDir, 'tracer.cjs');
        fs.writeFileSync(
          preload,
          mode === 'front'
            ? 'console.log("synthetic-secret-front");'
            : 'process.on("exit", () => console.log("synthetic-secret-exit"));',
        );
        vi.stubEnv('NODE_OPTIONS', `--require ${preload}`);
        vi.stubEnv('BUN_OPTIONS', `--preload ${preload}`);
        vi.stubEnv('QWEN_UPDATE_TEST_ENV', 'preserved');
        vi.stubEnv('CLI_VERSION', '9.9.9');
        vi.stubEnv('QWEN_CODE_RELAUNCH_ARGS', '["--help"]');
        vi.stubEnv('cli_version', '9.9.9');
        vi.stubEnv('qwen_code_relaunch_args', '["--help"]');
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
        const installedManifest = JSON.stringify({ target, runtime });
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          installedManifest,
        );
        await serveArchive({
          runnable: true,
          runtime,
          target,
          interpreterPath: process.execPath,
          cliSource:
            'if (process.env.QWEN_UPDATE_TEST_ENV !== "preserved" || Object.keys(process.env).some(key => /^(CLI_VERSION|QWEN_CODE_RELAUNCH_ARGS)$/i.test(key))) process.exit(9); console.log("1.2.3");',
        });
        expect(await performStandaloneUpdate(standaloneDir, '1.2.3')).toBe(
          'done',
        );
        expect(
          JSON.parse(
            fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
          ).version,
        ).toBe('1.2.3');
        expect(process.env['NODE_OPTIONS']).toContain(preload);
        expect(process.env['BUN_OPTIONS']).toContain(preload);
        expect(process.env['CLI_VERSION']).toBe('9.9.9');
        expect(process.env['QWEN_CODE_RELAUNCH_ARGS']).toBe('["--help"]');
        expect(process.env['cli_version']).toBe('9.9.9');
        expect(process.env['qwen_code_relaunch_args']).toBe('["--help"]');
        expect(
          fs
            .readdirSync(tempDir)
            .filter(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toEqual([]);
        expect(rollbackStandaloneUpdate(standaloneDir)).toEqual({ ok: true });
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(installedManifest);
      },
    );

    // 【補足】スモークテストの第 1 段階「インタープリター識別」（`-e` で runtime/platform/arch を
    // JSON で答えさせる）が不正な場合の拒否を確認する: JSON でない、複数レコード、非 0 終了。
    // エラーメッセージには子プロセスの出力（'synthetic-secret' を含む）をそのまま載せない
    // （ログ等に機密が漏れないよう出力を伏せる＝redact）。既存インストールとバックアップは無傷のまま。
    it.skipIf(process.platform === 'win32').each([
      [
        'malformed',
        'synthetic-secret-not-json',
        0,
        'invalid interpreter identity',
      ],
      [
        'multiple records',
        '{"runtime":"node","platform":"linux","arch":"x64"}\n{"runtime":"bun","platform":"linux","arch":"x64"}',
        0,
        'invalid interpreter identity',
      ],
      [
        'nonzero exit',
        '{"runtime":"node","platform":"linux","arch":"x64"}',
        7,
        'interpreter identity does not match',
      ],
    ])(
      'rejects %s identity without exposing output or changing the installation',
      async (_name, identity, exitCode, message) => {
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'backup');
        await serveArchive({
          runnable: true,
          interpreterIdentity: String(identity),
          interpreterExitCode: Number(exitCode),
        });
        const error = await performStandaloneUpdate(
          standaloneDir,
          '1.2.3',
        ).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain(message);
        expect(String(error)).not.toContain('synthetic-secret');
        expect(String(error)).not.toContain(String(identity));
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(originalManifest);
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'backup',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .filter(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toEqual([]);
      },
    );

    it.skipIf(process.platform === 'win32').each([
      [
        'version output',
        'console.log("synthetic-secret-version");',
        'unexpected version output',
      ],
      [
        'CLI exit',
        'console.error("synthetic-secret-stderr"); process.exit(7);',
        'new binary exited with code 7',
      ],
      [
        'invalid numeric semver',
        'console.log("01.2.3");',
        'CLI version does not match the expected version',
      ],
    ])(
      // 【補足】本物の node で新 CLI を起動する第 2 段階（バージョン確認）が失敗するケース:
      // 想定外の出力、非 0 終了、先頭ゼロ付きなど semver として不正な版。いずれもエラー文から
      // 子プロセスの出力を伏せ、既存インストールとロールバック用バックアップを保持する。
      'redacts real interpreter %s errors and preserves the rollback installation',
      async (_name, cliSource, message) => {
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
        const runtime = process.versions['bun'] ? 'bun' : 'node';
        const target = `${os.platform()}-${os.arch()}`;
        originalManifest = JSON.stringify({ target, runtime });
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          originalManifest,
        );
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'backup');
        await serveArchive({
          runnable: true,
          target,
          runtime,
          interpreterPath: process.execPath,
          cliSource,
        });
        const error = await performStandaloneUpdate(
          standaloneDir,
          '1.2.3',
        ).catch((error: unknown) => error);
        expect(String(error)).toContain(message);
        expect(String(error)).not.toContain('synthetic-secret');
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(originalManifest);
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'backup',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .filter(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toEqual([]);
      },
    );

    it.skipIf(process.platform === 'win32').each([
      ['direct', '0.0.9', false],
      ['direct', '9.9.9', false],
      ['prepared', '0.0.9', false],
      ['prepared', '9.9.9', false],
      ['direct', '0.0.9', true],
      ['direct', '9.9.9', true],
      ['prepared', '0.0.9', true],
      ['prepared', '9.9.9', true],
    ])(
      // 【補足】新 CLI が報告するバージョンが、semver として正しいが要求版（1.2.3）と違う場合
      // （古い 0.0.9 / 新しい 9.9.9）も拒否する。ambient=true は、親プロセスの環境変数 CLI_VERSION=1.2.3
      // が子に漏れて「偶然一致」してしまわないか（子には渡さないこと）の確認。
      // また、テスト前後で親の process.env が変化しないことも検証する。
      'rejects a legal CLI version mismatch before replacing live or backup (%s, %s, ambient: %s)',
      async (mode, actualVersion, ambient) => {
        if (ambient) vi.stubEnv('CLI_VERSION', '1.2.3');
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
        const runtime = process.versions['bun'] ? 'bun' : 'node';
        const target = `${os.platform()}-${os.arch()}`;
        originalManifest = JSON.stringify({
          target,
          runtime,
          version: '0.1.0',
        });
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          originalManifest,
        );
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'backup');
        await serveArchive({
          runnable: true,
          runtime,
          target,
          interpreterPath: process.execPath,
          cliSource: ambient
            ? `console.log(process.env.CLI_VERSION || ${JSON.stringify(actualVersion)});`
            : `console.log(${JSON.stringify(actualVersion)});`,
        });
        const envBefore = { ...process.env };
        const pending =
          mode === 'prepared'
            ? await prepareStandaloneUpdate(standaloneDir, '1.2.3')
            : undefined;
        try {
          await expect(
            pending
              ? pending.activate()
              : performStandaloneUpdate(standaloneDir, '1.2.3'),
          ).rejects.toThrow(
            'Smoke test failed: CLI version does not match the expected version',
          );
        } finally {
          pending?.cleanup();
        }
        expect({ ...process.env }).toEqual(envBefore);
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(originalManifest);
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'backup',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .filter((entry) =>
              /^(?:\.?qwen-code-update-|qwen-code-smoke-)/.test(entry),
            ),
        ).toEqual([]);
      },
    );

    it.skipIf(process.platform === 'win32').each([false, true])(
      // 【補足】スモークテスト用一時ディレクトリの削除（rmSync）が EBUSY で失敗しても、スモークテストの
      // 結果（成功なら更新完了、失敗ならその失敗理由）が後始末の失敗で上書きされないことを確認する。
      // 失敗時のエラー文に一時ディレクトリのパスや子プロセスの出力を含めないことも検証する。
      'preserves smoke outcome when cleanup fails (valid CLI: %s)',
      async (valid) => {
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
        const runtime = process.versions['bun'] ? 'bun' : 'node';
        const target = `${os.platform()}-${os.arch()}`;
        const installedManifest = JSON.stringify({ target, runtime });
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          installedManifest,
        );
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'backup');
        await serveArchive({
          runnable: true,
          runtime,
          target,
          interpreterPath: process.execPath,
          cliSource: valid
            ? 'console.log("1.2.3");'
            : 'console.log("synthetic-secret-version");',
        });
        rmSyncFailures.smoke = true;
        try {
          if (valid) {
            expect(await performStandaloneUpdate(standaloneDir, '1.2.3')).toBe(
              'done',
            );
            expect(rollbackStandaloneUpdate(standaloneDir)).toEqual({
              ok: true,
            });
          } else {
            const error = await performStandaloneUpdate(
              standaloneDir,
              '1.2.3',
            ).catch((error: unknown) => error);
            expect(error).toBeInstanceOf(Error);
            expect((error as Error).message).toBe(
              'Smoke test failed: unexpected version output',
            );
            expect(String(error)).not.toContain(tempDir);
            expect(String(error)).not.toContain('synthetic-secret');
            expect(
              fs.readFileSync(
                path.join(standaloneDir, 'manifest.json'),
                'utf8',
              ),
            ).toBe(installedManifest);
            expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
              'backup',
            );
          }
          expect(rmSyncFailures.targets).toHaveLength(1);
          // The injected removal failure leaves a directory; cleanup is retried by the test.
          // 注入した削除失敗によりディレクトリが 1 つ残る。その後始末はテスト側（finally）で行う。
          expect(fs.existsSync(rmSyncFailures.targets[0])).toBe(true);
          expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
            false,
          );
        } finally {
          rmSyncFailures.smoke = false;
          const retained = rmSyncFailures.targets.splice(0);
          for (const directory of retained)
            fs.rmSync(directory, { recursive: true, force: true });
        }
        expect(
          fs
            .readdirSync(tempDir)
            .filter((entry) => entry.startsWith('qwen-code-smoke-')),
        ).toEqual([]);
      },
    );

    it.skipIf(process.platform === 'win32').each(['direct', 'prepared'])(
      // 【補足】manifest 上は「もう一方のランタイム」（テストを node で実行中なら bun）と称しているのに、
      // 中身は本物の node 実行ファイル、という偽装を識別段階で見抜いて拒否する。
      // prepared 経路では、activate() の段階で追加のネットワーク通信をしないことも確認する
      // （fetch を失敗させても呼び出し回数が増えない）。
      'rejects a real host interpreter disguised as the other runtime (%s)',
      async (mode) => {
        const runtime = process.versions['bun'] ? 'node' : 'bun';
        const target = `${os.platform()}-${os.arch()}`;
        const original = JSON.stringify({ target, runtime, version: '0.1.0' });
        fs.writeFileSync(path.join(standaloneDir, 'manifest.json'), original);
        fs.writeFileSync(
          path.join(standaloneDir, 'sentinel'),
          'active installation',
        );
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'previous rollback');
        for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
        await serveArchive({
          runnable: true,
          runtime,
          target,
          interpreterPath: process.execPath,
        });
        const pending =
          mode === 'prepared'
            ? await prepareStandaloneUpdate(standaloneDir, '1.2.3')
            : undefined;
        if (pending) mockFetch.mockRejectedValue(new Error('offline'));
        const fetchCount = mockFetch.mock.calls.length;
        await expect(
          pending
            ? pending.activate()
            : performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow(
          'interpreter identity does not match the expected runtime and target',
        );
        if (pending) expect(mockFetch).toHaveBeenCalledTimes(fetchCount);
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(original);
        expect(
          fs.readFileSync(path.join(standaloneDir, 'sentinel'), 'utf8'),
        ).toBe('active installation');
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'previous rollback',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .filter(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toEqual([]);
      },
    );

    it.skipIf(process.platform === 'win32').each([
      ['runtime', { runtime: 'node', platform: 'linux', arch: 'x64' }],
      ['platform', { runtime: 'bun', platform: 'darwin', arch: 'x64' }],
      ['arch', { runtime: 'bun', platform: 'linux', arch: 'arm64' }],
      ['shape', []],
    ])(
      // 【補足】識別結果の runtime / platform / arch のいずれか、または JSON の形が期待
      // （bun, linux, x64）と違えば、入れ替え前に拒否する。
      'rejects a mismatched interpreter %s before replacement',
      async (_name, identity) => {
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          JSON.stringify({
            target: 'linux-x64',
            runtime: 'bun',
            version: '0.1.0',
          }),
        );
        const original = fs.readFileSync(
          path.join(standaloneDir, 'manifest.json'),
          'utf8',
        );
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'previous rollback');
        await serveArchive({
          runnable: true,
          runtime: 'bun',
          interpreterIdentity: JSON.stringify(identity),
        });
        const prepared = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
        mockFetch.mockRejectedValue(new Error('offline'));
        await expect(prepared.activate()).rejects.toThrow(
          'interpreter identity',
        );
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(original);
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'previous rollback',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .some(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toBe(false);
      },
    );

    it.skipIf(process.platform === 'win32').each(['version', 'directory'])(
      // 【補足】prepare（ダウンロード・検証）と activate（入れ替え）の間に、インストール側が
      // 変わった場合（別プロセスが manifest を書き換えた / ディレクトリごと差し替えた）を検出し、
      // 'changed during download' で中止することを確認する。TOCTOU（確認時と使用時の不一致）対策。
      'rejects a changed pending installation identity (%s) without touching its backup',
      async (change) => {
        for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, tempDir);
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        await serveArchive({ runnable: true });
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'previous rollback');
        const pending = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
        if (change === 'version') {
          fs.writeFileSync(
            path.join(standaloneDir, 'manifest.json'),
            JSON.stringify({
              target: 'linux-x64',
              version: '0.1.0+concurrent',
            }),
          );
        } else {
          fs.renameSync(standaloneDir, `${standaloneDir}.displaced`);
          fs.mkdirSync(standaloneDir);
          fs.writeFileSync(
            path.join(standaloneDir, 'manifest.json'),
            originalManifest,
          );
        }
        const manifest = fs.readFileSync(
          path.join(standaloneDir, 'manifest.json'),
          'utf8',
        );
        await expect(pending.activate()).rejects.toThrow(
          'changed during download',
        );
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(manifest);
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'previous rollback',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .some(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toBe(false);
      },
    );

    // 【補足】ダウンロードしたアーカイブ内の manifest.json を厳しく検証するパラメータ化テスト。
    // target / runtime / name / version の欠落・null・未知の値・期待との不一致をそれぞれ拒否し、
    // 既存インストールとバックアップを無傷に保つ。`as const` はテーブルの各値をリテラル型として
    // 固定し、テスト関数の引数型を正確に推論させるため。
    it.skipIf(process.platform === 'win32').each([
      ['missing target', { target: undefined }, 'requires an explicit target'],
      ['null target', { target: null }, 'requires an explicit target'],
      ['unknown target', { target: 'plan9-x64' }, 'Unknown target'],
      [
        'wrong target',
        { target: 'linux-arm64' },
        'does not match the expected target, runtime and version',
      ],
      ['null runtime', { runtime: null }, 'requires a valid runtime'],
      ['unknown runtime', { runtime: 'deno' }, 'requires a valid runtime'],
      [
        'wrong runtime',
        { runtime: 'bun' },
        'does not match the expected target, runtime and version',
      ],
      [
        'missing name',
        { name: undefined },
        'Invalid downloaded standalone name or version',
      ],
      [
        'wrong name',
        { name: 'unrelated' },
        'Invalid downloaded standalone name or version',
      ],
      [
        'missing version',
        { version: undefined },
        'Invalid downloaded standalone name or version',
      ],
      [
        'invalid version',
        { version: 'invalid' },
        'Invalid downloaded standalone name or version',
      ],
      [
        'wrong version',
        { version: '1.2.4' },
        'does not match the expected target, runtime and version',
      ],
    ] as const)(
      'rejects a downloaded manifest with %s',
      async (_name, manifest, error) => {
        for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, tempDir);
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        await serveArchive({ manifest, runnable: true });
        const backup = `${standaloneDir}.old`;
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'sentinel'), 'previous rollback');
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow(error);
        expect(
          fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
        ).toBe(originalManifest);
        expect(fs.readFileSync(path.join(backup, 'sentinel'), 'utf8')).toBe(
          'previous rollback',
        );
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
        expect(
          fs
            .readdirSync(tempDir)
            .some(
              (entry) =>
                entry.startsWith('.qwen-code-update-') ||
                entry.startsWith('qwen-code-update-'),
            ),
        ).toBe(false);
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】runtime フィールドが導入される前（v0.23.0 未満）の古いアーカイブは、runtime 無しでも
      // Node 版として受け入れる（古い版へのダウングレード・固定のため）。
      'accepts a pre-v0.23.0 downloaded manifest without a runtime field',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        await serveArchive({
          runnable: true,
          omitRuntime: true,
          manifestVersion: '0.22.0',
          reportedVersion: '0.22.0',
        });
        await expect(
          performStandaloneUpdate(standaloneDir, '0.22.0'),
        ).resolves.toBe('done');
        expect(
          JSON.parse(
            fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
          ),
        ).toMatchObject({ version: '0.22.0' });
      },
    );

    // 【補足】ダウンロードした manifest.json が壊れた JSON やオブジェクト以外なら拒否する。
    it.each(['{', 'null', '[]'])(
      'rejects malformed or non-object downloaded JSON (%s)',
      async (rawManifest) => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        await serveArchive({ rawManifest });
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow();
        expectInstallationPreserved();
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】npm 版からスタンドアロン版への初回移行: インストール先ディレクトリがまだ無い状態で
      // prepare → activate し、Node 版として新規インストールされる（.old は作られない）ことを確認する。
      // prepare の段階ではインストール先を作らないことも検証している。
      'activates a prepared first npm migration with explicit Node metadata',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        vi.stubEnv('SHELL', '');
        await serveArchive({
          runnable: true,
          target: `${os.platform()}-${os.arch()}`,
        });
        fs.rmSync(standaloneDir, { recursive: true });
        const pending = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
        expect(fs.existsSync(standaloneDir)).toBe(false);
        await expect(pending.activate()).resolves.toBe('done');
        expect(
          JSON.parse(
            fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
          ).runtime,
        ).toBe('node');
        expect(fs.existsSync(`${standaloneDir}.old`)).toBe(false);
        expect(fs.existsSync(path.join(tempDir, '.qwen-update.lock'))).toBe(
          false,
        );
      },
    );

    // 【補足】Bun 版の更新を準備した後、インストール側の runtime が node に切り替わった場合は、
    // 準備済みの Bun 版で上書きせず中止する。
    it('rejects a runtime switch while a verified update is prepared', async () => {
      const installed = path.join(tempDir, 'installed');
      fs.mkdirSync(installed, { recursive: true });
      fs.writeFileSync(
        path.join(installed, 'manifest.json'),
        JSON.stringify({
          target: 'linux-x64',
          runtime: 'bun',
          version: '1.0.0',
        }),
      );
      await serveArchive({ runnable: true, runtime: 'bun' });
      const prepared = await prepareStandaloneUpdate(installed, '1.2.3');
      const switched = JSON.stringify({
        target: 'linux-x64',
        runtime: 'node',
        version: '1.0.0',
      });
      fs.writeFileSync(path.join(installed, 'manifest.json'), switched);
      await expect(prepared.activate()).rejects.toThrow(
        'changed during download',
      );
      expect(
        fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
      ).toBe(switched);
      expect(fs.existsSync(`${installed}.old`)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')(
      // 【補足】チェックサムは正しくても、スモークテストで報告される版が違えば入れ替えない。
      'preserves the installation when a verified archive reports the wrong version',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        await serveArchive({ reportedVersion: '9.9.9' });
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow(
          'Smoke test failed: CLI version does not match the expected version',
        );
        expectInstallationPreserved();
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】先頭ゼロ付き（'01.2.3'）のような semver として不正な版も拒否する。
      'preserves the installation when the smoke-tested binary reports a non-semver version',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        await serveArchive({ reportedVersion: '01.2.3' });
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow(
          'Smoke test failed: CLI version does not match the expected version',
        );
        expectInstallationPreserved();
      },
    );

    it.skipIf(process.platform === 'win32')(
      'preserves the installation when the smoke-tested binary reports a build-metadata version',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        // semver.valid accepts build metadata; only the strict regex rejects
        // it, so this case pins that half of the version predicate here.
        // semver.valid はビルドメタデータ（'+build.5'）を受け入れる。それを拒否するのは厳格な正規表現
        // だけなので、このケースでバージョン判定のその半分を固定しておく。
        await serveArchive({ reportedVersion: '1.2.3+build.5' });
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow('Smoke test failed: unexpected version output');
        expectInstallationPreserved();
      },
    );

    // 【補足】以下 4 件は、アーカイブ内 manifest の版・名前・ターゲット・ランタイムのいずれか 1 つだけが
    // 期待と違う場合に、その判定だけで拒否されることを個別に確認する。
    it('preserves the installation when the archive manifest version disagrees with the requested version', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      await serveArchive({ runnable: true, manifestVersion: '9.9.9' });
      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        'Downloaded archive does not match the expected target, runtime and version',
      );
      expectInstallationPreserved();
    });

    it('preserves the installation when the archive manifest omits the package name', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      // Runnable so that only the name predicate can reject the archive. A
      // nameless manifest would install fine and only break later: the
      // directory would stop classifying as a managed standalone install.
      // 実行可能にしておくのは、名前の判定だけがアーカイブを拒否できるようにするため。名前の無い
      // manifest はインストール自体は成功し、後で壊れる: ディレクトリが qwen 管理のスタンドアロン
      // インストールと判定されなくなり、以降の更新ができなくなる。
      await serveArchive({ runnable: true, nameless: true });
      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow('Invalid downloaded standalone name or version');
      expectInstallationPreserved();
    });

    it('preserves the installation when the archive targets a different platform', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      // Runnable so that only the target predicate can reject the archive.
      // 実行可能にしておくのは、ターゲットの判定だけがアーカイブを拒否できるようにするため。
      await serveArchive({ runnable: true, target: 'darwin-arm64' });
      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        'Downloaded archive does not match the expected target, runtime and version',
      );
      expectInstallationPreserved();
    });

    it('preserves the installation when the archive runtime differs from the installed runtime', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      const bunManifest = JSON.stringify({
        target: 'linux-x64',
        version: '0.1.0',
        runtime: 'bun',
      });
      fs.writeFileSync(path.join(standaloneDir, 'manifest.json'), bunManifest);
      // A Node-flavor archive must not replace an OpenTUI-preview (bun)
      // install: every other check passes because flavors share name,
      // target and version.
      // Node 版のアーカイブで OpenTUI プレビュー（bun）版のインストールを置き換えてはならない。
      // 種類（flavor）が違っても名前・ターゲット・版は共通なので、他の判定はすべて通ってしまう。
      await serveArchive({ runnable: true, runtime: 'node' });
      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        'Downloaded archive does not match the expected target, runtime and version',
      );
      expectInstallationPreserved(bunManifest);
    });

    it.skipIf(process.platform === 'win32')(
      // 【補足】Bun 版インストールには Bun 版アーカイブを取得して更新し、要求する URL の順序
      // （アーカイブ → SHA256SUMS → SHA256SUMS.sig 署名）も確認する。
      'installs a matching bun-flavor archive over a bun-flavor installation',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        vi.stubEnv('SHELL', '');
        const bunManifest = JSON.stringify({
          target: 'linux-x64',
          version: '0.1.0',
          runtime: 'bun',
        });
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          bunManifest,
        );
        await serveArchive({ runnable: true, runtime: 'bun' });

        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).resolves.toBe('done');

        // The updater must route to the flavor archive — the node archive
        // would fail the gate's runtime clause for this install.
        // 更新処理は種類に合ったアーカイブを取得しなければならない — node 版アーカイブでは、
        // このインストールに対するゲートの runtime 条件で弾かれてしまう。
        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
          `${baseUrl}/v1.2.3/${bunFilename}`,
          `${baseUrl}/v1.2.3/SHA256SUMS`,
          `${baseUrl}/v1.2.3/SHA256SUMS.sig`,
        ]);
        // The update preserves the flavor instead of converting the install.
        // 更新はインストールを別の種類へ変換せず、種類を維持する。
        expect(
          JSON.parse(
            fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
          ),
        ).toMatchObject({ version: '1.2.3', runtime: 'bun' });
      },
    );

    it('preserves the installation when a bun-flavor archive targets a node installation', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      // The updater requests the node archive for a node install, so a
      // mirror serving the bun flavor under that name must be rejected.
      // node 版インストールには node 版アーカイブを要求するので、その名前で bun 版を配信する
      // ミラーは拒否しなければならない。
      await serveArchive({ runnable: true, runtime: 'bun' });
      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        'Downloaded archive does not match the expected target, runtime and version',
      );
      expectInstallationPreserved();
    });

    it.skipIf(process.platform === 'win32')(
      'accepts an archive without a launcher once the entry point runs',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        // The standalone-runtime harness repacks a minimal runnable tree without
        // bin/qwen; the archive contract is the entry point plus the bundled
        // runtime, and the wrapper falls back to the entry point.
        // standalone-runtime のテストハーネスは bin/qwen を含まない最小の実行可能ツリーに再梱包する。
        // アーカイブの必須要件は「エントリポイント + 同梱ランタイム」であり、ラッパーは
        // ランチャーが無ければエントリポイントを直接起動する。
        const hostTarget = `${process.platform}-${process.arch}`;
        fs.writeFileSync(
          path.join(standaloneDir, 'manifest.json'),
          JSON.stringify({ target: hostTarget, version: '0.1.0' }),
        );
        await serveArchive({
          runnable: true,
          binless: true,
          target: hostTarget,
        });
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).resolves.toBe('done');
        expect(
          JSON.parse(
            fs.readFileSync(path.join(standaloneDir, 'manifest.json'), 'utf8'),
          ),
        ).toMatchObject({ version: '1.2.3' });

        const originalArgv = process.argv;
        process.argv = [...originalArgv];
        process.argv[1] = path.join(standaloneDir, 'lib', 'cli.js');
        try {
          // The activated tree must still classify as standalone, or automatic
          // updates and exact-version updates silently stop applying to it.
          // 有効化したツリーは引き続きスタンドアロン版と判定されなければならない。そうでないと
          // 自動更新や版指定の更新が、黙ってこのインストールに適用されなくなる。
          // 【補足】getInstallationInfo は process.argv[1]（実行中スクリプトのパス）からインストール
          // 形態を判定するので、一時的に新しいツリーの lib/cli.js を指すように差し替えている。
          const info = getInstallationInfo(
            path.join(testRoot, 'project'),
            false,
          );
          expect(info.isStandalone).toBe(true);
          expect(info.standaloneDir).toBe(standaloneDir);
        } finally {
          process.argv = originalArgv;
        }
      },
    );

    it('preserves the installation when the archive omits the launcher entry point', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      // The fixture interpreter ignores its arguments, so the smoke test's
      // own lib/cli-entry.js probe exits 0 here; only this gate clause
      // rejects the entryless tree. In production smokeTest also execs it.
      // テスト用の偽インタープリターは引数を無視するので、スモークテスト自身による
      // lib/cli-entry.js の起動確認はここでは exit 0 で通ってしまう。エントリポイントの無いツリーを
      // 拒否するのはこのレイアウト判定だけ。本番では smokeTest もそれを実際に実行する。
      await serveArchive({ runnable: true, entryless: true });
      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        'Downloaded archive is missing the standalone executable layout (bundled runtime and lib/cli-entry.js)',
      );
      expectInstallationPreserved();
    });

    // 【補足】アーカイブの manifest の版が厳格な semver でない（先頭ゼロ、プレリリース部の先頭ゼロ、
    // ビルドメタデータ付き）場合は拒否する。
    it.each(['01.2.3', '1.2.3-01', '1.2.3+build.5'])(
      'preserves the installation when the archive manifest version is not valid semver: %s',
      async (manifestVersion) => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        // Runnable so that only the version predicates can reject the archive.
        // 実行可能にしておくのは、版の判定だけがアーカイブを拒否できるようにするため。
        await serveArchive({ runnable: true, manifestVersion });
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow('Invalid downloaded standalone name or version');
        expectInstallationPreserved();
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】2 段階 API の基本動作: prepare ではインストール先に一切変更を加えず
      // （.old も作らず、隣に一時ファイルも残さない）、activate はネットワーク無しで完了する
      // （fetch を失敗させても呼び出し回数が増えない）。有効化後は旧版が .old に退避される。
      // 【補足】準備を先に済ませておき、ユーザーの終了時などに素早く入れ替える用途を想定【推測】。
      'prepares a verified archive without changing the installation, then activates offline',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        vi.stubEnv('SHELL', '');
        await serveArchive({ runnable: true });
        const installed = path.join(tempDir, 'install', 'qwen-code');
        fs.mkdirSync(installed, { recursive: true });
        fs.writeFileSync(
          path.join(installed, 'manifest.json'),
          originalManifest,
        );
        const pending = await prepareStandaloneUpdate(installed, '1.2.3');
        try {
          expect(
            fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
          ).toBe(originalManifest);
          expect(fs.existsSync(`${installed}.old`)).toBe(false);
          expect(fs.readdirSync(path.dirname(installed))).toEqual([
            'qwen-code',
          ]);
          const fetchCount = mockFetch.mock.calls.length;
          mockFetch.mockRejectedValue(new Error('offline after download'));

          await expect(pending.activate()).resolves.toBe('done');

          expect(mockFetch).toHaveBeenCalledTimes(fetchCount);
          expect(
            JSON.parse(
              fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
            ),
          ).toMatchObject({ version: '1.2.3' });
          expect(
            fs.readFileSync(
              path.join(`${installed}.old`, 'manifest.json'),
              'utf8',
            ),
          ).toBe(originalManifest);
        } finally {
          pending.cleanup();
        }
      },
    );

    it.skipIf(process.platform === 'win32').each(['1.2.3', '1.2.4'])(
      // 【補足】準備後に別の更新処理が先に同じ版（1.2.3）または新しい版（1.2.4）を入れていた場合、
      // 準備済みの更新は古くなった（stale）とみなし、何もせず 'done' を返す。現在のインストールも
      // そのロールバック用 .old も上書きしない（新しい版を古い版で潰さないため）。
      'preserves an already installed version and its rollback when a prepared update becomes stale (%s)',
      async (installedVersion) => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        vi.stubEnv('SHELL', '');
        await serveArchive({ runnable: true });
        const installed = path.join(tempDir, 'install', 'qwen-code');
        fs.mkdirSync(installed, { recursive: true });
        fs.writeFileSync(
          path.join(installed, 'manifest.json'),
          originalManifest,
        );
        const pending = await prepareStandaloneUpdate(installed, '1.2.3');
        const newerManifest = JSON.stringify({
          target: 'linux-x64',
          version: installedVersion,
        });
        const rollbackManifest = JSON.stringify({
          target: 'linux-x64',
          version: '1.2.2',
        });
        fs.writeFileSync(path.join(installed, 'manifest.json'), newerManifest);
        fs.mkdirSync(`${installed}.old`);
        fs.writeFileSync(
          path.join(`${installed}.old`, 'manifest.json'),
          rollbackManifest,
        );
        try {
          await expect(pending.activate()).resolves.toBe('done');
          expect(
            fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
          ).toBe(newerManifest);
          expect(
            fs.readFileSync(
              path.join(`${installed}.old`, 'manifest.json'),
              'utf8',
            ),
          ).toBe(rollbackManifest);
          expect(
            fs.existsSync(
              path.join(path.dirname(installed), '.qwen-update.lock'),
            ),
          ).toBe(false);
        } finally {
          pending.cleanup();
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】明示的に古い版（0.0.9）を指定した場合はダウングレードを実行し、それまでの新しい版を
      // .old に残してロールバックできるようにする。
      'installs an explicit downgrade and keeps the newer installation for rollback',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        vi.stubEnv('SHELL', '');
        await serveArchive({
          manifestVersion: '0.0.9',
          reportedVersion: '0.0.9',
        });
        // Nested two levels so the bin wrapper the update writes lands in
        // <tempDir>/bin instead of leaking into the shared os.tmpdir().
        // 2 階層ネストさせるのは、更新が書き出す bin ラッパーを共有の os.tmpdir() に漏らさず、
        // <tempDir>/bin に置かせるため。
        // 【補足】ラッパーはインストール先の 2 つ上の階層の bin/ に作られる（~/.local/lib/qwen-code → ~/.local/bin）。
        const installed = path.join(tempDir, 'install', 'qwen-code');
        fs.mkdirSync(installed, { recursive: true });
        fs.writeFileSync(
          path.join(installed, 'manifest.json'),
          originalManifest,
        );

        await expect(performStandaloneUpdate(installed, '0.0.9')).resolves.toBe(
          'done',
        );

        expect(
          JSON.parse(
            fs.readFileSync(path.join(installed, 'manifest.json'), 'utf8'),
          ),
        ).toMatchObject({ version: '0.0.9' });
        expect(
          fs.readFileSync(
            path.join(`${installed}.old`, 'manifest.json'),
            'utf8',
          ),
        ).toBe(originalManifest);
        expect(fs.existsSync(path.join(tempDir, 'bin', 'qwen'))).toBe(true);
      },
    );

    it.skipIf(process.platform === 'win32')(
      // 【補足】指定した版が現在の版と同じでも、明示的な指定なら再インストールする
      // （壊れたインストールの修復手段として使える）。
      'reinstalls when the explicit target equals the installed version',
      async () => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
        vi.stubEnv('SHELL', '');
        await serveArchive({
          manifestVersion: '0.1.0',
          reportedVersion: '0.1.0',
        });
        const installed = path.join(tempDir, 'install', 'qwen-code');
        fs.mkdirSync(installed, { recursive: true });
        fs.writeFileSync(
          path.join(installed, 'manifest.json'),
          originalManifest,
        );

        await expect(performStandaloneUpdate(installed, '0.1.0')).resolves.toBe(
          'done',
        );

        // The version alone cannot distinguish a reinstall from a no-op; the
        // archive's lib/cli.js only exists if the replacement really ran.
        // 版だけでは再インストールと「何もしなかった」を区別できない。アーカイブの lib/cli.js は
        // 入れ替えが本当に実行された場合にだけ存在する。
        expect(fs.existsSync(path.join(installed, 'lib', 'cli.js'))).toBe(true);
        expect(
          fs.readFileSync(
            path.join(`${installed}.old`, 'manifest.json'),
            'utf8',
          ),
        ).toBe(originalManifest);
        expect(fs.existsSync(path.join(tempDir, 'bin', 'qwen'))).toBe(true);
      },
    );

    // 【補足】ダウンロードしたアーカイブ（OS 一時領域の qwen-code-update-*）が、次の 3 つの場合に
    // 確実に削除されることを確認する: (1) cleanup() による中止（2 回呼んでも安全＝冪等）、
    // (2) activate 時の検証失敗、(3) チェックサム不一致。process の 'exit' リスナーが増えたまま
    // にならない（リーク防止）ことも検証する。
    it('cleans downloaded archives after cancellation, verification failure and activation failure', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, tempDir);
      const exitListeners = process.listenerCount('exit');
      const cachedArchives = () =>
        fs
          .readdirSync(tempDir)
          .filter((entry) => entry.startsWith('qwen-code-update-'));
      let pending:
        | Awaited<ReturnType<typeof prepareStandaloneUpdate>>
        | undefined;
      try {
        await serveArchive();
        const cancelled = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
        pending = cancelled;
        expect(cachedArchives()).toHaveLength(1);
        expectInstallationPreserved();
        cancelled.cleanup();
        cancelled.cleanup();
        expect(cachedArchives()).toHaveLength(0);

        const failed = await prepareStandaloneUpdate(standaloneDir, '1.2.3');
        pending = failed;
        await expect(failed.activate()).rejects.toThrow(
          'Downloaded archive is missing the standalone executable layout (bundled runtime and lib/cli-entry.js)',
        );
        expect(cachedArchives()).toHaveLength(0);
        expectInstallationPreserved();

        await serveArchive({ badChecksum: true });
        await expect(
          prepareStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow('Checksum mismatch');
        expect(cachedArchives()).toHaveLength(0);
        expect(process.listenerCount('exit')).toBe(exitListeners);
      } finally {
        pending?.cleanup();
      }
    });

    // 【補足】QWEN_UPDATE_BASE_URL の末尾スラッシュや前後の空白を正規化し、アーカイブ・SHA256SUMS・
    // 署名のすべてを同じ設定ルートから <root>/v<版>/<ファイル名> の形で取得することを確認する。
    it.each([baseUrl, `${baseUrl}/`, `  ${baseUrl}///  `])(
      'downloads and verifies every resource from the configured root %s',
      async (configured) => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', configured);
        await serveArchive();

        // The verified archive deliberately has no entry point, so it cannot
        // replace the fixture installation even if the download and checksum
        // succeed: the entry-point gate rejects it before activation.
        // 検証済みアーカイブにはわざとエントリポイントを入れていないので、ダウンロードと
        // チェックサムが成功してもテスト用インストールを置き換えられない: 有効化の前に
        // エントリポイントの判定で拒否される。
        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow(
          'Downloaded archive is missing the standalone executable layout (bundled runtime and lib/cli-entry.js)',
        );

        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
          `${baseUrl}/v1.2.3/${filename}`,
          `${baseUrl}/v1.2.3/SHA256SUMS`,
          `${baseUrl}/v1.2.3/SHA256SUMS.sig`,
        ]);
        expectInstallationPreserved();
      },
    );

    // 【補足】更新の途中で環境変数 QWEN_UPDATE_BASE_URL が変わっても、最初に読んだ取得元を
    // 最後まで使う（アーカイブと SHA256SUMS を別の取得元から混ぜて取らない）ことを確認する。
    // 'v1.2.3' のように先頭 v 付きの版指定も受け付けることを兼ねて確認している。
    it('keeps one configured source for the whole update', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      await serveArchive();
      const fetchResource = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation(async (url: string) => {
        vi.stubEnv(
          'QWEN_UPDATE_BASE_URL',
          'https://other.example.com/releases',
        );
        return fetchResource(url);
      });

      await expect(
        performStandaloneUpdate(standaloneDir, 'v1.2.3'),
      ).rejects.toThrow(
        'Downloaded archive is missing the standalone executable layout (bundled runtime and lib/cli-entry.js)',
      );
      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
        `${baseUrl}/v1.2.3/${filename}`,
        `${baseUrl}/v1.2.3/SHA256SUMS`,
        `${baseUrl}/v1.2.3/SHA256SUMS.sig`,
      ]);
    });

    it.each([undefined, '', '  '])(
      // 【補足】QWEN_UPDATE_BASE_URL が未設定・空・空白だけなら既定の取得元を使い、
      // Aliyun OSS が失敗したら GitHub Releases にフォールバックする。
      'preserves default fallback when unset (%s)',
      async (value) => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', value);
        mockFetch.mockImplementation(
          async () => new Response('', { status: 503 }),
        );

        await expect(
          performStandaloneUpdate(standaloneDir, '1.2.3'),
        ).rejects.toThrow('OSS (HTTP 503');
        expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
          `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v1.2.3/${filename}`,
          `https://github.com/QwenLM/qwen-code/releases/download/v1.2.3/${filename}`,
        ]);
        expectInstallationPreserved();
      },
    );

    // 【補足】独自の取得元を設定している場合は、失敗しても既定の取得元にフォールバックしない
    // （社内ミラー等を明示した利用者の意図に反して外部に接続しないため）。
    it('reports a custom-source failure without trying default sources', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      mockFetch.mockImplementation(
        async () => new Response('', { status: 503 }),
      );

      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        `Failed to download ${filename} from QWEN_UPDATE_BASE_URL: HTTP 503`,
      );
      expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
        `${baseUrl}/v1.2.3/${filename}`,
      ]);
      expectInstallationPreserved();
    });

    // 【補足】独自の取得元でも、チェックサム検証は省略しない。
    it('preserves the installation when the custom source serves a bad checksum', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      await serveArchive({ badChecksum: true });

      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow('Checksum mismatch');
      expectInstallationPreserved();
    });

    // 【補足】QWEN_REQUIRE_SIGNATURE=1 なら、Ed25519 署名ファイル SHA256SUMS.sig が無い（404）と失敗する。
    // fetch はアーカイブ・SHA256SUMS・署名の 3 回。
    it('still requires a signature when explicitly enabled', async () => {
      vi.stubEnv('QWEN_UPDATE_BASE_URL', baseUrl);
      vi.stubEnv('QWEN_REQUIRE_SIGNATURE', '1');
      await serveArchive();

      await expect(
        performStandaloneUpdate(standaloneDir, '1.2.3'),
      ).rejects.toThrow(
        'SHA256SUMS.sig not found and QWEN_REQUIRE_SIGNATURE=1 is set',
      );
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expectInstallationPreserved();
    });

    // 【補足】QWEN_UPDATE_BASE_URL の不正な値（URL でない、相対パス、http/file スキーム、認証情報付き、
    // クエリ・フラグメント付き、改行入り）は、ファイルシステムにもネットワークにも触れる前に拒否する。
    // 平文 HTTP や認証情報の埋め込みは、改ざんや資格情報漏えいの危険があるため。
    it.each([
      'not-a-url',
      '/releases',
      'http://downloads.example.com/releases',
      'file:///releases',
      'https:downloads.example.com/releases',
      'https://example:example@downloads.example.com/releases',
      `${baseUrl}?channel=latest`,
      `${baseUrl}?`,
      `${baseUrl}#fragment`,
      `${baseUrl}#`,
      'https://downloads.example.com/rele\nases',
    ])(
      'rejects invalid configuration before filesystem or network changes: %s',
      async (value) => {
        vi.stubEnv('QWEN_UPDATE_BASE_URL', value);
        const parent = path.join(tempDir, 'not-created');
        await expect(
          performStandaloneUpdate(path.join(parent, 'qwen-code'), '1.2.3'),
        ).rejects.toThrow(
          'QWEN_UPDATE_BASE_URL must be an absolute HTTPS URL without credentials, query parameters, or a fragment.',
        );
        expect(mockFetch).not.toHaveBeenCalled();
        expect(fs.existsSync(parent)).toBe(false);
      },
    );
  });

  // 【補足】ここからは tar 展開時のセキュリティ検査関数のテスト。悪意あるアーカイブが
  // '../' や絶対パス、外を指すシンボリックリンクで展開先の外にファイルを書く攻撃
  // （パストラバーサル / Zip Slip と呼ばれる）を防ぐ。
  // isSafeTarEntryPath: エントリのパス自体が展開先の中に収まるかを判定する。
  describe('isSafeTarEntryPath', () => {
    // 【補足】'..' という「セグメント」だけが危険で、'release..notes.md' や '...' のように
    // ファイル名の一部に含まれる '..' は問題ない（誤検知しない）ことを確認する。
    it('allows double dots inside a filename segment', () => {
      expect(isSafeTarEntryPath('qwen-code/release..notes.md')).toBe(true);
      expect(isSafeTarEntryPath('qwen-code/node/lib/foo..bar')).toBe(true);
      expect(isSafeTarEntryPath('qwen-code/.../file.txt')).toBe(true);
      expect(isSafeTarEntryPath('./qwen-code/bin/qwen')).toBe(true);
    });

    // 【補足】親ディレクトリ参照（'/' と Windows の '\\' 区切りの両方）、Unix / Windows の絶対パス、
    // 空文字列を拒否する。
    it('rejects parent-directory segments and absolute paths', () => {
      expect(isSafeTarEntryPath('../qwen-code/manifest.json')).toBe(false);
      expect(isSafeTarEntryPath('qwen-code/../manifest.json')).toBe(false);
      expect(isSafeTarEntryPath('qwen-code\\..\\manifest.json')).toBe(false);
      expect(isSafeTarEntryPath('/tmp/qwen-code/manifest.json')).toBe(false);
      expect(isSafeTarEntryPath('C:\\tmp\\qwen-code\\manifest.json')).toBe(
        false,
      );
      expect(isSafeTarEntryPath('')).toBe(false);
    });
  });

  // 【補足】isSafeTarLinkTarget(エントリのパス, リンク先, 展開先): シンボリックリンクの指す先を、
  // リンク自身の位置から解決したときに展開先（さらにはインストールされる qwen-code/ 配下）に
  // 収まるかを判定する。外を指すリンクを経由して後から書き込まれる攻撃を防ぐ。
  describe('isSafeTarLinkTarget', () => {
    it('allows relative link targets inside the extraction directory', () => {
      const dest = path.join(tempDir, 'extract');
      expect(
        isSafeTarLinkTarget('qwen-code/bin/qwen', '../lib/cli.js', dest),
      ).toBe(true);
      expect(isSafeTarLinkTarget('qwen-code/bin/qwen', './qwen', dest)).toBe(
        true,
      );
    });

    // 【補足】'..hidden' のように '..' で始まる名前のディレクトリは親参照ではないので許可する。
    it('allows symlink targets in child directories starting with two dots', () => {
      const dest = path.join(tempDir, 'extract');
      expect(
        isSafeTarLinkTarget('qwen-code/bin/qwen', '../..hidden/tool', dest),
      ).toBe(true);
    });

    it('rejects symlink targets outside the extraction directory', () => {
      const dest = path.join(tempDir, 'extract');
      expect(
        isSafeTarLinkTarget('qwen-code/bin/qwen', '../../../etc/passwd', dest),
      ).toBe(false);
      expect(
        isSafeTarLinkTarget('qwen-code/bin/qwen', '/etc/passwd', dest),
      ).toBe(false);
      expect(
        isSafeTarLinkTarget(
          'qwen-code/bin/qwen',
          'C:\\Windows\\System32',
          dest,
        ),
      ).toBe(false);
    });

    // 【補足】展開先の中であっても、インストール対象の qwen-code/ の外（兄弟ディレクトリ）を指す
    // リンクは拒否する。インストール後にはその兄弟ディレクトリは存在しないため。
    it('rejects symlink targets outside the archive root that will be installed', () => {
      const dest = path.join(tempDir, 'extract');
      expect(
        isSafeTarLinkTarget('qwen-code/bin/qwen', '../../shared/node', dest),
      ).toBe(false);
      expect(
        isSafeTarLinkTarget('./qwen-code/bin/qwen', '../../shared/node', dest),
      ).toBe(false);
    });
  });

  // 【補足】isSafeTarEntry: エントリの種類（type）も含めた総合判定。tar の filter コールバックから
  // 呼ばれる想定。
  describe('isSafeTarEntry', () => {
    // 【補足】ハードリンクはリンク先に関わらず一律拒否する（既存ファイルへのハードリンクを作り、
    // 展開時に中身を上書きさせる攻撃があるため）。
    it('rejects hardlinks outright', () => {
      const dest = path.join(tempDir, 'extract');
      expect(
        isSafeTarEntry(
          'qwen-code/bin/qwen',
          { type: 'Link', linkpath: '../poc.txt' },
          dest,
        ),
      ).toBe(false);
    });

    it('allows safe regular entries and safe symlinks', () => {
      const dest = path.join(tempDir, 'extract');
      expect(isSafeTarEntry('qwen-code/bin/qwen', { type: 'File' }, dest)).toBe(
        true,
      );
      expect(isSafeTarEntry('qwen-code/lib', { type: 'Directory' }, dest)).toBe(
        true,
      );
      expect(
        isSafeTarEntry(
          'qwen-code/bin/qwen',
          { type: 'SymbolicLink', linkpath: '../lib/cli.js' },
          dest,
        ),
      ).toBe(true);
    });

    // 【補足】tar の filter の型定義では第 2 引数が fs.Stats の場合もあるので、Stats オブジェクトも
    // 受け付けて正しく判定できることを確認する（型の互換性のためのテスト）。
    it('accepts fs stats entries from tar filter typing', () => {
      const dest = path.join(tempDir, 'extract');
      const filePath = path.join(tempDir, 'entry.txt');
      fs.writeFileSync(filePath, 'entry');

      expect(
        isSafeTarEntry('qwen-code/bin/qwen', fs.statSync(filePath), dest),
      ).toBe(true);
    });

    // 【補足】デバイスファイルや FIFO（名前付きパイプ）など、通常の配布物に含まれない特殊ファイルは拒否する。
    it('rejects special archive entry types', () => {
      const dest = path.join(tempDir, 'extract');
      for (const type of [
        'BlockDevice',
        'CharacterDevice',
        'FIFO',
        'ContiguousFile',
      ]) {
        expect(isSafeTarEntry('qwen-code/bin/qwen', { type }, dest)).toBe(
          false,
        );
      }
    });
  });

  // 【補足】cleanupFirstTimeMigrationArtifacts: npm 版からの初回移行に失敗したとき、
  // ensureBinWrapper が作ったラッパーと .bashrc の PATH ブロックを取り除いて元に戻す。
  // ensureBinWrapper の戻り値（何を作ったかの記録）を受け取り、作ったものだけを消す。
  describe('cleanupFirstTimeMigrationArtifacts', () => {
    it.skipIf(process.platform === 'win32')(
      'removes the wrapper and PATH block created during a failed migration',
      () => {
        const originalHome = process.env['HOME'];
        const originalShell = process.env['SHELL'];
        const home = path.join(tempDir, 'home');
        process.env['HOME'] = home;
        process.env['SHELL'] = '/bin/bash';

        try {
          const standaloneDir = path.join(home, '.local', 'lib', 'qwen-code');
          const artifacts = ensureBinWrapper(standaloneDir, 'linux-x64');
          const wrapperPath = path.join(home, '.local', 'bin', 'qwen');
          const bashrc = path.join(home, '.bashrc');

          expect(fs.existsSync(wrapperPath)).toBe(true);
          expect(fs.readFileSync(bashrc, 'utf-8')).toContain(
            '# Qwen Code PATH block begin',
          );

          cleanupFirstTimeMigrationArtifacts(artifacts);

          expect(fs.existsSync(wrapperPath)).toBe(false);
          expect(fs.readFileSync(bashrc, 'utf-8')).not.toContain(
            '# Qwen Code PATH block begin',
          );
        } finally {
          process.env['HOME'] = originalHome;
          process.env['SHELL'] = originalShell;
        }
      },
    );
  });

  // 【補足】ロールバックと更新が同時に走らないよう、ロールバックも更新ロック（.qwen-update.lock、
  // 中身は保持プロセスの PID）を確認する。PID のプロセスが生きていれば拒否、死んでいれば続行する。
  describe('rollbackStandaloneUpdate — concurrent lock protection', () => {
    // 【補足】現在のプロセスの PID（＝確実に生きている）がロックを保持していれば拒否する。
    // `if (!result.ok)` は判別可能なユニオン型の絞り込みで、この中でだけ result.detail にアクセスできる。
    it('returns error when an active update holds the lock', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);
      fs.writeFileSync(path.join(standaloneDir, 'manifest.json'), '{}');
      fs.writeFileSync(path.join(oldDir, 'manifest.json'), '{}');
      fs.writeFileSync(lockPath, String(process.pid));
      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.detail).toContain('auto-update is currently in progress');
      }
      fs.unlinkSync(lockPath);
    });

    // 【補足】存在しない PID のロックは、前回の更新が異常終了した残骸とみなして無視する。
    it('proceeds when lock has dead PID', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.17.0' }),
      );
      fs.writeFileSync(
        path.join(oldDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.16.0' }),
      );
      fs.writeFileSync(lockPath, '999999999');
      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(true);
    });

    // Pin the permissive direction at the rollback lock check: a lock whose
    // content cannot name a live process must not wedge rollback. The marker
    // path in checkDeferredSwap intentionally fails closed on the same class
    // — the two directions are deliberate, not an inconsistency to resolve.
    //
    // 日本語
    // ロールバック時のロック確認が「寛容な側」に倒れることを固定する: 生きているプロセスを
    // 示せない内容のロックで、ロールバックが動けなくなってはならない。一方、checkDeferredSwap の
    // マーカー処理は、同じ種類の入力に対して意図的に安全側（fail closed＝拒否）に倒れる。
    // この 2 つの方向の違いは意図したもので、解消すべき不整合ではない。
    it('proceeds when the lock content is not a parseable PID', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.17.0' }),
      );
      fs.writeFileSync(
        path.join(oldDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.16.0' }),
      );
      fs.writeFileSync(lockPath, 'not-a-pid');
      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(true);
    });

    // 【補足】PID として有効な範囲を超える数値も「生きているプロセスではない」として続行する。
    it('proceeds when the lock holds an out-of-range PID', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const oldDir = `${standaloneDir}.old`;
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(standaloneDir);
      fs.mkdirSync(oldDir);
      fs.writeFileSync(
        path.join(standaloneDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.17.0' }),
      );
      fs.writeFileSync(
        path.join(oldDir, 'manifest.json'),
        JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.16.0' }),
      );
      fs.writeFileSync(lockPath, '99999999999999');
      const result = rollbackStandaloneUpdate(standaloneDir);
      expect(result.ok).toBe(true);
    });
  });

  // 【補足】acquireLock と Windows の遅延入れ替え（deferred swap）の関係を検証するテスト群。
  // Windows では実行中の qwen.exe 等を置き換えられないので、更新は次のように行われる:
  //   1. 新しい版を <dir>.new に用意し、終了後に入れ替える qwen-update.bat を起動する。
  //   2. その .bat の PID を <dir>.deferred（マーカーファイル）に書く。
  //   3. CLI 終了後に .bat が .new と現在の版を入れ替え、最後にマーカーとロックを消す。
  // acquireLock は次回の更新開始時に、これらの残骸（.new、.deferred、ロック）の状態から
  // 「入れ替え中なので待つべき」「残骸なので自動で片付けてよい」「人手での対処が必要」を判断する。
  // 原則は、確実に安全と言えない限り何も消さない（fail closed）。
  describe('acquireLock deferred marker handling', () => {
    // 【補足】マーカーの PID（現在のプロセス＝生存）が生きていれば、古いロックがあっても奪わず待たせる。
    it('rejects lock takeover while a deferred bat process is alive', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.writeFileSync(lockPath, '999999999');
      fs.writeFileSync(`${standaloneDir}.deferred`, String(process.pid));

      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        'A previous update is still being applied',
      );
      expect(fs.existsSync(lockPath)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
    });

    it('still waits on a below-threshold deferred marker with a live PID', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      const markerPath = `${standaloneDir}.deferred`;
      fs.writeFileSync(markerPath, String(process.pid));
      const belowThreshold = new Date(Date.now() - 14 * 60 * 1000);
      fs.utimesSync(markerPath, belowThreshold, belowThreshold);

      // A marker younger than PENDING_SWAP_STALE_MS can still belong to a
      // genuinely running swap — the wait-and-retry answer stays.
      // PENDING_SWAP_STALE_MS（15 分）より新しいマーカーは、本当に実行中の入れ替えのものである
      // 可能性がある — 「待って再試行」という回答のままにする。
      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        'A previous update is still being applied',
      );
    });

    it('routes an aged deferred marker with a live PID to the marker remedy', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      const markerPath = `${standaloneDir}.deferred`;
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      fs.writeFileSync(markerPath, String(process.pid));
      const aged = new Date(Date.now() - 16 * 60 * 1000);
      fs.utimesSync(markerPath, aged, aged);

      // A live bat PID with an aged marker is a hung bat or a reused PID;
      // "please wait" can never resolve it. The escape must name the marker
      // itself: removing only .new and the lock leaves the marker in place
      // and the next update hits this same branch again. And because the
      // branch fires precisely when a PID reads alive, the guard must stay
      // actionable when a qwen-update.bat really is running (hung bat) —
      // "act only if no bat is running" would be a dead end here. The
      // residue must not be disturbed: a stale marker proves the bat is
      // gone, not that .new is safe to delete, so swapProvenDead stays
      // false.
      //
      // 日本語
      // マーカーが古いのに bat の PID が生きている場合は、bat がハングしているか、PID が別のプロセスに
      // 再利用されている。「お待ちください」では決して解決しない。案内する対処にはマーカー自体を
      // 含めなければならない: .new とロックだけを消してもマーカーが残り、次の更新でまた同じ分岐に入る。
      // また、この分岐は PID が生きていると判定されたときにこそ発動するので、qwen-update.bat が本当に
      // 動いている（ハングしている）場合にも実行可能な案内でなければならない — 「bat が動いていなければ
      // 対処せよ」では行き止まりになる。残骸には触れてはならない: 古いマーカーは bat が終わったことを
      // 示しても、.new を消してよいことまでは示さないので、swapProvenDead は false のままにする。
      // 【補足】そのためメッセージは「動いていれば先に終了させ、その後マーカー・.new・ロックを消す」となる。
      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        `A previous update left a deferred-swap marker at ${markerPath}. ` +
          'If a qwen-update.bat process is still running, end it first; ' +
          `then remove the marker, the pending swap at ${standaloneDir}.new, and .qwen-update.lock, and try again.`,
      );
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
      // The freshly taken lock must be released on the way out.
      // 取得したばかりのロックは、抜けるときに必ず解放しなければならない。
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    // 【補足】ロックもマーカーも死んだ PID なら、マーカーを片付けてロックを奪い、自分の PID を書く。
    it('cleans a stale deferred marker before taking over a dead lock', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.writeFileSync(lockPath, '999999999');
      fs.writeFileSync(`${standaloneDir}.deferred`, '999999998');

      expect(acquireLock(lockPath, standaloneDir)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(false);
      expect(fs.readFileSync(lockPath, 'utf-8')).toBe(String(process.pid));
    });

    it('fails closed on an unparseable deferred marker', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.writeFileSync(lockPath, '999999999');
      fs.writeFileSync(`${standaloneDir}.deferred`, 'not-a-pid');

      // A torn marker cannot prove the bat is gone — the lock stays and the
      // marker is left for inspection instead of being swept under a heal.
      // The remedy names the marker itself: it is the artifact that keeps
      // re-triggering this branch once .new and the lock are removed.
      // 壊れた（途中まで書かれた）マーカーでは bat が終わったと証明できない — ロックは残し、
      // マーカーも自動修復で消してしまわずに調査用に残す。案内する対処にはマーカー自体を含める:
      // .new とロックを消した後もこの分岐を何度も引き起こすのはマーカーだからである。
      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        `A previous update left a deferred-swap marker at ${standaloneDir}.deferred. ` +
          'If no qwen-update.bat process is running, remove the marker, ' +
          `the pending swap at ${standaloneDir}.new, and .qwen-update.lock, then try again.`,
      );
      expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
    });

    // 【補足】マーカーの bat が死んでいれば入れ替えは起きないと確定するので、.new も削除してよい。
    it('removes a leftover .new directory when the deferred bat process is dead', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      fs.writeFileSync(`${standaloneDir}.deferred`, '999999998');

      expect(acquireLock(lockPath, standaloneDir)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(false);
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(false);
      expect(fs.readFileSync(lockPath, 'utf-8')).toBe(String(process.pid));
    });

    it('keeps a fresh marker-less .new that could still be mid-swap', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });

      // The parent spawns the bat before writing the marker, so a fresh
      // marker-less .new may belong to a swap in flight right now. Pin the
      // exact marker-less message: with no .deferred marker on disk the
      // pending swap really is the blocking artifact, and this text must
      // stay byte-identical.
      // 親プロセスはマーカーを書く前に bat を起動するので、マーカーの無い新しい .new は、まさに
      // 今進行中の入れ替えのものかもしれない。マーカー無しの場合のメッセージを正確に固定する:
      // ディスク上に .deferred マーカーが無ければ、妨げになっているのは本当に .new（入れ替え待ち）で
      // あり、この文言は 1 バイトも変えてはならない。
      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        `A previous update left a pending swap at ${standaloneDir}.new. ` +
          'If no qwen-update.bat process is running, remove the pending swap and .qwen-update.lock, then try again.',
      );
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
    });

    // 【補足】マーカーが無く、.new が 15 分以上前のものなら、進行中の入れ替えではないので削除してよい。
    it('removes a stale leftover .new directory when no deferred marker exists', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      const aged = new Date(Date.now() - 16 * 60 * 1000);
      fs.utimesSync(`${standaloneDir}.new`, aged, aged);

      expect(acquireLock(lockPath, standaloneDir)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(false);
      expect(fs.readFileSync(lockPath, 'utf-8')).toBe(String(process.pid));
    });

    it('fails closed when the stale .new cannot be removed', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      const aged = new Date(Date.now() - 16 * 60 * 1000);
      fs.utimesSync(`${standaloneDir}.new`, aged, aged);
      // An unremovable residue (a held file, EPERM on win32) must abort the
      // update: continuing would let atomicReplace delete the .old rollback
      // snapshot before its own retry fails with the same error.
      // 削除できない残骸（掴まれたファイル、win32 での EPERM）があれば更新を中止しなければならない:
      // 続行すると、atomicReplace が自分の再試行で同じエラーになる前に、ロールバック用の .old
      // スナップショットを消してしまう。
      rmSyncFailures.targets.push(`${standaloneDir}.new`);
      try {
        expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
          'could not be removed',
        );
        expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
        // The freshly taken lock must be released on the way out.
        // 取得したばかりのロックは、抜けるときに必ず解放しなければならない。
        expect(fs.existsSync(lockPath)).toBe(false);
      } finally {
        rmSyncFailures.targets.length = 0;
      }
    });

    // 【補足】bat が生きている間は .new もマーカーも残す（入れ替えの最中かもしれないため）。
    it('keeps a leftover .new directory while the deferred bat process is alive', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      fs.writeFileSync(`${standaloneDir}.deferred`, String(process.pid));

      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        'A previous update is still being applied',
      );
      // The in-flight swap must not be disturbed.
      // 進行中の入れ替えを乱してはならない。
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
    });

    it('fails closed when the deferred bat PID cannot be signalled', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      fs.writeFileSync(`${standaloneDir}.deferred`, '999999998');

      // Same fixture as the dead-bat case above; only the probe's answer
      // differs. EPERM — an elevated bat seen from an unelevated shell — means
      // the process exists, so it is not proof of death and the staged swap
      // must survive rather than be deleted mid-update.
      // 上の「bat が死んでいる」ケースと同じ準備で、生存確認（probe）の答えだけが違う。EPERM —
      // 管理者権限で動く bat を通常権限のシェルから見た場合 — はプロセスが存在することを意味するので、
      // 死の証明にはならず、用意された入れ替えは更新途中で削除されずに残らなければならない。
      // 【補足】process.kill(pid, 0) はシグナルを送らずに存在確認だけを行う Node.js の定番手法。
      // ESRCH なら存在しない、EPERM なら存在するが権限がない、を意味する。
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });
      try {
        expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
          'A previous update is still being applied',
        );
        expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
        expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
        // Fast path only: acquireLock wrote this lock itself, so the throw has
        // to release it. The release is keyed on the thrown message text, so
        // rewording that literal must not silently start leaking the lock.
        // 高速経路（ロックが無かった場合）に限る: acquireLock がこのロックを自分で書いたので、例外時には
        // 解放しなければならない。解放は投げたメッセージの文言で判定しているので、その文言を言い換えると
        // 黙ってロックが漏れ始める — それを検出するための確認。
        expect(fs.existsSync(lockPath)).toBe(false);
      } finally {
        kill.mockRestore();
      }
    });

    it('fails closed on the lock-theft path when the bat PID cannot be signalled', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      // The shape the fix exists for: a deferred swap keeps the lock (the
      // finally in performStandaloneUpdate releases it only when the result is
      // not 'deferred') and the bat deletes marker-then-lock only at its
      // :cleanup label, so the lock is present holding the exited CLI's PID
      // while the elevated bat lives. acquireLock therefore reaches the gate
      // by stealing the lock, not through the fast path.
      //
      // 日本語
      // この修正が対象とする状況: 遅延入れ替えはロックを保持したままにする（performStandaloneUpdate の
      // finally は結果が 'deferred' でない場合にだけロックを解放する）。bat は :cleanup ラベルに
      // 達したときに初めてマーカー → ロックの順で削除するので、管理者権限の bat が生きている間、
      // ロックは終了済みの CLI の PID を持ったまま存在する。そのため acquireLock は高速経路ではなく、
      // ロックを奪う（theft）経路を通ってこの判定に到達する。
      fs.writeFileSync(lockPath, '999999999');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      fs.writeFileSync(`${standaloneDir}.deferred`, '999999998');

      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });
      try {
        expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
          'A previous update is still being applied',
        );
        expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
        expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
        // Theft path: this process never owned the lock, so it must survive —
        // the opposite of the fast-path assertion above.
        // 奪取経路: このプロセスはロックを所有していなかったので、ロックは残らなければならない —
        // 上の高速経路での検証とは逆。
        expect(fs.readFileSync(lockPath, 'utf-8')).toBe('999999999');
      } finally {
        kill.mockRestore();
      }
    });

    it('still steals a lock whose holder cannot be signalled', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.writeFileSync(lockPath, '999999999');

      // Pins the permissive direction the comment on isProcessProvablyGone
      // declares: the lock-liveness callers keep using isProcessAlive on
      // purpose. No marker and no .new here, so nothing but the lock check is
      // under test — treating an unsignalable holder as alive would make the
      // lock un-stealable and re-block updates forever.
      // isProcessProvablyGone のコメントが宣言する「寛容な方向」を固定する: ロックの生存確認をする
      // 呼び出し元は、意図的に isProcessAlive を使い続ける。ここにはマーカーも .new も無いので、
      // 検証対象はロックの確認だけ — シグナルを送れない保持者を生存とみなすと、ロックを奪えなくなり、
      // 更新が永遠に妨げられてしまう。
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });
      try {
        expect(acquireLock(lockPath, standaloneDir)).toBe(true);
        expect(fs.readFileSync(lockPath, 'utf-8')).toBe(String(process.pid));
      } finally {
        kill.mockRestore();
      }
    });

    it('routes an impossible deferred PID to the remediation message', () => {
      const standaloneDir = path.join(tempDir, 'qwen-code');
      const lockPath = path.join(tempDir, '.qwen-update.lock');
      fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
      // Parses as a number but cannot be a PID, so process.kill answers
      // ERR_INVALID_ARG_TYPE rather than ESRCH and the probe says nothing
      // about liveness. This is a torn marker, not a live bat, so the user
      // needs the removal steps instead of being told to wait — and, being a
      // marker-present branch, the remedy must name the marker itself.
      // 数値としては読めるが PID にはなりえない値なので、process.kill は ESRCH ではなく
      // ERR_INVALID_ARG_TYPE を返し、生存確認は何も教えてくれない。これは生きている bat ではなく
      // 壊れたマーカーなので、ユーザーには「待て」ではなく削除手順が必要 — そしてマーカーが存在する
      // 分岐なので、案内にはマーカー自体を含めなければならない。
      fs.writeFileSync(`${standaloneDir}.deferred`, '99999999999999');

      expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
        `A previous update left a deferred-swap marker at ${standaloneDir}.deferred. ` +
          'If no qwen-update.bat process is running, remove the marker, ' +
          `the pending swap at ${standaloneDir}.new, and .qwen-update.lock, then try again.`,
      );
      expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
      expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it('routes a non-positive deferred PID to the remediation message even when the probe succeeds', () => {
      // process.kill(0, 0) signals the caller's own process group and
      // process.kill(-1, 0) signals every process the user may signal, so both
      // SUCCEED: a marker of 0 or -1 would probe as a live bat and the user
      // would be told to wait for a swap that cannot exist. The `<= 0` clause
      // is what routes it to the error carrying the removal steps instead.
      // process.kill(0, 0) は呼び出し元のプロセスグループ全体に、process.kill(-1, 0) はユーザーが
      // シグナルを送れる全プロセスに送るので、どちらも「成功」してしまう: マーカーが 0 や -1 だと
      // 生きている bat と判定され、存在しえない入れ替えを待つよう案内されてしまう。`<= 0` の条件が、
      // 代わりに削除手順付きのエラーへ振り分ける役目を担う。
      for (const marker of ['0', '-1']) {
        const standaloneDir = path.join(tempDir, `qwen-${marker}`);
        const lockPath = path.join(tempDir, `lock-${marker}.lock`);
        fs.mkdirSync(`${standaloneDir}.new`, { recursive: true });
        fs.writeFileSync(`${standaloneDir}.deferred`, marker);

        // The probe is mocked to look alive, so the clause under test is the
        // only thing standing between a torn marker and the "please wait"
        // dead end. This fragment is unique to deferredMarkerError: the
        // aged-marker escape says "If a qwen-update.bat process is still
        // running" and the wait branch carries no removal steps at all.
        // 生存確認は「生きている」ように見えるようモックしているので、壊れたマーカーと「お待ちください」
        // という行き止まりの間に立ちはだかるのは、検証対象の条件だけ。検証する文言は deferredMarkerError
        // に固有のもの: 古いマーカーの脱出用メッセージは "If a qwen-update.bat process is still running"
        // であり、待機の分岐には削除手順がまったく含まれない。
        const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
        try {
          expect(() => acquireLock(lockPath, standaloneDir)).toThrow(
            'If no qwen-update.bat process is running, remove the marker',
          );
          // Neither the staged swap nor the torn marker may be disturbed.
          // 用意された入れ替えも壊れたマーカーも乱してはならない。
          expect(fs.existsSync(`${standaloneDir}.new`)).toBe(true);
          expect(fs.existsSync(`${standaloneDir}.deferred`)).toBe(true);
          // Fast path only: the lock acquireLock wrote must be released.
          // 高速経路に限る: acquireLock が書いたロックは解放しなければならない。
          expect(fs.existsSync(lockPath)).toBe(false);
        } finally {
          kill.mockRestore();
        }
      }
    });
  });

  // 【補足】ensurePathInShellRc: ~/.local/bin を PATH に追加する設定を、SHELL 環境変数から判断した
  // シェルの rc ファイル（zsh → .zshrc、bash → .bashrc か .bash_profile、fish → config.fish）に追記する。
  // 追記部分は '# Qwen Code PATH block begin/end' で囲み、後で検出・削除できるようにする。
  // 各テストは HOME と SHELL を一時的に書き換え、finally で必ず元に戻す。
  describe.skipIf(process.platform === 'win32')('ensurePathInShellRc', () => {
    it('appends PATH export to zshrc when SHELL is zsh', () => {
      const binDir = path.join(tempDir, 'bin');
      const zshrc = path.join(tempDir, '.zshrc');
      fs.writeFileSync(zshrc, '# existing config\n');

      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;

      try {
        ensurePathInShellRc(binDir);
        const content = fs.readFileSync(zshrc, 'utf-8');
        expect(content).toContain('# Qwen Code PATH block begin');
        expect(content).toContain('# Qwen Code PATH block end');
        // Uses single-quoted paths matching install-qwen-standalone.sh shell_quote
        // install-qwen-standalone.sh の shell_quote と同じく、パスをシングルクォートで囲む。
        expect(content).toContain(`export PATH='${binDir}':$PATH`);
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】既にブロックが書かれていれば二重に追記しない（更新のたびに増えないように）。
    it('skips if block markers already in rc file', () => {
      const binDir = path.join(tempDir, 'bin');
      const zshrc = path.join(tempDir, '.zshrc');
      fs.writeFileSync(
        zshrc,
        `# Qwen Code PATH block begin\nexport PATH='${binDir}':$PATH\n# Qwen Code PATH block end\n`,
      );

      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;

      try {
        ensurePathInShellRc(binDir);
        const content = fs.readFileSync(zshrc, 'utf-8');
        const matches = content.match(/# Qwen Code PATH block begin/g);
        expect(matches).toHaveLength(1);
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】旧形式（インストーラーが書いた '# Added by Qwen Code standalone installer'）の
    // 設定がある場合も追記しない。
    it('skips if legacy marker already in rc file', () => {
      const binDir = path.join(tempDir, 'bin');
      const zshrc = path.join(tempDir, '.zshrc');
      fs.writeFileSync(
        zshrc,
        `# Added by Qwen Code standalone installer\nexport PATH="${binDir}:$PATH"\n`,
      );

      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;

      try {
        ensurePathInShellRc(binDir);
        const content = fs.readFileSync(zshrc, 'utf-8');
        const matches = content.match(/export PATH/g);
        expect(matches).toHaveLength(1);
        expect(content).not.toContain('# Qwen Code PATH block begin');
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】bash では .bashrc を優先し、.bash_profile には触れない。
    it('uses .bashrc before .bash_profile for bash shells', () => {
      const binDir = path.join(tempDir, 'bin');
      const bashrc = path.join(tempDir, '.bashrc');
      const profile = path.join(tempDir, '.bash_profile');
      fs.writeFileSync(bashrc, '# bashrc\n');
      fs.writeFileSync(profile, '# profile\n');

      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/bash';
      process.env['HOME'] = tempDir;

      try {
        ensurePathInShellRc(binDir);
        expect(fs.readFileSync(bashrc, 'utf-8')).toContain(
          '# Qwen Code PATH block begin',
        );
        expect(fs.readFileSync(profile, 'utf-8')).toBe('# profile\n');
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】.bashrc が無ければ .bash_profile に追記し、.bashrc を新規作成はしない。
    it('falls back to .bash_profile for bash when .bashrc is absent', () => {
      const binDir = path.join(tempDir, 'bin');
      const profile = path.join(tempDir, '.bash_profile');
      fs.writeFileSync(profile, '# profile\n');

      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/bash';
      process.env['HOME'] = tempDir;

      try {
        ensurePathInShellRc(binDir);
        expect(fs.readFileSync(profile, 'utf-8')).toContain(
          '# Qwen Code PATH block begin',
        );
        expect(fs.existsSync(path.join(tempDir, '.bashrc'))).toBe(false);
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】fish は export 構文が使えないので `set -gx PATH ...` で書く。
    it('appends set -gx PATH for fish shell (matching install script)', () => {
      const binDir = path.join(tempDir, 'bin');
      const fishDir = path.join(tempDir, '.config', 'fish');
      const fishConfig = path.join(fishDir, 'config.fish');
      fs.mkdirSync(fishDir, { recursive: true });
      fs.writeFileSync(fishConfig, '# existing config\n');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/usr/bin/fish';
      process.env['HOME'] = tempDir;
      try {
        ensurePathInShellRc(binDir);
        const content = fs.readFileSync(fishConfig, 'utf-8');
        // Matches install-qwen-standalone.sh's maybe_update_shell_path fish branch
        // install-qwen-standalone.sh の maybe_update_shell_path の fish 分岐と同じ形式にする。
        expect(content).toContain('set -gx PATH');
        expect(content).toContain('# Qwen Code PATH block begin');
        expect(content).toContain('# Qwen Code PATH block end');
        expect(content).toContain(binDir);
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】fish でもパス中の ' をエスケープしてシングルクォートで囲む。
    it('escapes single quotes in fish PATH entries', () => {
      const binDir = path.join(tempDir, "o'brien", 'bin');
      const fishDir = path.join(tempDir, '.config', 'fish');
      const fishConfig = path.join(fishDir, 'config.fish');
      fs.mkdirSync(fishDir, { recursive: true });
      fs.writeFileSync(fishConfig, '# existing config\n');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/usr/bin/fish';
      process.env['HOME'] = tempDir;
      try {
        ensurePathInShellRc(binDir);
        const content = fs.readFileSync(fishConfig, 'utf-8');
        expect(content).toContain("set -gx PATH '");
        expect(content).toContain("o'\\''brien");
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】~/.config/fish/ が無くても、親ディレクトリを作成してから config.fish に書く。
    it('creates fish config parent directories before appending PATH', () => {
      const binDir = path.join(tempDir, 'bin');
      const fishConfig = path.join(tempDir, '.config', 'fish', 'config.fish');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/usr/bin/fish';
      process.env['HOME'] = tempDir;
      try {
        expect(fs.existsSync(path.dirname(fishConfig))).toBe(false);
        ensurePathInShellRc(binDir);
        const content = fs.readFileSync(fishConfig, 'utf-8');
        expect(content).toContain('set -gx PATH');
        expect(content).toContain(binDir);
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】'$(evil)' のようなコマンド置換もシングルクォート内では実行されないので、
    // パスをそのままクォートして書けば安全であることを確認する。
    it('allows shell metacharacters in single-quoted PATH entries', () => {
      const binDir = path.join(tempDir, 'bin$(evil)');
      const zshrc = path.join(tempDir, '.zshrc');
      fs.writeFileSync(zshrc, '# existing config\n');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;
      try {
        ensurePathInShellRc(binDir);
        expect(fs.readFileSync(zshrc, 'utf-8')).toContain(
          `export PATH='${binDir}':$PATH`,
        );
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】以下 3 件: 改行・NUL バイト・CR を含むパスは、クォートしても rc ファイルに安全に
    // 埋め込めない（行を分けて任意のコマンドを注入できる）ので拒否する。
    it('rejects binDir with newlines', () => {
      const binDir = path.join(tempDir, 'bin\nevil');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;
      try {
        expect(() => ensurePathInShellRc(binDir)).toThrow(
          'unsafe for shell embedding',
        );
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    it('rejects binDir with null bytes', () => {
      const binDir = path.join(tempDir, 'bin\0evil');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;
      try {
        expect(() => ensurePathInShellRc(binDir)).toThrow(
          'unsafe for shell embedding',
        );
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    it('rejects binDir with carriage returns', () => {
      const binDir = path.join(tempDir, 'bin\revil');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/zsh';
      process.env['HOME'] = tempDir;
      try {
        expect(() => ensurePathInShellRc(binDir)).toThrow(
          'unsafe for shell embedding',
        );
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });

    // 【補足】対応していないシェル（csh 等）では何もしない（誤った構文を書き込まないため）。
    it('does nothing for unknown shells', () => {
      const binDir = path.join(tempDir, 'bin');
      const origShell = process.env['SHELL'];
      const origHome = process.env['HOME'];
      process.env['SHELL'] = '/bin/csh';
      process.env['HOME'] = tempDir;

      try {
        ensurePathInShellRc(binDir);
        // No rc file should be created
        // rc ファイルは 1 つも作られてはならない。
        expect(
          fs.readdirSync(tempDir).filter((f) => f.startsWith('.')),
        ).toHaveLength(0);
      } finally {
        process.env['SHELL'] = origShell;
        process.env['HOME'] = origHome;
      }
    });
  });
});

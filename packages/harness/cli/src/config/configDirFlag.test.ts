/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: configDirFlag.ts のテスト。`--config-dir <path>` フラグ（ユーザー設定
// ディレクトリ ~/.qwen の置き場所を変える）と、環境変数 `<接頭辞>CONFIG_DIR_NAME`（ディレクトリ名
// `.qwen` 自体を変える）の検証ロジックを確認する。主な観点:
//   - argv の解析（`--config-dir x` / `--config-dir=x` / `--` 以降は無視）
//   - 絶対パス化・Unicode 正規化（NFC）して globalThis に保存し、環境変数は書き換えないこと
//   - パスがファイル・壊れたシンボリックリンクの場合は process.exit(1) で起動を止めること
//   - ディレクトリ名の妥当性（Windows 予約名・区切り文字・長さ）と保護名（.git 等）の拒否
// applyConfigDirFlagFromArgv() は CLI 起動の最初期（コマンド解析より前）に呼ばれる。
import path from 'node:path';
import { ENV_CONFIG_DIR } from '@qwen-code/core';
import * as fs from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyConfigDirFlagFromArgv,
  clearConfigDirFlagOverrideForTest,
  getConfigDirNameEnvError,
  parseConfigDirFlag,
} from './configDirFlag.js';

// 【補足】本体（configDirFlag.ts）が上書き先パスを保存する globalThis のキー。Symbol.for() は
// 同じ文字列なら同じシンボルを返すため、テストからも同じ場所を読める。core 側の
// packages/harness/core/src/utils/paths.ts もこのキーで値を参照する。
const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');

// 【補足】globalThis に保存された上書き先パスを読むテスト用ヘルパー。
function getConfigDirOverride(): string | undefined {
  return (globalThis as Record<symbol, string | undefined>)[
    CONFIG_HOME_DIR_OVERRIDE_KEY
  ];
}

// 【補足】各テストで日本語（中文）・空白を含む一時ディレクトリを作り、後始末で
// 上書き状態・環境変数・モックをすべて元に戻す（グローバル状態を触るテストなので重要）。
describe('configDirFlag', () => {
  let tempRoot: string;
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'config-dir-中文 空格-'));
  });
  afterEach(() => {
    clearConfigDirFlagOverrideForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // 【補足】parseConfigDirFlag の基本形: 値が別の引数で渡される形と `=` でつなぐ形の両方を受け付ける。
  it('parses --config-dir followed by a path', () => {
    expect(
      parseConfigDirFlag(['node', 'script.js', '--config-dir', '/tmp/qwen']),
    ).toEqual({ value: '/tmp/qwen' });
  });

  it('parses --config-dir=<path>', () => {
    expect(
      parseConfigDirFlag(['node', 'script.js', '--config-dir=/tmp/qwen']),
    ).toEqual({ value: '/tmp/qwen' });
  });

  // 【補足】`--` 以降はプロンプトなどの位置引数として扱う慣習があるため、フラグと解釈しない。
  it('ignores --config-dir after --', () => {
    expect(
      parseConfigDirFlag([
        'node',
        'script.js',
        '--',
        '--config-dir',
        '/tmp/qwen',
      ]),
    ).toEqual({});
  });

  // 【補足】相対パスを渡しても絶対パスに解決されること、'é'（e + 結合用アクセント記号 = NFD 形式）が
  // 'é'（NFC 形式）に正規化されること、存在しないディレクトリを勝手に作らないこと、
  // そして子プロセスに伝わる環境変数 ENV_CONFIG_DIR は設定せず、プロセス内の上書きだけで済ませることを確認する。
  it('sets an absolute in-process override without setting ENV_CONFIG_DIR', () => {
    vi.stubEnv(ENV_CONFIG_DIR, undefined);

    const resolved = applyConfigDirFlagFromArgv([
      'node',
      'script.js',
      '--config-dir',
      path.relative(process.cwd(), path.join(tempRoot, 'e\u0301quipe')),
    ]);

    const expected = path.join(tempRoot, 'équipe');
    expect(resolved).toBe(expected);
    expect(fs.existsSync(expected)).toBe(false);
    expect(getConfigDirOverride()).toBe(expected);
    expect(process.env[ENV_CONFIG_DIR]).toBeUndefined();
  });

  // 【補足】既に環境変数 ENV_CONFIG_DIR が設定されていても、フラグはプロセス内の上書きだけを行い、
  // 環境変数の値は変えない。
  it('does not modify an existing ENV_CONFIG_DIR environment variable', () => {
    vi.stubEnv(ENV_CONFIG_DIR, '/tmp/env-qwen-config');

    const target = path.join(tempRoot, 'flag-config');
    applyConfigDirFlagFromArgv(['node', 'script.js', `--config-dir=${target}`]);

    expect(getConfigDirOverride()).toBe(target);
    expect(process.env[ENV_CONFIG_DIR]).toBe('/tmp/env-qwen-config');
  });

  // 【補足】既存ディレクトリを指定しても中身（settings.json）を一切変更しないこと。
  it('keeps an existing directory and its settings', () => {
    const target = path.join(tempRoot, 'existing');
    fs.mkdirSync(target);
    const settings = path.join(target, 'settings.json');
    fs.writeFileSync(settings, '{"mcpServers":{}}');
    expect(
      applyConfigDirFlagFromArgv(['node', 'cli', '--config-dir', target]),
    ).toBe(target);
    expect(fs.readFileSync(settings, 'utf8')).toBe('{"mcpServers":{}}');
  });

  // 【補足】指定パスが通常ファイルなら、stderr に「not a directory」とパスを出して exit(1) すること。
  // process.exit を「例外を投げる」モックに置き換えることで、テストランナーが本当に終了するのを防ぎつつ
  // 呼び出しを検出している。上書きが設定されず、ファイル内容も変わらないことも確認する。
  it('exits before setting the override when the config path is a file', () => {
    const file = path.join(tempRoot, 'afile.txt');
    fs.writeFileSync(file, 'not-a-directory');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(() =>
      applyConfigDirFlagFromArgv(['node', 'cli', '--config-dir', file]),
    ).toThrow('process.exit called');
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain('not a directory');
    expect(String(stderr.mock.calls[0]?.[0])).toContain(file);
    expect(getConfigDirOverride()).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('not-a-directory');
  });

  // 【補足】ディレクトリを指すシンボリックリンク（Windows ではジャンクション）は有効な設定ディレクトリとして受け付け、
  // リンク先ではなくリンクのパスそのものを返す。
  it('accepts a directory symlink (or a Windows junction)', () => {
    const target = path.join(tempRoot, 'directory');
    const link = path.join(tempRoot, 'directory-link');
    fs.mkdirSync(target);
    fs.symlinkSync(
      target,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(
      applyConfigDirFlagFromArgv(['node', 'cli', '--config-dir', link]),
    ).toBe(link);
  });

  // 【補足】ファイルを指すリンク・リンク先が存在しない壊れたリンクは拒否し、リンクを置き換えたり
  // リンク先を作成したりしないこと。Windows ではシンボリックリンク作成に権限が必要なため skipIf で除外する。
  it.skipIf(process.platform === 'win32').each(['file', 'missing'])(
    'rejects a symlink to a %s target without replacing it',
    (kind) => {
      const target = path.join(tempRoot, 'target');
      const link = path.join(tempRoot, 'file-link');
      if (kind === 'file') fs.writeFileSync(target, 'not-a-directory');
      fs.symlinkSync(target, link, 'file');
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('process.exit called');
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      expect(() =>
        applyConfigDirFlagFromArgv(['node', 'cli', '--config-dir', link]),
      ).toThrow('process.exit called');
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(String(stderr.mock.calls[0]?.[0])).toContain('not a directory');
      expect(String(stderr.mock.calls[0]?.[0])).toContain(link);
      expect(getConfigDirOverride()).toBeUndefined();
      expect(fs.readlinkSync(link)).toBe(target);
      if (kind === 'missing') expect(fs.existsSync(target)).toBe(false);
    },
  );

  // 【補足】`--config-dir` の後に値がない場合、分かりやすいエラー文を出して exit(1) すること。
  it('exits with a clear error when --config-dir is missing a value', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    expect(() =>
      applyConfigDirFlagFromArgv(['node', 'script.js', '--config-dir']),
    ).toThrow('process.exit called');

    expect(exit).toHaveBeenCalledWith(1);
    expect(String(stderr.mock.calls[0]?.[0] ?? '')).toContain(
      '--config-dir requires a directory path',
    );
  });

  // 【補足】ここから getConfigDirNameEnvError()（環境変数 QWEN_CONFIG_DIR_NAME の検証）のテスト。
  // 受け付ける名前の例: 未設定・空文字（= 既定値を使う）、ドット始まり、CJK 文字、結合文字、
  // 空白を含む名前、64 文字ちょうど（NFC 正規化後に数える）など。戻り値 undefined は「エラーなし」。
  it.each([
    undefined,
    '',
    'abc',
    '.abc',
    'agents',
    '.agents',
    'abc.def',
    '目录',
    'e\u0301quipe',
    `e\u0301${'a'.repeat(63)}`,
    'name with spaces',
    '_',
    '-',
    '目'.repeat(64),
  ])('accepts the global config directory name %j', (value) => {
    expect(
      getConfigDirNameEnvError(
        { QWEN_CONFIG_DIR_NAME: value },
      ),
    ).toBeUndefined();
  });

  // 【補足】保護対象の名前（VCS・IDE・依存パッケージ用ディレクトリ）は大文字小文字を区別せず拒否する。
  // 設定ディレクトリをこれらの名前にすると、git 管理領域などを壊す恐れがあるため。
  it.each([
    '.git',
    '.GIT',
    '.svn',
    '.hg',
    '.vscode',
    '.IDEA',
    '.husky',
    '.github',
    'node_modules',
    'Node_Modules',
    'bower_components',
  ])('reports the protected global config directory name %j', (value) => {
    expect(
      getConfigDirNameEnvError(
        { QWEN_CONFIG_DIR_NAME: value },
      ),
    ).toContain(
      'QWEN_CONFIG_DIR_NAME must not use protected directory name',
    );
  });

  // 【補足】不正な名前: '.' / '..'（親ディレクトリへの脱出）、前後の空白、末尾のドット、パス区切り（/ \）、
  // Windows で使えない文字（: @ など）や予約デバイス名（CON / PRN / AUX / NUL / COMn / LPTn、拡張子付きも含む）、
  // 絵文字、NUL 文字、改行、65 文字以上。どの OS でも安全に使える名前だけを許可する方針。
  // 【補足】保護名と部分一致するだけの名前（.github-backup、my.git など）を誤って拒否しないこと（過剰マッチの防止）。
  it.each(['.agents', '.github-backup', 'my.git', 'config-service'])(
    'does not overmatch the valid global config directory name %j',
    (value) => {
      expect(
        getConfigDirNameEnvError(
          { QWEN_CONFIG_DIR_NAME: value },
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    '.',
    '..',
    ' leading',
    'trailing ',
    ' ',
    'abc.',
    'a/b',
    'a\\b',
    'a:b',
    'a@b',
    'emoji-😀',
    `a\0b`,
    'line\nbreak',
    'CON',
    'con.txt',
    'PRN',
    'AUX.log',
    'NUL',
    'COM1',
    'com9.json',
    'LPT1',
    'lpt9.md',
    'a'.repeat(65),
  ])(
    'reports the invalid global config directory name %j',
    (value) => {
      expect(
        getConfigDirNameEnvError(
          { QWEN_CONFIG_DIR_NAME: value },
        ),
      ).toContain(
        'QWEN_CONFIG_DIR_NAME must be a valid directory name',
      );
    },
  );

  // 【補足】接頭辞（第 2 引数）が 'EXAMPLE_CN_' の製品ビルドでは、その接頭辞の変数だけを検証し、
  // QWEN_CONFIG_DIR_NAME が不正でも無視すること。エラー文には検証した変数名が入る。
  it('validates only the CN variable in CN builds', () => {
    expect(
      getConfigDirNameEnvError(
        {
          QWEN_CONFIG_DIR_NAME: 'a/b',
          EXAMPLE_CN_CONFIG_DIR_NAME: '.agents',
        },
        'EXAMPLE_CN_',
      ),
    ).toBeUndefined();
    expect(
      getConfigDirNameEnvError(
        {
          QWEN_CONFIG_DIR_NAME: 'abc',
          EXAMPLE_CN_CONFIG_DIR_NAME: 'a/b',
        },
        'EXAMPLE_CN_',
      ),
    ).toContain('EXAMPLE_CN_CONFIG_DIR_NAME');
  });

  // 【補足】どの接頭辞を選んでも、その接頭辞の変数に対して同じ検証が働くこと。
  it.each(['QWEN_', 'EXAMPLE_', 'EXAMPLE_CN_'])(
    'validates the selected %s namespace',
    (prefix) => {
      expect(getConfigDirNameEnvError({
        [`${prefix}CONFIG_DIR_NAME`]: '.git',
      }, prefix)).toContain(`${prefix}CONFIG_DIR_NAME must not use protected directory name`);
    },
  );

  // 【補足】既定の QWEN_ 接頭辞では、他製品向けの変数（EXAMPLE_* が残っていても）は見ないこと。
  it('ignores stale product variables with the default Qwen prefix', () => {
    expect(getConfigDirNameEnvError({
      QWEN_CONFIG_DIR_NAME: 'valid',
      EXAMPLE_CONFIG_DIR_NAME: '.git',
      EXAMPLE_CN_CONFIG_DIR_NAME: 'a/b',
    })).toBeUndefined();
  });

  // 【補足】applyConfigDirFlagFromArgv は argv の解析前に環境変数を検証し、不正な名前なら exit(1) する。
  // BRAND_ENV_PREFIX は製品ごとの環境変数接頭辞を決める変数で、ここでは QWEN_ に固定している。
  it('exits before flag parsing when the directory name is invalid', () => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'QWEN_');
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'a/b');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    expect(() => applyConfigDirFlagFromArgv(['node', 'script.js'])).toThrow(
      'process.exit called',
    );
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(stderr.mock.calls[0]?.[0] ?? '')).toContain(
      'QWEN_CONFIG_DIR_NAME',
    );
  });

  // 【補足】保護名（.GIT。大文字でも対象）の場合も同様に起動前に終了すること。
  it('exits before flag parsing when the directory name is protected', () => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'QWEN_');
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', '.GIT');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    expect(() => applyConfigDirFlagFromArgv(['node', 'script.js'])).toThrow(
      'process.exit called',
    );
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(stderr.mock.calls[0]?.[0] ?? '')).toContain(
      'QWEN_CONFIG_DIR_NAME must not use protected directory name',
    );
  });
});

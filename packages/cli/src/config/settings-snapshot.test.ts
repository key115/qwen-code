/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import nodeOs from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeTree as describeTreeUnder } from '../test-utils/describe-tree.js';
import { resetHomeEnvBootstrapForTesting } from './environment.js';
import { readSettingsSnapshot } from './settings.js';

// 【補足】このファイルの役割: readSettingsSnapshot()（settings.ts）の単体テスト。
// readSettingsSnapshot は loadSettings() と同じ規則（各スコープのマージ、移行、信頼判定、${VAR} 展開）で
// 設定を読むが、ディスクにも process.env にも一切書き込まない「読み取り専用」版。
// デーモン（qwen serve）が複数ワークスペースを扱う際に使われる（例: serve/server/worktree-root.ts、
// config/managed-compatibility.ts）。デーモンは 1 プロセスで多数のワークスペースを扱うため、
// あるワークスペースの読み込みがプロセス全体の環境変数やファイルを変えてしまうと、他のワークスペースに波及する。
// このテストは主に次を保証する:
//   - ファイルの場所と ${VAR} の値は、引数 environment だけから決まる（process.env は使わない）
//   - 移行・正規化はメモリ上だけで行い、ファイルツリーを変えない（describeTree() の前後比較で確認）
//   - 壊れた設定は loadSettings のように修復せず、何も書かずに例外を投げる

describe('readSettingsSnapshot', () => {
  let root: string;
  let workspace: string;
  let environment: NodeJS.ProcessEnv;
  let userFile: string;
  let workspaceFile: string;
  let systemFile: string;
  let processEnvironment: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-settings-snapshot-')),
    );
    workspace = path.join(root, 'workspace');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    environment = {
      QWEN_HOME: path.join(root, 'qwen-home'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
        root,
        'system',
        'settings.json',
      ),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
        root,
        'system',
        'system-defaults.json',
      ),
    };
    fs.mkdirSync(environment['QWEN_HOME']!, { recursive: true });
    fs.mkdirSync(path.join(root, 'system'), { recursive: true });
    userFile = path.join(environment['QWEN_HOME']!, 'settings.json');
    workspaceFile = path.join(workspace, '.qwen', 'settings.json');
    systemFile = environment['QWEN_CODE_SYSTEM_SETTINGS_PATH']!;
    // Point the process at the same tree, with a home .env that sets a
    // bootstrap key, so a step that writes through process-level paths or the
    // process environment is visible here.
    //
    // 日本語
    // プロセスが同じファイル構成を参照するようにし、初期化用のキーを
    // ホームの .env に置く。プロセス全体で使うパスや環境を
    // 変更した処理があれば、ここで検出できる。
    fs.writeFileSync(
      path.join(environment['QWEN_HOME']!, '.env'),
      `QWEN_RUNTIME_DIR=${path.join(root, 'runtime-from-env')}\n`,
    );
    for (const key of [
      'QWEN_HOME',
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    ]) {
      vi.stubEnv(key, environment[key]);
    }
    vi.stubEnv('QWEN_RUNTIME_DIR', undefined);
    // The home .env pre-resolution runs once per process; re-arm it so a
    // snapshot that ran it would write QWEN_RUNTIME_DIR here.
    //
    // 日本語
    // ホームの .env の事前解決はプロセスごとに一度だけ動く。もう一度実行できる状態に戻し、
    // スナップショット処理が呼び出した場合に QWEN_RUNTIME_DIR への書き込みで分かるようにする。
    resetHomeEnvBootstrapForTesting();
    processEnvironment = { ...process.env };
  });

  // 【補足】すべてのテストの後で「process.env がテスト開始時（processEnvironment）から変わっていないこと」を検証する。
  // 各テストが個別に確認しなくても、スナップショット読み込みが環境変数を汚していないことを共通で保証できる。
  // テスト内で意図的に stubEnv した場合は、その直後に processEnvironment を取り直している。
  afterEach(() => {
    try {
      expect(process.env).toEqual(processEnvironment);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const read = (workspaceTrusted = true) =>
    readSettingsSnapshot(workspace, { environment, workspaceTrusted });

  // 【補足】describeTree は一時ディレクトリ配下のファイル構成と内容を比較可能な形で返すテスト用ヘルパー
  // （test-utils/describe-tree.ts）。処理前後で一致すれば「何も書き込んでいない」ことの証拠になる。
  const describeTree = () => describeTreeUnder(root);

  // 【補足】process.env 側の QWEN_HOME などをわざと別の場所（elsewhere）に向けたうえで、引数 environment の
  // 指す 4 層（user / workspace / system / system-defaults）が読まれマージされることを確認する。
  // 未信頼（workspaceTrusted: false）ならワークスペース層（hideTips）が無視されることも確認する。
  it('locates and merges the layers through the given environment', () => {
    vi.stubEnv('QWEN_HOME', path.join(root, 'elsewhere'));
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(root, 'elsewhere.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(root, 'elsewhere-defaults.json'),
    );
    processEnvironment = { ...process.env };
    fs.writeFileSync(
      userFile,
      JSON.stringify({ $version: 4, ui: { theme: 'User Theme' } }),
    );
    fs.writeFileSync(
      workspaceFile,
      JSON.stringify({ $version: 4, ui: { hideTips: true } }),
    );
    fs.writeFileSync(
      systemFile,
      JSON.stringify({ $version: 4, general: { preferredEditor: 'vim' } }),
    );
    fs.writeFileSync(
      environment['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!,
      JSON.stringify({ $version: 4, context: { fileName: 'DEFAULTS.md' } }),
    );

    const trusted = read();
    expect(trusted.merged.ui?.theme).toBe('User Theme');
    expect(trusted.merged.ui?.hideTips).toBe(true);
    expect(trusted.merged.general?.preferredEditor).toBe('vim');
    expect(trusted.merged.context?.fileName).toBe('DEFAULTS.md');
    expect(trusted.user.path).toBe(userFile);

    const untrusted = read(false);
    expect(untrusted.merged.ui?.hideTips).toBeUndefined();
    expect(untrusted.isTrusted).toBe(false);
  });

  // 【補足】設定値中の ${VAR} は environment の値で展開され、process.env にしか無い変数は展開されず文字列のまま残る。
  it('resolves placeholders only from the given environment', () => {
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        $version: 4,
        general: { preferredEditor: '${QWEN_SNAPSHOT_TEST_EDITOR}' },
        ui: { theme: '${QWEN_SNAPSHOT_TEST_THEME}' },
      }),
    );
    environment['QWEN_SNAPSHOT_TEST_EDITOR'] = 'nano';
    vi.stubEnv('QWEN_SNAPSHOT_TEST_EDITOR', 'vim');
    vi.stubEnv('QWEN_SNAPSHOT_TEST_THEME', 'Process Theme');
    processEnvironment = { ...process.env };

    const merged = read().merged;
    expect(merged.general?.preferredEditor).toBe('nano');
    expect(merged.ui?.theme).toBe('${QWEN_SNAPSHOT_TEST_THEME}');
  });

  // 【補足】Windows では環境変数名の大文字小文字が区別されないため、MODE と mode のように表記違いが両方あると
  // 子プロセス起動時に片方（ソート順で先のもの）しか渡らない。スナップショットも子プロセスと同じ値で展開することを確認する。
  // process.platform は読み取り専用なので Object.defineProperty で一時的に 'win32' に差し替え、finally で戻している。
  it('resolves placeholders on Windows as a spawned session host sees them', () => {
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        $version: 4,
        tools: { approvalMode: '${mode}' },
        general: { preferredEditor: '${Editor}' },
      }),
    );
    // A workspace .env can add a second spelling beside the daemon's own;
    // spawn passes on only the one that sorts first.
    //
    // 日本語
    // ワークスペースの .env で、デーモンと同じ名前の別表記を追加できる。
    // 子プロセスへ渡すのは、並べ替えで先になる表記だけ。
    environment['MODE'] = 'plan';
    environment['mode'] = 'default';
    environment['EDITOR'] = 'vim';
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const merged = read().merged;
      expect(merged.tools?.approvalMode).toBe('plan');
      expect(merged.general?.preferredEditor).toBe('vim');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  // 【補足】QWEN_HOME が指定されている場合、旧来の ~/.qwen に設定が残っていても読みにいかない
  // （通常の loadSettings はその場合に移動の警告を出すが、スナップショットは警告もしない）。
  it('never looks for user settings the process home still holds', () => {
    // A process whose QWEN_HOME has moved away from a home that still holds
    // settings warns about the move after swapping QWEN_HOME to find them.
    //
    // 日本語
    // 設定が残っているホームから QWEN_HOME を移したプロセスでは、
    // 読み込み先を切り替えた後で移動について警告する。
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.qwen', 'settings.json'),
      JSON.stringify({ $version: 4, ui: { theme: 'Old Home' } }),
    );
    vi.stubEnv('HOME', home);
    processEnvironment = { ...process.env };

    const settings = read();
    expect(settings.migrationWarnings).toEqual([]);
    expect(settings.merged.ui?.theme).toBeUndefined();
  });

  // 【補足】$version: 3 のユーザー設定と $version の無いワークスペース設定が、メモリ上では 4 になっているのに
  // ファイルツリーは変わらないことを確認する。破損復旧用の環境変数（QWEN_CODE_SETTINGS_*）も消費しない。
  it('migrates and normalizes in memory without writing or changing the environment', () => {
    fs.writeFileSync(userFile, JSON.stringify({ $version: 3 }));
    fs.writeFileSync(workspaceFile, '{}');
    // A relaunched parent's corruption marker stays for the process itself.
    //
    // 日本語
    // 再起動された親の破損マーカーは、そのプロセス自身のために保持する。
    vi.stubEnv('QWEN_CODE_SETTINGS_CORRUPTED_PATH', `${userFile}.corrupted`);
    vi.stubEnv('QWEN_CODE_SETTINGS_WAS_RECOVERED', '1');
    processEnvironment = { ...process.env };
    const treeBefore = describeTree();

    const settings = read();

    const version = (layer: { settings: object }) =>
      (layer.settings as Record<string, unknown>)['$version'];
    expect(version(settings.user)).toBe(4);
    expect(version(settings.workspace)).toBe(4);
    expect(describeTree()).toEqual(treeBefore);
  });

  // A missing home directory is a valid state (#16861): the snapshot falls
  // back to the unresolved home path and still reads every layer. The
  // managed-compatibility evaluation keeps its own throw-based check through
  // the same resolveHomeDirectory, ahead of any snapshot read.
  //
  // 日本語
  // ホームディレクトリがなくても正常な状態として扱う（#16861）。スナップショットは
  // 未解決のホームのパスを使い、全スコープから読み込む。
  // 管理モードの互換性判定では、従来どおり例外を使う検査として、
  // スナップショットを読む前に同じ resolveHomeDirectory を呼び出す。
  it('reads the layers when the home directory cannot be resolved', () => {
    fs.writeFileSync(
      userFile,
      JSON.stringify({ $version: 4, ui: { theme: 'User Theme' } }),
    );
    fs.writeFileSync(
      workspaceFile,
      JSON.stringify({ $version: 4, ui: { hideTips: true } }),
    );
    // Builtin named exports follow the module object only after a sync.
    //
    // 日本語
    // 組み込みモジュールの名前付きエクスポートには、同期後にだけモジュールオブジェクトの変更が反映される。
    const homedir = nodeOs.homedir;
    nodeOs.homedir = () => path.join(root, 'missing-home');
    syncBuiltinESMExports();
    try {
      const settings = read();
      expect(settings.merged.ui?.theme).toBe('User Theme');
      expect(settings.merged.ui?.hideTips).toBe(true);
    } finally {
      nodeOs.homedir = homedir;
      syncBuiltinESMExports();
    }
  });

  // 【補足】environment を渡し忘れた場合に process.env へフォールバックせず、即座に例外にすることを確認する。
  // フォールバックすると、壊れたワークスペース設定のリセットなど loadSettings の書き込みが走ってしまう。
  it('reads and writes nothing without an environment', () => {
    // The process points at the same tree, so a read through process-level
    // paths would migrate the user file and reset the workspace file.
    //
    // 日本語
    // プロセスも同じファイル構成を参照する。プロセス全体で使うパスから読み込むと、
    // ユーザー設定ファイルが移行され、ワークスペース設定ファイルがリセットされる。
    fs.writeFileSync(userFile, JSON.stringify({ $version: 3 }));
    fs.writeFileSync(workspaceFile, '{ "ui": ');
    const treeBefore = describeTree();

    expect(() =>
      readSettingsSnapshot(workspace, {
        environment: undefined as unknown as NodeJS.ProcessEnv,
        workspaceTrusted: true,
      }),
    ).toThrow('A settings snapshot needs an environment.');
    expect(describeTree()).toEqual(treeBefore);
  });

  // 【補足】読めない・解釈できない設定の各パターンで、修復（{} への書き換えやバックアップ）をせず
  // 例外を投げ、ファイルツリーが変わらないことを表駆動で確認する。
  it.each([
    [
      'invalid workspace JSON',
      () => fs.writeFileSync(workspaceFile, '{ "ui": '),
    ],
    ['invalid user JSON', () => fs.writeFileSync(userFile, '{ "ui": ')],
    [
      'a JSON value that is not an object',
      () => fs.writeFileSync(userFile, '[]'),
    ],
    [
      'a version this build cannot migrate',
      () => fs.writeFileSync(userFile, JSON.stringify({ $version: 99 })),
    ],
    [
      'a version that is not an integer',
      () => fs.writeFileSync(userFile, JSON.stringify({ $version: '4' })),
    ],
    [
      'a version below one',
      () => fs.writeFileSync(userFile, JSON.stringify({ $version: 0 })),
    ],
    ['a directory in place of the file', () => fs.mkdirSync(systemFile)],
    [
      'a dangling link in place of the file',
      () => fs.symlinkSync(path.join(root, 'gone.json'), userFile),
    ],
  ])('throws for %s without writing anything', (_name, arrange) => {
    arrange();
    const treeBefore = describeTree();

    expect(() => read()).toThrow();
    expect(describeTree()).toEqual(treeBefore);
  });
});

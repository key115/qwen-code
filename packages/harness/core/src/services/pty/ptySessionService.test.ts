/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import { ENV_PID, ENV_CONFIG_DIR } from '../../config/brand.js';
import {
  _resetSnapshotsDirForTest,
  setSnapshotsDir,
} from '../../utils/bash/ShellSnapshot.js';
import {
  _resetPkillSelfProtectionForTest,
  setPkillSelfProtectionEnabled,
} from '../../utils/shell/pkillSelfProtection.js';
import {
  MAX_PTY_SESSIONS,
  parsePtyInputEvents,
  PtySessionService,
} from './ptySessionService.js';

// 【補足】このファイルの役割: ptySessionService.ts の PtySessionService の単体テスト。
// PtySessionService は疑似端末（PTY: pseudo terminal）上で対話的なコマンド（node の REPL や
// 別の CLI など）を起動し、AI エージェントがキー入力を送ったり画面を読み取ったりできるようにする
// サービス。packages/harness/core/src/tools/bash-pty.ts のツールから getInstance() 経由で使われる。
// 本物の PTY を起動すると環境依存で遅く不安定なため、PTY ライブラリ（@lydell/node-pty）と
// シェル選択（Shell.js）をモックに差し替え、spawn に渡された引数やイベント処理を検証する。
// 主な検証観点:
// 1. 入力文字列のエスケープ表記（\t, \u001b[C 等）をキーイベントに分解する parsePtyInputEvents。
// 2. コマンドをログインシェル（-lc）経由で起動し、PATH を復元する前置きを付けること。
// 3. pkill による自プロセス強制終了を防ぐガード（pkill self-protection）の注入。
// 4. 所有者（セッション ID）ごとのセッション数上限と分離。
// 5. pid 指定の操作、終了・出力イベントの通知、入力後の画面安定待ち。
//
// 【補足】モック PTY が保持するイベントハンドラーの型。node-pty の onExit / onData に合わせている。
type ExitHandler = (event: { exitCode: number; signal: number }) => void;
type DataHandler = (data: string) => void;

// 【補足】テストから操作できるモック PTY。write/resize/kill の呼び出しを記録し、
// emitData / emitExit でプロセスからの出力や終了を擬似的に発生させる。
interface MockPty {
  pid: number;
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  emitData(data: string): void;
  emitExit(exitCode?: number, signal?: number): void;
}

// 【補足】vi.hoisted() の中身はファイル先頭（import より前）に巻き上げて実行される。
// vi.mock() のファクトリ関数もファイル先頭で評価されるため、そこから参照する変数は
// vi.hoisted で作っておく必要がある（通常の const だと未初期化で参照エラーになる）。
// spawn が呼ばれるたびに新しいモック PTY を作り、created 配列に記録する。pid は 1000 から連番。
const ptyMocks = vi.hoisted(() => {
  let nextPid = 1000;
  const created: MockPty[] = [];
  const spawn = vi.fn(() => {
    const dataHandlers: DataHandler[] = [];
    const exitHandlers: ExitHandler[] = [];
    const mockPty: MockPty = {
      pid: nextPid++,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      emitData(data: string) {
        for (const handler of dataHandlers) handler(data);
      },
      emitExit(exitCode = 0, signal = 0) {
        for (const handler of exitHandlers) handler({ exitCode, signal });
      },
    };

    // 【補足】onData / onExit は MockPty インターフェースに含めず後から付け足している。
    // 登録されたハンドラーを配列に溜め、emitData / emitExit で呼び出す簡易イベント機構。
    Object.assign(mockPty, {
      onData(handler: DataHandler) {
        dataHandlers.push(handler);
        return { dispose: vi.fn() };
      },
      onExit(handler: ExitHandler) {
        exitHandlers.push(handler);
        return { dispose: vi.fn() };
      },
    });

    created.push(mockPty);
    return mockPty;
  });

  return {
    created,
    // 【補足】テストごとに作成済み PTY の記録と pid 採番、spawn の呼び出し履歴を初期化する。
    reset() {
      created.length = 0;
      nextPid = 1000;
      spawn.mockClear();
    },
    spawn,
  };
});

// 【補足】使用するシェルの選択をモック化。既定は /bin/sh、テストによって bash / zsh に差し替える。
const shellMocks = vi.hoisted(() => ({
  findSuitableShell: vi.fn(async (): Promise<string> => '/bin/sh'),
}));

// 【補足】ネイティブモジュール node-pty を差し替え、実プロセスを起動しないようにする。
vi.mock('@lydell/node-pty', () => ({
  spawn: ptyMocks.spawn,
}));

vi.mock('../../utils/Shell.js', () => ({
  findSuitableShell: shellMocks.findSuitableShell,
}));

// 【補足】PtySessionService が参照する Config のメソッドだけを持つ最小限の偽オブジェクト。
// getSessionId() がセッションの「所有者」キーになる。
// `as unknown as Config` は型チェックを通すための二段キャスト（Java のダウンキャストと異なり
// 実行時の検査はない）。
function createConfig(sessionId: string, pluginBinPaths: string[] = []): Config {
  return {
    getShellExecutionConfig: () => ({}),
    getTargetDir: () => process.cwd(),
    getSessionId: () => sessionId,
    getPluginBinPaths: () => pluginBinPaths,
    sanitizationConfig: {
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
      enableEnvironmentVariableRedaction: false,
    },
  } as unknown as Config;
}

describe('PtySessionService', () => {
  let tmpDir: string;

  beforeEach(async () => {
    // 【補足】pkill ガードは既定で無効にし、必要なテストだけ有効にする。
    // ガードはシェルスナップショット用ディレクトリにヘルパーファイルを作るため、一時ディレクトリを指定する。
    // 設定ディレクトリの環境変数は空にして、実ユーザーの設定の影響を排除する。
    setPkillSelfProtectionEnabled(false);
    _resetPkillSelfProtectionForTest();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pty-pkill-test-'));
    setSnapshotsDir(tmpDir);
    ptyMocks.reset();
    shellMocks.findSuitableShell.mockReset();
    shellMocks.findSuitableShell.mockResolvedValue('/bin/sh');
    vi.stubEnv(ENV_CONFIG_DIR, '');
  });

  // 【補足】pkill ガード設定・スナップショット先・タイマー・環境変数・spy を元に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    setPkillSelfProtectionEnabled(false);
    _resetPkillSelfProtectionForTest();
    _resetSnapshotsDirForTest();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】parsePtyInputEvents() は AI が送る入力文字列（JSON 由来なのでエスケープ表記のまま
  // '\\t' のように届く）を、1 つずつ PTY に送る「入力イベント」に分解する関数。
  // キーごとに分けて間隔を空けて送らないと、TUI アプリが連続入力を取りこぼすことがある。
  describe('parsePtyInputEvents', () => {
    // 【補足】submit=true なら、テキスト本体の後に Enter（\r）キーを別イベントとして付ける。
    // label は結果表示用の名前（Text(文字数) / Enter）。
    it('splits text submission into text and enter events', () => {
      expect(parsePtyInputEvents('/agents', true)).toMatchObject({
        events: [
          { kind: 'text', bytes: '/agents', label: 'Text(7)' },
          { kind: 'key', bytes: '\r', label: 'Enter' },
        ],
        warnings: [],
      });
    });

    // 【補足】同じ制御キー（Tab や右矢印 ESC [C）が連続しても 1 キーずつ別イベントになる。
    it('splits repeated recognized control keys', () => {
      expect(parsePtyInputEvents('\\t\\t').events).toEqual([
        { kind: 'key', bytes: '\t', label: 'Tab' },
        { kind: 'key', bytes: '\t', label: 'Tab' },
      ]);
      expect(parsePtyInputEvents('\\u001b[C\\u001b[C').events).toEqual([
        { kind: 'key', bytes: '\x1b[C', label: 'ArrowRight' },
        { kind: 'key', bytes: '\x1b[C', label: 'ArrowRight' },
      ]);
    });

    // 【補足】知らない制御シーケンスは捨てずに raw としてそのまま送り、警告を 1 件付ける。
    it('passes unrecognized control sequences through as raw with warnings', () => {
      const parsed = parsePtyInputEvents('\\u001b[999~');
      expect(parsed.events).toEqual([
        { kind: 'raw', bytes: '\x1b[999~', label: 'RawControl' },
      ]);
      expect(parsed.warnings).toHaveLength(1);
    });
  });

  // 【補足】コマンド文字列はシェルの -lc（ログインシェルとしてコマンド実行）で起動される。
  // ログインシェルは起動時に .profile 等で PATH を上書きすることがあるため、
  // 先頭に「export PATH=元の PATH;」を付けて呼び出し元の PATH を復元する。
  // 各要素はシングルクォートで囲み、空白などを含むパスでも壊れないようにしている。
  it('runs command strings through the selected shell', async () => {
    vi.stubEnv('PATH', '/root/.local/bin:/usr/bin');
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      {
        command: '/tmp/test-cli --flag="two words"',
        wait_ms: 0,
        idle_ms: 0,
      },
      config,
      undefined,
    );

    expect(ptyMocks.spawn).toHaveBeenCalledWith(
      '/bin/sh',
      [
        '-lc',
        `export PATH='/root/.local/bin':'/usr/bin'; /tmp/test-cli --flag="two words"`,
      ],
      expect.objectContaining({
        cwd: process.cwd(),
      }),
    );
  });

  // 【補足】pkill ガードが有効でも、対応シェル（bash / zsh）以外の /bin/sh ではガードを注入しない。
  it('keeps /bin/sh fallback commands unchanged when the guard is enabled', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    setPkillSelfProtectionEnabled(true);
    vi.stubEnv('PATH', '/root/.local/bin:/usr/bin');
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      { command: 'printf command-ran', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );

    expect(ptyMocks.spawn).toHaveBeenCalledWith(
      '/bin/sh',
      [
        '-lc',
        `export PATH='/root/.local/bin':'/usr/bin'; printf command-ran`,
      ],
      expect.objectContaining({ cwd: process.cwd() }),
    );
  });

  // 【補足】Linux + bash + ガード有効のとき、コマンドの前にガードファイルを読み込む処理
  // （'pkill-guard-' を含む）が入ること。関数定義そのもの（pkill() {）や改行を直接埋め込まず、
  // ユーザーのコマンドより前に置かれること、そして自プロセスの PID を環境変数で渡すことを確認する。
  // ガードの目的: エージェントが `pkill node` などを実行したときに、Qwen Code 自身を巻き込んで
  // 終了させないようにすること。
  it('installs the guard in Linux bash PTY commands when enabled', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    shellMocks.findSuitableShell.mockResolvedValue('/bin/bash');
    setPkillSelfProtectionEnabled(true);
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      { command: 'printf command-ran', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );

    const [program, args, options] = ptyMocks.spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    const command = args[1];
    expect(program).toBe('/bin/bash');
    expect(args[0]).toBe('-lc');
    expect(command).toContain('pkill-guard-');
    expect(command).not.toContain('pkill() {');
    expect(command).not.toContain('\n');
    expect(command.indexOf('pkill-guard-')).toBeLessThan(
      command.indexOf('printf command-ran'),
    );
    expect(options.env[ENV_PID]).toBe(String(process.pid));
  });

  // 【補足】zsh でも bash と同じ形でガードが注入されることを確認する。
  it('installs the guard in Linux zsh PTY commands when enabled', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    shellMocks.findSuitableShell.mockResolvedValue('/bin/zsh');
    setPkillSelfProtectionEnabled(true);
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      { command: 'printf command-ran', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );

    const [program, args, options] = ptyMocks.spawn.mock.calls[0] as unknown as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    const command = args[1];
    expect(program).toBe('/bin/zsh');
    expect(args[0]).toBe('-lc');
    expect(command).toContain('pkill-guard-');
    expect(command).not.toContain('pkill() {');
    expect(command).not.toContain('\n');
    expect(command.indexOf('pkill-guard-')).toBeLessThan(
      command.indexOf('printf command-ran'),
    );
    expect(options.env[ENV_PID]).toBe(String(process.pid));
  });

  // 【補足】&& などを含む複合コマンドがクォートされず、シェルの構文としてそのまま解釈されること。
  it('preserves shell semantics for compound commands', async () => {
    vi.stubEnv('PATH', '/root/.local/bin:/usr/bin');
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      { command: 'echo hi && pwd', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );

    expect(ptyMocks.spawn).toHaveBeenCalledWith(
      '/bin/sh',
      ['-lc', `export PATH='/root/.local/bin':'/usr/bin'; echo hi && pwd`],
      expect.objectContaining({
        cwd: process.cwd(),
      }),
    );
  });

  // 【補足】リクエストで env.PATH が指定された場合、それを先頭にし、ホストの PATH の
  // 未登場要素（/host/bin）を後ろに足した PATH を復元すること。重複（/usr/bin）は除かれる。
  // spawn の env と、コマンド前置きの export の両方が同じ値になることを確認する。
  it('uses request PATH when restoring PATH inside login shell commands', async () => {
    vi.stubEnv('PATH', '/host/bin:/usr/bin');
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      {
        command: 'qwen',
        env: { PATH: '/request/bin:/usr/bin' },
        wait_ms: 0,
        idle_ms: 0,
      },
      config,
      undefined,
    );

    expect(ptyMocks.spawn).toHaveBeenCalledWith(
      '/bin/sh',
      [
        '-lc',
        `export PATH='/request/bin':'/usr/bin':'/host/bin'; qwen`,
      ],
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: '/request/bin:/usr/bin:/host/bin',
        }),
      }),
    );
  });

  // 【補足】PATH の優先順位は「設定ディレクトリの bin → プラグインの bin → リクエスト PATH →
  // ホスト PATH」。Qwen Code が用意したコマンドが、同名の別コマンドより優先されるようにするため。
  it('keeps config bin before plugin, request, and host PATH in PTY login shell commands', async () => {
    vi.stubEnv('PATH', '/host/bin:/usr/bin');
    vi.stubEnv(ENV_CONFIG_DIR, '/tmp/qwen-config');
    const service = new PtySessionService();
    const config = createConfig('owner-a', ['/tmp/plugin/bin']);

    await service.open(
      {
        command: 'qwen',
        env: { PATH: '/request/bin:/usr/bin' },
        wait_ms: 0,
        idle_ms: 0,
      },
      config,
      undefined,
    );

    const expectedPath = [
      '/tmp/qwen-config/bin',
      '/tmp/plugin/bin',
      '/request/bin',
      '/usr/bin',
      '/host/bin',
    ].join(':');

    expect(ptyMocks.spawn).toHaveBeenCalledWith(
      '/bin/sh',
      [
        '-lc',
        [
          "export PATH='/tmp/qwen-config/bin'",
          ":'/tmp/plugin/bin'",
          ":'/request/bin'",
          ":'/usr/bin'",
          ":'/host/bin'; qwen",
        ].join(''),
      ],
      expect.objectContaining({
        env: expect.objectContaining({ PATH: expectedPath }),
      }),
    );
  });

  // 【補足】PATH がどこにも無い場合は export PATH の前置きを付けず、コマンドだけを実行する。
  it('does not emit a PATH restore when no PATH is available', async () => {
    vi.stubEnv('PATH', undefined);
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    await service.open(
      { command: 'echo hi', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );

    expect(ptyMocks.spawn).toHaveBeenCalledWith(
      '/bin/sh',
      ['-lc', 'echo hi'],
      expect.anything(),
    );
  });

  // 【補足】シェル実行設定（ShellExecutionConfig）の渡し方 3 通りで、環境変数の準備処理が
  // 正しく使われるかを検証する。
  // - omitted: 引数を省略 → Config の environmentPreparation（prepare）が使われる。
  // - undefined: 設定は渡すが environmentPreparation が undefined → 同じく Config 側が使われる。
  // - explicit: 明示的に渡す → Config 側の prepare は呼ばれず、渡したものが使われる。
  // どの場合も GIT_EDITOR=true（エディターを開かせない）や TERM などの既定値が入り、
  // 対話型 PTY では GIT_TERMINAL_PROMPT / GH_PROMPT_DISABLED を設定しない
  // （ユーザーが PTY 上でプロンプトに答えられるため）ことを確認する。
  // `as const` は配列要素を文字列リテラル型として固定する TypeScript の指定。
  it.each(['omitted', 'undefined', 'explicit'] as const)(
    'uses shell environment preparation with %s execution config',
    async (mode) => {
      vi.stubEnv('GIT_TERMINAL_PROMPT', undefined);
      vi.stubEnv('GH_PROMPT_DISABLED', undefined);

      const service = new PtySessionService();
      const config = createConfig('owner-a');
      const prepare = vi.fn(async () => ({
        afterSanitization(env: Record<string, string | undefined>) {
          env['SESSION_ENV_PROBE'] = 'owner-a';
        },
      }));
      config.getShellExecutionConfig = () => ({
        sanitizationConfig: config.sanitizationConfig,
        environmentPreparation: prepare,
      });

      await service.open(
        { command: 'node', wait_ms: 0, idle_ms: 0 },
        config,
        mode === 'omitted' ? undefined : {
          sanitizationConfig: config.sanitizationConfig,
          environmentPreparation: mode === 'explicit' ? {
            afterSanitization(env) { env['SESSION_ENV_PROBE'] = 'explicit'; },
          } : undefined,
        },
      );
      expect(prepare).toHaveBeenCalledTimes(mode === 'explicit' ? 0 : 1);

      const spawnOptions = (
        ptyMocks.spawn.mock.calls[0] as unknown as [
          string,
          string[],
          { env?: Record<string, string> },
        ]
      )[2];
      expect(spawnOptions.env).toMatchObject({
        GIT_EDITOR: 'true',
        TERM: 'xterm-256color',
        SESSION_ENV_PROBE: mode === 'explicit' ? 'explicit' : 'owner-a',
      });
      expect(spawnOptions.env?.['GIT_TERMINAL_PROMPT']).toBeUndefined();
      expect(spawnOptions.env?.['GH_PROMPT_DISABLED']).toBeUndefined();
    },
  );

  // 【補足】1 所有者あたり MAX_PTY_SESSIONS 個までしか開けず、超えると pty_max_sessions エラー。
  // プロセスの開きっぱなしによる資源枯渇を防ぐため。
  it('limits active sessions per owner', async () => {
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    for (let i = 0; i < MAX_PTY_SESSIONS; i++) {
      await service.open(
        { command: 'node', wait_ms: 0, idle_ms: 0 },
        config,
        undefined,
      );
    }

    await expect(
      service.open(
        { command: 'node', wait_ms: 0, idle_ms: 0 },
        config,
        undefined,
      ),
    ).rejects.toMatchObject({ code: 'pty_max_sessions' });
  });

  // 【補足】別セッション（所有者）からは他人の PTY セッションが一覧にも出ず、
  // 操作しようとしても pty_session_not_found になる（存在自体を隠す）。
  it('isolates sessions by owner', async () => {
    const service = new PtySessionService();
    const ownerA = createConfig('owner-a');
    const ownerB = createConfig('owner-b');

    const snapshot = await service.open(
      { command: 'node', wait_ms: 0, idle_ms: 0 },
      ownerA,
      undefined,
    );

    expect(service.list(ownerA)).toHaveLength(1);
    expect(service.list(ownerB)).toHaveLength(0);
    await expect(
      service.snapshot(
        { session_id: snapshot.session_id, wait_ms: 0, idle_ms: 0 },
        ownerB,
      ),
    ).rejects.toMatchObject({ code: 'pty_session_not_found' });
  });

  // 【補足】プロセス終了後もスナップショット（終了コード付き）は取得できるが、
  // 書き込みは pty_session_exited という構造化されたエラーコードで拒否される。
  it('rejects writes to exited sessions with a structured code', async () => {
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    const snapshot = await service.open(
      { command: 'node', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );
    ptyMocks.created[0].emitExit(0, 0);

    await expect(
      service.snapshot(
        { session_id: snapshot.session_id, wait_ms: 0, idle_ms: 0 },
        config,
      ),
    ).resolves.toMatchObject({ exit_code: 0, signal: undefined });

    await expect(
      service.write(
        { session_id: snapshot.session_id, chars: '1+1\r', wait_ms: 0 },
        config,
      ),
    ).rejects.toMatchObject({ code: 'pty_session_exited' });
  });

  // 【補足】セッション ID の代わりにプロセス ID（pid）で操作する互換 API（*ByPid）の一連の動作。
  // 出力ファイル名に pid が含まれること、submit=true で本文と Enter が分けて書き込まれること、
  // スナップショットに出力が含まれること、リサイズ・強制終了ができることを確認する。
  it('supports pid-based write, snapshot, resize, and close adapters', async () => {
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    const opened = await service.open(
      { command: 'node', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );
    const pid = opened.pid!;
    expect(opened.output_path).toContain(`pty-${pid}-`);

    ptyMocks.created[0].emitData('ready');

    const written = await service.writeByPid(
      { pid, chars: '1+1', submit: true, wait_ms: 0, idle_ms: 0 },
      config,
    );
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(1, '1+1');
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(2, '\r');
    expect(written.pid).toBe(pid);
    expect(written.input_events).toEqual(['Text(3)', 'Enter']);

    const snapshot = await service.snapshotByPid(
      { pid, wait_ms: 0, idle_ms: 0 },
      config,
    );
    expect(snapshot.raw_tail).toContain('ready');

    await service.resizeByPid({ pid, cols: 100, rows: 30 }, config);
    expect(ptyMocks.created[0].resize).toHaveBeenCalledWith(100, 30);

    const closed = await service.closeByPid({ pid, force: true }, config);
    expect(closed.pid).toBe(pid);
    expect(closed.alive).toBe(false);
  });

  // 【補足】\u0003（Ctrl+C）、\r、\x1b と \e（どちらも ESC）、\t、\\（バックスラッシュ）といった
  // エスケープ表記を実際の制御文字にデコードしてから、1 つずつ PTY に書き込むこと。
  it('decodes escaped control sequences before writing to the PTY', async () => {
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    const opened = await service.open(
      { command: 'node', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );

    await service.writeByPid(
      {
        pid: opened.pid!,
        chars: '\\u0003\\r\\x1b\\e\\t\\\\',
        wait_ms: 0,
        idle_ms: 0,
      },
      config,
    );

    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(1, '\u0003');
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(2, '\r');
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(3, '\x1b');
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(4, '\x1b');
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(5, '\t');
    expect(ptyMocks.created[0].write).toHaveBeenNthCalledWith(6, '\\');
  });

  // 【補足】「入力トランザクション」: 入力イベントを 1 つ送るごとに画面の変化（出力）を待ってから
  // 次を送る仕組みの検証。TUI アプリは描画が終わる前の入力を取りこぼすことがあるため。
  describe('input transaction', () => {
    // 【補足】PTY セッションを 1 つ開き、操作に必要なオブジェクトをまとめて返すヘルパー。
    async function openSession() {
      const service = new PtySessionService();
      const config = createConfig('owner-a');
      const opened = await service.open(
        { command: 'node', wait_ms: 0, idle_ms: 0 },
        config,
        undefined,
      );
      return { service, config, opened, pty: ptyMocks.created[0] };
    }

    // 【補足】'/agents' を入力 → 画面に反映（emitData）されてから Enter を送ることを確認する。
    // すぐに Enter を送ると、入力補完などの描画前に確定されてしまうことがある。
    it('sends submit enter after typed text has a chance to render', async () => {
      const { service, config, opened, pty } = await openSession();

      const writePromise = service.write(
        {
          session_id: opened.session_id,
          chars: '/agents',
          submit: true,
          wait_ms: 5,
          idle_ms: 0,
        },
        config,
      );
      await vi.waitFor(() => {
        expect(pty.write).toHaveBeenNthCalledWith(1, '/agents');
      });
      pty.emitData('> /agents');

      await vi.waitFor(() => {
        expect(pty.write).toHaveBeenNthCalledWith(2, '\r');
      });
      pty.emitData('Agents');
      await writePromise;

      expect(pty.write).toHaveBeenCalledTimes(2);
    });

    // 【補足】Tab を 2 回送る場合も、1 回目の画面変化を待ってから 2 回目を送る。
    it('splits repeated control keys and waits between them', async () => {
      const { service, config, opened, pty } = await openSession();

      const writePromise = service.write(
        {
          session_id: opened.session_id,
          chars: '\\t\\t',
          wait_ms: 5,
          idle_ms: 0,
        },
        config,
      );
      await vi.waitFor(() => {
        expect(pty.write).toHaveBeenNthCalledWith(1, '\t');
      });
      pty.emitData('tab 1');
      await vi.waitFor(() => {
        expect(pty.write).toHaveBeenNthCalledWith(2, '\t');
      });
      pty.emitData('tab 2');
      await writePromise;

      expect(pty.write).toHaveBeenCalledTimes(2);
    });

    // 【補足】入力後に画面が一度も変化しないまま待ち時間を超えた場合、settled: false とし、
    // 警告メッセージを付けて返す（失敗にはしない）。AI に「反映を確認できなかった」と伝えるため。
    it('marks unsettled input when the screen never changes', async () => {
      const { service, config, opened, pty } = await openSession();

      const writePromise = service.write(
        { session_id: opened.session_id, chars: '\r', wait_ms: 5, idle_ms: 0 },
        config,
      );
      await vi.waitFor(() => {
        expect(pty.write).toHaveBeenCalledExactlyOnceWith('\r');
      });
      const snapshot = await writePromise;
      expect(snapshot.settled).toBe(false);
      expect(snapshot.input_warnings).toContain(
        'Timed out before the rendered screen became stable after input.',
      );
    });
  });

  // 【補足】onExitByPid で登録したリスナーに終了コードが通知される。signal 0 は undefined として渡る。
  it('notifies pid-based exit listeners', async () => {
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    const opened = await service.open(
      { command: 'node', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );
    const listener = vi.fn();

    service.onExitByPid(config, opened.pid!, listener);
    ptyMocks.created[0].emitExit(7, 0);

    expect(listener).toHaveBeenCalledWith(7, undefined);
  });

  // 【補足】onDataByPid で登録したリスナーに PTY の出力データがそのまま通知される。
  it('notifies pid-based data listeners', async () => {
    const service = new PtySessionService();
    const config = createConfig('owner-a');

    const opened = await service.open(
      { command: 'node', wait_ms: 0, idle_ms: 0 },
      config,
      undefined,
    );
    const listener = vi.fn();

    service.onDataByPid(config, opened.pid!, listener);
    ptyMocks.created[0].emitData('ready');

    expect(listener).toHaveBeenCalledWith('ready');
  });
});

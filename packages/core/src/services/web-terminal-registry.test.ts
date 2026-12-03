/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-terminal-registry.ts（WebTerminalRegistry）の単体テスト。
// WebTerminalRegistry は Web Shell のブラウザ端末向けに PTY（擬似端末）セッションを
// terminalId ごとに管理するクラスで、packages/cli/src/serve/routes/terminal.ts
// （WebSocket ルート）などから使われる。ここでは実際のシェルを起動せず、PTY 実装
// （node-pty 等）・子プロセス・OS 判定・ロガーをすべてモックして、次の振る舞いを検証する:
//   - 生成（create）: シェル選択、環境変数の正規化、同時生成数の上限、失敗時のエラー
//   - Windows 固有: 同梱 ConPTY バックエンド、ConPTY ホスト／conout ワーカーの解放、二重解放防止
//   - 入力の背圧（backpressure）制御: 書き込みキューのバイト数上限、Bun PTY の共有予算
//   - 出力: スクロールバックのリプレイ上限、端末問い合わせ（DA 等）への応答
//   - 解放（release）: プロセスツリーの kill、終了済みセッションの扱い、アイドル回収
// Windows CI は PR では走らないため、win32 の分岐も os.platform() のモックで通るようにしている。
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pkg from '@xterm/headless';
import { Writable } from 'node:stream';
import { promises as fs } from 'node:fs';
import {
  MAX_PTY_INPUT_QUEUE_TASKS,
  PTY_INPUT_QUEUE_FIELDS,
} from './pty-input-queue.js';
import * as conptyHost from './conpty-host.js';

// 【補足】@xterm/headless は CommonJS 由来のため default import してから分割代入で
// Terminal クラスを取り出す。loadXtermHeadless() のモックがこの本物の Terminal を返す。
const { Terminal } = pkg;
// 【補足】vi.hoisted() で作ったモック関数群。vi.mock() のファクトリは import より先に
// 実行されるため、そこで参照するモックも同じく先に作っておく必要がある。
//   spawn: PTY の spawn（シェル起動）  loadPty: PTY 実装の読み込み（utils/getPty.ts）
//   spawnSync: `ps`/`taskkill` 等の同期子プロセス  osPlatform: os.platform() の差し替え
//   loadXtermHeadless: ヘッドレス xterm の読み込み  warn/logFileEnabled/logSessionEnabled: ロガー
const {
  spawn,
  loadPty,
  spawnSync,
  osPlatform,
  loadXtermHeadless,
  warn,
  logFileEnabled,
  logSessionEnabled,
} = vi.hoisted(() => ({
  spawn: vi.fn(),
  loadPty: vi.fn(),
  spawnSync: vi.fn(),
  osPlatform: vi.fn(),
  loadXtermHeadless: vi.fn(),
  warn: vi.fn(),
  logFileEnabled: vi.fn(),
  logSessionEnabled: vi.fn(),
}));

// 【補足】依存モジュールのモック化。child_process は spawnSync だけ、getPty は loadPty だけを
// 差し替える。debugLogger は warn と isEnabled を観測できるロガーを返すようにし、
// 「警告ログが何回出たか」をテストで検証できるようにする。
vi.mock('node:child_process', () => ({ spawnSync }));
vi.mock('../utils/getPty.js', () => ({ loadPty }));
vi.mock('../utils/load-xterm-headless.js', () => ({ loadXtermHeadless }));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({ warn, isEnabled: logSessionEnabled }),
  isDebugLogFileEnabled: logFileEnabled,
}));
// conpty-host reads os.platform() for its win32 release gate, and the
// registry for the bundled-vs-inbox ConPTY backend choice; killPtyTree
// branches on process.platform, so this steers both without touching it.
// Windows CI is skipped on PRs, so the win32 path has to be reachable here.
//
// 日本語
// conpty-host は win32 向け解放処理の可否判定に os.platform() を読み、レジストリも同梱
// （bundled）か OS 標準（inbox）かの ConPTY バックエンド選択に読む。killPtyTree は
// process.platform で分岐するので、os だけを差し替えれば process.platform に触れずに
// 両方を制御できる。PR では Windows CI がスキップされるため、win32 の経路にもここで到達できる必要がある。
// 【補足】importOriginal で本物の node:os を取得し、platform だけを差し替えたオブジェクトを
// 名前付きエクスポートと default エクスポートの両方として返している（`import os from` と
// `import { platform } from` のどちらで読まれても効くようにするため）。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, platform: osPlatform };
  return { ...patched, default: patched };
});

import {
  DEFAULT_WRITE_QUEUE_BYTES,
  processPtyBudget,
} from '../utils/bun-pty.js';
import * as bunPty from '../utils/bun-pty.js';
import {
  MAX_CONCURRENT_WEB_TERMINALS,
  resolveWebTerminalShell,
  WebTerminalRegistry,
} from './web-terminal-registry.js';

// 【補足】以下、describe 内の let 変数は beforeEach で毎テスト作り直すモック関数・状態。
// onData/onExit は PTY に登録されたリスナーを捕まえておき、テストから「シェル出力が来た」
// 「シェルが終了した」を模擬的に発火させるために使う。inputSocket.writableLength は
// PTY の入力ソケットに溜まった未送信バイト数（背圧判定に使われる値）を模したもの。
describe('WebTerminalRegistry', () => {
  let onData: (data: string) => void;
  let onExit: (event: { exitCode: number; signal?: number }) => void;
  let write: ReturnType<typeof vi.fn>;
  let resize: ReturnType<typeof vi.fn>;
  let kill: ReturnType<typeof vi.fn>;
  let nativeKill: ReturnType<typeof vi.fn>;
  let conoutDispose: ReturnType<typeof vi.fn>;
  let disposeData: ReturnType<typeof vi.fn>;
  let disposeExit: ReturnType<typeof vi.fn>;
  let inputSocket: { writableLength: number };

  // 【補足】spawn() が返す偽の PTY オブジェクトを作るファクトリ。node-pty の IPty に似た形
  // （pid, write, resize, kill, onData, onExit）に加え、Windows 用の内部フィールド
  // （_socket, _agent）も持たせて、ConPTY 解放処理（conpty-host.ts）の経路を検証できるようにする。
  const createSpawnedPty = () => ({
    pid: 1,
    write,
    resize,
    kill,
    _socket: inputSocket,
    // node-pty's WindowsPtyAgent internals, which releaseConPtyHost drives
    // directly instead of going through kill(). See #11303.
    // 日本語: node-pty の WindowsPtyAgent の内部構造。releaseConPtyHost は kill() を経由せず
    // これを直接操作する。#11303 を参照。
    _agent: {
      inSocket: inputSocket,
      _pty: 42,
      _useConptyDll: false,
      _ptyNative: { kill: nativeKill },
      _conoutSocketWorker: { dispose: conoutDispose },
    },
    onData: vi.fn((listener: (data: string) => void) => {
      onData = listener;
      // Capture this session's spy by value: `disposeData` is reassigned every
      // test, and a deferred exit-time release from an earlier session may
      // fire during a later test — it must hit its own spy. Same reason the
      // detach guard checks listener identity before clearing `onData`.
      //
      // 日本語
      // このセッションのスパイを値として捕まえておく: `disposeData` は毎テスト再代入されるが、
      // 以前のセッションの遅延された終了時解放が後のテスト中に発火することがあり、その場合も
      // 自分のスパイを呼ばなければならない。detach 時にリスナーの同一性を確認してから
      // `onData` をクリアするのも同じ理由。
      const disposeDataSpy = disposeData;
      return {
        // Model node-pty's disposable detaching the listener, so a test can
        // tell a synchronous dispose apart from the deferred one.
        // 日本語: node-pty の disposable がリスナーを外す動作を模す。これによりテストで
        // 同期的な dispose と遅延された dispose を区別できる。
        dispose: () => {
          if (onData === listener) onData = () => {};
          disposeDataSpy();
        },
      };
    }),
    onExit: vi.fn(
      (listener: (e: { exitCode: number; signal?: number }) => void) => {
        onExit = listener;
        return { dispose: disposeExit };
      },
    ),
  });

  // 【補足】loadPty() の正常時の戻り値（node-pty が読み込めた状態）。
  const ptyLoaded = () => ({
    impl: { module: { spawn }, name: 'node-pty' },
    loadError: null,
  });

  // Makes the next call of `mock` hang until the returned resolver runs.
  // 日本語: `mock` の次の呼び出しを、返されたリゾルバが実行されるまで保留（待機）させる。
  // 【補足】`let resolve!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な
  // 代入アサーション（definite assignment assertion）。
  const deferNext = (mock: typeof loadPty) => {
    let resolve!: (value: unknown) => void;
    mock.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    return resolve;
  };

  // 【補足】create(): terminalId を指定してセッションを作る短縮ヘルパー。
  // start(): 必要なら OS を差し替えたうえで新しいレジストリを作り、1 セッション生成済みの状態にする。
  const create = (
    registry: WebTerminalRegistry,
    terminalId: string,
    workspaceCwd = '/workspace',
  ) => registry.create({ terminalId, workspaceCwd });

  const start = async (terminalId: string, platform?: NodeJS.Platform) => {
    if (platform) osPlatform.mockReturnValue(platform);
    const registry = new WebTerminalRegistry();
    await create(registry, terminalId);
    return registry;
  };

  // A create stalled on loadPty() until `resume` runs.
  // 日本語: `resume` が呼ばれるまで loadPty() で止まったままの create。
  // 【補足】「生成中（in-flight）」の状態を作り、その間に別の操作（重複生成・解放・dispose）が
  // 来たときの挙動を検証するのに使う。
  const pendingCreate = (
    terminalId: string,
    workspaceCwd = '/workspace',
    registry = new WebTerminalRegistry(),
  ) => {
    const resolvePty = deferNext(loadPty);
    const creating = create(registry, terminalId, workspaceCwd);
    return { registry, creating, resume: () => resolvePty(ptyLoaded()) };
  };

  // 【補足】出力リスナーを登録し、受け取った出力を配列に貯めて返すヘルパー（WebSocket クライアントの代役）。
  const listen = (registry: WebTerminalRegistry, terminalId: string) => {
    const received: string[] = [];
    registry.addOutputListener(terminalId, (data) => {
      received.push(data);
    });
    return received;
  };

  // Releases a POSIX-shaped session (pid 42, no Windows agent) with `ps`
  // answering `ps` and process.kill stubbed, then hands the stub to `check`.
  // 日本語: POSIX 形のセッション（pid 42、Windows エージェント無し）を、`ps` コマンドの応答を
  // `ps` とし、process.kill をスタブ化した状態で解放し、そのスタブを `check` に渡す。
  // 【補足】解放時にプロセスツリー（子・孫プロセス）をどう kill するかを検証するためのヘルパー。
  const releaseTree = async (
    terminalId: string,
    ps: { stdout: string; error?: Error },
    check: (processKill: MockInstance<typeof process.kill>) => void,
  ) => {
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn((listener) => {
        onExit = listener;
        return { dispose: disposeExit };
      }),
    });
    spawnSync.mockReturnValueOnce(ps);
    const processKill = vi
      .spyOn(process, 'kill')
      .mockImplementation(() => true);
    try {
      const registry = await start(terminalId);
      registry.release(terminalId);
      check(processKill);
    } finally {
      processKill.mockRestore();
    }
  };

  // 【補足】各テストの初期状態: モックをリセットし、ログは有効、入力ソケットは空、
  // write() は書いたバイト数だけ writableLength を増やす（＝未送信データが溜まる）、
  // OS は実行環境と同じ、spawn は新しい偽 PTY を返し、loadPty / loadXtermHeadless は成功する。
  beforeEach(() => {
    vi.clearAllMocks();
    warn.mockReset();
    logFileEnabled.mockReset().mockReturnValue(true);
    logSessionEnabled.mockReset().mockReturnValue(true);
    inputSocket = { writableLength: 0 };
    write = vi.fn((data: string | Buffer) => {
      inputSocket.writableLength += Buffer.byteLength(data);
    });
    // Every test is isolated from host PIDs, including release fixtures that
    // deliberately model a live POSIX process/group with pid 42.
    // 日本語: すべてのテストをホストの実 PID から隔離する。pid 42 の生きた POSIX プロセス／
    // グループを意図的に模す解放用フィクスチャも含めて（誤って実プロセスを kill しないため）。
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    resize = vi.fn();
    kill = vi.fn();
    nativeKill = vi.fn();
    conoutDispose = vi.fn();
    disposeData = vi.fn();
    disposeExit = vi.fn();
    spawnSync.mockReturnValue({ stdout: '' });
    osPlatform.mockReturnValue(process.platform);
    spawn.mockImplementation(() => createSpawnedPty());
    loadPty.mockResolvedValue(ptyLoaded());
    loadXtermHeadless.mockResolvedValue({ Terminal });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】既定シェルの代わりに明示コマンド（ここでは ssh）を指定しても、cwd 付きで spawn され、
  // ワークスペース解放で kill される、という通常のライフサイクルに乗ることを確認。
  it('runs an explicit SSH command with the existing terminal lifecycle', async () => {
    const registry = new WebTerminalRegistry();
    const command = {
      file: 'ssh',
      args: ['-tt', 'host', 'cd /srv/project && exec sh -l'],
    };
    await registry.create({ workspaceCwd: '/local/anchor', command });
    expect(spawn).toHaveBeenCalledWith(
      command.file,
      command.args,
      expect.objectContaining({ cwd: '/local/anchor' }),
    );
    registry.releaseWorkspace('/local/anchor');
    expect(kill).toHaveBeenCalled();
  });

  // 【補足】環境変数の正規化: TERM を xterm-256color、COLORTERM=truecolor 等に設定し、
  // NO_COLOR / FORCE_COLOR / npm_config_* のような色を抑止したり npm 実行時に紛れ込む変数を除く。
  // ブラウザの xterm.js で正しく色付き表示させるため。
  it('uses the resolved workspace and normalizes its environment', async () => {
    const registry = new WebTerminalRegistry();

    await registry.create({
      workspaceCwd: '/workspace',
      env: {
        PATH: '/bin',
        TERM: 'dumb',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        npm_config_prefix: '/usr/local',
      },
    });

    expect(spawn).toHaveBeenCalledWith(
      expect.any(String),
      [],
      expect.objectContaining({
        cwd: '/workspace',
        env: {
          PATH: '/bin',
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          CLICOLOR: '1',
          PROMPT_EOL_MARK: '',
        },
      }),
    );
  });

  // 【補足】resolveWebTerminalShell: Windows では COMSPEC のシェル、それ以外は /bin/sh を選ぶ。
  it('selects a native Windows shell', () => {
    expect(resolveWebTerminalShell('win32', { COMSPEC: 'pwsh.exe' })).toEqual({
      file: 'pwsh.exe',
      args: [],
    });
    expect(resolveWebTerminalShell('linux', {})).toEqual({
      file: '/bin/sh',
      args: [],
    });
  });

  // 【補足】同じ ID の生成中に再度 create すると「作成中」エラー（retryable: true で再試行可）、
  // 生成完了後の重複は「既に存在」エラー（再試行不可）になることを確認。
  it('marks concurrent creation as retryable while rejecting established duplicates', async () => {
    const { registry, creating, resume } = pendingCreate('terminal:manual-1');

    await expect(create(registry, 'terminal:manual-1')).resolves.toEqual({
      error: 'Web terminal terminal:manual-1 is being created',
      retryable: true,
    });
    resume();
    await creating;

    await expect(create(registry, 'terminal:manual-1')).resolves.toEqual({
      error: 'Web terminal terminal:manual-1 already exists',
    });
  });

  // 【補足】同時セッション数の上限（MAX_CONCURRENT_WEB_TERMINALS = 8）には生成中のものも数える。
  // 1 つ解放すれば新規作成できるようになることも確認する。
  it('caps established and in-flight terminal sessions', async () => {
    const registry = new WebTerminalRegistry();
    for (let i = 0; i < MAX_CONCURRENT_WEB_TERMINALS - 1; i++) {
      await create(registry, `terminal:${i}`);
    }
    const pending = pendingCreate('terminal:pending', '/workspace', registry);

    await expect(create(registry, 'terminal:over-limit')).resolves.toEqual({
      error: 'Web terminal limit reached',
      retryable: true,
    });
    pending.resume();
    await pending.creating;

    registry.release('terminal:0');
    await expect(create(registry, 'terminal:replacement')).resolves.toEqual({
      terminalId: 'terminal:replacement',
    });
  });

  it('returns stable errors when PTY loading or spawning fails', async () => {
    // Pin off Windows: on win32 a failed bundled spawn retries once on the
    // inbox backend — covered by the bundled-backend cases below.
    // 日本語: Windows 以外に固定する。win32 では同梱バックエンドの spawn 失敗時に inbox
    // バックエンドで 1 回再試行するが、それは後述の同梱バックエンドのテストで扱う。
    osPlatform.mockReturnValue('linux');
    const registry = new WebTerminalRegistry();
    const expectError = (error: string) =>
      expect(registry.create({ workspaceCwd: '/workspace' })).resolves.toEqual({
        error,
      });
    // A broken standalone archive: the wrapper is present but its native
    // module cannot be dlopen'd, which loadPty() reports as `impl: null` plus
    // a reason on that same call (#11872). The message must name that cause
    // rather than claim no backend module was found.
    //
    // 日本語
    // 壊れたスタンドアロン配布物のケース: ラッパーはあるがネイティブモジュールを dlopen できず、
    // loadPty() は同じ呼び出しで `impl: null` と理由を返す（#11872）。エラーメッセージは
    // 「バックエンドが見つからない」ではなく、その原因を示さなければならない。
    loadPty.mockResolvedValueOnce({
      impl: null,
      loadError:
        'Failed to load native module: pty.node, checked: build/Release',
    });
    await expectError(
      `PTY not available: no loadable PTY backend (@lydell/node-pty or node-pty) for linux/${process.arch}: Failed to load native module: pty.node, checked: build/Release`,
    );

    // No backend and nothing recorded: the message stays reason-free.
    // 日本語: バックエンドが無く理由も記録されていない場合、メッセージに理由は付かない。
    loadPty.mockResolvedValueOnce({ impl: null, loadError: null });
    await expectError(
      `PTY not available: no loadable PTY backend (@lydell/node-pty or node-pty) for linux/${process.arch}`,
    );

    // Defensive arm: loadPty() currently always resolves, so this pins the
    // handler rather than a production path.
    // 日本語: 防御的な分岐。現状 loadPty() は常に resolve するので、これは本番の経路ではなく
    // 例外ハンドラーの存在を固定するためのもの。
    loadPty.mockRejectedValueOnce(new Error('native load failed'));
    await expectError(
      `PTY not available: PTY support failed to load on linux/${process.arch}: native load failed`,
    );

    spawn.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    await expectError('Failed to spawn shell');
  });

  // 【補足】生成失敗したセッションは isFailedCreation=true（失敗の終了記録）になり、
  // isReleased=true（解放記録）にはならないことを確認。呼び出し側はこの記録を見て待機を終える。
  it('records a failure end receipt for a failed creation, never a release receipt', async () => {
    // The hold settles on the failure end receipt, so a failed load/spawn must
    // write failedCreations (not released). Deleting the writer in
    // finishCreating must red these assertions, not leave every suite green.
    //
    // 日本語
    // 待機（hold）は失敗の終了記録で決着するので、読み込み／spawn の失敗は（released ではなく）
    // failedCreations に書かれなければならない。finishCreating 内の書き込み処理を消したら
    // これらのアサーションが失敗すべきで、全スイートが緑のままであってはならない。
    osPlatform.mockReturnValue('linux');
    const registry = new WebTerminalRegistry();
    loadPty.mockResolvedValueOnce({ impl: null, loadError: null });
    await expect(
      registry.create({
        terminalId: 'failed-load',
        workspaceCwd: '/workspace',
      }),
    ).resolves.toMatchObject({ error: expect.any(String) });
    expect(registry.isFailedCreation('failed-load')).toBe(true);
    expect(registry.isReleased('failed-load')).toBe(false);

    loadPty.mockResolvedValue(ptyLoaded());
    spawn.mockImplementationOnce(() => {
      throw new Error('spawn failed');
    });
    await expect(
      registry.create({
        terminalId: 'failed-spawn',
        workspaceCwd: '/workspace',
      }),
    ).resolves.toMatchObject({ error: expect.any(String) });
    expect(registry.isFailedCreation('failed-spawn')).toBe(true);
    expect(registry.isReleased('failed-spawn')).toBe(false);
    registry.dispose();
  });

  it('spawns Windows terminals with the bundled ConPTY backend', async () => {
    // Mirrors the shellExecutionService bundled-backend case: the inbox
    // backend orphans a `conhost.exe --headless` per natural shell exit
    // (microsoft/node-pty#965), so Windows terminals must spawn with the
    // bundled backend. Hardcoding `useConptyDll: false` turns this red.
    //
    // 日本語
    // shellExecutionService の同梱バックエンドのテストと対になる: inbox バックエンドはシェルが
    // 自然終了するたびに `conhost.exe --headless` を孤児として残す（microsoft/node-pty#965）ので、
    // Windows 端末は同梱バックエンドで spawn しなければならない。`useConptyDll: false` を
    // ハードコードするとこのテストは失敗する。
    await start('terminal:bundled', 'win32');

    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ useConptyDll: true });
  });

  // 【補足】端末問い合わせ（query）の扱い（Windows）。シェルやプログラムは端末に
  // 「あなたは何者か（DA: Device Attributes, ESC[c）」等のエスケープシーケンスで問い合わせ、
  // 端末が応答を PTY に書き戻す。Windows ではサーバー側のヘッドレス xterm が primary DA
  // （ESC[c）にだけ応答（ESC[?1;2c を write）し、PTY の出力ストリーム自体は分割チャンクも含め
  // 一切加工せずブラウザへ転送することを確認する。
  it('preserves the PTY stream and answers only primary DA on Windows', async () => {
    const registry = await start('terminal:queries', 'win32');
    const received = listen(registry, 'terminal:queries');
    const chunks = [
      '\x1b]0;title',
      'visible\x1b[1;31mred\x1b[0m\x1b[2J\x1b[12;1H',
      '\x1bP',
      '$qm\x1b\\',
      '\x1bP$',
      'qm\x1b\\',
      '\x1b[6n\x1b[?2026$p\x1b[>c',
      '\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07',
      '\x1b]4;0;?;1;?\x07',
      '\x1b[',
      'c',
    ];
    for (const chunk of chunks) onData(chunk);

    // DA is last, so its answer also waits for all preceding queries to parse.
    // 日本語: DA は最後なので、その応答は先行するすべての問い合わせが解析されるのを待ってから行われる。
    await vi.waitFor(() => {
      expect(write).toHaveBeenCalledExactlyOnceWith(Buffer.from('\x1b[?1;2c'));
    });
    expect(received).toEqual(chunks);
    expect(registry.readSnapshot('terminal:queries')).toMatchObject({
      output: chunks.join(''),
      handlesPrimaryDa: true,
    });
    registry.dispose();
  });

  // 【補足】ヘッドレス xterm が読み込めなければサーバーは応答せず、DA への応答はブラウザ側の
  // xterm.js に任せる（handlesPrimaryDa が true にならない）。
  it('leaves primary DA to the browser when headless cannot load', async () => {
    loadXtermHeadless.mockRejectedValueOnce(new Error('headless load failed'));
    const registry = await start('terminal:no-responder', 'win32');
    const received = listen(registry, 'terminal:no-responder');

    onData('\x1b[c');

    expect(received.join('')).toBe('\x1b[c');
    expect(
      registry.readSnapshot('terminal:no-responder')?.handlesPrimaryDa,
    ).not.toBe(true);
    expect(write).not.toHaveBeenCalled();
    registry.dispose();
  });

  it('leaves the OSC colour queries for the browser client to answer', async () => {
    // The pinned @xterm/headless 5.5.0 responder answers no colour query:
    // `onData` carries DSR/DA/DECRQM/DECRQSS only, while
    // `_setOrReportSpecialColor` reports on the internal `_onColor` emitter,
    // which the headless Terminal does not expose (`term.onColor` is
    // undefined) and nothing here subscribes to. Scrubbing the family thus
    // deleted it from the browser's stream too, leaving a probing program
    // unanswered where the browser's xterm.js 6.0.0 `_handleColorEvent`
    // answered it at the merge base. The queries — whole or split, every form
    // — must reach the client untouched, and nothing may be written back.
    // The colour queries a reconnect replay re-answers are tracked in #11734.
    //
    // 日本語
    // 固定している @xterm/headless 5.5.0 の応答器は色の問い合わせに一切答えない:
    // `onData` で返るのは DSR/DA/DECRQM/DECRQSS のみで、`_setOrReportSpecialColor` は内部の
    // `_onColor` エミッターに報告するが、ヘッドレス Terminal はそれを公開しておらず
    // （`term.onColor` は undefined）、ここでも誰も購読していない。そのため色問い合わせの一群を
    // 除去（scrub）すると、ブラウザ側のストリームからも消えてしまい、マージベースではブラウザの
    // xterm.js 6.0.0 の `_handleColorEvent` が答えていた問い合わせが無応答になっていた。
    // 問い合わせは ── 丸ごとでも分割されていても、どの形式でも ── 手を加えずにクライアントへ届き、
    // 何も書き戻されてはならない。再接続時のリプレイで再応答される色問い合わせは #11734 で追跡している。
    // 【補足】OSC（Operating System Command）10/11/12/4 はそれぞれ前景色・背景色・カーソル色・
    // パレット色の問い合わせ。
    const registry = await start('terminal:colour', 'win32');
    const received = listen(registry, 'terminal:colour');

    onData('\x1b]10;?\x07'); // OSC foreground-colour query （前景色の問い合わせ）
    onData('\x1b]11;?'); // OSC background-colour query, split （背景色の問い合わせ。分割されている）
    onData('\x07'); // ... completed by the next chunk （…次のチャンクで完結する）
    onData('\x1b]12;?\x07'); // OSC cursor-colour query （カーソル色の問い合わせ）
    onData('\x1b]4;5;?\x07'); // OSC palette-colour query （パレット色の問い合わせ）
    onData('\x1b]4;0;?;1;?\x07'); // OSC multi-index palette query （複数インデックスのパレット問い合わせ）

    const family =
      '\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07\x1b]4;5;?\x07\x1b]4;0;?;1;?\x07';
    expect(received.join('')).toBe(family);
    expect(registry.readSnapshot('terminal:colour')?.output).toBe(family);
    expect(write).not.toHaveBeenCalled();
  });

  // 【補足】非同期処理の途中キャンセル: create() は await で何度か中断する（loadPty →
  // loadXtermHeadless → spawn）。その待機中に release() が来たら spawn せずに中止し、
  // 「キャンセル済み」として解放記録を残すことを確認する。
  it('cancels an in-flight create released during the headless load', async () => {
    // `loadXtermHeadless` is the second suspension point after getPty(); a
    // release() landing during it must cancel the spawn, not leak a PTY the
    // caller already gave up on (the getPty() re-check alone does not cover
    // this window).
    //
    // 日本語
    // `loadXtermHeadless` は getPty() の後の 2 つ目の中断点（await）。その最中に届いた release() は
    // spawn をキャンセルしなければならず、呼び出し側が既に諦めた PTY をリークさせてはならない
    // （getPty() 後の再チェックだけではこの時間帯をカバーできない）。
    osPlatform.mockReturnValue('win32');
    const resolveHeadless = deferNext(loadXtermHeadless);
    const registry = new WebTerminalRegistry();
    const creating = create(registry, 'terminal:pending-headless');

    await vi.waitFor(() => expect(loadXtermHeadless).toHaveBeenCalled());
    expect(registry.release('terminal:pending-headless')).toBe(true);
    resolveHeadless({ Terminal });

    await expect(creating).resolves.toEqual({
      error: 'Web terminal creation cancelled',
    });
    expect(spawn).not.toHaveBeenCalled();
    // A cancelled creation was released: it leaves the clean release receipt
    // (not the failure end), so a later status poll settles the hold.
    // 日本語: キャンセルされた生成は「解放」されたものとして（失敗の終了ではなく）正常な解放記録を残す。
    // これにより後続のステータス確認で待機が決着する。
    expect(registry.isReleased('terminal:pending-headless')).toBe(true);
    expect(registry.isFailedCreation('terminal:pending-headless')).toBe(false);
  });

  // 【補足】ヘッドレス読み込み中にレジストリ全体が dispose された場合も spawn しないことを確認。
  it('does not spawn after disposal wins during the headless load', async () => {
    osPlatform.mockReturnValue('win32');
    const resolveHeadless = deferNext(loadXtermHeadless);
    const registry = new WebTerminalRegistry();
    const creating = create(registry, 'terminal:pending-headless-dispose');

    await vi.waitFor(() => expect(loadXtermHeadless).toHaveBeenCalled());
    registry.dispose();
    resolveHeadless({ Terminal });

    await expect(creating).resolves.toEqual({
      error: 'Web terminal registry disposed',
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  // 【補足】Windows 以外では useConptyDll: false で spawn し、ヘッドレス xterm も読み込まない
  // （DA を含むすべての問い合わせはブラウザ側が応答する）。
  it('spawns non-Windows terminals without the bundled backend', async () => {
    const registry = await start('terminal:posix-backend', 'linux');

    // Inert on the POSIX prebuilds, but pinned so the option stays a
    // deliberate platform branch rather than an unconditional `true`.
    // 日本語: POSIX 向けビルドでは効果が無いオプションだが、無条件の `true` ではなく
    // 意図的なプラットフォーム分岐であり続けるよう固定しておく。
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ useConptyDll: false });

    // POSIX leaves every query, including primary DA, to the browser.
    // 日本語: POSIX では primary DA を含むすべての問い合わせをブラウザに任せる。
    onData('\x1b[c');
    expect(registry.readSnapshot('terminal:posix-backend')?.output).toContain(
      '\x1b[c',
    );
    expect(loadXtermHeadless).not.toHaveBeenCalled();
  });

  // 【補足】同梱 ConPTY（conpty.dll）での spawn が失敗したら、OS 標準（inbox）の ConPTY で
  // 1 回だけ再試行する。1 回目は useConptyDll: true、2 回目は false で呼ばれることを確認。
  it('retries a failed bundled spawn once on the inbox backend', async () => {
    // The bundled backend throws synchronously when its conpty.dll is missing
    // or unloadable; a web terminal has no child_process fallback, so the
    // registry drops to the pre-fix inbox behavior rather than fail the
    // terminal outright. Deleting the retry branch in create() turns this red.
    //
    // 日本語
    // 同梱バックエンドは conpty.dll が無い・読み込めないとき同期的に例外を投げる。Web 端末には
    // child_process による代替手段が無いので、端末作成を即失敗させるのではなく、修正前の inbox
    // バックエンドの動作に落とす。create() の再試行分岐を消すとこのテストは失敗する。
    osPlatform.mockReturnValue('win32');
    spawn.mockImplementationOnce(() => {
      throw new Error('Failed to load conpty.dll, error code: 126');
    });
    const registry = new WebTerminalRegistry();

    const created = await create(registry, 'terminal:bundled-retry');

    expect(created).toEqual({ terminalId: 'terminal:bundled-retry' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ useConptyDll: true });
    expect(spawn.mock.calls[1]?.[2]).toMatchObject({ useConptyDll: false });
    // The retried PTY is fully wired: output reaches the session buffer.
    // 日本語: 再試行で作られた PTY も完全に配線されている: 出力がセッションのバッファに届く。
    onData('ready');
    expect(registry.readSnapshot('terminal:bundled-retry')?.output).toBe(
      'ready',
    );
  });

  // 【補足】PTY の容量上限エラー（code: QWEN_PTY_ACTIVE_LIMIT、qwen-bun-pty が投げる）は
  // 再試行しても無駄なので inbox で再試行せず、詳細付きのエラーを返して警告ログを 1 回出す。
  // 何も起動していないので kill も行わず、同じ ID ですぐ作り直せる（ID が解放される）ことも確認。
  // Windows では作成済みのヘッドレス Terminal を dispose する。
  it.each(['linux', 'win32'])(
    'reports capacity refusal without retry and frees the id on %s',
    async (platform) => {
      osPlatform.mockReturnValue(platform);
      const registry = new WebTerminalRegistry();
      const dispose = vi.spyOn(Terminal.prototype, 'dispose');
      spawn.mockImplementationOnce(() => {
        throw Object.assign(new Error('capacity'), {
          code: 'QWEN_PTY_ACTIVE_LIMIT',
          limitKind: 'active-pty-count',
          limit: 64,
        });
      });
      const result = await create(registry, 'terminal:capacity');
      const message =
        'PTY capacity limit reached (QWEN_PTY_ACTIVE_LIMIT, active-pty-count, limit 64): capacity';
      expect(result).toEqual({ error: message });
      expect(warn).toHaveBeenCalledExactlyOnceWith(message);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0);
      expect(kill).not.toHaveBeenCalled();
      expect(process.kill).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(registry.readSnapshot('terminal:capacity')).toBeUndefined();
      await expect(create(registry, 'terminal:capacity')).resolves.toEqual({
        terminalId: 'terminal:capacity',
      });
    },
  );

  // 【補足】同梱・inbox の両方で spawn が失敗した場合: エラーを返し、ヘッドレス Terminal を
  // 破棄し、同じ ID を再作成可能にする（「作成中」のまま固まらない）。
  // loadXtermHeadless のモックで constructor から responder を返すクラスを渡し、
  // 生成された Terminal インスタンスを捕まえて dispose を監視している。
  it('reports a spawn failure and frees the id when both backends fail', async () => {
    osPlatform.mockReturnValue('win32');
    const responder = new Terminal();
    const dispose = vi.spyOn(responder, 'dispose');
    loadXtermHeadless.mockResolvedValueOnce({
      Terminal: class {
        constructor() {
          return responder;
        }
      },
    });
    spawn.mockImplementation(() => {
      throw new Error('spawn failed');
    });
    const registry = new WebTerminalRegistry();

    await expect(
      create(registry, 'terminal:bundled-double-fail'),
    ).resolves.toEqual({ error: 'Failed to spawn shell' });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();

    // finishCreating ran on the failure path: the same id is creatable again
    // instead of being stuck on "is being created".
    // 日本語: 失敗経路でも finishCreating が実行された: 同じ ID が「作成中」のまま固まらず、再び作成できる。
    spawn.mockImplementation(() => createSpawnedPty());
    await expect(
      create(registry, 'terminal:bundled-double-fail'),
    ).resolves.toEqual({ terminalId: 'terminal:bundled-double-fail' });
  });

  // 【補足】PTY バックエンドが実行中に資源上限エラー（QWEN_PTY_WRITE_LIMIT）を 'error' イベントで
  // 通知した場合の流れ:
  //   1. セッションを failed にし、失敗リスナーへ通知する（例外を投げるリスナーがいても他へ届く）
  //   2. data/exit/error のリスナー解除と ConPTY ホスト解放を次のティック（setImmediate）で 1 回だけ行う
  //   3. 以降の write/resize は PTY に届かない
  //   4. release() を何度呼んでも二重解放せず、終了済みかもしれない pid に kill シグナルも送らない
  it('marks the session failed and frees the pty when the backend reports a resource limit', async () => {
    const code = 'QWEN_PTY_WRITE_LIMIT';
    const errorListeners: Array<(err: Error) => void> = [];
    const disposeError = vi.fn();
    const releaseHost = vi.spyOn(conptyHost, 'releaseConPtyHost');
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      on: vi.fn((event: string, listener: (err: Error) => void) => {
        if (event === 'error') errorListeners.push(listener);
        return { dispose: disposeError };
      }),
    });
    const registry = await start('terminal:limit');
    const failures: string[] = [];
    const throwingClient = vi.fn(() => {
      throw new Error('injected disconnected client');
    });
    registry.addFailureListener('terminal:limit', throwingClient);
    registry.addFailureListener('terminal:limit', (message) => {
      failures.push(message);
    });
    expect(registry.readSnapshot('terminal:limit')?.failed).toBeUndefined();

    expect(() =>
      errorListeners[0]!(
        Object.assign(new Error('qwen-bun-pty resource limit reached'), {
          code,
        }),
      ),
    ).not.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(throwingClient).toHaveBeenCalledTimes(1);
    expect(failures).toHaveLength(1);
    for (const dispose of [
      disposeData,
      disposeExit,
      disposeError,
      releaseHost,
    ]) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
    const snapshot = registry.readSnapshot('terminal:limit');
    expect(snapshot?.failed).toBe(true);
    expect(snapshot?.failureMessage).toContain('resource limit');
    // Logical failure rejects new I/O; release must not signal a pid that
    // may already have exited. Deferred disposal happened BEFORE release.
    // 日本語: 論理的な失敗状態では新しい I/O を拒否する。release は既に終了しているかもしれない
    // pid にシグナルを送ってはならない。遅延された破棄は release より前に済んでいる。
    registry.write('terminal:limit', 'nope');
    registry.resize('terminal:limit', 100, 40);
    expect(write).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
    registry.release('terminal:limit');
    registry.release('terminal:limit');
    for (const dispose of [
      disposeData,
      disposeExit,
      disposeError,
      releaseHost,
    ]) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
    expect(kill).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】失敗（failed）と終了（exited）は排他的な状態であることを、発生順を入れ替えて確認する。
  // どちらの順でも最終状態は failed=true / exited=false。失敗が先なら終了イベントは通知されない。
  it.each(['failure-first', 'exit-first'])(
    'keeps failure and exit mutually exclusive (%s)',
    async (order) => {
      const errorListeners: Array<(err: Error) => void> = [];
      spawn.mockReturnValueOnce({
        pid: 42,
        write,
        resize,
        kill,
        onData: vi.fn((listener: (data: string) => void) => {
          onData = listener;
          return { dispose: disposeData };
        }),
        onExit: vi.fn(
          (listener: (e: { exitCode: number; signal?: number }) => void) => {
            onExit = listener;
            return { dispose: disposeExit };
          },
        ),
        on: vi.fn((event: string, listener: (err: Error) => void) => {
          if (event === 'error') errorListeners.push(listener);
          return { dispose: vi.fn() };
        }),
      });
      const registry = await start('terminal:failed-exit-race');
      const exitEvents: Array<{ exitCode: number; signal?: number }> = [];
      registry.addExitListener('terminal:failed-exit-race', (e) =>
        exitEvents.push(e),
      );

      if (order === 'exit-first') onExit({ exitCode: 3 });
      errorListeners[0]!(
        Object.assign(new Error('qwen-bun-pty resource limit reached'), {
          code: 'QWEN_PTY_WRITE_LIMIT',
        }),
      );
      if (order === 'failure-first') onExit({ exitCode: 3 });

      const snapshot = registry.readSnapshot('terminal:failed-exit-race');
      expect(snapshot?.failed).toBe(true);
      expect(snapshot?.exited).toBe(false);
      expect(snapshot?.exitCode).toBeUndefined();
      expect(exitEvents).toHaveLength(order === 'failure-first' ? 0 : 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      registry.release('terminal:failed-exit-race');
      expect(kill).not.toHaveBeenCalled();
      expect(process.kill).not.toHaveBeenCalled();
    },
  );

  // 【補足】上限エラー以外（例: EPIPE）の 'error' イベントは例外を再送出せず警告ログに流し、
  // セッションも failed にしないことを確認。
  it('does not re-throw unexpected backend errors from the error event', async () => {
    // A throw here leaves the backend's fs callback as an uncaught exception
    // and kills the whole serve daemon. Non-limit errors go to the
    // diagnostic sink instead — the same fallback the backend itself uses
    // when nobody listens.
    //
    // 日本語
    // ここで例外を投げると、バックエンドの fs コールバック上で未捕捉例外となり、serve デーモン全体が
    // 落ちる。上限以外のエラーは代わりに診断用の出力先（警告ログ）へ送る ── 誰もリッスンしていない
    // ときにバックエンド自身が使うのと同じ代替手段。
    const errorListeners: Array<(err: Error) => void> = [];
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      on: vi.fn((event: string, listener: (err: Error) => void) => {
        if (event === 'error') errorListeners.push(listener);
        return { dispose: vi.fn() };
      }),
    });
    const registry = await start('terminal:unexpected');

    expect(() =>
      errorListeners[0]!(Object.assign(new Error('boom'), { code: 'EPIPE' })),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith('web terminal pty error: boom');
    // The session is not failed by a non-limit error: the exit path owns
    // teardown, and the limit path converges on handleFailure.
    // 日本語: 上限以外のエラーではセッションを失敗にしない: 後片付けは終了経路が担い、
    // 上限エラーの経路は handleFailure に集約される。
    expect(
      registry.readSnapshot('terminal:unexpected')?.failed,
    ).toBeUndefined();
  });

  // 【補足】Bun 版バックエンドは Node の EventEmitter 形（on が自分自身を返す）なので、その形でも
  // EIO/EAGAIN（子プロセス終了時の競合で起きる想定内エラー）と EPIPE を外へ漏らさず、
  // セッションも生きたまま書き込める（'written'）ことを確認する。
  it('swallows the expected EIO/EAGAIN teardown races on an EventEmitter-shaped backend', async () => {
    // The Bun backend is an EventEmitter (`on` returns the emitter, detach
    // goes through `off`); the shape must not change the outcome. EIO/EAGAIN
    // are the races node-pty deliberately swallows on a dead child — and a
    // non-limit error must not escape the emit either.
    //
    // 日本語
    // Bun バックエンドは EventEmitter（`on` はエミッター自身を返し、リスナー解除は `off` 経由）。
    // この形の違いで結果が変わってはならない。EIO/EAGAIN は、死んだ子プロセスに対して node-pty が
    // 意図的に握りつぶす競合エラーであり、上限以外のエラーも emit の外に漏れてはならない。
    const errorListeners: Array<(err: Error) => void> = [];
    const emitter = {
      on: vi.fn(function (
        this: unknown,
        event: string,
        listener: (err: Error) => void,
      ) {
        if (event === 'error') errorListeners.push(listener);
        return this;
      }),
      off: vi.fn(() => undefined),
    };
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      stats: { writeQueuedBytes: 0 },
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      ...emitter,
    });
    const registry = await start('terminal:emitter-race');

    expect(() =>
      errorListeners[0]!(Object.assign(new Error('read EIO'), { code: 'EIO' })),
    ).not.toThrow();
    expect(() =>
      errorListeners[0]!(
        Object.assign(new Error('read EAGAIN'), { code: 'EAGAIN' }),
      ),
    ).not.toThrow();
    expect(() =>
      errorListeners[0]!(Object.assign(new Error('boom'), { code: 'EPIPE' })),
    ).not.toThrow();
    // The session stays live and readable through all three.
    // 日本語: 3 つのエラーを経てもセッションは生きており、読み書きできる。
    expect(
      registry.readSnapshot('terminal:emitter-race')?.failed,
    ).toBeUndefined();
    expect(registry.write('terminal:emitter-race', 'x')).toBe('written');
  });

  // 【補足】上限エラーで failed になったセッションは同時作成数の上限に数えない。
  it('does not count failed sessions against the admission cap', async () => {
    // A limit-failed session's pty is already dead and released, so it must
    // not keep one of the admission slots until the idle reclaim — otherwise
    // eight failures inside the window lock out every new terminal.
    //
    // 日本語
    // 上限エラーで失敗したセッションの PTY は既に死んで解放済みなので、アイドル回収まで
    // 受け入れ枠を 1 つ占有し続けてはならない ── さもないと、その期間内に 8 回失敗すると
    // 新しい端末を一切作れなくなる。
    const errorListeners: Array<(err: Error) => void> = [];
    spawn.mockImplementation(() => ({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      on: vi.fn((event: string, listener: (err: Error) => void) => {
        if (event === 'error') errorListeners.push(listener);
        return { dispose: vi.fn() };
      }),
    }));
    const registry = new WebTerminalRegistry();
    for (let i = 0; i < MAX_CONCURRENT_WEB_TERMINALS; i += 1) {
      await expect(create(registry, `terminal:fail-${i}`)).resolves.toEqual({
        terminalId: `terminal:fail-${i}`,
      });
    }
    for (const listener of errorListeners) {
      listener(
        Object.assign(new Error('qwen-bun-pty resource limit reached'), {
          code: 'QWEN_PTY_WRITE_LIMIT',
        }),
      );
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < MAX_CONCURRENT_WEB_TERMINALS; i += 1) {
      expect(registry.readSnapshot(`terminal:fail-${i}`)?.failed).toBe(true);
    }

    await expect(create(registry, 'terminal:after-limit')).resolves.toEqual({
      terminalId: 'terminal:after-limit',
    });
  });

  // 【補足】failed になったセッションを release しても、終了リスナーに偽の終了イベントを送らない。
  it('does not fabricate an exit frame when releasing a failed session', async () => {
    // The failure frame was the session's terminal event; release() must not
    // synthesize an exit code on top of it — the kill guard right below
    // already treats failure and exit as distinct states.
    //
    // 日本語
    // 失敗フレームがそのセッションの最終イベントだった。release() はその上に終了コードを
    // 合成してはならない ── すぐ下の kill ガードも既に失敗と終了を別の状態として扱っている。
    const errorListeners: Array<(err: Error) => void> = [];
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      on: vi.fn((event: string, listener: (err: Error) => void) => {
        if (event === 'error') errorListeners.push(listener);
        return { dispose: vi.fn() };
      }),
    });
    const registry = await start('terminal:failed-release');
    errorListeners[0]!(
      Object.assign(new Error('qwen-bun-pty resource limit reached'), {
        code: 'QWEN_PTY_WRITE_LIMIT',
      }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(registry.readSnapshot('terminal:failed-release')?.failed).toBe(true);

    const exitEvents: Array<{ exitCode: number; signal?: number }> = [];
    registry.addExitListener('terminal:failed-release', (e) => {
      exitEvents.push(e);
    });
    expect(registry.release('terminal:failed-release')).toBe(true);
    expect(exitEvents).toHaveLength(0);
  });

  // 【補足】'error' 購読の解除方法がバックエンドごとに違う点の回帰テスト。Bun 版
  // （EventEmitter 形）では on() の戻り値に dispose() が無いので off() で解除する必要がある。
  it('survives an EventEmitter-shaped error subscription on release', async () => {
    // The real Bun backend is an EventEmitter: `on('error')` returns the
    // emitter itself, not a Disposable. Storing it made release() call
    // `.dispose()` on the emitter and crash the host (real `qwen serve` under
    // Bun exited 1 with the WS closing 1006). Detach must go through `off`.
    //
    // 日本語
    // 本物の Bun バックエンドは EventEmitter: `on('error')` は Disposable ではなくエミッター自身を返す。
    // それを保存していたため release() がエミッターに対して `.dispose()` を呼び、ホストが落ちていた
    // （Bun 上の実際の `qwen serve` が終了コード 1 で終了し、WebSocket が 1006 で閉じた）。
    // 解除は `off` を経由しなければならない。
    const registered: Array<(err: Error) => void> = [];
    const emitter = {
      on: vi.fn(function (
        this: unknown,
        event: string,
        listener: (err: Error) => void,
      ) {
        if (event === 'error') registered.push(listener);
        return this;
      }),
      off: vi.fn(() => undefined),
    };
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      ...emitter,
    });
    const registry = await start('terminal:emitter-release');

    expect(vi.isMockFunction(process.kill)).toBe(true);
    expect(() => registry.release('terminal:emitter-release')).not.toThrow();
    expect(emitter.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(emitter.off).toHaveBeenCalledWith('error', registered[0]);
  });

  // 【補足】node-pty 形（on() が undefined を返す）では removeListener() で解除することを確認。
  it('detaches the error subscription through removeListener on release', async () => {
    // node-pty's Terminal: `on('error')` proxies to the master socket and
    // returns undefined, and only `removeListener` detaches.
    // 日本語: node-pty の Terminal では `on('error')` はマスターソケットへ委譲して undefined を返し、
    // 解除できるのは `removeListener` だけ。
    const registered: Array<(err: Error) => void> = [];
    const removed: Array<[string, (err: Error) => void]> = [];
    spawn.mockReturnValueOnce({
      pid: 42,
      write,
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      on: vi.fn((event: string, listener: (err: Error) => void) => {
        if (event === 'error') registered.push(listener);
        return undefined;
      }),
      removeListener: vi.fn((event: string, listener: (err: Error) => void) => {
        removed.push([event, listener]);
      }),
    });
    const registry = await start('terminal:remove-listener-release');

    expect(vi.isMockFunction(process.kill)).toBe(true);
    expect(() =>
      registry.release('terminal:remove-listener-release'),
    ).not.toThrow();
    expect(removed).toEqual([['error', registered[0]]]);
  });

  // 【補足】同梱 ConPTY 形のセッションで「release による kill」と「その後の終了時解放」が重なっても、
  // ネイティブの close（nativeKill）と conout ワーカーの dispose がそれぞれ 1 回だけ行われることを確認。
  it('frees a bundled-shape session once across kill and exit-time release', async () => {
    // Bundled ConPTY shape: the host reference was released at spawn, so the
    // native close is only reachable through kill(); the noted release must
    // skip a second close yet still dispose the conout worker, which node-pty
    // otherwise defers until more output that never comes. Mirrors the shell
    // path's bundled cancel case in shellExecutionService.test.ts.
    //
    // 日本語
    // 同梱 ConPTY の形: ホスト参照は spawn 時に解放済みなので、ネイティブの close には kill() からしか
    // 到達できない。記録済みの解放は 2 回目の close を飛ばしつつ、それでも conout ワーカーは破棄
    // しなければならない（さもないと node-pty は、来ることのない次の出力まで破棄を先送りする）。
    // shellExecutionService.test.ts のシェル経路における同梱バックエンドのキャンセルケースと対になる。
    spawn.mockImplementationOnce(() => {
      const pty = createSpawnedPty();
      pty._agent._useConptyDll = true;
      return pty;
    });
    kill.mockImplementation(() => {
      nativeKill(42, true);
    });
    const registry = await start('terminal:bundled-exit-release', 'win32');

    expect(registry.release('terminal:bundled-exit-release')).toBe(true);
    onExit({ exitCode: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(kill).toHaveBeenCalledOnce();
    // kill()'s own close is the only native close: the noted bundled release
    // adds none, and the exit-time release is a no-op after it.
    // 日本語: ネイティブの close は kill() 自身による 1 回だけ: 記録済みの同梱解放は追加せず、
    // その後の終了時解放も何もしない。
    expect(nativeKill).toHaveBeenCalledOnce();
    expect(conoutDispose).toHaveBeenCalledOnce();
  });

  // 【補足】再接続時にリプレイするスクロールバック（出力バッファ）の上限と終了状態の記録を確認。
  // 4001 回 1 文字ずつ出力しても、チャンク数の上限（MAX_BUFFER_CHUNKS = 4000）により
  // 保持されるのは最新の 4000 チャンク（= 4000 文字）。終了後の write は 'unavailable'、resize は false になる。
  it('caps replay output and records exit state', async () => {
    const registry = new WebTerminalRegistry();
    const created = await create(registry, 'terminal:buffer');
    if ('error' in created) throw new Error(created.error);
    const { terminalId } = created;

    for (let i = 0; i < 4001; i++) onData(String(i % 10));
    onExit({ exitCode: 7 });

    const snapshot = registry.readSnapshot(terminalId);
    expect(snapshot?.output).toHaveLength(4000);
    expect(snapshot).toMatchObject({
      exited: true,
      exitCode: 7,
      workspaceCwd: '/workspace',
    });
    expect(registry.write(terminalId, 'ignored')).toBe('unavailable');
    expect(registry.resize(terminalId, 80, 24)).toBe(false);
  });

  // 【補足】バッファ上限は文字数ではなく UTF-8 バイト数（4 MiB）で測る。'界' は 3 バイトなので
  // 150 万文字（約 4.5 MB）を流すと切り詰められる。
  it('caps replay output by UTF-8 bytes', async () => {
    const registry = await start('terminal:utf8-buffer');

    onData('界'.repeat(1_500_000));

    const output = registry.readSnapshot('terminal:utf8-buffer')?.output ?? '';
    expect(output.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  // 【補足】生きている PTY の release は即座に kill し、リスナーを解除してセッションを消す。
  // 2 回目の release は false（何もしない）。
  it('releases a live PTY immediately and only once', async () => {
    const registry = await start('terminal:release');

    expect(registry.release('terminal:release')).toBe(true);
    expect(registry.release('terminal:release')).toBe(false);
    expect(kill).toHaveBeenCalledOnce();
    expect(disposeData).toHaveBeenCalledOnce();
    expect(disposeExit).toHaveBeenCalledOnce();
    expect(registry.readSnapshot('terminal:release')).toBeUndefined();
  });

  // 【補足】終了済みセッション（Windows）の release では、pid は再利用されている可能性があるので
  // taskkill もプロセスグループ kill も ptyProcess.kill() も行わず、ConPTY の conout ワーカーだけを
  // 直接解放する。
  it("releases an exited session's conout worker, never by signalling the pid", async () => {
    const registry = await start('terminal:release-exited', 'win32');
    onExit({ exitCode: 0 });

    expect(registry.release('terminal:release-exited')).toBe(true);
    // The shell is gone, so nothing may signal its (possibly recycled) pid:
    // no taskkill, no process-group kill, and no ptyProcess.kill() either --
    // node-pty's kill() force-terminates the console process list. See #11303.
    //
    // 日本語
    // シェルは既に終了しているので、その（再利用されているかもしれない）pid にシグナルを送っては
    // ならない: taskkill も、プロセスグループの kill も、ptyProcess.kill() も駄目 ──
    // node-pty の kill() はコンソールのプロセス一覧を強制終了するため。#11303 を参照。
    expect(spawnSync).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    // node-pty releases neither the ConPTY host nor its conout worker on a
    // natural exit, so the release goes at the agent directly. Only the worker
    // half actually lands: nativeKill is a stub here, and the real one no-ops
    // after a natural exit. See releaseConPtyHost.
    //
    // 日本語
    // node-pty は自然終了時に ConPTY ホストも conout ワーカーも解放しないので、エージェントを直接
    // 操作して解放する。実際に効くのはワーカー側だけ: ここでは nativeKill はスタブで、本物は
    // 自然終了後には何もしない。releaseConPtyHost を参照。
    expect(nativeKill).toHaveBeenCalledOnce();
    expect(conoutDispose).toHaveBeenCalledOnce();
    expect(disposeData).toHaveBeenCalledOnce();
    expect(disposeExit).toHaveBeenCalledOnce();
  });

  // 【補足】シェルの最初の出力前（_isReady=false）に release された場合、node-pty の kill() は
  // 後始末を遅延キューに積むだけ。そのため conout ワーカーだけ今すぐ破棄し、疑似コンソールの
  // ネイティブ close は行わない（後で遅延 kill が close するので、二重解放を避ける）。
  it('releases a live session whose kill was deferred before its first byte', async () => {
    const registry = await start('terminal:release-live-deferred', 'win32');
    // node-pty's WindowsTerminal.kill() queues its teardown while _isReady is
    // false — a terminal released before the shell's first output byte. No
    // onExit fired, so the session is still live.
    //
    // 日本語
    // node-pty の WindowsTerminal.kill() は _isReady が false の間、後始末をキューに積む ──
    // シェルが最初の出力バイトを出す前に解放された端末がこれに当たる。onExit は発火していないので、
    // セッションはまだ生きている。
    (spawn.mock.results[0].value as { _isReady?: boolean })._isReady = false;

    expect(registry.release('terminal:release-live-deferred')).toBe(true);
    expect(kill).toHaveBeenCalledOnce();
    // The deferred kill tore nothing down and is still queued in node-pty's
    // _deferreds; when it runs it closes the pseudo-console. So releaseHost
    // must dispose the worker now (the one resource a never-run deferred kill
    // would strand) WITHOUT closing the pseudo-console itself — a native close
    // here plus the queued kill's later close would double-free the HPCON.
    //
    // 日本語
    // 遅延された kill はまだ何も壊しておらず、node-pty の _deferreds に積まれたまま。実行されると
    // 疑似コンソールを閉じる。だから releaseHost は今ワーカーを破棄しなければならない（実行されない
    // 遅延 kill が取り残す唯一の資源）が、疑似コンソール自体は閉じてはならない ── ここでの
    // ネイティブ close とキュー上の kill による後の close が重なると HPCON の二重解放になる。
    expect(nativeKill).not.toHaveBeenCalled();
    expect(conoutDispose).toHaveBeenCalledOnce();
  });

  // 【補足】conout ワーカーの dispose が例外を投げても release() は true を返して完了することを確認。
  it('still completes a deferred release when the conout worker dispose throws', async () => {
    // The throw guard inside disposeConoutWorker — the twin of the one in
    // releaseConPtyHost. release() calls session.pty.releaseHost?.() bare,
    // after the session is already deleted from the map, and dispose()'s loop
    // has no per-iteration guard, so a throw escaping the worker dispose would
    // abort the teardown of every session still queued behind it.
    //
    // 日本語
    // disposeConoutWorker 内の例外ガード（releaseConPtyHost 内のものと対）を検証する。release() は
    // セッションをマップから削除した後で session.pty.releaseHost?.() をそのまま呼び、dispose() の
    // ループにも反復ごとのガードが無い。そのためワーカー破棄から例外が漏れると、後ろに並んでいる
    // すべてのセッションの後始末が中断されてしまう。
    conoutDispose.mockImplementation(() => {
      throw new Error('dispose boom');
    });
    const registry = await start('terminal:release-deferred-throws', 'win32');
    (spawn.mock.results[0].value as { _isReady?: boolean })._isReady = false;

    // Remove the try/catch around _conoutSocketWorker.dispose() in
    // disposeConoutWorker and this throws out of release() instead of
    // returning true.
    // 日本語: disposeConoutWorker 内の _conoutSocketWorker.dispose() を囲む try/catch を消すと、
    // release() は true を返す代わりに例外を投げる。
    expect(registry.release('terminal:release-deferred-throws')).toBe(true);
    expect(conoutDispose).toHaveBeenCalledOnce();
    // The queued kill() is still the single closer.
    // 日本語: キューに積まれた kill() が依然として唯一の close 実行者。
    expect(nativeKill).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledOnce();
  });

  // 【補足】最初の出力前にシェルが終了した（exited=true かつ _isReady=false）セッションの release。
  // kill もネイティブ close もせず、conout ワーカーだけを解放することを確認。
  it('releases an exited session that never became ready through the deferred arm', async () => {
    const registry = await start('terminal:release-exited-deferred', 'win32');
    // The shell exits before its first output byte — COMSPEC resolving to a
    // binary that quits immediately, or a releaseWorkspace drain racing pwsh
    // startup. That is session.exited === true AND _isReady === false, so
    // release()'s exited arm routes into releaseHost's deferred branch.
    //
    // 日本語
    // シェルが最初の出力バイトより前に終了するケース ── COMSPEC が即終了するバイナリを指している、
    // あるいは releaseWorkspace による一斉解放が pwsh の起動と競合した場合など。これは
    // session.exited === true かつ _isReady === false の状態で、release() の終了済み分岐は
    // releaseHost の遅延分岐へ進む。
    (spawn.mock.results[0].value as { _isReady?: boolean })._isReady = false;
    onExit({ exitCode: 0 });

    expect(registry.release('terminal:release-exited-deferred')).toBe(true);
    // Nothing may signal an exited shell's possibly-recycled pid, and the
    // native baton is already erased — so no kill and no native close on this
    // arm. (Asserting the host WAS released is forbidden; see conpty-host.ts.)
    //
    // 日本語
    // 終了したシェルの（再利用されているかもしれない）pid にシグナルを送ってはならず、ネイティブの
    // バトン（解放権）も既に消えている ── よってこの分岐では kill もネイティブ close も無い。
    // （ホストが解放されたことをアサートするのは禁止。conpty-host.ts を参照。）
    expect(kill).not.toHaveBeenCalled();
    expect(nativeKill).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    // The conout worker is still freed: the one resource node-pty strands on a
    // natural exit, which is the whole point of the else branch in release().
    // 日本語: それでも conout ワーカーは解放される: 自然終了時に node-pty が取り残す唯一の資源であり、
    // release() の else 分岐の目的はまさにこれ。
    expect(conoutDispose).toHaveBeenCalledOnce();
  });

  // 【補足】準備完了状態の kill() が既にネイティブ close まで行った場合、releaseHost が 2 回目の
  // close をしない（二重解放しない）ことを確認。
  it('does not double-close a live session whose kill already closed it', async () => {
    // Model node-pty's real WindowsTerminal.kill(): when ready it closes the
    // HPCON and disposes the worker. The wrapper notes the close, so the
    // releaseHost below must not add a second native kill (double-free).
    //
    // 日本語
    // node-pty の本物の WindowsTerminal.kill() を模す: 準備完了なら HPCON を閉じてワーカーを破棄する。
    // ラッパーはその close を記録するので、下の releaseHost は 2 回目のネイティブ kill を
    // 追加してはならない（二重解放）。
    kill.mockImplementation(() => {
      nativeKill(42, false);
      conoutDispose();
    });
    const registry = await start('terminal:release-live-ready', 'win32');

    expect(registry.release('terminal:release-live-ready')).toBe(true);
    expect(kill).toHaveBeenCalledOnce();
    expect(nativeKill).toHaveBeenCalledOnce();
    expect(conoutDispose).toHaveBeenCalledOnce();
  });

  // 【補足】Windows 以外では終了済みセッションの release で何も解放しない（kill もしない）。
  it('leaves an exited session alone off Windows', async () => {
    const registry = await start('terminal:release-exited-posix', 'linux');
    onExit({ exitCode: 0 });

    expect(registry.release('terminal:release-exited-posix')).toBe(true);
    // No ConPTY host and no conout worker to release, and UnixTerminal.kill()
    // would signal an already-exited, possibly recycled pid.
    // 日本語: 解放すべき ConPTY ホストも conout ワーカーも無く、UnixTerminal.kill() は既に終了し
    // 再利用されているかもしれない pid にシグナルを送ってしまう。
    expect(nativeKill).not.toHaveBeenCalled();
    expect(conoutDispose).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  // 【補足】シェルが終了したら、15 分後のアイドル回収を待たずに終了時点で PTY 資源
  // （conout ワーカー、リスナー）を解放する。ただしセッション自体はリプレイ用に残す。
  it('frees an exited session at exit time, not at the idle reclaim', async () => {
    const registry = await start('terminal:exit-time-release', 'win32');

    onExit({ exitCode: 0 });
    // One turn of the event loop, on real timers: the 15-minute idle reclaim
    // cannot have run, and nothing below calls release(). A live exit closes
    // the route's socket with 4000, which the client treats as non-retryable,
    // so no tab close follows either — that window is what #11353 is about.
    //
    // 日本語
    // 実タイマーでイベントループを 1 周だけ回す: 15 分のアイドル回収は走り得ず、以下では release() も
    // 呼ばない。終了時にはルートのソケットが 4000 で閉じられ、クライアントはそれを再試行不可と
    // 扱うので、タブを閉じる操作も続かない ── #11353 が問題にしているのはまさにこの空白期間。
    await new Promise<void>((resolve) => setImmediate(resolve));

    // node-pty strands its conout worker on a natural exit, so that worker is
    // the resource an exited web terminal held for up to IDLE_RECLAIM_MS — and
    // exited sessions do not count against the admission cap, so accumulation
    // inside the window was unbounded. See #11303 / #11353.
    //
    // 日本語
    // node-pty は自然終了時に conout ワーカーを取り残すので、終了した Web 端末は最大 IDLE_RECLAIM_MS の
    // 間この資源を保持していた ── しかも終了済みセッションは受け入れ上限に数えないため、その期間内の
    // 蓄積に上限が無かった。#11303 / #11353 を参照。
    expect(conoutDispose).toHaveBeenCalledOnce();
    expect(disposeData).toHaveBeenCalledOnce();
    expect(disposeExit).toHaveBeenCalledOnce();
    // Nothing may signal an exited shell's possibly-recycled pid.
    // 日本語: 終了したシェルの（再利用されているかもしれない）pid にシグナルを送ってはならない。
    expect(kill).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    // The session itself survives the release, for scrollback replay.
    // 日本語: セッション自体はスクロールバックのリプレイ用に解放後も残る。
    expect(registry.readSnapshot('terminal:exit-time-release')).toBeDefined();
  });

  // 【補足】終了時解放の後でも、別タブから同じ terminalId に接続すればバッファ済みの出力と
  // 終了状態をリプレイできることを確認。
  it('still replays buffered scrollback after the exit-time release', async () => {
    const registry = await start('terminal:replay-after-exit-release', 'win32');

    onData('boot\r\n');
    onExit({ exitCode: 3 });
    await new Promise<void>((resolve) => setImmediate(resolve));

    // The exit-time release frees PTY handles only. The session and its buffer
    // stay in the map, so a second tab attaching to this terminal id still gets
    // the scrollback plus the exit state — which is what terminal.ts's
    // releaseAfterReplay path depends on.
    //
    // 日本語
    // 終了時解放は PTY のハンドルだけを解放する。セッションとバッファはマップに残るので、この
    // terminalId に 2 つ目のタブが接続してもスクロールバックと終了状態を受け取れる ──
    // packages/cli/src/serve/routes/terminal.ts の releaseAfterReplay 経路はこれに依存している。
    expect(conoutDispose).toHaveBeenCalledOnce();
    expect(registry.readSnapshot('terminal:replay-after-exit-release')).toEqual(
      {
        output: 'boot\r\n',
        exited: true,
        exitCode: 3,
        workspaceCwd: '/workspace',
        handlesPrimaryDa: true,
      },
    );
  });

  // 【補足】終了時解放の後に release() が来ても、資源の解放は 1 回だけ（二重解放しない）。
  it('does not free an exited session twice when release follows', async () => {
    const registry = await start('terminal:exit-release-once', 'win32');

    onExit({ exitCode: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The tab close, a workspace drain, dispose() or the reclaim all still run
    // release() on a session whose PTY was already freed at exit time.
    // 日本語: タブを閉じる、ワークスペースの一斉解放、dispose()、アイドル回収のいずれも、
    // 終了時に PTY が解放済みのセッションに対して release() を呼ぶ。
    expect(registry.release('terminal:exit-release-once')).toBe(true);

    expect(conoutDispose).toHaveBeenCalledOnce();
    expect(disposeData).toHaveBeenCalledOnce();
    expect(disposeExit).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  });

  // 【補足】onExit と同じイベントループの周回で後から届いた出力（onData）も取りこぼさないよう、
  // 終了時解放は 1 ティック遅延される。onExit 直後には disposeData がまだ呼ばれていないことで
  // その遅延を確認している。
  it('lets output queued behind onExit reach the scrollback before the release', async () => {
    const registry = await start('terminal:exit-trailing', 'win32');

    // The release is deferred one tick after onExit so a trailing onData
    // queued in the same turn still lands in the scrollback first. The
    // assertion between the two calls pins the defer: a synchronous release
    // has already disposed the data listener before the tail arrives. (The
    // fake's detach on dispose models node-pty and loses that tail too, but
    // no signal in this test depends on it any more.)
    //
    // 日本語
    // 解放は onExit の 1 ティック後に遅延されるので、同じ周回でキューに積まれた後続の onData も
    // 先にスクロールバックへ入る。2 つの呼び出しの間にあるアサーションがこの遅延を固定する:
    // 同期的な解放なら、末尾データが届く前にデータリスナーを破棄してしまっている。
    // （偽 PTY の dispose 時の detach は node-pty を模しておりその末尾データも失うが、
    // このテストのどの判定ももうそれには依存していない。）
    onExit({ exitCode: 0 });
    expect(disposeData).not.toHaveBeenCalled();
    onData('trailing');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(disposeData).toHaveBeenCalledOnce();
    expect(registry.readSnapshot('terminal:exit-trailing')).toMatchObject({
      output: 'trailing',
      exited: true,
    });
  });

  // 【補足】ここから入力の背圧（backpressure）制御のテスト群。write() の主な規則（実装は
  // web-terminal-registry.ts の write()）:
  //   - 1 フレームは最大 1 MiB（MAX_INPUT_FRAME_BYTES）
  //   - PTY 入力キューに未送信データが溜まっていて、溜まり量 + 今回分 > 256 KiB
  //     （MAX_BUFFERED_INPUT_BYTES）なら 'backpressure'（ブラウザ側に待ってもらう）
  //   - Ctrl+C(\x03) / Ctrl+D(\x04) / Ctrl+Z(\x1a) / Ctrl+\(\x1c) の「復旧用制御文字」は、
  //     詰まった端末でも止められるよう溜まり量の制限を受けない
  // このテストでは 256 KiB 書いて満杯にした後、制御文字は通り通常文字は拒否されること、
  // 再接続（リスナー付け直し）やシェル出力（onData）では背圧が解除されず、入力ソケットが
  // 実際に空になった（writableLength = 0）ときだけ解除されることを確認する。
  it('bounds queued input across reconnects without treating output as a drain', async () => {
    const registry = await start('terminal:io');
    const listener = vi.fn();
    const detachListener = registry.addOutputListener('terminal:io', listener);

    expect(registry.write('terminal:io', 'x'.repeat(256 * 1024))).toBe(
      'written',
    );
    expect(registry.write('terminal:io', '\x03')).toBe('written');
    expect(registry.write('terminal:io', '\x04')).toBe('written');
    expect(registry.write('terminal:io', 'x')).toBe('backpressure');
    expect(write).toHaveBeenCalledTimes(3);
    expect(registry.resize('terminal:io', 120, 40)).toBe(true);
    expect(resize).toHaveBeenCalledWith(120, 40);

    detachListener?.();
    registry.addOutputListener('terminal:io', listener);
    expect(registry.write('terminal:io', 'x')).toBe('backpressure');

    onData('ready');
    expect(listener).toHaveBeenCalledWith('ready');
    expect(registry.write('terminal:io', '12345')).toBe('backpressure');

    inputSocket.writableLength = 0;
    expect(registry.write('terminal:io', '12345')).toBe('written');
    expect(registry.write('terminal:io', 'x')).toBe('written');
    registry.dispose();
  });

  // 【補足】キューが空のときは 256 KiB を超える 1 フレーム（大きな貼り付け）も丸ごと受け付ける
  // （分割すると貼り付け内容が壊れるため）。ただし未送信のまま次の大きなフレームは拒否する。
  it('accepts one complete oversized input frame on an idle session', async () => {
    const registry = await start('terminal:paste');
    const paste = 'x'.repeat(256 * 1024 + 1);

    expect(registry.write('terminal:paste', paste)).toBe('written');
    expect(registry.write('terminal:paste', paste)).toBe('backpressure');
    expect(write).toHaveBeenCalledOnce();
    registry.dispose();
  });

  // 【補足】フレーム上限 1 MiB は UTF-8 バイト数で測る（'é' は 2 バイト）。上限をわずかに超える
  // フレームは書き込まずに拒否、ちょうど上限なら受け付ける。node-pty 系の 2 実装で同じ挙動を確認。
  it.each(['lydell-node-pty', 'node-pty'])(
    'bounds idle input frames on %s in UTF-8 bytes',
    async (name) => {
      loadPty.mockResolvedValue({
        impl: { module: { spawn }, name },
        loadError: null,
      });
      const registry = await start('terminal:frame-limit');
      const limit = 1024 * 1024;
      expect(
        registry.write('terminal:frame-limit', 'é'.repeat(limit / 2 + 1)),
      ).toBe('backpressure');
      expect(write).not.toHaveBeenCalled();
      expect(
        registry.write('terminal:frame-limit', 'é'.repeat(limit / 2)),
      ).toBe('written');
      expect(write).toHaveBeenCalledOnce();
      inputSocket.writableLength = 0;
      expect(
        registry.write('terminal:frame-limit', 'x'.repeat(300 * 1024)),
      ).toBe('written');
      registry.dispose();
    },
  );

  // 【補足】qwen-bun-pty バックエンドでは、プロセス内の全 PTY が書き込みキューの共有予算
  // （processPtyBudget.totalWriteQueueBytes）を使う。予算を超えるとバックエンドが資源上限エラーで
  // セッションを落とすので、レジストリは事前に 'backpressure' を返して超過を防ぐ。検証内容:
  //   1. 通常入力は「キュー 1 本分（DEFAULT_WRITE_QUEUE_BYTES）」を他の PTY 用に残した所まで（ちょうどは可）
  //   2. 復旧用制御文字（\x03）はその予備枠を使って書ける
  //   3. ただし共有予算の総量（ハード上限）はちょうどまでで、決して超えない
  //   4. 結果としてバックエンド側の失敗（backendFailures）は 0 回、セッションも failed にならない
  // getPtyBudgetStats をスパイして共有キュー量を偽装し、writeNative で予算超過を数えている。
  // 予算値はグローバルなので finally で必ず元に戻す。
  it('reserves a native queue for other Bun PTYs under shared-budget pressure', async () => {
    const originalLimit = processPtyBudget.totalWriteQueueBytes;
    expect(
      MAX_CONCURRENT_WEB_TERMINALS * DEFAULT_WRITE_QUEUE_BYTES,
    ).toBeLessThanOrEqual(originalLimit);
    processPtyBudget.totalWriteQueueBytes =
      (MAX_CONCURRENT_WEB_TERMINALS + 1) * 4096 + DEFAULT_WRITE_QUEUE_BYTES;
    let sharedPending = 0;
    let backendFailures = 0;
    const queues: Array<{ pending: number }> = [];
    vi.spyOn(bunPty, 'getPtyBudgetStats').mockImplementation(() => ({
      activePtys: queues.length,
      pausedHoldBytes: 0,
      writeQueueBytes: sharedPending,
    }));
    const writeNative = (queue: { pending: number }, data: string | Buffer) => {
      const bytes = Buffer.byteLength(data);
      if (sharedPending + bytes > processPtyBudget.totalWriteQueueBytes) {
        backendFailures++;
        return;
      }
      queue.pending += bytes;
      sharedPending += bytes;
    };
    spawn.mockImplementation(() => {
      const queue = { pending: 0 };
      queues.push(queue);
      return {
        ...createSpawnedPty(),
        _agent: undefined,
        _socket: undefined,
        get stats() {
          return { writeQueuedBytes: queue.pending };
        },
        write: vi.fn((data: string | Buffer) => writeNative(queue, data)),
      };
    });
    loadPty.mockResolvedValue({
      impl: { module: { spawn }, name: 'qwen-bun-pty' },
      loadError: null,
    });
    const registry = new WebTerminalRegistry();
    try {
      for (let i = 0; i < MAX_CONCURRENT_WEB_TERMINALS; i++) {
        await create(registry, `terminal:shared-${i}`);
        expect(registry.write(`terminal:shared-${i}`, 'x'.repeat(4096))).toBe(
          'written',
        );
      }
      // Equality at the web ceiling is allowed; the next ordinary byte is not.
      // 日本語: Web 用の上限ちょうどまでは許可され、次の通常の 1 バイトは許可されない。
      expect(registry.write('terminal:shared-0', 'x'.repeat(4096))).toBe(
        'written',
      );
      expect(sharedPending).toBe(
        processPtyBudget.totalWriteQueueBytes - DEFAULT_WRITE_QUEUE_BYTES,
      );
      expect(registry.write('terminal:shared-1', 'x')).toBe('backpressure');
      const victimPending = queues[1].pending;
      expect(registry.write('terminal:shared-1', '\x03')).toBe('written');
      expect(queues[1].pending).toBe(victimPending + 1);
      expect(spawn.mock.results[1].value.write).toHaveBeenLastCalledWith(
        Buffer.from('\x03'),
      );
      const otherPty = { pending: 0 };
      writeNative(otherPty, Buffer.alloc(DEFAULT_WRITE_QUEUE_BYTES - 1));
      expect(otherPty.pending).toBe(DEFAULT_WRITE_QUEUE_BYTES - 1);
      expect(sharedPending).toBe(processPtyBudget.totalWriteQueueBytes);
      expect(registry.write('terminal:shared-1', '\x03')).toBe('backpressure');
      expect(queues[1].pending).toBe(victimPending + 1);
      // Recovery controls may reach equality, but never exceed the hard total.
      // 日本語: 復旧用制御文字は総量上限ちょうどまでは届いてよいが、決して超えてはならない。
      sharedPending--;
      otherPty.pending--;
      expect(registry.write('terminal:shared-1', '\x03')).toBe('written');
      expect(sharedPending).toBe(processPtyBudget.totalWriteQueueBytes);
      expect(queues[1].pending).toBe(victimPending + 2);
      expect(registry.write('terminal:shared-1', 'x')).toBe('backpressure');
      expect(backendFailures).toBe(0);
      expect(
        registry.readSnapshot('terminal:shared-1')?.failed,
      ).toBeUndefined();
      sharedPending = 0;
      for (const queue of queues) queue.pending = 0;
      expect(registry.write('terminal:shared-1', 'next\r')).toBe('written');
    } finally {
      registry.dispose();
      processPtyBudget.totalWriteQueueBytes = originalLimit;
    }
  });

  // 【補足】Bun PTY は内部キューではなく公開 API の stats.writeQueuedBytes で溜まり量を測る。
  // 出力や再接続では解除されず、溜まり量が 0 に戻ったら書けること、制御文字は通ることを確認。
  it('admits Bun input from public stats across output, drain and reconnect', async () => {
    let pending = 0;
    write.mockImplementation((data: string | Buffer) => {
      pending += Buffer.byteLength(data);
    });
    spawn.mockImplementationOnce(() => ({
      ...createSpawnedPty(),
      _socket: undefined,
      _agent: undefined,
      get stats() {
        return { writeQueuedBytes: pending };
      },
    }));
    loadPty.mockResolvedValueOnce({
      impl: { module: { spawn }, name: 'qwen-bun-pty' },
      loadError: null,
    });
    const registry = await start('terminal:bun');
    const detach = registry.addOutputListener('terminal:bun', vi.fn());
    expect(registry.write('terminal:bun', 'é'.repeat(128 * 1024))).toBe(
      'written',
    );
    expect(pending).toBe(256 * 1024);
    expect(registry.write('terminal:bun', 'x')).toBe('backpressure');
    onData('output does not drain input');
    detach?.();
    registry.addOutputListener('terminal:bun', vi.fn());
    expect(registry.write('terminal:bun', 'x')).toBe('backpressure');
    expect(registry.write('terminal:bun', '\x03')).toBe('written');
    pending = 0;
    expect(registry.write('terminal:bun', 'next command\r')).toBe('written');
    expect(warn).not.toHaveBeenCalled();
    registry.dispose();
  });

  // 【補足】Bun PTY の 1 本あたりのハード上限（DEFAULT_WRITE_QUEUE_BYTES）を超える書き込みは、
  // 巨大フレームでも復旧用制御文字でも拒否する。超えるとバックエンドが QWEN_PTY_WRITE_LIMIT
  // エラーを出してセッションが失敗してしまうため（このモックは超過時にそのエラーを発火させる）。
  it('preserves the Bun hard write budget for oversized frames and recovery controls', async () => {
    loadPty.mockResolvedValueOnce({
      impl: { module: { spawn }, name: 'qwen-bun-pty' },
      loadError: null,
    });
    let pending = 0;
    const errorListeners: Array<(err: Error) => void> = [];
    const acceptedBytes = vi.fn((data: string | Buffer) => {
      pending += Buffer.byteLength(data);
      if (pending <= DEFAULT_WRITE_QUEUE_BYTES) return;
      for (const listener of errorListeners) {
        listener(
          Object.assign(new Error('qwen-bun-pty resource limit reached'), {
            code: 'QWEN_PTY_WRITE_LIMIT',
          }),
        );
      }
    });
    spawn.mockReturnValueOnce({
      pid: 42,
      write: acceptedBytes,
      get stats() {
        return { writeQueuedBytes: pending };
      },
      resize,
      kill,
      onData: vi.fn((listener: (data: string) => void) => {
        onData = listener;
        return { dispose: disposeData };
      }),
      onExit: vi.fn(
        (listener: (e: { exitCode: number; signal?: number }) => void) => {
          onExit = listener;
          return { dispose: disposeExit };
        },
      ),
      on: vi.fn((event: string, listener: (err: Error) => void) => {
        if (event === 'error') errorListeners.push(listener);
        return { dispose: vi.fn() };
      }),
    });
    const registry = await start('terminal:oversized-frame');

    expect(
      registry.write(
        'terminal:oversized-frame',
        'x'.repeat(DEFAULT_WRITE_QUEUE_BYTES + 1),
      ),
    ).toBe('backpressure');
    expect(acceptedBytes).not.toHaveBeenCalled();
    expect(
      registry.write(
        'terminal:oversized-frame',
        'é'.repeat(DEFAULT_WRITE_QUEUE_BYTES / 2),
      ),
    ).toBe('written');
    expect(acceptedBytes).toHaveBeenCalledOnce();
    expect(registry.write('terminal:oversized-frame', '\x03')).toBe(
      'backpressure',
    );
    expect(acceptedBytes).toHaveBeenCalledOnce();
    expect(
      registry.readSnapshot('terminal:oversized-frame')?.failed,
    ).toBeUndefined();
  });

  // 【補足】シェルが何も出力しなくても（silent）、入力ソケットが空になれば次の入力を受け付ける。
  // 背圧の解除が「出力の到着」に依存していないことの確認。
  it('accepts more input after a silent socket drain, including after reconnect', async () => {
    const registry = await start('terminal:silent');
    const detach = registry.addOutputListener('terminal:silent', vi.fn());

    expect(registry.write('terminal:silent', 'x'.repeat(300 * 1024))).toBe(
      'written',
    );
    inputSocket.writableLength = 0;
    expect(registry.write('terminal:silent', 'next command\r')).toBe('written');
    inputSocket.writableLength = 0;
    detach?.();
    registry.addOutputListener('terminal:silent', vi.fn());
    expect(registry.write('terminal:silent', 'after reconnect\r')).toBe(
      'written',
    );
    expect(registry.readSnapshot('terminal:silent')?.output).toBe('');
    registry.dispose();
  });

  // 【補足】POSIX 版 node-pty の内部書き込みキュー（_writeStream._writeQueue）の各タスクについて、
  // 送信済み位置（offset）を差し引いた残りバイト数で溜まり量を測ることを確認する。
  it('measures the remaining bytes in the POSIX backend write queue', async () => {
    const queue: Array<{ buffer: Buffer; offset: number }> = [];
    spawn.mockImplementation(() => ({
      ...createSpawnedPty(),
      _writeStream: { _writeQueue: queue },
    }));
    write.mockImplementation((data: string | Buffer) => {
      queue.push({ buffer: Buffer.from(data), offset: 0 });
    });
    const registry = await start('terminal:posix', 'linux');

    expect(registry.write('terminal:posix', 'é'.repeat(128 * 1024))).toBe(
      'written',
    );
    expect(registry.write('terminal:posix', 'x')).toBe('backpressure');
    onData('unrelated output');
    expect(registry.write('terminal:posix', 'x')).toBe('backpressure');
    queue[0].offset = 2;
    expect(registry.write('terminal:posix', 'é')).toBe('written');
    expect(registry.write('terminal:posix', 'x')).toBe('backpressure');
    queue.length = 0;
    expect(registry.write('terminal:posix', 'next\r')).toBe('written');
    registry.dispose();
  });

  // 【補足】1 バイトずつの小さな書き込みが大量に積まれても、キュー走査のコストが爆発しないこと
  // （タスク数上限 MAX_PTY_INPUT_QUEUE_TASKS = 1024 で打ち切り、'saturated' として背圧）を確認。
  // buffer の getter で走査回数（visitedTasks）を数え、上限到達後は追加の走査が起きないことを見る。
  it('bounds small-frame queue scans and resumes after silent drain', async () => {
    let visitedTasks = 0;
    const queue: Array<{ buffer: Buffer; offset: number }> = [];
    spawn.mockImplementation(() => ({
      ...createSpawnedPty(),
      _writeStream: { _writeQueue: queue },
    }));
    write.mockImplementation((data: string | Buffer) => {
      const buffer = Buffer.from(data);
      queue.push({
        get buffer() {
          visitedTasks++;
          return buffer;
        },
        offset: 0,
      });
    });
    const registry = await start('terminal:small-frames', 'linux');
    for (let n = 0; n < MAX_PTY_INPUT_QUEUE_TASKS; n++) {
      expect(registry.write('terminal:small-frames', 'x')).toBe('written');
    }
    const visitsAtLimit = visitedTasks;
    expect(visitsAtLimit).toBeLessThanOrEqual(
      (MAX_PTY_INPUT_QUEUE_TASKS * (MAX_PTY_INPUT_QUEUE_TASKS - 1)) / 2,
    );
    for (let n = 0; n < 4000; n++) {
      expect(registry.write('terminal:small-frames', 'x')).toBe('backpressure');
    }
    onData('unrelated output');
    registry.addOutputListener('terminal:small-frames', vi.fn())?.();
    registry.addOutputListener('terminal:small-frames', vi.fn());
    expect(registry.write('terminal:small-frames', 'x')).toBe('backpressure');
    expect(visitedTasks).toBe(visitsAtLimit);
    expect(write).toHaveBeenCalledTimes(MAX_PTY_INPUT_QUEUE_TASKS);
    expect(registry.write('terminal:small-frames', '\x03')).toBe('written');
    queue.length = 0;
    expect(registry.write('terminal:small-frames', 'next\r')).toBe('written');
    expect(warn).not.toHaveBeenCalled();
    registry.dispose();
  });

  // 【補足】Windows でシェル起動前（_isReady=false）に書かれた入力は node-pty 内で保留されるが、
  // その間も 256 KiB で背圧をかけ、起動後は入力ソケットの溜まり量で判断することを確認。
  it('bounds deferred Windows startup input until its input socket drains', async () => {
    const spawned = { ...createSpawnedPty(), _isReady: false };
    spawn.mockReturnValue(spawned);
    write.mockImplementation(() => {});
    const registry = await start('terminal:starting', 'win32');

    expect(registry.write('terminal:starting', 'x'.repeat(256 * 1024))).toBe(
      'written',
    );
    expect(registry.write('terminal:starting', 'x')).toBe('backpressure');
    expect(registry.write('terminal:starting', '\x03')).toBe('written');
    spawned._isReady = true;
    inputSocket.writableLength = 256 * 1024 + 1;
    onData('prompt');
    expect(registry.write('terminal:starting', 'x')).toBe('backpressure');
    inputSocket.writableLength = 0;
    expect(registry.write('terminal:starting', 'next\r')).toBe('written');
    expect(warn).not.toHaveBeenCalled();
    registry.dispose();
  });

  // 【補足】Windows では _socket は出力用で、入力キューは _agent.inSocket。取り違えずに
  // 入力側の writableLength で背圧を判定すること、終了・解放後は 'unavailable' になることを確認。
  it('does not mistake the Windows output socket for its input queue', async () => {
    spawn.mockImplementation(() => ({
      ...createSpawnedPty(),
      _socket: { writableLength: 0 },
    }));
    const registry = await start('terminal:windows', 'win32');

    inputSocket.writableLength = 256 * 1024;
    expect(registry.write('terminal:windows', 'x')).toBe('backpressure');
    inputSocket.writableLength = 0;
    expect(registry.write('terminal:windows', 'x')).toBe('written');
    onExit({ exitCode: 0 });
    expect(registry.write('terminal:windows', 'x')).toBe('unavailable');
    registry.release('terminal:windows');
    expect(registry.write('terminal:windows', 'x')).toBe('unavailable');
  });

  // 【補足】内部書き込みキューを持たない古い POSIX 版 node-pty では _socket.writableLength を使う。
  it('uses the socket queue for older POSIX backends', async () => {
    spawn.mockImplementation(() => ({
      ...createSpawnedPty(),
      _agent: undefined,
    }));
    const registry = await start('terminal:socket', 'linux');

    inputSocket.writableLength = 256 * 1024;
    expect(registry.write('terminal:socket', 'x')).toBe('backpressure');
    inputSocket.writableLength = 0;
    expect(registry.write('terminal:socket', 'x')).toBe('written');
    registry.dispose();
  });

  // 【補足】decodeStrings: false の Writable は writableLength を文字数で数えてしまう可能性があるが、
  // 実際に溜まった UTF-8 バイト数（'é' × 128Ki = 256 KiB）で判定されることを確認する。
  it('counts UTF-8 bytes when an input socket does not decode strings', async () => {
    const socket = new Writable({ decodeStrings: false, write() {} });
    spawn.mockImplementation(() => ({
      ...createSpawnedPty(),
      _agent: { ...createSpawnedPty()._agent, inSocket: socket },
    }));
    write.mockImplementation((data: string | Buffer) => socket.write(data));
    const registry = await start('terminal:utf8', 'win32');

    expect(registry.write('terminal:utf8', 'é'.repeat(128 * 1024))).toBe(
      'written',
    );
    expect(socket.writableLength).toBe(256 * 1024);
    expect(registry.write('terminal:utf8', 'x')).toBe('backpressure');
    registry.dispose();
    socket.destroy();
  });

  // 【補足】PTY 実装が入力キューを測る手段（内部フィールド）を何も公開していない場合、溜まり量が
  // 分からないので通常入力は 'unavailable' で拒否し（安全側）、警告ログをセッションごとに 1 回だけ出す。
  // 警告には調べたフィールド名一覧を含めるが、ユーザーの入力内容（private input）は含めない
  // （ログへの機密漏えい防止）。復旧用制御文字だけは書き込める。
  it.each(['lydell-node-pty', 'node-pty'])(
    'warns once per session when %s exposes no input queue',
    async (name) => {
      loadPty.mockResolvedValue({
        impl: { module: { spawn }, name },
        loadError: null,
      });
      spawn.mockImplementation(() => ({
        ...createSpawnedPty(),
        _agent: undefined,
        _socket: undefined,
      }));
      const registry = await start('terminal:unknown');

      expect(registry.write('terminal:unknown', 'private input')).toBe(
        'unavailable',
      );
      registry.addOutputListener('terminal:unknown', vi.fn())?.();
      onData('unrelated output');
      expect(registry.write('terminal:unknown', 'retry')).toBe('unavailable');
      expect(write).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`${name} input queue`),
      );
      expect(warn.mock.calls[0][0]).toContain('_writeStream._writeQueue');
      expect(warn.mock.calls[0][0]).toContain('_agent.inSocket.writableLength');
      expect(warn.mock.calls[0][0]).toContain('_socket.writableLength');
      for (const field of PTY_INPUT_QUEUE_FIELDS) {
        expect(warn.mock.calls[0][0]).toContain(field);
      }
      expect(warn.mock.calls[0][0]).not.toContain('private input');
      expect(registry.write('terminal:unknown', '\x03')).toBe('written');

      await create(registry, 'terminal:another');
      expect(registry.write('terminal:another', 'x')).toBe('unavailable');
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toContain('terminal:another');
      registry.dispose();
    },
  );

  // 【補足】デバッグログのセッションが無効なとき（qwen serve デーモン等）は、警告を stderr に
  // 1 行だけ出す。terminalId に改行を混ぜて偽のログ行（[INFO] forged line）を作る攻撃
  // （ログインジェクション）を想定し、JSON.stringify で引用して 1 行に収まることを確認する。
  // 後からデバッグログが有効になっても、同じセッションについて二重に警告しない。
  it.each([false, true])(
    'warns once on stderr without a debug session (file enabled: %s)',
    async (fileEnabled) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      logFileEnabled.mockReturnValue(fileEnabled);
      logSessionEnabled.mockReturnValue(false);
      spawn.mockImplementation(() => ({ ...createSpawnedPty(), _agent: {} }));
      const terminalId = 'terminal:daemon\n[INFO] forged line';
      const registry = await start(terminalId);

      expect(registry.write(terminalId, 'private input')).toBe('unavailable');
      registry.addOutputListener(terminalId, vi.fn())?.();
      onData('private output');
      registry.addOutputListener(terminalId, vi.fn());
      expect(registry.write(terminalId, 'retry')).toBe('unavailable');
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('cannot inspect node-pty input queue'),
      );
      const message = String(stderr.mock.calls[0][0]);
      expect(message.trimEnd().split('\n')).toHaveLength(1);
      expect(message).toContain(JSON.stringify(terminalId));
      for (const field of PTY_INPUT_QUEUE_FIELDS)
        expect(message).toContain(field);
      expect(message).not.toContain('private input');
      expect(message).not.toContain('private output');
      expect(warn).not.toHaveBeenCalled();
      expect(registry.write(terminalId, '\x03')).toBe('written');
      expect(stderr).toHaveBeenCalledOnce();

      await create(registry, 'terminal:another');
      expect(registry.write('terminal:another', 'x')).toBe('unavailable');
      expect(stderr).toHaveBeenCalledTimes(2);
      expect(stderr.mock.calls[1][0]).toContain('terminal:another');
      logFileEnabled.mockReturnValue(true);
      logSessionEnabled.mockReturnValue(true);
      expect(registry.write(terminalId, 'retry')).toBe('unavailable');
      expect(registry.write(terminalId, 'retry')).toBe('unavailable');
      expect(warn).toHaveBeenCalledOnce();
      expect(stderr).toHaveBeenCalledTimes(2);
      registry.dispose();
    },
  );

  // 【補足】入力キュー関連の内部フィールドが壊れた形（配列でない、null、offset が範囲外、
  // writableLength が負や NaN など）でも例外を投げず 'unavailable' として扱い、警告を 1 回出す
  // ことを確認する。%j はパラメータを JSON 形式でテスト名に埋め込む vitest の書式指定子。
  it.each([
    { _writeStream: {} },
    { _writeStream: { _writeQueue: {} } },
    { _writeStream: { _writeQueue: [null] } },
    { _writeStream: { _writeQueue: [{ offset: 0 }] } },
    { _writeStream: { _writeQueue: [{ buffer: Buffer.from('x') }] } },
    {
      _writeStream: {
        _writeQueue: [{ buffer: Buffer.from('x'), offset: 2 }],
      },
    },
    { _agent: {} },
    { _agent: { inSocket: {} } },
    { _agent: { inSocket: { writableLength: -1 } } },
    { _agent: { inSocket: { writableLength: NaN } } },
  ])('rejects malformed input queues without throwing: %j', async (shape) => {
    const spawned = { ...createSpawnedPty(), ...shape };
    spawn.mockReturnValue(spawned);
    const registry = await start('terminal:malformed');

    expect(registry.write('terminal:malformed', 'x')).toBe('unavailable');
    expect(registry.write('terminal:malformed', 'x')).toBe('unavailable');
    expect(write).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(registry.write('terminal:malformed', '\x03')).toBe('written');
    registry.dispose();
  });

  // 【補足】一時的に測れなかったキューが後から正常な形になれば、再び書き込めるようになる（警告は 1 回のまま）。
  it('can inspect a recovered input queue after warning once', async () => {
    const spawned = { ...createSpawnedPty(), _writeStream: {} };
    spawn.mockReturnValue(spawned);
    const registry = await start('terminal:recovered');

    expect(registry.write('terminal:recovered', 'x')).toBe('unavailable');
    spawned._writeStream = { _writeQueue: [] };
    expect(registry.write('terminal:recovered', 'x')).toBe('written');
    expect(warn).toHaveBeenCalledOnce();
    registry.dispose();
  });

  // 【補足】モックではなく本物の debugLogger（vi.importActual で取得）を通した結合寄りのテスト。
  // ログ出力先の有効化順序（ファイル出力が先 / セッションが先）に関わらず:
  //   1. どちらも無効の間は stderr に 1 行だけ出す
  //   2. 片方だけ有効になっても、まだデバッグログファイルには書かない
  //   3. 両方有効になったら、ファイルへ 1 行の [WARN] を 1 回だけ追記する（入力内容は含めない）
  // fs.appendFile / mkdir はスパイして実ファイルを作らない。グローバルなログ状態と環境変数は
  // finally で必ず元に戻す。
  it.each(['file', 'session'])(
    'logs once through the real debug sink (%s enabled first)',
    async (firstEnabled) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const actual = await vi.importActual<
        typeof import('../utils/debugLogger.js')
      >('../utils/debugLogger.js');
      const appendFile = vi
        .spyOn(fs, 'appendFile')
        .mockResolvedValue(undefined);
      const mkdir = vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
      const logger = actual.createDebugLogger('WEB_TERMINAL_REGISTRY');
      logFileEnabled.mockImplementation(actual.isDebugLogFileEnabled);
      logSessionEnabled.mockImplementation(logger.isEnabled);
      warn.mockImplementation(logger.warn);
      actual.resetDebugLoggingState();
      actual.setDebugLogSession(null);
      vi.stubEnv('QWEN_DEBUG_LOG_FILE', undefined);
      spawn.mockImplementation(() => ({
        ...createSpawnedPty(),
        _agent: {},
      }));
      const terminalId = 'terminal:late-debug\n[INFO] forged line';
      const registry = await start(terminalId);
      try {
        expect(registry.write(terminalId, 'private input')).toBe('unavailable');
        expect(warn).not.toHaveBeenCalled();
        expect(appendFile).not.toHaveBeenCalled();
        expect(stderr).toHaveBeenCalledOnce();
        const stderrLine = String(stderr.mock.calls[0][0]);
        expect(stderrLine.trimEnd().split('\n')).toHaveLength(1);
        expect(stderrLine).toContain(JSON.stringify(terminalId));

        if (firstEnabled === 'file') {
          vi.stubEnv('QWEN_DEBUG_LOG_FILE', '1');
        } else {
          actual.setDebugLogSession({
            getSessionId: () => 'terminal-debug-test',
          });
        }
        expect(registry.write(terminalId, 'private input')).toBe('unavailable');
        expect(warn).not.toHaveBeenCalled();
        expect(appendFile).not.toHaveBeenCalled();

        vi.stubEnv('QWEN_DEBUG_LOG_FILE', '1');
        actual.setDebugLogSession({
          getSessionId: () => 'terminal-debug-test',
        });
        expect(registry.write(terminalId, 'private input')).toBe('unavailable');
        await vi.waitFor(() => expect(appendFile).toHaveBeenCalledTimes(1));
        const line = String(appendFile.mock.calls[0][1]);
        expect(line).toContain('[WARN] [WEB_TERMINAL_REGISTRY]');
        expect(line.trimEnd().split('\n')).toHaveLength(1);
        expect(line).toContain(JSON.stringify(terminalId));
        expect(line).toContain('node-pty');
        for (const field of PTY_INPUT_QUEUE_FIELDS) {
          expect(line).toContain(field);
        }
        expect(line).not.toContain('private input');
        expect(registry.write(terminalId, 'retry')).toBe('unavailable');
        await new Promise((resolve) => setImmediate(resolve));
        expect(appendFile).toHaveBeenCalledTimes(1);
      } finally {
        registry.dispose();
        actual.setDebugLogSession(null);
        actual.resetDebugLoggingState();
        appendFile.mockRestore();
        mkdir.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】POSIX での解放時のプロセスツリー kill。`ps` の出力（pid ppid sid）から、シェル（pid 42）
  // の子孫（43, 44）と同じセッション ID のプロセス（45、Linux/macOS のみ判定可能）を集めて
  // SIGKILL を送り、さらにプロセスグループ（-42）にも送る。無関係なプロセス（99）は kill しない。
  // it.skipIf で Windows 実行時はスキップする（ps/シグナルの仕組みが異なるため）。
  it.skipIf(process.platform === 'win32')(
    'kills every process in the PTY session',
    () =>
      releaseTree(
        'terminal:process-tree',
        { stdout: '42 1 42\n43 42 42\n44 43 42\n45 1 42\n99 1 99\n' },
        (processKill) => {
          expect(spawnSync).toHaveBeenCalledWith(
            'ps',
            [
              '-A',
              '-o',
              process.platform === 'linux'
                ? 'pid=,ppid=,sid=,lstart='
                : process.platform === 'darwin'
                  ? 'pid=,ppid=,tdev=,lstart='
                  : 'pid=,ppid=,lstart=',
            ],
            expect.objectContaining({
              encoding: 'utf8',
              maxBuffer: 8 * 1024 * 1024,
              timeout: 2_000,
            }),
          );
          expect(processKill).toHaveBeenCalledWith(42, 'SIGKILL');
          expect(processKill).toHaveBeenCalledWith(43, 'SIGKILL');
          expect(processKill).toHaveBeenCalledWith(44, 'SIGKILL');
          if (process.platform === 'linux' || process.platform === 'darwin') {
            expect(processKill).toHaveBeenCalledWith(45, 'SIGKILL');
          }
          expect(processKill).toHaveBeenCalledWith(-42, 'SIGKILL');
          expect(processKill).not.toHaveBeenCalledWith(99, 'SIGKILL');
        },
      ),
  );

  // 【補足】ps が失敗した（出力が大きすぎる ENOBUFS など）場合は、プロセスグループ（-42）への
  // SIGKILL と PTY 自身の kill() にフォールバックする。
  it.skipIf(process.platform === 'win32')(
    'falls back to the PTY process group when ps fails',
    () =>
      releaseTree(
        'terminal:process-group',
        {
          stdout: '',
          error: Object.assign(new Error('ps failed'), { code: 'ENOBUFS' }),
        },
        (processKill) => {
          expect(processKill).toHaveBeenCalledWith(-42, 'SIGKILL');
          expect(kill).toHaveBeenCalledOnce();
        },
      ),
  );

  // 【補足】終了済みセッションは同時セッション数の上限に数えない（上限 8 個が全部終了済みでも新規作成できる）。
  it('does not count exited sessions against the live terminal limit', async () => {
    const registry = new WebTerminalRegistry();
    for (let i = 0; i < MAX_CONCURRENT_WEB_TERMINALS; i++) {
      await create(registry, `terminal:exited-${i}`);
      onExit({ exitCode: 0 });
    }

    await expect(create(registry, 'terminal:replacement')).resolves.toEqual({
      terminalId: 'terminal:replacement',
    });
  });

  // 【補足】終了コード 0 も（falsy だからと捨てずに）スナップショットに記録されることを確認。
  it('preserves a clean exit code in snapshots', async () => {
    const registry = await start('terminal:clean-exit');

    onExit({ exitCode: 0 });

    expect(registry.readSnapshot('terminal:clean-exit')).toMatchObject({
      exited: true,
      exitCode: 0,
    });
  });

  // 【補足】終了リスナーの 1 つが通知中にセッションを release しても、残りのリスナーにも通知が届く。
  it('notifies every exit listener when one releases the session', async () => {
    const registry = await start('terminal:exit-listeners');
    const first = vi.fn(() => registry.release('terminal:exit-listeners'));
    const second = vi.fn();
    registry.addExitListener('terminal:exit-listeners', first);
    registry.addExitListener('terminal:exit-listeners', second);

    onExit({ exitCode: 7 });

    expect(first).toHaveBeenCalledWith({ exitCode: 7 });
    expect(second).toHaveBeenCalledWith({ exitCode: 7 });
  });

  // 【補足】loadPty() 待ちの間にレジストリが dispose されたら spawn しない。
  it('does not spawn a PTY after disposal wins an in-flight create', async () => {
    const { registry, creating, resume } = pendingCreate('terminal:pending');

    registry.dispose();
    resume();

    await expect(creating).resolves.toEqual({
      error: 'Web terminal registry disposed',
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  // 【補足】生成中のセッションは、terminalId 指定の release でも、所属ワークスペースの一斉解放でも
  // キャンセルされる。`as const` で配列要素をリテラル型 'terminal' | 'workspace' として扱わせている。
  it.each(['terminal', 'workspace'] as const)(
    'cancels in-flight creation when releasing its %s',
    async (scope) => {
      const { registry, creating, resume } = pendingCreate('terminal:pending');

      if (scope === 'terminal') {
        expect(registry.release('terminal:pending')).toBe(true);
      } else {
        registry.releaseWorkspace('/workspace');
      }
      resume();

      await expect(creating).resolves.toEqual({
        error: 'Web terminal creation cancelled',
      });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  // 【補足】ワークスペース A の一斉解放は、別ワークスペース B の生成中セッションには影響しない。
  it('keeps another workspace in-flight when one workspace is released', async () => {
    const a = pendingCreate('terminal:a', '/workspace-a');
    const b = pendingCreate('terminal:b', '/workspace-b', a.registry);

    a.registry.releaseWorkspace('/workspace-a');
    a.resume();
    b.resume();

    await expect(a.creating).resolves.toEqual({
      error: 'Web terminal creation cancelled',
    });
    await expect(b.creating).resolves.toEqual({ terminalId: 'terminal:b' });
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(
      expect.any(String),
      [],
      expect.objectContaining({ cwd: '/workspace-b' }),
    );
  });

  // 【補足】release(terminalId, workspaceCwd) で別ワークスペースを指定しても、他人の端末は解放できない
  // （ワークスペース境界の保護）。
  it('does not let another workspace cancel an in-flight terminal', async () => {
    const { registry, creating, resume } = pendingCreate(
      'terminal:pending',
      '/workspace-a',
    );

    expect(registry.release('terminal:pending', '/workspace-b')).toBe(false);
    resume();

    await expect(creating).resolves.toEqual({
      terminalId: 'terminal:pending',
    });
    expect(spawn).toHaveBeenCalledOnce();
  });

  // 【補足】ワークスペースの一斉解放は、そのワークスペースの端末だけを kill し、終了リスナーには
  // SIGTERM 相当の終了（exitCode 143 = 128 + 15, signal 15）を通知する。
  it('releases only terminals owned by a draining workspace', async () => {
    const registry = new WebTerminalRegistry();
    await create(registry, 'terminal:a', '/workspace-a');
    const killA = kill;
    const exitListener = vi.fn();
    registry.addExitListener('terminal:a', exitListener);
    await create(registry, 'terminal:b', '/workspace-b');

    registry.releaseWorkspace('/workspace-a');

    expect(killA).toHaveBeenCalledOnce();
    expect(exitListener).toHaveBeenCalledWith({ exitCode: 143, signal: 15 });
    expect(registry.readSnapshot('terminal:a')).toBeUndefined();
    expect(registry.readSnapshot('terminal:b')).toBeDefined();
  });

  // 【補足】アイドル回収（IDLE_RECLAIM_MS = 15 分）のテスト。vi.useFakeTimers() で時間を進める。
  //   1. リスナーが 1 つでも残っていれば 15 分経っても回収しない
  //   2. 最後のリスナーが外れてから 15 分以内に再接続すれば回収しない（タイマーはリセット）
  //   3. 最後のリスナーが外れたまま 15 分経てば kill してセッションを消す
  it('reclaims only after the final listener stays detached', async () => {
    vi.useFakeTimers();
    const registry = await start('terminal:idle');
    const detachOne = registry.addOutputListener('terminal:idle', vi.fn());
    const detachTwo = registry.addOutputListener('terminal:idle', vi.fn());

    detachOne?.();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(kill).not.toHaveBeenCalled();

    detachTwo?.();
    await vi.advanceTimersByTimeAsync(14 * 60 * 1000);
    const detachReconnect = registry.addOutputListener(
      'terminal:idle',
      vi.fn(),
    );
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(kill).not.toHaveBeenCalled();

    detachReconnect?.();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(kill).toHaveBeenCalledOnce();
    expect(registry.readSnapshot('terminal:idle')).toBeUndefined();
  });

  // 【補足】解放済みセッションの古い detach 関数が後から呼ばれても、同じ ID で作り直した新しい
  // セッションのアイドル回収タイマーを誤って起動しないことを確認（ID 再利用時の取り違え防止）。
  it('does not let a stale detach reclaim a reused terminal id', async () => {
    vi.useFakeTimers();
    const registry = await start('terminal:reused');
    const detach = registry.addOutputListener('terminal:reused', vi.fn());

    registry.release('terminal:reused');
    detach?.();
    kill.mockClear();
    await create(registry, 'terminal:reused');
    registry.addOutputListener('terminal:reused', vi.fn());
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

    expect(kill).not.toHaveBeenCalled();
    expect(registry.readSnapshot('terminal:reused')).toBeDefined();
  });
});

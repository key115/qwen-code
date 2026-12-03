/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import EventEmitter from 'node:events';
import type { Readable } from 'node:stream';
import { type ChildProcess } from 'node:child_process';
import pkg from '@xterm/headless';
import type {
  ShellAbortReason,
  ShellExecutionConfig,
  ShellExecuteOptions,
  ShellOutputEvent,
  ShellPostPromoteSettleInfo,
} from './shellExecutionService.js';
import {
  getShellAbortReasonKind,
  ShellExecutionService,
} from './shellExecutionService.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';

// 【補足】このファイルの役割: shellExecutionService.ts（シェルコマンドを子プロセスとして起動し、出力の取得・
// デコード・端末描画・中断・バックグラウンド昇格を担う中核サービス）の単体テスト。
// 実際のプロセスは起動せず、PTY（疑似端末 @lydell/node-pty）と child_process の spawn、OS 判定（os.platform）、
// process.kill などをすべてモックし、イベント（onData/onExit や 'data'/'exit'）を手動で発火させて挙動を検証する。
// 主な検証範囲:
// - PTY 実行: 出力のデコード、ヘッドレス端末（@xterm/headless）への描画とスナップショット配信、終了コード
// - child_process 実行（PTY が使えない場合のフォールバック）
// - 中断（AbortSignal）時の kill 手順（Unix はプロセスグループへ SIGTERM→SIGKILL、Windows は taskkill）
// - バックグラウンドへの昇格（promote）と、その後の出力・終了の扱い
// - 子プロセスに渡す環境変数の無害化（内部トークンの除去、Windows の PATH/Path 統合）
// - 出力サイズ上限、文字コード（Windows の chcp / PowerShell の UTF-8 化）など
// 呼び出し元である tools/shell.ts（Shell ツール）の動作の土台になるため、テスト数が多い。

// 【補足】@xterm/headless は CommonJS パッケージなので default import してから Terminal を取り出す。
const { Terminal } = pkg;

// 【補足】以下は vi.mock() のファクトリから参照するモック関数群。vi.mock は import より前に巻き上げられて
// 評価されるため、参照先も vi.hoisted() で先に作っておく必要がある。
const mockGetSystemEncoding = vi.hoisted(() =>
  vi.fn().mockReturnValue('utf-8'),
);
const mockPtySpawn = vi.hoisted(() => vi.fn());
const mockCpSpawn = vi.hoisted(() => vi.fn());
const mockSpawnSync = vi.hoisted(() => vi.fn());
const mockIsBinary = vi.hoisted(() => vi.fn());
const mockPlatform = vi.hoisted(() => vi.fn());
const mockGetPty = vi.hoisted(() => vi.fn());
const mockLoadXtermHeadless = vi.hoisted(() => vi.fn());
const mockSerializeTerminalToObject = vi.hoisted(() => vi.fn());
// 【補足】端末バッファをテキストに直列化する関数の簡易版。各行を文字列化し、折り返し（isWrapped）で
// 続いている行は前の行に連結して 1 行に戻し、末尾の空白・空行を除く。本物（terminalSerializer.ts）の代わりに使う。
const mockSerializeTerminalToText = vi.hoisted(() =>
  vi.fn((terminal: pkg.Terminal): string => {
    const buffer = terminal.buffer.active;
    const lines: string[] = [];

    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      const lineContent = line ? line.translateToString(true) : '';

      if (line?.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += lineContent;
        continue;
      }

      lines.push(lineContent);
    }

    return lines.join('\n').trimEnd();
  }),
);
const mockGetShellConfiguration = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    executable: 'bash',
    argsPrefix: ['-c'],
    shell: 'bash',
  }),
);

// 【補足】モジュール差し替えの一覧。PTY、child_process、バイナリ判定、os（platform とシグナル番号）、
// PTY 実装の選択（getPty）、xterm の読み込み、端末直列化、シェル設定（既定は bash -c）、システム文字コード。
// os.platform をモックすることで、Linux 上でも Windows/macOS の分岐をテストできる。
vi.mock('@lydell/node-pty', () => ({
  spawn: mockPtySpawn,
}));
vi.mock('child_process', () => ({
  spawn: mockCpSpawn,
  spawnSync: mockSpawnSync,
}));
vi.mock('../utils/textUtils.js', () => ({
  isBinary: mockIsBinary,
}));
vi.mock('os', () => ({
  default: {
    platform: mockPlatform,
    constants: {
      signals: {
        SIGTERM: 15,
        SIGKILL: 9,
      },
    },
  },
  platform: mockPlatform,
  constants: {
    signals: {
      SIGTERM: 15,
      SIGKILL: 9,
    },
  },
}));
vi.mock('../utils/getPty.js', () => ({
  getPty: mockGetPty,
}));
vi.mock('../utils/load-xterm-headless.js', () => ({
  loadXtermHeadless: mockLoadXtermHeadless,
}));
vi.mock('../utils/terminalSerializer.js', () => ({
  serializeTerminalToObject: mockSerializeTerminalToObject,
  serializeTerminalToText: mockSerializeTerminalToText,
}));
vi.mock('../utils/shell-utils.js', () => ({
  getShellConfiguration: mockGetShellConfiguration,
}));
vi.mock('../utils/systemEncoding.js', () => ({
  getCachedEncodingForBuffer: vi.fn().mockReturnValue('utf-8'),
  getSystemEncoding: mockGetSystemEncoding,
}));

// 【補足】process.kill を本物のまま呼ぶとテストランナー自身や無関係なプロセスにシグナルを送りかねないため、
// 常に成功（true）を返すスパイに差し替える。シグナル 0（生存確認）にも true を返す＝「プロセスは生きている」が既定。
const mockProcessKill = vi
  .spyOn(process, 'kill')
  .mockImplementation(() => true);

// Production runs taskkill by absolute System32 path (the bare name invites
// PATH/CWD binary planting); SystemRoot is unset off Windows, so derive alike.
//
// 日本語
// 本番コードは taskkill を System32 の絶対パスで実行する（名前だけで呼ぶと、PATH やカレントディレクトリに
// 偽の実行ファイルを置かれる攻撃 binary planting を招くため）。Windows 以外では SystemRoot が未設定なので、
// 本番と同じ方法でパスを導出する。
// 【補足】CAP_NOTICE は出力が上限サイズを超えたときに結果へ付く通知文。HIDDEN_WINDOW はコンソール窓を出さない spawn オプション。
const TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;
const HIDDEN_WINDOW = { windowsHide: true };
const CHCP = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\chcp.com`;
const CAP_NOTICE = 'Output exceeded the maximum captured size';

// taskkill spawn arguments: tree-kill (/t) by default, shell pid only otherwise.
// taskkill の spawn 引数: 既定は子孫プロセスごと終了（/t: ツリー kill）、tree=false ならシェルの pid だけを終了する。
// 【補足】/f は強制終了。expectNoTaskkill は taskkill が一度も起動されていないことを確認するヘルパー。
const taskkill = (pid: number | undefined, tree = true) => [
  TASKKILL,
  tree ? ['/f', '/t', '/pid', String(pid)] : ['/f', '/pid', String(pid)],
  HIDDEN_WINDOW,
];
const expectNoTaskkill = () =>
  expect(mockCpSpawn).not.toHaveBeenCalledWith(
    TASKKILL,
    expect.anything(),
    HIDDEN_WINDOW,
  );

// Runs `run` while the liveness probe process.kill(pid, 0) throws ESRCH (shell
// gone), then restores the alive default: clearAllMocks() keeps impls.
//
// 日本語
// 生存確認 process.kill(pid, 0) が ESRCH（プロセスが存在しない＝シェルは既に終了）を投げる状態で `run` を実行し、
// 終わったら「生存中」の既定動作に戻す。vi.clearAllMocks() は呼び出し履歴を消すだけで mockImplementation は
// 残すため、ここで明示的に戻さないと後続テストに影響する。
const withDeadShell = async (run: () => unknown) => {
  mockProcessKill.mockImplementation((_pid, signal) => {
    if (signal === 0) throw new Error('ESRCH');
    return true;
  });
  try {
    await run();
  } finally {
    mockProcessKill.mockImplementation(() => true);
  }
};

// Shells as [executable, shell, ...argsPrefix].
// シェル設定を [実行ファイル, シェル種別, ...引数の前置部分] の形で表したもの。
// 【補足】useShell() でこれを getShellConfiguration のモック戻り値に設定し、bash / cmd / Git Bash / PowerShell を切り替える。
const BASH_SHELL = ['bash', 'bash', '-c'];
const CMD_SHELL = ['cmd.exe', 'cmd', '/d', '/s', '/c'];
const GIT_BASH_SHELL = ['bash.exe', 'bash', '-c'];
const POWERSHELL_SHELL = [
  'powershell.exe',
  'powershell',
  '-NoProfile',
  '-Command',
];
const useShell = ([executable, shell, ...argsPrefix]: string[]) =>
  mockGetShellConfiguration.mockReturnValue({ executable, argsPrefix, shell });
// PowerShell commands on Windows are prefixed with UTF-8 output encoding.
// Windows の PowerShell コマンドには、出力文字コードを UTF-8 にする設定が先頭に付け足される。
// 【補足】既定のコンソール文字コード（日本語環境なら CP932 等）のままだと出力が文字化けするのを防ぐため。
const PS_COMMAND = 'Test-Path "C:\\Temp\\"';
const PS_UTF8_ARGS = [
  '-NoProfile',
  '-Command',
  `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;${PS_COMMAND}`,
];

// 【補足】「バックグラウンドへ昇格するための中断」を表す中断理由（AbortController.abort(reason) に渡す値）。
// `satisfies` は「この値が ShellAbortReason 型に適合するか」をコンパイル時に検査しつつ、値自体の型は
// 推論されたリテラル型のまま保つ TypeScript の構文（Java には相当するものがない）。
const bg = (shellId: string) =>
  ({ kind: 'background', shellId }) satisfies ShellAbortReason;

// 【補足】テスト共通の端末設定（80x24、ページャ cat、色なし）。下の分割代入は pager を除いた版を作る書き方
// （`_pager` は未使用変数として捨てる。残りが ...shellExecutionConfigWithoutPager に入る）。
// WINDOWS_* は Windows で PATH と Path が両方ある場合の統合結果（重複除去・システム側優先）を検証するための値。
const shellExecutionConfig = {
  terminalWidth: 80,
  terminalHeight: 24,
  pager: 'cat',
  showColor: false,
  disableDynamicLineTrimming: true,
} satisfies ShellExecutionConfig;

const { pager: _pager, ...shellExecutionConfigWithoutPager } =
  shellExecutionConfig;

const WINDOWS_SYSTEM_PATH = 'C:\\Windows\\System32;C:\\Shared\\Tools';
const WINDOWS_USER_PATH = 'C:\\Users\\tester\\bin;C:\\Shared\\Tools';
const EXPECTED_MERGED_WINDOWS_PATH =
  'C:\\Windows\\System32;C:\\Shared\\Tools;C:\\Users\\tester\\bin';

// 【補足】テストごとに process.env の参照を保存し、afterEach で元のオブジェクトに戻す（テストが process.env を
// 丸ごと差し替えても他テストに漏れないようにする）。onOutputEventMock は execute に渡す出力イベントのコールバック。
let originalProcessEnv: NodeJS.ProcessEnv;
let onOutputEventMock: Mock<(event: ShellOutputEvent) => void>;

beforeEach(() => {
  originalProcessEnv = process.env;
});

afterEach(() => {
  process.env = originalProcessEnv;
  vi.unstubAllEnvs();
});

// 【補足】ShellExecutionService.execute() を作業ディレクトリ '/test/dir' で呼ぶ短縮ヘルパー。
// 既定は PTY 使用・新しい（中断されない）AbortSignal・共通設定。戻り値は { pid, result: Promise } 形式のハンドル。
const exec = (
  command: string,
  {
    signal = new AbortController().signal,
    usePty = true,
    config = shellExecutionConfig,
    options,
  }: {
    signal?: AbortSignal;
    usePty?: boolean;
    config?: ShellExecutionConfig;
    options?: ShellExecuteOptions;
  } = {},
) =>
  ShellExecutionService.execute(
    command,
    '/test/dir',
    onOutputEventMock,
    signal,
    usePty,
    config,
    options,
  );

// onData/onExit return a disposable stub, like node-pty's IDisposable: the
// background-promote path calls .dispose() on them to detach its listeners.
//
// 日本語
// onData/onExit は node-pty の IDisposable と同様に、dispose() を持つスタブを返す。
// バックグラウンド昇格（promote）の処理は、これらの dispose() を呼んで自分のリスナーを外す。
// 【補足】makePty() は偽の PTY プロセス（pid 12345）。テストは onData.mock.calls[0][0] に登録された
// コールバックを直接呼んで「PTY からの出力」「PTY の終了」を模擬する（下の ptyData / ptyExit 参照）。
const makePty = () =>
  Object.assign(new EventEmitter(), {
    pid: 12345,
    kill: vi.fn(),
    onData: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    onExit: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    write: vi.fn(),
    resize: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  });

// Like a live Node ChildProcess, exitCode / signalCode are null: the promote
// liveness guard reads them to catch an exit racing the abort handler, and
// `undefined` would look terminal and skip the promote.
//
// 日本語
// 実行中の本物の Node ChildProcess と同様に、exitCode / signalCode は null にしておく。昇格処理の生存確認は
// これらを読んで「中断ハンドラと競合して終了した」ケースを検出するため、`undefined` だと終了済みに見えて
// 昇格がスキップされてしまう。
// 【補足】makeChild() は child_process 経路用の偽プロセス。stdout/stderr は EventEmitter で、'data' を emit して出力を模擬する。
const makeChild = (pid: number, withExitState = true) => {
  const child = new EventEmitter() as EventEmitter & Partial<ChildProcess>;
  child.stdout = new EventEmitter() as Readable;
  child.stderr = new EventEmitter() as Readable;
  child.kill = vi.fn();
  Object.defineProperty(child, 'pid', { value: pid, configurable: true });
  if (withExitState) {
    for (const key of ['exitCode', 'signalCode']) {
      Object.defineProperty(child, key, {
        value: null,
        writable: true,
        configurable: true,
      });
    }
  }
  return child;
};
type MockChild = ReturnType<typeof makeChild>;

// Replace (not mutate in place): this file restores process.env by reference
// in afterEach, so in-place keys would leak to later tests.
//
// 日本語
// process.env はその場で書き換えず、新しいオブジェクトに置き換える。このファイルは afterEach で
// process.env を参照ごと元に戻すので、その場で追加したキーは後続のテストに漏れてしまう。
// 【補足】QWEN_SERVER_TOKEN / QWEN_DAEMON_TOKEN は Qwen Code のサーバー/デーモン内部の秘密トークン、
// GH_TOKEN はユーザーのコマンドが使う第三者サービスの認証情報（こちらは渡してよい）。
const setSecretEnv = () => {
  process.env = {
    ...originalProcessEnv,
    QWEN_SERVER_TOKEN: 'serve-secret',
    QWEN_DAEMON_TOKEN: 'daemon-secret',
    GH_TOKEN: 'gh-abc',
    PATH: '/usr/bin',
  };
};

const expectSanitizedEnv = (spawn: Mock) => {
  const spawnEnv = (spawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
  // Internal daemon secrets must not leak into agent-run commands.
  // 内部デーモンの秘密情報が、エージェントの実行するコマンドに漏れてはならない。
  expect(spawnEnv['QWEN_SERVER_TOKEN']).toBeUndefined();
  expect(spawnEnv['QWEN_DAEMON_TOKEN']).toBeUndefined();
  // Benign vars + third-party credentials user commands rely on are kept.
  // 無害な変数と、ユーザーのコマンドが必要とする第三者の認証情報は残す。
  expect(spawnEnv['PATH']).toContain('/usr/bin');
  expect(spawnEnv['GH_TOKEN']).toBe('gh-abc');
  // The shell tool's own marker is still applied on top.
  // シェルツール自身の目印（QWEN_CODE=1）は、その上で追加される。
  expect(spawnEnv['QWEN_CODE']).toBe('1');
};

// 【補足】出力イベント（onOutputEvent に渡る { type: 'data', chunk, stream? }）を期待値として組み立てる/検証する小ヘルパー群。
// emittedData() は onOutputEventMock の呼び出しのうち data イベントだけを抜き出す。
const dataEvent = (chunk: unknown) => ({ type: 'data', chunk });
const stdoutEvent = (chunk: unknown) => ({
  type: 'data',
  chunk,
  stream: 'stdout',
});
const expectDataEvent = (chunk: unknown) =>
  expect(onOutputEventMock).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'data', chunk }),
  );
const emittedData = () =>
  onOutputEventMock.mock.calls.filter(([event]) => event.type === 'data');

// 【補足】AnsiOutput（端末画面のスナップショット。行ごとに装飾付きテキスト断片 token の配列）の期待値を作る。
// createExpectedAnsiOutput は端末の高さ（24 行）分の行を作り、各行のテキストを正規表現で緩く照合する。
const createAnsiToken = (text: string) => ({
  text,
  bold: false,
  italic: false,
  underline: false,
  dim: false,
  inverse: false,
  fg: '',
  bg: '',
});

const createExpectedAnsiOutput = (text: string | string[]): AnsiOutput => {
  const lines = Array.isArray(text) ? text : text.split('\n');
  return Array.from({ length: shellExecutionConfig.terminalHeight }, (_, i) => [
    {
      ...createAnsiToken(''),
      text: expect.stringMatching((lines[i] || '').trim()),
    },
  ]);
};

// 【補足】Windows では環境変数名の大文字小文字を区別しないため、PATH と Path が両方存在すると子プロセスで
// どちらが使われるか不定になる。両方を設定して、統合された 1 つの PATH になることを検証するための準備。
const setupConflictingPathEnv = () => {
  process.env = {
    ...originalProcessEnv,
    PATH: WINDOWS_SYSTEM_PATH,
    Path: WINDOWS_USER_PATH,
  };
};

const expectNormalizedWindowsPathEnv = (env: NodeJS.ProcessEnv) => {
  expect(env['PATH']).toBe(EXPECTED_MERGED_WINDOWS_PATH);
  expect(env['Path']).toBeUndefined();
};

// 【補足】PTY 経路（既定。usePty=true）のテスト群。beforeEach で毎回モックをリセットし、Linux・PTY 実装あり・
// バイナリ判定なし・本物の xterm（@xterm/headless の Terminal）を使う状態にする。
// 構造化起動（executeLaunch）、正常系、PTY 操作、失敗系、中断/昇格、Windows 固有の後始末、バイナリ出力、
// OS 別の起動引数、画面スナップショット配信の順にネストした describe で検証する。
describe('ShellExecutionService', () => {
  let mockPtyProcess: ReturnType<typeof makePty>;
  let mockPtyNativeKill: Mock;
  let mockConoutWorkerDispose: Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBinary.mockReturnValue(false);
    mockPlatform.mockReturnValue('linux');
    mockGetPty.mockResolvedValue({
      module: { spawn: mockPtySpawn },
      name: 'mock-pty',
    });
    mockLoadXtermHeadless.mockResolvedValue({ Terminal });
    onOutputEventMock = vi.fn();
    mockPtyProcess = makePty();
    // node-pty WindowsPtyAgent internals, driven directly by releaseConPtyHost:
    // ptyProcess.kill() would fork a console-list helper, then TerminateProcess
    // a pid ClosePseudoConsole already freed for reuse (#11303).
    //
    // 日本語
    // node-pty の WindowsPtyAgent の内部構造。releaseConPtyHost（services/conpty-host.ts）がこれを直接操作する。
    // ptyProcess.kill() を使うと、コンソール一覧取得用の補助プロセスを fork した上で、ClosePseudoConsole が
    // 既に解放し再利用されうる pid に TerminateProcess を送ってしまう（#11303）。
    // 【補足】_ptyNative.kill(777, true) と _conoutSocketWorker.dispose() が呼ばれたかで ConPTY の後始末を検証する
    // （expectConPtyReleased 参照）。
    mockPtyNativeKill = vi.fn();
    mockConoutWorkerDispose = vi.fn();
    (mockPtyProcess as unknown as { _agent: Record<string, unknown> })._agent =
      {
        _pty: 777,
        _useConptyDll: true,
        _ptyNative: { kill: mockPtyNativeKill },
        _conoutSocketWorker: { dispose: mockConoutWorkerDispose },
      };
    mockPtySpawn.mockReturnValue(mockPtyProcess);
  });

  // 【補足】PTY 用の操作ヘルパー群:
  // - ptyData: onData に登録されたリスナーへ出力チャンクを渡す（PTY からの出力を模擬）
  // - ptyExit: onExit に登録されたリスナーを呼ぶ（PTY の終了を模擬）
  // - disposableOf: onData/onExit の戻り値（dispose を持つオブジェクト）を取り出す
  // - groupKill: Unix でプロセスグループ全体（負の pid）へ送る kill の引数
  const ptyData = (...chunks: Array<string | Buffer>) =>
    chunks.forEach((chunk) => mockPtyProcess.onData.mock.calls[0][0](chunk));
  const ptyExit = (exit: object = { exitCode: 0, signal: null }) =>
    mockPtyProcess.onExit.mock.calls[0][0](exit);
  // Drives the most recently registered (post-promote) exit listener.
  // 最後に登録された（昇格後の）終了リスナーを呼び出す。
  const postPromoteExit = (exit: object = { exitCode: 0, signal: undefined }) =>
    mockPtyProcess.onExit.mock.calls.at(-1)![0](exit);
  const disposableOf = (register: Mock) =>
    register.mock.results[0].value as { dispose: Mock };
  const ptyTaskkill = (tree = true) => taskkill(mockPtyProcess.pid, tree);
  const groupKill = (signal: string) => [-mockPtyProcess.pid, signal];
  const expectConPtyReleased = () => {
    expect(mockPtyNativeKill).toHaveBeenCalledWith(777, true);
    expect(mockConoutWorkerDispose).toHaveBeenCalled();
  };

  // Start a PTY execution, let spawn settle, drive it, and await the result.
  // PTY 実行を開始し、spawn が落ち着くのを待ってから操作し、結果を待つ。
  // 【補足】process.nextTick を 1 回待つのは、execute 内部の非同期初期化（getPty や xterm の読み込み、
  // onData/onExit の登録）が終わってからイベントを流すため。simulation には AbortController が渡されるので、
  // 中断のテストもこのヘルパーで書ける。
  const simulateExecution = async (
    command: string,
    simulation: (ac: AbortController) => void | Promise<void>,
    config: ShellExecutionConfig = shellExecutionConfig,
    options: ShellExecuteOptions = {},
  ) => {
    const abortController = new AbortController();
    const handle = await exec(command, {
      signal: abortController.signal,
      config,
      options,
    });
    await new Promise((resolve) => process.nextTick(resolve));
    await simulation(abortController);
    const result = await handle.result;
    return { result, handle, abortController };
  };
  // Feed output chunks, then exit cleanly.
  // 出力チャンクを流し込み、その後正常終了させる。
  const runPty = (
    command: string,
    chunks: Array<string | Buffer> = [],
    config?: ShellExecutionConfig,
  ) =>
    simulateExecution(
      command,
      () => {
        ptyData(...chunks);
        ptyExit();
      },
      config,
    );
  // Run `echo hi` to a clean exit.
  // `echo hi` を正常終了まで実行する。
  const runEchoHi = async () => {
    const { result } = await runPty('echo hi');
    expect(result.exitCode).toBe(0);
    return result;
  };
  // Cancel, let the killed PTY exit with code 1, and check the aborted flag.
  // 中断し、kill された PTY を終了コード 1 で終了させ、aborted フラグが立つことを確認する。
  const cancelPty = async (command = 'sleep 10', reason?: ShellAbortReason) => {
    const { result } = await simulateExecution(command, (ac) => {
      ac.abort(reason);
      ptyExit({ exitCode: 1, signal: null });
    });
    expect(result.aborted).toBe(true);
    return result;
  };
  // Background-promote and check it took. No onExit: the child is still alive,
  // so the result must come from the abort handler's own immediate resolve.
  //
  // 日本語
  // バックグラウンドへ昇格させ、昇格が成立したことを確認する。onExit は呼ばない（子プロセスはまだ生きている）ので、
  // 結果は中断ハンドラ自身が即座に resolve したものでなければならない。
  // 【補足】昇格（promote）とは、実行中のコマンドを止めずに「フォアグラウンドの待機」だけを終わらせ、
  // 以後はバックグラウンドシェル（shellId で識別）として動かし続けること。result.promoted が true になる。
  const promotePty = async (
    command: string,
    shellId: string,
    options?: ShellExecuteOptions,
  ) => {
    const { result } = await simulateExecution(
      command,
      (ac) => ac.abort(bg(shellId)),
      shellExecutionConfig,
      options,
    );
    expect(result.promoted).toBe(true);
    return result;
  };

  // 【補足】executeLaunch()（シェルを介さず、実行ファイルと引数配列を直接指定して起動する API。
  // tools/autofix-pr.ts などから使われる）用のヘルパー群。
  // - launch(): 起動指定の雛形。引数に空白・クォート・$( ) や * を含め、シェル解釈されずにそのまま渡ることを検証する
  // - pipe(): child_process 経路用の偽プロセス（stdin.end をスパイ）を作り、spawn の戻り値に設定する
  // - launchWith(): executeLaunch を呼ぶ短縮形
  const launch = () => ({
    executable: '/trusted/program',
    args: ['two words', "quote'", '$(touch nope); *', ''],
    cwd: '/workspace',
    env: { ONLY: 'explicit', TERM: 'xterm-256color', PWD: '/workspace' },
  });
  const pipe = () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 56789,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
      exitCode: null,
      signalCode: null,
    });
    mockCpSpawn.mockReturnValue(child);
    return child;
  };
  const launchWith = (
    input: Parameters<typeof ShellExecutionService.executeLaunch>[0],
    pty: boolean,
    config: ShellExecutionConfig = shellExecutionConfig,
    options?: ShellExecuteOptions,
    signal = new AbortController().signal,
  ) =>
    ShellExecutionService.executeLaunch(
      input,
      onOutputEventMock,
      signal,
      pty,
      config,
      options,
    );

  // 【補足】PTY 経路で子プロセスに渡す環境変数から Qwen 内部の秘密トークンが除かれることの検証（#6601）。
  describe('child environment sanitization (#6601)', () => {
    it('strips Qwen-internal daemon secrets from the pty child env while keeping user vars and third-party credentials', async () => {
      setSecretEnv();
      await runPty('echo hi');
      expectSanitizedEnv(mockPtySpawn);
    });
  });

  // 【補足】executeLaunch()（構造化起動）のテスト群。シェル文字列ではなく argv 配列と環境変数を厳密に指定するので、
  // 「指定どおりに渡る」「勝手に補完しない」「再実行しない」ことが重要。
  describe('structured launch', () => {
    // 【補足】PTY あり/なしの両方で、argv と env が加工されずにそのまま spawn に渡り、シェル設定
    // （getShellConfiguration）が一切参照されない＝シェルを経由しないことを確認する。
    it.each([false, true])(
      'passes literal argv and exact env with PTY=%s',
      async (pty) => {
        const child = pipe();
        const input = launch();
        const handle = await launchWith(input, pty);
        expect(pty ? mockPtySpawn : mockCpSpawn).toHaveBeenCalledWith(
          input.executable,
          input.args,
          expect.objectContaining({ cwd: input.cwd, env: input.env }),
        );
        expect(mockGetShellConfiguration).not.toHaveBeenCalled();
        if (pty) ptyExit({ exitCode: 0 });
        else {
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        }
        expect((await handle.result).exitCode).toBe(0);
      },
    );

    // 【補足】PTY の初期化は非同期（await を挟む）なので、呼び出し直後に呼び出し側が入力オブジェクトを書き換えても、
    // 呼び出し時点の内容で起動されること（同期的にコピー＝スナップショットを取っていること）を確認する。
    it('snapshots argv and env before asynchronous PTY initialization', async () => {
      const input = launch();
      const pending = launchWith(input, true);
      input.args[0] = 'mutated';
      input.env.ONLY = 'mutated';
      input.executable = '/changed';
      const handle = await pending;
      expect(mockPtySpawn).toHaveBeenCalledWith(
        '/trusted/program',
        launch().args,
        expect.objectContaining({ env: launch().env }),
      );
      ptyExit({ exitCode: 0 });
      await handle.result;
    });

    // 【補足】PTY 実装が無い（getPty が undefined）場合や PTY の spawn 自体が例外の場合は、child_process に
    // フォールバックする。その際も同じ argv/env で、ちょうど 1 回だけ起動されることを確認する。
    it.each(['missing', 'spawn'])(
      'preserves the launch on PTY %s fallback',
      async (mode) => {
        const child = pipe();
        if (mode === 'missing') mockGetPty.mockResolvedValueOnce(undefined);
        else
          mockPtySpawn.mockImplementationOnce(() => {
            throw new Error('posix_spawnp failed');
          });
        const input = launch();
        const handle = await launchWith(input, true);
        expect(mockCpSpawn).toHaveBeenCalledExactlyOnceWith(
          input.executable,
          input.args,
          expect.objectContaining({ env: input.env }),
        );
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
        await handle.result;
      },
    );

    // 【補足】PTY の spawn には成功したが、その後の初期化（onData 登録）で失敗した場合は、プロセスが既に
    // 動き出しているかもしれないので child_process で再実行してはいけない（二重実行の防止）。
    // 代わりにプロセスグループを SIGKILL し、端末を 1 回だけ破棄し、管理中 PTY 一覧（activePtys）からも外す。
    // `ShellExecutionService['activePtys']` はブラケット記法で private な静的フィールドにアクセスするテスト用の書き方。
    it('never replays a launch after PTY initialization fails after spawn', async () => {
      const activeBefore = ShellExecutionService['activePtys'].size;
      const disposeSpy = vi.spyOn(Terminal.prototype, 'dispose');
      mockPtyProcess.onData.mockImplementationOnce(() => {
        throw new Error('posix_spawnp failed after spawn');
      });
      const handle = await launchWith(launch(), true);
      await expect(handle.result).rejects.toThrow('after spawn');
      expect(mockCpSpawn).not.toHaveBeenCalled();
      expect(mockProcessKill).toHaveBeenCalledWith(...groupKill('SIGKILL'));
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(ShellExecutionService['activePtys'].size).toBe(activeBefore);
    });

    // 【補足】stdin にデータを渡す場合は stdio をすべて 'pipe' にし、データを書いて stdin を閉じる（end）。
    // 子プロセスが入力を読まずに終了すると EPIPE が出るが、終了コードが得られていればそれを正としてエラー扱いしない。
    it('ends stdin without reporting an early-close error when the exit status is known', async () => {
      const child = pipe();
      const input = { ...launch(), stdin: Buffer.from('request') };
      const handle = await launchWith(input, false);
      expect(child.stdin.end).toHaveBeenCalledWith(Buffer.from('request'));
      expect(mockCpSpawn.mock.calls[0][2].stdio).toEqual([
        'pipe',
        'pipe',
        'pipe',
      ]);
      const error = Object.assign(new Error('closed'), { code: 'EPIPE' });
      child.stdin.emit('error', error);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      const result = await handle.result;
      // The exit status is authoritative: a transport EPIPE (stdin closed
      // early) must not fill the error slot that downstream gates read as a
      // receipt-confirmation veto or evidence-retention trigger (PR #12067).
      //
      // 日本語
      // 終了ステータスが正となる: 通信路の EPIPE（stdin が早く閉じられた）で error 欄を埋めてはならない。
      // 後続の判定処理はこの欄を「受領確認の拒否」や「証拠保全のきっかけ」として読むため（PR #12067）。
      expect(result.exitCode).toBe(0);
      expect(result.error).toBeNull();
      expect(mockCpSpawn).toHaveBeenCalledTimes(1);
    });

    // 【補足】inheritStdin: true なら stdin は親プロセスのものをそのまま引き継ぎ（'inherit'）、パイプを作らない。
    it('inherits stdin without creating a JavaScript pipe', async () => {
      const child = pipe();
      const handle = await launchWith(
        { ...launch(), inheritStdin: true },
        false,
      );
      expect(mockCpSpawn.mock.calls[0][2].stdio).toEqual([
        'inherit',
        'pipe',
        'pipe',
      ]);
      expect(child.stdin.end).not.toHaveBeenCalled();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      await handle.result;
    });

    // 【補足】逆に終了コードもシグナルも得られなかった（null, null）場合は、手がかりが stdin のエラーしかないので
    // それを result.error として報告する。再実行はしない。
    it('surfaces a stdin error only when the process leaves no exit information', async () => {
      const child = pipe();
      const input = { ...launch(), stdin: Buffer.from('request') };
      const handle = await launchWith(input, false);
      const error = Object.assign(new Error('closed'), { code: 'EPIPE' });
      child.stdin.emit('error', error);
      child.emit('exit', null, null);
      child.emit('close', null, null);
      expect((await handle.result).error).toBe(error);
      expect(mockCpSpawn).toHaveBeenCalledTimes(1);
    });

    it('snapshots caller-owned stdin bytes before the asynchronous write', async () => {
      const child = pipe();
      const input = { ...launch(), stdin: Buffer.from('request') };
      const pending = launchWith(input, false);
      // Mutate the caller-owned buffer before the write: the service must
      // have copied it synchronously at snapshot time (PR #12067 review).
      // 書き込み前に呼び出し側所有のバッファを書き換える: サービスはスナップショット時点で
      // 同期的にコピーしているはずである（PR #12067 のレビュー指摘）。
      input.stdin.fill(0);
      const handle = await pending;
      expect(child.stdin.end).toHaveBeenCalledWith(Buffer.from('request'));
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      await handle.result;
    });

    // 【補足】不正な起動指定は spawn 前に例外にする: PTY では stdin 指定や inheritStdin を使えない（パイプ実行が必要）、
    // stdin と inheritStdin の同時指定、相対パスの実行ファイル（PATH 探索による乗っ取りを防ぐため絶対パス必須）、
    // '=' を含む不正な環境変数名。
    it('rejects PTY stdin and invalid launch paths before spawning', async () => {
      for (const [input, pty, message] of [
        [{ ...launch(), stdin: '' }, true, 'pipe'],
        [{ ...launch(), inheritStdin: true }, true, 'pipe'],
        [{ ...launch(), stdin: 'input', inheritStdin: true }, false, 'both'],
        [{ ...launch(), executable: 'relative' }, false, 'absolute'],
        [{ ...launch(), env: { 'BAD=KEY': 'x' } }, false, 'Invalid'],
      ] as const) {
        await expect(launchWith(input, pty, {})).rejects.toThrow(message);
      }
      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });

    // 【補足】PTY 起動では本来 TERM や PWD が暗黙に設定されるが、構造化起動では「env は厳密に指定どおり」が契約。
    // そのため env に TERM=xterm-256color と PWD=cwd が明示されていなければ、勝手に足さずに例外にする。
    it.each<Record<string, string>>([
      {},
      { TERM: 'vt100' },
      { TERM: 'vt100', PWD: '/wrong' },
    ])('rejects implicit PTY environment additions: %j', async (env) => {
      await expect(launchWith({ ...launch(), env }, true, {})).rejects.toThrow(
        /TERM|PWD/,
      );
      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });

    // 【補足】xterm の読み込み中に中断が来て読み込みも失敗した場合、child_process へのフォールバック起動をせず、
    // aborted として終わること（キャンセルしたのに別経路で実行されてしまう事故の防止）。
    it('does not fall back if cancellation arrives during terminal loading', async () => {
      const controller = new AbortController();
      mockLoadXtermHeadless.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('load failed');
      });
      const handle = await launchWith(
        launch(),
        true,
        {},
        undefined,
        controller.signal,
      );
      expect((await handle.result).aborted).toBe(true);
      expect(mockCpSpawn).not.toHaveBeenCalled();
      expect(mockPtySpawn).not.toHaveBeenCalled();
    });
  });

  // 【補足】PTY 経路の正常系テスト群（出力取得、後始末、ANSI 除去、文字コード、出力上限など）。
  describe('Successful Execution', () => {
    // 【補足】基本形: 'bash -c <コマンド>' で PTY 起動され、結果に終了コード・出力・pid が入り、
    // 途中経過として端末画面のスナップショット（AnsiOutput）が data イベントで通知される。
    it('should execute a command and capture output', async () => {
      const { result, handle } = await runPty('ls -l', ['file1.txt\n']);

      expect(mockPtySpawn).toHaveBeenCalledWith(
        'bash',
        ['-c', 'ls -l'],
        expect.any(Object),
      );
      expect(result.exitCode).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.error).toBeNull();
      expect(result.aborted).toBe(false);
      expect(result.output.trim()).toBe('file1.txt');
      expect(handle.pid).toBe(12345);

      expect(onOutputEventMock).toHaveBeenCalledWith(
        dataEvent(createExpectedAnsiOutput('file1.txt')),
      );
    });

    // 【補足】node-pty は正常終了時に signal: 0 を返すことがある。シグナル終了ではないので null に揃える。
    it('normalizes node-pty clean-exit signal 0 to null', async () => {
      const { result } = await simulateExecution('echo clean', () =>
        ptyExit({ exitCode: 0, signal: 0 }),
      );

      expect(result.exitCode).toBe(0);
      expect(result.signal).toBeNull();
    });

    // 【補足】正常終了時のリソース解放: onData/onExit のリスナー解除、'error' リスナーの除去、
    // 端末 2 つ（表示用・最終結果の再生用）の dispose。解放漏れはメモリリークやイベントの誤配信につながる。
    it('disposes PTY terminal resources on natural exit', async () => {
      const terminalDisposeSpy = vi.spyOn(Terminal.prototype, 'dispose');
      const removeListenerSpy = vi.spyOn(mockPtyProcess, 'removeListener');

      const { result } = await runPty('ls -l', ['file1.txt\n']);

      expect(result.exitCode).toBe(0);
      expect(disposableOf(mockPtyProcess.onData).dispose).toHaveBeenCalled();
      expect(disposableOf(mockPtyProcess.onExit).dispose).toHaveBeenCalled();
      expect(removeListenerSpy).toHaveBeenCalledWith(
        'error',
        expect.any(Function),
      );
      // One terminal is used for live PTY rendering, another for final replay.
      // 端末は 2 つ使う: 1 つは実行中の PTY 表示用、もう 1 つは最終結果を作るための再生（replay）用。
      expect(terminalDisposeSpy).toHaveBeenCalledTimes(2);

      terminalDisposeSpy.mockRestore();
    });

    // 【補足】最終結果の描画（serializeTerminalToText）が例外を投げても、リソースは解放され、
    // 結果 Promise は（出力空で）resolve すること。ここで reject や未解放が起きるとツール呼び出しがハングする。
    it('disposes PTY resources and resolves when final render throws', async () => {
      const terminalDisposeSpy = vi.spyOn(Terminal.prototype, 'dispose');
      mockSerializeTerminalToText.mockImplementationOnce(() => {
        throw new Error('final render failed');
      });

      const { result } = await runPty('render-fails-on-exit', [], {
        ...shellExecutionConfig,
        disableDynamicLineTrimming: false,
      });

      expect(result.exitCode).toBe(0);
      expect(result.output).toBe('');
      expect(disposableOf(mockPtyProcess.onData).dispose).toHaveBeenCalled();
      expect(disposableOf(mockPtyProcess.onExit).dispose).toHaveBeenCalled();
      // One terminal is used for live PTY rendering, another for final replay.
      // 端末は 2 つ使う: 1 つは実行中の PTY 表示用、もう 1 つは最終結果を作るための再生（replay）用。
      expect(terminalDisposeSpy).toHaveBeenCalledTimes(2);

      terminalDisposeSpy.mockRestore();
    });

    // 【補足】色付けなどの ANSI エスケープシーケンス（\u001b[31m 等）は、LLM に返す出力から取り除かれる。
    it('should strip ANSI codes from output', async () => {
      const { result } = await runPty('ls --color=auto', [
        'a\u001b[31mred\u001b[0mword',
      ]);

      expect(result.output.trim()).toBe('aredword');
      expectDataEvent(createExpectedAnsiOutput('aredword'));
    });

    // 【補足】壊れたエスケープシーケンスを受けたとき、xterm のパーサーが console.error に出す 'Parsing error' を
    // 抑止し（ユーザーの画面を汚さないため）、後続の正常な出力は取得できることを確認する。
    it('suppresses parser diagnostics for malformed PTY output', async () => {
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      try {
        const { result } = await runPty('malformed-output', [
          '\u001b\xb0',
          'recovered',
        ]);

        expect(
          consoleErrorSpy.mock.calls.some((args) =>
            args.some((arg) => String(arg).includes('Parsing error')),
          ),
        ).toBe(false);
        expect(result.output).toContain('recovered');
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    // 【補足】マルチバイト文字（「你」「好」）が別々のチャンクで届いても正しく連結・デコードされること。
    it('should correctly decode multi-byte characters split across chunks', async () => {
      const { result } = await runPty('echo "你好"', ['你', '好']);
      expect(result.output.trim()).toBe('你好');
    });

    // 【補足】出力の保持上限（maxBufferedOutputBytes=10）を超えた場合、先頭 10 バイトだけを保持し、
    // outputCaptureLimitExceeded=true と上限超過の通知文（CAP_NOTICE）を結果に付ける。巨大出力でメモリを使い切らないため。
    it('bounds buffered PTY output before building the final string', async () => {
      const { result } = await runPty('large-output', ['12345678', 'abcdefg'], {
        ...shellExecutionConfig,
        maxBufferedOutputBytes: 10,
      });

      expect(result.outputCaptureLimitExceeded).toBe(true);
      expect(result.rawOutput.length).toBe(10);
      expect(result.output).toContain('12345678ab');
      expect(result.output).toContain(CAP_NOTICE);
      expect(result.output).not.toContain('cdefg');
    });

    // 【補足】端末の再生（replay）による最終出力作成が失敗した場合は生の出力にフォールバックするが、
    // そのフォールバック経路でも上限（10 バイト）と通知文が守られることを確認する。
    it('keeps PTY replay fallback bounded after the capture limit is exceeded', async () => {
      mockSerializeTerminalToText.mockImplementationOnce(() => {
        throw new Error('replay failed');
      });

      const { result } = await runPty(
        'large-output-replay-fallback',
        ['12345678', 'abcdefg'],
        { ...shellExecutionConfig, maxBufferedOutputBytes: 10 },
      );

      expect(result.outputCaptureLimitExceeded).toBe(true);
      expect(result.rawOutput.toString()).toBe('12345678ab');
      expect(result.output).toContain('12345678ab');
      expect(result.output).toContain(CAP_NOTICE);
      expect(result.output).not.toContain('cdefg');
    });

    // 【補足】境界値: 出力がちょうど上限（10 バイト）なら「超過」ではないので通知文を付けない（off-by-one の防止）。
    it('does not add a capture-limit notice at the exact PTY buffer boundary', async () => {
      const { result } = await runPty('exact-output', ['1234567890'], {
        ...shellExecutionConfig,
        maxBufferedOutputBytes: 10,
      });

      expect(result.outputCaptureLimitExceeded).toBe(false);
      expect(result.rawOutput.length).toBe(10);
      expect(result.output).toBe('1234567890');
      expect(result.output).not.toContain(CAP_NOTICE);
    });

    // 【補足】出力が無いコマンドでも、空の画面スナップショットが 1 回は通知されること（UI が表示を更新できるように）。
    it('should handle commands with no output', async () => {
      await runPty('touch file');

      expect(onOutputEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          chunk: createExpectedAnsiOutput(''),
        }),
      );
    });

    // 【補足】ハンドルの pid に PTY プロセスの pid が入ること。【推測】テスト名の onPid は旧 API 名の名残。
    it('should call onPid with the process id', async () => {
      const handle = await exec('ls -l');
      ptyExit();
      await handle.result;
      expect(handle.pid).toBe(12345);
    });

    // 【補足】xterm への書き込み（Terminal.write）は非同期で、出力が速いと処理が溜まる（backlog）。
    // write を 10ms 遅らせる偽実装にして 500 行を一気に流し、プロセス終了後でも全 500 行が欠けずに
    // 最終出力に入ること（終了時に書き込み完了を待っていること）を、偽タイマーで時間を進めて確認する。
    it('should preserve full raw output when terminal writes are backlogged', async () => {
      vi.useFakeTimers();
      const originalWrite = Terminal.prototype.write;
      const delayedWrite = vi
        .spyOn(Terminal.prototype, 'write')
        .mockImplementation(function (
          this: pkg.Terminal,
          data: string | Uint8Array,
          callback?: () => void,
        ) {
          setTimeout(() => {
            originalWrite.call(this, data, callback);
          }, 10);
        });

      try {
        const handle = await exec('fast-output');
        for (let i = 1; i <= 500; i++) {
          ptyData(`Line ${String(i).padStart(4, '0')}\n`);
        }

        const resultPromise = handle.result;
        ptyExit();

        await vi.advanceTimersByTimeAsync(250);
        const result = await resultPromise;

        const lines = result.output.split('\n');
        expect(lines).toHaveLength(500);
        expect(lines[0]).toBe('Line 0001');
        expect(lines[499]).toBe('Line 0500');
      } finally {
        delayedWrite.mockRestore();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    });

    // 【補足】\r（行頭復帰）で同じ行を上書きする進捗表示は、端末上の最終的な見た目（100% の行だけ）として
    // 出力に残ること。生データのままだと途中経過が全部 LLM に渡りトークンを浪費する。
    it('should collapse carriage-return progress updates in final output', async () => {
      const { result } = await runPty('progress-output', [
        'Compressing objects: 14% (1/7)\r',
        'Compressing objects: 28% (2/7)\r',
        'Compressing objects: 42% (3/7)\r',
        'Compressing objects: 100% (7/7), done.\n',
      ]);

      expect(result.output).toBe('Compressing objects: 100% (7/7), done.');
    });

    // 【補足】幅 8 の狭い端末では長い行が画面上で折り返される（ソフトラップ）が、最終出力には
    // 本物の改行として残さず、元の 1 行に戻すこと。
    it('should not persist narrow terminal soft wraps as transcript newlines', async () => {
      const { result } = await runPty(
        'narrow-output',
        ['abcdefghijklmnopqrstuvwxyz\nshort\n'],
        { ...shellExecutionConfig, terminalWidth: 8, terminalHeight: 4 },
      );

      expect(result.output).toBe('abcdefghijklmnopqrstuvwxyz\nshort');
    });
  });

  // 【補足】実行中の PTY への操作（入力の書き込み、リサイズ、スクロール）と PTY のエラー処理のテスト群。
  // これらの静的メソッドは CLI の UI（AppContainer.tsx や ShellInputPrompt.tsx）から pid 指定で呼ばれる。
  // beforeEach で activePtys.get をスパイし、どの pid でも偽の PTY と偽のヘッドレス端末を返すようにしている。
  describe('pty interaction', () => {
    const headless = () => ({
      resize: vi.fn(),
      scrollLines: vi.fn(),
      buffer: { active: { viewportY: 0 } },
    });
    let mockHeadlessTerminal: ReturnType<typeof headless>;
    const resize = () =>
      ShellExecutionService.resizePty(mockPtyProcess.pid, 100, 40);
    // Emit a line, run `action` mid-execution, then exit cleanly.
    // 1 行出力し、実行の途中で `action` を実行してから、正常終了させる。
    const midRun = (action: () => void) =>
      simulateExecution('ls -l', () => {
        ptyData('file1.txt\n');
        action();
        ptyExit();
      });

    beforeEach(() => {
      mockHeadlessTerminal = headless();
      vi.spyOn(ShellExecutionService['activePtys'], 'get').mockReturnValue({
        ptyProcess: mockPtyProcess,
        headlessTerminal: mockHeadlessTerminal,
      } as never);
    });

    // 【補足】writeToPty でユーザー入力が PTY に書き込まれ、画面の再描画（出力イベント）が起きること。
    it('should write to the pty and trigger a render', async () => {
      vi.useFakeTimers();
      try {
        const handle = await exec('interactive-app');

        ShellExecutionService.writeToPty(handle.pid!, 'input');
        ptyExit();

        await vi.runAllTimersAsync();
        await handle.result;

        expect(mockPtyProcess.write).toHaveBeenCalledWith('input');
        expect(onOutputEventMock).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】resizePty は PTY と内部のヘッドレス端末の両方のサイズを変える（片方だけだと描画がずれる）。
    it('should resize the pty and the headless terminal', async () => {
      await midRun(resize);

      expect(mockPtyProcess.resize).toHaveBeenCalledWith(100, 40);
      expect(mockHeadlessTerminal.resize).toHaveBeenCalledWith(100, 40);
    });

    // 【補足】プロセス終了時に PTY の読み取りで EIO が出るのは Linux の正常な挙動なので無視する。
    it('should ignore expected PTY read EIO errors on process exit', async () => {
      const { result } = await simulateExecution('ls -l', () => {
        const eioError = Object.assign(new Error('read EIO'), { code: 'EIO' });
        mockPtyProcess.emit('error', eioError);
        ptyExit();
      });

      expect(result.exitCode).toBe(0);
    });

    // 【補足】一方、想定外のエラー（EPIPE 等）は握りつぶさずに再スローする（バグを隠さないため）。
    it('should throw unexpected PTY errors from error event', async () => {
      await simulateExecution('ls -l', () => {
        const unexpectedError = Object.assign(
          new Error('unexpected pty error'),
          { code: 'EPIPE' },
        );
        expect(() => mockPtyProcess.emit('error', unexpectedError)).toThrow(
          'unexpected pty error',
        );
        ptyExit();
      });
    });

    // 【補足】qwen-bun-pty（Bun ランタイム用の PTY 実装）は書き込み量の上限に達すると、自分でプロセスツリーを kill し
    // QWEN_PTY_WRITE_LIMIT エラーを出す（onExit は来ない）。このとき例外を投げず、上限までの出力・通知文・
    // そのエラーを持つ失敗結果にまとめ、終了コードやシグナルを捏造しない（null のまま）ことを確認する。
    it('converges a qwen-bun-pty resource-limit error into a failed result with no fabricated exit code', async () => {
      const limitError = Object.assign(new Error('resource limit reached'), {
        code: 'QWEN_PTY_WRITE_LIMIT',
      });
      const { result } = await simulateExecution(
        'yes | head -c 100000000',
        () => {
          ptyData('1234567890discarded');
          // The qwen-bun-pty backend has already killed the tree and closed
          // the fd when it emits this; no onExit follows.
          // qwen-bun-pty バックエンドはこのエラーを出す時点で既にプロセスツリーを kill し、fd も閉じている。
          // この後に onExit は来ない。
          expect(() => mockPtyProcess.emit('error', limitError)).not.toThrow();
        },
        { ...shellExecutionConfig, maxBufferedOutputBytes: 10 },
      );

      expect(result.outputCaptureLimitExceeded).toBe(true);
      expect(result.rawOutput.toString()).toBe('1234567890');
      expect(result.output).toContain(CAP_NOTICE);
      expect(result.error).toBe(limitError);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.aborted).toBe(false);
    });

    // 【補足】出力の受け手（onOutputEvent）がバイナリ検出イベントで例外を投げた後でも、上限エラーによる失敗結果が
    // 正しく確定すること。上限エラーの後に onExit が来ても、終了コードは採用せず null のまま。
    it('settles a limit failure after an output consumer rejects', async () => {
      mockIsBinary.mockReturnValueOnce(true);
      onOutputEventMock.mockImplementation((event) => {
        if (event.type === 'binary_detected') throw new Error('consumer boom');
      });
      const error = Object.assign(new Error('resource limit reached'), {
        code: 'QWEN_PTY_WRITE_LIMIT',
      });
      const { result } = await simulateExecution('echo binary', async () => {
        ptyData(Buffer.from([0, 1, 2]));
        await new Promise<void>((resolve) => setImmediate(resolve));
        mockPtyProcess.emit('error', error);
        ptyExit({ exitCode: 7, signal: 0 });
      });
      expect(result.error).toBe(error);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
    });

    // 【補足】同時 PTY 数の上限（QWEN_PTY_ACTIVE_LIMIT）で spawn 前に拒否された場合は、child_process に
    // フォールバックせず、executionMethod: 'none'（何も起動していない）の失敗結果を返す。
    it('reports pre-spawn capacity refusal without fallback or a native exit', async () => {
      const error = Object.assign(new Error('capacity reached'), {
        code: 'QWEN_PTY_ACTIVE_LIMIT',
      });
      mockPtySpawn.mockImplementationOnce(() => {
        throw error;
      });
      const { result } = await simulateExecution('never-run', () => {});
      expect(result.error).toBe(error);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.executionMethod).toBe('none');
      expect(mockCpSpawn).not.toHaveBeenCalled();
    });

    // 【補足】次の 2 件: 終了直前の PTY をリサイズしたときの競合エラー（EBADF や「既に終了した pty」）は、
    // エラーコードがなくメッセージだけでも判別して無視する（UI のリサイズでクラッシュしないため）。
    it('should ignore ioctl EBADF message-only resize race errors', async () => {
      mockPtyProcess.resize.mockImplementationOnce(() => {
        throw new Error('ioctl(2) failed, EBADF');
      });

      await midRun(() => expect(resize).not.toThrow());
    });

    it('should ignore exited-pty message-only resize race errors', async () => {
      mockPtyProcess.resize.mockImplementationOnce(() => {
        throw new Error('Cannot resize a pty that has already exited');
      });

      await midRun(() => expect(resize).not.toThrow());
    });

    // 【補足】scrollPty はヘッドレス端末の表示位置をスクロールする（PTY 自体には何も送らない）。
    it('should scroll the headless terminal', async () => {
      await midRun(() =>
        ShellExecutionService.scrollPty(mockPtyProcess.pid, 10),
      );

      expect(mockHeadlessTerminal.scrollLines).toHaveBeenCalledWith(10);
    });
  });

  // 【補足】PTY 経路の失敗系: 非 0 終了コード、シグナル終了、spawn 時の例外。
  // コマンドの失敗（終了コード 127 など）は result.error ではなく exitCode で表す点に注意。
  describe('Failed Execution', () => {
    it('should capture a non-zero exit code', async () => {
      const { result } = await simulateExecution('a-bad-command', () => {
        ptyData('command not found');
        ptyExit({ exitCode: 127, signal: null });
      });

      expect(result.exitCode).toBe(127);
      expect(result.output.trim()).toBe('command not found');
      expect(result.error).toBeNull();
    });

    it('should capture a termination signal', async () => {
      const { result } = await simulateExecution('long-process', () =>
        ptyExit({ exitCode: 0, signal: 15 }),
      );

      expect(result.exitCode).toBe(0);
      expect(result.signal).toBe(15);
    });

    // 【補足】PTY が使えず（getPty が null）child_process の spawn も同期的に例外を投げた場合、例外を外に出さず
    // error 付き・終了コード 1・pid なしの結果として返す。
    it('should handle a synchronous spawn error', async () => {
      mockGetPty.mockImplementation(() => null);

      mockCpSpawn.mockImplementation(() => {
        throw new Error('Simulated PTY spawn error');
      });

      const handle = await exec('any-command', { config: {} });
      const result = await handle.result;

      expect(result.error).toBeInstanceOf(Error);
      expect(result.error?.message).toContain('Simulated PTY spawn error');
      expect(result.exitCode).toBe(1);
      expect(result.output).toBe('');
      expect(handle.pid).toBeUndefined();
    });
  });

  // 【補足】PTY 経路の中断テスト群。中断理由（signal.reason）で挙動が分かれる:
  // - 理由なし / { kind: 'cancel' }: プロセスグループに SIGTERM（必要なら後で SIGKILL）を送り、aborted: true
  // - { kind: 'background', shellId }: kill せずにバックグラウンドへ昇格（promoted: true）
  // 昇格後の出力・終了・エラーを呼び出し側に引き渡す postPromote コールバック（PR-2.5）の検証も含む。
  describe('Aborting Commands', () => {
    it('should abort a running process and set the aborted flag', async () => {
      // cancelPty checks the aborted flag (the process kill is mocked).
      // cancelPty が aborted フラグを確認する（プロセスの kill はモック済み）。
      await cancelPty();
    });

    it('resumes a flow-control-paused pty before signalling its group', async () => {
      // XOFF can leave the master unread, and macOS finishes the exit of a
      // child killed with output undrained only once it is read again.
      // XOFF（フロー制御による一時停止）でマスター側が読まれないまま残ることがあり、macOS では、出力を
      // 読み切らないまま kill された子プロセスは、再び読み出されて初めて終了処理を完了する。
      // 【補足】そのため SIGTERM を送る前に resume()（一時停止の解除）を 1 回呼ぶこと、その呼び出し順序
      // （invocationCallOrder で比較）を確認している。
      await cancelPty();

      expect(mockPtyProcess.resume).toHaveBeenCalledTimes(1);
      const sigterm = mockProcessKill.mock.calls.findIndex(
        ([pid, signal]) => pid === -mockPtyProcess.pid && signal === 'SIGTERM',
      );
      expect(sigterm).toBeGreaterThanOrEqual(0);
      expect(mockPtyProcess.resume.mock.invocationCallOrder[0]).toBeLessThan(
        mockProcessKill.mock.invocationCallOrder[sigterm]!,
      );
    });

    it('signal.reason = { kind: "cancel" } still tree-kills (same as default)', async () => {
      const result = await cancelPty('sleep 10', { kind: 'cancel' });

      expect(result.promoted).toBeUndefined();
      // Default kill (group SIGTERM): 'cancel' is not routed as background.
      // 既定の kill（プロセスグループへ SIGTERM）: 'cancel' はバックグラウンド扱いにならない。
      expect(mockProcessKill).toHaveBeenCalledWith(...groupKill('SIGTERM'));
    });

    it('signal.reason = { kind: "background" } skips kill and resolves with promoted: true (and aborted: false per design question 7)', async () => {
      const terminalDisposeSpy = vi.spyOn(Terminal.prototype, 'dispose');
      const result = await promotePty('tail -f /tmp/never.log', 'bg_test123');

      // `aborted: false` despite signal.aborted is intentional (#3831 design
      // question 7): it means "emit cancel/timeout copy?"; promoted is neither.
      // signal.aborted が true なのに `aborted: false` とするのは意図的（#3831 の設計課題 7）。
      // aborted は「キャンセル/タイムアウトの文言を出すか」を意味し、昇格はそのどちらでもないため。
      expect(result.aborted).toBe(false);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.error).toBeNull();
      expect(result.pid).toBe(mockPtyProcess.pid);
      // No kill (PTY kill() or group process.kill): the caller owns the child.
      // kill しない（PTY の kill() もグループへの process.kill も）: 子プロセスの所有権は呼び出し側に移る。
      expect(mockPtyProcess.kill).not.toHaveBeenCalled();
      expect(mockProcessKill).not.toHaveBeenCalledWith(...groupKill('SIGTERM'));
      expect(mockProcessKill).not.toHaveBeenCalledWith(...groupKill('SIGKILL'));
      expect(terminalDisposeSpy).toHaveBeenCalled();

      terminalDisposeSpy.mockRestore();
    });

    // 【補足】昇格時点の出力をまとめる端末再生が失敗しても、デコード済みの生出力全体（line-0〜line-249）に
    // フォールバックして結果に含めること。
    it('background-promote replay failure falls back to full decoded raw output', async () => {
      const terminalDisposeSpy = vi.spyOn(Terminal.prototype, 'dispose');
      mockSerializeTerminalToText.mockImplementationOnce(() => {
        throw new Error('replay failed');
      });
      const output = Array.from(
        { length: 250 },
        (_, index) => `line-${index}`,
      ).join('\n');

      const { result } = await simulateExecution(
        'long-running-output',
        (ac) => {
          ptyData(output);
          ac.abort(bg('bg_replay_fallback'));
        },
      );

      expect(result.promoted).toBe(true);
      expect(result.output).toContain('line-0');
      expect(result.output).toContain('line-249');
      // One terminal is used for replay, another for the promoted snapshot.
      // 端末は 2 つ使う: 1 つは再生用、もう 1 つは昇格時のスナップショット用。
      expect(terminalDisposeSpy).toHaveBeenCalledTimes(2);

      terminalDisposeSpy.mockRestore();
    });

    it('post-promotion: PTY data is no longer routed to onOutputEvent (handoff boundary)', async () => {
      // Ownership contract: after promote, still-running PTY data must NOT
      // reach the foreground onOutputEvent (dataDisposable.dispose() stops it).
      // PTY handleOutput is async (`processingChain`), so a sync expect right
      // after emit-then-abort passes without exercising `listenersDetached`;
      // awaiting handle.result lets the abort handler's drain settle the chain.
      //
      // 日本語
      // 所有権の契約: 昇格後は、まだ動いている PTY の出力をフォアグラウンドの onOutputEvent に届けてはならない
      // （dataDisposable.dispose() で止める）。PTY の handleOutput は非同期（`processingChain` で直列化）なので、
      // 出力→中断の直後に同期的に expect しても `listenersDetached` を通らずに合格してしまう。
      // handle.result を await すれば、中断ハンドラの後処理（drain）が処理チェーンを完了させる。
      const { result } = await simulateExecution(
        'tail -f /tmp/never.log',
        (ac) => {
          ptyData('pre-promote-data\n');
          ac.abort(bg('bg_test123'));
        },
      );
      expect(result.promoted).toBe(true);
      // The pre-promote chain item ran AFTER the sync abort set
      // `listenersDetached`, so its emit was suppressed too: 0 pins both halves
      // (>= 1 without the guard).
      // 昇格前に積まれた処理チェーンの項目は、同期的な中断が `listenersDetached` を立てた「後」に実行されたので、
      // その通知も抑止された: 0 件であることで両方の経路を固定できる（ガードがなければ 1 件以上になる）。
      const eventCountAfterSettle = onOutputEventMock.mock.calls.length;
      expect(eventCountAfterSettle).toBe(0);
      // The mock disposable is a no-op, so re-invoking the data callback hits
      // the `listenersDetached` guard, the real backstop against post-promote
      // leaks. Then let any queued chain items settle.
      // モックの disposable は何もしないので、データコールバックを再度呼ぶと `listenersDetached` ガードに当たる。
      // これが昇格後の漏れを防ぐ本当の最後の砦。その後、キューに残ったチェーン項目を完了させる（setImmediate で 2 回待つ）。
      ptyData('post-promote-data\n');
      await new Promise((res) => setImmediate(res));
      await new Promise((res) => setImmediate(res));
      expect(onOutputEventMock.mock.calls.length).toBe(eventCountAfterSettle);

      expect(disposableOf(mockPtyProcess.onData).dispose).toHaveBeenCalled();
      expect(disposableOf(mockPtyProcess.onExit).dispose).toHaveBeenCalled();
    });

    it('PR-2.5: post-promote bytes route to postPromote.onData when callback provided', async () => {
      // Opt-in: with `postPromote.onData`, post-promote PTY bytes reach the
      // caller (PR-2 detached all listeners; PR-2.5 re-attaches a forwarder).
      // オプトイン: `postPromote.onData` を渡すと、昇格後の PTY 出力が呼び出し側に届く
      // （PR-2 では全リスナーを外していたが、PR-2.5 で転送用リスナーを付け直すようになった）。
      // 【補足】これにより、バックグラウンドシェルの出力をログファイル等に書き続けられる。
      const onDataCalls: ShellOutputEvent[] = [];
      await promotePty('tail -f /tmp/never.log', 'bg_pr25_data', {
        postPromote: { onData: (event) => onDataCalls.push(event) },
      });
      // The foreground listener is disposed; PR-2.5 registers a second one.
      // フォアグラウンドのリスナーは破棄され、PR-2.5 が 2 つ目のリスナーを登録する。
      const onDataRegistrations = mockPtyProcess.onData.mock.calls;
      expect(onDataRegistrations.length).toBeGreaterThanOrEqual(2);
      onDataRegistrations.at(-1)![0]('post-promote-byte-stream');
      expect(onDataCalls).toEqual([
        { type: 'data', chunk: 'post-promote-byte-stream' },
      ]);
    });

    it('PR-2.5: postPromote.onSettle fires on natural child exit after promote', async () => {
      // A child exiting AFTER promote fires onSettle exactly once with its exit
      // info (PR-2 detached the exit listener; PR-2.5 re-attaches on opt-in).
      // 昇格「後」に子プロセスが終了すると、その終了情報で onSettle がちょうど 1 回呼ばれる
      // （PR-2 では終了リスナーを外していたが、PR-2.5 でオプトイン時に付け直す）。
      const settleCalls: ShellPostPromoteSettleInfo[] = [];
      await promotePty('long-running-command', 'bg_pr25_settle', {
        postPromote: { onSettle: (info) => settleCalls.push(info) },
      });
      // Natural completion with node-pty's raw clean-exit signal metadata.
      // node-pty が正常終了時にそのまま返すシグナル情報（signal: 0）付きで、自然終了させる（null に正規化されるはず）。
      expect(mockPtyProcess.onExit.mock.calls.length).toBeGreaterThanOrEqual(2);
      postPromoteExit({ exitCode: 0, signal: 0 });
      expect(settleCalls).toHaveLength(1);
      expect(settleCalls[0].exitCode).toBe(0);
      expect(settleCalls[0].signal).toBeNull();
      expect(settleCalls[0].error).toBeUndefined();
      expect(typeof settleCalls[0].endTime).toBe('number');
    });

    it('PR-2.5 wave-2 (C2): unexpected post-promote PTY error routes to onSettle as failure (does NOT crash the CLI)', async () => {
      // Promote removes the foreground PTY error handler; before wave-2 nothing
      // replaced it and an unhandled `error` took Node down. Unexpected errors
      // now settle with `error`; read-exit errors (EIO / EAGAIN) are filtered.
      //
      // 日本語
      // 昇格するとフォアグラウンド用の PTY エラーハンドラが外れる。wave-2 以前はそれに代わるものがなく、
      // 未処理の `error` イベントで Node プロセスごと落ちていた。現在は想定外のエラーを `error` 付きで
      // settle し、終了時の読み取りエラー（EIO / EAGAIN）は除外する。
      const settleCalls: ShellPostPromoteSettleInfo[] = [];
      await promotePty('long-running-with-error', 'bg_pr25_pty_err', {
        postPromote: { onSettle: (info) => settleCalls.push(info) },
      });

      // 1. Expected EIO is FILTERED; the upcoming onExit carries the status.
      // 1. 想定内の EIO は除外される。終了ステータスはこの後に来る onExit が運ぶ。
      mockPtyProcess.emit(
        'error',
        Object.assign(new Error('read EIO'), { code: 'EIO' }),
      );
      expect(settleCalls).toHaveLength(0);

      // 2. An UNEXPECTED error (EPIPE) settles as a failure without throwing.
      // 2. 想定外のエラー（EPIPE）は例外を投げずに、失敗として settle される。
      const unexpectedErr = Object.assign(new Error('disk gone'), {
        code: 'EPIPE',
      });
      expect(() => mockPtyProcess.emit('error', unexpectedErr)).not.toThrow();
      expect(settleCalls).toHaveLength(1);
      expect(settleCalls[0].error).toBe(unexpectedErr);
      expect(settleCalls[0].exitCode).toBeNull();
      expect(settleCalls[0].signal).toBeNull();
      expect(typeof settleCalls[0].endTime).toBe('number');

      // 3. A later onExit must NOT settle again: the registry's complete/fail
      // transitions are not idempotent across status types.
      // 3. その後に onExit が来ても再度 settle してはならない: 登録簿（registry）の complete/fail の
      //    状態遷移は、種類の異なるステータス間では冪等ではない（失敗→完了のように上書きされてしまう）ため。
      postPromoteExit();
      expect(settleCalls).toHaveLength(1);
    });

    it('PR-2.5 wave-3 (T6): post-promote IDisposables and error listener are released on settle (no GC roots dangling)', async () => {
      // A dead promoted PTY can linger while the caller's `cancelChild`
      // finalizes, its listener closures pinning `onPostData`, `onPostSettle`,
      // `promoteArtifacts`. The onData / onExit IDisposables AND the 'error'
      // listener are released when `firePostSettle` fires, whichever path.
      //
      // 日本語
      // 終了済みの昇格 PTY は、呼び出し側の `cancelChild` が後処理を終えるまで残ることがあり、その間リスナーの
      // クロージャが `onPostData`・`onPostSettle`・`promoteArtifacts` を参照し続けて GC されない。
      // そこで、どの経路であれ `firePostSettle` が発火した時点で onData / onExit の IDisposable と
      // 'error' リスナーを解放する。
      const removeListenerSpy = vi.spyOn(mockPtyProcess, 'removeListener');
      const settleCalls: ShellPostPromoteSettleInfo[] = [];
      await promotePty('long-running-disposable', 'bg_pr25_dispose', {
        postPromote: {
          onData: () => {},
          onSettle: (info) => settleCalls.push(info),
        },
      });

      // The mock shares ONE disposable per onData / onExit between foreground
      // and post-promote handles: clear promote-time disposal first.
      // このモックは onData / onExit ごとに 1 つの disposable をフォアグラウンド用と昇格後用で共有している:
      // そのため、まず昇格時に行われた dispose の記録を消しておく。
      const sharedDataDisposable = disposableOf(mockPtyProcess.onData);
      const sharedExitDisposable = disposableOf(mockPtyProcess.onExit);
      sharedDataDisposable.dispose.mockClear();
      sharedExitDisposable.dispose.mockClear();
      removeListenerSpy.mockClear();

      // onExit -> firePostSettle -> disposePostPromoteListeners.
      // onExit → firePostSettle → disposePostPromoteListeners の順に呼ばれる。
      postPromoteExit();

      expect(settleCalls).toHaveLength(1);
      // BOTH disposables released; the 'error' listener via `removeListener`.
      // 両方の disposable が解放され、'error' リスナーは `removeListener` で外される。
      expect(sharedDataDisposable.dispose).toHaveBeenCalledTimes(1);
      expect(sharedExitDisposable.dispose).toHaveBeenCalledTimes(1);
      const errorRemoves = removeListenerSpy.mock.calls.filter(
        (args: unknown[]) => args[0] === 'error',
      );
      expect(errorRemoves.length).toBeGreaterThanOrEqual(1);

      // Re-driving onExit neither re-settles (latched) nor double-disposes
      // (the slots are nulled after first disposal).
      // onExit をもう一度呼んでも、再 settle（ラッチ済み）も二重 dispose（初回解放後に参照を null にしている）も起きない。
      postPromoteExit();
      expect(settleCalls).toHaveLength(1);
      expect(sharedDataDisposable.dispose).toHaveBeenCalledTimes(1);
      expect(sharedExitDisposable.dispose).toHaveBeenCalledTimes(1);

      removeListenerSpy.mockRestore();
    });

    it('PR-2.5: onData-only PTY caller has post-promote error + exit listeners (no crash, listeners disposed on exit)', async () => {
      const dataChunks: ShellOutputEvent[] = [];
      await promotePty('tail -f /dev/null', 'bg_pty_ondata_only', {
        postPromote: { onData: (event) => dataChunks.push(event) },
      });

      // The error listener exists without onSettle (else the emit throws).
      // onSettle が無くても error リスナーは存在する（無ければ emit が例外を投げる）。
      expect(() =>
        mockPtyProcess.emit('error', new Error('post-promote pty err')),
      ).not.toThrow();

      // onExit too, so natural exit cleans up data + error listeners, no crash.
      // onExit リスナーもあるので、自然終了時に data と error のリスナーが片付けられ、クラッシュしない。
      expect(mockPtyProcess.onExit.mock.calls.length).toBeGreaterThanOrEqual(2);
      postPromoteExit({ exitCode: 0 });
    });

    it('PR-2.5 backwards compat: without postPromote, no data listener is re-attached and no caller callback fires', async () => {
      // PR-2 contract, caller-visible half: without `postPromote` no data
      // listener is re-attached and no unprovided callback fires. The settle
      // listener IS attached, the only path left to release a promoted shell's
      // conout worker (#11303; see 'releases the conout worker when a promote
      // passed no postPromote handlers'); without onSettle it forwards nothing.
      //
      // 日本語
      // PR-2 の契約のうち呼び出し側から見える部分: `postPromote` が無ければ data リスナーは付け直されず、
      // 渡されていないコールバックが呼ばれることもない。ただし settle 用リスナーは付く。これは昇格したシェルの
      // conout ワーカーを解放する唯一の経路だからである（#11303。'releases the conout worker when a promote
      // passed no postPromote handlers' のテスト参照）。onSettle が無ければ何も転送しない。
      const onDataCalls: ShellOutputEvent[] = [];
      const onSettleCalls: ShellPostPromoteSettleInfo[] = [];
      await promotePty('no-post-promote-handlers', 'bg_pr25_compat');
      // Only the disposed foreground onData: re-attach needs `onData`.
      // onData の登録は破棄済みのフォアグラウンド用の 1 つだけ: 付け直しには `onData` の指定が必要。
      expect(mockPtyProcess.onData.mock.calls.length).toBe(1);
      // TWO onExit: the disposed foreground one plus the settle/release one.
      // onExit は 2 つ: 破棄済みのフォアグラウンド用と、settle/解放用。
      expect(mockPtyProcess.onExit.mock.calls.length).toBe(2);
      expect(onDataCalls).toHaveLength(0);
      expect(onSettleCalls).toHaveLength(0);
    });

    it('post-exit race: PTY background-promote refuses if process.kill(pid, 0) reports the pid is gone', async () => {
      // node-pty delivers exit async after SIGCHLD, so the PTY may be gone
      // before our onExit runs; promoting would then drop that listener, miss
      // the real exit status and report `promoted: true` for a dead PTY. The
      // guard probes process.kill(pid, 0) and falls through on ESRCH.
      //
      // 日本語
      // node-pty は SIGCHLD の後に非同期で終了を通知するため、こちらの onExit が動く前に PTY が既に消えている
      // ことがある。その状態で昇格すると onExit リスナーを外してしまい、本当の終了ステータスを取り逃して、
      // 死んだ PTY に `promoted: true` を報告してしまう。そこでガードが process.kill(pid, 0) で生存確認し、
      // ESRCH（存在しない）なら昇格せず通常の終了処理に進む。
      mockProcessKill.mockImplementationOnce((pid, signal) => {
        // Fail only the liveness probe; later kills (cleanup()) succeed.
        // 生存確認だけを失敗させる。その後の kill（cleanup()）は成功する。
        if (signal === 0) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        return true;
      });
      const { result } = await simulateExecution('fast-and-cancelled', (ac) => {
        ac.abort(bg('bg_test123'));
        // The pending onExit resolves via the normal exit path.
        // 保留中の onExit は通常の終了経路で resolve する。
        ptyExit({ exitCode: 0, signal: undefined });
      });

      // The normal exit shape, not the promoted one.
      // 昇格の形ではなく、通常終了の形の結果になる。
      expect(result.promoted).toBeUndefined();
      expect(result.exitCode).toBe(0);
      // Our listeners stayed registered: the abort handler did NOT pre-dispose
      // dataDisposable and lose the exit info.
      // リスナーは登録されたまま: 中断ハンドラが dataDisposable を先に破棄して終了情報を失うことはなかった。
      // 【補足】`void 式` は戻り値を使わないことを明示する書き方（未使用式の lint 警告を避ける）。
      void disposableOf(mockPtyProcess.onData); // referenced for future expansion （将来の拡張用に参照している）
    });

    it("post-promotion: ptyProcess error listener is removed via 'removeListener', NOT 'off' (regression guard for @lydell/node-pty)", async () => {
      // @lydell/node-pty's IPty only has `removeListener` (`.off` throws); the
      // EventEmitter mock accepts both, so a move to `.off()` fails silently.
      // @lydell/node-pty の IPty には `removeListener` しかない（`.off` は例外になる）。EventEmitter のモックは
      // 両方を受け付けるので、実装を `.off()` に変えてもテストでは気付けない。そのため明示的に検査する。
      const removeListenerSpy = vi.spyOn(mockPtyProcess, 'removeListener');
      const offSpy = vi.spyOn(mockPtyProcess, 'off');

      await promotePty('tail -f /tmp/never.log', 'bg_test123');

      expect(removeListenerSpy).toHaveBeenCalledWith(
        'error',
        expect.any(Function),
      );
      const offErrorCalls = offSpy.mock.calls.filter(
        ([event]) => event === 'error',
      );
      expect(offErrorCalls).toEqual([]);
    });

    it('post-promotion: PTY exit does NOT re-resolve the result (already resolved with promoted)', async () => {
      // A later child exit must not reshape the `promoted: true` result: our
      // exit disposable is disposed, and a Promise resolves only once anyway.
      // 後から子プロセスが終了しても `promoted: true` の結果を書き換えてはならない: 終了用の disposable は
      // 破棄済みであり、そもそも Promise は 1 回しか resolve しない。
      const result = await promotePty('tail -f /tmp/never.log', 'bg_test123');

      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
    });
  });

  // Windows tests default to win32. windowsKillPid attaches an 'error' listener
  // to the taskkill child, so cpSpawn must return an emitter (the top-level
  // beforeEach leaves it undefined). PTY cancel taskkills synchronously: a
  // clean spawnSync exit keeps the result-inspecting logging quiet.
  //
  // 日本語
  // Windows 用テストは win32 を前提にする。windowsKillPid は taskkill の子プロセスに 'error' リスナーを
  // 付けるので、cpSpawn は EventEmitter を返さなければならない（トップレベルの beforeEach では undefined のまま）。
  // PTY の中断は同期的に taskkill する: spawnSync が正常終了（status 0）を返せば、結果を調べるログ出力は静かなままになる。
  const stubWin32Taskkill = () => {
    mockPlatform.mockReturnValue('win32');
    mockCpSpawn.mockReturnValue(new EventEmitter());
    mockSpawnSync.mockReturnValue({ status: 0 });
  };

  // 【補足】Windows でのプロセス後始末（#5873）のテスト群。os.platform を 'win32' にモックし、
  // taskkill（spawnSync=同期 / cpSpawn=非同期）の呼び出し方を検証する。要点:
  // - 中断（cancel）: ツリーごと kill（/t）。ConPTY を閉じる前に同期で行う
  // - 正常終了: シェルがまだ生きていればシェル pid のみ kill（/t なし。意図的に切り離した子は残す）
  // - シェルが既に死んでいれば何もしない（pid 再利用による誤 kill の防止）
  // - taskkill は必ず System32 の絶対パスで呼ぶ（binary planting 対策）
  describe('Windows process cleanup (#5873)', () => {
    // Under ConPTY, ptyProcess.kill() leaves the pwsh tree (microsoft/node-pty
    // #333), so PTY paths reap pwsh via taskkill (tree on cancel, shell pid
    // only on normal completion) lest idle pwsh processes pile up until OOM.
    //
    // 日本語
    // ConPTY（Windows の疑似コンソール）では ptyProcess.kill() を呼んでも pwsh のプロセスツリーが残る
    // （microsoft/node-pty #333）。そのため PTY 経路では taskkill で pwsh を回収する（中断時はツリーごと、
    // 正常終了時はシェルの pid だけ）。そうしないと、待機中の pwsh が溜まり続けてメモリ不足（OOM）になる。
    beforeEach(stubWin32Taskkill);

    // Register the PTY as active, run the process-exit cleanup, unregister.
    // PTY を実行中として登録し、プロセス終了時の後始末（cleanup()）を実行してから、登録を外す。
    // 【補足】ShellExecutionService.cleanup() は CLI 終了時に残っている子プロセスを全て片付ける静的メソッド。
    const exitCleanup = () => {
      const pid = mockPtyProcess.pid;
      ShellExecutionService['activePtys'].set(pid, {
        ptyProcess: mockPtyProcess,
        headlessTerminal: { dispose: vi.fn() },
      } as never);
      ShellExecutionService.cleanup();
      ShellExecutionService['activePtys'].delete(pid);
      return pid;
    };

    it('cancel on win32 tree-kills via taskkill, with a ptyProcess.kill fallback', async () => {
      await cancelPty();

      // Cancel tree-kills (/t) SYNCHRONOUSLY (spawnSync).
      // 中断時はツリーごと（/t）の kill を「同期的に」（spawnSync で）行う。
      expect(mockSpawnSync).toHaveBeenCalledWith(...ptyTaskkill());
      // The async finalizer reap ALSO tree-kills on cancel, asserted positively
      // so dropping it or forcing cancelKillDispatched=false fails here...
      // 非同期の終了処理（finalizer）による回収も中断時はツリーごと kill する。これを肯定形で検証するので、
      // 回収を削除したり cancelKillDispatched=false に固定したりすると、ここで失敗する……
      expect(mockCpSpawn).toHaveBeenCalledWith(...ptyTaskkill());
      // ...never downgrading to a shell-only kill that strands the descendants.
      // ……子孫プロセスを取り残す「シェルだけの kill」に格下げされることは決してない。
      expect(mockCpSpawn).not.toHaveBeenCalledWith(...ptyTaskkill(false));
      // ptyProcess.kill() still runs, so a taskkill that cannot launch still
      // tears down the ConPTY host and onExit fires (no hang).
      // ptyProcess.kill() も実行されるので、taskkill が起動できなくても ConPTY ホストは破棄され、
      // onExit が発火する（ハングしない）。
      expect(mockPtyProcess.kill).toHaveBeenCalled();
      // The race fix (#5873): the sync taskkill enumerates/kills the tree
      // BEFORE ptyProcess.kill() fires ClosePseudoConsole.
      // 競合の修正（#5873）: 同期 taskkill は、ptyProcess.kill() が ClosePseudoConsole を呼ぶ「前に」
      // プロセスツリーを列挙して kill する（【推測】後だと ConPTY 配下のツリーを正しく辿れなくなるため）。
      expect(mockSpawnSync.mock.invocationCallOrder[0]).toBeLessThan(
        mockPtyProcess.kill.mock.invocationCallOrder[0],
      );
    });

    it('normal completion on win32 reaps a still-alive pty by shell pid only (no /t)', async () => {
      // Default liveness mock: node-pty reported exit but pwsh is still alive.
      // 既定の生存確認モック: node-pty は終了を報告したが、pwsh はまだ生きている状態。

      await runEchoHi();

      // Shell pid only (no /t), so a child the command detached on purpose
      // (e.g. Start-Process) survives. See #5873.
      // シェルの pid だけを kill する（/t なし）。コマンドが意図的に切り離した子プロセス
      // （例: Start-Process で起動したもの）は生き残る。#5873 参照。
      expect(mockCpSpawn).toHaveBeenCalledWith(...ptyTaskkill(false));
      expect(mockCpSpawn).not.toHaveBeenCalledWith(...ptyTaskkill());
    });

    it('normal completion on win32 swallows a taskkill launch error (no crash)', async () => {
      // windowsKillPid's no-op 'error' listener keeps a failed taskkill launch
      // (an async 'error' event, not a throw) from crashing the CLI. See #5873.
      // windowsKillPid が付ける何もしない 'error' リスナーにより、taskkill の起動失敗（例外ではなく
      // 非同期の 'error' イベント）で CLI がクラッシュするのを防ぐ。#5873 参照。
      const taskkillProc = new EventEmitter();
      mockCpSpawn.mockReturnValue(taskkillProc);

      await runEchoHi();

      // Without the finalizer reap's listener this emit re-raises (the crash).
      // 終了処理の回収が付けるリスナーが無いと、この emit で例外が再送出される（＝クラッシュ）。
      expect(() =>
        taskkillProc.emit('error', new Error('spawn taskkill ENOENT')),
      ).not.toThrow();
    });

    it('normal completion on win32 does NOT taskkill when the pty already exited', async () => {
      // The liveness probe throws (process gone), so the reap is skipped: it
      // could kill a reused pid.
      // 生存確認が例外を投げる（プロセスは既に無い）ので回収はスキップされる: 実行すると、
      // 別のプロセスに再利用された pid を kill してしまう恐れがある。
      await withDeadShell(async () => {
        await runEchoHi();

        expectNoTaskkill();
      });
    });

    it('normal completion on non-win32 never taskkills', async () => {
      mockPlatform.mockReturnValue('linux');
      await runEchoHi();

      expectNoTaskkill();
    });

    it('exit cleanup on win32 tree-kills via taskkill and tears down the host', () => {
      mockSpawnSync.mockReturnValue({ error: undefined });

      const pid = exitCleanup();

      expect(mockSpawnSync).toHaveBeenCalledWith(...taskkill(pid));
      // The ConPTY host is torn down unconditionally, alongside the tree-kill.
      // ツリー kill と並行して、ConPTY ホストは無条件に破棄される。
      expect(mockPtyProcess.kill).toHaveBeenCalled();
    });

    it('exit cleanup on win32 still tears down the host when taskkill exits non-zero', () => {
      // taskkill launched but failed (access denied, or pid gone): an undefined
      // result.error must not count as success and skip the host teardown.
      // taskkill は起動したが失敗した（アクセス拒否や pid 消滅）: result.error が undefined だからといって
      // 成功扱いにしてホストの破棄を省略してはならない。
      mockSpawnSync.mockReturnValue({ status: 1, error: undefined });

      exitCleanup();

      expect(mockPtyProcess.kill).toHaveBeenCalled();
    });

    it('cancel on win32 still resolves when ptyProcess.kill throws', async () => {
      // performCancelKill's host-teardown fallback is wrapped in try/catch: a
      // throwing kill (pty already gone) must not break the cancel. See #5873.
      // performCancelKill のホスト破棄フォールバックは try/catch で囲まれている: kill が例外を投げても
      // （pty が既に無い）、中断処理を壊してはならない。#5873 参照。
      mockPtyProcess.kill.mockImplementation(() => {
        throw new Error('pty already gone');
      });

      await cancelPty();

      expect(mockPtyProcess.kill).toHaveBeenCalled();
    });

    it('cancel on win32 with an already-dead shell skips the finalizer reap', async () => {
      // The common healthy-ConPTY cancel: performCancelKill already killed the
      // shell, so the finalizer's liveness check fails (ESRCH). See #5873.
      // ConPTY が正常な場合の一般的な中断: performCancelKill が既にシェルを kill しているので、
      // 終了処理の生存確認は失敗する（ESRCH）。#5873 参照。
      await withDeadShell(async () => {
        await cancelPty();

        // The sync tree-kill still runs, but no async finalizer taskkill.
        // 同期のツリー kill は実行されるが、非同期の終了処理による taskkill は行われない。
        expect(mockSpawnSync).toHaveBeenCalledWith(...ptyTaskkill());
        expectNoTaskkill();
      });
    });

    it('exit cleanup falls back to ptyProcess.kill when taskkill spawnSync throws', () => {
      // killPty must swallow a sync spawnSync throw (arg/setup failure) and
      // still tear down the host. See #5873.
      // killPty は spawnSync の同期例外（引数・準備の失敗）を握りつぶし、それでもホストを破棄しなければならない。#5873 参照。
      mockSpawnSync.mockImplementationOnce(() => {
        throw new Error('spawnSync EACCES');
      });

      exitCleanup();

      expect(mockPtyProcess.kill).toHaveBeenCalled();
    });

    it('exit cleanup tree-kills child_process children via the absolute taskkill', () => {
      const childPid = 54321;
      ShellExecutionService['activeChildProcesses'].add(childPid);

      ShellExecutionService.cleanup();
      ShellExecutionService['activeChildProcesses'].delete(childPid);

      // The bare 'taskkill' name reopens the binary-planting hole. #5873.
      // 'taskkill' という名前だけで呼ぶと、偽バイナリを置かれる穴（binary planting）が再び開いてしまう。#5873。
      expect(mockSpawnSync).toHaveBeenCalledWith(...taskkill(childPid));
    });

    it('win32 taskkill is invoked by absolute System32 path, not the bare name', async () => {
      await runPty('echo hi');

      // Never the bare 'taskkill': spawn resolves it through PATH/CWD, where a
      // planted taskkill.exe/.bat could hijack it. See #5873.
      // 名前だけの 'taskkill' は決して使わない: spawn は PATH やカレントディレクトリから探すので、
      // 置かれた偽の taskkill.exe/.bat に乗っ取られうる。#5873 参照。
      const cmd = mockCpSpawn.mock.calls.find((c) =>
        /taskkill/i.test(String(c[0])),
      )?.[0];
      expect(cmd).toBe(TASKKILL);
      expect(cmd).toMatch(/^[A-Za-z]:\\.*\\System32\\taskkill\.exe$/i);
      expect(cmd).not.toBe('taskkill');
    });

    it('a late abort after a normal exit does NOT tree-kill (no cancel retro-flag)', async () => {
      const { result } = await simulateExecution('echo hi', (ac) => {
        // A normal exit FIRST, then an unrelated abort in the finalize window:
        // performCancelKill never ran, so the reap stays shell-pid-only and
        // detached children survive.
        // 先に正常終了し、その後の終了処理の合間に無関係な中断が来る: performCancelKill は一度も
        // 動いていないので、回収はシェル pid のみのままで、切り離された子プロセスは生き残る。
        ptyExit();
        ac.abort();
      });

      expect(result.exitCode).toBe(0);
      expect(mockCpSpawn).toHaveBeenCalledWith(...ptyTaskkill(false));
      expect(mockCpSpawn).not.toHaveBeenCalledWith(...ptyTaskkill());
    });

    it('win32 promoted shell reaps its lingering pwsh on natural exit (shell-pid-only)', async () => {
      const settleCalls: ShellPostPromoteSettleInfo[] = [];

      await promotePty('long-running-command', 'bg_5873_reap', {
        postPromote: { onSettle: (info) => settleCalls.push(info) },
      });

      // Natural exit reaps the lingering ConPTY shell by pid only (detached
      // children survive); only the foreground finalizer used to reap, so
      // backgrounded shells leaked pwsh. See #5873.
      // 自然終了すると、残った ConPTY のシェルを pid のみで回収する（切り離された子は残る）。以前は
      // フォアグラウンドの終了処理だけが回収していたので、バックグラウンド化したシェルは pwsh を漏らしていた。#5873 参照。
      postPromoteExit();

      expect(settleCalls).toHaveLength(1);
      expect(mockCpSpawn).toHaveBeenCalledWith(...ptyTaskkill(false));
      expect(mockCpSpawn).not.toHaveBeenCalledWith(...ptyTaskkill());
    });

    it('win32 promoted shell reaps on natural exit even with onData only (no onSettle)', async () => {
      // onData only: the reap must fire BEFORE firePostSettle's
      // `!postPromote?.onSettle` early return. See #5873.
      // onData のみ指定: 回収は firePostSettle の `!postPromote?.onSettle` による早期 return より「前」に
      // 実行されなければならない。#5873 参照。
      await promotePty('long-running-command', 'bg_5873_ondata', {
        postPromote: { onData: () => {} },
      });

      postPromoteExit();

      expect(mockCpSpawn).toHaveBeenCalledWith(...ptyTaskkill(false));
      // The ConPTY release (#11303) sits above that early return too; below it,
      // every onData-only backgrounded command leaks its conout worker. The
      // real native kill no-ops after a natural exit (see releaseConPtyHost).
      // ConPTY の解放（#11303）もその早期 return より上にある。下にあると、onData のみでバックグラウンド化した
      // コマンドは毎回 conout ワーカーを漏らす。本物のネイティブ kill は自然終了後なら何もしない（releaseConPtyHost 参照）。
      expectConPtyReleased();
    });

    it('win32 promoted shell skips the post-settle reap when the pty already exited', async () => {
      await promotePty('long-running-command', 'bg_5873_settle_esrch', {
        postPromote: { onSettle: () => {} },
      });
      // Promoted while alive; now the shell is gone (ESRCH), so like the
      // foreground finalizer the reap is skipped: no taskkill of a possibly
      // reused pid. See #5873.
      // 生きている間に昇格し、今はシェルが消えている（ESRCH）。フォアグラウンドの終了処理と同様に回収はスキップする:
      // 再利用されたかもしれない pid を taskkill しないため。#5873 参照。
      await withDeadShell(() => {
        postPromoteExit();
        expectNoTaskkill();
      });
    });
  });

  // 【補足】Windows ConPTY の conout ワーカー解放（#11303）のテスト群。解放されたかは beforeEach で仕込んだ
  // _agent._ptyNative.kill(777, true) と _conoutSocketWorker.dispose() の呼び出しで判定する（expectConPtyReleased）。
  describe('Windows ConPTY release (#11303)', () => {
    // Bundled ConPTY frees its host after spawn, but node-pty's JS leaves the
    // conout worker running after a natural exit (inbox users such as web
    // terminals leave both). The release never uses ptyProcess.kill(): inbox
    // can kill a recycled pid via its helper, bundled waits for more output
    // before disposing the worker. Worker release only; host lifecycle for the
    // shell path is in the bundled ConPTY tests below.
    //
    // 日本語
    // 同梱版（bundled）ConPTY は spawn 後にホストを解放するが、node-pty の JS 側は自然終了後も conout ワーカー
    // （コンソール出力を読むワーカースレッド）を動かしたままにする（OS 標準の inbox ConPTY を使う Web ターミナル等は
    // 両方を残す）。解放処理は決して ptyProcess.kill() を使わない: inbox 版は補助プロセス経由で再利用された pid を
    // kill しうるし、bundled 版は追加の出力を待ってからでないとワーカーを破棄しない。ここで扱うのはワーカーの解放のみで、
    // シェル経路のホストのライフサイクルは下の bundled ConPTY のテストで扱う。
    beforeEach(stubWin32Taskkill);

    it('releases the conout worker on a clean win32 completion (the leaking path)', async () => {
      // A clean exit (shell gone) correctly skips the taskkill reap, and that
      // is exactly the path that leaked: the worker must still be released,
      // never through kill() (see the block comment above).
      // 正常終了（シェルは消えている）では taskkill による回収が正しくスキップされるが、まさにこの経路で
      // リークしていた: それでもワーカーは解放されねばならず、しかも kill() 経由であってはならない（上のブロックコメント参照）。
      await withDeadShell(async () => {
        await runEchoHi();

        expectNoTaskkill();
        expectConPtyReleased();
        expect(mockPtyProcess.kill).not.toHaveBeenCalled();
      });
    });

    it('releases them even when the shell lingers and taskkill fires', async () => {
      // Default liveness mock: node-pty reported exit but the shell lingers.
      // 既定の生存確認モック: node-pty は終了を報告したが、シェルが残っている状態。
      await runEchoHi();

      expect(mockCpSpawn).toHaveBeenCalledWith(...ptyTaskkill(false));
      expectConPtyReleased();
    });

    it('does not fail the result when the native pty kill throws', async () => {
      mockPtyNativeKill.mockImplementation(() => {
        throw new Error('pty already gone');
      });

      const result = await runEchoHi();

      expect(result.error).toBeNull();
      // A throwing host close must not skip the worker teardown.
      // ホストのクローズが例外を投げても、ワーカーの破棄を飛ばしてはならない。
      expect(mockConoutWorkerDispose).toHaveBeenCalled();
    });

    it('still drops the pid from activePtys when the conout worker dispose throws', async () => {
      // releaseConPtyHost's guard around _conoutSocketWorker.dispose(): the
      // release runs in finalize()'s finally just before activePtys.delete, so
      // an escaping throw leaves a finished pid registered for the exit-time
      // `taskkill /f /t`, against a pid Windows may have recycled.
      //
      // 日本語
      // releaseConPtyHost が _conoutSocketWorker.dispose() を囲むガード（try/catch）の検証。解放処理は
      // finalize() の finally 内で activePtys.delete の直前に実行されるので、例外が漏れると終了済みの pid が
      // 登録されたまま残り、CLI 終了時の `taskkill /f /t` が、Windows に再利用されたかもしれない pid に向けて実行されてしまう。
      mockConoutWorkerDispose.mockImplementation(() => {
        throw new Error('dispose boom');
      });

      await runEchoHi();

      // Direct witness, independent of how the exit reap spawns taskkill:
      // finalize()'s finally (release + activePtys.delete) has run once the
      // awaited result resumes. Drop the try/catch around
      // _conoutSocketWorker.dispose() in conpty-host.ts and this turns true.
      // 終了時の回収が taskkill をどう起動するかに依存しない直接の証拠: await した結果が返った時点で、
      // finalize() の finally（解放 + activePtys.delete）は実行済み。conpty-host.ts の
      // _conoutSocketWorker.dispose() を囲む try/catch を消すと、ここが true になる（テストが失敗する）。
      expect(ShellExecutionService['activePtys'].has(mockPtyProcess.pid)).toBe(
        false,
      );

      ShellExecutionService.cleanup();
      ShellExecutionService['activePtys'].delete(mockPtyProcess.pid);

      // End to end: the pid is gone, so exit cleanup has nothing to tree-kill.
      // 全体を通して: pid は登録から消えているので、終了時の後始末がツリー kill する対象は無い。
      expect(mockSpawnSync).not.toHaveBeenCalledWith(...ptyTaskkill());
    });

    // 【補足】node-pty の内部構造（_agent）が将来変わって見つからない場合、修正前と同じ「リーク」に退化するだけで、
    // 危険な kill() には頼らないことを確認する。
    it('degrades to the pre-fix leak, not to kill(), if node-pty internals change', async () => {
      delete (mockPtyProcess as unknown as { _agent?: unknown })._agent;

      await runEchoHi();

      // A leak is cured by restarting the CLI; killing a recycled pid is not,
      // so the fallback must never be ptyProcess.kill().
      // リークは CLI の再起動で解消できるが、再利用された pid を kill した被害は取り返せない。
      // よってフォールバックは決して ptyProcess.kill() であってはならない。
      expect(mockPtyProcess.kill).not.toHaveBeenCalled();
    });

    it('still disposes the worker when only the native-kill shape drifts', async () => {
      // A node-pty bump renaming _pty / _ptyNative must not cost the worker
      // dispose, today the only teardown that frees anything (a fused guard
      // used to skip both; see releaseConPtyHost).
      // node-pty の更新で _pty / _ptyNative の名前が変わっても、ワーカーの破棄まで失ってはならない。
      // 現状、実際に何かを解放するのはこの破棄だけである（以前は 1 つにまとめた条件で両方スキップしていた。releaseConPtyHost 参照）。
      (mockPtyProcess as unknown as { _agent: unknown })._agent = {
        _conoutSocketWorker: { dispose: mockConoutWorkerDispose },
      };

      await runEchoHi();

      expect(mockConoutWorkerDispose).toHaveBeenCalled();
      // Never kill(): a leak is recoverable, killing a recycled pid is not.
      // kill() は決して使わない: リークは回復できるが、再利用された pid の kill は回復できない。
      expect(mockPtyProcess.kill).not.toHaveBeenCalled();
    });

    it('does not close the pseudo-console twice and still disposes the bundled worker after cancel', async () => {
      // performCancelKill closes the pseudo-console itself; bundled ConPTY
      // waits for output before disposing the worker, so the finalizer skips
      // the native close but still starts the worker's drain timeout.
      // performCancelKill は自分で疑似コンソールを閉じる。bundled ConPTY は出力を待ってからワーカーを破棄するので、
      // 終了処理はネイティブのクローズを省略しつつ、ワーカーの出力読み切り（drain）タイムアウトは開始する。
      await cancelPty('sleep 100');

      expect(mockPtyProcess.kill).toHaveBeenCalled();
      expect(mockPtyNativeKill).not.toHaveBeenCalled();
      expect(mockConoutWorkerDispose).toHaveBeenCalledOnce();
    });

    it('never touches the pty on non-win32 (no ConPTY host, no conout worker)', async () => {
      mockPlatform.mockReturnValue('linux');
      await runEchoHi();

      expect(mockPtyNativeKill).not.toHaveBeenCalled();
      expect(mockConoutWorkerDispose).not.toHaveBeenCalled();
      expect(mockPtyProcess.kill).not.toHaveBeenCalled();
    });

    it('releases the conout worker of a promoted shell when it settles', async () => {
      await promotePty('long-running-command', 'bg_11303_settle', {
        postPromote: { onSettle: () => {} },
      });
      // Promote itself must not tear anything down — the caller owns the child.
      // 昇格そのものは何も破棄してはならない — 子プロセスの所有者は呼び出し側である。
      expect(mockPtyNativeKill).not.toHaveBeenCalled();

      postPromoteExit();

      // Promote dropped the pid from activePtys, out of cleanup()'s reach:
      // settle is the last chance.
      // 昇格で pid は activePtys から外れ、cleanup() の対象外になった: settle が最後の解放機会である。
      expectConPtyReleased();
    });

    it('releases the conout worker when a promote passed no postPromote handlers', async () => {
      await promotePty('long-running-command', 'bg_11303_no_handlers');
      // Promote itself must not tear anything down — the caller owns the child.
      // 昇格そのものは何も破棄してはならない — 子プロセスの所有者は呼び出し側である。
      expect(mockPtyNativeKill).not.toHaveBeenCalled();

      // The settle listener is attached even without postPromote, the only
      // path still reaching this PTY (promote dropped the pid and disposed
      // exitDisposable); gating it on `if (postPromote)` must turn this red.
      // postPromote が無くても settle リスナーは付く。これがこの PTY に届く唯一の経路だからである
      // （昇格で pid は外れ、exitDisposable も破棄済み）。`if (postPromote)` で条件付きにすると、このテストは失敗しなければならない。
      expect(mockPtyProcess.onExit.mock.calls.length).toBe(2);
      postPromoteExit();

      expectConPtyReleased();
    });

    it('still releases after a cancel that landed before the terminal was ready', async () => {
      // WindowsTerminal.kill() defers its teardown until `_isReady` (the conout
      // socket's first byte). A cancel before then (Esc during pwsh startup,
      // `timeout /t 30 >nul`) may never tear down, so the finalizer still owes
      // the worker; counting it as released (the old code) fails both asserts.
      //
      // 日本語
      // WindowsTerminal.kill() は `_isReady`（conout ソケットに最初の 1 バイトが届いた状態）になるまで破棄を遅らせる。
      // それより前の中断（pwsh 起動中の Esc や `timeout /t 30 >nul`）では破棄が永遠に行われないことがあるので、
      // 終了処理は引き続きワーカーを解放する責任を負う。これを解放済みと数えていた旧実装では、両方の検証が失敗する。
      (mockPtyProcess as unknown as { _isReady: boolean })._isReady = false;

      await cancelPty('timeout /t 30');

      expect(mockPtyProcess.kill).toHaveBeenCalled();
      expectConPtyReleased();
    });
  });

  describe('Windows bundled ConPTY backend (#11303)', () => {
    // The inbox ConPTY backend orphans its `conhost.exe --headless` on natural
    // exit (microsoft/node-pty#965); #11303 measured that growth gone once
    // node-pty loads the conpty.dll it ships instead of Windows' own.
    //
    // 日本語
    // OS 標準（inbox）の ConPTY バックエンドは、自然終了時に `conhost.exe --headless` を孤児として残す
    // （microsoft/node-pty#965）。#11303 では、node-pty が Windows 自身のものではなく同梱の conpty.dll を
    // 読み込むようにすると、その増加が消えることを計測した。
    // 【補足】このブロックは useConptyDll の指定、DLL 読み込み失敗時のフォールバック、端末問い合わせへの応答転送を検証する。

    let capturedReplyListener: ((data: string) => void) | undefined;

    // Capture the forwarder for the error-containment and platform-gate tests.
    // The device-attributes test below uses xterm's real parser and emitter.
    // エラー封じ込めとプラットフォーム判定のテスト用に、転送リスナーを捕まえておく。
    // 下の device-attributes のテストは xterm の本物のパーサーとイベント発行を使う。
    // 【補足】onData を override して、登録されたリスナーを capturedReplyListener に保存する Terminal のサブクラス。
    class ReplyCapturingTerminal extends pkg.Terminal {
      override onData: pkg.IEvent<string> = (listener) => {
        capturedReplyListener = listener;
        return { dispose: () => undefined };
      };
    }

    beforeEach(() => {
      mockPlatform.mockReturnValue('win32');
      capturedReplyListener = undefined;
    });

    it('spawns PTYs with the bundled ConPTY backend on Windows', async () => {
      await runPty('echo hi');

      expect(mockPtySpawn.mock.calls[0][2]).toMatchObject({
        useConptyDll: true,
      });
    });

    it('falls back to child_process when the bundled ConPTY spawn throws on Windows', async () => {
      // node-pty throws synchronously from spawn when its conpty.dll is missing
      // or fails to load, never with `posix_spawnp failed`. Without the
      // spawn-phase branch in executeWithPty's catch this resolved exitCode 1 /
      // executionMethod 'none' and the child_process fallback never ran.
      // conpty.dll が無い・読み込めない場合、node-pty は spawn から同期的に例外を投げ、そのメッセージは
      // `posix_spawnp failed` にはならない。executeWithPty の catch に spawn 段階用の分岐が無かった頃は、
      // 終了コード 1 / executionMethod 'none' で終わり、child_process へのフォールバックが動かなかった。
      mockPtySpawn.mockImplementationOnce(() => {
        throw new Error('Failed to load conpty.dll, error code: 126');
      });
      const fallbackChild = makeChild(4242, false);
      mockCpSpawn.mockReturnValue(fallbackChild);

      try {
        const { result } = await simulateExecution('echo hi', () => {
          fallbackChild.stdout?.emit('data', Buffer.from('FALLBACK_MARKER'));
          fallbackChild.emit('exit', 0, null);
          fallbackChild.emit('close', 0, null);
        });

        expect(mockCpSpawn).toHaveBeenCalled();
        expect(result.executionMethod).toBe('child_process');
        expect(result.exitCode).toBe(0);
        expect(result.output).toContain('FALLBACK_MARKER');
        // The sandbox-specific PTY warning is POSIX wording and must not be
        // emitted for a Windows DLL-load failure.
        // サンドボックス固有の PTY 警告は POSIX 向けの文言なので、Windows の DLL 読み込み失敗では出してはならない。
        expect(
          onOutputEventMock.mock.calls.some(
            ([event]) =>
              event.type === 'data' &&
              String(event.chunk).includes('sandbox restrictions'),
          ),
        ).toBe(false);
      } finally {
        // vi.clearAllMocks() does not drop implementations, so restore the
        // default (undefined) this describe block's other tests rely on.
        // vi.clearAllMocks() は実装を消さないので、この describe の他のテストが前提とする既定値（undefined）に戻す。
        mockCpSpawn.mockReturnValue(undefined);
      }
    });

    // 【補足】PTY の spawn 後（pid の 2 回目の読み取り）で例外が起きた場合、既に起動したプロセスがあるので
    // フォールバック実行はせず、executionMethod: 'none' とそのエラーで終わること（二重実行の防止）。
    it('does not run the fallback after the PTY has already spawned', async () => {
      let pidReads = 0;
      Object.defineProperty(mockPtyProcess, 'pid', {
        configurable: true,
        get: () => {
          pidReads++;
          if (pidReads === 1) return 12345;
          throw new Error('post-spawn handle setup failed');
        },
      });

      try {
        const handle = await exec('echo hi');
        const result = await handle.result;

        expect(mockPtySpawn).toHaveBeenCalledOnce();
        expect(mockCpSpawn).not.toHaveBeenCalled();
        expect(result.executionMethod).toBe('none');
        expect(result.error?.message).toBe('post-spawn handle setup failed');
      } finally {
        ShellExecutionService['activePtys'].delete(12345);
      }
    });

    it('leaves the inbox ConPTY backend alone off Windows', async () => {
      mockPlatform.mockReturnValue('linux');
      await runPty('echo hi');

      expect(mockPtySpawn.mock.calls[0][2]).toMatchObject({
        useConptyDll: false,
      });
    });

    it("writes xterm's device-attributes reply back to the PTY on Windows", async () => {
      // Bundled ConPTY answers no queries itself, so an unanswered DA probe
      // stalls the shell for its full ~2s timeout; the forwarder must carry
      // the reply generated by xterm's real parser back to the PTY.
      //
      // 日本語
      // bundled ConPTY は端末への問い合わせに自分では答えないので、DA（Device Attributes: 端末種別の問い合わせ
      // ESC [ c）に応答が無いと、シェルはタイムアウト（約 2 秒）まで止まってしまう。転送処理は xterm の本物の
      // パーサーが生成した応答（ESC [ ? 1 ; 2 c）を PTY へ書き戻さなければならない。

      await simulateExecution('echo hi', async () => {
        ptyData('\x1b[c');
        await vi.waitFor(() => {
          expect(mockPtyProcess.write).toHaveBeenCalledWith('\x1b[?1;2c');
        });
        ptyExit();
      });
    });

    it('drops a terminal query reply whose PTY write throws on Windows', async () => {
      // A reply racing shell exit finds a dead PTY. The forwarder's try/catch
      // has to contain that throw: deleting it lets the error escape the
      // terminal's onData listener and this test goes red.
      // シェル終了と競合した応答は、既に死んだ PTY に書き込むことになる。転送処理の try/catch がその例外を
      // 封じ込めなければならない: try/catch を消すと例外が端末の onData リスナーから漏れ、このテストは失敗する。
      mockLoadXtermHeadless.mockResolvedValueOnce({
        Terminal: ReplyCapturingTerminal,
      });
      mockPtyProcess.write.mockImplementationOnce(() => {
        throw new Error('pty gone');
      });

      const { result } = await simulateExecution('echo hi', () => {
        capturedReplyListener!('\x1b[?64;1;22c');
        ptyExit();
      });

      expect(mockPtyProcess.write).toHaveBeenCalledWith('\x1b[?64;1;22c');
      expect(result.exitCode).toBe(0);
      expect(result.error).toBeNull();
    });

    it('registers no terminal reply forwarder off Windows', async () => {
      // The gate must not change POSIX behavior at all: no onData
      // subscription, so nothing can reach pty.write.
      // この判定は POSIX の挙動を一切変えてはならない: onData の購読をしないので、pty.write に何も届かない。
      mockPlatform.mockReturnValue('linux');
      mockLoadXtermHeadless.mockResolvedValueOnce({
        Terminal: ReplyCapturingTerminal,
      });

      await runPty('echo hi');

      expect(capturedReplyListener).toBeUndefined();
      expect(mockPtyProcess.write).not.toHaveBeenCalled();
    });
  });

  // 【補足】バイナリ出力の扱い。通常はバイナリを検出すると内容の代わりに受信バイト数（binary_progress）を通知する
  // （画面に意味不明な文字を流さないため）。呼び出し側が生データを要求した場合はそのまま流す。
  describe('Binary Output', () => {
    // 【補足】streamRawOutput: true なら、バイナリ判定（isBinary）をせず、stdout/stderr の Buffer を
    // 1 バイトも変えずに raw_data イベントで渡す。
    it('streams byte-exact output when the caller requests raw chunks', async () => {
      const stdout = Buffer.from([0x00, 0xff, 0x61]);
      const stderr = Buffer.from([0x62, 0x00, 0xfe]);
      const child = pipe();
      const handle = await launchWith(
        { ...launch(), args: [], env: {} },
        false,
        {},
        { streamStdout: true, streamRawOutput: true },
      );
      child.stdout.emit('data', stdout);
      child.stderr.emit('data', stderr);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      await handle.result;

      expect(onOutputEventMock.mock.calls.map(([event]) => event)).toEqual([
        { type: 'raw_data', chunk: stdout, stream: 'stdout' },
        { type: 'raw_data', chunk: stderr, stream: 'stderr' },
      ]);
      expect(mockIsBinary).not.toHaveBeenCalled();
    });

    // 【補足】PNG のヘッダーのようなバイナリを検出すると、binary_detected を 1 回通知し、以後は累積バイト数の
    // binary_progress だけを通知する。rawOutput には全バイトが保持される。
    it('should detect binary output and switch to progress events', async () => {
      mockIsBinary.mockReturnValueOnce(true);
      const binaryChunk1 = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const binaryChunk2 = Buffer.from([0x0d, 0x0a, 0x1a, 0x0a]);

      const { result } = await runPty('cat image.png', [
        binaryChunk1,
        binaryChunk2,
      ]);

      expect(result.rawOutput).toEqual(
        Buffer.concat([binaryChunk1, binaryChunk2]),
      );
      expect(onOutputEventMock).toHaveBeenCalledTimes(3);
      const [[detected], [first], [second]] = onOutputEventMock.mock.calls;
      expect(detected).toEqual({ type: 'binary_detected' });
      expect(first).toEqual({ type: 'binary_progress', bytesReceived: 4 });
      expect(second).toEqual({ type: 'binary_progress', bytesReceived: 8 });
    });

    it('should not emit data events after binary is detected', async () => {
      // 【補足】NUL を含むチャンクでバイナリと判定された後は、テキストのチャンク（'more text'）が来ても
      // data イベントには戻らず、binary_progress だけが続くことを確認する。
      mockIsBinary.mockImplementation((buffer) => buffer.includes(0x00));

      await runPty('cat mixed_file', [
        Buffer.from([0x00, 0x01, 0x02]),
        Buffer.from('more text'),
      ]);

      const eventTypes = onOutputEventMock.mock.calls.map(
        (call: [ShellOutputEvent]) => call[0].type,
      );
      expect(eventTypes).toEqual([
        'binary_detected',
        'binary_progress',
        'binary_progress',
      ]);
    });
  });

  // 【補足】OS・シェルごとの起動引数と環境変数の違いを検証する（PTY 経路）。afterEach でシェル設定を bash に戻す。
  describe('Platform-Specific Behavior', () => {
    afterEach(() => {
      useShell(BASH_SHELL);
    });

    // 【補足】Windows のシェル別の起動引数:
    // - cmd.exe: 先に `chcp 65001`（コードページを UTF-8 に変更）を実行してからコマンドを実行する。cmd の引数は
    //   配列ではなく 1 つの文字列で渡す（cmd 独自のクォート解釈に合わせるため）
    // - Git Bash: UTF-8 化の前置きは不要（元々 UTF-8）なので '-c コマンド' のまま
    // - PowerShell: [Console]::OutputEncoding を UTF-8 にする文を前置する
    it.each<[string, string[], string, string | string[]]>([
      [
        'should use cmd.exe on Windows',
        CMD_SHELL,
        'dir "foo bar"',
        `/d /s /c ${CHCP} 65001 >nul 2>nul & dir "foo bar"`,
      ],
      [
        'should not apply UTF-8 prefix for Git Bash on Windows',
        GIT_BASH_SHELL,
        'echo hello',
        ['-c', 'echo hello'],
      ],
      [
        'should use PowerShell on Windows with array args and UTF-8 prefix',
        POWERSHELL_SHELL,
        PS_COMMAND,
        PS_UTF8_ARGS,
      ],
    ])('%s', async (_title, shell, command, args) => {
      mockPlatform.mockReturnValue('win32');
      useShell(shell);
      await runPty(command);

      expect(mockPtySpawn).toHaveBeenCalledWith(
        shell[0],
        args,
        expect.any(Object),
      );
    });

    // 【補足】Windows で PATH と Path が両方ある場合、1 つの PATH に統合し（重複除去）、Path は消すこと。
    it('should normalize PATH-like env keys on Windows for pty execution', async () => {
      mockPlatform.mockReturnValue('win32');
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      useShell(CMD_SHELL);
      setupConflictingPathEnv();

      await runPty('dir');

      expectNormalizedWindowsPathEnv(mockPtySpawn.mock.calls[0][2].env);
    });

    // 【補足】次の 2 件: ページャ（less 等。出力を 1 画面ずつ止めるので、エージェント実行ではハングの原因になる）の設定。
    // 設定が無いとき Windows では Unix 向けの既定値（cat）を入れず空文字にし、明示設定があればそれを使う。
    it('does not inject Unix pager defaults into Windows pty env when unset', async () => {
      mockPlatform.mockReturnValue('win32');
      useShell(CMD_SHELL);

      await runPty('echo hello', [], shellExecutionConfigWithoutPager);

      const spawnOptions = mockPtySpawn.mock.calls[0][2];
      expect(spawnOptions.env['PAGER']).toBe('');
      expect(spawnOptions.env['GIT_PAGER']).toBe('');
    });

    it('preserves explicit pager configuration in Windows pty env', async () => {
      mockPlatform.mockReturnValue('win32');
      useShell(CMD_SHELL);

      await runPty('echo hello');

      const spawnOptions = mockPtySpawn.mock.calls[0][2];
      expect(spawnOptions.env['PAGER']).toBe('cat');
      expect(spawnOptions.env['GIT_PAGER']).toBe('cat');
    });

    it('should use bash on Linux', async () => {
      mockPlatform.mockReturnValue('linux');
      await runPty('ls "foo bar"');

      expect(mockPtySpawn).toHaveBeenCalledWith(
        'bash',
        ['-c', 'ls "foo bar"'],
        expect.any(Object),
      );
    });
  });

  // 【補足】実行中の画面スナップショット（AnsiOutput）の配信を検証する。showColor: true なら色情報付きの
  // serializeTerminalToObject の結果を、false なら色なしのテキストを配信する。同じ内容の再配信は抑止する。
  describe('AnsiOutput rendering', () => {
    it('should call onOutputEvent with AnsiOutput when showColor is true', async () => {
      const mockAnsiOutput = [
        [{ text: 'hello', fg: '#ffffff', bg: '#000000' }],
      ];
      mockSerializeTerminalToObject.mockReturnValue(mockAnsiOutput);

      await runPty('ls --color=auto', ['a\u001b[31mred\u001b[0mword'], {
        ...shellExecutionConfig,
        showColor: true,
        defaultFg: '#ffffff',
        defaultBg: '#000000',
      });

      expect(mockSerializeTerminalToObject).toHaveBeenCalledWith(
        expect.anything(), // The terminal object （端末オブジェクト）
      );

      expectDataEvent(mockAnsiOutput);
    });

    // 【補足】画面上の折り返し位置だけが変わった（論理的な内容 'abcdefgh' は同じ）場合は、再配信しないこと。
    // 変化の判定は折り返しを解除した論理行（unwrapWrappedLines: true の結果）で比較している。
    // UI の無駄な再描画（ちらつき）を防ぐため。
    it('does not re-emit live output when only soft-wrap segmentation changes', async () => {
      const firstWrappedOutput = [
        [createAnsiToken('abcd')],
        [createAnsiToken('efgh')],
      ];
      const rewrappedOutput = [
        [createAnsiToken('ab')],
        [createAnsiToken('cdef')],
        [createAnsiToken('gh')],
      ];
      const logicalOutput = [[createAnsiToken('abcdefgh')]];
      let rawRenderCount = 0;

      mockSerializeTerminalToObject.mockImplementation(
        (
          _terminal,
          _scrollOffset,
          options?: { unwrapWrappedLines?: boolean },
        ) => {
          if (options?.unwrapWrappedLines) {
            return logicalOutput;
          }

          rawRenderCount += 1;
          return rawRenderCount === 1 ? firstWrappedOutput : rewrappedOutput;
        },
      );

      await runPty('narrow-output', ['abcdefgh', '\r'], {
        ...shellExecutionConfig,
        showColor: true,
      });

      const dataEvents = emittedData();
      expect(dataEvents).toHaveLength(1);
      expect(dataEvents[0][0]).toEqual(dataEvent(firstWrappedOutput));
    });

    it('should call onOutputEvent with AnsiOutput when showColor is false', async () => {
      await runPty('ls --color=auto', ['a\u001b[31mred\u001b[0mword']);

      expectDataEvent(createExpectedAnsiOutput('aredword'));
    });

    // 【補足】色なし（既定）の場合も同様。途中でリサイズして折り返し位置を変えても、追加の data イベントは出ない。
    it('does not re-emit default plain live output when only soft-wrap segmentation changes', async () => {
      await simulateExecution(
        'narrow-output',
        async () => {
          ptyData('abcdefgh');
          await vi.waitUntil(() => emittedData().length > 0);

          ShellExecutionService.resizePty(mockPtyProcess.pid, 2, 4);
          ptyData('\r');
          ptyExit();
        },
        {
          ...shellExecutionConfig,
          terminalWidth: 4,
          terminalHeight: 4,
          disableDynamicLineTrimming: false,
        },
      );

      const dataEvents = emittedData();
      expect(dataEvents).toHaveLength(1);
      const chunk = (dataEvents[0][0] as { chunk: AnsiOutput }).chunk;
      expect(chunk.map((line) => line[0]?.text).filter(Boolean)).toEqual([
        'abcd',
        'efgh',
      ]);
    });

    it('should handle multi-line output correctly when showColor is false', async () => {
      await runPty('ls --color=auto', [
        'line 1\n\u001b[32mline 2\u001b[0m\nline 3',
      ]);

      expectDataEvent(createExpectedAnsiOutput(['line 1', 'line 2', 'line 3']));
    });
  });
});

// 【補足】child_process 経路（PTY が使えない場合のフォールバック）のテスト群。beforeEach で getPty が null を返すように
// して PTY を無効にし、spawn は偽の子プロセス（makeChild）を返す。stdout/stderr への 'data' 発火と
// 'exit'/'close' 発火で実行を模擬する。出力のプレビュー（先頭+末尾）、生出力の保存（rawCapture）、
// 中断時の kill、バックグラウンド昇格など、PTY 経路と同等の契約をこちらでも検証する。
describe('ShellExecutionService child_process fallback', () => {
  let mockChildProcess: MockChild;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBinary.mockReturnValue(false);
    mockPlatform.mockReturnValue('linux');
    mockGetPty.mockResolvedValue(null);
    onOutputEventMock = vi.fn();
    mockChildProcess = makeChild(12345);
    mockCpSpawn.mockReturnValue(mockChildProcess);
  });

  type Simulation = (cp: MockChild, ac: AbortController) => void;

  // Start an execution, let spawn settle, drive the child, await the result.
  // 実行を開始し、spawn が落ち着くのを待ってから子プロセスを操作し、結果を待つ。
  const simulateExecution = async (
    command: string,
    simulation: Simulation,
    options: ShellExecuteOptions = {},
    config: ShellExecutionConfig = shellExecutionConfig,
  ) => {
    const abortController = new AbortController();
    const handle = await exec(command, {
      signal: abortController.signal,
      config,
      options,
    });

    await new Promise((resolve) => process.nextTick(resolve));
    simulation(mockChildProcess, abortController);
    const result = await handle.result;
    return { result, handle, abortController };
  };

  // 【補足】emitOut: 指定ストリームに出力を流す。finish: 'exit' と 'close' を順に発火する（Node では 'exit' の後、
  // stdio が閉じてから 'close' が来る）。
  const emitOut = (
    data: string | Buffer,
    stream: 'stdout' | 'stderr' = 'stdout',
  ) =>
    mockChildProcess[stream]?.emit(
      'data',
      typeof data === 'string' ? Buffer.from(data) : data,
    );
  const finish = (
    code: number | null = 0,
    signal: NodeJS.Signals | null = null,
  ) => {
    mockChildProcess.emit('exit', code, signal);
    mockChildProcess.emit('close', code, signal);
  };
  // Stream stdout chunks, then exit and close cleanly.
  // stdout にチャンクを流し、その後正常に exit・close させる。
  const runChunks = (
    command: string,
    chunks: Array<string | Buffer>,
    config: ShellExecutionConfig = shellExecutionConfig,
    options?: ShellExecuteOptions,
  ) =>
    simulateExecution(
      command,
      () => {
        chunks.forEach((chunk) => emitOut(chunk));
        finish();
      },
      options,
      config,
    );
  const groupKill = (signal?: string) => [-mockChildProcess.pid!, signal];
  const dataChunksOf = (events: Array<{ type: string; chunk?: unknown }>) =>
    events.filter((e) => e.type === 'data').map((e) => e.chunk);

  /**
   * Executes under a raw-output capture with a 64-byte preview; `drive` emits
   * the child's output, then both streams end and the child exits with `code`.
   *
   * 日本語
   * 生出力の保存（raw-output capture）を有効にし、プレビュー上限 64 バイトで実行する。`drive` が子プロセスの
   * 出力を流し、その後 stdout/stderr の両方が end し、子プロセスが `code` で終了する。
   * 【補足】rawCapture は全バイトをファイル等に保存するための受け口（write/finish 等をスパイで模擬）。
   * 結果の output は上限内のプレビュー（先頭と末尾）だけにして、LLM に渡す量を抑える。
   * 【推測】stdout/stderr に pause/resume を足しているのは、保存先への書き込み待ち（背圧 backpressure）で使われるため。
   */
  const runCaptured = async (command: string, drive: () => void, code = 0) => {
    for (const stream of [mockChildProcess.stdout!, mockChildProcess.stderr!]) {
      Object.assign(stream, { pause: vi.fn(), resume: vi.fn() });
    }
    const capture = {
      write: vi.fn(async () => {}),
      finish: vi.fn(async () => {}),
      setStarted: vi.fn(),
      setProcessResult: vi.fn(),
    };
    const handle = await ShellExecutionService.execute(
      command,
      '/test/dir',
      onOutputEventMock,
      new AbortController().signal,
      true,
      { ...shellExecutionConfig, maxBufferedOutputBytes: 64 },
      { rawCapture: capture },
    );
    drive();
    mockChildProcess.stdout!.emit('end');
    mockChildProcess.stderr!.emit('end');
    finish(code);
    return { result: await handle.result, capture };
  };

  // 【補足】108 バイトの出力に対し、rawCapture には全バイトを書き、結果のプレビューは先頭と末尾（計 32 バイト）だけ残して
  // 中間を「Middle output omitted」で省略することを確認する。
  it('keeps a bounded head and tail preview while capturing every raw byte', async () => {
    const bytes = Buffer.from(`HEAD${'x'.repeat(100)}TAIL`);
    const { result, capture } = await runCaptured('printf output', () =>
      emitOut(bytes),
    );
    expect(capture.write).toHaveBeenCalledWith('stdout', bytes);
    expect(result.rawOutput.byteLength).toBe(32);
    expect(result.output).toContain('HEAD');
    expect(result.output).toContain('TAIL');
    expect(result.output).toContain('Middle output omitted');
    expect(result.output).not.toContain('x'.repeat(100));
  });

  // 【補足】stderr のエラーメッセージの後に大量の stdout が来て末尾プレビューを埋めても、直近の stderr を
  // '[Recent stderr]' 欄に残すこと（ビルド失敗の原因が LLM から見えなくなるのを防ぐ）。
  it('keeps recent stderr visible after later stdout fills the preview tail', async () => {
    const { result, capture } = await runCaptured(
      'failing build',
      () => {
        emitOut('HEAD' + 'x'.repeat(80));
        emitOut('ERR: 42\n', 'stderr');
        emitOut('y'.repeat(100) + 'TAIL');
      },
      3,
    );
    expect(result.output).toContain('HEAD');
    expect(result.output).toContain('TAIL');
    expect(result.output).toContain('[Recent stderr]\nERR: 42');
    expect(capture.write).toHaveBeenCalledWith(
      'stderr',
      Buffer.from('ERR: 42\n'),
    );
  });

  // 【補足】次の 2 件: プレビューの切り出し位置がマルチバイト文字（「错」は UTF-8 で 3 バイト）の途中になっても、
  // 壊れた文字の断片を出さず、完全な文字から始まる文字列にデコードすること（stdout の末尾 / stderr の両方）。
  it('decodes a combined preview tail that starts inside a UTF-8 character', async () => {
    const stdout = Buffer.from(`${'错'.repeat(30)}END`);
    const { result, capture } = await runCaptured('printf output', () =>
      emitOut(stdout),
    );
    const tail = result.output.split('managed capture.]\n')[1];
    expect(tail).toMatch(/^错+END$/);
    expect(capture.write).toHaveBeenCalledWith('stdout', stdout);
  });

  it('decodes a stderr preview that starts inside a UTF-8 character', async () => {
    const stderr = Buffer.from(`${'错'.repeat(30)}END\n`);
    const { result, capture } = await runCaptured(
      'failing build',
      () => {
        emitOut('HEAD' + 'x'.repeat(80));
        emitOut(stderr, 'stderr');
        emitOut('y'.repeat(100));
      },
      3,
    );
    expect(result.output.split('[Recent stderr]\n')[1]).toBe('错END');
    expect(capture.write).toHaveBeenCalledWith('stderr', stderr);
  });

  // 【補足】上限（64 バイト）以内の出力なら省略せず全文をそのまま返す。
  it('keeps a stdout-only preview complete within its byte limit', async () => {
    const stdout = Buffer.from('x'.repeat(60));
    const { result, capture } = await runCaptured('printf output', () =>
      emitOut(stdout),
    );
    expect(result.output).toBe(stdout.toString());
    expect(capture.write).toHaveBeenCalledWith('stdout', stdout);
  });

  // 【補足】child_process 経路でも内部の秘密トークンが子プロセスに渡らないことの検証（#6601）。
  describe('child environment sanitization (#6601)', () => {
    it('strips Qwen-internal daemon secrets from the child_process env while keeping user vars and third-party credentials', async () => {
      setSecretEnv();
      await runChunks('echo hi', []);
      expectSanitizedEnv(mockCpSpawn);
    });
  });

  // 【補足】child_process 経路の正常系（出力の結合、デコード、上限、ストリーミング、終了後の出力の待ち方など）。
  describe('Successful Execution', () => {
    // 【補足】'bash -c' で detached: true（新しいプロセスグループを作り、後でグループごと kill できるようにする）で起動され、
    // stdout と stderr が結合されて結果と出力イベントに入ること。
    it('should execute a command and capture stdout and stderr', async () => {
      const { result, handle } = await simulateExecution('ls -l', () => {
        emitOut('file1.txt\n');
        emitOut('a warning', 'stderr');
        finish();
      });

      expect(mockCpSpawn).toHaveBeenCalledWith(
        'bash',
        ['-c', 'ls -l'],
        expect.objectContaining({
          detached: true,
        }),
      );
      expect(result.exitCode).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.error).toBeNull();
      expect(result.aborted).toBe(false);
      expect(result.output).toBe('file1.txt\na warning');
      expect(handle.pid).toBe(12345);

      expect(onOutputEventMock).toHaveBeenCalledWith(
        dataEvent('file1.txt\na warning'),
      );
    });

    it('should strip ANSI codes from output', async () => {
      const { result } = await runChunks('ls --color=auto', [
        'a\u001b[31mred\u001b[0mword',
      ]);

      expect(result.output.trim()).toBe('aredword');
      expectDataEvent('aredword');
    });

    // 【補足】「你好」（6 バイト）を 2 バイト目で分割して流しても、文字の途中で切れずに正しくデコードされること。
    it('should correctly decode multi-byte characters split across chunks', async () => {
      const multiByteChar = Buffer.from('你好', 'utf-8');
      const { result } = await runChunks('echo "你好"', [
        multiByteChar.slice(0, 2),
        multiByteChar.slice(2),
      ]);
      expect(result.output.trim()).toBe('你好');
    });

    // 【補足】PTY 経路と同じ出力上限の検証（上限超過時は先頭 10 バイト＋通知文。境界ちょうどなら通知なし）。
    it('bounds buffered child_process output before building the final string', async () => {
      const handle = await exec('large-output', {
        usePty: false,
        config: { ...shellExecutionConfig, maxBufferedOutputBytes: 10 },
      });

      await new Promise((resolve) => process.nextTick(resolve));
      emitOut('12345678');
      emitOut('abcdefg');
      finish();

      const result = await handle.result;

      expect(result.outputCaptureLimitExceeded).toBe(true);
      expect(result.rawOutput.length).toBe(10);
      expect(result.output).toContain('12345678ab');
      expect(result.output).toContain(CAP_NOTICE);
      expect(result.output).not.toContain('cdefg');
      expect(onOutputEventMock).toHaveBeenCalledWith(
        dataEvent(expect.stringContaining(CAP_NOTICE)),
      );
    });

    it('does not add a capture-limit notice at the exact child_process buffer boundary', async () => {
      const { result } = await runChunks('exact-output', ['1234567890'], {
        ...shellExecutionConfig,
        maxBufferedOutputBytes: 10,
      });

      expect(result.outputCaptureLimitExceeded).toBe(false);
      expect(result.rawOutput.length).toBe(10);
      expect(result.output).toBe('1234567890');
      expect(result.output).not.toContain(CAP_NOTICE);
    });

    // 【補足】不正な上限値（0・小数・負数・NaN・無限大・文字列・未指定）は無視して既定の上限を使う。
    // 15 バイトの出力が切り詰められないことで、既定値（十分大きい値）にフォールバックしたと判断する。
    it.each([
      0,
      0.5,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      'abc',
      undefined,
    ])(
      'falls back to the default capture limit for invalid maxBufferedOutputBytes: %s',
      async (configuredValue) => {
        const { result } = await runChunks(
          'invalid-limit',
          ['1234567890abcde'],
          {
            ...shellExecutionConfig,
            maxBufferedOutputBytes: configuredValue as unknown as number,
          },
        );

        expect(result.rawOutput.length).toBe(15);
        expect(result.output).toBe('1234567890abcde');
        expect(result.output).not.toContain(CAP_NOTICE);
      },
    );

    // 【補足】streamBufferedOutput: true なら、終了前でも出力が来るたびに「それまでの累積出力」を data イベントで通知する。
    // 最終結果は末尾の改行を除いた全文になる。
    it('emits live snapshots before exit while retaining the buffered final result', async () => {
      const { result } = await simulateExecution(
        'live-buffered-output',
        () => {
          emitOut('ready\n');
          expect(onOutputEventMock).toHaveBeenCalledWith(dataEvent('ready\n'));
          emitOut('done\n');
          expect(onOutputEventMock).toHaveBeenLastCalledWith(
            dataEvent('ready\ndone\n'),
          );
          finish();
        },
        {},
        { ...shellExecutionConfig, streamBufferedOutput: true },
      );
      expect(result.output).toBe('ready\ndone');
    });

    // 【補足】累積出力の途中通知は約 64KiB（65536 文字）に制限される（stdout の末尾側 + '\n' + stderr）。
    // 200,000 文字の出力でも通知は軽く保ち、最終結果には全文が残ることを確認する。stderr の ANSI 色は除去される。
    it('bounds cumulative previews while preserving complete stdout and stderr', async () => {
      const stdout = 'x'.repeat(200000);
      const { result } = await simulateExecution(
        'bounded-preview',
        () => {
          emitOut(stdout);
          emitOut('\u001b[31merror\u001b[0m', 'stderr');
          expect(onOutputEventMock).toHaveBeenLastCalledWith(
            dataEvent('x'.repeat(65530) + '\nerror'),
          );
          emitOut('end');
          expect(onOutputEventMock).toHaveBeenLastCalledWith(
            dataEvent('x'.repeat(65527) + 'end\nerror'),
          );
          finish();
        },
        {},
        { ...shellExecutionConfig, streamBufferedOutput: true },
      );
      expect(result.output).toBe(stdout + 'end\nerror');
    });

    // 【補足】'exit' 後にもパイプに残った出力が届くことがあるので、結果の確定は 'close'（stdio が閉じた）まで待つ。
    // '€'（UTF-8 で E2 82 AC）を exit の前後に分割して流し、exit 直後には未確定、close 後に全出力が揃って
    // 1 回だけ確定することを確認する。
    it('keeps buffered stdout and stderr until post-exit close', async () => {
      vi.useFakeTimers();
      const handle = await exec('late-output', { usePty: false });
      const settled = vi.fn();
      void handle.result.then(settled);
      try {
        emitOut(Buffer.from([0xe2]));
        mockChildProcess.emit('exit', 0, null);
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();

        emitOut(Buffer.from([0x82, 0xac]));
        emitOut('late diagnostic', 'stderr');
        mockChildProcess.stdout?.emit('end');
        mockChildProcess.stderr?.emit('end');
        mockChildProcess.emit('close', 0, null);

        await Promise.resolve();
        expect(settled).toHaveBeenCalledOnce();

        const result = await handle.result;
        expect(result.output).toBe('€\nlate diagnostic');
        expect(result.exitCode).toBe(0);
        expect(result.stdoutHeldAfterExit).toBeUndefined();
        expect(onOutputEventMock).toHaveBeenCalledExactlyOnceWith(
          dataEvent('€\nlate diagnostic'),
        );
      } finally {
        mockChildProcess.emit('close', 0, null);
        vi.useRealTimers();
      }
    });

    // 【補足】ただし、コマンドが起動したバックグラウンドプロセスがパイプを引き継いでいると 'close' が永遠に来ない。
    // そのため exit 後の待ちは最大 200ms で打ち切り、それまでに来た出力で確定する。stdout が end していなければ
    // stdoutHeldAfterExit: true（パイプが他プロセスに保持されている可能性）を結果に付ける。
    it.each([false, true])(
      'bounds buffered post-exit drain to 200ms (stdout ended: %s)',
      async (stdoutEnded) => {
        vi.useFakeTimers();
        const handle = await exec('inherited-pipe', { usePty: false });
        const settled = vi.fn();
        void handle.result.then(settled);
        try {
          emitOut('before');
          if (stdoutEnded) mockChildProcess.stdout?.emit('end');
          mockChildProcess.emit('exit', 7, null);
          await vi.advanceTimersByTimeAsync(199);
          expect(settled).not.toHaveBeenCalled();
          emitOut('late diagnostic', 'stderr');
          await vi.advanceTimersByTimeAsync(1);

          const result = await handle.result;
          expect(result.output).toBe('before\nlate diagnostic');
          expect(result.exitCode).toBe(7);
          expect(result.aborted).toBe(false);
          expect(result.stdoutHeldAfterExit).toBe(
            stdoutEnded ? undefined : true,
          );
        } finally {
          mockChildProcess.emit('close', 7, null);
          vi.useRealTimers();
        }
      },
    );

    // 【補足】ストリーミング（streamStdout）や生出力保存（rawCapture）のモードでは、待ちの上限は 1000ms。
    it.each(['streamStdout', 'rawCapture'] as const)(
      'bounds %s post-exit drain to 1000ms',
      async (mode) => {
        vi.useFakeTimers();
        const capture = {
          write: vi.fn(async () => {}),
          finish: vi.fn(async () => {}),
          setStarted: vi.fn(),
          setProcessResult: vi.fn(),
        };
        const handle = await exec('inherited-pipe', {
          usePty: false,
          options:
            mode === 'streamStdout'
              ? { streamStdout: true }
              : { rawCapture: capture },
        });
        const settled = vi.fn();
        void handle.result.then(settled);
        try {
          mockChildProcess.emit('exit', 7, null);
          await vi.advanceTimersByTimeAsync(999);
          expect(settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toHaveBeenCalledOnce();
          expect(await handle.result).toMatchObject({
            exitCode: 7,
            aborted: false,
            stdoutHeldAfterExit: true,
          });
        } finally {
          mockChildProcess.emit('close', 7, null);
          vi.useRealTimers();
        }
      },
    );

    // 【補足】streamStdout: true では、exit 後に届いた stdout/stderr も close までは到着順に stream 付きで通知し続ける。
    it('keeps streaming both pipes after exit until stdio closes', async () => {
      await simulateExecution(
        'monitor',
        (cp) => {
          emitOut('before');
          cp.emit('exit', 0, null);
          emitOut('stderr after exit', 'stderr');
          emitOut('stdout after exit');
          cp.emit('close', 0, null);
        },
        { streamStdout: true },
      );
      expect(onOutputEventMock.mock.calls.map(([event]) => event)).toEqual([
        { type: 'data', chunk: 'before', stream: 'stdout' },
        { type: 'data', chunk: 'stderr after exit', stream: 'stderr' },
        { type: 'data', chunk: 'stdout after exit', stream: 'stdout' },
      ]);
    });

    // 【補足】出力が文字の途中（'€' の先頭 1 バイト 0xE2 だけ）で終わった場合、終了時にデコーダに残ったバイトを
    // 置換文字（U+FFFD）として吐き出す（黙って捨てない）ことを確認する。
    it('flushes a trailing partial character for streaming text', async () => {
      await runChunks(
        'partial-character',
        [Buffer.from([0xe2])],
        shellExecutionConfig,
        { streamStdout: true },
      );
      expect(onOutputEventMock).toHaveBeenLastCalledWith(stdoutEvent('\ufffd'));
    });

    it('does not settle a streaming execution at exit while stdio is still draining', async () => {
      // Settling at 'exit' races the consumer's own settle (a background task
      // closes its output file on resolve) and drops chunks arriving before
      // 'close'. Settlement waits for 'close'; reverting to 'exit' turns red.
      // 'exit' の時点で結果を確定すると、利用側自身の確定処理（バックグラウンドタスクは resolve 時に出力ファイルを
      // 閉じる）と競合し、'close' 前に届くチャンクを取りこぼす。確定は 'close' まで待つ。'exit' 基準に戻すとこのテストは失敗する。
      const handle = await exec('monitor', { options: { streamStdout: true } });
      await new Promise((resolve) => process.nextTick(resolve));
      emitOut('before');
      mockChildProcess.emit('exit', 0, null);
      let settledEarly = false;
      void handle.result.then(() => {
        settledEarly = true;
      });
      // Had the result resolved during the sync 'exit' emit, .then runs here.
      // もし同期的な 'exit' の emit 中に結果が resolve していたら、.then はここで（マイクロタスクとして）実行される。
      await Promise.resolve();
      await Promise.resolve();
      expect(settledEarly).toBe(false);
      emitOut('after');
      mockChildProcess.emit('close', 0, null);
      const result = await handle.result;
      expect(settledEarly).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.stdoutHeldAfterExit).toBeUndefined();
      expect(onOutputEventMock).toHaveBeenCalledWith(stdoutEvent('after'));
    });

    it('settles a streaming execution within a bounded drain when stdio never closes', async () => {
      // A grandchild holding the stdout pipe (`sleep 10 &`, `nohup … &`) defers
      // 'close' forever; the result must still settle on the recorded exit
      // after the bounded drain (PR #12067 review: wedging hangs background
      // shells and the ACP channel). Bound to 'close' alone it never resolves.
      //
      // 日本語
      // 孫プロセスが stdout のパイプを保持していると（`sleep 10 &`、`nohup … &`）、'close' は永遠に来ない。
      // それでも上限付きの待ち（drain）の後、記録済みの終了情報で結果を確定しなければならない（PR #12067 のレビュー:
      // 固まるとバックグラウンドシェルと ACP チャネルがハングする）。'close' だけを条件にすると決して resolve しない。
      const { result } = await simulateExecution(
        'daemonize',
        (cp) => {
          emitOut('before');
          cp.emit('exit', 0, null);
          // No 'close': the grandchild holds the pipe forever.
          // 'close' は来ない: 孫プロセスがパイプを保持し続けている。
        },
        { streamStdout: true },
      );
      expect(result.exitCode).toBe(0);
      expect(result.aborted).toBe(false);
      // Callers that need the background part's output can tell it was cut.
      // バックグラウンド部分の出力が必要な呼び出し側は、それが途中で切れたことを判別できる。
      expect(result.stdoutHeldAfterExit).toBe(true);
      expect(onOutputEventMock).toHaveBeenCalledWith(stdoutEvent('before'));
    });

    it('does not report a held stdout when only stderr stays open past the drain', async () => {
      // A helper that silenced its stdout but kept stderr: what the caller
      // reads from stdout is complete.
      // stdout は閉じたが stderr を保持したままの補助プロセスの場合: 呼び出し側が stdout から読む内容は完全である
      // （よって stdoutHeldAfterExit は付けない）。
      const { result } = await simulateExecution(
        'stderr-held',
        (cp) => {
          emitOut('before');
          cp.stdout?.emit('end');
          cp.emit('exit', 0, null);
          // No 'close': the helper holds stderr.
          // 'close' は来ない: 補助プロセスが stderr を保持している。
        },
        { streamStdout: true },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdoutHeldAfterExit).toBeUndefined();
    });

    // 【補足】ストリーミング時は出力イベントには全文（'abcdef'）を流しつつ、保持する結果は上限（1 バイト）で切って通知文を付ける。
    it('reports capture-limit notice for streaming child_process output', async () => {
      const { result } = await runChunks(
        'streaming-large-output',
        ['abcdef'],
        { ...shellExecutionConfig, maxBufferedOutputBytes: 1 },
        { streamStdout: true },
      );

      expect(onOutputEventMock).toHaveBeenCalledWith(stdoutEvent('abcdef'));
      expect(result.rawOutput.length).toBe(1);
      expect(result.output).toContain(CAP_NOTICE);
    });

    // 【補足】保持できた 1 バイトが改行だけで、整形後の本文が空になる場合は、通知文だけを出力にする（先頭の空行を出さない）。
    it('emits only the capture-limit notice when stripped captured output is empty', async () => {
      const { result } = await runChunks('empty-captured-output', ['\nabc'], {
        ...shellExecutionConfig,
        maxBufferedOutputBytes: 1,
      });

      expect(result.rawOutput.length).toBe(1);
      expect(result.output).toMatch(
        /^\[Output exceeded the maximum captured size/,
      );
    });

    // 【補足】child_process 経路では出力が無ければ出力イベントを 1 回も出さない（PTY 経路は空画面を 1 回出す点が異なる）。
    it('should handle commands with no output', async () => {
      const { result } = await runChunks('touch file', []);

      expect(result.output.trim()).toBe('');
      expect(onOutputEventMock).not.toHaveBeenCalled();
    });
  });

  // 【補足】child_process 経路の失敗系。シグナル名 'SIGTERM' は結果では番号（15）に変換される点、
  // spawn の 'error' イベントは result.error に入る点を確認する。
  describe('Failed Execution', () => {
    it('should capture a non-zero exit code and format output correctly', async () => {
      const { result } = await simulateExecution('a-bad-command', () => {
        emitOut('command not found', 'stderr');
        finish(127);
      });

      expect(result.exitCode).toBe(127);
      expect(result.output.trim()).toBe('command not found');
      expect(result.error).toBeNull();
    });

    it('should capture a termination signal', async () => {
      const { result } = await simulateExecution('long-process', () =>
        finish(null, 'SIGTERM'),
      );

      expect(result.exitCode).toBeNull();
      expect(result.signal).toBe(15);
    });

    it('should handle a spawn error', async () => {
      const spawnError = new Error('spawn EACCES');
      const { result } = await simulateExecution('protected-cmd', (cp) => {
        cp.emit('error', spawnError);
        finish(1);
      });

      expect(result.error).toBe(spawnError);
      expect(result.exitCode).toBe(1);
    });

    it('handles errors that do not fire the exit event', async () => {
      const error = new Error('spawn abc ENOENT');
      const { result } = await simulateExecution('touch cat.jpg', (cp) => {
        // 【補足】コマンドが見つからない（ENOENT）場合、Node は 'exit' を出さずに 'error' と 'close' だけを出すことがある。
        cp.emit('error', error); // No exit event is fired. （exit イベントは発火しない）
        cp.emit('close', 1, null);
      });

      expect(result.error).toBe(error);
      expect(result.exitCode).toBe(1);
    });
  });

  // 【補足】child_process 経路の中断テスト群。Linux はプロセスグループへ SIGTERM（応答しなければ SIGKILL）、
  // Windows は taskkill を非同期 spawn し、失敗したら child.kill('SIGKILL') にフォールバックする。
  // describe.each で同じテストを OS ごとに実行する（'$platform' はテスト名へのプロパティ埋め込み）。
  describe('Aborting Commands', () => {
    describe.each([
      {
        platform: 'linux',
        expectedSignal: 'SIGTERM',
        expectedExit: { signal: 'SIGKILL' as const },
      },
      {
        platform: 'win32',
        expectedExit: { code: 1 },
      },
    ])('on $platform', ({ platform, expectedSignal, expectedExit }) => {
      it('should abort a running process and set the aborted flag', async () => {
        mockPlatform.mockReturnValue(platform);

        const { result } = await simulateExecution('sleep 10', (_cp, ac) => {
          ac.abort();
          if (expectedExit.signal) finish(null, expectedExit.signal);
          if (typeof expectedExit.code === 'number') finish(expectedExit.code);
        });

        expect(result.aborted).toBe(true);

        if (platform === 'linux') {
          expect(mockProcessKill).toHaveBeenCalledWith(
            ...groupKill(expectedSignal),
          );
        } else {
          expect(mockCpSpawn).toHaveBeenCalledWith(
            ...taskkill(mockChildProcess.pid),
          );
        }
      });
    });

    // Cancel on win32 and check the aborted flag. performCancelKill's taskkill
    // gets its own emitter, so its 'error' / 'exit' fire in isolation from the
    // shell child's 'error' handler.
    //
    // 日本語
    // win32 で中断し、aborted フラグを確認する。performCancelKill の taskkill には専用の EventEmitter を返すので、
    // その 'error' / 'exit' はシェルの子プロセスの 'error' ハンドラとは独立に発火できる。
    // 【補足】spawn の 1 回目はシェル、2 回目は taskkill の戻り値になるよう mockReturnValueOnce を順に積んでいる。
    const cancelWithTaskkill = async (
      drive: (taskkillProc: EventEmitter) => void,
    ) => {
      mockPlatform.mockReturnValue('win32');
      const taskkillProc = new EventEmitter();
      mockCpSpawn.mockReturnValueOnce(mockChildProcess); // shell （シェル本体）
      mockCpSpawn.mockReturnValueOnce(taskkillProc); // performCancelKill taskkill （performCancelKill が起動する taskkill）
      const { result } = await simulateExecution('sleep 10', (_cp, ac) => {
        ac.abort();
        drive(taskkillProc);
      });
      expect(result.aborted).toBe(true);
    };

    it('win32 cancel falls back to child.kill when taskkill cannot launch', async () => {
      await cancelWithTaskkill((taskkillProc) => {
        // taskkill could not launch -> async 'error' event (not a throw).
        // taskkill を起動できなかった → 非同期の 'error' イベントになる（例外ではない）。
        taskkillProc.emit('error', new Error('spawn taskkill ENOENT'));
        // The child.kill() fallback makes the real child exit; settle it.
        // フォールバックの child.kill() で実際の子プロセスは終了するので、その終了を模擬して確定させる。
        finish(1);
      });

      // Without the fallback the abort hangs for an exit that never comes.
      // See #5873.
      // フォールバックが無いと、来るはずのない終了を待って中断処理がハングする。#5873 参照。
      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('win32 cancel falls back to child.kill when taskkill exits non-zero', async () => {
      await cancelWithTaskkill((taskkillProc) => {
        // taskkill launched but failed (e.g. access denied on an elevated
        // child): non-zero exit, no 'error' event.
        // taskkill は起動したが失敗した（例: 管理者権限で動く子プロセスに対するアクセス拒否）: 非 0 で終了し、'error' は出ない。
        taskkillProc.emit('exit', 1);
        finish(1);
      });

      // Else the cancel hangs (no 'error', child still alive). See #5873.
      // そうしないと中断がハングする（'error' は来ず、子プロセスは生きたまま）。#5873 参照。
      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('win32 cancel does NOT fall back to child.kill when taskkill exits 0', async () => {
      await cancelWithTaskkill((taskkillProc) => {
        // taskkill killed the tree (exit 0): no fallback. Pins the
        // `if (code !== 0)` guard against removal or inversion.
        // taskkill がツリーを kill できた（exit 0）: フォールバックしない。`if (code !== 0)` の条件が
        // 削除・反転されないように固定する。
        taskkillProc.emit('exit', 0);
        finish(1);
      });

      expect(mockChildProcess.kill).not.toHaveBeenCalled();
    });

    it('win32 cancel does NOT fall back to child.kill when the child already exited', async () => {
      await cancelWithTaskkill((taskkillProc) => {
        // The child exits BEFORE a slow taskkill reports failure...
        // 遅い taskkill が失敗を報告する「前に」子プロセスが終了する……
        finish();
        // ...so no child.kill on a dead (maybe pid-reused) child: pins the
        // `if (!exited)` guard.
        // ……ので、死んだ（pid が再利用されたかもしれない）子プロセスに child.kill はしない: `if (!exited)` の条件を固定する。
        taskkillProc.emit('error', new Error('spawn taskkill ENOENT'));
      });

      expect(mockChildProcess.kill).not.toHaveBeenCalled();
    });

    it('signal.reason = { kind: "cancel" } still tree-kills (same as default)', async () => {
      const { result } = await simulateExecution('sleep 10', (_cp, ac) => {
        ac.abort({ kind: 'cancel' } satisfies ShellAbortReason);
        finish(null, 'SIGKILL');
      });

      expect(result.aborted).toBe(true);
      expect(result.promoted).toBeUndefined();
      // Default kill path: 'cancel' is not routed as background.
      // 既定の kill 経路: 'cancel' はバックグラウンド扱いにならない。
      expect(mockProcessKill).toHaveBeenCalledWith(...groupKill('SIGTERM'));
    });

    it('signal.reason = { kind: "background" } skips kill and resolves with promoted: true (and aborted: false per design question 7)', async () => {
      // No 'exit': the child is still alive after the promote, so the result
      // must come from the abort handler's own immediate resolve.
      // 'exit' は来ない: 昇格後も子プロセスは生きているので、結果は中断ハンドラ自身が即座に resolve したものでなければならない。
      const { result } = await simulateExecution(
        'tail -f /tmp/never.log',
        (_cp, ac) => {
          // Output first, so the snapshot has content.
          // スナップショットに内容が入るよう、先に出力しておく。
          emitOut('line1\nline2\n');
          ac.abort(bg('bg_test123'));
        },
      );

      // See PTY equivalent test for the rationale on `aborted: false`.
      // `aborted: false` の理由は PTY 版の同等テストを参照。
      expect(result.aborted).toBe(false);
      expect(result.promoted).toBe(true);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
      expect(result.error).toBeNull();
      expect(result.pid).toBe(mockChildProcess.pid);
      // Output up to the promote is the snapshot seeding the caller's
      // BackgroundShellEntry output file; the kill path did NOT run.
      // 昇格時点までの出力は、呼び出し側の BackgroundShellEntry の出力ファイルの初期内容となるスナップショット。
      // kill の経路は実行されていない。
      expect(result.output).toContain('line1');
      expect(result.output).toContain('line2');
      expect(mockProcessKill).not.toHaveBeenCalledWith(...groupKill('SIGTERM'));
      expect(mockProcessKill).not.toHaveBeenCalledWith(...groupKill('SIGKILL'));
      expect(mockChildProcess.kill).not.toHaveBeenCalled();
    });

    it('post-promotion: stdout / stderr data is no longer routed to onOutputEvent (handoff boundary)', async () => {
      // Ownership contract: without off()'ing the stdout / stderr handlers at
      // promote, post-promote bytes re-enter handleOutput and either hit the
      // finalized decoder (TypeError crash) or reach the foreground
      // onOutputEvent (ownership leak / duplicated emit).
      // 所有権の契約: 昇格時に stdout / stderr のハンドラを off() しないと、昇格後のバイトが handleOutput に再び入り、
      // 終了処理済みのデコーダに当たる（TypeError でクラッシュ）か、フォアグラウンドの onOutputEvent に届く
      // （所有権の漏れ / 二重通知）。
      // 【補足】一方で、他者（呼び出し側）が付けた 'end' リスナーは外さずに残すことも確認している。
      const stdoutEndObserver = vi.fn();
      const stderrEndObserver = vi.fn();
      mockChildProcess.stdout?.on('end', stdoutEndObserver);
      mockChildProcess.stderr?.on('end', stderrEndObserver);
      const { result } = await simulateExecution(
        'tail -f /tmp/never.log',
        (cp, ac) => {
          emitOut('pre-promote\n');
          ac.abort(bg('bg_test123'));
          expect(cp.stdout?.listeners('end')).toEqual([stdoutEndObserver]);
          expect(cp.stderr?.listeners('end')).toEqual([stderrEndObserver]);
          // More data on the live streams: no onOutputEvent, no decoder throw.
          // 生きているストリームにさらにデータが来ても: onOutputEvent は呼ばれず、デコーダも例外を投げない。
          const eventCountAtPromote = onOutputEventMock.mock.calls.length;
          emitOut('post-promote-stdout\n');
          emitOut('post-promote-stderr\n', 'stderr');
          expect(onOutputEventMock.mock.calls.length).toBe(eventCountAtPromote);
          cp.stdout?.emit('end');
          cp.stderr?.emit('end');
          expect(stdoutEndObserver).toHaveBeenCalledOnce();
          expect(stderrEndObserver).toHaveBeenCalledOnce();
        },
      );

      expect(result.promoted).toBe(true);
      expect(result.output).toContain('pre-promote');
      expect(result.output).not.toContain('post-promote-stdout');
      expect(result.output).not.toContain('post-promote-stderr');
    });

    it('post-exit race: background-promote refuses if child is already terminal (exitCode/signalCode non-null)', async () => {
      // The child may exit (exitCode set) before Node delivers 'exit'; a
      // promote then would detach our exit listener and hand the caller an
      // inert pid as `promoted: true`. Production checks exitCode / signalCode
      // first and lets the pending exit handler resolve with the real info.
      //
      // 日本語
      // 子プロセスは、Node が 'exit' を届ける前に終了（exitCode が設定済み）していることがある。そこで昇格すると
      // こちらの exit リスナーを外してしまい、既に動いていない pid を `promoted: true` として呼び出し側に渡すことになる。
      // 本番コードは先に exitCode / signalCode を確認し、保留中の exit ハンドラが本当の情報で resolve するのに任せる。
      const { result } = await simulateExecution(
        'fast-and-cancelled',
        (cp, ac) => {
          // Exited, with its 'exit' emit queued behind the abort dispatch.
          // 終了済みだが、その 'exit' の emit は中断の処理の後ろに並んでいる状態。
          Object.defineProperty(cp, 'exitCode', {
            value: 0,
            writable: true,
            configurable: true,
          });
          ac.abort(bg('bg_test123'));
          finish();
        },
      );

      // The normal exit shape, not the promoted one.
      // 昇格の形ではなく、通常終了の形の結果になる。
      expect(result.promoted).toBeUndefined();
      expect(result.aborted).toBe(true); // abortSignal.aborted is still true （abortSignal.aborted は true のまま）
      expect(result.exitCode).toBe(0);
    });

    it('post-promotion: child exit does NOT re-resolve the result with a non-promoted shape', async () => {
      // A later child exit must not re-resolve: promote off()'d our exit
      // listener, and a Promise resolves only once anyway.
      // 後から子プロセスが終了しても結果を再 resolve してはならない: 昇格でこちらの exit リスナーは off() 済みであり、
      // そもそも Promise は 1 回しか resolve しない。
      const { result } = await simulateExecution(
        'tail -f /tmp/never.log',
        (_cp, ac) => {
          ac.abort(bg('bg_test123'));
          finish(42);
        },
      );

      expect(result.promoted).toBe(true);
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBeNull();
    });

    it('PR-2.5 child_process: post-promote stdout/stderr forward to postPromote.onData with SEPARATE decoders', async () => {
      // Separate decoders: a shared one corrupts interleaved multibyte UTF-8
      // (the continuation-byte state machine assumes one byte source).
      // デコーダは別々にする: 共有すると、交互に届くマルチバイトの UTF-8 が壊れる
      // （継続バイトを追う状態機械は、バイトの供給元が 1 つであることを前提にしているため）。
      const events: Array<{ type: string; chunk?: string | unknown }> = [];
      const { result } = await simulateExecution(
        'tail -f',
        (_cp, ac) => {
          ac.abort(bg('bg_cp_data'));
          emitOut('post-promote-stdout\n');
          emitOut('post-promote-stderr\n', 'stderr');
        },
        { postPromote: { onData: (event) => events.push(event) } },
      );
      expect(result.promoted).toBe(true);
      const dataChunks = dataChunksOf(events);
      expect(dataChunks).toContain('post-promote-stdout\n');
      expect(dataChunks).toContain('post-promote-stderr\n');
    });

    it('PR-2.5 child_process: onSettle fires on `close` (NOT `exit`) so late chunks land before the registry transitions', async () => {
      // Data can arrive between 'exit' and 'close'; settling on 'exit' has the
      // caller close its output and transition the registry first, dropping
      // those chunks (truncated logs).
      // 'exit' と 'close' の間にもデータは届きうる。'exit' で settle すると、呼び出し側が先に出力を閉じて
      // 登録簿（registry）の状態を遷移させてしまい、それらのチャンクを取りこぼす（ログが途中で切れる）。
      const events: Array<{ type: string; chunk?: string | unknown }> = [];
      const settles: ShellPostPromoteSettleInfo[] = [];
      const { result } = await simulateExecution(
        'cmd',
        (cp, ac) => {
          ac.abort(bg('bg_cp_close'));
          // 'exit' (settled too early in PR-1 of PR-2.5), a late chunk, then
          // 'close', the only event that settles.
          // 'exit'（PR-2.5 の PR-1 ではここで早すぎる settle をしていた）、遅れて届くチャンク、
          // そして settle を起こす唯一のイベントである 'close' の順に発火する。
          cp.emit('exit', 0, null);
          emitOut('late-chunk\n');
          cp.emit('close', 0, null);
        },
        {
          postPromote: {
            onData: (event) => events.push(event),
            onSettle: (info) => settles.push(info),
          },
        },
      );
      expect(result.promoted).toBe(true);
      expect(dataChunksOf(events)).toContain('late-chunk\n');
      expect(settles).toHaveLength(1);
      expect(settles[0].exitCode).toBe(0);
      expect(settles[0].signal).toBeNull();
    });

    // 【補足】昇格後に子プロセスの 'error' が来たら、error 付き・終了コード/シグナル null で onSettle に通知する。
    it('PR-2.5 child_process: post-promote spawn error routes to onSettle with error populated', async () => {
      const settles: ShellPostPromoteSettleInfo[] = [];
      const { result } = await simulateExecution(
        'cmd',
        (cp, ac) => {
          ac.abort(bg('bg_cp_err'));
          cp.emit('error', new Error('post-promote spawn boom'));
        },
        { postPromote: { onSettle: (info) => settles.push(info) } },
      );
      expect(result.promoted).toBe(true);
      expect(settles).toHaveLength(1);
      expect(settles[0].error?.message).toBe('post-promote spawn boom');
      expect(settles[0].exitCode).toBeNull();
      expect(settles[0].signal).toBeNull();
    });

    it('PR-2.5 wave-4 (T1): post-promote `error` followed by `close` fires onSettle EXACTLY ONCE', async () => {
      // Double-fire regression: 'close' and 'error' each called
      // `onPostSettle`, so a spawn error plus the automatic 'close' settled
      // twice, racing the caller's `transitionRegistry`. Both now go through
      // the `firePostSettle` latch (as on the PTY path).
      //
      // 日本語
      // 二重発火の回帰テスト: 以前は 'close' と 'error' がそれぞれ `onPostSettle` を呼んでいたため、spawn エラーと
      // それに続く自動の 'close' で 2 回 settle し、呼び出し側の `transitionRegistry` と競合していた。現在はどちらも
      // （PTY 経路と同様に）`firePostSettle` のラッチを通る。
      const settles: ShellPostPromoteSettleInfo[] = [];
      const { result } = await simulateExecution(
        'cmd',
        (cp, ac) => {
          ac.abort(bg('bg_cp_double'));
          cp.emit('error', new Error('error first'));
          // Node child_process always emits 'close' even after an error;
          // pre-fix this settled a second time.
          // Node の child_process はエラーの後でも必ず 'close' を出す。修正前はここで 2 回目の settle が起きていた。
          cp.emit('close', 1, null);
        },
        { postPromote: { onSettle: (info) => settles.push(info) } },
      );
      expect(result.promoted).toBe(true);
      expect(settles).toHaveLength(1);
      expect(settles[0].error?.message).toBe('error first');
    });

    it('PR-2.5 wave-4 (T3): onData-only caller still gets decoder flush on close (no trailing multibyte loss)', async () => {
      // T3: close was installed only with `onSettle`, so an onData-only caller
      // lost the trailing flush and a split UTF-8 character could vanish. close
      // now comes with ANY postPromote handler; onData implies the flush.
      // T3: 以前は close リスナーが `onSettle` 指定時にしか付かなかったので、onData だけの呼び出し側は末尾の flush
      // （デコーダに残ったバイトの吐き出し）を失い、分割された UTF-8 の文字が消えることがあった。現在は postPromote の
      // どのハンドラがあっても close リスナーが付き、onData があれば flush も行う。
      const dataChunks: ShellOutputEvent[] = [];
      const { result } = await simulateExecution(
        'cmd',
        (cp, ac) => {
          ac.abort(bg('bg_cp_t3'));
          // € = 0xE2 0x82 0xAC split across chunks; close triggers the flush.
          // €（0xE2 0x82 0xAC）をチャンクに分けて送る。close で flush が起きる。
          emitOut(Buffer.from([0xe2]));
          emitOut(Buffer.from([0x82, 0xac]));
          cp.emit('close', 0, null);
        },
        // NO onSettle: the close handler must still flush.
        // onSettle なし: それでも close ハンドラは flush しなければならない。
        { postPromote: { onData: (event) => dataChunks.push(event) } },
      );
      expect(result.promoted).toBe(true);
      const joined = dataChunks
        .map((d) =>
          d.type === 'data' && typeof d.chunk === 'string' ? d.chunk : '',
        )
        .join('');
      expect(joined).toContain('€');
    });

    it('PR-2.5 wave-4 (T6): onData-only caller has post-promote `error` listener (does not crash CLI)', async () => {
      // T6: the post-promote 'error' listener was gated on `onSettle`, so an
      // onData-only caller had none and a spawn error crashed Node (unhandled
      // 'error'). ANY postPromote handler now attaches one.
      // T6: 以前は昇格後の 'error' リスナーが `onSettle` 指定時にしか付かず、onData だけの呼び出し側では
      // リスナーが無いため、spawn エラーで Node が落ちていた（未処理の 'error'）。現在は postPromote のどのハンドラでも付く。
      const dataChunks: ShellOutputEvent[] = [];
      const { result } = await simulateExecution(
        'cmd',
        (cp, ac) => {
          ac.abort(bg('bg_cp_t6'));
          expect(() =>
            cp.emit('error', new Error('post-promote err')),
          ).not.toThrow();
          // child_process auto-emits 'close' after 'error'.
          // child_process は 'error' の後に自動的に 'close' を出す。
          cp.emit('close', null, null);
        },
        // NO onSettle, but the error must still be handled (no crash).
        // onSettle なし: それでもエラーは処理されなければならない（クラッシュしない）。
        { postPromote: { onData: (event) => dataChunks.push(event) } },
      );
      expect(result.promoted).toBe(true);
    });

    it('PR-2.5 wave-4 (T7): onSettle-only caller has stdout/stderr resumed (child does not block on full pipes)', async () => {
      // T7: with `onSettle` but no `onData` the Readables stayed paused, the OS
      // pipe filled (~64KB on Linux), the child blocked on write, and 'close' /
      // onSettle never fired. The no-onData branch now resume()s both streams.
      // T7: `onSettle` はあるが `onData` が無い場合、Readable（読み取りストリーム）が一時停止のまま残り、OS のパイプ
      // （Linux で約 64KB）が満杯になって子プロセスが書き込みでブロックし、'close' / onSettle が永遠に来なかった。
      // 現在は onData なしの分岐で両ストリームを resume()（データを読み捨てて流し続ける）する。
      const settles: ShellPostPromoteSettleInfo[] = [];
      const stdoutResumeSpy = vi.fn();
      const stderrResumeSpy = vi.fn();
      const { result } = await simulateExecution(
        'cmd',
        (cp, ac) => {
          if (cp.stdout) cp.stdout.resume = stdoutResumeSpy;
          if (cp.stderr) cp.stderr.resume = stderrResumeSpy;
          ac.abort(bg('bg_cp_t7'));
          cp.emit('close', 0, null);
        },
        // NO onData, but stdout/stderr must still be resumed.
        // onData なし: それでも stdout/stderr は resume されなければならない。
        { postPromote: { onSettle: (info) => settles.push(info) } },
      );
      expect(result.promoted).toBe(true);
      expect(stdoutResumeSpy).toHaveBeenCalled();
      expect(stderrResumeSpy).toHaveBeenCalled();
      expect(settles).toHaveLength(1);
    });

    // 【補足】Linux で SIGTERM に応答しないプロセスには、一定時間（ここでは 250ms 経過時点で確認）後に
    // SIGKILL へ格上げしてプロセスグループごと強制終了する。結果の signal は 9（SIGKILL）。
    it('should gracefully attempt SIGKILL on linux if SIGTERM fails', async () => {
      mockPlatform.mockReturnValue('linux');
      vi.useFakeTimers();

      // Drive the timeline by hand: don't await the result before escalation.
      // 時間の進行は手動で行う: SIGKILL への格上げより前に結果を await しない（await すると偽タイマーが進まず止まる）。
      const abortController = new AbortController();
      const handle = await exec('unresponsive_process', {
        signal: abortController.signal,
        config: {},
      });

      abortController.abort();

      expect(mockProcessKill).toHaveBeenCalledWith(...groupKill('SIGTERM'));

      await vi.advanceTimersByTimeAsync(250);
      expect(mockProcessKill).toHaveBeenCalledWith(...groupKill('SIGKILL'));

      finish(null, 'SIGKILL');
      const result = await handle.result;

      vi.useRealTimers();

      expect(result.aborted).toBe(true);
      expect(result.signal).toBe(9);
    });
  });

  // 【補足】child_process 経路のバイナリ出力。こちらでは binary_detected を 1 回だけ通知する（PTY 経路と異なり
  // 既定では binary_progress を出さない）。ストリーミング中にバイナリを検出した後は data イベントを出さない。
  describe('Binary Output', () => {
    it('should detect binary output and switch to progress events', async () => {
      mockIsBinary.mockReturnValueOnce(true);
      const binaryChunk1 = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const binaryChunk2 = Buffer.from([0x0d, 0x0a, 0x1a, 0x0a]);

      const { result } = await simulateExecution('cat image.png', () => {
        emitOut(binaryChunk1);
        emitOut(binaryChunk2);
        finish();
      });

      expect(result.rawOutput).toEqual(
        Buffer.concat([binaryChunk1, binaryChunk2]),
      );
      expect(onOutputEventMock).toHaveBeenCalledTimes(1);
      expect(onOutputEventMock.mock.calls[0][0]).toEqual({
        type: 'binary_detected',
      });
    });

    it('should not emit data events after binary is detected', async () => {
      mockIsBinary.mockImplementation((buffer) => buffer.includes(0x00));

      await runChunks(
        'cat mixed_file',
        [Buffer.from([0xe2]), Buffer.from([0x00, 0x01, 0x02])],
        shellExecutionConfig,
        { streamStdout: true },
      );

      const eventTypes = onOutputEventMock.mock.calls.map(
        (call: [ShellOutputEvent]) => call[0].type,
      );
      const binaryIndex = eventTypes.indexOf('binary_detected');
      expect(binaryIndex).toBeGreaterThanOrEqual(0);
      expect(eventTypes.slice(binaryIndex + 1)).not.toContain('data');
    });
  });

  describe('Platform-Specific Behavior', () => {
    afterEach(() => {
      useShell(BASH_SHELL);
    });

    // 【補足】child_process 経路の OS 別起動オプション。Windows では detached: false（Windows の detached は新しい
    // コンソール窓を開く意味になるため）、windowsHide: true。cmd.exe は windowsVerbatimArguments: true
    // （Node による引数の自動クォートを止め、cmd 独自の解釈に任せる）、PowerShell は false。
    const exitAndClose: Simulation = () => finish();

    const windowsSpawn = (windowsVerbatimArguments: boolean) =>
      expect.objectContaining({
        detached: false,
        windowsHide: true,
        windowsVerbatimArguments,
      });

    it.each<[string, string[], string, string[], unknown]>([
      // cmd.exe commands on Windows are prefixed with chcp 65001 for UTF-8
      // Windows の cmd.exe のコマンドには、UTF-8 にするための chcp 65001 が前置される
      [
        'should use cmd.exe with chcp 65001 UTF-8 prefix on Windows',
        CMD_SHELL,
        'dir "foo bar"',
        ['/d', '/s', '/c', `${CHCP} 65001 >nul 2>nul & dir "foo bar"`],
        windowsSpawn(true),
      ],
      [
        'should not apply UTF-8 prefix for Git Bash on Windows via child_process',
        GIT_BASH_SHELL,
        'echo hello',
        ['-c', 'echo hello'],
        expect.any(Object),
      ],
      [
        'should use PowerShell with UTF-8 prefix without windowsVerbatimArguments on Windows',
        POWERSHELL_SHELL,
        PS_COMMAND,
        PS_UTF8_ARGS,
        windowsSpawn(false),
      ],
    ])('%s', async (_title, shell, command, args, spawnOptions) => {
      mockPlatform.mockReturnValue('win32');
      useShell(shell);
      await simulateExecution(command, exitAndClose);

      expect(mockCpSpawn).toHaveBeenCalledWith(shell[0], args, spawnOptions);
    });

    it('should normalize PATH-like env keys on Windows for child_process fallback', async () => {
      mockPlatform.mockReturnValue('win32');
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      setupConflictingPathEnv();

      await simulateExecution('dir', exitAndClose);

      expectNormalizedWindowsPathEnv(mockCpSpawn.mock.calls[0][2].env);
    });

    // 【補足】次の 2 件: PTY 経路と同様のページャ設定の検証。vi.stubEnv で GIT_PAGER を未設定にした上で、
    // child_process 経路では GIT_PAGER を勝手に追加しないことも確認している。
    it('does not inject Unix pager defaults into Windows child_process env when unset', async () => {
      mockPlatform.mockReturnValue('win32');
      useShell(CMD_SHELL);

      vi.stubEnv('GIT_PAGER', undefined);
      await simulateExecution(
        'echo hello',
        exitAndClose,
        {},
        shellExecutionConfigWithoutPager,
      );

      const spawnOptions = mockCpSpawn.mock.calls[0][2];
      expect(spawnOptions.env['PAGER']).toBe('');
      expect(spawnOptions.env['GIT_PAGER']).toBeUndefined();
    });

    it('preserves explicit pager configuration in Windows child_process env', async () => {
      mockPlatform.mockReturnValue('win32');
      useShell(CMD_SHELL);

      vi.stubEnv('GIT_PAGER', undefined);
      await simulateExecution('echo hello', exitAndClose);

      const spawnOptions = mockCpSpawn.mock.calls[0][2];
      expect(spawnOptions.env['PAGER']).toBe('cat');
      expect(spawnOptions.env['GIT_PAGER']).toBeUndefined();
    });

    it('should use bash and detached process group on Linux', async () => {
      mockPlatform.mockReturnValue('linux');
      await simulateExecution('ls "foo bar"', exitAndClose);

      expect(mockCpSpawn).toHaveBeenCalledWith(
        'bash',
        ['-c', 'ls "foo bar"'],
        expect.objectContaining({
          detached: true,
        }),
      );
    });
  });
});

// 【補足】実行方式（PTY / child_process / 何も起動しない 'none'）の選択ロジックのテスト群。
// - 既に中断済みの signal なら、どちらの方式でも何も起動せず executionMethod: 'none'
// - PTY 実装の取得（getPty）や xterm の読み込み中に中断されたら、その後に取得が完了しても起動しない
// - usePty と PTY 実装の有無に応じて PTY / child_process を選ぶ（結果の executionMethod に PTY 実装名が入る）
describe('ShellExecutionService execution method selection', () => {
  let mockPtyProcess: ReturnType<typeof makePty>;
  let mockChildProcess: MockChild;

  beforeEach(() => {
    vi.clearAllMocks();
    onOutputEventMock = vi.fn();
    mockPtyProcess = makePty();
    mockPtySpawn.mockReturnValue(mockPtyProcess);
    mockGetPty.mockResolvedValue({
      module: { spawn: mockPtySpawn },
      name: 'mock-pty',
    });
    // Same exit-state shape as the child_process fallback block, so a future
    // promote test here doesn't trip the `child.exitCode !== null` race guard.
    // child_process フォールバックのブロックと同じ終了状態の形にしておく。将来ここに昇格のテストを足しても、
    // `child.exitCode !== null` の競合ガードに引っかからないようにするため。
    mockChildProcess = makeChild(54321);
    mockCpSpawn.mockReturnValue(mockChildProcess);
  });

  it.each([
    { shouldUseNodePty: true, label: 'PTY' },
    { shouldUseNodePty: false, label: 'child_process' },
  ])(
    'does not spawn through $label when the signal is already aborted',
    async ({ shouldUseNodePty }) => {
      const handle = await exec('test command', {
        signal: AbortSignal.abort(),
        usePty: shouldUseNodePty,
      });
      const result = await handle.result;

      expect(handle.pid).toBeUndefined();
      expect(result).toMatchObject({
        aborted: true,
        pid: undefined,
        executionMethod: 'none',
        output: '',
      });
      expect(mockGetPty).not.toHaveBeenCalled();
      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(mockCpSpawn).not.toHaveBeenCalled();
    },
  );

  // 【補足】getPty が保留中に中断されたら即座に 'none' で返し、AbortSignal に付けたリスナーも外す（リーク防止）。
  // その後 getPty が遅れて resolve / reject しても、何も起動しないことを確認する。
  it.each(['resolve', 'reject'] as const)(
    'returns on abort while getPty is pending and ignores its late %s',
    async (settlement) => {
      let resolvePty: ((value: null) => void) | undefined;
      let rejectPty: ((reason: Error) => void) | undefined;
      mockGetPty.mockReturnValue(
        new Promise((resolve, reject) => {
          resolvePty = resolve;
          rejectPty = reject;
        }),
      );
      const abortController = new AbortController();
      const removeAbortListener = vi.spyOn(
        abortController.signal,
        'removeEventListener',
      );
      const handlePromise = exec('test command', {
        signal: abortController.signal,
      });

      abortController.abort();
      const handle = await handlePromise;
      expect((await handle.result).executionMethod).toBe('none');
      expect(removeAbortListener).toHaveBeenCalledWith(
        'abort',
        expect.any(Function),
      );
      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(mockCpSpawn).not.toHaveBeenCalled();

      if (settlement === 'resolve') {
        resolvePty?.(null);
      } else {
        rejectPty?.(new Error('late PTY failure'));
      }
      await Promise.resolve();
      await Promise.resolve();

      expect(mockPtySpawn).not.toHaveBeenCalled();
      expect(mockCpSpawn).not.toHaveBeenCalled();
    },
  );

  it('does not spawn when aborted while xterm is loading', async () => {
    let resolveXterm:
      | ((value: { Terminal: typeof Terminal }) => void)
      | undefined;
    mockLoadXtermHeadless.mockReturnValue(
      new Promise((resolve) => {
        resolveXterm = resolve;
      }),
    );
    const abortController = new AbortController();
    const handlePromise = exec('test command', {
      signal: abortController.signal,
    });

    await vi.waitFor(() => {
      expect(mockLoadXtermHeadless).toHaveBeenCalledOnce();
    });
    abortController.abort();
    resolveXterm?.({ Terminal });

    const handle = await handlePromise;
    expect(await handle.result).toMatchObject({
      aborted: true,
      pid: undefined,
      executionMethod: 'none',
      output: '',
    });
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockCpSpawn).not.toHaveBeenCalled();
  });

  it('should use node-pty when shouldUseNodePty is true and pty is available', async () => {
    const handle = await exec('test command');

    mockPtyProcess.onExit.mock.calls[0][0]({ exitCode: 0, signal: null });
    const result = await handle.result;

    expect(mockGetPty).toHaveBeenCalled();
    expect(mockPtySpawn).toHaveBeenCalled();
    expect(mockCpSpawn).not.toHaveBeenCalled();
    expect(result.executionMethod).toBe('mock-pty');
  });

  it('should use child_process when shouldUseNodePty is false', async () => {
    const handle = await exec('test command', { usePty: false, config: {} });

    mockChildProcess.emit('exit', 0, null);
    mockChildProcess.emit('close', 0, null);
    const result = await handle.result;

    expect(mockGetPty).not.toHaveBeenCalled();
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockCpSpawn).toHaveBeenCalled();
    expect(result.executionMethod).toBe('child_process');
  });

  it('should fall back to child_process if pty is not available even if shouldUseNodePty is true', async () => {
    mockGetPty.mockResolvedValue(null);

    const handle = await exec('test command');

    mockChildProcess.emit('exit', 0, null);
    mockChildProcess.emit('close', 0, null);
    const result = await handle.result;

    expect(mockGetPty).toHaveBeenCalled();
    expect(mockPtySpawn).not.toHaveBeenCalled();
    expect(mockCpSpawn).toHaveBeenCalled();
    expect(result.executionMethod).toBe('child_process');
  });
});

// 【補足】getShellAbortReasonKind() のテスト群。AbortSignal.reason は任意の値になりうる（文字列・Error・null など）ので、
// 「自身のプロパティとして kind: 'background' を持つときだけ 'background'、それ以外は全部 'cancel'」と防御的に判定する。
// 誤って 'background' と判定すると、中断したはずのプロセスが止まらずに残ってしまうため、安全側（cancel）に倒す。
// プロトタイプ汚染（prototype pollution）や、読み取りで例外を投げる getter/Proxy への耐性も確認する。
describe('getShellAbortReasonKind (defensive abort-reason read)', () => {
  it.each<[string, unknown[]]>([
    [
      "returns 'cancel' for null reason (e.g. plain abortController.abort())",
      [null, undefined],
    ],
    [
      "returns 'cancel' for non-object reasons (string / number / DOMException)",
      // A DOMException-like Error (not the real constructor, same principle):
      // an object reason without an own `kind` is a cancel.
      // DOMException に似た Error（本物のコンストラクタではないが原理は同じ）: 自身の `kind` を持たない
      // オブジェクトの理由は cancel とみなす。
      ['background', 42, true, new Error('aborted')],
    ],
    ["returns 'cancel' for an empty object (no own kind)", [{}]],
    [
      "returns 'cancel' for an unknown kind value (typo / future-untyped variant)",
      [{ kind: 'suspend' }, { kind: 'BACKGROUND' }, { kind: 42 }],
    ],
    ["returns 'cancel' for the canonical cancel reason", [{ kind: 'cancel' }]],
  ])('%s', (_title, reasons) => {
    for (const reason of reasons) {
      expect(getShellAbortReasonKind(reason)).toBe('cancel');
    }
  });

  it("returns 'cancel' when 'kind' lives only on the prototype (pollution defense)", () => {
    const polluted: Record<string, unknown> = Object.create({
      kind: 'background',
    });
    // hasOwnProperty('kind') is false → helper rejects the prototype-only kind
    // hasOwnProperty('kind') は false → プロトタイプにしかない kind は採用しない
    expect(getShellAbortReasonKind(polluted)).toBe('cancel');
  });

  it("returns 'cancel' when reading 'kind' throws (accessor / Proxy trap)", () => {
    const throwingReason = Object.defineProperty({}, 'kind', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('accessor blew up');
      },
    });
    expect(getShellAbortReasonKind(throwingReason)).toBe('cancel');

    const proxyReason = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'kind') throw new Error('proxy trap blew up');
          return undefined;
        },
        getOwnPropertyDescriptor(_target, prop) {
          if (prop === 'kind') {
            return { configurable: true, enumerable: true, value: 'unused' };
          }
          return undefined;
        },
      },
    );
    expect(getShellAbortReasonKind(proxyReason)).toBe('cancel');
  });

  it("returns 'cancel' when the `getOwnPropertyDescriptor` Proxy trap throws", () => {
    // The `hasOwnProperty` probe hits this trap before `kind` is read (so no
    // `get` handler); it used to escape the helper from outside the try, which
    // now wraps both the probe and the read.
    // `hasOwnProperty` による確認は `kind` を読む前にこのトラップを呼ぶ（なので `get` ハンドラは不要）。
    // 以前はこの確認が try の外にあったため例外がヘルパーの外に漏れていた。現在は確認と読み取りの両方を try で囲んでいる。
    const throwingDescriptorProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('getOwnPropertyDescriptor blew up');
        },
      },
    );
    expect(getShellAbortReasonKind(throwingDescriptorProxy)).toBe('cancel');
  });

  it("returns 'background' for the canonical happy-path reason", () => {
    expect(getShellAbortReasonKind({ kind: 'background' })).toBe('background');
    expect(
      getShellAbortReasonKind({ kind: 'background', shellId: 'bg_x' }),
    ).toBe('background');
  });
});

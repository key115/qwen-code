/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  ContentBlock,
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
} from '@agentclientprotocol/sdk';

// 【補足】このファイルの役割: AcpConnection（acpConnection.ts）のユニットテスト。
// AcpConnection は VS Code 拡張が qwen CLI を ACP（Agent Client Protocol）モードの子プロセスとして
// 起動し、標準入出力上の JSON-RPC（ndJSON）でやり取りするための低レベル接続クラス。
// qwenConnectionHandler.ts / qwenAgentManager.ts から使われる。
// 検証する主な観点:
//   - 子プロセス起動オプション（Electron を Node として動かす環境変数、プロセスグループ）
//   - ファイル読み込みエラーの ACP エラーコードへの変換、プロンプト送信の形
//   - 接続状態の判定（isConnected / ensureConnection）
//   - 切断時の段階的終了（stdin を閉じる → 猶予後 SIGTERM → さらに猶予後 SIGKILL / taskkill）
//   - 置き換えられた古い接続からの遅れた応答を無視すること（connection superseded）
// 本物のプロセスは起動せず、child_process の spawn / execFile をモックし、
// private フィールドは `as unknown as 型` のキャストで直接読み書きしている。

// 【補足】spawn / execFile のモック。vi.hoisted で作るので、巻き上げられる vi.mock から参照できる。
const spawnMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.hoisted(() => vi.fn());

// AcpConnection imports AcpFileHandler which imports vscode.
// Mock vscode so it can be resolved without the actual VS Code runtime.
//
// 日本語
// AcpConnection は AcpFileHandler を import し、AcpFileHandler は vscode を import している。
// 実際の VS Code ランタイムが無くても解決できるよう、vscode をモック化する（中身は空でよい）。
vi.mock('vscode', () => ({}));
// 【補足】child_process は本物を残しつつ、spawn と execFile だけをモックに差し替える。
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: spawnMock, execFile: execFileMock };
});

import { AcpConnection } from './acpConnection.js';
import { ACP_ERROR_CODES } from '../constants/acpSchema.js';

// 【補足】テスト用の偽の子プロセス（ChildProcess の一部だけを持つ型）。
// killed / exitCode / signalCode は生存判定に、pid は終了処理（プロセスグループへのシグナル）に、
// stdin は切断時の EOF 送信に使われる。
type MockChild = {
  killed: boolean;
  exitCode: number | null;
  signalCode?: NodeJS.Signals | null;
  pid?: number;
  kill?: (signal?: NodeJS.Signals) => boolean;
  stdin?: {
    destroyed?: boolean;
    writableEnded?: boolean;
    end: () => void;
    once: (event: string, listener: () => void) => unknown;
  } | null;
  stderr?: { on: (event: string, listener: (data: Buffer) => void) => unknown };
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  once?: (event: string, listener: () => void) => unknown;
};

// 【補足】AcpConnection の private メンバーのうち、テストで直接操作するものを並べた型。
// AcpConnection をこの型へキャストすると、TypeScript の private 制限を回避して読み書きできる
// （private はコンパイル時のみの制約で、実行時には普通のプロパティだから）。
type AcpConnectionInternal = {
  child: MockChild | null;
  sdkConnection: unknown;
  sessionId: string | null;
  mapReadTextFileError: (error: unknown, filePath: string) => unknown;
  ensureConnection: () => unknown;
};

// 【補足】AcpConnection を生成し、overrides で内部状態（child や sdkConnection など）を上書きする。
// `Partial<T>` は T の全プロパティを省略可能にした型。Object.assign で一括代入している。
function createConnection(overrides?: Partial<AcpConnectionInternal>) {
  const conn = new AcpConnection() as unknown as AcpConnectionInternal;
  if (overrides) {
    Object.assign(conn, overrides);
  }
  return conn;
}

// 【補足】「生きている」状態の偽の子プロセスを作る（pid=4242、stdin は開いたまま）。
// overrides で一部のプロパティだけ差し替えられる（スプレッド構文 `...overrides` で後勝ち）。
function createMockChild(overrides?: Record<string, unknown>) {
  return {
    killed: false,
    exitCode: null,
    signalCode: null,
    pid: 4242,
    kill: vi.fn().mockReturnValue(true),
    stdin: {
      destroyed: false,
      writableEnded: false,
      end: vi.fn(),
      once: vi.fn(),
    },
    once: vi.fn(),
    ...overrides,
  } as MockChild;
}

// 【補足】子プロセス起動時の spawn オプションの検証。connect() の後半で行う ACP 初期化
// （setupChildProcessHandlers）はモックで即完了させ、spawn に渡された引数だけを調べる。
// spawnMock.mock.calls[0][2] は「1 回目の呼び出しの第 3 引数（options）」。
describe('AcpConnection process spawning', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】CLI は VS Code 自身の実行ファイル（Electron）を Node.js として使って起動するため、
  // ELECTRON_RUN_AS_NODE=1 が必須。親プロセスの環境で空に設定されていても、子には '1' が
  // 渡ることを確認する。QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE は、CLI がこの変数を
  // ユーザー向けのサブプロセスからは取り除き（scrub）、自身の再起動時
  // （packages/cli/src/utils/relaunch.ts）にだけ ELECTRON_RUN_AS_NODE=1 を付け直すための印。
  // vi.stubEnv で一時的に環境変数を書き換え、finally で必ず元に戻す。
  it('runs the managed ACP child in Electron Node mode', async () => {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '');
    vi.stubEnv('QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE', '');
    spawnMock.mockReturnValue(createMockChild());
    const conn = new AcpConnection() as unknown as {
      connect: (cliEntryPath: string) => Promise<void>;
      setupChildProcessHandlers: () => Promise<void>;
    };
    conn.setupChildProcessHandlers = vi.fn().mockResolvedValue(undefined);

    try {
      await conn.connect(process.execPath);
      const options = spawnMock.mock.calls[0]?.[2] as {
        env?: NodeJS.ProcessEnv;
      };

      expect(options.env?.['ELECTRON_RUN_AS_NODE']).toBe('1');
      expect(options.env?.['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE']).toBe('1');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】Linux/macOS では detached: true で新しいプロセスグループを作る。こうすると終了時に
  // `process.kill(-pid, ...)`（負の PID = グループ全体）で、CLI が起動したシェルコマンドなどの
  // 孫プロセスもまとめて終了でき、ゾンビ化・残留を防げる。
  // process.platform は読み取り専用なので、vi.spyOn(..., 'get') でゲッターを差し替えている。
  it('creates a POSIX process group for shutdown escalation', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    spawnMock.mockReturnValue(createMockChild());
    const conn = new AcpConnection() as unknown as {
      connect: (cliEntryPath: string) => Promise<void>;
      setupChildProcessHandlers: () => Promise<void>;
    };
    conn.setupChildProcessHandlers = vi.fn().mockResolvedValue(undefined);

    await conn.connect(process.execPath);

    const options = spawnMock.mock.calls.at(-1)?.[2] as { detached?: boolean };
    expect(options.detached).toBe(true);
  });

  // 【補足】Windows では detach しない（detached: false）。Windows ではプロセスツリーの終了に
  // taskkill /t を使うのでプロセスグループは不要（後述のテスト参照）。
  // 【推測】Windows の detached は別コンソールを割り当てるなど POSIX と意味が異なるため避けている。
  it('does not detach the ACP child on Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    spawnMock.mockReturnValue(createMockChild());
    const conn = new AcpConnection() as unknown as {
      connect: (cliEntryPath: string) => Promise<void>;
      setupChildProcessHandlers: () => Promise<void>;
    };
    conn.setupChildProcessHandlers = vi.fn().mockResolvedValue(undefined);

    await conn.connect(process.execPath);

    const options = spawnMock.mock.calls.at(-1)?.[2] as { detached?: boolean };
    expect(options.detached).toBe(false);
  });
});

// 【補足】CLI からの fs/read_text_file 要求が失敗したときのエラー変換の検証。
// Node.js の ENOENT（ファイルなし）は ACP 仕様のエラーコード RESOURCE_NOT_FOUND を持つ
// RequestError に変換して CLI へ返す。CLI 側はこのコードで「ファイルが無い」と判断できる。
describe('AcpConnection readTextFile error mapping', () => {
  it('maps ENOENT to RESOURCE_NOT_FOUND RequestError', () => {
    const conn = createConnection();
    const enoent = Object.assign(new Error('missing file'), { code: 'ENOENT' });

    expect(() =>
      conn.mapReadTextFileError(enoent, '/tmp/missing.txt'),
    ).toThrowError(
      expect.objectContaining({
        code: ACP_ERROR_CODES.RESOURCE_NOT_FOUND,
      }),
    );
  });

  // 【補足】既に RequestError になっているエラーは包み直さず、同じオブジェクトのまま返す。
  it('keeps non-ENOENT RequestError unchanged', () => {
    const conn = createConnection();
    const requestError = new RequestError(
      ACP_ERROR_CODES.INTERNAL_ERROR,
      'Internal error',
    );

    expect(conn.mapReadTextFileError(requestError, '/tmp/file.txt')).toBe(
      requestError,
    );
  });

  // 【補足】sendPrompt() に ContentBlock の配列（テキスト + 画像へのリンクなど）を渡した場合、
  // テキストに変換せずそのまま ACP の prompt 要求に載せることを確認する。
  // 文字列化してしまうと、貼り付けた画像などの添付をモデルが受け取れなくなる。
  // 応答後にはターン終了（onEndTurn）が通知される。
  it('passes structured ACP prompt blocks through without wrapping them as text', async () => {
    const prompt = vi.fn().mockResolvedValue({});
    const onEndTurn = vi.fn();
    const conn = new AcpConnection() as unknown as {
      sdkConnection: {
        prompt: (params: {
          sessionId: string;
          prompt: ContentBlock[];
        }) => Promise<unknown>;
      };
      sessionId: string | null;
      onEndTurn: (reason?: string) => void;
      sendPrompt: (prompt: string | ContentBlock[]) => Promise<unknown>;
    };
    const promptBlocks: ContentBlock[] = [
      { type: 'text', text: 'Inspect this image' },
      {
        type: 'resource_link',
        name: 'pasted image.png',
        mimeType: 'image/png',
        uri: 'file:///tmp/pasted image.png',
      },
    ];

    conn.sdkConnection = { prompt };
    conn.sessionId = 'session-1';
    conn.onEndTurn = onEndTurn;
    (conn as unknown as AcpConnectionInternal).child = createMockChild();

    await conn.sendPrompt(promptBlocks);

    expect(prompt).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: promptBlocks,
    });
    expect(onEndTurn).toHaveBeenCalled();
  });
});

// 【補足】ユーザーが入力した原文（submittedPrompt）の受け渡しの検証。
//   - オプションなし → prompt 要求に _meta を付けない（展開後の本文から原文を推測したりしない）
//   - submittedPrompt あり → `_meta: { 'qwen.submittedPrompt': 原文 }` を付けて CLI へ送る
// 文字列プロンプトは [{ type: 'text', text }] の 1 ブロックに包んで送られることも確認している。
describe('AcpConnection submitted prompt', () => {
  it('forwards only an explicitly supplied original submission', async () => {
    const prompt = vi.fn().mockResolvedValue({});
    const connection = createConnection({
      child: createMockChild(),
      sdkConnection: { prompt },
      sessionId: 'session-1',
    }) as unknown as AcpConnection;

    await connection.sendPrompt('derived ultracode attachment');
    expect(prompt).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'derived ultracode attachment' }],
    });

    await connection.sendPrompt('derived ultracode attachment', {
      submittedPrompt: 'inspect this file',
    });
    expect(prompt).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'derived ultracode attachment' }],
      _meta: { 'qwen.submittedPrompt': 'inspect this file' },
    });
  });
});

// 【補足】isConnected（ゲッター）は子プロセスの生存状態で判定する。
// child が null、kill 済み（killed）、または自分で終了した（exitCode が設定済み）なら false。
// UI はこの値で「再接続が必要か」を判断する。
describe('AcpConnection.isConnected', () => {
  it('returns true when child is alive', () => {
    const conn = createConnection({
      child: { killed: false, exitCode: null },
    });
    expect((conn as unknown as AcpConnection).isConnected).toBe(true);
  });

  it('returns false when child is null', () => {
    const conn = createConnection({ child: null });
    expect((conn as unknown as AcpConnection).isConnected).toBe(false);
  });

  it('returns false when child was killed', () => {
    const conn = createConnection({
      child: { killed: true, exitCode: null },
    });
    expect((conn as unknown as AcpConnection).isConnected).toBe(false);
  });

  it('returns false when child exited on its own (exitCode set)', () => {
    // 143 = 128 + 15 (SIGTERM)
    // （143 = 128 + 15。シグナル番号 15 の SIGTERM で終了したことを表す慣例的な終了コード）
    const conn = createConnection({
      child: { killed: false, exitCode: 143 },
    });
    expect((conn as unknown as AcpConnection).isConnected).toBe(false);
  });
});

// 【補足】ensureConnection() は ACP 要求を送る各メソッドの冒頭で呼ばれ、
// SDK の接続オブジェクト（sdkConnection）があり、かつ子プロセスが生きている場合だけそれを返す。
// どちらかが欠けていれば 'Not connected to ACP agent' を投げ、死んだプロセスへの送信を防ぐ。
describe('AcpConnection.ensureConnection', () => {
  it('throws when sdkConnection is null', () => {
    const conn = createConnection({
      sdkConnection: null,
      child: { killed: false, exitCode: null },
    });
    expect(() => conn.ensureConnection()).toThrow('Not connected to ACP agent');
  });

  it('throws when process has exited (exitCode set)', () => {
    const conn = createConnection({
      sdkConnection: {},
      child: { killed: false, exitCode: 1 },
    });
    expect(() => conn.ensureConnection()).toThrow('Not connected to ACP agent');
  });

  it('throws when child is null (process exited and cleaned up)', () => {
    const conn = createConnection({
      sdkConnection: {},
      child: null,
    });
    expect(() => conn.ensureConnection()).toThrow('Not connected to ACP agent');
  });

  it('returns sdkConnection when process is alive', () => {
    const fakeSdk = { send: vi.fn() };
    const conn = createConnection({
      sdkConnection: fakeSdk,
      child: { killed: false, exitCode: null },
    });
    expect(conn.ensureConnection()).toBe(fakeSdk);
  });
});

// 【補足】切断（disconnect）と子プロセス終了時の後片付けの検証。disconnect() は次の順で段階的に終了させる:
//   1. 内部状態（child / sdkConnection / sessionId）を即座にクリア
//   2. stdin を閉じる（CLI は EOF を検知して自主的に終了する想定）
//   3. 75 秒（SHUTDOWN_GRACE_MS）待っても生きていれば SIGTERM（Windows は taskkill /f /t）
//   4. さらに 75 秒（SIGTERM_GRACE_MS）待っても生きていれば SIGKILL
// 実時間で 150 秒待つわけにはいかないので、偽タイマー（vi.useFakeTimers）で時間を進めて検証する。
describe('AcpConnection child exit cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    execFileMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('disconnect clears child, sdkConnection, and sessionId', () => {
    const conn = createConnection({
      child: createMockChild(),
      sdkConnection: {},
      sessionId: 'test-session',
    });

    const acpConn = conn as unknown as AcpConnection;
    acpConn.disconnect();

    expect(acpConn.isConnected).toBe(false);
    expect(acpConn.hasActiveSession).toBe(false);
    expect(acpConn.currentSessionId).toBeNull();
  });

  // 【補足】disconnect() 直後は stdin.end() だけを行い、いきなり kill はしない
  // （CLI に会話履歴の保存などを終えて自主終了する機会を与えるため）。
  // stdin の 'error' に空のハンドラーを付けるのは、閉じる途中のエラーで
  // 「未処理の error イベント」として拡張ホストが落ちるのを防ぐため。
  it('disconnect closes stdin before escalating', () => {
    const mockKill = vi.fn();
    const end = vi.fn();
    const stdinOnce = vi.fn();
    const conn = createConnection({
      child: createMockChild({
        kill: mockKill,
        stdin: {
          destroyed: false,
          writableEnded: false,
          end,
          once: stdinOnce,
        },
      }),
      sdkConnection: {},
      sessionId: 'test-session',
    });

    (conn as unknown as AcpConnection).disconnect();
    expect(end).toHaveBeenCalledOnce();
    expect(stdinOnce).toHaveBeenCalledWith('error', expect.any(Function));
    expect(mockKill).not.toHaveBeenCalled();
  });

  // 【補足】pid が無い（起動に失敗した等）場合も stdin は閉じる。ただしシグナルを送る相手が
  // 特定できないので、強制終了用のタイマーは登録しない（vi.getTimerCount() が 0）。
  it('disconnect closes stdin even when the child has no pid', () => {
    const end = vi.fn();
    const conn = createConnection({
      child: createMockChild({
        pid: undefined,
        stdin: {
          destroyed: false,
          writableEnded: false,
          end,
          once: vi.fn(),
        },
      }),
    });

    (conn as unknown as AcpConnection).disconnect();

    expect(end).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】POSIX（Linux/macOS）での段階的終了。75 秒後にプロセスグループ全体（-4242）へ SIGTERM、
  // さらに 75 秒後に SIGKILL が送られることを確認する。Windows で実行された場合はスキップする。
  it('escalates to the POSIX process group after both grace periods', () => {
    if (process.platform === 'win32') return;
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const conn = createConnection({ child: createMockChild() });

    (conn as unknown as AcpConnection).disconnect();
    vi.advanceTimersByTime(75_000);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGTERM');
    vi.advanceTimersByTime(75_000);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
  });

  // 【補足】プロセスグループへの送信（process.kill(-pid)）が失敗した場合（グループが存在しない等）は、
  // 子プロセス単体への child.kill() にフォールバックして SIGTERM → SIGKILL を送る。
  it('falls back to signalling the child when POSIX group signalling fails', () => {
    if (process.platform === 'win32') return;
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('missing process group');
    });
    const childKill = vi.fn().mockReturnValue(true);
    const conn = createConnection({
      child: createMockChild({ kill: childKill }),
    });

    (conn as unknown as AcpConnection).disconnect();
    vi.advanceTimersByTime(75_000);
    expect(childKill).toHaveBeenCalledWith('SIGTERM');
    vi.advanceTimersByTime(75_000);
    expect(childKill).toHaveBeenCalledWith('SIGKILL');
  });

  // 【補足】Windows には POSIX のシグナル・プロセスグループが無いので、応答しない CLI は
  // `taskkill /f /t /pid <pid>`（/f: 強制、/t: 子孫プロセスごと）で終了させる。
  // PATH 上の偽物を実行しないよう System32 の絶対パスを使うこと、
  // コンソールウィンドウを出さない（windowsHide）ことも確認している。
  it('uses taskkill for an unresponsive Windows process tree', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const childKill = vi.fn();
    const conn = createConnection({
      child: createMockChild({ kill: childKill }),
    });

    (conn as unknown as AcpConnection).disconnect();
    vi.advanceTimersByTime(75_000);

    expect(execFileMock).toHaveBeenCalledWith(
      expect.stringMatching(/\\System32\\taskkill\.exe$/i),
      ['/f', '/t', '/pid', '4242'],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function),
    );
    expect(childKill).not.toHaveBeenCalled();
  });

  // 【補足】taskkill 自体の実行に失敗した場合（taskkill.exe が見つからない等）は、
  // execFile のコールバックにエラーが渡されるので、最後の手段として child.kill() を呼ぶ。
  it('degrades to child.kill() when taskkill fails', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const childKill = vi.fn().mockReturnValue(true);
    const conn = createConnection({
      child: createMockChild({ kill: childKill }),
    });
    execFileMock.mockImplementation(
      (
        _file: unknown,
        _args: unknown,
        _options: unknown,
        callback: (error: Error) => void,
      ) => {
        callback(new Error('spawn taskkill.exe ENOENT'));
      },
    );

    (conn as unknown as AcpConnection).disconnect();
    vi.advanceTimersByTime(75_000);

    expect(execFileMock).toHaveBeenCalled();
    expect(childKill).toHaveBeenCalled();
  });

  // 【補足】stdin を閉じた後に子プロセスが自主的に終了したら（'exit' イベント）、
  // 予約していた SIGTERM/SIGKILL のタイマーは解除され、150 秒経っても何も送られない。
  // once('exit') に渡されたリスナーを横取りしておき、テストから呼び出して終了を再現している。
  it('cancels escalation when the child exits normally', () => {
    let onExit: (() => void) | undefined;
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const child = createMockChild({
      once: vi.fn((event: string, listener: () => void) => {
        if (event === 'exit') onExit = listener;
      }),
    });
    const conn = createConnection({ child });

    (conn as unknown as AcpConnection).disconnect();
    onExit?.();
    vi.advanceTimersByTime(150_000);

    expect(kill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  // 【補足】再接続などで子プロセスが新しいもの（replacement）に置き換わった後に、
  // 終了処理中だった古い子プロセスの 'exit' が遅れて届くケース。手順:
  //   1. 古い子プロセスで setupChildProcessHandlers() を開始し、'exit' リスナーを横取りする
  //   2. 内部状態を新しい子プロセス・接続・セッション ID に差し替える
  //   3. 古い子プロセスの exit を発火させる
  // 期待: 起動待ちの Promise は「起動失敗」で reject されるが、新しい接続の状態は消されず、
  // onDisconnected（UI への切断通知）も呼ばれない。古いプロセスの終了で新しい接続を
  // 壊してしまうバグを防ぐためのテスト。
  // `void setup.catch(() => {})` は、後で検証するまでの間に未処理 reject 扱いされないようにするため。
  it('ignores an exit from a child replaced during graceful shutdown', async () => {
    let exitHandler:
      | ((code: number | null, signal: string | null) => void)
      | undefined;
    const oldChild = createMockChild({
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'exit') {
          exitHandler = listener as typeof exitHandler;
        }
      }),
    });
    const onDisconnected = vi.fn();
    const conn = createConnection({ child: oldChild });
    (conn as unknown as AcpConnection).onDisconnected = onDisconnected;
    const setup = (
      conn as unknown as { setupChildProcessHandlers: () => Promise<void> }
    ).setupChildProcessHandlers();
    void setup.catch(() => {});
    const replacement = createMockChild();
    conn.child = replacement;
    conn.sdkConnection = {};
    conn.sessionId = 'replacement';

    exitHandler?.(3, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(setup).rejects.toThrow(
      'Qwen ACP process failed to start (exit code: 3, signal: SIGTERM)',
    );

    expect(conn.child).toBe(replacement);
    expect(conn.sdkConnection).toEqual({});
    expect(conn.sessionId).toBe('replacement');
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  // 【補足】現在の子プロセス自身が終了した場合は、終了コードとシグナルを付けて onDisconnected を呼び、
  // 内部状態（child / sdkConnection / sessionId）をすべてクリアする（上のテストとの対比）。
  it('invokes onDisconnected with the exit info when the current child exits', async () => {
    let exitHandler:
      | ((code: number | null, signal: string | null) => void)
      | undefined;
    const child = createMockChild({
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'exit') {
          exitHandler = listener as typeof exitHandler;
        }
      }),
    });
    const onDisconnected = vi.fn();
    const conn = createConnection({ child });
    (conn as unknown as AcpConnection).onDisconnected = onDisconnected;
    const setup = (
      conn as unknown as { setupChildProcessHandlers: () => Promise<void> }
    ).setupChildProcessHandlers();
    void setup.catch(() => {});

    exitHandler?.(1, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(onDisconnected).toHaveBeenCalledWith(1, 'SIGTERM');
    expect(conn.child).toBeNull();
    expect(conn.sdkConnection).toBeNull();
    expect(conn.sessionId).toBeNull();
  });
});

// 【補足】「古い（stale）応答」の扱いの検証。ACP 要求は非同期なので、応答が返る前に
// 再接続で接続が置き換わることがある。そのとき古い接続の応答を反映すると、
// 新しい接続のセッション ID を上書きしたり、終わっていないターンを「完了」と通知したりしてしまう。
describe('AcpConnection stale responses', () => {
  // 【補足】手順:
  //   1. newSession / loadSession / prompt の応答を手動で resolve できる Promise にしておく
  //   2. 3 つの要求を送った後、sdkConnection を別オブジェクトに差し替える（= 再接続された状態）
  //   3. 古い要求の応答を resolve する
  // 期待: 3 つとも 'connection superseded' で reject され、sessionId は変わらず、
  // onEndTurn も呼ばれない。`let x!: 型` の `!` は「後で必ず代入される」とコンパイラに伝える
  // 明確な代入アサーション（definite assignment assertion）。
  it('does not apply session or prompt responses from a retired connection', async () => {
    let resolveNew!: (value: NewSessionResponse) => void;
    let resolveLoad!: (value: LoadSessionResponse) => void;
    let resolvePrompt!: (value: PromptResponse) => void;
    const sdk = {
      newSession: vi.fn(
        () =>
          new Promise<NewSessionResponse>((resolve) => (resolveNew = resolve)),
      ),
      loadSession: vi.fn(
        () =>
          new Promise<LoadSessionResponse>(
            (resolve) => (resolveLoad = resolve),
          ),
      ),
      prompt: vi.fn(
        () =>
          new Promise<PromptResponse>((resolve) => (resolvePrompt = resolve)),
      ),
    };
    const onEndTurn = vi.fn();
    const conn = createConnection({
      child: createMockChild(),
      sdkConnection: sdk,
      sessionId: 'old-session',
    });
    (conn as unknown as AcpConnection).onEndTurn = onEndTurn;
    const acp = conn as unknown as AcpConnection;

    const create = acp.newSession();
    const load = acp.loadSession('loaded-session');
    const prompt = acp.sendPrompt('hello');
    void create.catch(() => {});
    void load.catch(() => {});
    void prompt.catch(() => {});
    conn.sdkConnection = {};
    conn.sessionId = 'old-session';
    resolveNew({ sessionId: 'created-session' });
    resolveLoad({});
    resolvePrompt({ stopReason: 'end_turn' });

    await expect(create).rejects.toThrow('connection superseded');
    await expect(load).rejects.toThrow('connection superseded');
    await expect(prompt).rejects.toThrow('connection superseded');
    expect(conn.sessionId).toBe('old-session');
    expect(onEndTurn).not.toHaveBeenCalled();
  });

  it('delivers a prompt that completes after a session switch on the same connection', async () => {
    let resolvePrompt!: (value: PromptResponse) => void;
    const sdk = {
      prompt: vi.fn(
        () =>
          new Promise<PromptResponse>((resolve) => (resolvePrompt = resolve)),
      ),
    };
    const onEndTurn = vi.fn();
    const conn = createConnection({
      child: createMockChild(),
      sdkConnection: sdk,
      sessionId: 'session-a',
    });
    (conn as unknown as AcpConnection).onEndTurn = onEndTurn;
    const acp = conn as unknown as AcpConnection;

    const prompt = acp.sendPrompt('hello');
    void prompt.catch(() => {});
    // The user switches to another session on the SAME live connection while
    // the prompt is in flight. This must not be reported as a superseded
    // connection: the turn completed, so it resolves and emits end-of-turn.
    //
    // 日本語
    // プロンプトの応答待ちの間に、ユーザーが「同じ」稼働中の接続上で別のセッションへ切り替える。
    // これを「接続が置き換えられた」と報告してはならない。ターンは完了しているので、
    // Promise は resolve され、ターン終了（end-of-turn）が通知されるべきである。
    // 【補足】上のテストとの違いは、sdkConnection（接続そのもの）は同じで sessionId だけが変わる点。
    conn.sessionId = 'session-b';
    resolvePrompt({ stopReason: 'end_turn' });

    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(onEndTurn).toHaveBeenCalledWith('end_turn');
  });
});

// 【補足】onDisconnected は、外部（qwenAgentManager.ts など）が差し替える公開コールバック。
// 未設定でも呼び出しで例外にならない既定の空関数（no-op）を持ち、代入で差し替えられることを確認する。
describe('AcpConnection onDisconnected callback', () => {
  it('has a default no-op onDisconnected handler', () => {
    const acpConn = new AcpConnection();
    expect(acpConn.onDisconnected).toBeTypeOf('function');
    expect(() => acpConn.onDisconnected(143, 'SIGTERM')).not.toThrow();
  });

  it('allows setting a custom onDisconnected handler', () => {
    const acpConn = new AcpConnection();
    const spy = vi.fn();
    acpConn.onDisconnected = spy;

    acpConn.onDisconnected(1, null);
    expect(spy).toHaveBeenCalledWith(1, null);
  });
});

// 【補足】ACP 標準外の Qwen 独自拡張通知（メソッド名が `_qwencode/` で始まる）の検証。
// '_qwencode/end_turn' は、バックグラウンドエージェント完了通知などプロンプト要求の外で
// 発生したターンの終了を知らせる。reason と source を取り出して onEndTurn に渡すことを確認する。
describe('AcpConnection extension notifications', () => {
  it('parses end_turn reason and source', () => {
    const conn = new AcpConnection();
    const onEndTurn = vi.fn();
    conn.onEndTurn = onEndTurn;

    conn.handleExtNotification('_qwencode/end_turn', {
      reason: 'end_turn',
      source: 'background_notification',
    });

    expect(onEndTurn).toHaveBeenCalledWith(
      'end_turn',
      'background_notification',
    );
  });
});

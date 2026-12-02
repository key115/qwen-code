/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen attach --session <id>`（./attach.ts）の単体テスト。
// attach は `qwen serve` デーモンで動作中のセッションに端末から接続するコマンドで、
// 1. 接続先デーモンの選択（selectAttachRecord）、2. ベアラートークンの決定（resolveAttachToken）、
// 3. ワークスペースの決定（resolveAttachWorkspace）、4. サーバー由来エラー文の無害化（formatAttachError）、
// 5. コマンド定義と起動処理（attachCommand.handler）を、それぞれ describe ごとに検証する。
// 起動処理のテストでは SDK（@qwen-code/sdk/daemon）を vi.doMock で差し替え、実デーモンなしで動かす。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonDiscoveryEntry,
  DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';
import { writeDaemonToken } from '../serve/daemon-discovery.js';
import * as daemonDiscovery from '../serve/daemon-discovery.js';
import * as stdio from '../utils/stdioHelpers.js';
import {
  attachCommand,
  formatAttachError,
  resolveAttachToken,
  resolveAttachWorkspace,
  selectAttachRecord,
} from './attach.js';

// 【補足】ディスカバリー記録（デーモンが起動時に書き出す接続情報ファイル）1 件分のテスト用データを作る。
// 既定は認証なし（auth: 'none'）で、ポートごとに URL とワークスペースが異なる。
function entry(port: number): DaemonDiscoveryEntry {
  return {
    path: `/tmp/daemon-${port}.json`,
    record: {
      v: 1,
      pid: 1000 + port,
      port,
      hostname: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      workspaces: [`/tmp/project-${port}`],
      primaryWorkspace: `/tmp/project-${port}`,
      startedAt: '2026-10-21T00:00:00.000Z',
      auth: 'none',
    },
  };
}

// 【補足】ベアラートークン認証が必要なデーモンの記録を作る。スプレッド構文 `{ ...x, auth }` で
// 元のオブジェクトをコピーしつつ auth だけ上書きしている（元オブジェクトは変更しない）。
function bearer(port = 4170): DaemonDiscoveryRecord {
  return { ...entry(port).record, auth: 'bearer' };
}

// 【補足】開発者の環境に QWEN_SERVER_TOKEN が設定されていてもテスト結果が変わらないよう、毎回空にしておく。
// vi.stubEnv で変えた環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
beforeEach(() => {
  vi.stubEnv('QWEN_SERVER_TOKEN', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// 【補足】接続先デーモンの選択。登録なし→エラー、1 件→それを選ぶ、複数→--port 必須、
// --port 指定→そのポート、未知のポート→エラー、停止済み（stale）の記録は生存確認関数で除外、を確認する。
// 第 3 引数の生存確認関数（alive）を差し替えて、実プロセスの有無に依存しないようにしている。
describe('qwen attach target selection', () => {
  it('reports when no daemon is registered', () => {
    const result = selectAttachRecord([], undefined);
    expect(result.record).toBeUndefined();
    expect(result.error).toContain('no daemon is registered');
  });

  it('selects the only registered daemon', () => {
    const target = entry(4170);
    expect(selectAttachRecord([target], undefined, () => true)).toEqual({
      record: target.record,
    });
  });

  it('requires --port when several daemons are registered', () => {
    const result = selectAttachRecord(
      [entry(4170), entry(4171)],
      undefined,
      () => true,
    );
    expect(result.record).toBeUndefined();
    expect(result.error).toContain('--port');
  });

  it('selects the daemon named by --port', () => {
    const first = entry(4170);
    const second = entry(4171);
    expect(selectAttachRecord([first, second], 4171, () => true)).toEqual({
      record: second.record,
    });
  });

  it('reports an unknown --port', () => {
    const result = selectAttachRecord([entry(4170)], 4171, () => true);
    expect(result.record).toBeUndefined();
    expect(result.error).toContain('4171');
  });

  it('skips stale records when a live daemon remains', () => {
    const stale = entry(4170);
    const live = entry(4171);
    expect(
      selectAttachRecord(
        [stale, live],
        undefined,
        (record) => record.port === live.record.port,
      ),
    ).toEqual({ record: live.record });
  });
});

// 【補足】ベアラートークンの決定（認証・セキュリティ）。優先順位は --token → QWEN_SERVER_TOKEN →
// `daemon start --save-token` が書いた PID ごとの保存ファイル（sidecar）。
// 環境変数や保存ファイルは「暗黙の資格情報」なので、待ち受けプロセスが本物のデーモンだと確認できない
// （第 3 引数が false）ときは送らずにエラーにする。PID 再利用先の無関係なサーバーへの漏えいを防ぐため。
describe('qwen attach token resolution', () => {
  it('does not require a token from an unauthenticated daemon', () => {
    expect(resolveAttachToken(entry(4170).record, undefined)).toEqual({});
  });

  it('uses the explicit token for a bearer daemon', () => {
    expect(resolveAttachToken(bearer(), '  secret  ', () => false)).toEqual({
      token: 'secret',
    });
  });

  it('falls back to QWEN_SERVER_TOKEN', () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', '  env-secret  ');
    expect(resolveAttachToken(bearer(), undefined, () => true)).toEqual({
      token: 'env-secret',
    });
  });

  it('refuses an ambient token for an unverified listener', () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', 'env-secret');
    const result = resolveAttachToken(bearer(), undefined, () => false);
    expect(result.token).toBeUndefined();
    expect(result.error).toContain('unverified');
  });

  it('reads the pid-scoped sidecar written by daemon start --save-token', () => {
    // 【補足】一時ディレクトリを QWEN_RUNTIME_DIR に指定し、実際に保存ファイルを書いてから読めることを確認する。
    // ユーザーの実ランタイムディレクトリを汚さないため、finally で一時ディレクトリを削除する。
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-attach-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', runtimeDir);
    try {
      const record = bearer();
      writeDaemonToken(record.port, record.pid, 'sidecar-secret');
      expect(resolveAttachToken(record, undefined, () => true)).toEqual({
        token: 'sidecar-secret',
      });
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it('explains how to supply a missing bearer token', () => {
    const result = resolveAttachToken(bearer(), undefined, () => true);
    expect(result.token).toBeUndefined();
    expect(result.error).toContain('--token');
    expect(result.error).toContain('QWEN_SERVER_TOKEN');
    expect(result.error).toContain('--save-token');
  });
});

// 【補足】ワークスペースの決定。明示指定は前後空白を除いて使い、相対パスはシェルの cwd 基準で絶対パス化する。
// 未指定ならデーモンのワークスペースが 1 つのときだけそれを使い、複数なら推測せず undefined（SDK の既定に任せる）。
describe('qwen attach workspace resolution', () => {
  it('uses an explicit workspace', () => {
    expect(resolveAttachWorkspace(entry(4170).record, '  /tmp/other  ')).toBe(
      '/tmp/other',
    );
  });

  it('defaults to the only registered workspace', () => {
    expect(resolveAttachWorkspace(entry(4170).record, undefined)).toBe(
      '/tmp/project-4170',
    );
  });

  it('resolves a relative workspace against the shell cwd', () => {
    expect(resolveAttachWorkspace(entry(4170).record, '.')).toBe(process.cwd());
  });

  it('does not guess when several workspaces are registered', () => {
    const record = {
      ...entry(4170).record,
      workspaces: ['/tmp/one', '/tmp/two'],
      primaryWorkspace: '/tmp/one',
    };
    expect(resolveAttachWorkspace(record, undefined)).toBeUndefined();
  });
});

// 【補足】サーバーから届いたエラー文に端末制御シーケンス（OSC 52 によるクリップボード書き換えや画面消去）が
// 含まれていても、エスケープ・タブ・改行を除いて 1 行の安全な文字列にすることを確認する（端末インジェクション対策）。
describe('qwen attach error formatting', () => {
  it('strips terminal escapes, tabs, and newlines from server messages', () => {
    const message = '\x1b]52;c;SGV sbG8=\x07\x1b[2Jfailed\tto\nload';
    const safe = formatAttachError(message);
    expect(safe).not.toContain('\x1b');
    expect(safe).not.toContain('\t');
    expect(safe).not.toContain('\n');
    expect(safe).toContain('failed');
  });
});

// 【補足】yargs のコマンド定義の形を確認する。builder に option() を記録するだけの偽 yargs を渡し、
// 登録されるオプションが port / session / workspace / token の順であることを検証する。
describe('qwen attach command', () => {
  it('declares the attach command and required session option', () => {
    expect(attachCommand.command).toBe('attach');
    expect(typeof attachCommand.builder).toBe('function');
    expect(typeof attachCommand.handler).toBe('function');

    const builder = attachCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('attach command builder must be a function');
    }
    const mockYargs = {
      option: vi.fn().mockReturnThis(),
    };
    builder(mockYargs as never);
    const options = mockYargs.option.mock.calls.map((call) => call[0]);
    expect(options).toEqual(['port', 'session', 'workspace', 'token']);
  });
});

// 【補足】handler（起動処理）のテスト。各テスト前に次の準備をする:
// - フェイクタイマー（vi.useFakeTimers）で、終了待ちの setTimeout を実時間で待たないようにする。
// - stderr 出力と EPIPE 無視処理をモック化し、出力内容を検証できるようにする。
// - process.once をスパイし、SIGINT リスナーを earlyShutdown として取り出してテストから Ctrl+C を模擬できるようにする。
// - ディスカバリー結果を、別 PID 名前空間（生存確認できず生存扱いになる）の 1 件に固定する。
// afterEach では process.exitCode・タイマー・モックを元に戻す。
describe('qwen attach client startup', () => {
  let exitCode: typeof process.exitCode;
  let earlyShutdown: (() => void) | undefined;

  beforeEach(() => {
    exitCode = process.exitCode;
    earlyShutdown = undefined;
    vi.useFakeTimers();
    vi.spyOn(stdio, 'ignoreBrokenPipe').mockImplementation(() => {});
    vi.spyOn(stdio, 'writeStderrLine').mockImplementation(() => {});
    vi.spyOn(process, 'once').mockImplementation((event, listener) => {
      if (event === 'SIGINT') earlyShutdown = () => listener();
      return process;
    });
    vi.spyOn(daemonDiscovery, 'readDaemonDiscoveries').mockReturnValue({
      entries: [
        {
          ...entry(4170),
          record: { ...entry(4170).record, pidNamespace: 'another-namespace' },
        },
      ],
      invalid: [],
    });
  });

  afterEach(() => {
    process.exitCode = exitCode;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.doUnmock('@qwen-code/sdk/daemon');
  });

  // 【補足】SDK モジュールの動的 import が終わる前に Ctrl+C された場合を再現する。
  // importStarted / importReady の 2 つの Promise で「import 開始を待つ」「import 完了をテスト側で解放する」を制御し、
  // その間に earlyShutdown を呼ぶ。結果として終了コード 130 になり、DaemonClient の生成もセッションのロードも
  // 行われない（中断後に接続してしまわない）ことを確認する。
  it('does not connect when interrupted while the client module is loading', async () => {
    const createClient = vi.fn();
    const load = vi.fn();
    let finishImport!: () => void;
    let markImportStarted!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      markImportStarted = resolve;
    });
    const importReady = new Promise<void>((resolve) => {
      finishImport = resolve;
    });
    vi.doMock('@qwen-code/sdk/daemon', async () => {
      markImportStarted();
      await importReady;
      return {
        DaemonClient: createClient,
        DaemonSessionClient: { load },
      };
    });

    const attached = attachCommand.handler({
      _: ['attach'],
      $0: 'qwen',
      session: 'session-id',
    });
    await importStarted;
    expect(earlyShutdown).toBeDefined();
    earlyShutdown!();
    finishImport();
    await attached;

    expect(process.exitCode).toBe(130);
    expect(createClient).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  // 【補足】SDK の import 自体が失敗しても未処理例外にせず、通常のロード失敗と同じ文言で報告し終了コード 1 にする。
  it('reports client import failures through the existing load error', async () => {
    vi.doMock('@qwen-code/sdk/daemon', () => {
      throw new Error('\x1b[2Jclient\nload failed');
    });

    await attachCommand.handler({
      _: ['attach'],
      $0: 'qwen',
      session: 'session-id',
    });

    expect(process.exitCode).toBe(1);
    expect(stdio.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('qwen attach: could not load session: '),
    );
  });

  // 【補足】DaemonClient にデーモン URL と（認証なしなので空の）トークンを渡すこと、
  // load() に指定ワークスペースの絶対パスと中断用 AbortSignal を渡すこと、
  // ロード失敗のエラー文が制御文字・改行を除いた形で表示されることを確認する。
  it('keeps client options, workspace selection and load errors unchanged', async () => {
    const createClient = vi.fn(() => ({}));
    const load = vi.fn().mockRejectedValue(new Error('\x1b[2Jload\nfailed'));
    vi.doMock('@qwen-code/sdk/daemon', () => ({
      DaemonClient: createClient,
      DaemonSessionClient: { load },
    }));

    await attachCommand.handler({
      _: ['attach'],
      $0: 'qwen',
      session: 'session-id',
      workspace: '/tmp/selected-workspace',
    });

    expect(createClient).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:4170',
      token: '',
    });
    expect(load).toHaveBeenCalledWith(expect.anything(), 'session-id', {
      workspaceCwd: path.resolve('/tmp/selected-workspace'),
      signal: expect.any(AbortSignal),
    });
    expect(process.exitCode).toBe(1);
    expect(stdio.writeStderrLine).toHaveBeenCalledWith(
      'qwen attach: could not load session: loadfailed',
    );
  });
});

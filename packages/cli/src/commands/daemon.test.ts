/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import yargs, { type Argv } from 'yargs';

// 【補足】このファイルの役割: daemon.ts（`qwen daemon <start|status|logs|stop|restart|token>` の実装）の単体テスト。
// 主な検証対象:
// - サブコマンド登録と引数検証（--conversations-dir の重複拒否など）
// - restart の計画作成 buildDaemonRestartPlan() と実行 runDaemonRestart()（停止前に判定できる拒否を先に行うか）
// - start 用の子プロセス引数・環境変数の組み立て（buildDaemonStartArgs / buildDaemonStartEnv）
// - 起動完了待ち（waitForDaemonReady / awaitDaemonStartupSettled）と状態要約（summarizeDaemonStatus）
// - PID 名前空間・プロセス開始時刻による「記録のデーモンと本当に同一か」の判定と、Bearer トークン送信の可否
// 実プロセスの起動やネットワークは避け、fetch・spawn・process.kill などを vi.stubGlobal / vi.spyOn で差し替えている。

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み（vi.mock はファイル先頭へ巻き上げられるため）。
// ここでは端末出力の無害化関数を「制御文字（\p{Cc}）を取り除くだけ」の簡易版に置き換えている。
const sanitizeTerminalText = vi.hoisted(() =>
  vi.fn((value: string) => value.replace(/\p{Cc}/gu, '')),
);

vi.mock('../ui/utils/textUtils.js', () => ({ sanitizeTerminalText }));

// 【補足】spawn だけを「呼ばれたら例外」にする部分モック。importOriginal で本物のモジュールを取り込み、
// スプレッド構文で他の関数（spawnSync など）は本物のまま残す。テストが誤って本物のデーモンを起動するのを防ぐ。
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(() => {
    throw new Error('unexpected daemon spawn');
  }),
}));

// A record only names a process inside the namespace it was written in, so
// the decision table is pinned against a fixed local namespace here.
// 記録の PID がプロセスを指すのは、その記録を書いた名前空間内だけ。
// このテストではローカルの名前空間を固定して判定表を検証する。
vi.mock('../serve/daemon-discovery.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../serve/daemon-discovery.js')>();
  return {
    ...actual,
    currentPidNamespace: () => 'pid:[1]',
    isProcessAlive: () => false,
  };
});
// 【補足】上のモックにより、このテストでは「現在の PID 名前空間は常に pid:[1]」「どの PID も生存していない」と扱われる。
// そのため pidNamespace が pid:[1] の記録は「同じ名前空間で PID が消えた」＝stale 扱い、pid:[2] は「別名前空間で判定不能」になる。

import {
  awaitDaemonStartupSettled,
  buildDaemonStartArgs,
  buildDaemonStartEnv,
  buildDaemonRestartPlan,
  canonicalizeStartWorkspaces,
  classifyDaemonStartupSettlement,
  daemonCommand,
  daemonRejectsToken,
  formatDaemonAge,
  formatDaemonDetail,
  formatDaemonStartSummary,
  fetchDaemonDetail,
  followFile,
  isProcessAncestor,
  listenerIdentityVerified,
  pidResolvableHere,
  probeHealth,
  processParentTable,
  processStartMatchesRecord,
  processStartTime,
  resolveStartEnvPath,
  runDaemonRestart,
  selectDaemonEntries,
  selectRestartTarget,
  summarizeDaemonStatus,
  sweepStaleStartLogs,
  tailLines,
  terminateTree,
  waitForDaemonReady,
  type DaemonRestartDeps,
  type DaemonRestartPlan,
} from './daemon.js';
import {
  readDaemonToken,
  writeDaemonDiscovery,
  writeDaemonToken,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';

// 【補足】テスト用の検出レコード（discovery record）を作るヘルパー。デーモン起動時に
// 実行時ディレクトリへ書かれる JSON（PID・ポート・URL・ワークスペースなど）を模したもの。
// pid はポート + 1000、認証なし（auth: 'none'）、pidNamespace なし（旧形式の v1 記録）になる。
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
      startedAt: '2026-10-19T00:00:00.000Z',
      auth: 'none',
    },
  };
}

describe('qwen daemon command', () => {
  it('declares the daemon namespace', () => {
    expect(daemonCommand.command).toBe('daemon');
    expect(typeof daemonCommand.builder).toBe('function');
    expect(typeof daemonCommand.handler).toBe('function');
  });

  // 【補足】builder に yargs の代わりのモックを渡し、command() に登録されたサブコマンド名とその順序を確認する。
  // mockReturnThis() は自分自身を返すモックで、yargs のメソッドチェーン（.command().demandCommand()...）を成立させる。
  it('registers start, status, logs, stop, restart and token subcommands', () => {
    const mockYargs = {
      command: vi.fn().mockReturnThis(),
      demandCommand: vi.fn().mockReturnThis(),
      version: vi.fn().mockReturnThis(),
    };
    const builder = daemonCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('daemon command builder must be a function');
    }
    builder(mockYargs as unknown as Argv);

    expect(mockYargs.command.mock.calls.map((call) => call[0].command)).toEqual(
      ['start', 'status', 'logs', 'stop', 'restart', 'token'],
    );
  });

  // 【補足】--conversations-dir を 2 回指定すると、子プロセスを spawn する前にエラー終了（exitCode=1）することを確認。
  // QWEN_HOME / QWEN_RUNTIME_DIR を一時ディレクトリに向け、本物のユーザー設定や検出ディレクトリに触れないようにしている。
  // process.exitCode は finally で元に戻し、後続テストに影響させない。
  it('rejects repeated Conversations roots before spawning a daemon', async () => {
    const tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-start-root-'),
    );
    const exitCode = process.exitCode;
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.stubEnv('QWEN_HOME', tempDir);
    vi.stubEnv('QWEN_RUNTIME_DIR', tempDir);
    vi.mocked(spawn).mockClear();
    try {
      await yargs([])
        .exitProcess(false)
        .fail(false)
        .command(daemonCommand)
        .parseAsync([
          'daemon',
          'start',
          '--workspace',
          tempDir,
          '--conversations-dir',
          path.join(tempDir, 'root-a'),
          '--conversations-dir',
          path.join(tempDir, 'root-b'),
        ]);

      expect(process.exitCode).toBe(1);
      expect(stderr.mock.calls.map(([text]) => String(text)).join('')).toBe(
        'qwen daemon: pass --conversations-dir once.\n',
      );
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      process.exitCode = exitCode;
      stderr.mockRestore();
      vi.unstubAllEnvs();
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】`qwen daemon restart` のテスト群。restart は「記録された起動設定を再現して stop → start する」コマンドで、
  // 前半は計画（buildDaemonRestartPlan の戻り値: stopArgs / startArgs / env / notices / error）を、
  // 後半の 'sequencing' は計画の実行順序（runDaemonRestart）を検証する。
  // ヘルパー: plan() は CLI のパスとローダー引数を固定した計画作成、recorded() は起動時ワークスペースや
  // web 設定を記録した新しい形式の記録、bearer() はそれを Bearer 認証にしたもの。
  describe('restart', () => {
    const cli = '/opt/qwen/index.js';
    const plan = (
      record: DaemonDiscoveryRecord,
      options: Parameters<typeof buildDaemonRestartPlan>[1] = {},
      baseEnv: NodeJS.ProcessEnv = {},
    ) => buildDaemonRestartPlan(record, options, cli, [], baseEnv);
    const recorded = (
      overrides: Partial<DaemonDiscoveryRecord> = {},
    ): DaemonDiscoveryRecord => ({
      ...entry(4170).record,
      workspaces: ['/tmp/project-4170', '/tmp/restored-4170'],
      startupWorkspaces: ['/tmp/project-4170'],
      web: true,
      requireAuth: false,
      ...overrides,
    });
    const bearer = (overrides: Partial<DaemonDiscoveryRecord> = {}) =>
      recorded({ auth: 'bearer', ...overrides });

    // 【補足】HTTPS のデーモンは再起動で同じ設定を再現できないため、error を返し stopArgs を作らない
    // （＝止めてから失敗する事態を防ぐ）ことを確認。
    it('refuses an HTTPS daemon before stopping it', () => {
      const result = plan(recorded({ url: 'https://127.0.0.1:4170' }));
      expect(result.error).toContain('HTTPS');
      expect(result.stopArgs).toBeUndefined();
    });

    // 【補足】workspaces には後から登録・復元されたものも含まれるが、再起動で渡すのは startupWorkspaces
    // （起動時に指定されたもの）だけであること、web: false が --no-web に変換されることを確認。
    it('replays only the recorded startup settings', () => {
      const result = plan(
        recorded({
          startupWorkspaces: ['/tmp/project-4170', '/tmp/second-4170'],
          web: false,
        }),
      );
      expect(result.error).toBeUndefined();
      expect(result.notices).toEqual([]);
      expect(result.stopArgs).toEqual([
        cli,
        'daemon',
        'stop',
        '--port',
        '4170',
      ]);
      expect(result.startArgs).toEqual([
        cli,
        'daemon',
        'start',
        '--port',
        '4170',
        '--hostname',
        '127.0.0.1',
        '--wait',
        '--workspace',
        '/tmp/project-4170',
        '--workspace',
        '/tmp/second-4170',
        '--no-web',
      ]);
      expect(result.workspaces).toEqual([
        '/tmp/project-4170',
        '/tmp/second-4170',
      ]);
    });

    // 【補足】startupWorkspaces を持たない旧形式の記録で、かつ workspaces が複数ある場合は、
    // どれが起動時の指定か区別できないため再起動を拒否する。
    it('refuses an older record whose workspaces may include restored registrations', () => {
      const result = plan(
        recorded({ startupWorkspaces: undefined, web: undefined }),
      );
      expect(result.error).toContain('did not record its startup workspaces');
      expect(result.stopArgs).toBeUndefined();
    });

    // 【補足】記録に conversationsDir があれば、再起動時の環境変数 QWEN_CONVERSATIONS_DIR が違っていても
    // --conversations-dir 引数で記録の値を明示して渡す（環境変数自体は env にそのまま残る）。
    // 空白を含むパスでも 1 つの引数として渡されることも確認している。
    it('preserves the recorded Conversations root over a changed restart environment', () => {
      const conversationsDir = path.resolve('persistent', 'conversations root');
      const result = plan(
        recorded({ conversationsDir }),
        {},
        {
          QWEN_CONVERSATIONS_DIR: path.resolve('different-root'),
        },
      );
      expect(result.error).toBeUndefined();
      const optionIndex = result.startArgs!.indexOf('--conversations-dir');
      expect(optionIndex).toBeGreaterThan(-1);
      expect(result.startArgs![optionIndex + 1]).toBe(conversationsDir);
      expect(result.env?.['QWEN_CONVERSATIONS_DIR']).toBe(
        path.resolve('different-root'),
      );
    });

    // 【補足】conversationsDir を記録していない旧形式では引数を足さず、環境変数による選択に任せる。
    it('keeps environment-based selection for older records without a Conversations root', () => {
      const conversationsDir = path.resolve('legacy-launch-root');
      const result = plan(
        recorded(),
        {},
        {
          QWEN_CONVERSATIONS_DIR: conversationsDir,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.startArgs).not.toContain('--conversations-dir');
      expect(result.env?.['QWEN_CONVERSATIONS_DIR']).toBe(conversationsDir);
    });

    // 【補足】web や requireAuth を記録していない旧形式の記録では既定値を仮定して再起動し、
    // 「何を仮定したか」を notices で利用者に知らせることを確認（Web Shell 有効、--require-auth 付与など）。
    it('names the defaults it assumes for an older single-workspace record', () => {
      const none = plan(entry(4170).record);
      expect(none.error).toBeUndefined();
      expect(none.startArgs).toEqual([
        cli,
        'daemon',
        'start',
        '--port',
        '4170',
        '--hostname',
        '127.0.0.1',
        '--wait',
        '--workspace',
        '/tmp/project-4170',
      ]);
      expect(none.notices).toEqual([
        expect.stringContaining('Web Shell was enabled'),
      ]);

      const legacyBearer = plan(
        { ...entry(4170).record, auth: 'bearer' },
        { web: true },
        { QWEN_SERVER_TOKEN: 'secret' },
      );
      expect(legacyBearer.startArgs).toContain('--require-auth');
      expect(legacyBearer.notices).toEqual([
        expect.stringContaining('--require-auth was set'),
      ]);
    });

    // 【補足】以下は認証まわり。コマンドで明示したフラグ（--no-web 等）は記録より優先される。
    // 認証なし（auth-none）のデーモンに --require-auth を付けるならトークン必須、--token だけなら Bearer 認証化、
    // 環境変数から引き継いだだけのトークンは認証なしデーモンに付けない、などの組み合わせを個別に確認する。
    it('lets explicit flags override the record', () => {
      const result = plan(
        bearer({ requireAuth: true }),
        { web: false, requireAuth: false },
        { QWEN_SERVER_TOKEN: 'secret' },
      );
      expect(result.startArgs).toContain('--no-web');
      expect(result.startArgs).not.toContain('--require-auth');
      expect(result.env?.['QWEN_SERVER_TOKEN']).toBe('secret');
    });

    it('requires a token before hardening an auth-none daemon', () => {
      const result = plan(recorded(), { requireAuth: true });
      expect(result.error).toBe(
        '--require-auth requires --token or QWEN_SERVER_TOKEN.',
      );
      expect(result.stopArgs).toBeUndefined();
    });

    it('keeps an explicit token when hardening an auth-none daemon', () => {
      const result = plan(recorded(), { token: 'secret', requireAuth: true });
      expect(result.error).toBeUndefined();
      expect(result.env?.['QWEN_SERVER_TOKEN']).toBe('secret');
      expect(result.startArgs).toContain('--require-auth');
    });

    it('lets an explicit token configure bearer auth, as daemon start does', () => {
      const result = plan(recorded(), { token: 'secret' });
      expect(result.error).toBeUndefined();
      expect(result.env?.['QWEN_SERVER_TOKEN']).toBe('secret');
      expect(result.startArgs).not.toContain('--require-auth');
      expect(result.notices).toEqual([
        expect.stringContaining('--token is visible'),
      ]);
    });

    it('does not add an inherited token to an auth-none daemon', () => {
      const result = plan(
        recorded(),
        {},
        { QWEN_SERVER_TOKEN: 'ambient', PATH: '/usr/bin' },
      );
      expect(result.error).toBeUndefined();
      expect(result.env).toEqual({ PATH: '/usr/bin' });
      expect(result.notices).toEqual([]);
    });

    // 【補足】Bearer 認証のデーモンはトークンを渡せないと再起動後に誰も接続できなくなるため、停止前に拒否する。
    // 起動時に自動生成されたトークン（tokenGenerated）の場合は、その旨のメッセージになる。
    it('requires a token for a bearer daemon before stopping it', () => {
      const result = plan(bearer());
      expect(result.error).toContain('restarting a bearer daemon requires');
      expect(result.error).toContain('.env');
      expect(result.stopArgs).toBeUndefined();

      const generated = plan(bearer({ tokenGenerated: true }));
      expect(generated.error).toContain('generated at startup');
      expect(generated.stopArgs).toBeUndefined();
    });

    it('takes a bearer token from the environment and keeps the recorded require-auth', () => {
      const open = plan(bearer(), {}, { QWEN_SERVER_TOKEN: ' secret ' });
      expect(open.error).toBeUndefined();
      expect(open.env?.['QWEN_SERVER_TOKEN']).toBe('secret');
      expect(open.startArgs).not.toContain('--require-auth');

      const strict = plan(
        bearer({ requireAuth: true }),
        {},
        { QWEN_SERVER_TOKEN: 'secret' },
      );
      expect(strict.startArgs).toContain('--require-auth');
    });

    it('adds --force only when restart explicitly asks for it', () => {
      expect(plan(recorded()).stopArgs).not.toContain('--force');
      expect(plan(recorded(), { force: true }).stopArgs).toContain('--force');
    });

    // 【補足】開発時（npm run dev）は `node --import tsx index.ts` のように実行されるため、
    // 子プロセスの stop/start にも同じローダー引数（--import tsx）を先頭に引き継ぐ必要がある。
    it('preserves Node loader arguments for a TypeScript entry', () => {
      const result = buildDaemonRestartPlan(
        recorded(),
        {},
        '/opt/qwen/index.ts',
        ['--import', 'tsx'],
        {},
      );
      expect(result.stopArgs?.slice(0, 3)).toEqual([
        '--import',
        'tsx',
        '/opt/qwen/index.ts',
      ]);
      expect(result.startArgs?.slice(0, 3)).toEqual([
        '--import',
        'tsx',
        '/opt/qwen/index.ts',
      ]);
    });

    it('selects one target without advising --all', () => {
      expect(
        selectRestartTarget([entry(4170), entry(4171)], undefined),
      ).toEqual({
        error: '2 daemons are registered; pass --port <port> to choose one.',
      });
      expect(selectRestartTarget([], undefined).error).toBe(
        'no daemon is registered. Start one with `qwen serve`.',
      );
      expect(selectRestartTarget([entry(4170)], 4171).error).toBe(
        'No daemon is registered on port 4171.',
      );
      expect(selectRestartTarget([entry(4170), entry(4171)], 4171)).toEqual({
        entry: entry(4171),
      });
    });

    // 【補足】isProcessAncestor(祖先候補, 子孫, 親子表) のテスト。親子表は「子 PID → 親 PID」の Map。
    // 40 ⇄ 41 の循環を含めても無限ループせず false を返すことも確認している。
    // restart がデーモン配下のシェル（Web Shell の端末など）から実行されたかの判定に使われる。
    it('finds an ancestor on the parent chain', () => {
      const parents = new Map([
        [30, 20],
        [20, 10],
        [10, 1],
        [40, 41],
        [41, 40],
      ]);
      expect(isProcessAncestor(10, 30, parents)).toBe(true);
      expect(isProcessAncestor(20, 30, parents)).toBe(true);
      expect(isProcessAncestor(99, 30, parents)).toBe(false);
      expect(isProcessAncestor(30, 10, parents)).toBe(false);
      expect(isProcessAncestor(99, 40, parents)).toBe(false);
    });

    it('reads this process from the live parent table', () => {
      if (process.platform === 'win32') return;
      const parents = processParentTable();
      expect(parents?.get(process.pid)).toBe(process.ppid);
      expect(isProcessAncestor(process.ppid, process.pid, parents!)).toBe(true);
    });

    // 【補足】daemonRejectsToken() は /daemon/status に Bearer トークン付きで問い合わせ、401 のときだけ true を返す。
    // fetch を応答の配列から順に返すモックに差し替え、401 → true、200 → false、403 → false、通信失敗 → false、
    // allowToken=false（身元未確認）なら通信自体をしない（呼び出し回数が 4 回）ことを確認。
    it('detects a token the running daemon rejects', async () => {
      const responses = [
        new Response(null, { status: 401 }),
        new Response('{}', { status: 200 }),
        new Response(null, { status: 403 }),
      ];
      const fetchMock = vi.fn(
        async (_input: URL | string, _init?: RequestInit) =>
          responses.shift() ?? Promise.reject(new Error('offline')),
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        const record = bearer();
        await expect(daemonRejectsToken(record, 'wrong', true)).resolves.toBe(
          true,
        );
        expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
          Authorization: 'Bearer wrong',
        });
        await expect(daemonRejectsToken(record, 'right', true)).resolves.toBe(
          false,
        );
        // Only a 401 proves a mismatch; another gate's 403 does not.
        // トークンの不一致を確定できるのは 401 だけ。
        // 他の制限が返す 403 はその根拠にならない。
        await expect(daemonRejectsToken(record, 'right', true)).resolves.toBe(
          false,
        );
        await expect(daemonRejectsToken(record, 'any', true)).resolves.toBe(
          false,
        );
        await expect(daemonRejectsToken(record, 'any', false)).resolves.toBe(
          false,
        );
        expect(fetchMock).toHaveBeenCalledTimes(4);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    // 【補足】runDaemonRestart() の実行順序のテスト群。依存（DaemonRestartDeps）をすべてモックに差し替える。
    // harness(): run（子プロセス実行。既定は終了コード 0）、entries（呼ばれるたびに after 配列の先頭を返す＝
    // 再起動後に見える検出レコード）、hostedBy / validateWorkspaces / rejectsToken を用意し、
    // stdout/stderr への出力を lines に集める。restart() は実行後に必ずスパイを元に戻す。
    describe('sequencing', () => {
      const restartedRecord = { ...recorded(), pid: 9999 };
      const harness = (
        overrides: Partial<DaemonRestartDeps> = {},
        after: Array<readonly DaemonDiscoveryEntry[]> = [
          [{ path: '/tmp/daemon-4170.json', record: restartedRecord }],
        ],
      ) => {
        const run = vi.fn(
          (_command: string, _args: readonly string[]) =>
            ({ status: 0 }) as { status: number | null; error?: Error },
        );
        const lines: string[] = [];
        const stderr = vi
          .spyOn(process.stderr, 'write')
          .mockImplementation((chunk) => {
            lines.push(String(chunk));
            return true;
          });
        const stdout = vi
          .spyOn(process.stdout, 'write')
          .mockImplementation((chunk) => {
            lines.push(String(chunk));
            return true;
          });
        const deps: DaemonRestartDeps = {
          run,
          entries: vi.fn(() => after.shift() ?? []),
          hostedBy: vi.fn(() => false),
          validateWorkspaces: vi.fn(async () => undefined),
          rejectsToken: vi.fn(async () => false),
          ...overrides,
        };
        return {
          deps,
          run,
          output: () => lines.join(''),
          restore: () => {
            stderr.mockRestore();
            stdout.mockRestore();
          },
        };
      };
      const restart = async (
        h: ReturnType<typeof harness>,
        record: DaemonDiscoveryRecord = recorded(),
        restartPlan: DaemonRestartPlan = plan(record),
      ) => {
        try {
          return await runDaemonRestart(record, restartPlan, h.deps);
        } finally {
          h.restore();
        }
      };

      // 【補足】正常系: stop → start の順で子プロセスが実行され（args[2] がサブコマンド名）、終了コード 0 を返す。
      it('stops, starts, and confirms the daemon is back on its port', async () => {
        const h = harness();
        await expect(restart(h)).resolves.toBe(0);
        expect(h.run.mock.calls.map((call) => call[1][2])).toEqual([
          'stop',
          'start',
        ]);
      });

      // 【補足】保存済みトークン（ポート + PID ごとのファイル）が、再起動後の新しい PID（9999）向けに引き継がれることを確認。
      // QWEN_RUNTIME_DIR を一時ディレクトリに切り替え、実際のトークンファイルを読み書きしている。
      it('preserves a persisted token for the restarted pid', async () => {
        const dir = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-restart-token-'),
        );
        const previous = process.env['QWEN_RUNTIME_DIR'];
        process.env['QWEN_RUNTIME_DIR'] = dir;
        try {
          const record = recorded();
          writeDaemonToken(record.port, record.pid, 'secret-token');
          const h = harness();
          await expect(restart(h, record)).resolves.toBe(0);
          expect(readDaemonToken(record.port, restartedRecord.pid)).toBe(
            'secret-token',
          );
        } finally {
          if (previous === undefined) {
            delete process.env['QWEN_RUNTIME_DIR'];
          } else {
            process.env['QWEN_RUNTIME_DIR'] = previous;
          }
          await fsp.rm(dir, { recursive: true, force: true });
        }
      });

      // 【補足】以下 3 件は「停止前に拒否する」ケース。いずれも run が一度も呼ばれない（デーモンを止めない）ことが要点。
      // 1) 自分がデーモンの子孫（Web Shell の端末内）なら、stop した時点で自分も終了してしまうため拒否。
      it('refuses before stopping when this command runs inside the daemon', async () => {
        const h = harness({ hostedBy: vi.fn(() => true) });
        await expect(restart(h)).resolves.toBe(1);
        expect(h.run).not.toHaveBeenCalled();
        expect(h.output()).toContain('Web Shell terminal');
      });

      // 【補足】2) 起動時のワークスペースが消えていると start が失敗するので、先に検証して拒否。
      it('refuses before stopping when a startup workspace is gone', async () => {
        const h = harness({
          validateWorkspaces: vi.fn(async () => {
            throw new Error(
              'Invalid --workspace "/tmp/project-4170": directory does not exist.',
            );
          }),
        });
        await expect(restart(h)).resolves.toBe(1);
        expect(h.run).not.toHaveBeenCalled();
        expect(h.output()).toContain(
          'cannot restart: Invalid --workspace "/tmp/project-4170"',
        );
      });

      // 【補足】3) 稼働中のデーモンが渡されたトークンを拒否（401）するなら、誤ったトークンで再起動しないよう拒否。
      it('refuses before stopping when the running daemon rejects the token', async () => {
        const record = bearer();
        const h = harness({ rejectsToken: vi.fn(async () => true) });
        await expect(
          restart(h, record, plan(record, {}, { QWEN_SERVER_TOKEN: 'wrong' })),
        ).resolves.toBe(1);
        expect(h.deps.rejectsToken).toHaveBeenCalledWith(record, 'wrong');
        expect(h.run).not.toHaveBeenCalled();
        expect(h.output()).toContain('rejected the supplied token');
      });

      // 【補足】stop が失敗（終了コード 1）し、記録もまだ残っている＝デーモンが動き続けている場合は start しない。
      it('does not start after a stop refusal that kept the record', async () => {
        const h = harness({}, [[entry(4170)]]);
        h.run.mockReturnValueOnce({ status: 1 });
        await expect(restart(h)).resolves.toBe(1);
        expect(h.run).toHaveBeenCalledTimes(1);
      });

      // 【補足】stop は失敗扱いでも記録が消えていれば（entries が空）デーモンは既に終了しているので、そのまま start する。
      it('starts when the daemon exited on its own during the stop leg', async () => {
        const h = harness({}, [
          [],
          [{ path: '/tmp/daemon-4170.json', record: restartedRecord }],
        ]);
        h.run.mockReturnValueOnce({ status: 1 });
        await expect(restart(h)).resolves.toBe(0);
        expect(h.run).toHaveBeenCalledTimes(2);
        expect(h.output()).toContain('already exited; starting it again');
      });

      // 【補足】spawnSync 自体が失敗（status: null + error）した場合の報告。start 側の失敗では
      // 「ポートのデーモンは停止済み」と利用者に伝えることも確認している。
      it('reports a stop leg that could not be launched', async () => {
        const h = harness();
        h.run.mockReturnValueOnce({
          status: null,
          error: new Error('spawnSync /opt/qwen/index.js ENOENT'),
        });
        await expect(restart(h)).resolves.toBe(1);
        expect(h.run).toHaveBeenCalledTimes(1);
        expect(h.output()).toContain('could not run daemon stop: spawnSync');
      });

      it('reports a start leg that could not be launched', async () => {
        const h = harness();
        h.run.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({
          status: null,
          error: new Error('spawnSync /opt/qwen/index.js EACCES'),
        });
        await expect(restart(h)).resolves.toBe(1);
        expect(h.output()).toContain('could not run daemon start');
        expect(h.output()).toContain('port 4170 is stopped');
      });

      // 【補足】再起動後の確認: 元のポートに記録が現れなければ失敗。start 自体が失敗したら記録の確認（entries）は行わない。
      it('fails when the daemon came back on another port', async () => {
        const h = harness({}, [
          [
            {
              path: '/tmp/daemon-4171.json',
              record: { ...restartedRecord, port: 4171 },
            },
          ],
        ]);
        await expect(restart(h)).resolves.toBe(1);
        expect(h.output()).toContain('is not on port 4170');
      });

      it('fails when the start leg fails', async () => {
        const h = harness();
        h.run.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({
          status: 1,
        });
        await expect(restart(h)).resolves.toBe(1);
        expect(h.deps.entries).not.toHaveBeenCalled();
      });

      // 【補足】計画に error がある場合は、子プロセス実行も親子関係の判定も一切行わずに 1 を返す。
      it('runs nothing for a refused plan', async () => {
        const h = harness();
        await expect(
          restart(h, recorded(), { error: 'restarting an HTTPS daemon' }),
        ).resolves.toBe(1);
        expect(h.run).not.toHaveBeenCalled();
        expect(h.deps.hostedBy).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】ここから `daemon start` 用の子プロセス起動引数のテスト。
  // エントリが .js なら現在の Node（process.execPath）と execArgv を使って `serve` を実行し、
  // ネイティブ実行ファイル（/usr/local/bin/qwen など）なら直接実行する。
  // --no-token-qr は常に付く（バックグラウンド起動なので QR コードを端末に出さない）。
  it('builds a detached serve invocation for a JavaScript entry', () => {
    const { command, args } = buildDaemonStartArgs({
      entry: '/opt/qwen/index.js',
      port: 4171,
      hostname: '127.0.0.1',
      workspaces: ['/repo'],
      web: false,
      requireAuth: true,
    });
    expect(command).toBe(process.execPath);
    expect(args).toEqual([
      ...process.execArgv,
      '/opt/qwen/index.js',
      'serve',
      '--port',
      '4171',
      '--hostname',
      '127.0.0.1',
      '--no-token-qr',
      '--no-web',
      '--require-auth',
      '--workspace',
      '/repo',
    ]);
  });

  it('spawns a non-JavaScript entry directly', () => {
    const { command, args } = buildDaemonStartArgs({
      entry: '/usr/local/bin/qwen',
      port: 4170,
      hostname: '127.0.0.1',
      workspaces: ['/repo'],
      web: true,
      requireAuth: false,
    });
    expect(command).toBe('/usr/local/bin/qwen');
    expect(args).toEqual([
      'serve',
      '--port',
      '4170',
      '--hostname',
      '127.0.0.1',
      '--no-token-qr',
      '--workspace',
      '/repo',
    ]);
  });

  it('forwards the Conversations root as one argument when starting a daemon', () => {
    const conversationsDir = path.resolve('persistent', 'conversations root');
    const { args } = buildDaemonStartArgs({
      entry: '/opt/qwen/index.js',
      port: 4170,
      hostname: '127.0.0.1',
      workspaces: ['/repo'],
      conversationsDir,
      web: true,
      requireAuth: false,
    });
    const optionIndex = args.indexOf('--conversations-dir');
    expect(optionIndex).toBeGreaterThan(-1);
    expect(args[optionIndex + 1]).toBe(conversationsDir);
  });

  it('formats a start summary with the bound port', () => {
    const summary = formatDaemonStartSummary(entry(4170).record);
    expect(summary).toContain('started pid');
    expect(summary).toContain('http://127.0.0.1:4170');
    expect(summary).toContain('qwen daemon stop --port 4170');
  });

  // 【補足】waitForDaemonReady()（start --wait 用）のテスト。引数は (記録, トークン, タイムアウト ms, ポーリング間隔 ms,
  // 状態取得関数, 身元確認関数)。状態取得と身元確認を注入して、ネットワークなしでポーリングの挙動を確かめる。
  // 1 回目は starting、2 回目で ok になるので、ok を返すまで 2 回問い合わせることを確認。
  it('waits for a daemon to report ready', async () => {
    const responses = [
      { status: 'warning', issues: ['starting'], starting: true },
      { status: 'ok', issues: [] },
    ];
    const fetchDetail = vi.fn(async () => responses.shift()!);
    await expect(
      waitForDaemonReady(
        entry(4170).record,
        undefined,
        1_000,
        1,
        fetchDetail,
        () => true,
      ),
    ).resolves.toMatchObject({ status: 'ok' });
    expect(fetchDetail).toHaveBeenCalledTimes(2);
  });

  // 【補足】starting: false の warning は「起動は終わったが恒常的な警告がある」状態なので、準備完了として即座に返す。
  it('treats a permanent warning as ready', async () => {
    const fetchDetail = vi.fn(async () => ({
      status: 'warning',
      issues: ['channel restore failed'],
      starting: false,
    }));
    await expect(
      waitForDaemonReady(
        entry(4170).record,
        undefined,
        1_000,
        1,
        fetchDetail,
        () => true,
      ),
    ).resolves.toMatchObject({ status: 'warning' });
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  // 【補足】状態取得後の 2 回目の身元確認で false になる＝取得中にプロセスが終了・入れ替わったケース。
  // ok を受け取っていても失敗の文字列を返すことを確認。
  it('fails readiness when the listener identity is lost', async () => {
    const fetchDetail = vi.fn(async () => ({ status: 'ok', issues: [] }));
    const identity = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    await expect(
      waitForDaemonReady(
        entry(4170).record,
        undefined,
        1_000,
        1,
        fetchDetail,
        identity,
      ),
    ).resolves.toBe('daemon process exited before readiness');
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  // 【補足】タイムアウト 0 ms なので 1 回問い合わせた時点で期限切れとなり、最後に得た状態をそのまま返す。
  it('returns the last status when readiness times out', async () => {
    const fetchDetail = vi.fn(async () => ({
      status: 'warning',
      issues: ['starting'],
      starting: true,
    }));
    await expect(
      waitForDaemonReady(
        entry(4170).record,
        undefined,
        0,
        1,
        fetchDetail,
        () => true,
      ),
    ).resolves.toMatchObject({ status: 'warning' });
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  // The record is published from the listener callback, before the daemon
  // builds its runtime, so a published record alone is not a started daemon.
  // 記録はリスナーのコールバックで公開され、その後にデーモンがランタイムを構築する。
  // 記録が公開されただけではデーモンの起動完了を確認できない。
  // 【補足】以下は awaitDaemonStartupSettled()（記録公開後の短い猶予期間の監視）のテスト。
  // 引数は (記録, 子プロセスの exitCode/signalCode, タイムアウト, 間隔, 状態取得 probe, 生存判定 alive)。
  // 戻り値は 'serving'（ランタイム起動済み）/ 'starting'（準備中だが応答あり）/ 'exited'（失敗）。
  // このケースは子プロセスが既に終了コード 1 を持つので、probe を呼ばずに即 exited。
  it('fails a published record whose child dies during runtime startup', async () => {
    const probe = vi.fn(async () => 'unavailable');
    await expect(
      awaitDaemonStartupSettled(
        entry(4170).record,
        { exitCode: 1, signalCode: null },
        1_000,
        1,
        probe,
        () => false,
      ),
    ).resolves.toBe('exited');
    expect(probe).not.toHaveBeenCalled();
  });

  // 【補足】子プロセスのハンドルに終了情報が無くても、記録の PID が生存していなければ exited と判定する。
  it('fails a recorded pid that is gone even while the child handle is quiet', async () => {
    const probe = vi.fn(async () => ({ status: 'ok', issues: [] }));
    const alive = vi.fn(() => false);
    await expect(
      awaitDaemonStartupSettled(
        entry(4170).record,
        { exitCode: null, signalCode: null },
        1_000,
        1,
        probe,
        alive,
      ),
    ).resolves.toBe('exited');
    expect(alive).toHaveBeenCalledWith(entry(4170).record.pid);
    expect(probe).not.toHaveBeenCalled();
  });

  it('reports a daemon that mounted its runtime within the grace window', async () => {
    const probe = vi.fn(async () => ({ status: 'ok', issues: [] }));
    const alive = vi.fn(() => true);
    await expect(
      awaitDaemonStartupSettled(
        entry(4170).record,
        { exitCode: null, signalCode: null },
        1_000,
        1,
        probe,
        alive,
      ),
    ).resolves.toBe('serving');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  // 【補足】期限（0 ms）時点でまだ準備中なら失敗ではなく starting。--wait なしの start は
  // 「記録が公開されたら成功」という従来の約束（published-record contract）を守る。
  it('keeps the published-record contract for a runtime still booting at the deadline', async () => {
    const probe = vi.fn(async () => ({
      status: 'warning',
      issues: ['daemon_runtime_starting'],
      starting: true,
    }));
    const alive = vi.fn(() => true);
    await expect(
      awaitDaemonStartupSettled(
        entry(4170).record,
        { exitCode: null, signalCode: null },
        0,
        1,
        probe,
        alive,
      ),
    ).resolves.toBe('starting');
  });

  it('keeps the published-record contract while the listener says it is booting', async () => {
    // A summary that is not ready is still an answer: the listener is up.
    // 準備中を示す状態の要約でも、応答が届けばリスナーが動いていることは分かる。
    const probe = vi.fn(async () => ({
      status: 'warning',
      issues: ['channel restore failed'],
      starting: true,
    }));
    const alive = vi.fn(() => true);
    await expect(
      awaitDaemonStartupSettled(
        entry(4170).record,
        { exitCode: null, signalCode: null },
        0,
        1,
        probe,
        alive,
      ),
    ).resolves.toBe('starting');
  });

  // 【補足】猶予期間内にランタイムが status: 'error' を報告したら、プロセスが生きていても exited（起動失敗）とする。
  it('reports a runtime failure that happens inside the window', async () => {
    const probe = vi
      .fn()
      .mockResolvedValueOnce({ status: 'warning', starting: true, issues: [] })
      .mockResolvedValueOnce({ status: 'error', issues: ['runtime failed'] });
    const alive = vi.fn(() => true);
    await expect(
      awaitDaemonStartupSettled(
        entry(4170).record,
        { exitCode: null, signalCode: null },
        1_000,
        1,
        probe,
        alive,
      ),
    ).resolves.toBe('exited');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  // 【補足】classifyDaemonStartupSettlement(状態, 終了済みか) の判定表を直接確認する。
  // 'unavailable' のような文字列は「状態を読めなかった」ことを表し、生存中なら starting 扱い。
  it('classifies the settlement of a status detail', () => {
    expect(
      classifyDaemonStartupSettlement({ status: 'ok', issues: [] }, false),
    ).toBe('serving');
    expect(
      classifyDaemonStartupSettlement(
        { status: 'warning', starting: true, issues: [] },
        false,
      ),
    ).toBe('starting');
    expect(classifyDaemonStartupSettlement('unavailable', false)).toBe(
      'starting',
    );
    expect(classifyDaemonStartupSettlement('unavailable', true)).toBe('exited');
    expect(
      classifyDaemonStartupSettlement(
        { status: 'error', issues: ['boom'] },
        false,
      ),
    ).toBe('exited');
  });
  // 【補足】summarizeDaemonStatus() は /daemon/status の JSON（型不明の unknown）を表示用の要約に変換する。
  // 要約内容と、formatDaemonDetail() による 1 行表示、v のみ（status なし）なら undefined、
  // daemon_runtime_starting の issue があれば starting: true になることを確認。
  it('summarizes a daemon status response', () => {
    const summary = summarizeDaemonStatus({
      v: 1,
      status: 'ok',
      daemon: { qwenCodeVersion: '0.25.3', uptimeMs: 65_000 },
      runtime: { sessions: { active: 2, admissionInFlight: 1 } },
      issues: [{ message: 'one' }],
    });
    expect(summary).toEqual({
      status: 'ok',
      version: '0.25.3',
      uptimeMs: 65_000,
      sessions: { active: 2, admissionInFlight: 1 },
      issues: ['one'],
    });
    expect(formatDaemonDetail(entry(4170).record, summary!)).toContain(
      'status=ok version=0.25.3 uptime=1m sessions=2(+1 admitting) issues=1',
    );
    expect(
      formatDaemonDetail(
        entry(4170).record,
        'auth required; set QWEN_SERVER_TOKEN',
      ),
    ).toContain('detail unavailable');
    expect(summarizeDaemonStatus({ v: 1 })).toBeUndefined();
    expect(
      summarizeDaemonStatus({
        v: 1,
        status: 'warning',
        issues: [{ code: 'daemon_runtime_starting', message: 'starting' }],
      })?.starting,
    ).toBe(true);
  });

  // 【補足】`daemon status --json` を実際に yargs 経由で実行する結合寄りのテスト。
  // 記録は別名前空間（pid:[2]）にして、生存判定のモック（常に false）で stale として消されないようにしている。
  // --detail 付きならメモリ情報を含む detail が JSON に入り、無しなら detail が無く /health への 1 回の問い合わせだけになる。
  it('emits memory only with detail JSON through the status command', async () => {
    const dir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-memory-status-'),
    );
    vi.stubEnv('QWEN_RUNTIME_DIR', dir);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const fetchMock = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(
          JSON.stringify({
            v: 1,
            status: 'ok',
            runtime: { process: { rss: 4096 } },
            limits: { memory: null },
          }),
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      writeDaemonDiscovery({ ...entry(4170).record, pidNamespace: 'pid:[2]' });
      const run = (detail: boolean) =>
        yargs([])
          .exitProcess(false)
          .fail(false)
          .command(daemonCommand)
          .parseAsync([
            'daemon',
            'status',
            '--json',
            ...(detail ? ['--detail'] : []),
          ]);
      await run(true);
      const detailed = JSON.parse(
        stdout.mock.calls.map(([text]) => String(text)).join(''),
      );
      expect(detailed.detail).toMatchObject({
        runtime: { process: { rss: 4096 } },
        limits: { memory: null },
      });
      stdout.mockClear();
      fetchMock.mockClear();
      await run(false);
      expect(
        JSON.parse(stdout.mock.calls.map(([text]) => String(text)).join('')),
      ).not.toHaveProperty('detail');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/health');
    } finally {
      stdout.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  // 【補足】メモリ関連の runtime.process / runtime.memory / limits.memory は値（null を含む）をそのまま保持し、
  // 未知のフィールド（secret）は要約に含めないことを確認。テキスト表示（formatDaemonDetail）はメモリ情報の有無で変わらない。
  // なお、ここでの const process はグローバルの process を隠すローカル変数（テストデータ）。
  it('preserves memory figures, nulls and missing fields in JSON detail', () => {
    const process = {
      rss: 1024,
      heapTotal: 128,
      heapUsed: 64,
      external: 0,
      arrayBuffers: 0,
    };
    const memory = {
      registeredWorkspaces: 3,
      activeAcpChildren: 2,
      committedAcpChildren: 2,
      childRssCoverage: 'active_children',
      children: {
        rssBytes: 1048576,
        sampled: 1,
        oldestReadingAgeMs: 42,
        heap: null,
      },
      modeled: {
        recommendedShareAtRegisteredMb: 512,
        recommendedShareAtActiveMb: 768,
      },
    };
    const limits = {
      enforced: false,
      configuredBudgetMb: 4096,
      effectiveBudgetMb: 2048,
      journalGrowth: null,
      childHeap: null,
    };
    const summary = summarizeDaemonStatus({
      v: 1,
      status: 'ok',
      runtime: { process, memory, secret: 'omit' },
      limits: { memory: limits, secret: 'omit' },
    });
    expect(summary).toMatchObject({
      runtime: { process, memory },
      limits: { memory: limits },
    });
    expect(JSON.stringify(summary)).not.toContain('secret');
    expect(formatDaemonDetail(entry(4170).record, summary!)).toEqual(
      formatDaemonDetail(entry(4170).record, { status: 'ok', issues: [] }),
    );
    expect(summarizeDaemonStatus({ v: 1, status: 'ok' })).toEqual({
      status: 'ok',
      issues: [],
    });
    expect(
      summarizeDaemonStatus({
        v: 1,
        status: 'ok',
        limits: { memory: null },
        runtime: {
          memory: {
            childRssCoverage: 'primary_only',
            children: {
              rssBytes: 0,
              sampled: 0,
              oldestReadingAgeMs: null,
              heap: null,
            },
          },
        },
      }),
    ).toMatchObject({
      limits: { memory: null },
      runtime: {
        memory: {
          childRssCoverage: 'primary_only',
          children: {
            rssBytes: 0,
            sampled: 0,
            oldestReadingAgeMs: null,
            heap: null,
          },
        },
      },
    });
  });

  // 【補足】it.each は同じテストを複数の入力で繰り返すパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // %j はテスト名に値を JSON で埋め込む書式。オブジェクトでない値や空オブジェクトはメモリ情報として扱わず省略する。
  it.each([undefined, [], {}, 'unavailable', 0])(
    'omits unavailable memory blocks: %j',
    (value) => {
      expect(
        summarizeDaemonStatus({
          v: 1,
          status: 'ok',
          runtime: { process: value, memory: value },
          limits: { memory: value },
        }),
      ).toEqual({ status: 'ok', issues: [] });
    },
  );

  // 【補足】fetchDaemonDetail() が /daemon/status?detail=summary を取得し、要約して返すことを確認。
  // vi.stubGlobal('fetch', ...) でグローバルの fetch を差し替え、finally の vi.unstubAllGlobals() で元に戻す。
  it('reads daemon status detail over HTTP', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              v: 1,
              status: 'ok',
              daemon: { qwenCodeVersion: '0.25.3', uptimeMs: 1_000 },
              runtime: {
                sessions: { active: 0 },
                process: { rss: 1024, heapUsed: 64 },
              },
              limits: { memory: null },
              issues: [],
            }),
            { status: 200 },
          ),
      ),
    );
    try {
      await expect(
        fetchDaemonDetail(entry(4170).record, true),
      ).resolves.toMatchObject({
        status: 'ok',
        version: '0.25.3',
        runtime: { process: { rss: 1024, heapUsed: 64 } },
        limits: { memory: null },
      });
      expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain(
        '/daemon/status?detail=summary',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】401 は「QWEN_SERVER_TOKEN を設定せよ」という案内文、それ以外の HTTP エラーはステータス番号入りの文で返す
  // （例外ではなく文字列で返し、status 表示を継続できるようにする設計）。
  it('reports auth-required and HTTP failures as detail text', async () => {
    const responses = [
      new Response(null, { status: 401 }),
      new Response(null, { status: 500 }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => responses.shift()!),
    );
    try {
      await expect(fetchDaemonDetail(entry(4170).record, true)).resolves.toBe(
        'auth required; set QWEN_SERVER_TOKEN',
      );
      await expect(fetchDaemonDetail(entry(4170).record, true)).resolves.toBe(
        'status endpoint returned HTTP 500',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】listenerIdentityVerified(記録, 現在の名前空間, 生存判定, 開始時刻取得) の判定表。
  // true になるのは「同じ名前空間・生存・開始時刻が記録と整合」の全条件を満たすときだけ。
  // 名前空間違い・死亡・1 時間前に開始（PID 再利用）・開始時刻不明・記録時刻が不正、のいずれも false。
  // これが false だと Bearer トークンを送らない（無関係なプロセスへの資格情報漏洩を防ぐ）。
  it('verifies the recorded listener before trusting a bearer', () => {
    const record = entry(4170).record;
    const started = Date.parse(record.startedAt);
    expect(
      listenerIdentityVerified(
        record,
        'pid:[1]',
        () => true,
        () => started,
      ),
    ).toBe(true);
    expect(
      listenerIdentityVerified(
        { ...record, pidNamespace: 'pid:[2]' },
        'pid:[1]',
        () => true,
        () => started,
      ),
    ).toBe(false);
    expect(
      listenerIdentityVerified(
        record,
        'pid:[1]',
        () => false,
        () => started,
      ),
    ).toBe(false);
    expect(
      listenerIdentityVerified(
        record,
        'pid:[1]',
        () => true,
        () => started - 3_600_000,
      ),
    ).toBe(false);
    expect(
      listenerIdentityVerified(
        record,
        'pid:[1]',
        () => true,
        () => undefined,
      ),
    ).toBe(false);
    expect(
      listenerIdentityVerified(
        { ...record, startedAt: 'not-a-date' },
        'pid:[1]',
        () => true,
        () => started,
      ),
    ).toBe(false);
  });

  // 【補足】fetchDaemonDetail(記録, allowToken) のトークン送信制御:
  // 1) 身元未確認の Bearer 記録 → 通信せず理由文を返す。
  // 2) allowToken=true の Bearer 記録 → Authorization ヘッダー付きで送る（応答 '{}' は不正形式なので 'invalid status response'）。
  // 3) 認証なしの記録 → ヘッダーを付けない。
  it('withholds the bearer from an unverified listener', async () => {
    const previous = process.env['QWEN_SERVER_TOKEN'];
    process.env['QWEN_SERVER_TOKEN'] = 'secret';
    const fetchMock = vi.fn(
      async (_input: URL | string, _init?: RequestInit) =>
        new Response('{}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const bearer = { ...entry(4170).record, auth: 'bearer' as const };
    try {
      await expect(
        fetchDaemonDetail({ ...bearer, pidNamespace: 'pid:[2]' }, false),
      ).resolves.toBe(
        'listener identity unverified; not sending QWEN_SERVER_TOKEN',
      );
      expect(fetchMock).not.toHaveBeenCalled();

      await expect(fetchDaemonDetail(bearer, true)).resolves.toBe(
        'invalid status response',
      );
      const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
      expect(init?.headers).toEqual({ Authorization: 'Bearer secret' });

      await expect(fetchDaemonDetail(entry(4170).record, true)).resolves.toBe(
        'invalid status response',
      );
      const unauth = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
      expect(unauth?.headers).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      if (previous === undefined) {
        delete process.env['QWEN_SERVER_TOKEN'];
      } else {
        process.env['QWEN_SERVER_TOKEN'] = previous;
      }
    }
  });

  // 【補足】デーモンから受け取った文字列に ESC（ANSI エスケープの開始）や改行が含まれていても、
  // 端末表示前に取り除かれることを確認。偽の行を表示させたり画面を消去させたりする端末インジェクション対策。
  it('sanitizes daemon-derived detail text', () => {
    const esc = String.fromCharCode(27);
    const newline = String.fromCharCode(10);
    const line = formatDaemonDetail(entry(4170).record, {
      status: `ok${esc}[31mred`,
      version: `1.0${newline}FAKE`,
      issues: [],
    });
    expect(line).not.toContain(esc);
    expect(line).not.toContain(`${newline}FAKE`);

    const unavailable = formatDaemonDetail(
      entry(4170).record,
      `boom${esc}[2J${newline}second`,
    );
    expect(unavailable).not.toContain(esc);
    expect(unavailable).not.toContain(`${newline}second`);
  });

  // 【補足】buildDaemonStartEnv() のテスト群。起動元のセッションに結び付く環境変数（QWEN_CODE_SESSION_ID など）や
  // 内部用マーカー（QWEN_CODE_PRIVATE_*）を子プロセスに引き継がず、新しいトークンだけを QWEN_SERVER_TOKEN に入れる。
  // 引き継ぐと、デーモンが自分を親セッションのワーカーだと誤認するおそれがある。
  it('drops parent session bindings from the child environment', () => {
    const env = buildDaemonStartEnv(
      {
        PATH: '/bin',
        QWEN_SERVER_TOKEN: 'old',
        QWEN_CODE_SESSION_ID: 'sid',
        QWEN_CODE_SERVE: '1',
        QWEN_CODE_MANAGED_RUNTIME: '1',
        QWEN_DAEMON_TOKEN: 'daemon',
        QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'capability',
      },
      'new-token',
    );
    expect(env['PATH']).toBe('/bin');
    expect(env['QWEN_SERVER_TOKEN']).toBe('new-token');
    expect(env['QWEN_CODE_SESSION_ID']).toBeUndefined();
    expect(env['QWEN_CODE_SERVE']).toBeUndefined();
    expect(env['QWEN_CODE_MANAGED_RUNTIME']).toBeUndefined();
    expect(env['QWEN_DAEMON_TOKEN']).toBeUndefined();
    expect(env['QWEN_CODE_PRIVATE_ACP_CAPABILITY']).toBeUndefined();
  });

  // 【補足】相対パスの QWEN_RUNTIME_DIR / QWEN_HOME は起動したディレクトリ基準の絶対パスに直す。
  // 子プロセスは作業ディレクトリを移すため、相対のままだと親と別の場所を参照してしまう。
  it('pins relative runtime directories to the launching directory', () => {
    const cwd = path.join(os.tmpdir(), 'qwen-start-launch');
    const env = buildDaemonStartEnv(
      { QWEN_RUNTIME_DIR: 'runtime', QWEN_HOME: 'home' },
      undefined,
      cwd,
    );
    expect(env['QWEN_RUNTIME_DIR']).toBe(path.resolve(cwd, 'runtime'));
    expect(env['QWEN_HOME']).toBe(path.resolve(cwd, 'home'));
  });

  // 【補足】path.win32 を注入して Linux 上でも Windows のパス規則を検証する。
  // `\runtime` や `/runtime` はドライブ相対（ドライブ文字なし）なので起動時のドライブ C: を補う。
  // `C:\runtime` や UNC パス（\\server\share\...）は完全修飾なのでそのまま。
  it('resolves Windows drive-relative roots against the launching drive', () => {
    const sep = path.win32.sep;
    const cwd = ['C:', 'launch'].join(sep);
    const driveRelative = sep + 'runtime';
    const slashRelative = '/runtime';
    const drivePath = ['C:', 'runtime'].join(sep);
    const unc = sep + sep + ['server', 'share', 'runtime'].join(sep);
    const winFullyQualified = (value: string) =>
      path.win32.isAbsolute(value) &&
      (/^[a-zA-Z]:/.test(value) || value.startsWith(sep + sep));
    expect(
      resolveStartEnvPath(driveRelative, cwd, path.win32, winFullyQualified),
    ).toBe(drivePath);
    expect(
      resolveStartEnvPath(slashRelative, cwd, path.win32, winFullyQualified),
    ).toBe(drivePath);
    expect(
      resolveStartEnvPath(drivePath, cwd, path.win32, winFullyQualified),
    ).toBe(drivePath);
    expect(resolveStartEnvPath(unc, cwd, path.win32, winFullyQualified)).toBe(
      unc,
    );
  });

  // 【補足】空文字列は「明示的に空を指定した」意味を持つため、削除も絶対化もせず空のまま残す（未設定 undefined とは区別）。
  // Object.hasOwn はキーが存在するかを調べる（値が空でも true）。
  it('preserves an explicit empty runtime directory', () => {
    const cwd = path.join(os.tmpdir(), 'qwen-start-empty');
    const env = buildDaemonStartEnv(
      { QWEN_RUNTIME_DIR: '', QWEN_HOME: '' },
      undefined,
      cwd,
    );
    expect(Object.hasOwn(env, 'QWEN_RUNTIME_DIR')).toBe(true);
    expect(env['QWEN_RUNTIME_DIR']).toBe('');
    expect(Object.hasOwn(env, 'QWEN_HOME')).toBe(true);
    expect(env['QWEN_HOME']).toBe('');
    expect(resolveStartEnvPath('', cwd)).toBe('');
    expect(resolveStartEnvPath(undefined, cwd)).toBeUndefined();
  });

  it('drops every private marker by prefix', () => {
    const env = buildDaemonStartEnv(
      {
        QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1',
        QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER: '1',
        QWEN_CODE_PRIVATE_ACP_CAPABILITY: '1',
      },
      undefined,
    );
    expect(env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME']).toBeUndefined();
    expect(
      env['QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER'],
    ).toBeUndefined();
    expect(env['QWEN_CODE_PRIVATE_ACP_CAPABILITY']).toBeUndefined();
  });

  // 【補足】it.skipIf(条件) は条件が真のときテストをスキップする。シンボリックリンク作成に権限が要る Windows を除外。
  // ワークスペースのパスはシンボリックリンクを解決した実体パス（realpath）に正規化されることを確認。
  it.skipIf(process.platform === 'win32')(
    'canonicalizes a symlinked workspace',
    async () => {
      const root = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-start-workspace-'),
      );
      const real = path.join(root, 'real');
      const alias = path.join(root, 'alias');
      await fsp.mkdir(real);
      await fsp.symlink(real, alias);
      try {
        const [canonical] = await canonicalizeStartWorkspaces([alias]);
        expect(canonical).toBe(await fsp.realpath(real));
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】更新日時（utimes で 2 日前に設定）が保持期間を過ぎた起動ログだけが削除されることを確認。
  it('sweeps stale start logs', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-start-logs-'));
    const oldFile = path.join(dir, 'start-old.log');
    const newFile = path.join(dir, 'start-new.log');
    await fsp.writeFile(oldFile, 'old');
    await fsp.writeFile(newFile, 'new');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await fsp.utimes(oldFile, old, old);
    try {
      sweepStaleStartLogs(dir);
      await expect(fsp.stat(oldFile)).rejects.toThrow();
      await expect(fsp.stat(newFile)).resolves.toBeDefined();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  // 【補足】status/stop などの対象選択: 1 台なら自動選択、複数台ならポート指定か --all が必要（曖昧なら空配列）。
  it('selects exactly one daemon only when the choice is unambiguous', () => {
    const one = entry(4170);
    const two = entry(4171);

    expect(selectDaemonEntries([one], {})).toEqual([one]);
    expect(selectDaemonEntries([one, two], {})).toEqual([]);
    expect(selectDaemonEntries([one, two], { port: 4171 })).toEqual([two]);
    expect(selectDaemonEntries([one, two], { all: true })).toEqual([one, two]);
  });

  it('formats ages for humans', () => {
    expect(formatDaemonAge(0)).toBe('0s');
    expect(formatDaemonAge(65_000)).toBe('1m');
    expect(formatDaemonAge(3_600_000)).toBe('1h');
    expect(formatDaemonAge(86_400_000)).toBe('1d');
  });

  // 【補足】processStartMatchesRecord(記録時刻, プロセス開始時刻) の許容範囲を確認する。
  // 開始が記録より最大 10 分前まで、または 5 秒後までなら一致とみなす。
  // 開始時刻が取れない・記録時刻が不正な場合は判定材料が無いので true（否定しない）。
  it('treats a process that started after the record as a reused pid', () => {
    const recorded = '2026-10-19T00:00:00.000Z';
    const at = Date.parse(recorded);
    // A slow start may predate the record, but a much older process cannot
    // be the daemon (e.g. a pid reused across a namespace).
    // 起動に時間がかかるとプロセスの開始が記録より先になる。
    // ただし、はるかに古いプロセスはそのデーモンではない。
    // 別の名前空間で同じ PID が使われる場合などが該当する。
    expect(processStartMatchesRecord(recorded, at - 60_000)).toBe(true);
    expect(processStartMatchesRecord(recorded, at - 3_600_000)).toBe(false);
    // Clock precision inside the tolerance is still the recorded daemon.
    // 許容範囲内の時計の精度差なら、記録されたデーモンとみなす。
    expect(processStartMatchesRecord(recorded, at + 1_000)).toBe(true);
    // A later start cannot be the daemon that wrote the record.
    // 記録より後に開始したプロセスは、その記録を書いたデーモンではない。
    expect(processStartMatchesRecord(recorded, at + 60_000)).toBe(false);
    expect(processStartMatchesRecord(recorded, undefined)).toBe(true);
    expect(processStartMatchesRecord('not-a-date', at)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】テスト実行中の自プロセスの開始時刻を OS から実際に取得し、「今書いた記録」と整合することを確認。
    'reads a live process start time that matches a record written now',
    () => {
      const started = processStartTime(process.pid);
      expect(started).toBeTypeOf('number');
      expect(processStartMatchesRecord(new Date().toISOString(), started)).toBe(
        true,
      );
    },
  );

  // 【補足】`daemon logs` の末尾 N 行表示用。末尾の改行は空行として数えない。
  it('returns the trailing lines of a log', () => {
    expect(tailLines('a\nb\nc\n', 2)).toEqual(['b', 'c']);
    expect(tailLines('a\nb\nc', 10)).toEqual(['a', 'b', 'c']);
    expect(tailLines('', 5)).toEqual([]);
  });

  // 【補足】pidResolvableHere(記録, 現在の名前空間) の判定表。pidNamespace を持たない旧形式の記録は従来どおり参照可能とみなす。
  it('resolves a pid only inside the namespace that wrote the record', () => {
    const record = entry(4170).record;
    expect(pidResolvableHere(record, 'pid:[1]')).toBe(true);
    expect(
      pidResolvableHere({ ...record, pidNamespace: 'pid:[1]' }, 'pid:[1]'),
    ).toBe(true);
    // A record from a container sharing the runtime dir names another process.
    // ランタイムのディレクトリを共有する別のコンテナが書いた記録は、他のプロセスを指す。
    expect(
      pidResolvableHere({ ...record, pidNamespace: 'pid:[2]' }, 'pid:[1]'),
    ).toBe(false);
    // The writing kernel is not this one, so its pid means nothing here.
    // 記録を書いた側が別のカーネルなら、その PID はここでは意味を持たない。
    expect(
      pidResolvableHere({ ...record, pidNamespace: 'pid:[1]' }, undefined),
    ).toBe(false);
  });

  // 【補足】以下 3 件は probeHealth() の判定。ファイル冒頭のモックで isProcessAlive は常に false。
  // - 別名前空間 + 応答あり → running（PID が見えないことは死亡の証拠にならない）
  // - 同じ名前空間 + 応答あり → stale（PID が死んでいるので、応答したのは別アプリと判断）
  // - 別名前空間 + 応答なし → unreachable（記録を消さずに残す）
  it('does not read a foreign pid as death when the listener answers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 })),
    );
    try {
      // A private PID namespace hides the daemon's pid, which is not evidence
      // that the daemon is gone: the answered listener is the proof.
      // 独立した PID 名前空間からデーモンが見えなくても、終了した証拠にはならない。
      // リスナーからの応答で生存を確認する。
      await expect(
        probeHealth({ ...entry(4170).record, pidNamespace: 'pid:[2]' }),
      ).resolves.toBe('running');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still calls a recycled port stale inside one namespace', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 200 })),
    );
    try {
      // Another application may hold the port; inside the namespace the
      // recorded pid is addressable, so its absence still vetoes the answer.
      // ポートを別のアプリケーションが使っている場合がある。
      // 同じ名前空間では記録の PID を直接確認できるので、プロセスが存在しなければ応答だけでは生存とみなさない。
      await expect(
        probeHealth({ ...entry(4170).record, pidNamespace: 'pid:[1]' }),
      ).resolves.toBe('stale');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a foreign record when its listener does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    try {
      // Removing the record here would lose a daemon that is merely
      // unreachable from this namespace.
      // ここで記録を削除すると、この名前空間から到達できないだけのデーモンを見失ってしまう。
      await expect(
        probeHealth({ ...entry(4170).record, pidNamespace: 'pid:[2]' }),
      ).resolves.toBe('unreachable');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】terminateTree(pid, force) のテスト。POSIX では force=false なら SIGTERM（正常終了要求）を送る。
  // process.kill はスパイで差し替え、存在しない大きな PID を使うので実プロセスには影響しない。
  it.skipIf(process.platform === 'win32')(
    'sends SIGTERM to a POSIX daemon',
    () => {
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        terminateTree(999_998, false);
        expect(kill).toHaveBeenCalledWith(999_998, 'SIGTERM');
      } finally {
        kill.mockRestore();
      }
    },
  );

  // 【補足】process.platform を Object.defineProperty で一時的に 'win32' に偽装し、Windows では process.kill を使わないことを確認。
  // 元のプロパティ記述子を保存して finally で戻している（platform は通常書き換え不可のため）。
  it('never signals on Windows, where the kill is unconditional', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      // process.kill there is TerminateProcess: it runs no handler and leaves
      // the daemon's children behind, so the tree goes through taskkill.
      // この環境の process.kill は TerminateProcess に相当し、ハンドラーを通さず子プロセスを残す。
      // そこで taskkill でツリー全体を終了する。
      terminateTree(999_998, false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      kill.mockRestore();
    }
  });

  // 【補足】`daemon logs --follow` の追跡（followFile）で、stdout への書き込みが EPIPE（読み手が閉じたパイプ）で
  // 失敗したら追跡を終える（Promise が解決する）ことを確認。void は戻り値の Promise を意図的に待たない印。
  // vi.waitFor は条件が満たされるまで最大 5 秒再試行する。
  it('ends a follow once the reader closed the pipe', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qws-follow-'));
    const file = path.join(dir, 'daemon.log');
    await fsp.writeFile(file, 'line one\n');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
    });
    let settled = false;
    try {
      void followFile(file, 0).then(() => {
        settled = true;
      });
      // A reader that exits (`| head`) closes the pipe; the follow must end
      // instead of re-reading the same bytes forever.
      // 読み手が終了する（例 | head）とパイプが閉じる。
      // 同じバイトを読み続けず、追跡表示を終了する必要がある。
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 5_000 });
    } finally {
      write.mockRestore();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

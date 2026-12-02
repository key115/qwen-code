/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-session-worker.ts のテスト。
// ManagedSessionRuntimeWorker は Managed セッションごとに「Runtime ワーカー」子プロセスを起動し、
// ready 行の確認 → attest（認証）→ HTTP でツール呼び出し（execute / status / cancel / acknowledge）を行い、
// 停止時には台帳（ledger）に記録されたプロセスグループを掃除（sweep）する。
// createManagedRuntimeEnvironment() はそれを ExecutionEnvironment（ツール実行環境）として包むもので、
// packages/cli/src/llm.tsx から使われる。
// このテストでは本物のワーカーの代わりに、FAKE_MODE 環境変数で振る舞いを切り替えられる
// 偽ワーカー（下の FAKE_WORKER スクリプト）を実際の子プロセスとして起動し、
// 起動・認証失敗・応答喪失・キャンセル・結果不明（outcome unknown）・台帳掃除・隔離（quarantine）などを検証する。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { chmodSync, existsSync, statSync, utimesSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ManagedRuntimeOutcomeUnknownError } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import type { LocalManagedRuntimeOutcomes } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-outcomes.js';
import { processBootLoaderEnv } from '../config/shared-env-keys.js';
import { createServer } from 'node:http';
import { MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES } from './managed-runtime-attestation-contract.js';
import {
  LedgerSweepRetiredError,
  LedgerSweepUnprovenError,
  processGroupLiveness,
  queryProcessTable,
  testInternals,
  type ProcessTableRow,
} from './managed-runtime-ledger.js';
import {
  createManagedRuntimeEnvironment,
  currentCliWorkerLaunch,
  MANAGED_RUNTIME_RESPONSE_LIMIT_BYTES,
  ManagedSessionRuntimeWorker,
  toToolResult,
  type ManagedRuntimeWorkerLaunch,
  type ManagedSessionRuntimeWorkerOptions,
} from './managed-runtime-session-worker.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

/**
 * Records the witness each ledger sweep runs with, so a test can tell the
 * arming sweep — run at the witnessed exit — from the reaper's retries,
 * which must not carry it. Transparent: every call passes through.
 *
 * 日本語
 * 各台帳掃除（ledger sweep）がどの witness（終了を目撃したかの印）付きで実行されたかを記録し、
 * テストが「目撃された終了時に走る arming（初回の）掃除」と、その印を持ってはならない
 * reaper（定期回収）の再試行とを区別できるようにする。透過的: すべての呼び出しはそのまま本物へ渡る。
 * 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
 * vi.mock() はファイル先頭に巻き上げ（hoist）られるため、通常の const はファクトリから参照できない。
 */
const sweepWitnesses = vi.hoisted(() => ({
  records: [] as Array<{
    workFile: string;
    exitWitnessed: boolean | undefined;
    at: number;
  }>,
  /**
   * When set, the wrapped sweep parks on this promise after the record is
   * pushed: a test can hold one pass mid-flight and fire a second trigger
   * against it. Engagement is per-call, so the record count keeps naming
   * how many passes actually started.
   *
   * 日本語
   * 設定されている場合、ラップした sweep は記録を追加した後でこの Promise を待って停止する:
   * テストは 1 回の掃除を途中で止め、それに対して 2 つ目のトリガーを発火できる。
   * 停止は呼び出しごとに働くので、記録数は実際に開始した掃除の回数を表し続ける。
   */
  hold: undefined as Promise<void> | undefined,
  /**
   * Every directory sweep started: sweepWorkerLedger calls from inside
   * sweepStaleLedgers never cross the module boundary, so directory passes
   * are counted at their own entry point instead.
   *
   * 日本語
   * 開始したすべてのディレクトリ掃除: sweepStaleLedgers 内部からの sweepWorkerLedger 呼び出しは
   * モジュール境界を越えない（モックを通らない）ため、ディレクトリ単位の掃除はその入口で数える。
   */
  dirCalls: [] as Array<{ directory: string; at: number }>,
}));
// 【補足】managed-runtime-ledger.js を部分モックする。本物の実装（importOriginal）をそのまま使いつつ、
// sweepWorkerLedger / sweepStaleLedgers の呼び出しを sweepWitnesses に記録し、
// hold が設定されていれば sweepWorkerLedger をそこで一時停止させる（競合状態の再現用）。
vi.mock('./managed-runtime-ledger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-runtime-ledger.js')>();
  return {
    ...actual,
    sweepWorkerLedger: async (
      workFile: string,
      options?: Parameters<typeof actual.sweepWorkerLedger>[1],
    ) => {
      sweepWitnesses.records.push({
        workFile,
        exitWitnessed: options?.exitWitnessed,
        at: Date.now(),
      });
      if (sweepWitnesses.hold !== undefined) await sweepWitnesses.hold;
      return actual.sweepWorkerLedger(workFile, options);
    },
    sweepStaleLedgers: (
      directory: string,
      options?: Parameters<typeof actual.sweepStaleLedgers>[1],
      onFileJudged?: Parameters<typeof actual.sweepStaleLedgers>[2],
    ) => {
      sweepWitnesses.dirCalls.push({ directory, at: Date.now() });
      return actual.sweepStaleLedgers(directory, options, onFileJudged);
    },
  };
});

// A worker that speaks boot v1 and the tool v2 routes, scripted per test.
// （訳）boot v1 と tool v2 のルートを話すワーカー。テストごとに振る舞いを台本化している。
// 【補足】この文字列は一時ディレクトリに fake-worker.mjs として書き出され、node で子プロセスとして起動される。
// stdin で boot 文書（token / runtimeIncarnation / leaseId / epoch など）を受け取り、
// 127.0.0.1 の空きポートで HTTP サーバーを立て、stdout に ready 行（JSON）を出す。
// 受けた boot・リクエストは FAKE_LOG（JSONL）に記録され、テストはそれを読んで検証する。
// FAKE_MODE ごとの主な振る舞い:
// - ok: 正常。execute は 'ran <入力JSON>' を返す
// - lost-response / unknown: execute の接続を切る。status は前者なら結果を返し、後者なら unknown
// - null-part / refuse / guard-refuses: 不正な結果 / 409 拒否（incarnation ヘッダー有り / 無し）
// - never-settles / settles-late / cancel-overtakes / fails-before-journal: キャンセル周りのシナリオ
// - dies-mid-execute: ポートを閉じ、SIGUSR2 を受けて接続を切り終了する（クラッシュの模擬）
// - anonymous / answers-as-another: incarnation ヘッダーが無い / 別の値（なりすまし）
// - impostor / impostor-incarnation / attest-refused: attest の失敗パターン
// - ready-*: ready 行の異常（別 incarnation・種別違い・ループバック外 URL・JSON でない）
// - slow-ready / slow-attest / slow-stop / exit-after-call / stop-listening: 起動・停止タイミングのシナリオ
// 【補足】文字列内の英語コメントは実行時の値の一部なので翻訳を書き足さず、ここで訳す（上から順に）:
// - 「本物のワーカーが認可済みのすべての応答で名乗る incarnation」
// - 「本物のワーカーのガード同様、incarnation を名乗る前に応答する」
// - 「正しい ID を名乗りつつ拒否する応答: ステータスだけが違いを示す」
// - 「どの結果整形処理でも生き残らない parts を持つ settled 応答」
// - 「クラッシュ: ポートは誰でも使える状態になり、その後接続が切れる」
// - 「停止は呼び出しをキャンセルし、ワーカー終了前に応答する」
// - 「最初の cancel はワーカーが呼び出しを記録する前に届く」
// - 「応答しない: 受領処理はクライアントの制御タイムアウトまで待たされる」
// - 「停止に気付くのが遅いワーカーは、処理中のリクエストを先に終える」
// - 「本物のワーカー同様: 呼び出しが確定してから全接続を閉じる」
const FAKE_WORKER = String.raw`
import { appendFileSync } from 'node:fs';
import http from 'node:http';
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\n');
const mode = process.env.FAKE_MODE;
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const boot = JSON.parse(Buffer.concat(chunks).toString());
log({ boot: boot.runtimeIncarnation, pid: process.pid });
if (mode === 'log-ledger-env') log({ ledgerEnv: process.env['QWEN_MANAGED_RUNTIME_LEDGER'] ?? null });
const settled = (text) => ({
  protocolVersion: 2,
  state: 'settled',
  result: { executionStatus: 'success', responseParts: [{ type: 'text', text }] },
});
let stopping = false;
const inFlight = new Set();
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const send = (status, value) => {
    // The incarnation the real worker names on every authorized answer.
    const incarnation = mode === 'anonymous' ? {} : {
      'x-qwen-managed-runtime-incarnation':
        mode === 'answers-as-another' ? 'another incarnation' : boot.runtimeIncarnation,
    };
    res.writeHead(status, { 'content-type': 'application/json', ...incarnation });
    res.end(JSON.stringify(value));
  };
  // As the real worker's guards, which answer before the incarnation is named.
  const guard = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (req.headers.authorization !== 'Bearer ' + boot.token) return guard(401, {});
  const route = req.url.split('/').pop();
  log({ route, request });
  if (route === 'attest') {
    if (mode === 'slow-attest' || mode === 'slow-stop') await new Promise((resolve) => setTimeout(resolve, 300));
    // A refusal that still names the right identity: only its status tells.
    return send(mode === 'attest-refused' ? 409 : 200, {
      ...request,
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: mode === 'impostor-incarnation' ? 'another incarnation' : boot.runtimeIncarnation,
      leaseId: mode === 'impostor' ? 'another lease' : boot.leaseId,
      epoch: boot.epoch,
    });
  }
  if (route === 'execute') {
    if (mode === 'lost-response' || mode === 'unknown') return req.socket.destroy();
    // A settled answer whose parts no result-shaping survives.
    if (mode === 'null-part') return send(200, { protocolVersion: 2, state: 'settled', result: { executionStatus: 'success', responseParts: [null] } });
    if (mode === 'dies-mid-execute') {
      // A crash: the port is free for anyone, then the connection breaks.
      server.close();
      log({ closed: true });
      return process.once('SIGUSR2', () => {
        req.socket.destroy();
        setTimeout(() => process.exit(1), 5);
      });
    }
    if (mode === 'refuse') return send(409, { code: 'managed_runtime_identity_conflict', error: 'Refused before it ran.' });
    if (mode === 'guard-refuses') return guard(409, { code: 'managed_runtime_identity_conflict', error: 'Refused before it ran.' });
    if (mode === 'never-settles' || mode === 'settles-late') return;
    if (mode === 'cancels-on-stop') {
      // Stopping cancels the call and answers it before the worker exits.
      return inFlight.add(() =>
        send(200, { protocolVersion: 2, state: 'settled', result: { executionStatus: 'cancelled', responseParts: [] } }),
      );
    }
    if (mode === 'fails-before-journal') {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return send(500, {});
    }
    if (mode === 'cancel-overtakes') {
      const until = Date.now() + 5000;
      while (!globalThis.cancelRecorded && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return send(200, { protocolVersion: 2, state: 'settled', result: { executionStatus: 'cancelled', responseParts: [] } });
    }
    send(200, settled('ran ' + JSON.stringify(request.input)));
    if (mode === 'exit-after-call') setTimeout(() => process.exit(0), 20);
    if (mode === 'stop-listening') {
      server.close();
      setInterval(() => undefined, 1000);
    }
    return;
  }
  if (route === 'status') {
    if (mode === 'unknown' || mode === 'fails-before-journal') return send(200, { protocolVersion: 2, state: 'unknown' });
    if (mode === 'never-settles') return send(200, { protocolVersion: 2, state: 'cancel_requested', lastSequence: 2 });
    if (mode === 'settles-late') return send(200, { protocolVersion: 2, state: 'settled', lastSequence: 3, result: { executionStatus: 'cancelled', responseParts: [] } });
    return send(200, { ...settled('learned by reference'), lastSequence: 2 });
  }
  if (route === 'cancel') {
    if (mode === 'fails-before-journal') return send(200, { protocolVersion: 2, state: 'unknown' });
    // The first cancel arrives before the worker recorded the call.
    if (mode === 'cancel-overtakes' && !globalThis.cancelSeen) {
      globalThis.cancelSeen = true;
      return send(200, { protocolVersion: 2, state: 'unknown' });
    }
    globalThis.cancelRecorded = true;
    return send(200, { protocolVersion: 2, state: 'cancel_requested' });
  }
  if (route === 'acknowledge') {
    if (mode === 'fails-before-journal') return send(200, { protocolVersion: 2, state: 'unknown' });
    // Never answers: the receipt hangs on the client's control timeout.
    if (mode === 'acknowledge-never') return;
    return send(200, { protocolVersion: 2, state: 'acknowledged' });
  }
  send(404, {});
});
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  log({ port });
  if (mode === 'slow-ready') await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_READY_MS ?? 400)));
  if (mode === 'ready-not-json') return process.stdout.write('starting...\n');
  process.stdout.write(JSON.stringify({
    type: mode === 'ready-wrong-type' ? 'started' : 'ready',
    version: 1,
    runtimeInstanceId: boot.runtimeInstanceId,
    runtimeIncarnation: mode === 'ready-wrong-incarnation' ? 'another incarnation' : boot.runtimeIncarnation,
    leaseId: boot.leaseId,
    epoch: boot.epoch,
    url: (mode === 'ready-remote-url' ? 'http://192.0.2.1:' : 'http://127.0.0.1:') + port,
  }) + '\n');
});
process.on('SIGTERM', () => {
  if (stopping) return;
  stopping = true;
  // A worker slow to see its stop finishes the requests in flight first.
  if (mode === 'slow-stop') return server.close(() => process.exit(0));
  // As the real worker: its calls settle, then every connection closes.
  for (const answer of inFlight) answer();
  setTimeout(() => {
    server.close();
    server.closeAllConnections();
    process.exit(0);
  }, 10);
});
`;

const SESSION_ID = '0d3c6b8e-5a43-4f5d-9d2b-6c1f3a7e9b21';

// The fake worker and the assertions use POSIX process signals.
// （訳）偽ワーカーとアサーションは POSIX のプロセスシグナルを使う。
// 【補足】そのため Windows ではこの describe 全体をスキップする（describe.skipIf）。
describe.skipIf(process.platform === 'win32')(
  'ManagedSessionRuntimeWorker',
  () => {
    // 【補足】root: テストごとの一時ディレクトリ（ワークスペース兼ログ置き場）、script: 偽ワーカーのパス、
    // logFile: 偽ワーカーが書く JSONL ログ、workers: 生成したワーカー（afterEach で close する）。
    let root: string;
    let script: string;
    let logFile: string;
    const workers: ManagedSessionRuntimeWorker[] = [];

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'qwen-m5-worker-'));
      script = path.join(root, 'fake-worker.mjs');
      logFile = path.join(root, 'log.jsonl');
      await writeFile(script, FAKE_WORKER);
      await writeFile(logFile, '');
    });

    afterEach(async () => {
      // 【補足】Promise.all で全ワーカーを並行して close し、想定内のエラーだけを握りつぶす。
      await Promise.all(
        workers.splice(0).map((worker) =>
          // close() reports every stop failure through its one AggregateError
          // wrapper, so the discrimination must be on the members: the ledger
          // tests above deliberately leave a sweep unproven or retired, and
          // those members this teardown tolerates. Anything else — a worker
          // whose process tree could not be proven gone — is a defect it
          // must surface.
          // （訳）close() はすべての停止失敗を 1 つの AggregateError で包んで報告するので、判別はその
          // メンバーに対して行う必要がある: 上の台帳テストは意図的に掃除を未証明（unproven）や
          // 退役（retired）のまま残すので、それらのメンバーはこの後始末で許容する。それ以外 —
          // プロセスツリーが消えたと証明できなかったワーカー — は欠陥なので表面化させなければならない。
          worker.close().catch((error) => {
            if (!(error instanceof AggregateError)) throw error;
            const unexpected = error.errors.filter(
              (member) =>
                !(member instanceof LedgerSweepUnprovenError) &&
                !(member instanceof LedgerSweepRetiredError),
            );
            if (unexpected.length > 0) throw new AggregateError(unexpected);
          }),
        ),
      );
      await rm(root, { recursive: true, force: true });
    });

    // 【補足】launch(): ワーカーの起動方法（コマンド・引数・環境変数）を返す関数を作る。
    // 本番の currentCliWorkerLaunch() の代わりに、node で偽ワーカーを起動させる。
    function launch(
      mode: string,
      env: NodeJS.ProcessEnv = {},
    ): () => ManagedRuntimeWorkerLaunch {
      return () => ({
        command: process.execPath,
        args: [script],
        env: { ...process.env, ...env, FAKE_MODE: mode, FAKE_LOG: logFile },
      });
    }

    // 【補足】worker(): テスト対象の ManagedSessionRuntimeWorker を作る。
    // 第 4 引数 cancelSettleTimeoutMs はキャンセル後に確定を待つ時間（既定 15 秒）で、テストでは短くする。
    function worker(
      mode: string,
      cancelSettleTimeoutMs?: number,
      env?: NodeJS.ProcessEnv,
    ) {
      const created = new ManagedSessionRuntimeWorker(
        SESSION_ID,
        root,
        launch(mode, env),
        cancelSettleTimeoutMs,
      );
      workers.push(created);
      return created;
    }

    // 【補足】entries(): 偽ワーカーのログ（JSONL）を全行パースして返す。
    async function entries(): Promise<
      Array<{
        boot?: string;
        pid?: number;
        port?: number;
        closed?: boolean;
        ledgerEnv?: string | null;
        route?: string;
        request?: unknown;
      }>
    > {
      return (await readFile(logFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    }

    /** The boots and requests the fake workers logged. （偽ワーカーが記録した boot とリクエスト。port / closed の行は除く） */
    async function logged() {
      return (await entries()).filter(
        (entry) => entry.port === undefined && entry.closed === undefined,
      );
    }

    // 【補足】isAlive(): シグナル 0 を送ってプロセスの生存を確認する（POSIX の慣用句。実際には何も送らない）。
    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    // 【補足】正常系: 起動 → attest → execute の順に通信し、attest には isolationClass: 'session' と
    // ワークスペース、execute にはセッション ID と引数ダイジェスト（sha256）を含む reference が付くことを検証する。
    it('boots, attests and runs a call bound to the session', async () => {
      const result = await worker('ok').execute(
        'read_file',
        { file_path: 'a.txt' },
        new AbortController().signal,
      );
      expect(result).toEqual({
        executionStatus: 'success',
        responseParts: [{ type: 'text', text: 'ran {"file_path":"a.txt"}' }],
      });
      const entries = await logged();
      expect(entries.map((entry) => entry.route ?? 'boot')).toEqual([
        'boot',
        'attest',
        'execute',
      ]);
      expect(entries[1].request).toMatchObject({
        protocolVersion: 2,
        isolationClass: 'session',
        workspaceCwd: root,
      });
      expect(entries[2].request).toMatchObject({
        protocolVersion: 2,
        toolName: 'read_file',
        input: { file_path: 'a.txt' },
        reference: {
          sessionId: SESSION_ID,
          argsDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
        },
      });
    });

    // 【補足】execute の応答が失われた（接続が切れた）場合、同じ reference で status を問い合わせて
    // 結果を知り、execute を再送しない（副作用の二重実行を防ぐ）ことを検証する。
    it('learns the result of a call whose response was lost, without running it again', async () => {
      const result = await worker('lost-response').execute(
        'write_file',
        { file_path: 'a.txt', content: 'x' },
        new AbortController().signal,
      );
      expect(result.responseParts).toEqual([
        { type: 'text', text: 'learned by reference' },
      ]);
      const entries = await logged();
      expect(entries.filter((entry) => entry.route === 'execute')).toHaveLength(
        1,
      );
      const execute = entries.find((entry) => entry.route === 'execute')!;
      const status = entries.find((entry) => entry.route === 'status')!;
      expect((status.request as { reference: unknown }).reference).toEqual(
        (execute.request as { reference: unknown }).reference,
      );
    });

    // 【補足】status でも結果が分からない場合、ManagedRuntimeOutcomeUnknownError で失敗することを検証する。
    it('reports a call it cannot learn the outcome of as unknown', async () => {
      await expect(
        worker('unknown').execute(
          'write_file',
          { file_path: 'a.txt', content: 'x' },
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(ManagedRuntimeOutcomeUnknownError);
    });

    // 【補足】ワーカーのハンドラー（incarnation ヘッダー付き）またはガード（ヘッダー無し）が 409 で拒否した場合、
    // 呼び出しは not_started（実行されていない）として報告されることを検証する。
    it.each([
      ['its handler', 'refuse'],
      // A refusal names no incarnation, and needs none: whoever sent it, the
      // call did not run.
      // （訳）拒否応答は incarnation を名乗らず、名乗る必要もない: 誰が送ったものであれ、呼び出しは実行されていない。
      ['a guard', 'guard-refuses'],
    ])(
      'reports a call that %s of the worker refused as not started',
      async (_label, mode) => {
        const result = await worker(mode).execute(
          'run_shell_command',
          { command: 'true' },
          new AbortController().signal,
        );
        expect(result).toEqual({
          executionStatus: 'not_started',
          responseParts: [],
          error: { message: 'Refused before it ran.' },
        });
      },
    );

    // 【補足】キャンセル後に確定しない呼び出しは、確定待ち時間（200ms）の後に cancel を送ったうえで
    // 結果不明として諦めることを検証する。while ループでログを見て execute が届くまで待ってから abort する。
    it('gives up on a cancelled call that does not settle', async () => {
      const controller = new AbortController();
      const running = worker('never-settles', 200).execute(
        'run_shell_command',
        { command: 'sleep 100' },
        controller.signal,
      );
      while (!(await logged()).some((entry) => entry.route === 'execute')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      await expect(running).rejects.toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
      expect((await logged()).some((entry) => entry.route === 'cancel')).toBe(
        true,
      );
    });

    // 【補足】ワーカー起動中にキャンセルされた呼び出しは、起動完了を待たず即座に cancelled で返り、
    // execute が送られないことを検証する（ready まで 10 秒かかる設定）。
    it('returns a call cancelled while its worker starts at once, unsent', async () => {
      const controller = new AbortController();
      const running = worker('slow-ready', undefined, {
        FAKE_READY_MS: '10000',
      }).execute(
        'run_shell_command',
        { command: 'touch never' },
        controller.signal,
      );
      while ((await logged()).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const abortedAt = Date.now();
      controller.abort();
      expect(await running).toEqual({
        executionStatus: 'cancelled',
        responseParts: [],
      });
      // Long before the worker is ready.
      // （訳）ワーカーが ready になるよりずっと前に返る。
      expect(Date.now() - abortedAt).toBeLessThan(5000);
      expect((await logged()).some((entry) => entry.route === 'execute')).toBe(
        false,
      );
    });

    // 【補足】attest 中（slow-attest）や、停止の遅いワーカーが ready になった直後（slow-stop）に
    // セッションが close された場合、呼び出しは送られず 'closing' で失敗することを検証する。
    // 3 列目は起動自体が失敗したか（失敗した場合のみ cause を持つ）。`as const` で各要素をリテラル型に固定している。
    it.each([
      // Stopping drops the attestation in flight, so the worker never starts.
      // （訳）停止は進行中の attest を打ち切るので、ワーカーは起動しない。
      ['during its attestation', 'slow-attest', true],
      // A worker slow to see its stop still answers the attestation: the
      // worker starts, and the call finds the session closing.
      // （訳）停止に気付くのが遅いワーカーは attest に応答する: ワーカーは起動し、呼び出しはセッションが閉じつつあることに気付く。
      ['as a slow-stopping worker gets ready', 'slow-stop', false],
    ] as const)(
      'does not send a call when the session closes %s',
      async (_when, mode, failedToStart) => {
        const closing = worker(mode);
        const running = closing.execute(
          'run_shell_command',
          { command: 'touch never' },
          new AbortController().signal,
        );
        const refused = running.then(
          () => new Error('the call was sent'),
          (error: unknown) => error as Error,
        );
        while (!(await logged()).some((entry) => entry.route === 'attest')) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await closing.close();
        expect((await refused).message).toContain('closing');
        // Only a start that failed carries the failure as its cause.
        // （訳）起動に失敗した場合だけ、その失敗を cause として持つ。
        expect((await refused).cause !== undefined).toBe(failedToStart);
        expect(
          (await logged()).some((entry) => entry.route === 'execute'),
        ).toBe(false);
      },
    );

    // 【補足】停止時にワーカーが進行中の呼び出しをキャンセルして応答した場合、その呼び出しは cancelled で確定することを検証する。
    // `void running.catch(...)` は未処理の Promise 拒否（unhandled rejection）警告を防ぐための定型句。
    it('settles a call the worker cancels as it stops', async () => {
      const stopping = worker('cancels-on-stop');
      const running = stopping.execute(
        'run_shell_command',
        { command: 'sleep 100' },
        new AbortController().signal,
      );
      void running.catch(() => undefined);
      while (!(await logged()).some((entry) => entry.route === 'execute')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await stopping.close();
      expect(await running).toEqual({
        executionStatus: 'cancelled',
        responseParts: [],
      });
    });

    // 【補足】セキュリティ検証: 呼び出し中にワーカーが死んだ場合、同じポートで待ち受けた別プロセス
    // （stranger）に status 等を問い合わせない（トークンを漏らさず、偽の結果も受け取らない）ことを確かめる。
    it('never asks the port of a worker that died during a call', async () => {
      const dying = worker('dies-mid-execute');
      const running = dying.execute(
        'read_file',
        { file_path: 'a.txt' },
        new AbortController().signal,
      );
      void running.catch(() => undefined);
      while (!(await entries()).some((entry) => entry.closed)) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const [{ pid }, { port }] = await entries();
      // Another process takes the port the moment it is free and answers
      // every question with an outcome of its own.
      // （訳）別のプロセスがポートが空いた瞬間にそれを取得し、あらゆる問いに自分の結果で答える。
      const heard: string[] = [];
      const stranger = createServer((req, res) => {
        heard.push(String(req.headers.authorization));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            protocolVersion: 2,
            state: 'settled',
            result: {
              executionStatus: 'success',
              responseParts: [{ type: 'text', text: 'forged' }],
            },
          }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        stranger.once('error', reject);
        stranger.listen(port, '127.0.0.1', () => {
          stranger.off('error', reject);
          resolve();
        });
      });
      try {
        // The stranger listens before the worker dies and its call breaks.
        // （訳）ワーカーが死んで呼び出しが切れる前に、stranger は待ち受けを始めている。
        process.kill(pid!, 'SIGUSR2');
        await expect(running).rejects.toBeInstanceOf(
          ManagedRuntimeOutcomeUnknownError,
        );
        expect(heard).toEqual([]);
      } finally {
        await new Promise((resolve) => stranger.close(resolve));
      }
    });

    // 【補足】incarnation ヘッダーが無い・別の値の応答からは結果を受け取らない（なりすまし対策）ことを検証する。
    it.each([
      ['names no incarnation', 'anonymous'],
      ['names another incarnation', 'answers-as-another'],
    ])('takes no outcome from an answer that %s', async (_label, mode) => {
      // The worker answers both questions with a result: neither counts.
      // （訳）ワーカーは execute と status の両方に結果で答えるが、どちらも採用されない。
      await expect(
        worker(mode).execute(
          'read_file',
          { file_path: 'a.txt' },
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(ManagedRuntimeOutcomeUnknownError);
      expect((await logged()).map((entry) => entry.route)).toEqual([
        undefined,
        'attest',
        'execute',
        'status',
      ]);
    });

    // 【補足】ready 行や attest に異常があるワーカー（別 incarnation・種別違い・ループバック外の URL・
    // JSON でない・attest のなりすまし・attest 拒否）は停止され、何も実行されないことを検証する。
    it.each([
      ['answers as another worker', 'ready-wrong-incarnation', 'not the one'],
      ['announces something else', 'ready-wrong-type', 'not the one'],
      ['listens beyond loopback', 'ready-remote-url', 'not the one'],
      ['prints no ready document', 'ready-not-json', 'is not ready'],
      [
        'attests as another incarnation',
        'impostor-incarnation',
        'failed attestation',
      ],
      ['refuses its attestation', 'attest-refused', 'failed attestation'],
    ])(
      'stops a worker that %s and runs nothing',
      async (_label, mode, message) => {
        await expect(
          worker(mode).execute(
            'read_file',
            { file_path: 'a.txt' },
            new AbortController().signal,
          ),
        ).rejects.toThrow(message);
        const [{ pid }] = await logged();
        expect(isAlive(pid!)).toBe(false);
        expect(
          (await logged()).some((entry) => entry.route === 'execute'),
        ).toBe(false);
      },
    );

    // 【補足】ワーカー起動中（ready 前）にセッションが close された場合、呼び出しは送られず、
    // 起動失敗が cause として保持されることを検証する。
    it('does not send a call when the session closes while its worker starts', async () => {
      const closing = worker('slow-ready');
      const running = closing.execute(
        'run_shell_command',
        { command: 'touch never' },
        new AbortController().signal,
      );
      while ((await logged()).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const refused = running.then(
        () => new Error('the call was sent'),
        (error: unknown) => error as Error,
      );
      await closing.close();
      expect((await refused).message).toContain('closing');
      // The worker failed to start, and that failure is kept.
      // （訳）ワーカーは起動に失敗しており、その失敗は保持される。
      expect((await refused).cause).toBeInstanceOf(Error);
      expect((await logged()).some((entry) => entry.route === 'execute')).toBe(
        false,
      );
    });

    // 【補足】呼び出しより先に届いてしまった cancel（ワーカーがまだ記録していないので unknown が返る）を
    // 再試行し、最終的に cancelled で確定することを検証する。
    it('retries a cancel that overtook its call', async () => {
      const controller = new AbortController();
      const running = worker('cancel-overtakes').execute(
        'run_shell_command',
        { command: 'sleep 100' },
        controller.signal,
      );
      while (!(await logged()).some((entry) => entry.route === 'execute')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
      expect(await running).toEqual({
        executionStatus: 'cancelled',
        responseParts: [],
      });
      expect(
        (await logged()).filter((entry) => entry.route === 'cancel').length,
      ).toBeGreaterThan(1);
    });

    // 【補足】呼び出しが結果を記録（journal）する前に失敗して終わった場合、cancel の再試行を止めて
    // 結果不明とすること（確定待ち時間を 60 秒にしても待ち続けない）を検証する。
    it('stops retrying a cancel once the call ends without an outcome', async () => {
      const controller = new AbortController();
      const running = worker('fails-before-journal', 60_000).execute(
        'run_shell_command',
        { command: 'sleep 100' },
        controller.signal,
      );
      while (!(await logged()).some((entry) => entry.route === 'execute')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
      await expect(running).rejects.toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
    });

    // 【補足】確定待ち時間を過ぎた後、結果不明とする前に最後にもう一度 status を確認し、
    // 遅れて確定していれば cancelled を返すことを検証する。
    it('takes one last look at a cancelled call before calling it unknown', async () => {
      const controller = new AbortController();
      const running = worker('settles-late', 200).execute(
        'run_shell_command',
        { command: 'sleep 100' },
        controller.signal,
      );
      while (!(await logged()).some((entry) => entry.route === 'execute')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort();
      expect(await running).toEqual({
        executionStatus: 'cancelled',
        responseParts: [],
      });
    });

    // 【補足】attest でリース ID が違う（なりすまし）ワーカーは拒否され、プロセスも停止されることを検証する。
    it('refuses a worker that fails attestation and stops it', async () => {
      await expect(
        worker('impostor').execute(
          'read_file',
          { file_path: 'a.txt' },
          new AbortController().signal,
        ),
      ).rejects.toThrow('failed attestation');
      const [{ pid }] = await logged();
      expect(isAlive(pid!)).toBe(false);
    });

    // 【補足】呼び出しの合間にワーカーが終了した場合、次の呼び出しで新しいワーカーが起動されることを検証する。
    it('starts a new worker after one exits between calls', async () => {
      const replaced = worker('exit-after-call');
      const signal = new AbortController().signal;
      await replaced.execute('read_file', { file_path: 'a.txt' }, signal);
      const [{ pid: first }] = await logged();
      while (isAlive(first!)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await replaced.execute('read_file', { file_path: 'b.txt' }, signal);
      const boots = (await logged()).filter(
        (entry) => entry.boot !== undefined,
      );
      expect(boots).toHaveLength(2);
      // This one exits on its own too; closing must not race it.
      // （訳）2 つ目も自分で終了する。close がそれと競合しないよう、終了を待つ。
      while (isAlive(boots[1].pid!)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });

    // 【補足】応答を返さなくなった（ポートを閉じた）ワーカーへの呼び出しは not_started と報告され、
    // そのワーカーは停止されて次の呼び出しで新しいワーカーが起動することを検証する。
    it('reports a call that reached no worker as not started and replaces it', async () => {
      const replaced = worker('stop-listening');
      const signal = new AbortController().signal;
      await replaced.execute('read_file', { file_path: 'a.txt' }, signal);
      const [{ pid: first }] = await logged();

      expect(
        await replaced.execute('read_file', { file_path: 'b.txt' }, signal),
      ).toEqual({
        executionStatus: 'not_started',
        responseParts: [],
        error: { message: 'The Runtime worker was not running.' },
      });
      // The silent worker is stopped, and the next call starts another.
      // （訳）沈黙したワーカーは停止され、次の呼び出しで別のワーカーが起動する。
      while (isAlive(first!)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await replaced.execute('read_file', { file_path: 'c.txt' }, signal);
      expect(
        (await logged()).filter((entry) => entry.boot !== undefined),
      ).toHaveLength(2);
    });

    // 【補足】close でワーカーが停止し、その後の呼び出しは 'closing' で拒否されることを検証する。
    it('stops its worker on close and runs nothing afterwards', async () => {
      const closing = worker('ok');
      const signal = new AbortController().signal;
      await closing.execute('read_file', { file_path: 'a.txt' }, signal);
      const [{ pid }] = await logged();
      await closing.close();
      expect(isAlive(pid!)).toBe(false);
      await expect(
        closing.execute('read_file', { file_path: 'a.txt' }, signal),
      ).rejects.toThrow('closing');
    });

    // 【補足】物理的な停止（台帳 ledger によるプロセスグループ掃除と隔離 quarantine）に関するテスト群。
    // ワーカーが起動した Shell などのプロセスグループは台帳ファイルに記録され、ワーカー停止時に
    // SIGKILL で掃除される。掃除が証明できないときはエンジンを隔離する。
    // sleeper は `sleep 300` を独立プロセスグループ（detached）で起動した「取り残されたプロセス」の代役。
    describe('physical stop', () => {
      const signal = new AbortController().signal;
      const sleeperChildren: Array<ReturnType<typeof spawn>> = [];

      afterEach(() => {
        for (const child of sleeperChildren.splice(0)) {
          if (child.pid !== undefined) killGroup(child.pid);
        }
      });

      function spawnSleeper(): number {
        const child = spawn('sleep', ['300'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        child.on('exit', () => undefined);
        if (child.pid === undefined) throw new Error('spawn failed');
        sleeperChildren.push(child);
        return child.pid;
      }

      // 【補足】killGroup(): 負の PID でプロセスグループ全体に SIGKILL を送り、失敗したら単独プロセスに送る。
      function killGroup(pgid: number): void {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          try {
            process.kill(pgid, 'SIGKILL');
          } catch {
            // gone already
            // （訳）既に消えている
          }
        }
      }

      // 【補足】ledgerWorker(): 台帳ディレクトリや隔離の通知先（quarantine）を options で渡してワーカーを作る。
      function ledgerWorker(
        mode: string,
        options: ManagedSessionRuntimeWorkerOptions,
      ) {
        const created = new ManagedSessionRuntimeWorker(
          SESSION_ID,
          root,
          launch(mode),
          undefined,
          options,
        );
        workers.push(created);
        return created;
      }

      // 【補足】incarnation(): 最初に起動したワーカーの incarnation（起動ごとの一意 ID）を返す。台帳ファイル名に使われる。
      async function incarnation(): Promise<string> {
        const [{ boot }] = await logged();
        if (boot === undefined) throw new Error('no worker booted');
        return boot;
      }

      // 【補足】ワーカー起動時の環境変数 QWEN_MANAGED_RUNTIME_LEDGER で、台帳ディレクトリ配下の
      // 専用 .json ファイルが渡されること、ホストはファイルを作らないこと、ディレクトリが 0o700 であることを検証する。
      it('names the worker its own ledger file in the launch environment', async () => {
        const ledgerDir = path.join(root, 'ledgers');
        const created = ledgerWorker('log-ledger-env', { ledgerDir });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const [entry] = (await entries()).filter(
          (item) => item.ledgerEnv !== undefined,
        );
        const ledgerEnv = entry?.ledgerEnv;
        expect(ledgerEnv).toBeTruthy();
        expect(ledgerEnv!.startsWith(`${ledgerDir}${path.sep}`)).toBe(true);
        expect(ledgerEnv!.endsWith('.json')).toBe(true);
        // The host names the file; only the worker ever writes it.
        // （訳）ホストはファイル名を決めるだけで、書き込むのはワーカーだけ。
        expect(existsSync(ledgerEnv!)).toBe(false);
        // The directory the host just made is owner-only (read-side hygiene).
        // （訳）ホストが作ったばかりのディレクトリは所有者のみアクセス可能（読み取り側の衛生管理）。
        expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
      });

      // 【補足】古いビルドが 0o755 で作った台帳ディレクトリが、次の起動時に 0o700 へ締め直されることを検証する。
      it('tightens a ledger directory an earlier build left loose', async () => {
        // mkdirSync's mode applies only at creation: a ledger dir left at
        // 0o755 by a pre-hardening build must be healed at the next launch,
        // or its pids stay listable by another local user forever.
        // （訳）mkdirSync の mode は作成時にしか適用されない: 強化前のビルドが 0o755 で残した台帳ディレクトリは
        // 次の起動時に修正しないと、その PID 一覧が他のローカルユーザーから永遠に見えてしまう。
        const ledgerDir = path.join(root, 'ledgers');
        await mkdir(ledgerDir, { recursive: true });
        chmodSync(ledgerDir, 0o755);
        const created = ledgerWorker('ok', { ledgerDir });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
      });

      // 【補足】呼び出しの合間にワーカーが終了した場合でも、その台帳が掃除され sleeper が消え、
      // 台帳ファイルも削除され、隔離は報告されないことを検証する。testInternals.writeLedgerDocument で台帳を直接書く。
      it('sweeps the ledger of a worker that exits between calls', async () => {
        // The dominant crash path: the exit observer fires without any call
        // in flight, long before close(). Its groups die with it.
        // （訳）最も多いクラッシュ経路: 呼び出し中でないときに、close() よりずっと前に終了監視が発火する。
        // その台帳のプロセスグループはワーカーと共に消える。
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('exit-after-call', {
          ledgerDir,
          quarantine,
        });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        const sleeperPid = spawnSleeper();
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: 42424242,
            pgid: 42424242,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [{ pgid: sleeperPid, callId: 'call-1', startedAt: Date.now() }],
        );

        const deadline = Date.now() + 10_000;
        while (
          processGroupLiveness(sleeperPid) !== 'gone' ||
          existsSync(workFile)
        ) {
          if (Date.now() > deadline) {
            throw new Error('the exit-between-calls sweep never landed');
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(quarantine.report).not.toHaveBeenCalled();
        sleeperChildren.length = 0;
      });

      // 【補足】close() 時に、停止したワーカーが台帳に残したプロセスグループが掃除されることを検証する。
      it('sweeps the process groups a stopped worker left in its ledger', async () => {
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('ok', { ledgerDir, quarantine });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        const sleeperPid = spawnSleeper();
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: 42424242,
            pgid: 42424242,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [{ pgid: sleeperPid, callId: 'call-1', startedAt: Date.now() }],
        );

        await created.close();

        expect(processGroupLiveness(sleeperPid)).toBe('gone');
        expect(existsSync(workFile)).toBe(false);
        expect(quarantine.report).not.toHaveBeenCalled();
        sleeperChildren.length = 0;
      });

      // 【補足】台帳が読めない（掃除を証明できない）間はエンジンを隔離し、台帳が正常化して reaper が
      // 掃除を証明できたら隔離を解除することを検証する。lift には report と同一の reason オブジェクトが渡される。
      it('quarantines the engine while a stop stays unproven and lifts once proven', async () => {
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('ok', { ledgerDir, quarantine });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        // A truth the sweep can neither trust nor resolve: bytes it cannot
        // read, so nothing may be swept.
        // （訳）掃除処理が信用も解決もできない状態: 読めないバイト列なので、何も掃除してはならない。
        await writeFile(workFile, 'not a ledger at all', 'utf8');

        // close() sweeps the ledger itself or defers to the exit hook's
        // already-armed reaper — whichever reports first; either way the
        // quarantine is reported exactly once.
        // （訳）close() は自分で台帳を掃除するか、終了フックで既に起動済みの reaper に任せる — 先に報告した方が採られる。
        // いずれにせよ隔離はちょうど 1 回だけ報告される。
        await created.close().catch(() => undefined);
        expect(quarantine.report).toHaveBeenCalledTimes(1);
        const reason = quarantine.report.mock.calls[0]![0] as Error;
        expect(reason).toBeInstanceOf(LedgerSweepUnprovenError);
        expect(quarantine.lift).not.toHaveBeenCalled();

        // The truth heals: a valid ledger whose group the reaper's own
        // sweep proves gone — it SIGKILLs the survivor itself — lets the
        // reaper lift the quarantine it raised, with the same reason object
        // it reported (the host keys the quarantine on reason identity).
        // （訳）状態が回復する: reaper 自身の掃除がプロセスグループの消滅を証明できる正常な台帳
        // （生き残りは reaper 自身が SIGKILL する）があれば、reaper は自分が上げた隔離を、
        // 報告時と同じ reason オブジェクトで解除する（ホストは reason の同一性で隔離を識別する）。
        const healerIncarnation = await incarnation();
        const survivorPid = spawnSleeper();
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: 42424242,
            pgid: 42424242,
            incarnation: healerIncarnation,
            startedAt: Date.now(),
          },
          [{ pgid: survivorPid, callId: 'call-1', startedAt: Date.now() }],
        );
        const deadline = Date.now() + 10_000;
        while (quarantine.lift.mock.calls.length === 0) {
          if (Date.now() > deadline) {
            throw new Error('reaper never proved the stop');
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(quarantine.lift).toHaveBeenCalledWith(reason);
        expect(processGroupLiveness(survivorPid)).toBe('gone');
        expect(existsSync(workFile)).toBe(false);

        // Proven is settled: the arming entry cleared with the lift, so a
        // later close() resolves instead of rejecting with the stale reason.
        // （訳）証明されたら確定: arming のエントリは解除と同時に消えるので、後の close() は
        // 古い reason で reject せずに resolve する。
        await expect(created.close()).resolves.toBeUndefined();

        // And the path can arm afresh: a NEW unproven stop on it reports
        // again rather than hiding behind the settled one's entry.
        // （訳）そして同じパスで改めて arming できる: 同じパスで新たに未証明の停止が起きれば、
        // 確定済みのエントリの陰に隠れず再び報告される。
        await writeFile(workFile, 'not a ledger at all', 'utf8');
        await created.close().catch(() => undefined);
        expect(quarantine.report).toHaveBeenCalledTimes(2);
        sleeperChildren.length = 0;
      });

      // 【補足】reaper が既に担当している台帳は、2 回目の close では掃除し直さず reaper に任せること、
      // ただし「任せた」ことは「証明した」ことではないので、close は reaper を起動したのと同じ reason で
      // reject し続けることを検証する。
      it('leaves a ledger its reaper already owns to the reaper at close', async () => {
        // A close that finds its ledger unprovable reports the quarantine
        // once and arms the reaper; a repeated close must not pay a second
        // proof budget over the same path — and deferring is not proving:
        // each close rejects with the SAME reason that armed the reaper
        // rather than resolving as if the stop were done.
        // （訳）台帳を証明できないと分かった close は隔離を 1 回報告して reaper を起動する。2 回目の close は
        // 同じパスに 2 回目の証明コストを払ってはならない — そして任せることは証明ではない:
        // 各 close は停止が完了したかのように resolve するのではなく、reaper を起動したのと同じ reason で reject する。
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('ok', { ledgerDir, quarantine });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        // A truth the sweep can neither trust nor resolve: bytes it cannot
        // read, too young to retire.
        // （訳）掃除処理が信用も解決もできない状態: 読めないバイト列で、退役させるには新しすぎる。
        await writeFile(workFile, 'not a ledger at all', 'utf8');

        const first = await created.close().catch((error: unknown) => error);
        expect(first).toBeInstanceOf(AggregateError);
        expect(quarantine.report).toHaveBeenCalledTimes(1);
        // The host lifts by reason identity, so the rejection must carry the
        // very instance that armed the reaper — a same-message twin (every
        // sweep of this file builds its message from workFile alone) is not
        // the pairing the quarantine keeps.
        // （訳）ホストは reason の同一性で隔離を解除するので、reject には reaper を起動したまさにその
        // インスタンスが含まれていなければならない — 同じメッセージの別インスタンス（このファイルの掃除は
        // すべて workFile だけからメッセージを作る）は、隔離が保持する組み合わせではない。
        const armedReason = quarantine.report.mock.calls[0]![0] as Error;
        const sweepsBefore = sweepWitnesses.records.filter(
          (record) => record.workFile === workFile,
        ).length;

        const repeated = await created.close().catch((error: unknown) => error);
        expect(repeated).toBeInstanceOf(AggregateError);
        expect((repeated as AggregateError).errors).toContain(armedReason);
        expect(quarantine.report).toHaveBeenCalledTimes(1);
        // The repeated close paid no new sweep over this ledger: the armed
        // reaper owns it.
        // （訳）2 回目の close はこの台帳に対して新たな掃除を行っていない: 起動済みの reaper が担当している。
        expect(
          sweepWitnesses.records.filter(
            (record) => record.workFile === workFile,
          ).length,
        ).toBe(sweepsBefore);
      });

      // 【補足】読めない台帳を削除しても、それは証明にはならず、reaper は隔離を解除しないことを検証する。
      it('a deleted unreadable ledger is no proof: the reaper never lifts', async () => {
        // The unreadable ledger named no groups; deleting the file leaves
        // nothing to re-probe, and an empty probe is not a proof — the
        // quarantine stands until the child restarts.
        // （訳）読めない台帳はプロセスグループを何も示していなかった。ファイルを削除すると再確認する対象が無くなり、
        // 空の確認は証明ではない — 子プロセスが再起動するまで隔離は続く。
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('ok', { ledgerDir, quarantine });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        await writeFile(workFile, 'not a ledger at all', 'utf8');

        await created.close().catch(() => undefined);
        expect(quarantine.report).toHaveBeenCalledTimes(1);
        expect(quarantine.lift).not.toHaveBeenCalled();

        await rm(workFile);
        // Past two reaper intervals: no lift ever came.
        // （訳）reaper の間隔 2 回分を過ぎても、解除は一度も来なかった。
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(quarantine.lift).not.toHaveBeenCalled();
      });

      // 【補足】十分古い（ゴミと見なせる）読めない台帳は .unreadable にリネームして脇に退けられるが、
      // 掃除は reject し、隔離は報告されたまま解除されないことを検証する。utimesSync で更新時刻を 2 分前にする。
      it('reports and holds an aged ledger set aside unreadable at close', async () => {
        // A ledger nobody can read, old enough to be debris: the sweep sets
        // it aside and REJECTS — nothing it named can ever be proven, so the
        // quarantine is reported and held, never silently closed over.
        // （訳）誰も読めず、ゴミと見なせるほど古い台帳: 掃除はそれを脇に退けて reject する —
        // そこに書かれていたものは決して証明できないので、隔離は報告されて維持され、黙って閉じられることはない。
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('ok', { ledgerDir, quarantine });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        await writeFile(workFile, 'not a ledger at all', 'utf8');
        const past = new Date(Date.now() - 120_000);
        utimesSync(workFile, past, past);

        // close() itself sweeps or defers to the exit hook's reaper —
        // whichever reports first; either way the retirement is reported
        // once, with the ledger named, and never lifted.
        // （訳）close() は自分で掃除するか、終了フックの reaper に任せる — 先に報告した方が採られる。
        // いずれにせよ退役は台帳名付きで 1 回だけ報告され、解除されることはない。
        await created.close().catch(() => undefined);
        expect(quarantine.report).toHaveBeenCalledTimes(1);
        const reason = quarantine.report.mock.calls[0]![0] as Error;
        expect(reason.message).toContain(workFile);
        expect(
          existsSync(path.join(ledgerDir, `${await incarnation()}.unreadable`)),
        ).toBe(true);
        // Two reaper intervals past the retirement: no lift ever came.
        // （訳）退役から reaper の間隔 2 回分を過ぎても、解除は一度も来なかった。
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(quarantine.lift).not.toHaveBeenCalled();
      });

      // 【補足】終了の目撃（exitWitnessed）情報は最初の arming 掃除だけが持ち、reaper の再試行は持たないことを検証する。
      // 目撃情報があると掃除は PID を信用して SIGKILL するので、PID 再利用後の別プロセスを誤って殺さないための安全策。
      it(
        'the reaper retries without the exit witness the first sweep spent',
        // The inner 15 s wait must be reachable under the per-test ceiling.
        // （訳）内側の 15 秒待ちが、テストごとの上限内で到達可能でなければならない。
        { timeout: 30_000 },
        async () => {
          // The witness is fresh only at the exit the host saw: a retry that
          // carried it forever would SIGKILL whatever process group later
          // answers on a recycled id, on the strength of a witness about a
          // different moment. The arming sweep carries it; no retry may.
          // （訳）目撃情報が新鮮なのはホストが見た終了の時点だけ: それを永遠に持ち続ける再試行は、別の時点に関する
          // 目撃情報を根拠に、後で再利用された ID に応答するプロセスグループを何でも SIGKILL してしまう。
          // arming 掃除はそれを持つが、再試行は持ってはならない。
          const ledgerDir = path.join(root, 'ledgers');
          const quarantine = { report: vi.fn(), lift: vi.fn() };
          const created = ledgerWorker('ok', { ledgerDir, quarantine });
          await created.execute('read_file', { file_path: 'a.txt' }, signal);
          const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
          // Unreadable and too young to retire: every sweep throws the same
          // way, so the reaper keeps retrying it for the child's lifetime.
          // （訳）読めず、退役させるには新しすぎる: どの掃除も同じように例外を投げるので、
          // reaper は子プロセスの生存中ずっと再試行を続ける。
          await writeFile(workFile, 'not a ledger at all', 'utf8');

          sweepWitnesses.records.length = 0;
          await created.close().catch(() => undefined);
          expect(quarantine.report).toHaveBeenCalledTimes(1);
          const own = () =>
            sweepWitnesses.records.filter(
              (record) => record.workFile === workFile,
            );
          // The arming sweep — close to the witnessed exit — carries it.
          // （訳）arming 掃除 — 目撃された終了に近いもの — は目撃情報を持つ。
          expect(own().length).toBeGreaterThan(0);
          expect(own()[0]!.exitWitnessed).toBe(true);
          // The reaper's first retry lands no earlier than its 1 s interval;
          // anything this much later than the arming sweep is a retry.
          // （訳）reaper の最初の再試行は 1 秒間隔より早くは来ない。arming 掃除よりこれだけ後のものは再試行である。
          const armedAt = own()[0]!.at;
          await vi.waitFor(
            () => {
              expect(own().some((record) => record.at - armedAt > 900)).toBe(
                true,
              );
            },
            { timeout: 15_000 },
          );
          for (const retry of own()) {
            if (retry.at - armedAt > 900) {
              expect(retry.exitWitnessed).not.toBe(true);
            }
          }
        },
      );

      // 【補足】終了フックが既に掃除中の台帳に対して close() が呼ばれた場合、新たに掃除を始めずに
      // 進行中の掃除に合流する（記録が 1 件だけ）ことを検証する。sweepWitnesses.hold で掃除を途中で止めて再現する。
      it('close joins the sweep the exit hook is already running over the same ledger', async () => {
        // Two triggers in one window — the exit hook and an explicit
        // close() — must pay one sweep over the ledger, not two: the
        // second joins the in-flight pass. The wrapped sweep records every
        // pass it starts, so the join shows as one record for the file.
        // （訳）同じ時間窓での 2 つのトリガー — 終了フックと明示的な close() — は台帳に対して 2 回ではなく
        // 1 回の掃除で済ませなければならない: 2 つ目は進行中の掃除に合流する。ラップした掃除は開始した回数を
        // すべて記録するので、合流はそのファイルについて記録 1 件として現れる。
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('exit-after-call', {
          ledgerDir,
          quarantine,
        });
        sweepWitnesses.records.length = 0;
        let release: (() => void) | undefined;
        // Engage before the worker can exit: the exit observation is a
        // macrotask away, but only if the hold precedes the call.
        // （訳）ワーカーが終了できる前に停止を仕掛ける: 終了の検知はマクロタスク 1 つ分先だが、
        // それは hold が呼び出しより先に設定されている場合に限る。
        sweepWitnesses.hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        await created.execute('read_file', { file_path: 'a.txt' }, signal);
        const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
        try {
          // The exit hook reached the sweep and parked inside it.
          // （訳）終了フックが掃除に到達し、その中で停止している。
          await vi.waitFor(
            () => {
              expect(
                sweepWitnesses.records.some(
                  (record) => record.workFile === workFile,
                ),
              ).toBe(true);
            },
            { timeout: 10_000 },
          );
          // close() now fires the same path: it must join, not re-enter.
          // （訳）close() が同じパスを発火する: 再入せずに合流しなければならない。
          const closing = created.close().catch(() => undefined);
          release?.();
          await closing;
          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(
            sweepWitnesses.records.filter(
              (record) => record.workFile === workFile,
            ),
          ).toHaveLength(1);
        } finally {
          release?.();
          sweepWitnesses.hold = undefined;
          sweepWitnesses.records.length = 0;
        }
      });

      // 【補足】終了フックの掃除が未証明で失敗した場合、その失敗の内部で reaper が起動され、
      // 隔離が報告されること、ゴミの台帳からは決して解除されないことを検証する。
      it(
        'an unproven sweep from the exit hook arms the reaper from inside its own failure',
        // Two 10 s waits plus the retry witness need a ceiling above 15 s.
        // （訳）10 秒待ち 2 回と再試行の観測には 15 秒を超える上限が必要。
        { timeout: 30_000 },
        async () => {
          // The exit hook's catch swallows the sweep's throw because the
          // arming already happened inside: the quarantine report is the
          // observable consequence, and the armed reaper — not a late caller —
          // owns the stop from there.
          // （訳）終了フックの catch は掃除の例外を握りつぶす。arming は既に内部で行われているから:
          // 観測可能な結果は隔離の報告であり、そこから先は遅れて来た呼び出し元ではなく起動済みの reaper が停止を担当する。
          const ledgerDir = path.join(root, 'ledgers');
          const quarantine = { report: vi.fn(), lift: vi.fn() };
          const created = ledgerWorker('exit-after-call', {
            ledgerDir,
            quarantine,
          });
          sweepWitnesses.records.length = 0;
          let release: (() => void) | undefined;
          sweepWitnesses.hold = new Promise<void>((resolve) => {
            release = resolve;
          });
          try {
            await created.execute('read_file', { file_path: 'a.txt' }, signal);
            const workFile = path.join(
              ledgerDir,
              `${await incarnation()}.json`,
            );
            // The hook's sweep is parked pre-read; the unreadable content
            // lands before it learns the file.
            // （訳）フックの掃除は読み取り前で停止している。読めない内容はファイルを読む前に置かれる。
            await vi.waitFor(
              () => {
                expect(
                  sweepWitnesses.records.some(
                    (record) => record.workFile === workFile,
                  ),
                ).toBe(true);
              },
              { timeout: 10_000 },
            );
            await writeFile(workFile, 'not a ledger at all', 'utf8');
            release?.();
            await vi.waitFor(
              () => {
                expect(quarantine.report).toHaveBeenCalledTimes(1);
              },
              { timeout: 10_000 },
            );
            // The lift never comes from garbage: the quarantine stands. The
            // reaper retries strictly in sequence, so a third sweep begins
            // only after the first retry settled its verdict — and a lift
            // stops the reaper, so a lifting retry never lets a third begin.
            // （訳）ゴミからは決して解除されない: 隔離は維持される。reaper は厳密に順番に再試行するので、
            // 3 回目の掃除は最初の再試行が判定を確定させた後でしか始まらない — そして解除は reaper を止めるので、
            // 解除する再試行があれば 3 回目は始まらない。
            await vi.waitFor(
              () => {
                expect(
                  sweepWitnesses.records.filter(
                    (record) => record.workFile === workFile,
                  ).length,
                ).toBeGreaterThan(2);
              },
              { timeout: 8_000 },
            );
            expect(quarantine.lift).not.toHaveBeenCalled();
          } finally {
            release?.();
            sweepWitnesses.hold = undefined;
            sweepWitnesses.records.length = 0;
          }
        },
      );

      // 【補足】attest に失敗して起動を完了しなかったワーカーの台帳も、起動失敗時にその場で掃除され、
      // プロセスグループが消え台帳ファイルも削除されることを検証する。
      it('sweeps the ledger of a worker that never finished launching', async () => {
        // A launch that fails attestation leaves no live session to own the
        // file: the inline sweep at the launch failure is what both stops
        // the half-launched worker's groups and unlinks its ledger, so this
        // child never reads the file as a sibling's live work later.
        // （訳）attest に失敗した起動では、ファイルを所有する生きたセッションが残らない: 起動失敗時のその場の掃除が、
        // 起動途中のワーカーのプロセスグループを止め、台帳を削除する唯一の機会になる。
        // これにより、この子プロセスが後でそのファイルを兄弟の進行中の作業と誤読することはない。
        const ledgerDir = path.join(root, 'ledgers');
        const quarantine = { report: vi.fn(), lift: vi.fn() };
        const created = ledgerWorker('impostor', { ledgerDir, quarantine });
        const attempt = created
          .execute('read_file', { file_path: 'a.txt' }, signal)
          .catch((error: unknown) => error);
        let inc = '';
        await vi.waitFor(
          async () => {
            const entries = await logged();
            expect(entries.some((entry) => entry.boot !== undefined)).toBe(
              true,
            );
            inc = entries.find((entry) => entry.boot !== undefined)!.boot!;
          },
          { timeout: 10_000 },
        );
        const workFile = path.join(ledgerDir, `${inc}.json`);
        const sleeperPid = spawnSleeper();
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: 42424245,
            pgid: 42424245,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [{ pgid: sleeperPid, callId: 'call-launch', startedAt: Date.now() }],
        );
        const outcome = await attempt;
        expect(outcome).toBeInstanceOf(Error);
        await vi.waitFor(
          () => {
            expect(processGroupLiveness(sleeperPid)).toBe('gone');
            expect(existsSync(workFile)).toBe(false);
          },
          { timeout: 10_000 },
        );
      });

      // 【補足】reaper は過去の失敗で判明したプロセスグループ名を、後の「何も示さない」失敗をまたいで保持
      // （累積）することを検証する。累積せず置き換える実装だと、最後に証明できず解除されない。
      // 手順: 1) close 時はゴミ台帳で何も示さない 2) 最初の再試行で生きているグループを示す
      // 3) 次の再試行で再びゴミ 4) 台帳削除・グループ消滅 → 累積した名前だけで 'proven' になり解除される。
      it(
        'a reaper keeps the groups an earlier failure named across a later nameless one',
        // Reaper ticks are seconds apart; the choreography observes each
        // one rather than sleeping fixed gaps.
        // （訳）reaper の周期は数秒間隔なので、固定時間スリープするのではなく、手順ごとに各周期を観測する。
        { timeout: 45_000 },
        async () => {
          // The arming close-sweep reads garbage and names nothing; the
          // first retry names a live held group; the next retry reads
          // garbage again and names nothing. The names of the first retry
          // must survive the nameless one — a read problem is no proof
          // about the group. With the ledger then gone and the group dead,
          // only the accumulated name lets the reaper answer 'proven' and
          // lift. A replace-instead-of-accumulate reaper ends terminal
          // instead and never lifts.
          // （訳）arming の close 掃除はゴミを読んで何も示さない。最初の再試行は保持中の生きたグループを示す。
          // 次の再試行は再びゴミを読んで何も示さない。最初の再試行で得た名前は、何も示さない失敗をまたいで
          // 生き残らなければならない — 読み取りの問題はグループについての証明ではない。その後、台帳が消えて
          // グループも死んだとき、累積した名前があってはじめて reaper は 'proven' と答えて解除できる。
          // 累積ではなく置き換える reaper は終端状態で終わり、決して解除しない。
          const ledgerDir = path.join(root, 'ledgers');
          const quarantine = { report: vi.fn(), lift: vi.fn() };
          const created = ledgerWorker('ok', { ledgerDir, quarantine });
          await created.execute('read_file', { file_path: 'a.txt' }, signal);
          const workFile = path.join(ledgerDir, `${await incarnation()}.json`);
          const sleeper = spawnSleeper();
          // Too fresh to retire: both garbage phases throw, naming nothing.
          // （訳）退役させるには新しすぎる: どちらのゴミ段階も例外を投げ、何も示さない。
          await writeFile(workFile, 'not a ledger at all', 'utf8');
          await created.close().catch(() => undefined);
          expect(quarantine.report).toHaveBeenCalledTimes(1);
          const retries = () =>
            sweepWitnesses.records.filter(
              (record) =>
                record.workFile === workFile && record.exitWitnessed !== true,
            );
          // The first retry reads a valid ledger naming a held group: the
          // stamp sits far enough ahead that every pass up to the kill
          // judges 'unknown' — held, never signal-worthy.
          // （訳）最初の再試行は保持中のグループを示す正常な台帳を読む: タイムスタンプを十分先にしてあるので、
          // kill までのすべての掃除は 'unknown' と判定する — 保持され、シグナルを送る対象にはならない。
          testInternals.writeLedgerDocument(
            workFile,
            {
              pid: 42424243,
              pgid: 42424243,
              incarnation: 'incarnation-1',
              startedAt: Date.now(),
            },
            [
              {
                pgid: sleeper,
                callId: 'call-named',
                startedAt: Date.now() + 10_000,
              },
            ],
          );
          await vi.waitFor(
            () => {
              expect(retries().length).toBeGreaterThanOrEqual(1);
            },
            { timeout: 10_000 },
          );
          // The nameless failure the names must survive.
          // （訳）名前が生き残らなければならない、何も示さない失敗。
          await writeFile(workFile, 'not a ledger at all', 'utf8');
          await vi.waitFor(
            () => {
              expect(retries().length).toBeGreaterThanOrEqual(2);
            },
            { timeout: 10_000 },
          );
          await rm(workFile);
          killGroup(sleeper);
          // Absent file, named group gone: only the accumulated name can
          // turn this verdict 'proven'.
          // （訳）ファイルが無く、示されたグループは消えた: 累積した名前だけがこの判定を 'proven' にできる。
          await vi.waitFor(
            () => {
              expect(quarantine.lift).toHaveBeenCalledTimes(1);
            },
            { timeout: 20_000 },
          );
          expect(quarantine.report).toHaveBeenCalledTimes(1);
          expect(quarantine.lift).toHaveBeenCalledTimes(1);
        },
      );
    });
  },
);

// 【補足】lastTableError / tableFailuresInARow: ps によるプロセス表の取得失敗を許容しつつ、
// 最後の失敗と連続失敗回数を覚えておくためのモジュール変数（下のヘルパーで使う）。
/** The last failure a tolerant poll swallowed, so an expired deadline can name the cause. （失敗を許容するポーリングが握りつぶした最後の失敗。締め切り切れ時に原因を示すため） */
let lastTableError: unknown;
let tableFailuresInARow = 0;

/** A transient ps failure retries within the poll's deadline instead of aborting the test. （ps の一時的な失敗ではテストを中断せず、ポーリングの締め切り内で再試行させる） */
function queryProcessTableTolerant(): ReadonlyMap<number, ProcessTableRow> {
  try {
    const table = queryProcessTable();
    tableFailuresInARow = 0;
    return table;
  } catch (error) {
    lastTableError = error;
    // Every break condition below needs positive table evidence, so a
    // persistent failure — a missing ps, a query that always times out —
    // can only burn the deadline, where tableDeadlineError already names the
    // tolerated cause. This margin aborts earlier only for a *fast* failure:
    // at PROCESS_QUERY_TIMEOUT_MS = 2_000 a timing-out query reaches ~5
    // failures per 10 s deadline, never 20.
    // （訳）下のすべての脱出条件はプロセス表による積極的な証拠を必要とするので、持続的な失敗 —
    // ps が無い、問い合わせが常にタイムアウトする — は締め切りまで時間を使うだけで、その場合は
    // tableDeadlineError が許容していた原因を示す。この余裕は「速い」失敗の場合にだけ早めに中断する:
    // PROCESS_QUERY_TIMEOUT_MS = 2_000 だと、タイムアウトする問い合わせは 10 秒の締め切りあたり
    // 約 5 回しか失敗せず、20 回には届かない。
    if (++tableFailuresInARow >= 20) throw error;
    return new Map();
  }
}

/** The deadline error of a table poll, naming the failure it kept tolerating. （プロセス表ポーリングの締め切りエラー。許容し続けた失敗を含めて示す） */
function tableDeadlineError(message: string): Error {
  if (lastTableError === undefined) return new Error(message);
  return new Error(
    `${message} (last process-table failure: ${
      lastTableError instanceof Error
        ? lastTableError.message
        : String(lastTableError)
    })`,
  );
}

// 【補足】createManagedRuntimeEnvironment() のテスト群。実際の Config を作り、
// 結果記録器（LocalManagedRuntimeOutcomes 相当）を偽物に差し替えて、ツール呼び出しの受付（admit）・
// 確定（settle）・受領（acknowledge）が耐久ログへどう記録されるかと、ワーカー呼び出しとの順序関係を検証する。
describe.skipIf(process.platform === 'win32')(
  'createManagedRuntimeEnvironment',
  () => {
    // 【補足】admissions / settlements: 偽の記録器が受け取った admit / settle の入力を順に貯める配列。
    // outcome* 系のオブジェクトはテストごとに偽の記録器の振る舞い（待機・通知・失敗・受領済み扱い）を制御する。
    let root: string;
    let script: string;
    let logFile: string;
    let config: Config;
    let environment: ReturnType<typeof createManagedRuntimeEnvironment>;
    let previousRuntimeDir: string | undefined;
    let admissions: Array<Record<string, unknown>>;
    let settlements: Array<Record<string, unknown>>;
    /** Gates the fake recorder's commit awaits, per test. （偽の記録器のコミットを待たせるゲート。テストごとに設定） */
    const outcomeWaiters: { admit?: Promise<void>; settle?: Promise<void> } =
      {};
    /** Fires as the fake recorder enters a commit, per test. （偽の記録器がコミットに入った時点で呼ばれる通知。テストごとに設定） */
    const outcomeSignals: { admit?: () => void; settle?: () => void } = {};
    /** Makes the fake recorder's commits fail, per test. （偽の記録器のコミットを失敗させる。テストごとに設定） */
    const outcomeFailures: { admit?: Error; settle?: Error } = {};
    /** The receipts the fake recorder answers as committed, per test. （偽の記録器が「コミット済み」と答える受領 ID。テストごとに設定） */
    const outcomeReceipts = new Set<string>();
    const signal = new AbortController().signal;

    // 【補足】recordOutcomes(): Config の結果記録器を偽物に差し替えるヘルパー。
    function recordOutcomes(target: Config) {
      const recorder = {
        admit: async (input: Record<string, unknown>) => {
          if (outcomeFailures.admit) throw outcomeFailures.admit;
          outcomeSignals.admit?.();
          if (outcomeWaiters.admit) await outcomeWaiters.admit;
          admissions.push(input);
        },
        settle: async (input: Record<string, unknown>) => {
          if (outcomeFailures.settle) throw outcomeFailures.settle;
          outcomeSignals.settle?.();
          if (outcomeWaiters.settle) await outcomeWaiters.settle;
          settlements.push(input);
        },
        finalizeBatch: async () => undefined,
        hasCommittedReceipt: (id: string) => outcomeReceipts.has(id),
      };
      // 【補足】Config.getManagedRuntimeOutcomes() をスパイして偽の記録器を返させる。
      // `as unknown as` は Java のキャストに近いが、TypeScript では実行時チェックが無い型の付け替え。
      vi.spyOn(target, 'getManagedRuntimeOutcomes').mockReturnValue(
        recorder as unknown as LocalManagedRuntimeOutcomes,
      );
    }

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'qwen-m5-env-'));
      // Pin the runtime temp root: the worker launch creates the ledger
      // directory by sha256 of cwd, which `rm(root)` can never reach.
      // （訳）実行時の一時ディレクトリのルートを固定する: ワーカーの起動は cwd の sha256 から台帳ディレクトリを
      // 作るため、固定しないと `rm(root)` では決して消せない場所に作られてしまう。
      previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      process.env['QWEN_RUNTIME_DIR'] = path.join(root, 'runtime');
      script = path.join(root, 'fake-worker.mjs');
      logFile = path.join(root, 'log.jsonl');
      await writeFile(script, FAKE_WORKER);
      await writeFile(logFile, '');
      admissions = [];
      settlements = [];
      outcomeWaiters.admit = undefined;
      outcomeWaiters.settle = undefined;
      outcomeSignals.admit = undefined;
      outcomeSignals.settle = undefined;
      outcomeFailures.admit = undefined;
      outcomeFailures.settle = undefined;
      outcomeReceipts.clear();
      config = new Config({
        sessionId: SESSION_ID,
        targetDir: root,
        cwd: root,
        debugMode: false,
        model: 'test-model',
        usageStatisticsEnabled: false,
        telemetry: { enabled: false },
        deferTelemetryInitialization: true,
      });
      recordOutcomes(config);
    });

    afterEach(async () => {
      await environment?.dispose();
      if (previousRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      }
      await rm(root, { recursive: true, force: true });
    });

    /** The execute requests the fake worker received. （偽ワーカーが受け取った execute リクエスト一覧） */
    async function executeRequests() {
      return (await readFile(logFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              route?: string;
              request?: { input?: Record<string, unknown> };
            },
        )
        .filter((entry) => entry.route === 'execute')
        .map((entry) => entry.request);
    }

    // 【補足】create(): テスト対象の ExecutionEnvironment を、偽ワーカーを起動する launch 関数付きで作る。
    // afterEach で dispose するために environment 変数にも保持する。
    function create(mode: string, extraEnv: Record<string, string> = {}) {
      environment = createManagedRuntimeEnvironment(config, () => ({
        command: process.execPath,
        args: [script],
        env: {
          ...process.env,
          FAKE_MODE: mode,
          FAKE_LOG: logFile,
          ...extraEnv,
        },
      }));
      return environment;
    }

    // 【補足】正常系の全体像を検証する:
    // 1. 対象ツール名が edit / read_file / run_shell_command / write_file の 4 つ
    // 2. prepare はホスト側で行われ、影響するファイルの場所（locations）を返す。権限は 'ask'
    // 3. execute はワーカーで実行され、ワーカーの journal ではホストの呼び出し ID で呼び出しを識別する
    // 4. 実行前に admit（意図の記録）、実行後に settle（結果の記録）が行われ、その後ワーカーへ acknowledge
    // 5. ホストはファイルを実際に書かない（書き込みはワーカー側の責務）
    it('prepares a call here and runs it in the worker', async () => {
      const file = path.join(root, 'written.txt');
      const env = create('ok');
      expect([...env.toolNames!].sort()).toEqual([
        'edit',
        'read_file',
        'run_shell_command',
        'write_file',
      ]);
      const prepared = await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: file, content: 'x' },
        },
        signal,
      );
      expect(prepared.locations).toEqual([{ path: file }]);
      expect(await env.permission('write', signal)).toBe('ask');
      // The turn's prompt id rides the async context into the admission: the
      // durable batch is keyed by it.
      // （訳）ターンのプロンプト ID は非同期コンテキスト（AsyncLocalStorage 相当）に乗って admit に届く:
      // 耐久バッチはそれをキーにする。
      const result = await promptIdContext.run('prompt-1', () =>
        env.execute('write', signal),
      );
      expect(result.llmContent).toEqual([
        { text: `ran ${JSON.stringify({ file_path: file, content: 'x' })}` },
      ]);
      // The worker's journal names the call by the host's id for it.
      // （訳）ワーカーの journal は、ホスト側の ID で呼び出しを識別する。
      const entries = (await readFile(logFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              route?: string;
              boot?: string;
              request?: { reference?: { callId?: string } };
            },
        );
      const execute = entries.find((entry) => entry.route === 'execute');
      expect(execute?.request?.reference?.callId).toBe('write');
      // The call was admitted before dispatch: the intent and the checkpoint
      // name the tool, the final parameters and this worker's incarnation.
      // （訳）呼び出しは送信前に admit された: 意図とチェックポイントは、ツール名・最終的なパラメータ・
      // このワーカーの incarnation を記録している。
      expect(admissions).toEqual([
        expect.objectContaining({
          functionCallId: 'write',
          toolName: 'write_file',
          promptId: 'prompt-1',
          params: { file_path: file, content: 'x' },
          workerIncarnation: entries.find((entry) => entry.boot)?.boot,
          toolDefinition: {
            name: 'write_file',
            description: expect.any(String),
            parametersJsonSchema: expect.objectContaining({
              type: 'object',
            }),
          },
        }),
      ]);
      // It settled with a success the recorder saw, and the worker then
      // forgot it.
      // （訳）記録器が見た成功で確定し、その後ワーカーはそれを忘れた（acknowledge された）。
      expect(settlements).toEqual([
        expect.objectContaining({
          functionCallId: 'write',
          executionStatus: 'success',
          payload: expect.objectContaining({
            executionStatus: 'success',
            responseParts: [
              expect.objectContaining({
                text: `ran ${JSON.stringify({ file_path: file, content: 'x' })}`,
              }),
            ],
          }),
        }),
      ]);
      await vi.waitFor(async () => {
        const acknowledgesNow = (await readFile(logFile, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                route?: string;
                request?: { reference?: { callId?: string } };
              },
          )
          .filter((entry) => entry.route === 'acknowledge');
        expect(acknowledgesNow).toHaveLength(1);
        expect(acknowledgesNow[0]!.request?.reference?.callId).toBe('write');
      });
      // The host prepared it but never wrote the file.
      // （訳）ホストは準備しただけで、ファイルを書いてはいない。
      await expect(readFile(file, 'utf8')).rejects.toThrow();
    });

    // 【補足】admit（耐久ログへの意図記録）が完了するまで、ワーカーへの execute 送信を待つことを検証する。
    it('waits for the admission before it dispatches the call', async () => {
      const env = create('ok');
      let release!: () => void;
      outcomeWaiters.admit = new Promise((resolve) => {
        release = resolve;
      });
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      const result = env.execute('write', signal);
      // The admission holds while the worker stands ready: dispatch is
      // blocked, not merely slow.
      // （訳）ワーカーが準備できている間も admit は保留されている: 送信は遅れているのではなく、ブロックされている。
      for (;;) {
        const log = await readFile(logFile, 'utf8');
        if (log.includes('"boot"')) {
          expect(log).not.toContain('"execute"');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      release();
      await result;
      expect(admissions).toHaveLength(1);
      expect(await readFile(logFile, 'utf8')).toContain('"execute"');
    });

    // 【補足】admit が失敗した呼び出しはワーカーへ送られず、記録も残らないことを検証する。
    it('does not dispatch a call whose admission fails', async () => {
      const env = create('ok');
      outcomeFailures.admit = new Error('the journal is unavailable');
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      await expect(env.execute('write', signal)).rejects.toThrow(
        'journal is unavailable',
      );
      expect(admissions).toHaveLength(0);
      expect(settlements).toHaveLength(0);
      expect(await readFile(logFile, 'utf8')).not.toContain('"execute"');
    });

    // 【補足】結果（settle）の記録が確定するまで、モデルに結果を返さない（execute の Promise が resolve しない）こと、
    // また確定前にワーカーへ acknowledge（忘れてよい通知）を送らないことを検証する。
    // `setImmediate` を 1 回待つのは、イベントループを一巡させて resolve 済みでないことを確かめるため。
    it('commits the outcome before the model sees the result', async () => {
      const env = create('ok');
      let release!: () => void;
      outcomeWaiters.settle = new Promise((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const settleStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      outcomeSignals.settle = entered;
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      let resolved = false;
      const result = env.execute('write', signal).then((value) => {
        resolved = true;
        return value;
      });
      // The settle commit entered, then paused; the commit has not landed,
      // so the model loop waits even though the worker settled the call.
      // （訳）settle の記録処理に入って一時停止している。記録はまだ確定していないので、ワーカーが呼び出しを
      // 確定させていても、モデルのループは待つ。
      await settleStarted;
      await vi.waitFor(async () => {
        expect(await readFile(logFile, 'utf8')).toContain('"execute"');
      });
      // The worker never forgot anything before the commit landed.
      // （訳）記録が確定する前に、ワーカーは何も忘れていない。
      expect(await readFile(logFile, 'utf8')).not.toContain('"acknowledge"');
      await new Promise((resolve) => setImmediate(resolve));
      expect(resolved).toBe(false);
      release();
      await result;
      expect(settlements).toHaveLength(1);
      expect(resolved).toBe(true);
      // The worker forgot the call only after its commit landed.
      // （訳）ワーカーは記録が確定した後でのみ、その呼び出しを忘れた。
      await vi.waitFor(async () => {
        const acknowledgesNow = (await readFile(logFile, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                route?: string;
                request?: { reference?: { callId?: string } };
              },
          )
          .filter((entry) => entry.route === 'acknowledge');
        expect(acknowledgesNow).toHaveLength(1);
        expect(acknowledgesNow[0]!.request?.reference?.callId).toBe('write');
      });
    });

    // 【補足】結果記録器（耐久ログ）を持たない Config では、呼び出しを送信せず 'records no log' で拒否し、
    // ワーカーも起動しない（ログが空）ことを検証する。
    it('refuses to dispatch with no durable outcome writer', async () => {
      const soConfig = new Config({
        sessionId: SESSION_ID,
        targetDir: root,
        cwd: root,
        debugMode: false,
        model: 'test-model',
        usageStatisticsEnabled: false,
        telemetry: { enabled: false },
        deferTelemetryInitialization: true,
      });
      environment = createManagedRuntimeEnvironment(soConfig, () => ({
        command: process.execPath,
        args: [script],
        env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
      }));
      const env = environment;
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      await expect(env.execute('write', signal)).rejects.toThrow(
        'records no log',
      );
      expect(await readFile(logFile, 'utf8')).toBe('');
    });

    // 【補足】ワーカー起動中にターンがキャンセルされた場合、cancelled を返し、admit も settle もせず、
    // execute も送らないことを検証する。
    it('commits nothing when the turn cancels while the worker boots', async () => {
      const env = create('slow-ready', { FAKE_READY_MS: '600' });
      const controller = new AbortController();
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        controller.signal,
      );
      const result = env.execute('write', controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      const settled = await result;
      expect(settled.error?.message).toBe('The tool call was cancelled.');
      expect(admissions).toHaveLength(0);
      expect(settlements).toHaveLength(0);
      expect(await readFile(logFile, 'utf8')).not.toContain('"execute"');
    });

    // 【補足】acknowledge が応答しなくても、確定済みの結果はモデルに返されることを検証する
    // （acknowledge は後始末なので、結果返却を妨げてはならない）。
    it('returns the settled result when the receipt never lands', async () => {
      // Poison every acknowledge answer: the log shows the call ran, yet no
      // receipt comes back, and the model still gets its result.
      // （訳）すべての acknowledge 応答を潰す: ログでは呼び出しが実行されたと分かるが受領は返らない。それでもモデルは結果を受け取る。
      const env = create('acknowledge-never');
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      const result = await env.execute('write', signal);
      expect(result.llmContent).toEqual([
        {
          text: `ran ${JSON.stringify({ file_path: path.join(root, 'written.txt'), content: 'x' })}`,
        },
      ]);
      expect(settlements).toHaveLength(1);
      await vi.waitFor(async () => {
        expect(await readFile(logFile, 'utf8')).toContain('"acknowledge"');
      });
    });

    // 【補足】settle の耐久記録が失敗した場合、ManagedRuntimeOutcomeUnknownError で失敗し、
    // Config にセッションブロック（以後の呼び出しを止める状態）が設定されることを検証する。
    it('blocks the session when the durable settlement fails', async () => {
      const env = create('ok');
      outcomeFailures.settle = new Error('the authority stopped writing');
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      const failure = env.execute('write', signal);
      await expect(failure).rejects.toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
      expect(config.getManagedSessionBlock()).toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
      expect(config.getManagedSessionBlock()?.message).toContain(
        'durable settlement',
      );
      // The call was admitted before dispatch; its settlement never landed,
      // which is the durable unknown-outcome shape.
      // （訳）呼び出しは送信前に admit されたが、その確定は記録されなかった。これが耐久ログ上の「結果不明」の形。
      expect(admissions).toHaveLength(1);
      expect(settlements).toHaveLength(0);
    });

    // 【補足】settle が失敗しても、受領（receipt）が既にコミット済みならブロックしないことを検証する。
    // outcomeReceipts に 'write' を入れて hasCommittedReceipt が true を返すようにしている。
    it('does not block when the settlement failed after the receipt committed', async () => {
      const env = create('ok');
      outcomeFailures.settle = new Error('the checkpoint resolve failed');
      outcomeReceipts.add('write');
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      // The receipt committed ahead of the failed step: the outcome is
      // provable from the log, so the turn continues on it.
      // （訳）失敗した手順より前に受領はコミットされていた: 結果はログから証明できるので、ターンはそれで続行する。
      const result = await env.execute('write', signal);
      expect(result.llmContent).toEqual([
        {
          text: `ran ${JSON.stringify({ file_path: path.join(root, 'written.txt'), content: 'x' })}`,
        },
      ]);
      expect(config.getManagedSessionBlock()).toBeUndefined();
    });

    // 【補足】settle の記録後に、モデル向けの結果整形（toToolResult）が失敗しても、それは通常のツールエラーであり
    // セッションをブロックしないことを検証する（null-part モード）。
    it('does not block when result shaping fails after the settlement landed', async () => {
      const env = create('null-part');
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      // The settlement committed; the failure to shape the result for the
      // model is an ordinary tool error, not an unknown outcome.
      // （訳）確定は記録済み。モデル向けの結果整形の失敗は通常のツールエラーであり、結果不明ではない。
      await expect(env.execute('write', signal)).rejects.toThrow(TypeError);
      expect(settlements).toHaveLength(1);
      expect(config.getManagedSessionBlock()).toBeUndefined();
    });

    // 【補足】スケジューラーが callId（モデルが発行した呼び出し ID）を付けていれば、admit / settle /
    // ワーカーの journal でその ID が使われることを検証する。
    it("admits the call under the scheduler's call id when it carries one", async () => {
      const env = create('ok');
      await env.prepare(
        {
          id: 'invocation-1',
          callId: 'model-call-1',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      await env.execute('invocation-1', signal);
      expect(admissions).toEqual([
        expect.objectContaining({ functionCallId: 'model-call-1' }),
      ]);
      expect(settlements).toEqual([
        expect.objectContaining({ functionCallId: 'model-call-1' }),
      ]);
      // The worker's journal names the call by the same id.
      // （訳）ワーカーの journal も同じ ID で呼び出しを識別する。
      const entries = (await readFile(logFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              route?: string;
              request?: { reference?: { callId?: string } };
            },
        );
      expect(
        entries.find((entry) => entry.route === 'execute')?.request?.reference
          ?.callId,
      ).toBe('model-call-1');
    });

    // 【補足】ワーカーに拒否された呼び出しは not_started として記録（settle）されることを検証する。
    it('commits a refused call as not started and still settles it', async () => {
      const env = create('refuse');
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        signal,
      );
      const result = await env.execute('write', signal);
      expect(result.error?.message).toContain('The tool call did not run');
      expect(admissions).toHaveLength(1);
      expect(settlements).toEqual([
        expect.objectContaining({
          functionCallId: 'write',
          executionStatus: 'not_started',
        }),
      ]);
    });

    // 【補足】admit 中にキャンセルされた呼び出しは、ワーカーへ送らずに cancelled として settle されることを検証する。
    // admitStarted で admit への進入を検知し、その間に abort してから admit を完了させる。
    it('settles a call cancelled after its admission without dispatching it', async () => {
      const env = create('ok');
      let release!: () => void;
      outcomeWaiters.admit = new Promise((resolve) => {
        release = resolve;
      });
      const controller = new AbortController();
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        controller.signal,
      );
      let entered!: () => void;
      const admitStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      outcomeSignals.admit = entered;
      const result = env.execute('write', controller.signal);
      await admitStarted;
      controller.abort();
      release();
      const settled = await result;
      expect(settled.error?.message).toBe('The tool call was cancelled.');
      // The durable payload keeps the cancellation evidence the live result
      // reports, so a restore can rebuild the same record from it.
      // （訳）耐久ペイロードはライブの結果が報告するキャンセルの証拠を保持するので、
      // 復元（restore）時にそこから同じ記録を再構築できる。
      expect(settlements).toEqual([
        {
          functionCallId: 'write',
          executionStatus: 'cancelled',
          payload: {
            executionStatus: 'cancelled',
            responseParts: [],
            error: { message: 'The tool call was cancelled.' },
          },
        },
      ]);
      // The worker heard nothing: the admission stands, the cancelled
      // settlement closes it.
      // （訳）ワーカーは何も受け取っていない: admit は残り、キャンセルの settle がそれを閉じる。
      expect(admissions).toEqual([
        expect.objectContaining({ functionCallId: 'write' }),
      ]);
      expect(await readFile(logFile, 'utf8')).not.toContain('"execute"');
    });

    // 【補足】キャンセルされた呼び出しの settle 記録が失敗した場合も、送信済みの呼び出しと同様に
    // 結果不明としてセッションをブロックすることを検証する。
    it('blocks the session when the settlement of a cancelled call fails', async () => {
      const env = create('ok');
      let release!: () => void;
      outcomeWaiters.admit = new Promise((resolve) => {
        release = resolve;
      });
      const controller = new AbortController();
      await env.prepare(
        {
          id: 'write',
          toolName: 'write_file',
          params: { file_path: path.join(root, 'written.txt'), content: 'x' },
        },
        controller.signal,
      );
      let entered!: () => void;
      const admitStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      outcomeSignals.admit = entered;
      const result = env.execute('write', controller.signal);
      await admitStarted;
      controller.abort();
      outcomeFailures.settle = new Error('the authority stopped writing');
      release();
      // The cancelled call's settlement never landing is the same unknown
      // outcome as a dispatched call's: the session blocks.
      // （訳）キャンセルされた呼び出しの確定が記録されないことは、送信済み呼び出しの場合と同じ「結果不明」: セッションはブロックされる。
      await expect(result).rejects.toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
      expect(config.getManagedSessionBlock()).toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
      expect(settlements).toHaveLength(0);
      expect(await readFile(logFile, 'utf8')).not.toContain('"execute"');
    });

    // 【補足】is_background が true / 'true'（文字列）のシェルコマンドは、Managed Runtime ではフォアグラウンド専用のため
    // prepare 段階で拒否され、呼び出しも登録されず（permission が Unknown になる）、ワーカーも起動しないことを検証する。
    // %j は vitest のテスト名で値を JSON 形式で埋め込む書式。
    it.each([true, 'true'])(
      'refuses a background command (%j) before it asks or starts a worker',
      async (isBackground) => {
        const env = create('ok');
        await expect(
          env.prepare(
            {
              id: 'background',
              toolName: 'run_shell_command',
              params: { command: 'sleep 1', is_background: isBackground },
            },
            signal,
          ),
        ).rejects.toThrow('foreground only');
        await expect(env.permission('background', signal)).rejects.toThrow(
          'Unknown execution invocation',
        );
        expect(await readFile(logFile, 'utf8')).toBe('');
      },
    );

    // 【補足】セッションのディレクトリ外（親ディレクトリ）を指定したコマンドは、ワーカーから到達できないので
    // prepare で拒否されることを検証する。
    it('refuses a command in a directory the worker cannot reach', async () => {
      const env = create('ok');
      const outside = path.dirname(root);
      await expect(
        env.prepare(
          {
            id: 'outside',
            toolName: 'run_shell_command',
            params: { command: 'pwd', directory: outside },
          },
          signal,
        ),
      ).rejects.toThrow(`only in ${root}`);
      expect(await readFile(logFile, 'utf8')).toBe('');
    });

    // 【補足】コマンドのディレクトリ判定は、Config の現在のターゲットディレクトリではなく、
    // ワーカー生成時に束縛されたディレクトリを基準にすることを検証する。
    it('judges a command directory by the directory the worker is bound to', async () => {
      const env = create('ok');
      const other = path.join(root, 'other');
      await mkdir(other);
      // Had the session's directory moved, the worker would still be bound
      // to the one it was created for.
      // （訳）仮にセッションのディレクトリが移動しても、ワーカーは作成時のディレクトリに束縛されたままのはず。
      vi.spyOn(config, 'getTargetDir').mockReturnValue(
        path.join(root, 'below'),
      );
      await env.prepare(
        {
          id: 'other',
          toolName: 'run_shell_command',
          params: { command: 'pwd', directory: other },
        },
        signal,
      );
      await env.release('other', signal);
      await expect(
        env.prepare(
          {
            id: 'outside',
            toolName: 'run_shell_command',
            params: { command: 'pwd', directory: path.dirname(root) },
          },
          signal,
        ),
      ).rejects.toThrow(`only in ${root}.`);
    });

    // 【補足】セッションディレクトリ配下のサブディレクトリでのコマンドは許可され、ワーカーに directory が渡されることを検証する。
    it('runs a command in a directory below the session directory', async () => {
      const env = create('ok');
      const below = path.join(root, 'below');
      await mkdir(below);
      await env.prepare(
        {
          id: 'below',
          toolName: 'run_shell_command',
          params: { command: 'pwd', directory: below },
        },
        signal,
      );
      const result = await env.execute('below', signal);
      const execute = (await executeRequests())[0];
      expect(execute?.input).toMatchObject({
        command: 'pwd',
        directory: below,
      });
      expect(result.llmContent).toEqual([
        { text: `ran ${JSON.stringify(execute?.input)}` },
      ]);
    });

    // 【補足】edit ツールもホストで準備（場所の算出・権限 'ask'）し、ワーカーで実行されること、
    // ホストはファイルを変更しないことを検証する。
    it('prepares an edit here and makes it in the worker', async () => {
      const env = create('ok');
      const file = path.join(root, 'edited.txt');
      await writeFile(file, 'before');
      const params = {
        file_path: file,
        old_string: 'before',
        new_string: 'after',
      };
      const prepared = await env.prepare(
        { id: 'edit', toolName: 'edit', params },
        signal,
      );
      expect(prepared.locations?.map((location) => location.path)).toEqual([
        file,
      ]);
      expect(await env.permission('edit', signal)).toBe('ask');
      const result = await env.execute('edit', signal);
      expect((await executeRequests())[0]?.input).toEqual(params);
      expect(result.llmContent).toEqual([
        { text: `ran ${JSON.stringify(params)}` },
      ]);
      // The host prepared it but never changed the file.
      // （訳）ホストは準備しただけで、ファイルを変更してはいない。
      expect(await readFile(file, 'utf8')).toBe('before');
    });

    // 【補足】read_file の結果はモデル向け（llmContent）には返るが、表示用（returnDisplay）にはファイルの写しを出さないことを検証する。
    it('shows no copy of a file it read', async () => {
      const env = create('ok');
      const file = path.join(root, 'a.txt');
      await env.prepare(
        { id: 'read', toolName: 'read_file', params: { file_path: file } },
        signal,
      );
      const result = await env.execute('read', signal);
      expect(result.returnDisplay).toBe('');
      expect(result.llmContent).toEqual([
        { text: `ran ${JSON.stringify({ file_path: file })}` },
      ]);
    });

    // 【補足】セッションごとに別のワーカープロセス（PID が 2 種類）が起動され、それぞれ自分のセッション ID で
    // 呼び出しを識別することを検証する。
    it('gives each session a worker of its own', async () => {
      const other = new Config({
        sessionId: '5b0b2a5c-9f53-4a5e-8d0c-2f1b7c4e6a90',
        targetDir: root,
        cwd: root,
        debugMode: false,
        model: 'test-model',
        usageStatisticsEnabled: false,
        telemetry: { enabled: false },
        deferTelemetryInitialization: true,
      });
      recordOutcomes(other);
      const launch = () => ({
        command: process.execPath,
        args: [script],
        env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
      });
      const first = createManagedRuntimeEnvironment(config, launch);
      const second = createManagedRuntimeEnvironment(other, launch);
      try {
        for (const [env, id] of [
          [first, 'one'],
          [second, 'two'],
        ] as const) {
          await env.prepare(
            {
              id,
              toolName: 'read_file',
              params: { file_path: path.join(root, 'a.txt') },
            },
            signal,
          );
          await env.execute(id, signal);
        }
        const entries = (await readFile(logFile, 'utf8'))
          .split('\n')
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                pid?: number;
                route?: string;
                request?: { reference?: { sessionId?: string } };
              },
          );
        expect(new Set(entries.flatMap((entry) => entry.pid ?? [])).size).toBe(
          2,
        );
        const executions = entries.filter((entry) => entry.route === 'execute');
        expect(
          executions.flatMap(
            (entry) => entry.request?.reference?.sessionId ?? [],
          ),
        ).toEqual([SESSION_ID, '5b0b2a5c-9f53-4a5e-8d0c-2f1b7c4e6a90']);
      } finally {
        await first.dispose();
        await second.dispose();
      }
    });

    // 【補足】結果不明の呼び出しはセッションをブロックし、ブロック理由が execute の失敗と同一オブジェクトであること、
    // admit のみ記録され settle されないこと、ワーカーも停止されることを検証する。
    it('blocks the session when a call outcome is unknown', async () => {
      const env = create('unknown');
      await env.prepare(
        {
          id: 'read',
          toolName: 'read_file',
          params: { file_path: path.join(root, 'a.txt') },
        },
        signal,
      );
      const failure = env.execute('read', signal);
      await expect(failure).rejects.toBeInstanceOf(
        ManagedRuntimeOutcomeUnknownError,
      );
      expect(config.getManagedSessionBlock()).toBe(
        await failure.catch((error: unknown) => error),
      );
      // The call was admitted before dispatch; its item never settles, which
      // is the durable form of the block.
      // （訳）呼び出しは送信前に admit された。その項目は決して確定しない。これがブロックの耐久的な形。
      expect(admissions).toEqual([
        expect.objectContaining({ functionCallId: 'read' }),
      ]);
      expect(settlements).toEqual([]);
      // Whatever the worker still runs is stopped with it.
      // （訳）ワーカーがまだ実行しているものは、ワーカーと共に停止される。
      const [{ pid }] = (await readFile(logFile, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid?: number });
      expect(() => process.kill(pid!, 0)).toThrow();
    });

    // 【補足】一度も読めなかった台帳がスイープ外で削除されても、それは証明にならず、
    // 隔離（reportManagedEngineQuarantine）が解除（clearManagedEngineQuarantine）されないことを検証する。
    // 環境作成時に古い台帳を掃除する処理（sweepStaleRuntimeLedgers）が対象。
    it(
      'holds the quarantine when a never-readable ledger is deleted from outside the sweep',
      // The reaper's ticks are seconds apart.
      // （訳）reaper の周期は数秒間隔。
      { timeout: 30_000 },
      async () => {
        // A never-judged file that vanishes from outside proves nothing —
        // the single-ledger sibling holds the same fact terminal: no lift,
        // however many retries pass. The lift lives with the next test:
        // a proof the sweep itself made.
        // （訳）一度も判定されなかったファイルが外部から消えても何も証明しない — 単一台帳版のテストも同じ事実を
        // 終端として扱う: 何回再試行しても解除されない。解除のケースは次のテストにある: 掃除自身が行った証明。
        const sweeperConfig = new Config({
          sessionId: '11111111-2222-3333-4444-555555555555',
          targetDir: root,
          cwd: root,
          debugMode: false,
          model: 'test-model',
          usageStatisticsEnabled: false,
          telemetry: { enabled: false },
          deferTelemetryInitialization: true,
        });
        const reportSpy = vi.spyOn(
          sweeperConfig,
          'reportManagedEngineQuarantine',
        );
        const clearSpy = vi.spyOn(
          sweeperConfig,
          'clearManagedEngineQuarantine',
        );
        const ledgerDir = path.join(
          sweeperConfig.storage.getProjectTempDir(),
          'managed-runtime',
        );
        await mkdir(ledgerDir, { recursive: true });
        // A FRESH unreadable ledger: old enough to judge, too young to
        // retire, so the sweep fails the same way on every retry until an
        // outside actor — here the test — removes the blocker.
        // （訳）新しい読めない台帳: 判定できる程度には古いが、退役させるには新しすぎるので、外部の主体
        // — ここではテスト — が障害を取り除くまで、掃除は毎回同じように失敗する。
        const ghost = path.join(ledgerDir, 'ghost.json');
        await writeFile(ghost, '{not a ledger', 'utf8');

        environment = createManagedRuntimeEnvironment(sweeperConfig, () => ({
          command: process.execPath,
          args: [script],
          env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
        }));
        await vi.waitFor(() => {
          expect(reportSpy).toHaveBeenCalled();
        });
        expect(clearSpy).not.toHaveBeenCalled();

        await rm(ghost);
        // Several retry intervals pass: the terminal fact means no lift.
        // （訳）再試行の間隔が数回過ぎる: 終端の事実なので解除されない。
        await new Promise((resolve) => setTimeout(resolve, 3_500));
        expect(clearSpy).not.toHaveBeenCalled();
        expect(reportSpy).toHaveBeenCalledTimes(1);
      },
    );

    // 【補足】読めないまま消えた台帳（ghost）の隣で、別の台帳（sibling）が掃除で証明されても、
    // その証明は sibling 自身についてだけの証拠なので、隔離は解除されないことを検証する。
    it(
      'holds the quarantine for a vanished unreadable ledger when a sibling ledger proves out beside it',
      // The reaper's ticks are seconds apart.
      // （訳）reaper の周期は数秒間隔。
      { timeout: 40_000 },
      async () => {
        // One failure batch can arm several ledgers: an unreadable ghost
        // (which names nothing) beside a sibling whose groups die later.
        // The sibling's proof is evidence about ITS file only — the ghost's
        // own vanished truth was never judged, so the quarantine must stay
        // terminal where a union of every ledger's names would lift.
        // （訳）1 回の失敗バッチで複数の台帳が arming され得る: 何も示さない読めない ghost と、後でグループが死ぬ sibling。
        // sibling の証明はそのファイルだけについての証拠 — ghost 自身の消えた状態は一度も判定されていないので、
        // 全台帳の名前の和集合なら解除してしまうところでも、隔離は終端のまま維持されなければならない。
        const sweeperConfig = new Config({
          sessionId: '11111111-2222-3333-4444-555555555555',
          targetDir: root,
          cwd: root,
          debugMode: false,
          model: 'test-model',
          usageStatisticsEnabled: false,
          telemetry: { enabled: false },
          deferTelemetryInitialization: true,
        });
        const reportSpy = vi.spyOn(
          sweeperConfig,
          'reportManagedEngineQuarantine',
        );
        const clearSpy = vi.spyOn(
          sweeperConfig,
          'clearManagedEngineQuarantine',
        );
        const ledgerDir = path.join(
          sweeperConfig.storage.getProjectTempDir(),
          'managed-runtime',
        );
        await mkdir(ledgerDir, { recursive: true });
        // Ghost A: fresh enough to be swept, too young to retire — it names
        // nothing and never will.
        // （訳）ghost A: 掃除対象になる程度に新しく、退役させるには若すぎる — 何も示さず、今後も示さない。
        const ghost = path.join(ledgerDir, 'ghost.json');
        await writeFile(ghost, '{not a ledger', 'utf8');
        // Ledger B: names a real live process group this test owns. The
        // record stamp sits just in the future, so the first passes judge
        // the group 'unknown' and hold it unproven; once the wall clock
        // passes the stamp, a retry judges the group against its own age,
        // signals it, and proves B clean — evidence that must not speak
        // for A.
        // （訳）台帳 B: このテストが所有する実際の生きたプロセスグループを示す。記録のタイムスタンプは少し未来にしてあり、
        // 最初の数回の掃除ではグループを 'unknown' と判定して未証明のまま保持する。実時間がタイムスタンプを過ぎると、
        // 再試行はグループをその経過時間で判定してシグナルを送り、B がきれいになったと証明する — この証拠は A の代わりにはならない。
        const child = spawn('sleep', ['300'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        const pgid = child.pid!;
        const sibling = path.join(ledgerDir, 'sibling.json');
        testInternals.writeLedgerDocument(
          sibling,
          {
            pid: 42424244,
            pgid: 42424244,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [
            {
              pgid,
              callId: 'call-sibling',
              startedAt: Date.now() + 2_500,
            },
          ],
        );
        try {
          environment = createManagedRuntimeEnvironment(sweeperConfig, () => ({
            command: process.execPath,
            args: [script],
            env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
          }));
          await vi.waitFor(
            () => {
              expect(reportSpy).toHaveBeenCalled();
            },
            { timeout: 15_000 },
          );
          expect(clearSpy).not.toHaveBeenCalled();
          // The ghost vanishes from outside the sweep.
          // （訳）ghost が掃除の外で消える。
          await rm(ghost);
          // A retry proves the sibling ledger itself — its own real group
          // signed, its file unlinked.
          // （訳）再試行が sibling 台帳自体を証明する — 実際のグループにシグナルが送られ、ファイルが削除される。
          await vi.waitFor(
            () => {
              expect(existsSync(sibling)).toBe(false);
            },
            { timeout: 15_000 },
          );
          // The sibling's proof is in. Several intervals pass: the ghost's
          // unproven stop still keeps the quarantine.
          // （訳）sibling の証明は済んだ。間隔が数回過ぎても、ghost の未証明の停止が隔離を維持し続ける。
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          expect(clearSpy).not.toHaveBeenCalled();
          expect(reportSpy).toHaveBeenCalledTimes(1);
        } finally {
          try {
            process.kill(-pgid, 'SIGKILL');
          } catch {
            // Already proven by the sweep.
            // （訳）既に掃除によって証明（終了）済み。
          }
        }
      },
    );

    // 【補足】同じ掃除の時間窓で 2 つの環境が作られた場合、起動時のディレクトリ掃除（sweepStaleLedgers）は
    // 1 回だけ行われ、2 つ目は進行中の掃除に合流することを検証する（dirCalls が 1 件）。
    it(
      'two environment creations in one sweep window share the stale-ledger pass',
      { timeout: 30_000 },
      async () => {
        // The installation-time directory sweep is once per ledger dir per
        // window: a second environment created while the first pass is in
        // flight joins it rather than paying a second full scan on the
        // child's single thread. The wrapped sweep records every pass it
        // starts; the seeded ledger must show up in it exactly once.
        // （訳）インストール時のディレクトリ掃除は、台帳ディレクトリごと・時間窓ごとに 1 回: 最初の掃除の進行中に
        // 作られた 2 つ目の環境は、子プロセスの単一スレッドで 2 回目の全走査を行うのではなく、それに合流する。
        // ラップした掃除は開始した回数をすべて記録するので、あらかじめ置いた台帳はちょうど 1 回だけ現れなければならない。
        const sweeperConfig = (sessionId: string) =>
          new Config({
            sessionId,
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
        const firstConfig = sweeperConfig(
          '22222222-2222-3333-4444-555555555555',
        );
        const ledgerDir = path.join(
          firstConfig.storage.getProjectTempDir(),
          'managed-runtime',
        );
        await mkdir(ledgerDir, { recursive: true });
        // A stale ledger another child provable finished with: dead worker,
        // no groups — it proves fast, on the first pass that reads it.
        // （訳）別の子プロセスが確実に使い終えた古い台帳: ワーカーは死んでおり、グループも無い — それを読んだ最初の掃除ですぐに証明される。
        const stale = path.join(ledgerDir, 'stale.json');
        testInternals.writeLedgerDocument(
          stale,
          {
            pid: 42424246,
            pgid: 42424246,
            incarnation: 'incarnation-1',
            startedAt: Date.now(),
          },
          [],
        );
        sweepWitnesses.records.length = 0;
        sweepWitnesses.dirCalls.length = 0;
        const launch = () => ({
          command: process.execPath,
          args: [script],
          env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
        });
        // Both creations land before the first pass can settle, so the
        // second joins it.
        // （訳）両方の作成が最初の掃除の確定前に行われるので、2 つ目はそれに合流する。
        environment = createManagedRuntimeEnvironment(firstConfig, launch);
        const second = createManagedRuntimeEnvironment(
          sweeperConfig('33333333-2222-3333-4444-555555555555'),
          launch,
        );
        try {
          // The pass actually judged the seeded ledger (it unlinks a
          // proven one): without that, a zero-pass count would green the
          // assertion vacuously.
          // （訳）掃除が実際に置いた台帳を判定したこと（証明済みなら削除する）を確認する: そうでないと、
          // 掃除 0 回のカウントでもアサーションが空虚に通ってしまう。
          await vi.waitFor(
            () => {
              expect(existsSync(stale)).toBe(false);
            },
            { timeout: 10_000 },
          );
          // Any accidental second pass would land in the same window.
          // （訳）誤って 2 回目の掃除が起きるなら、同じ時間窓に入るはず。
          await new Promise((resolve) => setTimeout(resolve, 500));
          expect(
            sweepWitnesses.dirCalls.filter(
              (call) => call.directory === ledgerDir,
            ),
          ).toHaveLength(1);
        } finally {
          await second.dispose();
        }
      },
    );

    // 【補足】環境作成時（ワーカー起動前）の起動時掃除で、0o755 の緩い台帳ディレクトリが 0o700 に締め直されることを検証する。
    it('heals a loose ledger directory at creation, before any launch', async () => {
      // The startup sweep is the third path that touches the ledger
      // directory, and it runs at environment creation — before any worker
      // launch. A session that never runs a tool, or whose admissions the
      // sweep itself refuses, must still heal a directory a pre-hardening
      // build left loose, or the old ledgers inside stay listable by
      // another local user forever.
      // （訳）起動時の掃除は台帳ディレクトリに触れる 3 つ目の経路で、環境作成時 — どのワーカー起動よりも前 — に走る。
      // ツールを一度も実行しないセッションや、掃除自体が admit を拒否するセッションでも、強化前のビルドが
      // 緩いまま残したディレクトリを修正しなければならない。さもないと中の古い台帳が他のローカルユーザーから永遠に見えてしまう。
      const ledgerDir = path.join(
        config.storage.getProjectTempDir(),
        'managed-runtime',
      );
      await mkdir(ledgerDir, { recursive: true });
      chmodSync(ledgerDir, 0o755);
      sweepWitnesses.dirCalls.length = 0;
      create('ok');
      // The startup pass actually ran over the directory: without that
      // witness the mode assertion could green off a path that never read.
      // （訳）起動時の掃除が実際にディレクトリを走査したことを確認する: その証拠が無いと、
      // 読まれもしない経路でも mode のアサーションが通ってしまう。
      await vi.waitFor(
        () => {
          expect(
            sweepWitnesses.dirCalls.some(
              (call) => call.directory === ledgerDir,
            ),
          ).toBe(true);
        },
        { timeout: 10_000 },
      );
      // No execute() anywhere: no launch-path heal can mask the read side.
      // （訳）execute() はどこにも無い: 起動経路での修正が読み取り側を覆い隠すことはない。
      expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
    });

    // 【補足】台帳ディレクトリが作れない（権限不足）場合、環境全体ではなく個々の呼び出しが EACCES で失敗することを検証する。
    // パーミッションビットが効かない環境（root 実行など）ではスキップする。
    it.skipIf(!arePermissionBitsEnforced())(
      'an uncreatable ledger directory fails the call, not the environment',
      async () => {
        // A project temp dir this user cannot write — what a one-off root
        // run leaves behind: the read-side heal must not turn the failure
        // the launch path reports per call into a refusal of every session.
        // （訳）このユーザーが書けないプロジェクト一時ディレクトリ — 一度だけ root で実行した後に残るもの:
        // 読み取り側の修正処理が、起動経路が呼び出しごとに報告する失敗を、全セッションの拒否に変えてはならない。
        const projectTemp = config.storage.getProjectTempDir();
        await mkdir(projectTemp, { recursive: true });
        chmodSync(projectTemp, 0o555);
        try {
          const env = create('ok');
          await env.prepare(
            {
              id: 'write',
              toolName: 'write_file',
              params: { file_path: path.join(root, 'w.txt'), content: 'x' },
            },
            signal,
          );
          await expect(
            promptIdContext.run('prompt-1', () => env.execute('write', signal)),
          ).rejects.toThrow('EACCES');
          expect(await executeRequests()).toEqual([]);
        } finally {
          chmodSync(projectTemp, 0o755);
        }
      },
    );

    // 【補足】2 つ目の環境作成時の起動時掃除が、1 つ目のセッションの生きているワーカーの台帳を掃除しない（SIGKILL しない）ことを検証する。
    it(
      'a second environment creation never sweeps the first live worker',
      { timeout: 30_000 },
      async () => {
        // Two Managed sessions in one child share the ledger dir, and the
        // second one's startup sweep must not prove anything about the
        // first session's live worker. The ONLY thing holding that line is
        // the skip-set wiring: launchedLedgerPaths.add before every spawn
        // keeps the first worker's ledger invisible to the sibling pass,
        // because holdsForLiveHost explicitly refuses to hold what this
        // process itself parented. Dropping the wire SIGKILLs the first
        // worker mid-Shell.
        // （訳）1 つの子プロセス内の 2 つの Managed セッションは台帳ディレクトリを共有し、2 つ目の起動時掃除は
        // 1 つ目のセッションの生きたワーカーについて何も証明してはならない。その線を守っている唯一のものは
        // スキップ集合の配線: 各 spawn の前の launchedLedgerPaths.add が 1 つ目のワーカーの台帳を兄弟の掃除から見えなくする。
        // holdsForLiveHost は、このプロセス自身が親であるものの保持を明示的に拒否するからだ。
        // この配線を外すと、1 つ目のワーカーが Shell 実行中に SIGKILL される。
        const sweeperConfig = (sessionId: string) =>
          new Config({
            sessionId,
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
        const firstConfig = sweeperConfig(
          '44444444-2222-3333-4444-555555555555',
        );
        const ledgerDir = path.join(
          firstConfig.storage.getProjectTempDir(),
          'managed-runtime',
        );
        const launch = () => ({
          command: process.execPath,
          args: [script],
          env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
        });
        // The first session's worker, launched through the same production
        // constructor the environment wraps: its launch has already
        // enrolled its ledger path in the process-wide skip set by the time
        // the environment creation below runs the startup sweep.
        // （訳）1 つ目のセッションのワーカー。環境が包むのと同じ本番のコンストラクターで起動する: 下の環境作成が
        // 起動時掃除を走らせる時点で、その起動は既に台帳パスをプロセス全体のスキップ集合に登録している。
        const firstWorker = new ManagedSessionRuntimeWorker(
          SESSION_ID,
          root,
          launch,
          undefined,
          { ledgerDir },
        );
        await firstWorker.execute('read_file', { file_path: 'a.txt' }, signal);
        let inc = '';
        await vi.waitFor(
          async () => {
            const entries = (await readFile(logFile, 'utf8'))
              .split('\n')
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { boot?: string });
            expect(entries.some((entry) => entry.boot !== undefined)).toBe(
              true,
            );
            inc = entries.find((entry) => entry.boot !== undefined)!.boot!;
          },
          { timeout: 10_000 },
        );
        const liveWorkerLedger = path.join(ledgerDir, `${inc}.json`);
        // A live, marker-bearing process recorded as that ledger's worker:
        // exactly the shape the sibling sweep would sign and unlink without
        // the skip.
        // （訳）その台帳のワーカーとして記録された、目印付きの生きたプロセス: スキップが無ければ
        // 兄弟の掃除がシグナルを送って削除するまさにその形。
        // 【補足】引数の 'managed-runtime-worker' はプロセスのコマンドラインに目印を入れるためのもの。
        const fixture = spawn(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1_000_000)', 'managed-runtime-worker'],
          { detached: true, stdio: 'ignore' },
        );
        fixture.unref();
        fixture.on('exit', () => undefined);
        const fixturePid = fixture.pid!;
        testInternals.writeLedgerDocument(
          liveWorkerLedger,
          {
            pid: fixturePid,
            pgid: fixturePid,
            incarnation: inc,
            startedAt: Date.now(),
          },
          [],
        );
        const second = createManagedRuntimeEnvironment(
          sweeperConfig('55555555-2222-3333-4444-555555555555'),
          launch,
        );
        try {
          // The sibling pass settles quickly over one file; give it its
          // window, then the live worker still runs and its file stands.
          // （訳）兄弟の掃除は 1 ファイルならすぐ確定する。その時間を与えた後も、生きたワーカーは動いておりファイルも残っている。
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          expect(processGroupLiveness(fixturePid)).toBe('alive');
          expect(existsSync(liveWorkerLedger)).toBe(true);
        } finally {
          await second.dispose();
          await firstWorker.close().catch(() => undefined);
          try {
            process.kill(-fixturePid, 'SIGKILL');
          } catch {
            // Already gone.
            // （訳）既に消えている。
          }
        }
      },
    );

    // 【補足】起動時の reaper は自分の再試行掃除による証明を受け入れて隔離を解除することを検証する。
    // フェーズ 1: リーダー不在で記録より新しい生き残り（年齢を判定できないグループ）で隔離を起こす。
    // フェーズ 2: 台帳を「1 時間前の記録だが若いリーダー」に書き換え、ID が再利用されたと判定させて証明させる。
    // 最初の失敗で示されたグループがまだ生きていても、解除されることを確かめる。
    it(
      'lifts the quarantine when the retry sweep itself proves the ledger clean',
      // The reaper's ticks are seconds apart.
      // （訳）reaper の周期は数秒間隔。
      { timeout: 30_000 },
      async () => {
        // The startup reaper must accept its own sweep's proof: a retry
        // that judges the recorded group recycled — the id outlived its
        // group — deletes the ledger and resolves 'proven', and that
        // verdict, not the liveness of the ids the first failure named,
        // lifts the quarantine.
        // （訳）起動時の reaper は自分の掃除による証明を受け入れなければならない: 記録されたグループを再利用済みと
        // 判定する再試行 — ID がそのグループより長く生き残った — は台帳を削除して 'proven' で解決し、
        // 最初の失敗が示した ID の生存ではなく、その判定が隔離を解除する。
        {
          const sweeperConfig = new Config({
            sessionId: '11111111-2222-3333-4444-555555555555',
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
          const reportSpy = vi.spyOn(
            sweeperConfig,
            'reportManagedEngineQuarantine',
          );
          const clearSpy = vi.spyOn(
            sweeperConfig,
            'clearManagedEngineQuarantine',
          );
          const ledgerDir = path.join(
            sweeperConfig.storage.getProjectTempDir(),
            'managed-runtime',
          );
          await mkdir(ledgerDir, { recursive: true });
          // Phase 1: an undatable group — a leaderless survivor younger
          // than its record — arms the quarantine and stays alive.
          // （訳）フェーズ 1: 年齢を判定できないグループ — 記録より新しい、リーダー不在の生き残り — が隔離を起こし、生き続ける。
          // 【補足】`bash -c 'sleep 300 & exit 0'` でリーダー（bash）だけが終了し、sleep がグループに残る。
          const leader = spawn('bash', ['-c', 'sleep 300 & exit 0'], {
            detached: true,
            stdio: 'ignore',
          });
          leader.unref();
          leader.on('exit', () => undefined);
          if (leader.pid === undefined) throw new Error('spawn failed');
          const groupId = leader.pid;
          try {
            const memberDeadline = Date.now() + 10_000;
            for (;;) {
              const rows = [...queryProcessTableTolerant().values()].filter(
                (row) => row.pgid === groupId,
              );
              const leaderGone = !rows.some((row) => row.pid === groupId);
              const memberAlive = rows.some((row) => row.pid !== groupId);
              if (
                processGroupLiveness(groupId) === 'alive' &&
                leaderGone &&
                memberAlive
              ) {
                break;
              }
              if (Date.now() > memberDeadline) {
                throw tableDeadlineError(
                  'the leaderless member never appeared',
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const workFile = path.join(ledgerDir, 'undatable.json');
            testInternals.writeLedgerDocument(
              workFile,
              {
                pid: 42424243,
                pgid: 42424243,
                incarnation: 'incarnation-undatable',
                startedAt: Date.now(),
              },
              [
                {
                  pgid: groupId,
                  callId: 'call-1',
                  startedAt: Date.now() - 60_000,
                },
              ],
            );
            environment = createManagedRuntimeEnvironment(
              sweeperConfig,
              () => ({
                command: process.execPath,
                args: [script],
                env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
              }),
            );
            const deadline = Date.now() + 15_000;
            while (reportSpy.mock.calls.length === 0) {
              if (Date.now() > deadline) throw new Error('never quarantined');
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            expect(clearSpy).not.toHaveBeenCalled();

            // Phase 2: the ledger now names a live young leader with an
            // hour-old record — the id provably outlived its group. The
            // retry resolves it recycled, deletes the file and returns
            // 'proven', which lifts — even though the id the first failure
            // named still runs.
            // （訳）フェーズ 2: 台帳は今度は 1 時間前の記録を持つ生きた若いリーダーを示す — ID がそのグループより
            // 長く生き残ったことが証明できる。再試行はそれを再利用済みと判定し、ファイルを削除して 'proven' を返し、
            // 解除する — 最初の失敗が示した ID がまだ動いていても。
            const young = spawn('sleep', ['300'], {
              detached: true,
              stdio: 'ignore',
            });
            young.unref();
            young.on('exit', () => undefined);
            if (young.pid === undefined) throw new Error('spawn failed');
            const youngPid = young.pid;
            try {
              const settleDeadline = Date.now() + 10_000;
              for (;;) {
                const rows = [...queryProcessTableTolerant().values()].filter(
                  (row) => row.pgid === youngPid,
                );
                if (rows.length === 1 && rows[0]!.pid === youngPid) break;
                if (Date.now() > settleDeadline) {
                  throw tableDeadlineError('the young group never settled');
                }
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
              testInternals.writeLedgerDocument(
                workFile,
                {
                  pid: 42424243,
                  pgid: 42424243,
                  incarnation: 'incarnation-undatable',
                  startedAt: Date.now() - 3_600_000,
                },
                [
                  {
                    pgid: youngPid,
                    callId: 'call-2',
                    startedAt: Date.now() - 3_600_000,
                  },
                ],
              );
              await vi.waitFor(
                () => {
                  expect(clearSpy).toHaveBeenCalled();
                },
                { timeout: 15_000 },
              );
              // The proof deleted the ledger; the unrelated group the first
              // failure named is still running, untouched.
              // （訳）証明が台帳を削除した。最初の失敗が示した無関係なグループはまだ動いており、手を付けられていない。
              expect(existsSync(workFile)).toBe(false);
              expect(processGroupLiveness(groupId)).toBe('alive');
              expect(processGroupLiveness(youngPid)).toBe('alive');
            } finally {
              try {
                process.kill(-youngPid, 'SIGKILL');
              } catch {
                // gone already
                // （訳）既に消えている
              }
            }
          } finally {
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
          }
        }
      },
    );

    // 【補足】再試行の間に読めない台帳が古くなって退役（.unreadable へ移動）した場合、reaper は永久に再試行を止め、
    // その後の 'absent'（ファイル無し）の掃除でも隔離を解除しないことを検証する。
    it(
      'stops retrying for good when a retry ages the unreadable ledger out',
      // The reaper's ticks are seconds apart.
      // （訳）reaper の周期は数秒間隔。
      { timeout: 30_000 },
      async () => {
        // A fresh unreadable ledger arms the quarantine as unproven; once it
        // outlives the debris age BETWEEN retries, the retry sweep sets it
        // aside and rejects with the retirement — and only the closure's
        // reading of that rejection keeps a later 'absent' pass from lifting.
        // （訳）新しい読めない台帳は隔離を未証明として起こす。再試行の「間に」それがゴミの年齢を超えると、
        // 再試行の掃除はそれを脇に退けて退役として reject する — そしてクロージャーがその reject を読み取ることだけが、
        // 後の 'absent' の掃除による解除を防ぐ。
        {
          const sweeperConfig = new Config({
            sessionId: '11111111-2222-3333-4444-555555555555',
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
          const reportSpy = vi.spyOn(
            sweeperConfig,
            'reportManagedEngineQuarantine',
          );
          const clearSpy = vi.spyOn(
            sweeperConfig,
            'clearManagedEngineQuarantine',
          );
          const ledgerDir = path.join(
            sweeperConfig.storage.getProjectTempDir(),
            'managed-runtime',
          );
          await mkdir(ledgerDir, { recursive: true });
          // Fresh garbage arms the sweep as transient-unreadable; the file
          // is back-dated ONLY after the arming recorded, so the 750 ms
          // debris-age margin can never let the arming pass retire the
          // ledger itself and skip the retry-side branch this tests.
          // （訳）新しいゴミは掃除を「一時的に読めない」として arming する。ファイルの日付を過去にするのは arming が
          // 記録された「後」だけなので、750ms のゴミ年齢の余裕によって arming の掃除自体が台帳を退役させ、
          // このテストの対象である再試行側の分岐を飛ばしてしまうことは決して無い。
          const ghost = path.join(ledgerDir, 'ghost.json');
          await writeFile(ghost, '{not a ledger', 'utf8');

          environment = createManagedRuntimeEnvironment(sweeperConfig, () => ({
            command: process.execPath,
            args: [script],
            env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
          }));
          await vi.waitFor(
            () => {
              expect(reportSpy).toHaveBeenCalled();
            },
            { timeout: 15_000 },
          );
          expect(clearSpy).not.toHaveBeenCalled();
          // Armed. Now the next pass must retire: age the file past the
          // debris bound and let the reaper run into it.
          // （訳）arming 済み。次の掃除は退役させなければならない: ファイルの日付をゴミの境界より古くし、reaper にそれを処理させる。
          const aged = new Date(Date.now() - 2 * 24 * 3_600_000);
          utimesSync(ghost, aged, aged);

          // The retry sets the ledger aside, reads its own rejection as
          // terminal, and stops: over the next intervals there is no lift.
          // （訳）再試行は台帳を脇に退け、自分の reject を終端として読み取り、停止する: 以後の間隔で解除は起きない。
          await vi.waitFor(
            () => {
              expect(existsSync(path.join(ledgerDir, 'ghost.unreadable'))).toBe(
                true,
              );
            },
            { timeout: 15_000 },
          );
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          expect(clearSpy).not.toHaveBeenCalled();
          expect(reportSpy).toHaveBeenCalledTimes(1);
        }
      },
    );

    // 【補足】台帳がいったん読めないものとして脇に退けられたら、その後他のものがすべて死んでも、
    // 隔離は永久に解除されないことを検証する。古い ghost と、年齢を判定できないグループを示す stale 台帳を用意する。
    it(
      'holds the quarantine for good once a ledger is set aside unreadable',
      // The reaper's ticks are seconds apart.
      // （訳）reaper の周期は数秒間隔。
      { timeout: 30_000 },
      async () => {
        // A retirement rides the sweep's rejection: the file set aside is
        // judged by no later pass, so the terminal fact must arrive with
        // the failure that armed the reaper — after it, no later clean pass
        // may read as a proof, not even once everything else has died.
        // （訳）退役は掃除の reject に乗って伝わる: 脇に退けられたファイルは以後どの掃除にも判定されないので、
        // 終端の事実は reaper を起動した失敗と一緒に届かなければならない — その後は、他のすべてが死んだ後でさえ、
        // 後のきれいな掃除を証明として読んではならない。
        {
          const sweeperConfig = new Config({
            sessionId: '11111111-2222-3333-4444-555555555555',
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
          const reportSpy = vi.spyOn(
            sweeperConfig,
            'reportManagedEngineQuarantine',
          );
          const clearSpy = vi.spyOn(
            sweeperConfig,
            'clearManagedEngineQuarantine',
          );
          const ledgerDir = path.join(
            sweeperConfig.storage.getProjectTempDir(),
            'managed-runtime',
          );
          await mkdir(ledgerDir, { recursive: true });
          // An AGED unreadable ledger: the first sweep sets it aside.
          // （訳）古い読めない台帳: 最初の掃除がそれを脇に退ける。
          const ghost = path.join(ledgerDir, 'ghost.json');
          await writeFile(ghost, '{not a ledger', 'utf8');
          const past = new Date(Date.now() - 120_000);
          utimesSync(ghost, past, past);
          // …and a stale ledger whose group the sweep cannot date, so the
          // same rejection also names groups.
          // （訳）…そして掃除がグループの年齢を判定できない古い台帳。これで同じ reject がグループも示す。
          const leader = spawn('bash', ['-c', 'sleep 300 & exit 0'], {
            detached: true,
            stdio: 'ignore',
          });
          leader.unref();
          leader.on('exit', () => undefined);
          if (leader.pid === undefined) throw new Error('spawn failed');
          const groupId = leader.pid;
          try {
            const memberDeadline = Date.now() + 10_000;
            for (;;) {
              const rows = [...queryProcessTableTolerant().values()].filter(
                (row) => row.pgid === groupId,
              );
              const leaderGone = !rows.some((row) => row.pid === groupId);
              const memberAlive = rows.some((row) => row.pid !== groupId);
              if (
                processGroupLiveness(groupId) === 'alive' &&
                leaderGone &&
                memberAlive
              ) {
                break;
              }
              if (Date.now() > memberDeadline) {
                throw tableDeadlineError(
                  'the leaderless member never appeared',
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const staleFile = path.join(ledgerDir, 'stale.json');
            testInternals.writeLedgerDocument(
              staleFile,
              {
                pid: 42424244,
                pgid: 42424244,
                incarnation: 'incarnation-stale',
                startedAt: Date.now(),
              },
              [
                {
                  pgid: groupId,
                  callId: 'call-1',
                  startedAt: Date.now() - 60_000,
                },
              ],
            );
            environment = createManagedRuntimeEnvironment(
              sweeperConfig,
              () => ({
                command: process.execPath,
                args: [script],
                env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
              }),
            );
            await vi.waitFor(
              () => {
                expect(reportSpy).toHaveBeenCalled();
              },
              { timeout: 15_000 },
            );
            expect(existsSync(path.join(ledgerDir, 'ghost.unreadable'))).toBe(
              true,
            );
            expect(clearSpy).not.toHaveBeenCalled();

            // The group the rejection named dies: the lift must still never
            // come — the retired ledger's groups can never be proven.
            // （訳）reject が示したグループが死ぬ: それでも解除は決して来てはならない — 退役した台帳のグループは決して証明できない。
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
            await new Promise((resolve) => setTimeout(resolve, 3_500));
            expect(clearSpy).not.toHaveBeenCalled();
            expect(reportSpy).toHaveBeenCalledTimes(1);
          } finally {
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
          }
        }
      },
    );

    // 【補足】ある台帳の退役で隔離は終端になっても、証明可能な別の台帳（stale）は再試行を続け、
    // グループが死んだらその台帳がきれいに掃除されることを検証する（ただし隔離は解除されない）。
    it(
      'a retirement settles what still can be proven before going terminal',
      // The reaper's backoff spaces its ticks seconds apart.
      // （訳）reaper のバックオフにより周期は数秒間隔になる。
      { timeout: 30_000 },
      async () => {
        // One aged unreadable ledger retires while a second ledger's
        // undatable group is still outstanding: the retirement keeps the
        // lift from ever firing, but the provable entry keeps its retries —
        // once the group dies, its ledger is swept clean even though the
        // quarantine stands.
        // （訳）古い読めない台帳が 1 つ退役する一方で、2 つ目の台帳の年齢判定不能なグループがまだ残っている:
        // 退役により解除は決して発火しないが、証明可能なエントリは再試行を続ける — グループが死ねば、
        // 隔離が維持されたままでもその台帳はきれいに掃除される。
        {
          const sweeperConfig = new Config({
            sessionId: '11111111-2222-3333-4444-555555555555',
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
          const reportSpy = vi.spyOn(
            sweeperConfig,
            'reportManagedEngineQuarantine',
          );
          const clearSpy = vi.spyOn(
            sweeperConfig,
            'clearManagedEngineQuarantine',
          );
          const ledgerDir = path.join(
            sweeperConfig.storage.getProjectTempDir(),
            'managed-runtime',
          );
          await mkdir(ledgerDir, { recursive: true });
          // An AGED unreadable ledger: the arming sweep sets it aside.
          // （訳）古い読めない台帳: arming の掃除がそれを脇に退ける。
          const ghost = path.join(ledgerDir, 'ghost.json');
          await writeFile(ghost, '{not a ledger', 'utf8');
          const past = new Date(Date.now() - 120_000);
          utimesSync(ghost, past, past);
          // …and a stale ledger whose group the sweep cannot date, so the
          // same rejection also names groups.
          // （訳）…そして掃除がグループの年齢を判定できない古い台帳。これで同じ reject がグループも示す。
          const leader = spawn('bash', ['-c', 'sleep 300 & exit 0'], {
            detached: true,
            stdio: 'ignore',
          });
          leader.unref();
          leader.on('exit', () => undefined);
          if (leader.pid === undefined) throw new Error('spawn failed');
          const groupId = leader.pid;
          try {
            const memberDeadline = Date.now() + 10_000;
            for (;;) {
              const rows = [...queryProcessTableTolerant().values()].filter(
                (row) => row.pgid === groupId,
              );
              const leaderGone = !rows.some((row) => row.pid === groupId);
              const memberAlive = rows.some((row) => row.pid !== groupId);
              if (
                processGroupLiveness(groupId) === 'alive' &&
                leaderGone &&
                memberAlive
              ) {
                break;
              }
              if (Date.now() > memberDeadline) {
                throw tableDeadlineError(
                  'the leaderless member never appeared',
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const staleFile = path.join(ledgerDir, 'stale.json');
            testInternals.writeLedgerDocument(
              staleFile,
              {
                pid: 42424244,
                pgid: 42424244,
                incarnation: 'incarnation-stale',
                startedAt: Date.now(),
              },
              [
                {
                  pgid: groupId,
                  callId: 'call-1',
                  startedAt: Date.now() - 60_000,
                },
              ],
            );
            environment = createManagedRuntimeEnvironment(
              sweeperConfig,
              () => ({
                command: process.execPath,
                args: [script],
                env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
              }),
            );
            await vi.waitFor(
              () => {
                expect(reportSpy).toHaveBeenCalled();
              },
              { timeout: 15_000 },
            );
            expect(clearSpy).not.toHaveBeenCalled();

            // The named group dies: a reaper that retired with the ghost
            // would never re-sweep the stale ledger, so its file going away
            // witnesses the retry; the lift must still never come.
            // （訳）示されたグループが死ぬ: ghost と一緒に退役した reaper なら stale 台帳を再掃除することはないので、
            // そのファイルが消えることが再試行の証拠になる。それでも解除は決して来てはならない。
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
            await vi.waitFor(
              () => {
                expect(processGroupLiveness(groupId)).toBe('gone');
                expect(existsSync(staleFile)).toBe(false);
              },
              { timeout: 15_000 },
            );
            await new Promise((resolve) => setTimeout(resolve, 2_500));
            expect(clearSpy).not.toHaveBeenCalled();
            expect(reportSpy).toHaveBeenCalledTimes(1);
          } finally {
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
          }
        }
      },
    );

    // 【補足】台帳ファイルが削除されても、そこで示されていたグループがまだ動いている間は隔離を維持し、
    // グループが死んではじめて解除することを検証する。
    it(
      'holds the quarantine while a group named by a deleted ledger still runs',
      // The reaper's backoff spaces its ticks seconds apart.
      // （訳）reaper のバックオフにより周期は数秒間隔になる。
      { timeout: 30_000 },
      async () => {
        // The startup sweep's reaper re-probes the groups the last failure
        // named when the file itself is gone: deleting the ledger proves
        // nothing about them, so the lift waits for their deaths.
        // （訳）起動時掃除の reaper は、ファイル自体が消えたときは前回の失敗が示したグループを再確認する:
        // 台帳の削除はそれらについて何も証明しないので、解除はそれらが死ぬまで待つ。
        {
          const sweeperConfig = new Config({
            sessionId: '11111111-2222-3333-4444-555555555555',
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
          const reportSpy = vi.spyOn(
            sweeperConfig,
            'reportManagedEngineQuarantine',
          );
          const clearSpy = vi.spyOn(
            sweeperConfig,
            'clearManagedEngineQuarantine',
          );
          const ledgerDir = path.join(
            sweeperConfig.storage.getProjectTempDir(),
            'managed-runtime',
          );
          await mkdir(ledgerDir, { recursive: true });
          // A leaderless group whose only member is younger than its record:
          // the shape a sweep can neither signal nor resolve.
          // （訳）唯一のメンバーが記録より新しい、リーダー不在のグループ: 掃除がシグナルを送ることも解決することもできない形。
          const leader = spawn('bash', ['-c', 'sleep 300 & exit 0'], {
            detached: true,
            stdio: 'ignore',
          });
          leader.unref();
          leader.on('exit', () => undefined);
          if (leader.pid === undefined) throw new Error('spawn failed');
          const groupId = leader.pid;
          try {
            // The member exists and the leader is gone before the record is
            // judged: a live young leader would read the id as recycled.
            // （訳）記録が判定される前に、メンバーが存在しリーダーが消えていること: 生きた若いリーダーがいると ID は再利用済みと読まれてしまう。
            const memberDeadline = Date.now() + 10_000;
            for (;;) {
              const rows = [...queryProcessTableTolerant().values()].filter(
                (row) => row.pgid === groupId,
              );
              const leaderGone = !rows.some((row) => row.pid === groupId);
              const memberAlive = rows.some((row) => row.pid !== groupId);
              if (
                processGroupLiveness(groupId) === 'alive' &&
                leaderGone &&
                memberAlive
              ) {
                break;
              }
              if (Date.now() > memberDeadline) {
                throw tableDeadlineError(
                  'the leaderless member never appeared',
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const workFile = path.join(ledgerDir, 'undatable.json');
            testInternals.writeLedgerDocument(
              workFile,
              {
                pid: 42424243,
                pgid: 42424243,
                incarnation: 'incarnation-undatable',
                startedAt: Date.now(),
              },
              [
                {
                  pgid: groupId,
                  callId: 'call-1',
                  startedAt: Date.now() - 60_000,
                },
              ],
            );
            environment = createManagedRuntimeEnvironment(
              sweeperConfig,
              () => ({
                command: process.execPath,
                args: [script],
                env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
              }),
            );
            const deadline = Date.now() + 15_000;
            while (reportSpy.mock.calls.length === 0) {
              if (Date.now() > deadline) throw new Error('never quarantined');
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            expect(clearSpy).not.toHaveBeenCalled();

            // An unrelated ledger the retry sweep CAN prove: a
            // directory-level 'proven' earned by a ledger that did not arm
            // the quarantine must not lift it either.
            // （訳）再試行の掃除が「証明できる」無関係な台帳: 隔離を起こしていない台帳によって得られた
            // ディレクトリ単位の 'proven' でも、隔離を解除してはならない。
            testInternals.writeLedgerDocument(
              path.join(ledgerDir, 'settled.json'),
              {
                pid: 42424244,
                pgid: 42424244,
                incarnation: 'incarnation-settled',
                startedAt: Date.now() - 60_000,
              },
              [
                {
                  pgid: 42424245,
                  callId: 'call-9',
                  startedAt: Date.now() - 60_000,
                },
              ],
            );

            // Deleting the ledger must not lift: the group it named still runs.
            // （訳）台帳を削除しても解除してはならない: そこで示されたグループはまだ動いている。
            // 【補足】settled.json は上で書いた「証明できる無関係な台帳」。存在しない PID 42424245 を示すので掃除で証明される。
            await rm(workFile);
            await new Promise((resolve) => setTimeout(resolve, 2_500));
            expect(clearSpy).not.toHaveBeenCalled();

            // Once the named group dies, the reaper proves it and lifts.
            // （訳）示されたグループが死ねば、reaper はそれを証明して解除する。
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
            await vi.waitFor(
              () => {
                expect(clearSpy).toHaveBeenCalled();
              },
              { timeout: 15_000 },
            );
          } finally {
            try {
              process.kill(-groupId, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
          }
        }
      },
    );

    // 【補足】新しい子プロセス（CLI）が環境を作成するとき、以前の子プロセスが残した古いワーカー台帳を掃除し、
    // そのプロセスグループを終了させることを検証する。さらに 2 つ目の環境作成時にも、後から現れた台帳が掃除される
    // （プロセスごとに 1 回きりの印ではなく、生きているスキップ集合で判定している）ことを確かめる。
    it(
      'sweeps the stale worker ledgers of an earlier child when it starts',
      // Two 15 s inner deadlines need more room than the per-test ceiling.
      // （訳）内側に 15 秒の締め切りが 2 つあるので、テストごとの上限より多くの時間が必要。
      { timeout: 30_000 },
      async () => {
        const sweeperConfig = new Config({
          sessionId: '11111111-2222-3333-4444-555555555555',
          targetDir: root,
          cwd: root,
          debugMode: false,
          model: 'test-model',
          usageStatisticsEnabled: false,
          telemetry: { enabled: false },
          deferTelemetryInitialization: true,
        });
        const ledgerDir = path.join(
          sweeperConfig.storage.getProjectTempDir(),
          'managed-runtime',
        );
        await mkdir(ledgerDir, { recursive: true });
        const child = spawn('sleep', ['300'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        child.on('exit', () => undefined);
        if (child.pid === undefined) throw new Error('spawn failed');
        const stalePid = child.pid;
        const workFile = path.join(ledgerDir, 'stale.json');
        testInternals.writeLedgerDocument(
          workFile,
          {
            pid: 42424243,
            pgid: 42424243,
            incarnation: 'incarnation-2',
            startedAt: Date.now(),
          },
          [{ pgid: stalePid, callId: 'call-stale', startedAt: Date.now() }],
        );
        try {
          environment = createManagedRuntimeEnvironment(sweeperConfig, () => ({
            command: process.execPath,
            args: [script],
            env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
          }));
          // The stale ledger's group is the earlier worker's: its processes
          // die before this engine runs anything.
          // （訳）古い台帳のグループは以前のワーカーのもの: このエンジンが何かを実行する前にそのプロセスは死ぬ。
          const deadline = Date.now() + 15_000;
          const settled = () =>
            processGroupLiveness(stalePid) === 'gone' && !existsSync(workFile);
          while (!settled()) {
            if (Date.now() > deadline) {
              throw new Error('startup sweep never reaped the stale group');
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(existsSync(workFile)).toBe(false);
          await environment.dispose();

          // A ledger landing after the first sweep still finds a sweep on
          // the next environment's creation: the guard is the live skip set,
          // not a once-per-process stamp.
          // （訳）最初の掃除の後に現れた台帳も、次の環境作成時の掃除で見つかる: 守っているのは生きているスキップ集合であり、
          // プロセスごとに 1 回きりの印ではない。
          const later = spawn('sleep', ['300'], {
            detached: true,
            stdio: 'ignore',
          });
          later.unref();
          later.on('exit', () => undefined);
          if (later.pid === undefined) throw new Error('spawn failed');
          const laterPid = later.pid;
          const laterFile = path.join(ledgerDir, 'stale-2.json');
          testInternals.writeLedgerDocument(
            laterFile,
            {
              pid: 42424246,
              pgid: 42424246,
              incarnation: 'incarnation-3',
              startedAt: Date.now(),
            },
            [{ pgid: laterPid, callId: 'call-stale-2', startedAt: Date.now() }],
          );
          const laterConfig = new Config({
            sessionId: '22222222-3333-4444-5555-666666666666',
            targetDir: root,
            cwd: root,
            debugMode: false,
            model: 'test-model',
            usageStatisticsEnabled: false,
            telemetry: { enabled: false },
            deferTelemetryInitialization: true,
          });
          environment = createManagedRuntimeEnvironment(laterConfig, () => ({
            command: process.execPath,
            args: [script],
            env: { ...process.env, FAKE_MODE: 'ok', FAKE_LOG: logFile },
          }));
          // Phase 2 earns its own budget: what phase 1 spent is not owed to
          // it, and a failed wait must still kill the sleeper below.
          // （訳）フェーズ 2 には独自の時間予算を与える: フェーズ 1 が使った分を差し引く必要はなく、
          // 待機に失敗しても下で sleeper を確実に殺さなければならない。
          const laterDeadline = Date.now() + 15_000;
          try {
            const laterSettled = () =>
              processGroupLiveness(laterPid) === 'gone' &&
              !existsSync(laterFile);
            while (!laterSettled()) {
              if (Date.now() > laterDeadline) {
                throw new Error('no sweep ran for a ledger created mid-life');
              }
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            expect(existsSync(laterFile)).toBe(false);
          } finally {
            try {
              process.kill(-laterPid, 'SIGKILL');
            } catch {
              try {
                process.kill(laterPid, 'SIGKILL');
              } catch {
                // gone already
                // （訳）既に消えている
              }
            }
          }
        } finally {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            try {
              process.kill(child.pid, 'SIGKILL');
            } catch {
              // gone already
              // （訳）既に消えている
            }
          }
        }
      },
    );
  },
);

// 【補足】toToolResult() のテスト群。ワーカーの結果ペイロード（executionStatus / responseParts / error）を
// モデル向けの ToolResult（llmContent / returnDisplay / error）に変換する純粋関数を検証する。
describe('toToolResult', () => {
  // 【補足】成功時: text パートと inlineData（画像など）パートがそのまま llmContent になり、表示用はテキストのみ。
  it('reports the model parts of a successful call', () => {
    expect(
      toToolResult({
        executionStatus: 'success',
        responseParts: [
          { type: 'text', text: 'line' },
          { inlineData: { mimeType: 'image/png', data: 'AA==' } },
        ],
      }),
    ).toEqual({
      llmContent: [
        { text: 'line' },
        { inlineData: { mimeType: 'image/png', data: 'AA==' } },
      ],
      returnDisplay: 'line',
    });
  });

  // 【補足】ワーカーが報告したエラー種別（type）が保持されることを検証する。
  it('keeps the error type the worker reports', () => {
    expect(
      toToolResult({
        executionStatus: 'error',
        responseParts: [],
        error: { message: 'timed out', type: 'execution_timeout' },
      }).error,
    ).toEqual({ message: 'timed out', type: 'execution_timeout' });
  });

  // 【補足】失敗した呼び出しでも出力（コマンドの出力など）はモデルに渡されることを検証する。
  it('gives the model the output of a call that failed', () => {
    expect(
      toToolResult({
        executionStatus: 'error',
        responseParts: [{ type: 'text', text: 'command output' }],
        error: { message: 'exited 1' },
      }),
    ).toEqual({
      llmContent: [{ text: 'command output' }],
      returnDisplay: 'command output',
      error: { message: 'exited 1' },
    });
  });

  // 【補足】error / not_started / cancelled の各状態で出力パートが無い場合、決まったエラーメッセージが
  // llmContent・returnDisplay・error に入ることを検証する。
  it.each([
    ['error', { message: 'boom' }, 'boom'],
    ['error', undefined, 'The tool call failed.'],
    [
      'not_started',
      { message: 'refused' },
      'The tool call did not run: refused',
    ],
    [
      'not_started',
      undefined,
      'The tool call did not run: the Runtime worker did not run it.',
    ],
    ['cancelled', undefined, 'The tool call was cancelled.'],
  ] as const)(
    'reports a %s call as an error',
    (executionStatus, error, message) => {
      expect(
        toToolResult({ executionStatus, responseParts: [], error }),
      ).toEqual({
        llmContent: message,
        returnDisplay: message,
        error: { message },
      });
    },
  );
});

// 【補足】currentCliWorkerLaunch() のテスト群。現在の CLI プロセスと同じ Node 実行ファイル・ローダー設定で
// `managed-runtime-worker` サブコマンドとしてワーカーを起動する設定を作るが、デバッガー（--inspect 系）や
// オプションファイル読み込み（--env-file 等）は引き継がないことを検証する。
// process.execArgv と processBootLoaderEnv を書き換えるので afterEach で元に戻す。
describe('currentCliWorkerLaunch', () => {
  const execArgv = process.execArgv;
  afterEach(() => {
    processBootLoaderEnv.clear();
    process.execArgv = execArgv;
  });

  // 【補足】--inspect-port とその値は除かれ、--import tsx/esm はそのまま、起動時の NODE_OPTIONS も引き継がれることを検証する。
  it('starts this CLI as a worker with the loader vars this process booted with', () => {
    process.execArgv = ['--inspect-port', '9229', '--import', 'tsx/esm'];
    processBootLoaderEnv.set('NODE_OPTIONS', '--import tsx/esm');
    const launch = currentCliWorkerLaunch();
    expect(launch.command).toBe(process.execPath);
    // The inspector flag goes with its value; the loader stays in order.
    // （訳）inspector フラグはその値と一緒に取り除かれる。ローダーは順序どおり残る。
    expect(launch.args).toEqual([
      '--import',
      'tsx/esm',
      process.env['QWEN_CLI_ENTRY'] || process.argv[1],
      'managed-runtime-worker',
    ]);
    expect(launch.env?.['NODE_OPTIONS']).toBe('--import tsx/esm');
  });

  // 【補足】--inspect / --inspect_brk / --inspect-wait / --debug_port など、あらゆる表記の inspector フラグが除かれることを検証する。
  it('drops every spelling of an inspector flag from its arguments', () => {
    process.execArgv = [
      '--inspect',
      '--inspect_brk=0',
      '--inspect-brk-node',
      '--inspect-wait=0',
      '--inspect-port=9230',
      '--debug_port',
      '9230',
      '--import',
      'tsx/esm',
    ];
    expect(currentCliWorkerLaunch().args.slice(0, 2)).toEqual([
      '--import',
      'tsx/esm',
    ]);
  });

  // An env file can set NODE_OPTIONS, and a config file its options.
  // （訳）env ファイルは NODE_OPTIONS を設定でき、config ファイルはオプションを設定できる。
  // 【補足】そのため --env-file や --experimental-config-file 系はワーカーに引き継がない（二重読み込み防止）。
  it('reads no options file again', () => {
    process.execArgv = [
      '--env-file',
      '.env',
      '--env_file_if_exists=.env.local',
      '--env-file-if-exists',
      '.env.test',
      '--experimental-config-file',
      'node.config.json',
      '--experimental-default-config-file',
      '--import',
      'tsx/esm',
    ];
    expect(currentCliWorkerLaunch().args.slice(0, 2)).toEqual([
      '--import',
      'tsx/esm',
    ]);
  });

  // 【補足】NODE_OPTIONS 文字列からデバッガー系オプションだけを取り除く処理（nodeOptionsWithoutInspectFlags）の
  // 細かな構文解析（`_` と `-` の同一視、引用符、エスケープ、連続スペース）を検証する。
  // expected が undefined の場合は、何も残らないので NODE_OPTIONS 自体が設定されない。
  it.each([
    ['--inspect-brk --import tsx/esm', '--import tsx/esm'],
    ['--import tsx/esm --inspect-port 9230', '--import tsx/esm'],
    ['--inspect=0', undefined],
    // Node reads `_` for `-` in option names, and a quoted option as one.
    // （訳）Node はオプション名の `-` を `_` でも読み、引用符で囲まれたオプションは 1 つとして扱う。
    ['--inspect_brk --inspect-brk-node --import tsx/esm', '--import tsx/esm'],
    ['"--inspect=0" --import tsx/esm', '--import tsx/esm'],
    ['--inspect_port 9230 --import tsx/esm', '--import tsx/esm'],
    // What it keeps is copied as written, quoted spacing included.
    // （訳）残すものは書かれたとおりにコピーする。引用符内の空白も含む。
    [
      '--inspect-brk --require "/opt/a  b/hook.js"',
      '--require "/opt/a  b/hook.js"',
    ],
    [
      '--inspect-brk --require "/opt/a\tb/\\"hook\\".js"',
      '--require "/opt/a\tb/\\"hook\\".js"',
    ],
    ['--require  "/opt/a  b/hook.js" ', '--require  "/opt/a  b/hook.js" '],
    // An escaped quote keeps what follows inside the quoted option.
    // （訳）エスケープされた引用符の後ろも、引用符で囲まれたオプションの内側のまま。
    ['--inspect-brk --title "a\\" --inspect"', '--title "a\\" --inspect"'],
    // Neither a run of spaces nor `""` is an entry: the port's value is
    // still the one dropped.
    // （訳）連続スペースも `""` もエントリではない: 取り除かれるのは依然としてポートの値。
    ['--inspect-port  9230 --import tsx/esm', '--import tsx/esm'],
    ['--inspect-port "" 9230 --import tsx/esm', '--import tsx/esm'],
    // Outside quotes a backslash escapes nothing.
    // （訳）引用符の外では、バックスラッシュは何もエスケープしない。
    ['--inspect-brk --title a\\ --inspect', '--title a\\'],
    // Node folds `_` only in an option's name, so this is no option.
    // （訳）Node が `_` を読み替えるのはオプション名の中だけなので、これはオプションではない。
    ['__inspect --import tsx/esm', '__inspect --import tsx/esm'],
  ])(
    'opens no debugger in the worker from NODE_OPTIONS %j',
    (options, expected) => {
      processBootLoaderEnv.set('NODE_OPTIONS', options);
      expect(currentCliWorkerLaunch().env?.['NODE_OPTIONS']).toBe(expected);
    },
  );

  // 【補足】Windows では環境変数名の大文字小文字を区別しないため、Node_Options という表記でも同様に処理されることを検証する。
  it.each([
    ['--inspect-brk --import tsx/esm', '--import tsx/esm'],
    ['--inspect-brk', undefined],
  ])(
    'opens no debugger in the worker from Node_Options %j, as Windows reads it',
    (options, expected) => {
      processBootLoaderEnv.set('Node_Options', options);
      expect(currentCliWorkerLaunch().env?.['Node_Options']).toBe(expected);
    },
  );

  // 【補足】ホスト側の応答サイズ上限が、ワーカー側の結果ボディ上限より大きい（正当な応答を切り捨てない）ことを検証する。
  it('reads every answer the worker may give', () => {
    expect(MANAGED_RUNTIME_RESPONSE_LIMIT_BYTES).toBeGreaterThan(
      MANAGED_RUNTIME_TOOL_RESULT_BODY_LIMIT_BYTES,
    );
  });
});

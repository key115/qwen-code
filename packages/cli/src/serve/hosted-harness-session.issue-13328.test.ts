/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Reproduction for https://github.com/QwenLM/qwen-code/issues/13328
// Two Workspace-bound Sessions share one mount (one Runtime execution lease).
// The first Session's Turn acquires the lease; the second Session's Turn is
// admitted (HTTP 202) but its acquisition is refused by the Runtime Broker
// with HTTP 409 workspace_busy (WorkspaceExecutionStore.busy()).
//
// Expected per the issue: the second Turn either queues until the mount
// frees (admission stays 202, the Turn completes after the first) or settles
// with a classified, retryable workspace_busy code the client can act on.
// Observed at the reproduction commit: the second Turn settles terminally as
// turn_error with code hosted_turn_failed, and the serve log line reads
// "Hosted Harness turn <promptId> failed: Error: Runtime Broker returned
// HTTP 409 (workspace_busy)." — indistinguishable from a genuine execution
// failure. This test asserts the expected shape and therefore FAILS at the
// buggy revision, which is the reproduction evidence.
//
// 日本語
// https://github.com/QwenLM/qwen-code/issues/13328 の再現テスト。
// ワークスペースに紐づいた 2 つのセッションが、1 つのマウント（= ランタイム実行リース（execution lease）1 本）を
// 共有する。1 つ目のセッションのターンがリースを獲得し、2 つ目のセッションのターンは受理（HTTP 202）されるが、
// その獲得はランタイム Broker により HTTP 409 workspace_busy（WorkspaceExecutionStore.busy()）で拒否される。
//
// issue が期待する挙動: 2 つ目のターンは、マウントが空くまでキューで待つ（受理は 202 のまま、1 つ目の後に完了）か、
// クライアントが対処できる「分類済みで再試行可能な」workspace_busy コードで決着する。
// 再現コミット時点で観測された挙動: 2 つ目のターンは turn_error / コード hosted_turn_failed で終端として決着し、
// serve のログには "Hosted Harness turn <promptId> failed: Error: Runtime Broker returned HTTP 409 (workspace_busy)."
// と出る — 本物の実行失敗と見分けがつかない。このテストは期待される形を assert するので、バグのあるリビジョンでは
// 失敗する。それが再現の証拠になる。
//
// 【補足】このファイルの役割: 上記 issue の回帰テスト。registerHostedHarnessSessionRoutes()
// （hosted-harness-session.ts）で本物の Express ルートを立て、supertest で HTTP 経由で 2 セッションを操作する。
// セッションストア（HTTP 版）はローカルの JSONL ジャーナル/リソースストアに差し替え、モデル呼び出し
// （runHostedHarnessTextTurn）と HostedWorkspaceBroker（外部ランタイムとの通信）はモックにしている。
// 実ネットワーク・実 LLM には一切つながらない。

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  createHostedHarnessContract,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import * as stdio from '../utils/stdioHelpers.js';

// 【補足】vi.hoisted() はこのブロックを import より先に評価させる仕組み。vi.mock() のファクトリは
// モジュール読み込み時（テスト実行前）に走るため、そこから参照する共有状態はこうして先に作っておく必要がある。
//   - root: 各テストの一時ディレクトリ（ローカルストアの保存先）
//   - assertWritable / publicationRequest: ストアの書き込み可否確認・公開リクエストのモック
//   - model: LLM へのテキストターン呼び出しのモック（テストごとに mockImplementation で差し替える）
const state = vi.hoisted(() => ({
  root: '',
  assertWritable: vi.fn(async () => undefined),
  publicationRequest: vi.fn(),
  model: vi.fn(
    async (_input: {
      signal: AbortSignal;
      toolTurn?: HostedWorkspaceToolTurn;
      promptId?: string;
    }) => ({
      text: 'hello back',
      model: 'test-model',
    }),
  ),
}));

// 【補足】本来はリモートのセッションストアへ HTTP でつなぐ createHttpManagedSessionStores を、
// 一時ディレクトリ上のローカル JSONL ジャーナル + ローカルリソースストアを返す実装に差し替える。
// importOriginal で元モジュールの他のエクスポートはそのまま残し、必要なものだけ上書きしている。
// approvalSelection は 'yolo'（全ツール自動承認）なので、承認待ちでターンが止まることはない。
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js')
    >()),
    HTTP_MANAGED_SESSION_STORE_CONTRACT: { maxInlineResourceBytes: 64 * 1024 },
    // The load route's catch classifies with instanceof against this class;
    // the wholesale module mock must still export it or the handler dies.
    // （ロードルートの catch はこのクラスに対する instanceof で例外を分類する。モジュール全体のモックでも
    //   このクラスをエクスポートしておかないと、ハンドラーが落ちてしまう。）
    ManagedSessionStoreHttpError: class ManagedSessionStoreHttpError extends Error {
      constructor(
        readonly status: number,
        readonly remoteCode: string,
        message: string,
      ) {
        super(message);
        this.name = 'ManagedSessionStoreHttpError';
      }
    },
    createHttpManagedSessionStores: (options: {
      sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
    }) => {
      const resourceStore = LocalManagedSessionResourceStore.create({
        runtimeBaseDir: state.root,
        sessionKey: options.sessionKey,
      });
      return {
        journalStore: new LocalJsonlManagedSessionJournalStore({
          runtimeBaseDir: state.root,
          sessionId: options.sessionKey.sessionId,
          transcriptPath: path.join(
            state.root,
            `${options.sessionKey.sessionId}.jsonl`,
          ),
        }),
        resourceStore,
        toolResultResources: resourceStore,
        assertWritable: state.assertWritable,
        claimUserMessages: async () => [],
        authorizeOrdinary: async () => undefined,
        approvalSelection: async () => ({ mode: 'yolo', revision: 0 }),
        publication: {
          owner: async () => ({ writerId: BOOT_ID, writerGeneration: 1 }),
          request: (route: string, body: unknown, token?: string) =>
            state.publicationRequest(resourceStore, route, body, token),
          rememberAdmission: () => undefined,
        },
        close: async () => undefined,
      };
    },
  }),
);
// 【補足】実際の LLM 呼び出しを state.model に置き換える。
vi.mock('./hosted-harness-model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-harness-model.js')>()),
  runHostedHarnessTextTurn: state.model,
}));

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_A = '22222222-2222-4222-8222-222222222222';
const SESSION_B = '55555555-5555-4555-8555-555555555555';
const PROMPT_A = '33333333-3333-4333-8333-333333333333';
const PROMPT_B = '66666666-6666-4666-8666-666666666666';

// 【補足】テスト中に起動した HTTP サーバー。afterEach で全接続を切って閉じ、ポートやハンドルの
// リークで vitest プロセスが終了しなくなるのを防ぐ。
const listeners = new Set<Server>();

afterEach(async () => {
  await Promise.all(
    [...listeners].map(
      (listener) =>
        new Promise<void>((resolve) => {
          listener.close(() => resolve());
          listener.closeAllConnections();
        }),
    ),
  );
  listeners.clear();
});

// 【補足】テスト用の Express アプリを組み立て、空きポート（listen(0)）で起動して Server を返す。
// 契約ミドルウェア（プロトコルバージョン・ブート ID のヘッダー検査）と hosted-harness のセッションルートを登録する。
// Broker の baseUrl は到達不能なダミー（127.0.0.1:1）で、実通信は全て prototype の spy で横取りする。
async function app() {
  const result = express();
  result.use(express.json());
  const contract = createHostedHarnessContract(
    `sha256:${'a'.repeat(64)}`,
    BOOT_ID,
  );
  installHostedHarnessContractMiddleware(result, contract);
  registerHostedHarnessSessionRoutes(result, contract, state.root, {
    baseUrl: 'http://127.0.0.1:1',
    token: 'test',
  });
  const listener = createServer(result);
  listeners.add(listener);
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve),
  );
  return listener;
}

// 【補足】hosted-harness の契約ミドルウェアが要求する共通ヘッダーを付ける。ジェネリクス T で
// supertest のリクエスト型をそのまま返すので、呼び出し側はメソッドチェーンを続けられる。
function headers<T extends supertest.Test>(request: T): T {
  return request
    .set('X-Qwen-Harness-Protocol-Version', '1')
    .set('X-Qwen-Harness-Boot-Id', BOOT_ID);
}

// 【補足】POST /session に渡す managedSessionStore 設定。上の vi.mock によりローカルストアに
// 差し替わるので、baseUrl 等は形式を満たすためだけの値。
function store() {
  return {
    baseUrl: 'https://store.test',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    writerId: BOOT_ID,
    leaseDurationMs: 60_000,
  };
}

describe('issue #13328: a second concurrent Session on the same Workspace mount', () => {
  // 【補足】各テスト前: Broker の能力ダイジェストを既知値に固定し、プロセス全体で共有される
  // ディスパッチゲートをリセット、一時ディレクトリを作成してモックを初期化する。
  beforeEach(async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'capabilityDigest',
      'get',
    ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
    resetManagedRuntimeDispatchGatesForTest();
    state.root = await mkdtemp(path.join(tmpdir(), 'issue-13328-'));
    state.assertWritable.mockReset();
    state.assertWritable.mockResolvedValue(undefined);
    state.model.mockReset();
    state.publicationRequest.mockReset();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(state.root, { recursive: true, force: true });
  });

  it(
    'queues or settles with a classified retryable workspace_busy, not terminal hosted_turn_failed',
    { timeout: 60_000 },
    async () => {
      // One Runtime execution lease, exactly as the Runtime Broker's
      // managed_workspace_execution_lease row serializes it: the first
      // acquire wins, a different holder is refused with HTTP 409
      // workspace_busy until the holder releases.
      //
      // 日本語
      // ランタイム実行リースは 1 本だけ。ランタイム Broker の managed_workspace_execution_lease 行が
      // 直列化するのとまったく同じく、最初の acquire が勝ち、別の保持者は、保持者が release するまで
      // HTTP 409 workspace_busy で拒否される。
      // 【補足】holder = 現在リースを持つランタイムセッション ID。busy は「2 つ目が拒否された」ことを
      // 知らせる Promise で、announceBusy() で resolve される（下の fileHistory モックがこれを待つ）。
      // `let announceBusy!: ...` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
      let holder: string | undefined;
      let announceBusy!: () => void;
      const busy = new Promise<void>((resolve) => (announceBusy = resolve));
      const busyRejections: unknown[] = [];
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'resolveCapabilities',
      ).mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(WORKSPACE_CAPABILITY_DIGEST);
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          if (holder !== undefined) {
            // The Broker's workspace_busy refusal is emitted with
            // retryable=true on the Java side
            // (WorkspaceExecutionStore.busy(), RuntimeBrokerException 409).
            // （Broker の workspace_busy 拒否は、Java 側では retryable=true 付きで送出される
            //   （WorkspaceExecutionStore.busy()、RuntimeBrokerException 409）。）
            const rejection = new HostedWorkspaceBrokerRejection(
              409,
              'workspace_busy',
            );
            busyRejections.push(rejection);
            announceBusy();
            throw rejection;
          }
          holder = this.runtimeSessionId;
          this.runtime = {
            bindingId: 'binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          if (holder === this.runtimeSessionId) holder = undefined;
        },
      );
      // No real provider call inside the interleaving this test pins.
      // （このテストが固定する処理の交錯の中では、本物のプロバイダー呼び出しは行わない。）
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'workspaceContext',
      ).mockResolvedValue([]);
      // Pin the first Turn inside its execution lease until the second
      // Turn's acquisition has been refused — the two Turns genuinely run
      // concurrently on the one mount.
      //
      // 日本語
      // 2 つ目のターンの獲得が拒否されるまで、1 つ目のターンを実行リースの中に留めておく。これで
      // 2 つのターンが本当に 1 つのマウント上で並行して動いている状態になる。
      // 【補足】fileHistory はリース獲得後に呼ばれる処理なので、ここで busy を await して時間的な順序を固定している。
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockImplementation(async () => {
        await busy;
        return { ownerSessionId: SESSION_A, snapshots: [], files: {} };
      });
      await writeFile(path.join(state.root, 'a.txt'), 'mount content a\n');
      // 【補足】モデルのモック: 各ターンで read_file ツール呼び出しを 1 回だけ行い（toolTurn.execute で
      // Broker 経由の実行に乗せる）、成功したら executed に promptId を記録し、A/B を区別できる応答文を返す。
      // executed を見ることで「どちらのターンのツールが何回実行されたか」を後で検証できる。
      const executed: string[] = [];
      state.model.mockImplementation(async ({ toolTurn, signal, promptId }) => {
        const call = {
          name: 'read_file',
          callId: `call-${promptId}`,
          args: { file_path: 'a.txt' },
          isClientInitiated: false,
          prompt_id: promptId ?? '',
        };
        await toolTurn!.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'test-model',
          signal,
        );
        executed.push(promptId ?? '');
        return {
          text: promptId === PROMPT_A ? 'A done' : 'B done',
          model: 'test-model',
        };
      });
      // The winner's tool executes in the Broker-held Runtime exactly once:
      // prepare reserves an execution, execute returns its result.
      // （勝者のツールは Broker が保持するランタイム内でちょうど 1 回だけ実行される。
      //   prepare が実行枠を予約し、execute がその結果を返す。）
      const prepare = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'prepare')
        .mockResolvedValue('77777777-7777-4777-8777-777777777777');
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'mount content a' }],
      });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'acknowledge',
      ).mockResolvedValue();
      const server = await app();
      // 【補足】以下は HTTP 操作の小さなヘルパー群:
      //   create … POST /session でワークスペース（hosted-workspace-files）付きセッションを作り clientId を得る
      //   submit … POST /session/:id/prompt でプロンプトを投入（payloadDigest は本文の SHA-256）
      //   status / transcript … セッション状態・イベント履歴を取得
      const create = async (sessionId: string) => {
        const created = await headers(supertest(server).post('/session')).send({
          sessionId,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
        });
        expect(created.status).toBe(200);
        return created.body.clientId as string;
      };
      const clientA = await create(SESSION_A);
      const clientB = await create(SESSION_B);
      const prompt = [{ type: 'text', text: 'read the mount file' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      const submit = async (
        sessionId: string,
        clientId: string,
        promptId: string,
      ) => {
        const response = await headers(
          supertest(server).post(`/session/${sessionId}/prompt`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({ prompt, promptId, payloadDigest });
        return response;
      };
      const status = async (sessionId: string, clientId: string) =>
        (
          await headers(
            supertest(server).get(`/session/${sessionId}/status`),
          ).set('X-Qwen-Client-Id', clientId)
        ).body;
      const transcript = async (sessionId: string, clientId: string) =>
        (
          await headers(
            supertest(server).get(`/session/${sessionId}/transcript`),
          ).set('X-Qwen-Client-Id', clientId)
        ).body.events as Array<Record<string, unknown>>;
      // 【補足】serve のログ出力（stderr）を捕捉して、失敗ログの文言を後で確認する。
      const log = vi
        .spyOn(stdio, 'writeStderrLineSafe')
        .mockImplementation(() => {});

      // First Turn: admitted and holds the mount.
      // （1 つ目のターン: 受理され、マウントを保持する。）
      expect((await submit(SESSION_A, clientA, PROMPT_A)).status).toBe(202);
      // The mount hold arrives over the mocked Broker control; the default
      // 1 s window races the admission pipeline on the loaded CI runner
      // (same family as #13411/#13323/#13430).
      //
      // 日本語
      // マウントの保持はモックした Broker 制御経由で届く。既定の 1 秒の待ち時間では、負荷の高い CI ランナー上で
      // 受理パイプラインと競合してしまう（#13411/#13323/#13430 と同系統の問題）。
      // 【補足】202 は「受理した」だけで、ターン本体は非同期に進む。vi.waitFor は条件が満たされるまで
      // コールバックを繰り返し実行するポーリング（polling）待機。
      await vi.waitFor(() => expect(holder).toBeDefined(), {
        timeout: 10_000,
      });
      // Second Turn: also admitted (202) while the mount is busy.
      // （2 つ目のターン: マウントが使用中でも、同じく受理（202）される。）
      expect((await submit(SESSION_B, clientB, PROMPT_B)).status).toBe(202);
      // The second Turn settles — observe, don't yet judge.
      // Its settle chain runs serial fsync-backed journal commits across
      // both Sessions plus the 250 ms queue poll; 10 s flaked on the
      // loaded verification runner (same family as the admission window).
      //
      // 日本語
      // 2 つ目のターンが決着する — ここでは観測するだけで、まだ判定しない。
      // その決着処理は、両セッションにまたがる fsync 付きの直列なジャーナルコミットと、250 ms のキュー
      // ポーリングを経る。負荷の高い検証ランナーでは 10 秒では不安定だった（受理待ちと同系統）。
      await vi.waitFor(
        async () => {
          const view = await status(SESSION_B, clientB);
          expect(view.hasActivePrompt).toBe(false);
        },
        { timeout: 20_000 },
      );
      // 【補足】B のトランスクリプトから最初の終端イベント（turn_error / turn_complete）を取り出す。
      // あわせて B の失敗ログ行、B の状態、A の応答文が B に混入していないか（crossTalk）を記録する。
      const eventsB = await transcript(SESSION_B, clientB);
      const settledB = eventsB.find(
        (event) =>
          event['type'] === 'turn_error' || event['type'] === 'turn_complete',
      ) as
        | {
            type: string;
            promptId?: string;
            data?: { code?: string; message?: string };
          }
        | undefined;
      const failureLog = log.mock.calls
        .map(([line]) => String(line))
        .find((line) => line.includes(PROMPT_B));
      const statusB = await status(SESSION_B, clientB);
      const crossTalk = JSON.stringify(eventsB).includes('A done');
      // Let the winner finish once the lease is free, then verify the
      // issue's positive pins: the winner completes, its tool ran exactly
      // once, and no text leaked across the Sessions.
      //
      // 日本語
      // リースが空いたら勝者を完了させ、そのうえで issue の肯定的な固定条件を検証する: 勝者は完了し、
      // そのツールはちょうど 1 回実行され、セッション間でテキストが漏れていないこと。
      await vi.waitFor(
        async () => {
          const view = await status(SESSION_A, clientA);
          expect(view.hasActivePrompt).toBe(false);
        },
        { timeout: 10_000 },
      );
      const eventsA = await transcript(SESSION_A, clientA);
      const settledEventsA = eventsA.filter(
        (event) =>
          event['type'] === 'turn_error' || event['type'] === 'turn_complete',
      );
      const failureLogA = log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes(PROMPT_A));
      console.log(
        'issue-13328 winner settlement:',
        JSON.stringify(
          {
            settledEventsA,
            failureLogA,
            prepareCalls: prepare.mock.calls.length,
          },
          null,
          2,
        ),
      );
      // 【補足】observed は判定には使わない観測結果のまとめで、console.log で出力して
      // issue 調査時の証拠（ログ文言、拒否回数、各ターンのツール実行回数など）として残すためのもの。
      const settledA = eventsA.find(
        (event) =>
          event['promptId'] === PROMPT_A && event['type'] === 'turn_complete',
      );
      const observed = {
        completedTurns: settledA ? 1 : 0,
        failedTurns: settledB?.type === 'turn_error' ? 1 : 0,
        winnerToolExecutions: executed.filter((id) => id === PROMPT_A).length,
        loserToolExecutions: executed.filter((id) => id === PROMPT_B).length,
        loserAdmission: 202,
        loserSettlement: settledB
          ? { type: settledB.type, code: settledB.data?.code }
          : undefined,
        loserRecoveryBlocked: statusB.recoveryBlocked,
        busyEvidence:
          busyRejections.length === 1 &&
          failureLog !== undefined &&
          failureLog.includes(
            'Runtime Broker returned HTTP 409 (workspace_busy)',
          ),
        crossTalk,
        failureLog,
      };
      console.log(
        'issue-13328 observed summary:',
        JSON.stringify(observed, null, 2),
      );
      // Positive pins from the issue that must hold in every outcome — at
      // the buggy revision and under either accepted fix (queueing or a
      // classified retryable refusal): the winner's Turn completes, its
      // tool executes exactly once, the loser is admitted with 202 and is
      // not recovery-blocked, and no text leaks across the Sessions. The
      // current-shape evidence (loser tool executions, the exact serve log
      // line, the busy contention) lives in the observed summary above.
      //
      // 日本語
      // issue の肯定的な固定条件で、どの結果でも成り立たなければならないもの — バグのあるリビジョンでも、
      // 受け入れ可能などちらの修正（キューイング、または分類済みの再試行可能な拒否）でも: 勝者のターンは完了し、
      // そのツールはちょうど 1 回実行され、敗者は 202 で受理されリカバリーブロックされず、セッション間で
      // テキストが漏れない。現在の形を示す証拠（敗者のツール実行回数、serve ログの正確な行、busy の競合）は
      // 上の観測サマリーに残している。
      expect(settledA).toBeDefined();
      expect(executed.filter((id) => id === PROMPT_A)).toHaveLength(1);
      expect(statusB.recoveryBlocked).toBe(false);
      expect(crossTalk).toBe(false);
      expect(settledB).toBeDefined();
      // The issue: the second Turn must not be lost to a terminal,
      // unclassified failure. Either it queues and completes after the
      // first (turn_complete), or it settles with the classified, retryable
      // workspace_busy code the Broker emitted — not hosted_turn_failed.
      //
      // 日本語
      // issue の本題: 2 つ目のターンが、終端かつ未分類の失敗として失われてはならない。1 つ目の後にキューで
      // 待って完了する（turn_complete）か、Broker が発した分類済みで再試行可能な workspace_busy コードで
      // 決着するかのどちらか — hosted_turn_failed ではなく。
      // 【補足】expect ではなく自前の throw にしているのは、失敗時に実際の type/code を含む説明的な
      // メッセージを出すため。`settledB!` の `!` は非 null アサーション（直前の toBeDefined で保証済み）。
      if (
        settledB!.type !== 'turn_complete' &&
        settledB!.data?.code !== 'workspace_busy'
      )
        throw new Error(
          `second turn settled as ${settledB!.type} ` +
            `(code=${settledB!.data?.code}): a retryable Broker ` +
            'workspace_busy reached the client as a terminal, unclassified ' +
            'turn failure instead of queueing or a classified retryable ' +
            'rejection',
        );
    },
  );
});

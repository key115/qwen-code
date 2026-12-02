/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  listeners,
  settleTimeoutMs,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, expect, vi, type MockInstance } from 'vitest';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import {
  createHostedHarnessContract,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

// 【補足】このファイルの役割: Hosted ハーネスセッションの「引き継ぎ（takeover）」系テストで共有するテスト補助。
// 引き継ぎとは、ターンの途中で所有プロセスが落ちた（クラッシュした）セッションを、別の世代（bootId が異なる）の
// ハーネスプロセスが Session Store から読み込み（load）、未決着のターンを回復・継続すること。
// ここでは次のシナリオ部品を提供する:
//   - parkToolTurn: ツール実行中で止まった（パーキングされた）ターンを作り、所有者のクラッシュを模擬する
//   - replacementApp / replacementHeaders / loadReplacement: 別 bootId（BOOT_ID_2）の置き換えサーバーを立てて読み込む
// 利用元: hosted-harness-session.takeover-*.test.ts、workflow-launch.test.ts。
// 共通の土台は hosted-harness-session.test-helper.ts（app・store・headers・state 等）。

// 【補足】各テストの前後処理を登録する。beforeEach でディスパッチゲート（同時実行制御）を初期化し、
// 一時ディレクトリを用意し、モデルモックを「'hello back' を返す」既定動作にする。afterEach で後片付け。
function useRuntimeTakeover() {
  beforeEach(async () => {
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'workspaceContext',
    ).mockResolvedValue([]);
    resetManagedRuntimeDispatchGatesForTest();
    state.root = await mkdtemp(path.join(tmpdir(), 'hosted-harness-test-'));
    state.model.mockReset();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
      ownerSessionId: SESSION_ID,
      snapshots: [],
      files: {},
    });
    state.model.mockImplementation(async () => ({
      text: 'hello back',
      model: 'test-model',
    }));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(state.root, {
      recursive: true,
      force: true,
      // A wake pump's final writes can still be in flight at teardown.
      // 後片付けの時点でも、ウェイクポンプ（起床処理）の最後の書き込みがまだ進行中のことがある（ので削除を再試行する）。
      maxRetries: 5,
      retryDelay: 100,
    });
  });
}

// 【補足】置き換え（引き継ぎ側）プロセスの bootId。元プロセスの BOOT_ID とは異なる世代を表す。
const BOOT_ID_2 = '77777777-7777-4777-8777-777777777777';

/** Captured per parked turn so tests can assert which loads acquire the
 * Runtime lease: a cold load never does, a passive takeover adopts it.
 * （パーキングされたターンごとに捕捉し、どの読み込みが Runtime のリース（lease）を取得するかをテストで検証できるようにする。
 * コールドロードは決して取得せず、パッシブな引き継ぎはリースを引き継ぐ（adopt）） */
let acquireSpy: MockInstance<HostedWorkspaceBroker['acquire']>;

// 【補足】BOOT_ID_2 の契約で動く置き換えサーバー（Express + http.Server）を 127.0.0.1 の空きポートで起動する。
// instanceId を渡すとプール所属インスタンスとして振る舞い、suspensionOptions で一時停止関連のタイミングを調整できる。
// サーバーには harnessRegistration を付けてテストから参照できるようにし、listeners に登録して後で閉じる。
async function replacementApp(
  instanceId?: string,
  suspensionOptions?: {
    idleSuspendMs?: number;
    suspendRetryBaseMs?: number;
    suspendRetryCap?: number;
    coldOpenLimit?: number;
  },
) {
  const result = express();
  result.use(express.json());
  const contract = createHostedHarnessContract(
    `sha256:${'a'.repeat(64)}`,
    BOOT_ID_2,
    undefined,
    instanceId,
  );
  installHostedHarnessContractMiddleware(result, contract);
  const registration = registerHostedHarnessSessionRoutes(
    result,
    contract,
    state.root,
    {
      baseUrl: 'http://127.0.0.1:1',
      token: 'test',
    },
    suspensionOptions,
  );
  const listener = createServer(result);
  (
    listener as Server & { harnessRegistration?: typeof registration }
  ).harnessRegistration = registration;
  listeners.add(listener);
  await new Promise<void>((resolve) =>
    listener.listen(0, '127.0.0.1', resolve),
  );
  return listener;
}

// 【補足】置き換えサーバー向けの契約ヘッダー（プロトコルバージョン 1 と BOOT_ID_2）を付ける。
// `<T extends supertest.Test>` は上限付きジェネリクス（Java の <T extends Test> と同じ）で、メソッドチェーンの型を保つ。
function replacementHeaders<T extends supertest.Test>(request: T): T {
  return request
    .set('X-Qwen-Harness-Protocol-Version', '1')
    .set('X-Qwen-Harness-Boot-Id', BOOT_ID_2);
}

// 【補足】Session Store の接続設定に書き込み主体 ID（writerId）を付けたもの。引き継ぎ側が別の書き込み者として振る舞うため。
function storeFor(writerId: string) {
  return { ...store(), writerId };
}

const FILE_PROFILE = 'hosted-workspace-files/1';

// 【補足】パーキングさせる既定のツール呼び出し（a.txt への write_file）。
const CALL = {
  name: 'write_file',
  callId: 'call-1',
  args: { file_path: 'a.txt', content: 'x' },
  isClientInitiated: false,
  prompt_id: PROMPT_ID,
};

/**
 * Drives a Workspace turn to its parked await_runtime checkpoint: the Broker
 * execute hangs until the owner is "crashed" via cancel, leaving the turn
 * unsettled in the journal. With `runtimeBinding`, warm() returns the
 * Runtime binding production supplies, so the parked owner commits a real
 * hosted.cleanup obligation.
 *
 * 日本語
 * ワークスペースのターンを、パーキングされた await_runtime チェックポイントまで進める。Broker の execute は
 * 所有者が cancel によって「クラッシュ」させられるまで止まったままになり、ターンはジャーナル上で未決着のまま残る。
 * `runtimeBinding` を指定すると warm() が本番と同じ Runtime の束縛情報を返すので、パーキングされた所有者は
 * 実際の hosted.cleanup 義務をコミットする。
 * 【補足】手順:
 *   1. Broker モックを設定（execute は中断シグナル（AbortSignal）が来るまで解決しない Promise を返す）
 *   2. POST /session でセッション作成 → モデルモックがツール呼び出しを toolTurn.execute に渡すよう設定
 *   3. POST /session/:id/prompt でプロンプト投入（202）→ execute が呼ばれるまで待つ
 *   4. POST /cancel で中断（＝クラッシュ扱い）→ status が「実行中なし・回復ブロック中」になるまで待つ
 *   5. retainOwner でなければ DELETE でセッションを閉じる（所有者がいなくなった状態を作る）
 * brokerFailure を渡すと execute を 1 回だけその例外で失敗させ、cancel の代わりにする。
 */
async function parkToolTurn(
  retainOwnerOrCalls: boolean | Array<typeof CALL> = false,
  toolProfile = FILE_PROFILE,
  runtimeBinding = false,
  brokerFailure?: Error,
) {
  // Callers pass either a retainOwner flag or the parked call list.
  // 呼び出し側は、retainOwner フラグかパーキングさせる呼び出しの一覧のどちらかを渡す。
  // 【補足】`boolean | Array<typeof CALL>` のユニオン型を Array.isArray で判別している（型ガード）。
  const retainOwner = retainOwnerOrCalls === true;
  const calls = Array.isArray(retainOwnerOrCalls) ? retainOwnerOrCalls : [CALL];
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      if (runtimeBinding)
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
    },
  );
  spyOnAcquire().mockImplementation(async function (
    this: HostedWorkspaceBroker,
  ) {
    if (toolProfile === 'hosted-workspace-mcp/1')
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
  });
  if (calls.length === 1) {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '66666666-6666-4666-8666-666666666666',
    );
  } else {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare')
      .mockResolvedValueOnce('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
      .mockResolvedValue('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  }
  vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  const execute = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'execute')
    .mockImplementation((_id, _payload, signal) =>
      signal?.aborted
        ? Promise.reject(new Error('aborted'))
        : new Promise((_, reject) =>
            signal?.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            ),
          ),
    );
  if (brokerFailure) execute.mockRejectedValueOnce(brokerFailure);
  const server = await app(true);
  const created = await headers(supertest(server).post('/session')).send({
    sessionId: SESSION_ID,
    sessionScope: 'thread',
    managedSessionStore: store(),
    toolProfile,
    ...(toolProfile === 'hosted-workspace-mcp/1'
      ? {
          mcpServers: [
            {
              serverId: 'demo',
              serverRevision: 1,
              definitionDigest: 'a'.repeat(64),
            },
          ],
        }
      : {}),
  });
  expect(created.status).toBe(200);
  state.model.mockImplementationOnce(
    async ({ toolTurn, signal }) =>
      toolTurn!.execute(
        calls,
        calls.map((call) => ({
          functionCall: {
            id: call.callId,
            name: call.name,
            args: call.args,
          },
        })),
        'test-model',
        signal,
      ) as never,
  );
  const prompt = [{ type: 'text', text: 'write a.txt' }];
  const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
  const admitted = await headers(
    supertest(server).post(`/session/${SESSION_ID}/prompt`),
  )
    .set('X-Qwen-Client-Id', created.body.clientId as string)
    .send({ prompt, promptId: PROMPT_ID, payloadDigest });
  expect(admitted.status).toBe(202);
  await vi.waitFor(() => expect(execute).toHaveBeenCalled(), {
    timeout: settleTimeoutMs(),
  });
  if (!brokerFailure)
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`)).set(
      'X-Qwen-Client-Id',
      created.body.clientId as string,
    );
  await vi.waitFor(
    async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', created.body.clientId as string);
      expect(status.body.hasActivePrompt).toBe(false);
      expect(status.body.recoveryBlocked).toBe(true);
    },
    { timeout: settleTimeoutMs() },
  );
  if (!retainOwner) {
    const closed = await headers(
      supertest(server).delete(`/session/${SESSION_ID}`),
    );
    expect(closed.status).toBe(204);
  }
  // Only the parked owner's own acquires are behind us; a takeover's
  // acquire must be visible to the asserting test.
  // ここまでの acquire 呼び出しはパーキングされた所有者自身のものだけ。引き継ぎ側の acquire を検証側のテストが
  // 見分けられるよう、呼び出し記録をクリアする。
  acquireSpy.mockClear();
  return { server, clientId: created.body.clientId as string };
}

// 【補足】置き換えサーバーを起動し、POST /session/:id/load で同じセッションを読み込む。
// passive=false なら driveRuntimeRecovery（能動的に回復を駆動）、true なら passiveManagedRuntimeRecovery を指定する。
// 戻り値の loaded はレスポンスで、テストがステータスや本文を検証する。
async function loadReplacement(passive = false, toolProfile = FILE_PROFILE) {
  const server = await replacementApp();
  const loaded = await replacementHeaders(
    supertest(server).post(`/session/${SESSION_ID}/load`),
  ).send({
    managedSessionStore: storeFor(BOOT_ID_2),
    toolProfile,
    // Only the coordinator's takeover may drive or report a parked Turn.
    // パーキングされたターンを駆動・報告できるのは、コーディネーターによる引き継ぎだけ。
    // 【補足】`[式]: 値` は計算プロパティ名（computed property name）で、passive に応じてキー名を切り替えている。
    [passive ? 'passiveManagedRuntimeRecovery' : 'driveRuntimeRecovery']: true,
  });
  return { server, loaded };
}

// 【補足】Broker.acquire をスパイし、モジュール変数 acquireSpy に保持して返す。
// `export { acquireSpy }` は ESM のライブバインディング（live binding）なので、再代入後の値もインポート側から見える
// （Java の static フィールドの参照に近い）。
function spyOnAcquire() {
  acquireSpy = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
  return acquireSpy;
}

export {
  BOOT_ID_2,
  CALL,
  FILE_PROFILE,
  acquireSpy,
  loadReplacement,
  parkToolTurn,
  replacementApp,
  replacementHeaders,
  storeFor,
  useRuntimeTakeover,
  spyOnAcquire,
};

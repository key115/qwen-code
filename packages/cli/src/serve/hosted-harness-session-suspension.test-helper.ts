/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  headers,
  state,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { type Server } from 'node:http';
import supertest from 'supertest';
import { vi } from 'vitest';
import type { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import * as approvalContinuation from './hosted-approval-continuation.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

// 【補足】このファイルの役割: Hosted ハーネスセッションの「一時停止（suspension）／承認待ちでのパーキング（parking）」
// 系テストで共有するテスト補助。モデルがツール承認を要求して待機状態に入る（パーキングされる）ターンを、
// モデルモック（state.model）と Broker モックで再現する関数を提供する。
// 利用元: hosted-harness-session.approval-parking.test.ts、suspension.test.ts、wake-approval-parking.test.ts。
// 共通の土台（state・SESSION_ID・headers 等）は hosted-harness-session.test-helper.ts。

// 【補足】指定ミリ秒だけ待つ Promise（Java の Thread.sleep に相当するが、スレッドを止めずイベントループに制御を返す）。
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

// 【補足】指定クライアント ID としてセッション状態（GET /session/:id/status）を取得する supertest リクエストを作る。
// headers() は契約ヘッダー（プロトコルバージョンと Boot-Id）を付与する共通ヘルパー。
const statusOf = (server: Server, clientId: string) =>
  headers(supertest(server).get(`/session/${SESSION_ID}/status`)).set(
    'X-Qwen-Client-Id',
    clientId,
  );

// A write_file approval the model raises once; only a resumed Turn ends.
// モデルが一度だけ write_file の承認を要求するターンを模擬する。終了するのは再開されたターンだけ。
// 【補足】最初の呼び出しでは toolTurn.execute() に write_file 呼び出しを渡し、承認待ちでパーキングされることを期待する
// （execute から戻って処理が続いたら「予期せず続行した」として例外）。承認後の再開呼び出し
// （resumeFromToolResults あり）では 'resumed' を返してターンを完了させる。
// warm のモックは `function (this: HostedWorkspaceBroker)` で this を受け取り、runtime の束縛情報を設定する
// （アロー関数では this を受け取れないため通常の function 式を使っている）。
function mockApprovalTurn(promptId = PROMPT_ID): void {
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'activeHoldRuntimeSessionIds',
  ).mockResolvedValue([]);
  vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockImplementation(
    async () => randomUUID(),
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
    executionStatus: 'success',
    responseParts: [{ text: 'written' }],
  });
  state.model.mockImplementation(
    async ({ toolTurn, resumeFromToolResults, signal }) => {
      if (resumeFromToolResults)
        return { text: 'resumed', model: 'test-model' };
      const call = {
        name: 'write_file',
        callId: 'park-original-call',
        args: { file_path: 'notes.txt', content: 'hello' },
        isClientInitiated: false,
        prompt_id: promptId,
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
      throw new Error('The waiting Turn unexpectedly continued.');
    },
  );
}

// A public Shell approval the model raises once, with the Broker and output
// mocks each Shell lane needs to run it after the decision. `saved` observes
// the continuation the resume reads.
// モデルが一度だけ公開 Shell（run_shell_command）の承認を要求するターンを模擬する。決定後に各 Shell 経路が
// 実行に必要とする Broker と出力のモックも用意する。`saved` は、再開時に読まれる継続情報（continuation）を観測する。
// 【補足】引数:
//   - background: true なら `npm run dev` をバックグラウンド実行（出力キャプチャは detached）、false なら `touch notes.txt`
//   - shellLane: true なら v3 ではない従来の prepare/execute 経路でも Shell の結果（受領・acknowledge）を返すよう設定
//   - promptId: ターン ID
// 実ストア（LocalManagedSessionResourceStore）に stdout/stderr が空のツール結果マニフェストを公開し、
// それを executeV3 の応答エンベロープに含める。戻り値は各スパイで、テスト側で呼び出し回数や引数を検証する。
async function mockPublicShellApproval(
  background = false,
  shellLane = false,
  promptId = PROMPT_ID,
) {
  mockApprovalTurn(promptId);
  const prepareV3 = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'prepareV3')
    .mockResolvedValue({
      executionCallId: 'shell-execution',
      runtimeBindingId: 'binding',
      bindingGeneration: '1',
    });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  const manifest = await resources.publish(
    'managed-tool-result-manifest',
    Buffer.from(
      JSON.stringify({
        toolResult: 'managed-tool-result/1',
        type: 'manifest',
        tenantId: 'tenant',
        sessionId: SESSION_ID,
        turnId: promptId,
        executionCallId: 'shell-execution',
        callId: 'park-shell-call',
        invocationDigest: 'digest',
        bindingGeneration: '1',
        captureId: randomUUID(),
        revision: 1,
        executionStatus: 'success',
        exitCode: 0,
        signal: null,
        captureScope: 'process_pipes',
        capturePolicy: 'complete_required',
        captureStatus: 'complete',
        captureReason: null,
        upstreamTruncated: false,
        contents: ['stdout', 'stderr'].map((streamId) => ({
          streamId,
          role: streamId,
          mimeType: 'application/octet-stream',
          state: 'sealed',
          byteLength: 0,
          digest: createHash('sha256').update('').digest('hex'),
          missingRanges: [],
          body: { pages: [] },
        })),
      }),
    ),
  );
  const envelope = {
    executionStatus: 'success' as const,
    responseParts: [{ text: 'touched' }],
    capture: background
      ? {
          manifest: null,
          captureStatus: 'detached' as const,
          captureReason: null,
          previewTruncated: false,
          deliveryStatus: 'pending' as const,
        }
      : {
          manifest,
          captureStatus: 'complete' as const,
          captureReason: null,
          previewTruncated: false,
          deliveryStatus: 'pending' as const,
        },
  };
  const executeV3 = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'executeV3')
    .mockResolvedValue(envelope);
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'acknowledgeV3',
  ).mockResolvedValue();
  const prepare = vi.mocked(HostedWorkspaceBroker.prototype.prepare);
  const execute = vi.mocked(HostedWorkspaceBroker.prototype.execute);
  if (shellLane) {
    prepare.mockResolvedValue('shell-execution');
    execute.mockResolvedValue(envelope as never);
    const outcomeRef = await resources.publish(
      'managed-tool-outcome',
      Buffer.from('{}'),
    );
    vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockResolvedValue({
      executionCallId: 'shell-execution',
      manifest,
      deliveryStatus: 'committed',
      historyRevision: 1,
      outcomeRef,
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledge',
    ).mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
  }
  // 【補足】出力公開（publication）サービスへの HTTP リクエストのモック。ルートごとに、
  // /grants → OPEN 状態、.../finished → 実行結果のエンベロープ、.../admissions/prepare → 本文をストアへ公開した参照、
  // を返し、想定外のルートは例外にしてテストを失敗させる。
  state.publicationRequest.mockImplementation(
    async (
      resourceStore: LocalManagedSessionResourceStore,
      route: string,
      body: unknown,
    ) => {
      if (route === '/grants') return { state: 'OPEN' };
      if (route.endsWith('/finished')) return { result: envelope };
      if (route.endsWith('/admissions/prepare'))
        return resourceStore.publish(
          'managed-tool-outcome',
          Buffer.from(JSON.stringify(body)),
        );
      throw new Error('Unexpected publication route ' + route);
    },
  );
  state.model.mockImplementation(
    async ({ toolTurn, resumeFromToolResults, signal }) => {
      if (resumeFromToolResults)
        return { text: 'resumed', model: 'test-model' };
      const call = {
        name: 'run_shell_command',
        callId: 'park-shell-call',
        args: background
          ? { command: 'npm run dev', is_background: true }
          : { command: 'touch notes.txt' },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      // The production model pins this route before every public-children
      // request; the saved plan is readable as public Shell only with it.
      // 本番のモデル処理は、公開子エージェント向けの各リクエストの前にこのルートを固定する。保存された計画は、
      // このルートがある場合にだけ公開 Shell として読める。
      toolTurn!.setChildModelRoute!('test-model', {
        authType: 'openai',
        endpointDigest: 'a'.repeat(64),
        providerPin: 'b'.repeat(64),
      });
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
      throw new Error('The waiting Turn unexpectedly continued.');
    },
  );
  // A background Shell registers its output publisher before it asks.
  // バックグラウンド Shell は、承認を求める前に出力の公開者（publisher）を登録する。
  if (background)
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
  const saved = vi.spyOn(
    approvalContinuation,
    'findHostedApprovalContinuation',
  );
  return { prepareV3, executeV3, prepare, execute, saved };
}

// 【補足】テスト用サーバーに付けられたハーネス登録オブジェクトから、一時停止の統計（suspensionStats）を取得する。
// `Server & {...}` は交差型によるキャストで、テスト補助がサーバーに追加したプロパティへ型安全にアクセスするため。
const statsOf = (server: Server) =>
  (
    server as Server & {
      harnessRegistration: ReturnType<
        typeof registerHostedHarnessSessionRoutes
      >;
    }
  ).harnessRegistration.suspensionStats();

export { mockApprovalTurn, mockPublicShellApproval, sleep, statsOf, statusOf };

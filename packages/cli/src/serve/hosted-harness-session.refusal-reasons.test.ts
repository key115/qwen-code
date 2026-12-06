/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスセッションが要求を拒否するとき、HTTP 応答の code に加えて
// 「なぜ拒否したか」を表す reason（例: restore_blocked / turn_unsettled / activation_inactive /
// mcp_operations_pending / writes_stopped）を正しく名付けて返すことを検証するテスト。
// reason が無いと、呼び出し側（コントロールプレーン）は 409 hosted_turn_recovery_required を見ても
// 「待てば直るのか、リカバリー操作が必要なのか」を区別できず、運用ログからも原因が追えない。
// 最後のテストでは、デーモンのアクセスログ（server/access-log.ts）にも code / reason が記録されることを確認する。
// 共通の土台（app / mcpApp / hookApp / state 等）は hosted-harness-session.test-helper.ts。
import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookApp,
  mcpApp,
  parkBlockedTextTurn,
  settleTimeoutMs,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalJsonlManagedSessionJournalHandle } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  createHostedHarnessContract,
  installHostedHarnessContractMiddleware,
} from './hosted-harness-contract.js';
import { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import { installAccessLogMiddleware } from './server/access-log.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import * as stdio from '../utils/stdioHelpers.js';

describe('Hosted Harness refusal reasons', () => {
  // 【補足】各テストの前に、ディスパッチゲートのリセット・一時ディレクトリの作成・モデルモックの初期化
  // （常に 'hello back' を返す）・書き込み可能チェックの成功化・ファイル履歴の空応答化を行う。
  // 他のテストファイルと違い共通セットアップ関数を使わず、ここで個別に用意している。
  beforeEach(async () => {
    resetManagedRuntimeDispatchGatesForTest();
    state.root = await mkdtemp(path.join(tmpdir(), 'hosted-harness-test-'));
    state.model.mockReset();
    state.model.mockImplementation(async () => ({
      text: 'hello back',
      model: 'test-model',
    }));
    state.toolResults = null;
    state.assertWritable.mockReset();
    state.assertWritable.mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
      ownerSessionId: SESSION_ID,
      snapshots: [],
      files: {},
    });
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

  // 【補足】files プロファイルのセッションを作成してすぐ削除し、コールドロード用のジャーナルだけを残すヘルパー。
  async function createAndDetach() {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  }

  // The lifecycle protocol is why a Shell Session cannot be retired by
  // default, so the refusal has to name itself instead of reading like a
  // missing guard: protocol 1 commits one effects phase and stays with the
  // files profile, protocol 2 only admits the profiles the Harness contract
  // lists.
  //
  // 日本語
  // Shell セッションを既定では退役（retire）できない理由はライフサイクルプロトコルにある。だから拒否応答は
  // 単なるガード漏れのように見えるのではなく、自らの理由を名乗る必要がある: プロトコル 1 は 1 回の副作用フェーズを
  // コミットし files プロファイルに留まる。プロトコル 2 はハーネス契約が列挙するプロファイルしか受け付けない。
  // 【補足】どちらの組み合わせ違いも 409 hosted_lifecycle_profile_unavailable という専用コードで返ることを確認する。
  it('names a lifecycle protocol the Session profile is not admitted for', async () => {
    const server = await app(true);
    const load = (toolProfile: string, lifecycleProtocolVersion: 1 | 2) =>
      headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
        managedSessionStore: store(),
        toolProfile,
        lifecycleProtocolVersion,
        lifecycleAuthority: {
          operationId: `lifecycle-${lifecycleProtocolVersion}`,
          claimGeneration: 1,
        },
      });
    // files/1 is a real profile, but the contract admits only shell/1 and
    // mcp/1 for protocol 2.
    // files/1 は実在するプロファイルだが、契約はプロトコル 2 には shell/1 と mcp/1 しか認めない。
    const v2 = await load('hosted-workspace-files/1', 2);
    expect(v2.status).toBe(409);
    expect(v2.body.code).toBe('hosted_lifecycle_profile_unavailable');
    // shell/1 is a lifecycle-v2 profile, but protocol 1 stays with files/1.
    // shell/1 はライフサイクル v2 用のプロファイルだが、プロトコル 1 は files/1 に留まる。
    const v1 = await load('hosted-workspace-shell/1', 1);
    expect(v1.status).toBe(409);
    expect(v1.body.code).toBe('hosted_lifecycle_profile_unavailable');
  });

  // 【補足】コールドロード時、復元バンドル（restore bundle: ジャーナルから状態を復元するための情報）が
  // blocked なら、409 hosted_turn_recovery_required + reason restore_blocked を返し、
  // stderr にも basis と through（どこまでのシーケンスか）を含むログを出すことを確認する。
  it('names a blocked restore bundle on a cold load', async () => {
    await createAndDetach();
    // A blocked bundle without a basis must carry both refs null
    // (assertManagedSessionRestoreBundle); throughSequence is always set.
    // 基準（basis）を持たない blocked バンドルは、両方の ref が null でなければならない
    // （assertManagedSessionRestoreBundle の検証）。throughSequence は常に設定される。
    // 【補足】as never は型検査を黙らせるための強制キャスト。テスト用の部分的なオブジェクトを渡すために使う。
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'restoreBundle',
    ).mockResolvedValue({
      recoveryStatus: 'blocked',
      restoreBasis: null,
      checkpointRef: null,
      restoreProofRef: null,
      throughSequence: 41,
    } as never);
    const log = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(409);
    expect(loaded.body.code).toBe('hosted_turn_recovery_required');
    expect(loaded.body.reason).toBe('restore_blocked');
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        'load refused (restore_blocked): basis=null through=41',
      ),
    );
    log.mockRestore();
  });

  // 【補足】ジャーナルへの追記の確認応答（ack）が失われたが、実際には書き込めていた（landed）場合、
  // ターンは正常に完了し、recoveryBlocked にならないことを確認する。
  // state.appendFault は test-helper が用意した「追記に障害を注入するフック」。1 回目だけ、実際に append した後で
  // ManagedSessionAppendUnsettledError を投げ、settleAppend（結果照会）は 'landed' を返すようにしている。
  it('finishes a turn whose lost journal acknowledgement then settles', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    let resumed = false;
    state.appendFault = async (journal, records, append) => {
      if (resumed) return false;
      resumed = true;
      // 【補足】ジャーナルハンドルの型に settleAppend を一時的に足したインターセクション型（&）でキャストし、差し替えている。
      (
        journal as LocalJsonlManagedSessionJournalHandle & {
          settleAppend?: () => Promise<'landed' | 'absent'>;
        }
      ).settleAppend = async () => 'landed';
      await append(records);
      throw new ManagedSessionAppendUnsettledError(new Error('ack lost'));
    };
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(resumed).toBe(true);
        expect(status.body.recoveryBlocked).toBe(false);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
  });

  // 【補足】追記が「フェンスされた」（ManagedSessionJournalFencedError: 別の書き手にジャーナルの先頭を奪われた）
  // 場合は、結果が確定的に書けないので、ターンを recoveryBlocked で止めることを確認する。
  // 1 回目の書き込みは通し、2 回目以降でフェンスエラーを投げる。
  it('blocks a turn whose journal append is fenced', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    let writes = 0;
    state.appendFault = async () => {
      writes += 1;
      if (writes < 2) return false;
      throw new ManagedSessionJournalFencedError('head moved');
    };
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
  });

  // 【補足】未決着のターンが残ったまま（parkBlockedTextTurn で用意）のセッションを、リカバリーフラグ無しで
  // コールドロードすると、reason turn_unsettled で拒否されることを確認する。
  it('names an unsettled turn on a bare cold load', async () => {
    await parkBlockedTextTurn(true);
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(409);
    expect(loaded.body.code).toBe('hosted_turn_recovery_required');
    expect(loaded.body.reason).toBe('turn_unsettled');
  });

  // 【補足】ファイル巻き戻し（undo / rewind）の途中でワーカーが落ちた場合、未完了の undo マーカーが残り、
  // 次のコールドロードが reason undo_unsettled で拒否されることを確認する。
  // 手順: write_file ツールを 1 回実行するターンを完了 → rewind 時に Broker が失敗（worker gone）して 503 →
  // detach → 別サーバーで load → 409 hosted_file_history_recovery_required / undo_unsettled。
  it('names an unsettled undo on a cold load', async () => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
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
    } as never);
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledge',
    ).mockResolvedValue();
    const historyState = {
      ownerSessionId: SESSION_ID,
      snapshots: [
        {
          promptId: PROMPT_ID,
          timestamp: '2026-09-30T00:00:00.000Z',
          trackedFileBackups: {
            'notes.txt': {
              backupFileName: null,
              version: 1,
              backupTime: '2026-09-30T00:00:00.000Z',
            },
          },
        },
      ],
      files: {
        'notes.txt': { digest: `sha256:${'a'.repeat(64)}`, mode: 0o644 },
      },
    };
    const control = vi
      .mocked(HostedWorkspaceBroker.prototype.fileHistory)
      .mockResolvedValue(historyState);
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'write_file',
        callId: 'write',
        args: { file_path: 'notes.txt', content: 'hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      return toolTurn!.execute(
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
        'model',
        signal,
      ) as never;
    });
    const prompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // The worker dies mid-undo: the marker must stay so the next load still
    // refuses to settle a Shell the history never finished.
    // ワーカーが undo の途中で落ちる: 履歴の処理が完了しなかった Shell を次の load でも決着させないよう、
    // マーカーは残っていなければならない。
    control.mockImplementation(async (operation) =>
      operation.action === 'rewind'
        ? Promise.reject(new Error('worker gone'))
        : historyState,
    );
    const undo = await headers(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ requestId: randomUUID(), promptId: PROMPT_ID });
    expect(undo.status).toBe(503);
    expect(undo.body.code).toBe('hosted_file_history_recovery_required');
    expect(undo.body.reason).toBe('turn_blocked');
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .send({});
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(409);
    expect(loaded.body.code).toBe('hosted_file_history_recovery_required');
    expect(loaded.body.reason).toBe('undo_unsettled');
  });

  // 【補足】セッションのアクティベーション（このワーカーが書き手である期間）が draining（明け渡し中）のとき、
  // プロンプトは reason activation_inactive で拒否されることを確認する。currentActivation ゲッターをスパイで偽装する。
  it('names an inactive activation on a prompt refusal', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'currentActivation',
      'get',
    ).mockReturnValue({ activationId: 'a', phase: 'draining' } as never);
    const prompt = [{ type: 'text', text: 'hello' }];
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('activation_inactive');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】未決着の MCP 操作が残っているとき、プロンプトは reason mcp_operations_pending で拒否される。
  it('names pending MCP operations on a prompt refusal', async () => {
    const { server, authorize } = await mcpApp();
    const pending = vi
      .spyOn(HostedMcpSession.prototype, 'hasPendingOperations')
      .mockReturnValue(true);
    const prompt = [{ type: 'text', text: 'hello' }];
    const refused = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    ).send({
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('mcp_operations_pending');
    pending.mockRestore();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  // 【補足】同じ条件で、MCP 操作ゲート（/mcp/operations）も reason mcp_operations_pending を返す。
  it('names pending MCP operations on the operations gate', async () => {
    const { server, authorize } = await mcpApp();
    const pending = vi
      .spyOn(HostedMcpSession.prototype, 'hasPendingOperations')
      .mockReturnValue(true);
    const refused = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/mcp/operations`),
    ).send({
      operationId: randomUUID(),
      serverId: 'demo',
      request: { kind: 'resource_read', uri: 'memory://note' },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('mcp_operations_pending');
    pending.mockRestore();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  // 【補足】未決着のフック（Hook）操作があるときは、プロンプトとファイル巻き戻しの両方が
  // reason hook_operations_pending で拒否される。
  it('names pending Hook operations on prompt and rewind refusals', async () => {
    const { server, authorize } = await hookApp();
    const pending = vi
      .spyOn(HostedHookSession.prototype, 'hasPendingOperations', 'get')
      .mockReturnValue(true);
    const prompt = [{ type: 'text', text: 'hello' }];
    const refused = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    ).send({
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_turn_recovery_required');
    expect(refused.body.reason).toBe('hook_operations_pending');
    const rewound = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    ).send({ requestId: randomUUID(), promptId: PROMPT_ID });
    expect(rewound.status).toBe(409);
    expect(rewound.body.code).toBe('hosted_turn_recovery_required');
    expect(rewound.body.reason).toBe('hook_operations_pending');
    pending.mockRestore();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  // 【補足】一方、フックの実行が進行中（busy）なだけの場合は、別コード hosted_hook_operation_active を返し、
  // reason は付けない（リカバリー不要で、待てば解消する状態のため）。
  it('leaves reason off the Hook busy code on a rewind refusal', async () => {
    const { server, authorize } = await hookApp();
    vi.spyOn(
      HostedHookSession.prototype,
      'hasUnsettledExecutions',
      'get',
    ).mockReturnValue(true);
    const rewound = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/files/rewind`),
    ).send({ requestId: randomUUID(), promptId: PROMPT_ID });
    expect(rewound.status).toBe(409);
    expect(rewound.body.code).toBe('hosted_hook_operation_active');
    expect('reason' in (rewound.body as object)).toBe(false);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】拒否の分岐（code / reason）がデーモンのアクセスログにも記録されることを確認する。
  // app() ヘルパーを使わず、express アプリにアクセスログ・ハーネス契約ミドルウェア・セッションルートを
  // 実際の順序で組み立て、ロガーをモックにして warn の呼び出し内容を検証する。確認するのは次の 3 種類:
  // 1. ルート自体の 409（workspace_not_writable）
  // 2. 契約ミドルウェアによる拒否（ブート ID 不一致 = hosted_harness_generation_mismatch）
  // 3. リカバリーの引き継ぎ拒否（hosted_turn_recovery_declined / checkpoint_blocked）
  it('records the refusal branch in the daemon access log', async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      raw: vi.fn(),
      setPort: vi.fn(),
      getLogPath: () => '',
      getDaemonId: () => 'daemon:test',
      getStatus: () => ({
        runId: '0'.repeat(32),
        mode: 'stderr-only' as const,
        health: 'ok' as const,
        issues: [],
        droppedRecords: 0,
        droppedBytes: 0,
      }),
      flush: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    // 【補足】ミドルウェアは登録順に実行される。アクセスログを最初に入れることで、後段のどこで拒否されても記録できる。
    const result = express();
    installAccessLogMiddleware(result, logger);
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
    const created = await headers(supertest(result).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    await headers(supertest(result).delete(`/session/${SESSION_ID}`));
    state.assertWritable.mockRejectedValueOnce(new Error('writer lost'));
    const refused = await headers(
      supertest(result).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('workspace_not_writable');
    expect(logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({
        status: 409,
        code: 'hosted_turn_recovery_required',
        reason: 'workspace_not_writable',
      }),
    );
    // The contract middleware's rejections ride the same locals (R1-21):
    // a generation skew is tagged with its code just like a route 409.
    //
    // 日本語
    // 契約ミドルウェアによる拒否も同じ locals（res.locals）を通る（R1-21）: 世代の食い違い（generation skew）は
    // ルートの 409 と同様にそのコードでタグ付けされる。
    const mismatched = await supertest(result)
      .post(`/session/${SESSION_ID}/load`)
      .set('X-Qwen-Harness-Protocol-Version', '1')
      .set('X-Qwen-Harness-Boot-Id', '99999999-9999-4999-8999-999999999999')
      .send({ managedSessionStore: store() });
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.code).toBe('hosted_harness_generation_mismatch');
    expect(logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({
        status: 409,
        code: 'hosted_harness_generation_mismatch',
      }),
    );
    // Declined takeovers stamp the locals too (R3-1): the body reason rides
    // through to the access log instead of vanishing between the body and it.
    //
    // 日本語
    // 引き継ぎ（takeover）の拒否も locals にスタンプする（R3-1）: 応答本文の reason が本文とログの間で消えずに、
    // アクセスログまで届く。
    const DECLINE_SESSION = '55555555-5555-4555-8555-555555555555';
    const declineCreated = await headers(
      supertest(result).post('/session'),
    ).send({
      sessionId: DECLINE_SESSION,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(declineCreated.status).toBe(200);
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('store gone')),
    );
    const declinePrompt = [{ type: 'text', text: 'hello' }];
    await headers(supertest(result).post(`/session/${DECLINE_SESSION}/prompt`))
      .set('X-Qwen-Client-Id', declineCreated.body.clientId as string)
      .send({
        prompt: declinePrompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(declinePrompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(result).get(`/session/${DECLINE_SESSION}/status`),
        ).set('X-Qwen-Client-Id', declineCreated.body.clientId as string);
        expect(status.body.recoveryBlocked).toBe(true);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(
      supertest(result).delete(`/session/${DECLINE_SESSION}`),
    ).expect(204);
    // R3-1's stamp needs a shape that still declines: a durably blocked
    // checkpoint verdict keeps its typed terminal (`checkpoint_blocked`)
    // where the journal-only park above now settles (#13847).
    //
    // 日本語
    // R3-1 のスタンプを確認するには、依然として拒否される形が必要: 永続的に blocked なチェックポイント判定は
    // 型付きの終端理由（`checkpoint_blocked`）を保つ。一方、上のジャーナルのみのパーク（park）は現在では決着する（#13847）。
    // 【補足】harnessRunAuthorization（リカバリー実行の可否判定）をスパイで blocked にして、拒否を再現している。
    const blockedVerdict = {
      status: 'blocked',
      reason: 'opaque_state',
    };
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockResolvedValue(blockedVerdict as never);
    const declined = await headers(
      supertest(result).post(`/session/${DECLINE_SESSION}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
      driveRuntimeRecovery: true,
    });
    expect(declined.status).toBe(409);
    expect(declined.body.code).toBe('hosted_turn_recovery_declined');
    expect(declined.body.reason).toBe('checkpoint_blocked');
    expect(logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({
        status: 409,
        code: 'hosted_turn_recovery_declined',
        reason: 'checkpoint_blocked',
      }),
    );
  });
});

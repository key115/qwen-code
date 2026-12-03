/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-runtime-recovery.ts（ホスト型ハーネスの「駐車（park）された
// ターン」の回復・決着処理）のユニットテスト。所有者（デーモンのワーカー）が死んだ後に、別ワーカーが
// ジャーナル（永続化されたイベント列とチェックポイント）と Runtime Broker の証拠だけを根拠に、
// ターンを「回復（recovered）/ 拒否（declined）/ 対象外（inapplicable）/ 再試行可能な throw」の
// どれで扱うかを検証する。
// 構成: 前半は recoverHostedRuntimeTurn（引き継ぎ＝takeover 時の読み込み）、中盤は
// settleInterruptedTurnRuntime（中断ターンの後始末、wake-scheduler.ts から呼ばれる）と
// stopParkedRuntimeExecutions / settleParkedTurnCancelled（取り消し）、後半は passive 読み込み時の
// ランタイムセッション取得（acquire）/返却（release）の責任分担を検証する。
// テストの基本形:
//   1. open('boot-1', true) で一時ディレクトリにローカル実装のジャーナル/リソースストアを作る。
//   2. parkAt*() ヘルパーで「ツール実行待ちのまま所有者が死んだ」状態を作り、session.close() する。
//   3. open('boot-2', false) で別ワーカーとして同じセッションを開き直し、回復関数を呼ぶ。
//   4. HostedWorkspaceBroker.prototype のメソッドを vi.spyOn でモックし、ランタイム側の応答を差し替える。
// 「passive」は取り消し（cancel）側の読み込み＝読むだけで何も実行・ジャーナル記録しないモード、
// passive: false は継続（continuation）側の読み込み＝必要なら再ディスパッチする駆動モードを指す。
// 【補足】Java との違い: vi.spyOn(Class.prototype, 'method') はそのクラスの全インスタンスの
// メソッドを差し替える（Mockito の spy をクラス単位で掛けるイメージ）。afterEach の
// vi.restoreAllMocks() で元に戻す。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import {
  stopParkedRuntimeExecutions,
  settleParkedTurnCancelled,
  answerCommittedTurnCalls,
  answerResumedTurnCalls,
  recoverHostedRuntimeTurn,
  HostedRecoveryQuiescingError,
  RecoveryDeclined,
  settleInterruptedTurnRuntime,
  type HostedRecoveryTurn,
  type HostedRuntimeRecoveryOutcome,
} from './hosted-runtime-recovery.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedTeamSession } from './hosted-team-session.js';
import {
  commitHostedFileHistory,
  readHostedFileHistory,
} from './hosted-file-history.js';
import { HARNESS_MODEL_START_PHASES } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
  type HostedBrokerExecutionState,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { hostedPromptKey } from './hosted-member-chain.js';
import { sessionCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';
const EXECUTION_ID = 'exec-1';
const DIGEST = 'a'.repeat(64);

// 【補足】回復結果（kind で判別するユニオン型）が 'recovered' であることを表明し、中身の turn を取り出す
// テスト用ヘルパー。declined なら理由をメッセージに含めて throw し、失敗原因を読みやすくする。
// TypeScript では if で kind を判定した後の outcome は自動的に 'recovered' 型へ絞り込まれる
// （型の絞り込み＝narrowing）ので、outcome.turn に安全にアクセスできる。
function mustRecover(
  outcome: HostedRuntimeRecoveryOutcome,
): HostedRecoveryTurn {
  if (outcome.kind !== 'recovered')
    throw new Error(
      `expected a recovery, got ${outcome.kind} (${outcome.kind === 'declined' ? outcome.reason : ''})`,
    );
  return outcome.turn;
}

describe('recoverHostedRuntimeTurn', () => {
  let root: string;

  // 【補足】各テストの前にプロセス内の実行ゲート（同一セッションの二重実行を防ぐグローバル状態）を
  // リセットし、テストごとに独立した一時ディレクトリを作る。後始末でモックを戻しディレクトリを消す。
  beforeEach(async () => {
    resetManagedRuntimeDispatchGatesForTest();
    root = await mkdtemp(path.join(tmpdir(), 'hosted-recovery-test-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】テスト用のセッションを開くヘルパー。workerId はセッションを開くワーカー（所有者）の識別子で、
  // 'boot-1' が死んだ元の所有者、'boot-2' が引き継ぐ側を模す。create=true のときは定義・ルートの
  // スナップショットを発行して新規作成（requireNew）し、false のときは既存セッションを開き直す。
  // toolProfile はセッション定義のツールプロファイル（例: glob は 'hosted-workspace-files/2' でのみ使える）。
  // ストアはすべてローカルファイル実装（JSONL ジャーナル等）なので外部サービスは不要。
  async function open(
    workerId: string,
    create: boolean,
    toolProfile = 'hosted-workspace-files/1',
  ) {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resourceStore = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const refs = create
      ? {
          definitionRef: await resourceStore.publish(
            'managed-definition',
            Buffer.from(
              JSON.stringify({
                engine: 'managed',
                sessionId: SESSION_ID,
                toolProfile,
              }),
            ),
          ),
          rootSnapshotRef: await resourceStore.publish(
            'managed-root',
            Buffer.from(JSON.stringify({ cwd: root })),
          ),
          createdBy: 'hosted-harness',
        }
      : undefined;
    return openManagedSession({
      runtimeBaseDir: root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey,
      cwd: root,
      version: 'hosted-harness/1',
      workerId,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore,
      ...(refs ? { create: refs, requireNew: true } : {}),
    });
  }

  it.each([
    'context_remember',
    'context_forget',
    'context_get',
    'context_search',
  ])(
    'preserves an unconfirmed personal memory outcome during generic recovery: %s',
    // 【補足】個人メモリー系ツール（context_*）の functionCall に結果が無いまま再開した場合、
    // answerResumedTurnCalls が「結果不明」の functionResponse を 1 回だけ補うことを検証する。
    // - 1 回目は 1 件補い、2 回目は 0 件（冪等＝同じ呼び出しに二重に答えない）。
    // - 書き込み系（remember/forget）は status 'unknown'（実行されたかもしれない）、
    //   読み取り系（get/search）は 'unavailable'。
    // - エラー文に「自動で再試行するな」を含み、「実行されなかった（never ran）」とは断言しない。
    //   実行済みかもしれないメモリー書き込みをモデルが重ねて実行するのを防ぐため。
    async (name) => {
      const session = await open('boot-1', true);
      try {
        await createManagedHarnessHandle(session).ensureRunnable();
        await session.sink.write({
          uuid: 'memory-batch',
          parentUuid: null,
          sessionId: SESSION_ID,
          timestamp: new Date().toISOString(),
          type: 'assistant',
          cwd: root,
          version: 'hosted-harness/1',
          daemonPromptId: PROMPT_ID,
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'memory-call', name, args: {} } }],
          },
        });
        const input = {
          session,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
        };
        expect(await answerResumedTurnCalls(input)).toBe(1);
        expect(await answerResumedTurnCalls(input)).toBe(0);
        const results = (await session.sink.project()).filter(
          (entry) => entry.type === 'tool_result',
        );
        expect(results).toHaveLength(1);
        const response =
          results[0].message?.parts?.[0].functionResponse?.response;
        expect(response?.['executionStatus']).toBe('unknown');
        expect(response?.['status']).toBe(
          ['context_remember', 'context_forget'].includes(name)
            ? 'unknown'
            : 'unavailable',
        );
        expect(String(response?.['error'])).toContain(
          'do not automatically retry',
        );
        expect(String(response?.['error'])).not.toContain('never ran');
      } finally {
        await session.close();
      }
    },
  );

  /** Drives a fresh session to a parked await_runtime checkpoint. （新しいセッションを、await_runtime チェックポイントで駐車した状態まで進める） */
  // 【補足】回復テストの前提状態を作る中心的なヘルパー。手順:
  //   1. submitInput でユーザー入力（ターン PROMPT_ID）をジャーナルに登録し、ハーネスを実行可能にする。
  //   2. 実行ごとに tool.intent イベント（ツール名・引数の永続参照 argsRef）を記録する
  //      （withIntent=false なら記録しない＝引数が復元できない状態を作る）。
  //   3. commitAwaitRuntimeBatch で「ランタイム実行の結果待ち（await_runtime）」チェックポイントを確定する。
  //   4. オプションで、結果を先にジャーナルへ書く（preJournalResult）・閉じる前に決着させる（settleBeforeClose）。
  //   5. session.close() で所有者が死んだことを模す。
  // 引数: toolName は駐車中のツール名、extraExecutionId は 2 件目の実行 ID（複数実行のバッチ用）、
  // runtimeSessionId は実行が属するランタイムセッション ID、readFileInput は read_file 用の入力。
  async function parkAtAwaitRuntime(
    toolName = 'write_file',
    preJournalResult = false,
    settleBeforeClose = false,
    withIntent = true,
    extraExecutionId?: string,
    runtimeSessionId = PROMPT_ID,
    readFileInput?: { file_path: string; pages?: string },
  ): Promise<ManagedSession> {
    const session = await open(
      'boot-1',
      true,
      toolName === 'glob'
        ? 'hosted-workspace-files/2'
        : 'hosted-workspace-files/1',
    );
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'write a file' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const definitionRef = await session.resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify({ name: toolName })),
    );
    const activation = session.activation;
    const executionIds = [
      EXECUTION_ID,
      ...(extraExecutionId ? [extraExecutionId] : []),
    ];
    const intentRefs = new Map();
    for (const [ordinal, executionId] of executionIds.entries()) {
      const input = Buffer.from(
        JSON.stringify({
          harnessSessionId: SESSION_ID,
          runtimeSessionId,
          payloadJson: JSON.stringify({
            toolName,
            input:
              toolName === 'glob'
                ? { pattern: '**/*.ts' }
                : toolName === 'read_file'
                  ? (readFileInput ?? {
                      file_path: `${ordinal}.pdf`,
                      pages: '1-3',
                    })
                  : { file_path: `${ordinal}.txt`, content: 'x' },
          }),
        }),
      );
      const route = await session.resources.publish(
        'managed-tool-input',
        input,
      );
      intentRefs.set(executionId, route);
      if (withIntent)
        await authority.appendExecutionEvent(
          {
            operation: 'toolIntent',
            commandId: `tool-intent:${executionId}`,
            sessionKey: authority.sessionHeader.sessionKey,
            contentDigest: route.digest,
          },
          (sequence) => ({
            v: 1,
            sequence,
            eventId: `tool-intent:${executionId}`,
            sessionKey: authority.sessionHeader.sessionKey,
            kind: 'tool.intent',
            occurredAt: Date.now(),
            subject: {
              type: 'activation',
              scopeId: activation.activationId,
              ...activation,
            },
            payload: {
              executionCallId: executionId,
              batchId: 'batch-1',
              ordinal,
              toolDefinitionRef: definitionRef,
              argsRef: route,
              outcomeSource: 'runtime',
            },
          }),
          { class: 'harness', activation },
        );
    }
    await harness.commitAwaitRuntimeBatch(
      executionIds.map((executionId, ordinal) => ({
        functionCallId: ordinal === 0 ? 'call-1' : `call-${ordinal + 1}`,
        toolName,
        executionCallId: executionId,
        invocationBindingId: executionId,
        capabilityVersion: 'workspace-capability/1',
        policyVersion: 'preapproved-workspace-tools/1',
        mediaVersion: null,
        modelMessageId: 'message-1',
        partIndex: ordinal,
        ordinal,
        inputDigest: DIGEST,
        progressCursor: null,
        attemptId: 'attempt-1',
        routeRef: intentRefs.get(executionId),
      })),
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
    );
    if (preJournalResult) {
      await session.sink.write({
        uuid: 'result-1',
        parentUuid: 'message-1',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: toolName,
                response: { executionStatus: 'success' },
              },
            },
          ],
        },
      });
    }
    if (settleBeforeClose) {
      // The parked turn's executions all settled before the owner died.
      // 駐車中ターンの実行は、所有者が死ぬ前にすべて決着していた。
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from(
          JSON.stringify({
            executionCallId: EXECUTION_ID,
            functionResponse: {
              id: 'call-1',
              name: toolName,
              response: { executionStatus: 'success' },
            },
          }),
        ),
      );
      await harness.resolveAwaitRuntime(EXECUTION_ID, outcomeRef);
    }
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  /** Drives a fresh session to a parked await_agent checkpoint (#13708). （新しいセッションを、await_agent＝子エージェント待ちのチェックポイントで駐車させる） */
  // 【補足】HostedChildAgentSession.admit で子エージェントの実行（childRunId 'prompt:call-1'）を登録し、
  // commitAwaitAgent で親ターンがその完了を待つチェックポイントを確定する。consume=true なら
  // resolveAwaitAgent で子の結果を消費済み（＝待ちは実質完了）にしてから閉じる。
  async function parkAtAwaitAgent(consume = false): Promise<ManagedSession> {
    const session = await open('boot-1', true, 'hosted-workspace-files/1');
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'review the diff' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const children = new HostedChildAgentSession(
      { authority, resources: session.resources },
      authority.sessionHeader.sessionKey,
    );
    const launched = await children.admit({
      childRunId: 'prompt:call-1',
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion: 'tool',
      description: 'audit the diff',
      prompt: 'review the change',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-files/1',
        definitionRevision: 1,
        definitionDigest: authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: 'prompt:call-1',
    });
    await harness.commitAwaitAgent(
      [
        {
          childRunId: 'prompt:call-1',
          functionCallId: 'call-1',
          toolName: 'agent',
          modelMessageId: 'message-1',
          consumed: false,
        },
      ],
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
      { attemptId: 'message-1', routeRef: launched.inputRef },
    );
    if (consume) await harness.resolveAwaitAgent('prompt:call-1');
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  // 【補足】Runtime Broker への接続設定。ポート 1 には何も無いので、実通信は必ず失敗する。
  // 各テストは HostedWorkspaceBroker.prototype をモックしてから使い、モックし忘れれば失敗で気付ける。
  const brokerOptions = { baseUrl: 'http://127.0.0.1:1', token: 'test' };

  // 【補足】子エージェント待ちで駐車したターンを引き継いだとき、回復は「分類（レポート作成）」だけを行い、
  // ジャーナルへの新規コミット（fold＝結果の畳み込み）もランタイムセッション取得（acquire）もしないことを確認。
  it('classifies the parked agent wait without folding or acquiring', async () => {
    const parked = await parkAtAwaitAgent();
    const replacement = await open('boot-2', false);
    try {
      const before = replacement.authority.committedSequence;
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      // Classification only: the fold belongs to the continue route's
      // resume arm, so the wait sees no new commit here.
      // 分類のみ。畳み込みは continue ルートの再開分岐の仕事なので、ここでは待ちに新しいコミットは入らない。
      expect(replacement.authority.committedSequence).toBe(before);
      expect(turn.acquiredRuntime).toBe(false);
      // Every run reads known and the fold always belongs to the
      // continue/cancel route, so the coordinator can drive the report.
      // すべての実行が known と読め、畳み込みは常に continue/cancel ルートの担当なので、
      // コーディネーターはこのレポートを駆動できる（drivable=true）。
      expect(turn.drivable).toBe(true);
      expect(turn.report).toMatchObject({
        phase: 'await_agent',
        checkpointId: parked.authority.latestCheckpoint?.checkpointId,
        executions: [
          {
            functionCallId: 'call-1',
            toolName: 'agent',
            executionCallId: 'prompt:call-1',
            outcome: 'known',
            status: { state: 'executing' },
          },
        ],
      });
      // The wire field is required on every entry; this phase has no
      // Runtime session to name, so the hosted runtime-session identity
      // of the parked Turn rides it (R1-32).
      // 通信形式（wire）上この項目は全エントリーで必須。このフェーズには名指すべきランタイムセッションが
      // 無いので、駐車中ターンのホスト型ランタイムセッション ID を代わりに載せる（R1-32）。
      expect(turn.report.executions[0]?.runtimeSessionId).toBe(
        hostedRuntimeSessionId(PROMPT_ID),
      );
    } finally {
      await replacement.close();
    }
  });

  // 【補足】子の結果を消費済みの待ちは、モデル開始フェーズ（model_start＝拒否理由）と誤判定せず、
  // await_agent のまま実行状態 settled として報告することを確認。誤判定するとターンが失敗扱いになる。
  it('reports the fully-consumed agent wait as settled, never model_start', async () => {
    await parkAtAwaitAgent(true);
    const replacement = await open('boot-2', false);
    try {
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(turn.drivable).toBe(true);
      expect(turn.report).toMatchObject({
        phase: 'await_agent',
        executions: [
          {
            executionCallId: 'prompt:call-1',
            outcome: 'known',
            status: { state: 'settled' },
          },
        ],
      });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】passive（取り消し側）読み込みでも、駆動読み込みと同じ分類結果になることを確認。
  it('classifies the agent wait identically on a passive load', async () => {
    await parkAtAwaitAgent();
    const replacement = await open('boot-2', false);
    try {
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(turn.acquiredRuntime).toBe(false);
      expect(turn.report.phase).toBe('await_agent');
      expect(turn.drivable).toBe(true);
      expect(turn.report.executions[0]).toMatchObject({
        outcome: 'known',
        status: { state: 'executing' },
      });
      expect(turn.report.executions[0]?.runtimeSessionId).toBe(
        hostedRuntimeSessionId(PROMPT_ID),
      );
    } finally {
      await replacement.close();
    }
  });

  /**
   * Drives a fresh session to a parked await_command checkpoint (H4e-b3):
   * a member's board call parked mid-wait when its owner died.
   *
   * 日本語
   * 新しいセッションを、await_command チェックポイントで駐車させる（H4e-b3）。
   * チームメンバーのボード操作呼び出し（ここでは task_create）が、所有者の死亡時に待ちの途中で止まった状態。
   * 【補足】commandId は sessionCommandId() で送信元セッション・プロンプト・呼び出し ID から決定的に作られる。
   */
  async function parkAtAwaitCommand(): Promise<ManagedSession> {
    const session = await open('boot-1', true, 'hosted-workspace-files/1');
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'write the board' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const argsRef = await session.resources.publish(
      'managed-command-args',
      Buffer.from('{}', 'utf8'),
    );
    await harness.commitAwaitCommand(
      [
        {
          commandId: sessionCommandId({
            senderSessionId: SESSION_ID,
            promptKey: hostedPromptKey(PROMPT_ID),
            callId: 'call-1',
          }),
          functionCallId: 'call-1',
          toolName: 'task_create',
          modelMessageId: 'message-1',
          folded: false,
        },
      ],
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
      {
        holdsWorkspaceMount: false,
        attempt: { attemptId: 'message-1', routeRef: argsRef },
      },
    );
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  // 【補足】コマンド待ちも子エージェント待ちと同様に、acquire せず drivable=true で分類されることを確認。
  it('classifies the parked command wait as drivable, like the agent wait', async () => {
    const parked = await parkAtAwaitCommand();
    const replacement = await open('boot-2', false);
    try {
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(turn.acquiredRuntime).toBe(false);
      // Every run reads known by construction and the fold belongs to the
      // continue/cancel route's resume arm, exactly like the agent wait.
      // 構造上すべての実行が known と読め、畳み込みは continue/cancel ルートの再開分岐の担当。
      // 子エージェント待ちとまったく同じ。
      expect(turn.drivable).toBe(true);
      expect(turn.report).toMatchObject({
        phase: 'await_command',
        checkpointId: parked.authority.latestCheckpoint?.checkpointId,
        executions: [
          {
            functionCallId: 'call-1',
            toolName: 'task_create',
            outcome: 'known',
            status: { state: 'executing' },
          },
        ],
      });
    } finally {
      await replacement.close();
    }
  });
  /**
   * Drives a fresh session to a parked await_action checkpoint: the model
   * answered with call-1, the approval is requested, and the owner died
   * asking. The durable Action decides through endAction below.
   *
   * 日本語
   * 新しいセッションを、await_action（ユーザー承認待ち）チェックポイントで駐車させる。モデルは call-1 で
   * 応答し、承認が要求され、所有者は問い合わせ中に死んだ。永続化された Action（承認要求）は下の
   * endAction で決着させる。
   * 【注意: 実装との差異】この JSDoc は直後の ACTION_ID 定数に付いているが、説明しているのは
   * 699 行付近の parkAtAwaitAction() である（間に別のテストが挟まっている）。
   */
  const ACTION_ID = '77777777-7777-4777-8777-777777777777';

  // 【補足】チームのプラン承認ツール（team_plan_approval）の functionCall が未回答のとき、
  // answerCommittedTurnCalls は汎用の committedBy ではなく、呼び出し ID をキーにした
  // planDecisionEvidence（「決定はコミット済み・継続は未配信」の証拠文）で回答することを確認。
  // プラン機能のゲートがオフでも同じ経路を通ること＝ゲート状態に依存せず証拠から答えることが要点。
  it('recovers a plan decision from call-keyed evidence even with the plan gate off', async () => {
    const session = await open('plan-recovery', true);
    try {
      await session.sink.write({
        uuid: 'plan-assistant',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'decide',
                name: 'team_plan_approval',
                args: {},
              },
            },
          ],
        },
      });
      const teams = new HostedTeamSession(
        { authority: session.authority, resources: session.resources },
        session.authority.sessionHeader.sessionKey,
      );
      const evidence = vi
        .spyOn(teams, 'planDecisionEvidence')
        .mockResolvedValue(
          'Decision committed; continuation not delivered. Request cmd_plan.',
        );
      const generic = vi.spyOn(teams, 'committedBy');
      await answerCommittedTurnCalls({
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        teams,
      });
      expect(evidence).toHaveBeenCalledTimes(1);
      expect(evidence.mock.calls[0]?.[0]).toContain('decide');
      expect(generic).not.toHaveBeenCalled();
      expect(JSON.stringify(await session.sink.project())).toContain(
        'continuation not delivered',
      );
    } finally {
      await session.close();
    }
  });

  // 【補足】expiresAt は承認要求の有効期限（ミリ秒のエポック時刻）。既定は 1 時間後で、
  // 期限切れのテストでは過去の時刻を渡す。
  async function parkAtAwaitAction(
    expiresAt = Date.now() + 3_600_000,
  ): Promise<ManagedSession> {
    const session = await open('boot-1', true);
    const harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    await session.sink.write({
      uuid: 'assistant-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'assistant',
      cwd: root,
      version: 'hosted-harness/1',
      daemonPromptId: PROMPT_ID,
      message: {
        role: 'assistant',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: 'write_file',
              args: { file_path: '0.txt', content: 'x' },
            },
          },
        ],
      },
    });
    await harness.commitDurableWait(
      {
        requestId: ACTION_ID,
        kind: 'permission',
        source: 'tool_call',
        optionsRef: await session.resources.publish(
          'managed-action-options',
          Buffer.from(
            JSON.stringify({
              v: 3,
              requestId: ACTION_ID,
              turnId: PROMPT_ID,
              functionCallId: 'call-1',
              toolName: 'write_file',
              policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
              inputRevision: 1,
              createdAt: expiresAt - 20_000,
              expiresAt,
              options: [
                { id: 'allow', label: 'Allow once' },
                { id: 'deny', label: 'Deny' },
              ],
            }),
          ),
        ),
        inputRevision: 'rev-1',
        invocationRef: await session.resources.publish(
          'managed-invocation',
          Buffer.from('{"toolCallId":"call-1"}', 'utf8'),
        ),
        attemptId: 'att-1',
        routeRef: await session.resources.publish(
          'managed-route',
          Buffer.from('{"model":"qwen3-coder-plus"}', 'utf8'),
        ),
      },
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
    );
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  // 【補足】永続化された承認要求（Action）を decided（ここでは deny を選択）/ expired / cancelled の
  // いずれかで終わらせるヘルパー。resolveAction は authority（ジャーナルの書き込み権限者）経由で記録される。
  async function endAction(
    session: ManagedSession,
    state: 'decided' | 'expired' | 'cancelled',
  ): Promise<void> {
    const decisionRef =
      state === 'decided'
        ? await session.resources.publish(
            'managed-decision',
            Buffer.from('{"optionId":"deny"}', 'utf8'),
          )
        : null;
    await session.authority.resolveAction(
      {
        operation: 'resolveAction',
        commandId: `resolveAction:${ACTION_ID}:${state}`,
        sessionKey: session.authority.sessionHeader.sessionKey,
        contentDigest: decisionRef?.digest ?? DIGEST,
      },
      state === 'decided'
        ? { requestId: ACTION_ID, state: 'decided', decisionRef: decisionRef! }
        : { requestId: ACTION_ID, state, decisionRef: null },
    );
  }

  // 【補足】駆動読み込み（passive: false）の基本ケース。駐車中の実行を元の実行 ID のまま再ディスパッチして
  // 結果を得て、チェックポイントを results_ready に進め、tool_result をジャーナルに書くことを確認。
  // 元の ID で実行することで、Broker 側の冪等性（同じ実行を二重に走らせない）が効く。
  it('settles parked executions under their original ids and reports ready', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'done' }],
      } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[0]).toBe(EXECUTION_ID);
      // The continuation asks for one evidence read when the record is still
      // UNKNOWN (the sixth argument is the reconcile-once flag).
      // レコードがまだ UNKNOWN のとき、継続側は証拠の読み取りを 1 回だけ要求する
      // （execute の 6 番目の引数が「1 回だけ照合する」フラグ）。
      expect(execute.mock.calls[0]?.[5]).toBe(true);
      expect(recovered!.report).toMatchObject({
        phase: 'results_ready',
        checkpointId: replacement.authority.latestCheckpoint?.checkpointId,
        activationId: replacement.activation.activationId,
        executions: [
          {
            functionCallId: 'call-1',
            toolName: 'write_file',
            executionCallId: EXECUTION_ID,
            runtimeSessionId: PROMPT_ID,
            outcome: 'known',
            status: { state: 'settled' },
          },
        ],
      });
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'results_ready',
        );
      }
      const projected = await replacement.sink.project();
      const toolResult = projected.find(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(toolResult).toBeDefined();
    } finally {
      await replacement.close();
    }
    expect(acquire).toHaveBeenCalled();
  });

  // 【補足】2 件の実行を含むバッチで、それぞれが自分の実行 ID と自分の引数（tool.intent に記録された
  // 0.txt / 1.txt）で再ディスパッチされることを確認。取り違えると別の呼び出しの引数でツールが走ってしまう。
  it('drives each parked execution under its own id and arguments', async () => {
    const EXECUTION_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await parkAtAwaitRuntime('write_file', false, false, true, EXECUTION_2);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'done' }],
      } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      // Each execution re-dispatches under its own id with its own arguments.
      // 各実行は自分の ID と自分の引数で再ディスパッチされる。
      expect(execute.mock.calls.map((call) => call[0])).toEqual([
        EXECUTION_ID,
        EXECUTION_2,
      ]);
      expect(
        execute.mock.calls.map(
          (call) =>
            (JSON.parse(String(call[1])) as { input: { file_path: string } })
              .input.file_path,
        ),
      ).toEqual(['0.txt', '1.txt']);
      expect(
        recovered!.report.executions.map((execution) => [
          execution.executionCallId,
          execution.outcome,
        ]),
      ).toEqual([
        [EXECUTION_ID, 'known'],
        [EXECUTION_2, 'known'],
      ]);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】すべての実行が決着済み（settleBeforeClose=true）で再ディスパッチ不要でも、ランタイムセッションは
  // acquire し直す（acquiredRuntime=true）ことを確認。後で終端ルートが返却（release）できるようにするため。
  it('re-attaches the Runtime Session when nothing is left to drive', async () => {
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      // Nothing to re-dispatch, but the dead owner's Runtime Session still
      // pins the Workspace — the takeover must hold it so the terminal route
      // can hand it back.
      // 再ディスパッチするものは無いが、死んだ所有者のランタイムセッションがまだワークスペースを
      // 押さえている。終端ルートが返却できるよう、引き継ぎ側がそれを保持しなければならない。
      expect(recovered).toBeDefined();
      expect(recovered!.acquiredRuntime).toBe(true);
      expect(acquire).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】passive 読み込みは「読むだけ」: acquire はする（取り消しルートが後で release するため保持）が、
  // execute（実行）も release もせず、tool_result も書かず、チェックポイントは await_runtime のまま。
  // 実行状態は Broker の status() の結果（prepared）がそのままレポートに載る。
  it('reports parked executions without dispatching on a passive load', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockRejectedValue(new Error('must not dispatch'));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalled();
      expect(recovered).toBeDefined();
      expect(execute).not.toHaveBeenCalled();
      // The adoption is held for the cancel route: loading never releases it.
      // 引き取った（adopt した）セッションは取り消しルートのために保持する。読み込みでは決して解放しない。
      expect(release).not.toHaveBeenCalled();
      // A passive load only reads: nothing may be journaled for the prompt.
      // passive 読み込みは読むだけ。このプロンプトについて何もジャーナルに書いてはならない。
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
      expect(recovered!.report).toMatchObject({
        phase: 'await_runtime',
        executions: [
          {
            executionCallId: EXECUTION_ID,
            outcome: 'known',
            status: { state: 'prepared' },
          },
        ],
      });
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'await_runtime',
        );
      }
    } finally {
      await replacement.close();
    }
  });

  it.each([undefined, { state: 'unknown' } as const])(
    'reports an execution the Broker cannot account for as unknown (%s)',
    // 【補足】Broker が実行を説明できない（status() が undefined＝記録無し、または state 'unknown'）場合、
    // レポートでは outcome 'unknown' に畳み込まれ（status は付かない）、何もジャーナルに書かないことを確認。
    async (status) => {
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue(
        status,
      );
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: true,
          }),
        );
        expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(recovered!.report.executions).toEqual([
          expect.objectContaining({
            executionCallId: EXECUTION_ID,
            outcome: 'unknown',
          }),
        ]);
        // A passive load only reads: nothing may be journaled for the prompt.
        // passive 読み込みは読むだけ。このプロンプトについて何もジャーナルに書いてはならない。
        expect(
          (await replacement.sink.project()).filter(
            (entry) =>
              entry.daemonPromptId === PROMPT_ID &&
              entry.type === 'tool_result',
          ),
        ).toHaveLength(0);
      } finally {
        await replacement.close();
      }
    },
  );

  // 【補足】Broker が実行を「abandoned（終端的に放棄＝もう二度と動かないという柵 fence）」と答えた場合、
  // unknown に潰さず known + abandoned として報告し、drivable=true（取り消しで駆動可能）とすることを確認。
  it('keeps the terminal fence of an abandoned execution in the report', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      // A terminally fenced record keeps its distinction instead of
      // folding away: the outcome reads known, so the coordinator can
      // cancel over it, and the broker line itself stays acceptably
      // cancelled by the stop step's stopComplete predicate.
      // 終端の柵が立ったレコードは畳み込まれず区別を保つ。outcome は known と読めるので
      // コーディネーターはその上から取り消しでき、Broker 側の行自体も停止ステップの stopComplete 判定で
      // 「取り消し済みとして受け入れ可能」なまま残る。
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'abandoned' },
        }),
      ]);
      expect(recovered.drivable).toBe(true);
    } finally {
      await replacement.close();
    }
  });

  it('settles an all-abandoned park whose runtime acquire is refused as lost', async () => {
    // #17542: an out-of-band termination leaves the binding LOST with loss
    // evidence but no writer-stop proof, so no replacement may be
    // provisioned and acquire answers runtime_broker_runtime_lost. The
    // generation's executions are already terminally abandoned; the
    // takeover must read them from the durable ledger without a live
    // session and report them known so the coordinator can cancel over
    // them, instead of failing the load into an endless park.
    //
    // 日本語
    // #17542: 帯域外（out-of-band）の強制終了により、バインディングは LOST（喪失の証拠あり、ただし
    // 書き手が停止した証明は無し）になる。そのため代替ランタイムを用意できず、acquire は
    // runtime_broker_runtime_lost を返す。その世代の実行はすでに終端的に abandoned なので、引き継ぎ側は
    // 生きたセッション無しで永続台帳（ledger）から読み取り、known として報告しなければならない。
    // そうすればコーディネーターはその上から取り消せる。そうしないと読み込みが失敗し続け、永遠に駐車したままになる。
    // 【補足】モック: acquire は 503 runtime_broker_runtime_lost で拒否、status は abandoned を返す。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'abandoned' },
        }),
      ]);
      // The coordinator drives the cancellation over the abandoned fence;
      // continuation stays blocked by the settled-state requirement, not
      // by this marker.
      // コーディネーターは abandoned の柵の上から取り消しを駆動する。継続（continuation）が阻まれるのは
      // 「決着済み状態であること」という要件によってであり、この drivable マーカーによってではない。
      expect(recovered.drivable).toBe(true);
      // The skipped adopt acquired nothing: no lease is owed and the passive
      // path runs no compensation release.
      // 引き取り（adopt）を飛ばしたので何も取得していない。返すべきリースは無く、passive 経路は
      // 補償のための release も行わない。
      expect(recovered.acquiredRuntime).toBe(false);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when a parked execution is not provably abandoned', async () => {
    // Safety counterpart: writer-stop is unproven, so an execution the
    // Broker cannot prove terminally abandoned must keep the load failing
    // retriably — never settle over a writer that may still be live.
    // 安全側の対になるテスト。書き手の停止は証明されていないので、Broker が終端的な abandoned を証明できない
    // 実行がある場合、読み込みは再試行可能な失敗のままでなければならない。まだ生きているかもしれない
    // 書き手（ファイルに書き込み中のツール）の上から決着させてはならない。
    // 【補足】status が 'unknown' → 元の 503 runtime_broker_runtime_lost がそのまま reject される。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'unknown',
    });
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when only some parked executions are abandoned', async () => {
    // A mixed park must not settle: the abandoned fence proves nothing about
    // the sibling whose outcome is still unknown, so the whole load keeps the
    // lost refusal rather than cancelling over a possibly-live writer.
    // 混在した駐車は決着させてはならない。一方の abandoned の柵は、結果がまだ不明な兄弟の実行について
    // 何も証明しないので、生きているかもしれない書き手の上から取り消すのではなく、読み込み全体が
    // lost 拒否を保つ。
    // 【補足】mockImplementation で実行 ID ごとに異なる status を返し、「全件 abandoned」の条件を崩している。
    await parkAtAwaitRuntime('write_file', false, false, true, 'exec-2');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (executionCallId: string) =>
        executionCallId === EXECUTION_ID
          ? { state: 'abandoned' }
          : { state: 'unknown' },
    );
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when a durable status read faults', async () => {
    // A read that cannot answer is not an abandoned proof: the lost branch
    // folds the fault into the captured refusal and parks, fail-closed.
    // 答えられない読み取りは abandoned の証明にならない。lost 分岐はその障害を捕捉済みの拒否に畳み込み、
    // 駐車を続ける（フェイルクローズ＝不明なら安全側に倒す）。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockRejectedValue(
      new Error('broker transport fault'),
    );
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when no execution is pending', async () => {
    // The lost tolerance reads an all-abandoned pending park; an all-settled
    // park has no abandoned fence to prove, so the refusal stands and the load
    // parks as before rather than settling over the lost generation.
    // lost の許容は「保留中の実行がすべて abandoned」の駐車にだけ適用される。すべて決着済みの駐車には
    // 証明すべき abandoned の柵が無いので、拒否はそのまま残り、失われた世代の上から決着させずに
    // 従来どおり駐車する。
    await parkAtAwaitRuntime('write_file', false, true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】passive 読み込みでも、各実行について status(id, { reconcile: true })＝元のランタイムへの
  // 証拠照合付き読み取りを行うことを確認。死んだ所有者が残した UNKNOWN をそのまま返さないため。
  it('reconciles each parked execution once on a passive load', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValue({ state: 'settled', executionStatus: 'cancelled' });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      // The dead owner left the record UNKNOWN: the read must ask the
      // original Runtime for its evidence, not read the stale state back.
      // 死んだ所有者はレコードを UNKNOWN のまま残した。読み取りは古い状態を読み返すのではなく、
      // 元のランタイムに証拠を問い合わせなければならない。
      expect(status).toHaveBeenCalledWith(EXECUTION_ID, { reconcile: true });
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'settled' },
        }),
      ]);
    } finally {
      await replacement.close();
    }
  });

  it.each([
    new HostedWorkspaceBrokerRejection(
      409,
      'runtime_execution_evidence_unavailable',
    ),
    new HostedWorkspaceBrokerRejection(503, 'runtime_reconciliation_required'),
  ])(
    'reports an execution whose evidence cannot be read as unknown (%s)',
    // 【補足】証拠を読めない拒否（409 evidence_unavailable / 503 reconciliation_required）は
    // 読み込み全体の失敗にせず、その実行を outcome 'unknown' として報告することを確認。
    async (refusal) => {
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockRejectedValue(
        refusal,
      );
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: true,
          }),
        );
        // The Broker proved neither commit nor non-commit: the takeover must
        // report the outcome unknown rather than fail the load as a fault.
        // Broker は「実行された」とも「実行されていない」とも証明しなかった。引き継ぎ側は読み込みを障害として
        // 失敗させるのではなく、結果を unknown と報告しなければならない。
        expect(recovered.report.executions).toEqual([
          expect.objectContaining({
            executionCallId: EXECUTION_ID,
            outcome: 'unknown',
          }),
        ]);
      } finally {
        await replacement.close();
      }
    },
  );

  // 【補足】駆動読み込みで execute が HostedWorkspaceBrokerExecutionUnresolved（照合しても決着できない）を
  // 投げた場合、outcome 'unknown'・drivable=false とし、tool_result は書かないことを確認。
  it('reports a parked execution reconciliation cannot settle as unknown', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockRejectedValue(
      new HostedWorkspaceBrokerExecutionUnresolved(),
    );
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'unknown',
        }),
      ]);
      expect(recovered.drivable).toBe(false);
      // Acceptance unknown is never a settled effect: nothing is journaled.
      // 受理されたかどうか不明な状態は決着した効果ではない。何もジャーナルに書かれない。
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】駆動読み込みで execute が終端（terminal: true）の execution_unknown 拒否を返した場合、
  // known + abandoned として報告することを確認。結果が得られず results_ready に達しないので drivable=false。
  it('keeps an abandoned execution in a continuation report', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
        { terminal: true },
      ),
    );
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'abandoned' },
        }),
      ]);
      expect(recovered.drivable).toBe(false);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】ランタイム待ちのチェックポイントが無い（まだモデル呼び出し段階の）ターンは、
  // 回復対象外として declined / model_start になることを確認。
  it('declines a turn without a Runtime checkpoint as model_start', async () => {
    const session = await open('boot-1', true);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
    } finally {
      await session.close();
    }
  });

  it('answers a settled Turn as inapplicable on both load shapes', async () => {
    // A Turn written turn_settled completed: a decline would be recorded
    // as a false terminal the coordinator stamps failed (R8-2). The
    // journal is what it is — on both load shapes the kernel answers
    // inapplicable so the plain attach re-attaches and the daemon's own
    // projection writes the terminal record below.
    // turn_settled と書かれたターンは完了している。ここで拒否（decline）すると、コーディネーターが
    // failed と刻印する偽の終端として記録されてしまう（R8-2）。ジャーナルはありのままなので、
    // どちらの読み込み形でもカーネルは inapplicable を返し、通常の attach で再接続させて、
    // デーモン自身の投影（projection）が後から終端レコードを書く。
    // 【補足】harnessRunAuthorization（チェックポイントから「実行してよいか」を判定する関数）をモックし、
    // phase が turn_settled の runnable チェックポイントを返させている。`as never` は型検査を黙らせる
    // テスト用のキャスト（必要なフィールドだけを持つ不完全なオブジェクトを渡すため）。
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'runnable',
      checkpoint: {
        identity: {
          turnId: PROMPT_ID,
          promptId: PROMPT_ID,
          checkpointId: 'checkpoint-turn-settled',
        },
        attempt: {},
        continuation: { phase: 'turn_settled' },
        approval: null,
        output: {},
        followUp: {},
        runtime: {},
        tools: { items: [] },
      },
    } as never);
    try {
      for (const passive of [false, true]) {
        const outcome = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive,
        });
        expect(outcome.kind).toBe('inapplicable');
      }
    } finally {
      await replacement.close();
    }
  });

  it('rejects a transiently blocked checkpoint instead of declining it', async () => {
    // A store blip while reading the timed checkpoint erases into the
    // same `blocked` status as a durable parse verdict; only the durable
    // verdicts may go terminal.
    // チェックポイント読み取り中のストアの一瞬の不調も、永続的な解析判定と同じ `blocked` 状態に
    // まとめられてしまう。終端（decline）にしてよいのは永続的な判定だけ。
    // 【補足】message 付きの missing_state は「ストア呼び出しの一時的失敗」を表す（source の
    // isDurableBlockedVerdict 参照）。そのため declined ではなく reject（再試行可能な throw）になる。
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    const authorization = vi
      .spyOn(replacement.authority, 'harnessRunAuthorization')
      .mockResolvedValue({
        status: 'blocked',
        reason: 'missing_state',
        message: 'the HTTP Managed Session writer is not active.',
      } as never);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      ).rejects.toThrow();
      expect(authorization).toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it.each([
    {
      name: 'a checkpoint-less journal stays terminal',
      authorization: { status: 'blocked', reason: 'missing_checkpoint' },
    },
    {
      name: 'a durably absent checkpoint state stays terminal',
      authorization: { status: 'blocked', reason: 'missing_state' },
    },
  ])('declines $name', async ({ authorization: blockedVerdict }) => {
    // missing_checkpoint is only produced by a permanent journal shape,
    // and a bare missing_state (no store-error message) is a durable
    // absence — neither can change on retry, so both decline; only an
    // erased store failure (missing_state WITH the authority's message)
    // may stay retriable.
    // missing_checkpoint は恒久的なジャーナルの形からしか生じず、メッセージ無しの missing_state
    // （ストアエラーの message が無いもの）は永続的な欠落である。どちらも再試行で変わらないので両方とも
    // decline する。再試行可能なままでよいのは、まとめられたストア失敗（authority の message 付きの
    // missing_state）だけ。
    // 【補足】it.each にオブジェクト配列を渡すと、テスト名の $name でプロパティを埋め込める。
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue(blockedVerdict as never);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
    } finally {
      await replacement.close();
    }
  });

  it.each([true, false])(
    'answers inapplicable for an approval wait the user owns (passive=%s)',
    async (passive) => {
      // The decision belongs to the user, never to a takeover: declining
      // would write the Turn failed while the answer is still deliverable
      // (G3), so BOTH loads answer inapplicable and let the plain attach
      // carry the approval flow (bounded by the approval timeout).
      // 承認の判断はユーザーのものであり、引き継ぎ側のものではない。ここで拒否すると、まだ回答を届けられる
      // のにターンが failed と書かれてしまう（G3）。だから両方の読み込みが inapplicable を返し、
      // 承認フローは通常の attach に任せる（承認タイムアウトで上限が付く）。
      await parkAtAwaitRuntime();
      const replacement = await open('boot-2', false);
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue({
        status: 'runnable',
        checkpoint: {
          identity: {
            turnId: PROMPT_ID,
            promptId: PROMPT_ID,
            checkpointId: 'checkpoint-await-action',
          },
          attempt: {},
          continuation: { phase: 'await_action' },
          approval: { state: 'requested', requestId: 'request-1' },
          output: {},
          followUp: {},
          runtime: {},
          tools: { items: [] },
        },
      } as never);
      try {
        const outcome = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive,
        });
        expect(outcome.kind).toBe('inapplicable');
      } finally {
        await replacement.close();
      }
    },
  );

  it.each([undefined, 'requested'])(
    'answers inapplicable only while the durable action record charts requested (state=%s)',
    async (durableState) => {
      // The approval branch reads the DURABLE action record, not the
      // stale checkpoint copy (P1-2): while the record stays requested,
      // the wait the user owns is unanswered.
      // 承認分岐はチェックポイント内の古い写しではなく、永続化された Action レコードを読む（P1-2）。
      // レコードが requested のままである間は、ユーザーが持つ待ちはまだ未回答である。
      // 【補足】authority.action() のモックで永続レコードを「無し（undefined）」または requested にしている。
      await parkAtAwaitRuntime();
      const replacement = await open('boot-2', false);
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue({
        status: 'runnable',
        checkpoint: {
          identity: {
            turnId: PROMPT_ID,
            promptId: PROMPT_ID,
            checkpointId: 'checkpoint-await-action',
          },
          attempt: {},
          continuation: { phase: 'await_action' },
          approval: { state: 'requested', requestId: 'request-1' },
          output: {},
          followUp: {},
          runtime: {},
          tools: { items: [] },
        },
      } as never);
      vi.spyOn(replacement.authority, 'action').mockReturnValue(
        (durableState === undefined
          ? undefined
          : { state: durableState }) as never,
      );
      try {
        const outcome = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        });
        expect(outcome.kind).toBe('inapplicable');
      } finally {
        await replacement.close();
      }
    },
  );

  it.each(['expired', 'cancelled'])(
    'throws for a durable wait that ended without a decision (state=%s)',
    // 【補足】チェックポイントは requested のままだが、永続 Action が expired / cancelled（判断無しで終了）の
    // 場合は inapplicable にも decline にもせず、'ended without a decision' で throw する。
    // ソース側のコメントによれば、未決定で終わった待ちは「一時的」な扱いで、正直な終端回答は
    // ルートの（再試行可能な）拒否であり、回復処理が勝手に結果を作るべきではないため。
    async (durableState) => {
      await parkAtAwaitRuntime();
      const replacement = await open('boot-2', false);
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue({
        status: 'runnable',
        checkpoint: {
          identity: {
            turnId: PROMPT_ID,
            promptId: PROMPT_ID,
            checkpointId: 'checkpoint-await-action',
          },
          attempt: {},
          continuation: { phase: 'await_action' },
          approval: { state: 'requested', requestId: 'request-1' },
          output: {},
          followUp: {},
          runtime: {},
          tools: { items: [] },
        },
      } as never);
      vi.spyOn(replacement.authority, 'action').mockReturnValue({
        state: durableState,
      } as never);
      try {
        await expect(
          recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: true,
          }),
        ).rejects.toThrow('ended without a decision');
      } finally {
        await replacement.close();
      }
    },
  );

  it('declines a decided wait whose checkpoint the drive cannot resume', async () => {
    // Advance a real decided wait through its gate, then keep a schema-valid
    // stale authorization visible to exercise the typed continuation decline.
    // 実際に decided になった待ちをゲート経由で進めた後、スキーマ上は正しいが古い（stale）実行許可を
    // 見せ続けて、型付きの継続拒否（checkpoint_blocked）を発生させる。
    // 【補足】回復処理は承認待ちを model_output_committed へ進める（チェックポイント ID が変わる）が、
    // モックされた古い許可は await_action のままなので、駆動側は再開できず decline する。
    await parkAtAwaitAction();
    const replacement = await open('boot-2', false);
    try {
      await endAction(replacement, 'decided');
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      if (authorization.status !== 'runnable')
        throw new Error('Expected runnable approval checkpoint');
      expect(authorization.checkpoint.continuation.phase).toBe('await_action');
      const previousCheckpointId =
        replacement.authority.latestCheckpoint!.checkpointId;
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue(authorization);
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
      expect(replacement.authority.latestCheckpoint!.checkpointId).not.toBe(
        previousCheckpointId,
      );
      const committed = await replacement.authority.readParsedCheckpointState();
      if (!committed?.ok)
        throw new Error('Expected readable advanced checkpoint');
      expect(committed.checkpoint.continuation.phase).toBe(
        'model_output_committed',
      );
    } finally {
      await replacement.close();
    }
  });

  it('stays retriable for a model-round wait on a cancellation load', async () => {
    // R11 narrowing: a plain attach on this shape stands a Session no
    // settlement route can pay — no live waiter, no projection. The
    // cancellation side throws into the route's retriable refusal instead
    // of minting it; the drive side keeps its typed model_start decline.
    // R11 での絞り込み: この形で通常の attach をすると、どの決着ルートも支払えない（片付けられない）
    // セッションが立ち上がってしまう（生きた待ち手も投影も無い）。取り消し側はそれを作る代わりに throw して
    // ルートの再試行可能な拒否にする。駆動側は型付きの model_start 拒否を保つ。
    // 【補足】status 'initial' は「最初のモデル呼び出し前」を表す実行許可。
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({ status: 'initial' } as never);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('first model round');
    } finally {
      await replacement.close();
    }
  });

  it.each([
    { passive: false, expected: 'throw' },
    { passive: true, expected: 'inapplicable' },
  ])(
    'stays retriable for an unproven blocked reason at the final re-read (passive=$passive)',
    async ({ passive, expected }) => {
      // A reason this file does not know is not proven durable: the drive
      // side may only keep its retriable refusal, mirroring the pre-settle
      // read — a cause erased into 'unresolved_after_settle' would
      // terminalize what could be a transient store glitch.
      // このファイルが知らない理由は永続的と証明されていない。駆動側は、決着前の読み取りと同様に
      // 再試行可能な拒否を保つことしかできない。原因を 'unresolved_after_settle' に潰してしまうと、
      // 一時的なストアの不具合かもしれないものを終端化してしまう。
      // 【補足】harnessRunAuthorization を「2 回目の呼び出しだけ」未知の blocked 理由を返すようにモックし、
      // 最初の判定は本物、決着後の最終再読込だけが失敗する状況を作っている（bind で元の this を保持）。
      // passive=true では inapplicable、passive=false では throw になることを確認。
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
        state: 'prepared',
      });
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
      if (!passive)
        vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'written' }],
        } as never);
      const replacement = await open('boot-2', false);
      const authority = replacement.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let calls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        calls += 1;
        if (calls === 2)
          return Promise.resolve({
            status: 'blocked',
            reason: 'a_future_blocked_reason',
          } as never);
        return original();
      });
      try {
        const outcome = recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive,
        });
        if (expected === 'throw')
          // A throw, never a terminal decline: the exact producer's text
          // may vary (the handle re-checks too), the retriable semantics
          // may not.
          // 終端の decline ではなく必ず throw。投げる側の正確な文言は変わりうる（ハンドルも再確認する）が、
          // 再試行可能という意味は変わってはならない。
          await expect(outcome).rejects.toThrow('a_future_blocked_reason');
        else expect((await outcome).kind).toBe('inapplicable');
      } finally {
        await replacement.close();
      }
    },
  );

  it('stays retriable for a durable verdict on a cancellation load', async () => {
    // R11 narrowing: a durably blocked checkpoint cannot be driven and no
    // plain attach settles it — the cancellation side throws into the
    // route's retriable refusal (never terminally), while the drive side
    // declines with the typed checkpoint_blocked reason.
    // R11 での絞り込み: 永続的に blocked なチェックポイントは駆動できず、通常の attach でも決着しない。
    // 取り消し側はルートの再試行可能な拒否へ throw し（終端にはしない）、駆動側は型付きの
    // checkpoint_blocked 理由で decline する（次のテストで確認）。
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'opaque_state',
    } as never);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('durably blocked');
    } finally {
      await replacement.close();
    }
  });

  // 【補足】上のテストの駆動側（passive: false）版。opaque_state は永続的な判定なので declined / checkpoint_blocked。
  it('declines a durable blocked checkpoint verdict deterministically', async () => {
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'opaque_state',
    } as never);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
    } finally {
      await replacement.close();
    }
  });

  it('refuses a runnable checkpoint parked under another turn', async () => {
    // The parked checkpoint is runnable, but its turnId is not the prompt the
    // takeover names — the recovery must decline instead of reporting a
    // snapshot for a turn it never inspected.
    // 駐車中のチェックポイントは実行可能だが、その turnId は引き継ぎ側が指定したプロンプトではない。
    // 回復処理は、調べてもいないターンのスナップショットを報告するのではなく decline しなければならない。
    // 【補足】acquire も execute も呼ばれない（別ターンのランタイムに触れない）ことも確認している。
    await parkAtAwaitRuntime();
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: '99999999-9999-4999-8999-999999999999',
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'unresolved_after_settle',
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it.each([false, true])(
    'keeps quiescing recovery retryable without executing tools (lease already held: %s)',
    // 【補足】ハーネスが停止処理中（quiescing＝新しい作業を受け付けない状態。canStart が false を返す）
    // のとき、回復は HostedRecoveryQuiescingError（一時的な待ち。RecoveryDeclined ではない）で失敗し、
    // ツールを実行せず、ジャーナルもチェックポイントも変えないことを確認。
    // leaseAlreadyHeld=false なら、この回復自身が acquire したリースを補償として 1 回 release する。
    // true なら呼び出し側が既にリースを持っているので release しない（持ち主が返すべきもの）。
    async (leaseAlreadyHeld) => {
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
      const replacement = await open('boot-2', false);
      try {
        const checkpoint =
          await replacement.authority.harnessRunAuthorization();
        const sequence = replacement.authority.committedSequence;
        const cause = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
          canStart: () => false,
          leaseAlreadyHeld,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(cause).toBeInstanceOf(HostedRecoveryQuiescingError);
        expect(cause).not.toBeInstanceOf(RecoveryDeclined);
        expect(cause).toHaveProperty('message', 'The Harness is quiescing.');
        expect(execute).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(leaseAlreadyHeld ? 0 : 1);
        expect(replacement.authority.committedSequence).toBe(sequence);
        expect(await replacement.authority.harnessRunAuthorization()).toEqual(
          checkpoint,
        );
      } finally {
        await replacement.close();
      }
    },
  );

  it('declines to re-dispatch a parked execution whose intent is missing', async () => {
    // No tool.intent: the recovery cannot rebuild the original arguments, so
    // it must decline rather than dispatch a tool with nothing behind it.
    // tool.intent が無い: 回復処理は元の引数を再構築できないので、裏付けの無いツールをディスパッチする
    // のではなく decline（batch_not_durable）しなければならない。
    await parkAtAwaitRuntime('write_file', false, false, false);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'batch_not_durable',
      });
      expect(execute).not.toHaveBeenCalled();
      // Missing ownership evidence is refused before acquiring a Runtime.
      // 所有の証拠が欠けている場合は、ランタイムを acquire する前に拒否される（だから release も不要）。
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】ここから stopParkedRuntimeExecutions（取り消し時に駐車中のランタイム実行を止める関数）の検証。
  // 確認点:
  //   1. Broker は元の所有者のランタイムセッション（'hooks-old-owner'）で作られる（this.runtimeSessionId）。
  //   2. cancel を発行した後に status を読み、終端状態（settled）を観測してから停止完了とする。
  //   3. 停止しただけでは tool_result を書かず、チェックポイントの項目は in_progress のまま
  //      （ジャーナルへの決着は呼び出し側 settleParkedTurnCancelled 等の仕事）。
  // order 配列で status / cancel の呼び出し順を記録している。モック内の function(this: ...) は
  // アロー関数と違い、呼び出し元インスタンスを this として受け取れる（TypeScript で this の型を宣言する書き方）。
  it('cancels parked executions without settling them', async () => {
    await parkAtAwaitRuntime(
      'write_file',
      false,
      false,
      true,
      undefined,
      'hooks-old-owner',
    );
    let stopped = false;
    const order: string[] = [];
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        expect(this.runtimeSessionId).toBe('hooks-old-owner');
        order.push('status');
        return { state: stopped ? 'settled' : 'executing' };
      },
    );
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(async function (this: HostedWorkspaceBroker) {
        expect(this.runtimeSessionId).toBe('hooks-old-owner');
        order.push('cancel');
        stopped = true;
      });
    const replacement = await open('boot-2', false);
    try {
      const { broker, unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(broker.runtimeSessionId).toBe('hooks-old-owner');
      expect(unobserved.size).toBe(0);
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledWith(EXECUTION_ID);
      // Issuing the cancel is not proof of the stop: a status read must
      // observe the terminal state after it.
      // cancel を発行したことは停止の証明ではない。その後の status 読み取りで終端状態を観測しなければならない。
      expect(order[order.length - 1]).toBe('status');
      expect(order.indexOf('cancel')).toBeGreaterThan(-1);
      expect(order.indexOf('cancel')).toBeLessThan(order.lastIndexOf('status'));
      // …and the wait must not settle anything into the Session history.
      // …そして、この待ちはセッション履歴に何も決着として書き込んではならない。
      const projected = await replacement.sink.project();
      expect(
        projected.filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(
        authorization.status === 'runnable' &&
          authorization.checkpoint.tools?.items.some(
            (item) => item.state === 'in_progress',
          ),
      ).toBe(true);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】Shell 実行（run_shell_command）が進行中で駐車したターンは、駆動読み込みでも再ディスパッチせず
  // declined / shell_in_flight になることを確認。シェルコマンドは副作用が大きく、途中の駆動状態を
  // 再構築できないため。acquire すらしない。
  it('refuses to re-dispatch a parked Shell execution on a continuation load', async () => {
    await parkAtAwaitRuntime('run_shell_command');
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'shell_in_flight',
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('derives a parked Shell owner Broker identity under the mapped wake id', async () => {
    // A shell-profile wake turn parks under a colon-bearing logical id:
    // the owner its recovery Broker takes is the mapped path-safe id the
    // tool turn acquired under, never the raw one.
    // shell プロファイルの wake（起床）ターンは、コロンを含む論理 ID（例 'arun_x:input'）で駐車する。
    // 回復用 Broker が使う所有者 ID は、ツールターンが acquire したときの「パスとして安全な」変換後 ID
    // （hostedRuntimeSessionId() の結果 'wake-<64桁の16進ハッシュ>'）であり、生の ID ではない。
    // 【補足】生の ID を使うと、元の所有者とは別のランタイムセッションを指してしまい、駐車中の実行を
    // 止められない。このテストは parkAtAwaitRuntime を使わず、wake ID 用の駐車状態を手作業で組み立てている。
    const wakePromptId = 'arun_x:input';
    const session = await open('boot-1', true, 'hosted-workspace-shell/1');
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'run it' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from('{}'),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: wakePromptId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: wakePromptId,
        turnId: wakePromptId,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const definitionRef = await session.resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify({ name: 'run_shell_command' })),
    );
    const activation = session.activation;
    const argsRef = await session.resources.publish(
      'managed-tool-args',
      Buffer.from(
        JSON.stringify({
          toolName: 'run_shell_command',
          input: { command: 'cat x' },
        }),
      ),
    );
    await authority.appendExecutionEvent(
      {
        operation: 'toolIntent',
        commandId: `tool-intent:${EXECUTION_ID}`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: argsRef.digest,
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `tool-intent:${EXECUTION_ID}`,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'tool.intent',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          executionCallId: EXECUTION_ID,
          batchId: 'batch-1',
          ordinal: 0,
          toolDefinitionRef: definitionRef,
          argsRef,
          outcomeSource: 'runtime',
        },
      }),
      { class: 'harness', activation },
    );
    await harness.commitAwaitRuntimeBatch(
      [
        {
          functionCallId: 'call-1',
          toolName: 'run_shell_command',
          executionCallId: EXECUTION_ID,
          invocationBindingId: EXECUTION_ID,
          capabilityVersion: 'workspace-capability/1',
          policyVersion: 'preapproved-workspace-tools/1',
          mediaVersion: null,
          modelMessageId: 'message-1',
          partIndex: 0,
          ordinal: 0,
          inputDigest: DIGEST,
          progressCursor: null,
          attemptId: 'attempt-1',
          routeRef: argsRef,
        },
      ],
      { turnId: wakePromptId, promptId: wakePromptId },
    );
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    } as never);
    const replacement = await open('boot-2', false);
    try {
      const { broker } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: wakePromptId,
        brokerOptions,
      });
      expect(broker.runtimeSessionId).toBe(
        hostedRuntimeSessionId(wakePromptId),
      );
      expect(broker.runtimeSessionId).toMatch(/^wake-[0-9a-f]{64}$/);
      expect(broker.runtimeSessionId).not.toBe(wakePromptId);
    } finally {
      await replacement.close();
    }
  });

  it('takes a turn killed between the tool call and its result out of the durable wait', async () => {
    // The H5/F5 follow-up witness: a channel turn died with its Shell
    // execution in flight, and settling only its terminal record wedged
    // the Session — `await_runtime` is not a model-start phase.
    // H5/F5 の追加の証拠となるテスト: チャンネルのターンが Shell 実行中に死に、終端レコードだけを
    // 決着させたらセッションが詰まった（wedge）。`await_runtime` はモデル開始フェーズではないため、
    // 次のターンが始められなかった。
    // 【補足】ここから settleInterruptedTurnRuntime（中断ターンの後始末）の検証。期待する結果:
    //   1. 判定は 'ready' で、元のランタイムセッション（PROMPT_ID）の Broker を返す（呼び出し側が後で release）。
    //   2. 未回答の functionCall に executionStatus 'cancelled' の functionResponse が書かれる。
    //   3. チェックポイントがモデル開始フェーズ（HARNESS_MODEL_START_PHASES）に戻り、次のターンが始められる。
    //   4. この関数自身は release しない。
    await parkAtAwaitRuntime('run_shell_command');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const parked = await replacement.authority.harnessRunAuthorization();
      expect(
        parked.status === 'runnable' && parked.checkpoint.continuation.phase,
      ).toBe('await_runtime');
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      // The assistant's functionCall meets a cancelled functionResponse,
      // or the resumed thread's next model round is malformed.
      // assistant の functionCall に cancelled の functionResponse を対応させる。そうしないと再開した
      // スレッドの次のモデル呼び出しが不正な形（呼び出しに対する応答が欠けた履歴）になる。
      const projected = await replacement.sink.project();
      const response = projected
        .filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        )
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse)
        .find(Boolean);
      expect(response).toMatchObject({
        id: 'call-1',
        name: 'run_shell_command',
      });
      expect(response?.response).toMatchObject({
        executionStatus: 'cancelled',
      });
      // The durable wait is gone: the phase the next turn reads starts a
      // model request again.
      // 永続的な待ちは消えた。次のターンが読むフェーズは、再びモデルへのリクエストから始まる。
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable')
        expect(
          HARNESS_MODEL_START_PHASES.has(
            authorization.checkpoint.continuation.phase,
          ),
        ).toBe(true);
      // The lease hands back only after the caller's terminal record is
      // durable, so it is not this helper's to release.
      // リースは呼び出し側の終端レコードが永続化された後にだけ返却されるので、このヘルパーが release する
      // ものではない。
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】ファイル履歴（hosted-file-history.ts。/undo 等のためのスナップショット）に、中断ターンの
  // pendingTurn（そのターンの履歴を確定させる義務）が残っている場合、settleInterruptedTurnRuntime が
  // それを null に戻すことを確認（スナップショット自体は保持）。マーカーが残ると、以降のセッション
  // 読み込みがそのマーカーを理由に拒否され続ける（ソース側コメントより）。
  it('drops the interrupted turn’s pending file-history obligation', async () => {
    await parkAtAwaitRuntime('write_file', true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const replacement = await open('boot-2', false);
    try {
      await commitHostedFileHistory(replacement, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(
        (await readHostedFileHistory(replacement))?.pendingTurn,
      ).toBeNull();
    } finally {
      await replacement.close();
    }
  });

  it('hands the runtime back even on a retry that already left the wait', async () => {
    // A settlement split across attempts — the first pass stopped and
    // settled the executions, the second's checkpoint says model-start —
    // still owes the dead turn's runtime session, or the F9 lease leak
    // returns on exactly that shape (R6/R8 P1).
    // 複数の試行に分かれた決着（1 回目で実行を止めて決着させ、2 回目のチェックポイントはモデル開始を示す）
    // でも、死んだターンのランタイムセッションを返却する責任は残る。そうしないと、まさにこの形で
    // F9 のリース漏れが再発する（R6/R8 P1）。
    // 【補足】status が呼ばれない（止めるものは無い）のに、返却用の broker（PROMPT_ID）は返されることを確認。
    await parkAtAwaitRuntime('write_file', false, true);
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    const replacement = await open('boot-2', false);
    try {
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      expect(status).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】駐車中のチェックポイントとは別のプロンプト ID を指定した場合は、他人のターンに触れず
  // 何も止めずに { kind: 'ready' }（broker 無し）を返すことを確認。
  it('owns only the interrupted turn it names', async () => {
    await parkAtAwaitRuntime();
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    const replacement = await open('boot-2', false);
    try {
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: '44444444-4444-4444-8444-444444444444',
          brokerOptions,
          toolProfile: true,
        }),
      ).resolves.toEqual({ kind: 'ready' });
      expect(status).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】停止を証明できない（status が 'unknown' のまま）場合は throw し、tool_result も書かないことを確認。
  // ターンは回復フリート（recovery fleet＝回復を担当する仕組み）側に残し、後で再試行させる。
  it('keeps a turn with the recovery fleet when the stop cannot be proven', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'unknown',
    });
    const replacement = await open('boot-2', false);
    try {
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).rejects.toThrow('unknown');
      // Nothing settles on the refused path.
      // 拒否された経路では何も決着しない。
      const projected = await replacement.sink.project();
      expect(
        projected.filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it('refuses the settle whose own park verification faulted after the stop', async () => {
    // R9-2: the settle re-reads the authorization after a stop loop that
    // can block for 30 s per execution — a transient Store fault there
    // journaled nothing, so the settle is a retry-inviting failure, never
    // a completed one the tail and the caller's terminal record may build
    // on.
    // R9-2: 決着処理は、実行ごとに最大 30 秒ブロックしうる停止ループの後で実行許可を読み直す。そこでの
    // 一時的なストア障害は何もジャーナルに書いていないので、その決着は「再試行を促す失敗」であり、
    // 後続処理（tail）や呼び出し側の終端レコードが前提にしてよい「完了」ではない。
    // 【補足】LocalManagedSessionAuthority.prototype をモックして読み取り回数を数え、3 回目
    // （決着処理自身の再読込）だけ 503 由来の一時的 blocked を返す。それ以外は original.call(this) で本物を呼ぶ。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const replacement = await open('boot-2', false);
    try {
      const original =
        LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
      let authorizationReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        authorizationReads += 1;
        // The outer verdict and the stop's read pass; the settle's own
        // re-read is the one that faults.
        // 外側の判定と停止処理の読み取りは通り、決着処理自身の再読込で障害が起きる。
        if (authorizationReads === 3)
          return {
            status: 'blocked',
            reason: 'missing_state',
            message: 'Session Store answered 503',
          } as never;
        return original.call(this);
      });
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).rejects.toThrow(
        'Interrupted turn settle cannot verify the park (authorization not runnable).',
      );
      // Nothing settled on the refused path: no tool_result, and the
      // parked checkpoint still waits for the retry.
      // 拒否された経路では何も決着していない。tool_result は無く、駐車中のチェックポイントは再試行を待ち続ける。
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it('answers an unobserved execution’s owed call with the honest unknown when the settle journaled nothing', async () => {
    // R9-3: the stop accepted the Broker's terminal fence — no stop was
    // observed — and the settle's own re-read saw the checkpoint name a
    // different Turn, a legitimate noop that journaled nothing. The
    // abandoned-call tail still owes the dead Turn's dangling
    // functionCall an answer, and it must not certify the cancellation
    // nobody witnessed.
    // R9-3: 停止処理は Broker の終端の柵（abandoned）を受け入れた＝停止は観測されていない。さらに決着処理
    // 自身の再読込では、チェックポイントが別のターンを指していた（正当な何もしない分岐で、何もジャーナルに
    // 書かれない）。それでも後続の「放棄された呼び出しへの回答（abandoned-call tail）」は、死んだターンの
    // 宙ぶらりんの functionCall に回答する義務を負い、しかも誰も目撃していない取り消しを認定してはならない。
    // 【補足】期待結果: tool_result が 1 件、executionStatus 'unknown'、エラー文に 'could not be observed'
    // を含み、'cancelled with its owner'（停止を目撃した場合の文言）は含まない。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const replacement = await open('boot-2', false);
    try {
      // The assistant's durable functionCall the parked checkpoint points
      // at: the tail re-derives what the dead Turn owes from the journal.
      // 駐車中チェックポイントが指す、永続化済みの assistant の functionCall。後続処理は死んだターンが
      // 何を負っているかをジャーナルから導き直す。
      await replacement.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'write_file',
                args: { file_path: '0.txt', content: 'x' },
              },
            },
          ],
        },
      });
      const original =
        LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
      let authorizationReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        authorizationReads += 1;
        const verdict = await original.call(this);
        // The settle's own re-read: the checkpoint moved to a different
        // Turn during the stop.
        // 決着処理自身の再読込（3 回目）: 停止の間にチェックポイントが別のターンへ移った、という状況を作る。
        // 【補足】スプレッド構文 `...verdict` で元の判定をコピーし、identity.turnId だけを差し替えている。
        if (authorizationReads === 3 && verdict.status === 'runnable')
          return {
            ...verdict,
            checkpoint: {
              ...verdict.checkpoint,
              identity: {
                ...verdict.checkpoint.identity,
                turnId: '44444444-4444-4444-8444-444444444444',
              },
            },
          };
        return verdict;
      });
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      expect(String(response?.['error'])).not.toContain(
        'cancelled with its owner',
      );
    } finally {
      await replacement.close();
    }
  });

  it('answers a mixed batch per item: the fenced execution unknown, the witnessed stop cancelled', async () => {
    // R11-2: the abandoned-call tail's per-item discrimination has no
    // other mixed-batch witness — flattening it to a batch-level flag
    // would certify "could not be observed" for a stop that WAS
    // witnessed, the inverse of the harm this PR exists to fix.
    // R11-2: 放棄された呼び出しへの回答が「項目ごと」に区別することを確かめる、混在バッチの唯一の証拠テスト。
    // バッチ単位のフラグに平坦化すると、実際に目撃された停止についてまで「観測できなかった」と認定してしまう。
    // これはこの PR が直そうとしている害の逆向き版である。
    // 【補足】call-1（EXECUTION_ID）は abandoned → unknown / 'could not be observed'、
    // call-2（exec-2）は settled＝停止を目撃 → cancelled / 'The tool call never ran' になることを確認。
    await parkAtAwaitRuntime('write_file', false, false, true, 'exec-2');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (executionCallId) =>
        ({
          state: executionCallId === EXECUTION_ID ? 'abandoned' : 'settled',
        }) as never,
    );
    const replacement = await open('boot-2', false);
    try {
      // The assistant's durable functionCalls the parked checkpoint points
      // at: the tail re-derives what the dead Turn owes from the journal.
      // 駐車中チェックポイントが指す、永続化済みの assistant の functionCall 群（2 件）。後続処理は
      // 死んだターンが何を負っているかをジャーナルから導き直す。
      await replacement.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'write_file',
                args: { file_path: '0.txt', content: 'x' },
              },
            },
            {
              functionCall: {
                id: 'call-2',
                name: 'write_file',
                args: { file_path: '1.txt', content: 'x' },
              },
            },
          ],
        },
      });
      const original =
        LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
      let authorizationReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        authorizationReads += 1;
        const verdict = await original.call(this);
        // The settle's own re-read: the checkpoint moved to a different
        // Turn during the stop, so the settle journaled nothing and the
        // tail owes both calls.
        // 決着処理自身の再読込: 停止の間にチェックポイントが別ターンへ移ったので、決着処理は何も書かず、
        // 後続処理が両方の呼び出しに回答する義務を負う。
        if (authorizationReads === 3 && verdict.status === 'runnable')
          return {
            ...verdict,
            checkpoint: {
              ...verdict.checkpoint,
              identity: {
                ...verdict.checkpoint.identity,
                turnId: '44444444-4444-4444-8444-444444444444',
              },
            },
          };
        return verdict;
      });
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(2);
      const byCall = new Map(
        journaled
          .flatMap((entry) => entry.message?.parts ?? [])
          .map((part) => [
            part.functionResponse?.id,
            part.functionResponse?.response as
              | Record<string, unknown>
              | undefined,
          ]),
      );
      const fenced = byCall.get('call-1');
      expect(fenced?.['executionStatus']).toBe('unknown');
      expect(String(fenced?.['error'])).toContain('could not be observed');
      const witnessed = byCall.get('call-2');
      expect(witnessed?.['executionStatus']).toBe('cancelled');
      expect(String(witnessed?.['error'])).toContain('The tool call never ran');
    } finally {
      await replacement.close();
    }
  });

  it.each([
    { message: 'Session Store answered 503', errorClass: Error },
    { message: undefined, errorClass: RecoveryDeclined },
  ])(
    'refuses to settle over a checkpoint it cannot verify (message=$message)',
    async ({ message, errorClass }) => {
      // A faulting Store read erases into a blocked/missing_state verdict;
      // treated as "no wait", the settlement would report a live execution
      // cancelled and wedge the Session it claims to unblock (R4 P1). The
      // transient shape is an ordinary fault the caller may retry; only a
      // durable verdict declines outright (R6 P1).
      // 障害を起こしたストア読み取りは blocked/missing_state の判定にまとめられてしまう。これを「待ち無し」と
      // 扱うと、決着処理はまだ生きている実行を cancelled と報告し、解除するはずのセッションを逆に詰まらせる
      // （R4 P1）。一時的な形（message 付き）は呼び出し側が再試行してよい通常の障害（Error）であり、
      // 永続的な判定（message 無し）だけが即座に拒否（RecoveryDeclined）となる（R6 P1）。
      // 【補足】どちらの場合も Broker の status/cancel を呼ばず、tool_result も書かないことを確認。
      await parkAtAwaitRuntime();
      const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
      const cancel = vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel');
      const replacement = await open('boot-2', false);
      try {
        vi.spyOn(
          replacement.authority,
          'harnessRunAuthorization',
        ).mockResolvedValue({
          status: 'blocked',
          reason: 'missing_state',
          ...(message === undefined ? {} : { message }),
        } as never);
        await expect(
          settleInterruptedTurnRuntime({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            toolProfile: true,
          }),
        ).rejects.toThrow(errorClass);
        expect(status).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();
        const projected = await replacement.sink.project();
        expect(
          projected.filter(
            (entry) =>
              entry.daemonPromptId === PROMPT_ID &&
              entry.type === 'tool_result',
          ),
        ).toHaveLength(0);
      } finally {
        await replacement.close();
      }
    },
  );

  it('holds an interrupted turn that waits on its approval', async () => {
    // A durable approval outlives its owner: the helper neither settles
    // over it nor lets the caller block the Session — the approval's own
    // resolve route must stay usable (R4 P1).
    // 永続的な承認は所有者より長生きする。このヘルパーはその上から決着させず、呼び出し側にセッションを
    // ブロックさせることもない。承認自身の解決ルート（ユーザーが allow/deny を返す API）が使えるままで
    // なければならない（R4 P1）。
    // 【補足】期待結果は { kind: 'held' }。Broker には一切触れず、ファイル履歴の pendingTurn も残す。
    await parkAtAwaitAction();
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    const cancel = vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel');
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    const replacement = await open('boot-2', false);
    try {
      await commitHostedFileHistory(replacement, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      const parked = await replacement.authority.harnessRunAuthorization();
      expect(
        parked.status === 'runnable' && parked.checkpoint.continuation.phase,
      ).toBe('await_action');
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).resolves.toEqual({ kind: 'held' });
      expect(status).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      // A held approval is not the dead marker the cleanup drops: the
      // Turn still owns its file history until the decision drives it,
      // and no tool result is faked while the answer is still owed.
      // 保留中の承認は、後始末が破棄する「死んだマーカー」ではない。判断がターンを進めるまでターンは
      // ファイル履歴を所有し続け、回答がまだ負われている間はツール結果を偽造しない。
      expect((await readHostedFileHistory(replacement))?.pendingTurn).toBe(
        PROMPT_ID,
      );
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it.each(['decided', 'expired', 'cancelled'] as const)(
    'advances an approval that ended %s and answers the abandoned call',
    async (state) => {
      // R6 P1: the final Action outlives the dead owner — the wait must
      // advance and the turn settle, never hold again on the next attempt.
      // R6 P1: 最終状態になった Action は死んだ所有者より長生きする。待ちは前に進み、ターンは決着しなければ
      // ならない。次の試行で再び held にしてはならない（永遠に保留されてしまう）。
      // 【補足】期待結果: ready + 返却用 broker、チェックポイントはモデル開始フェーズへ、call-1 には cancelled の
      // 応答が 1 件だけ（もう一度呼んでも増えない＝再試行安全）、pendingTurn は null。
      await parkAtAwaitAction();
      const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
      const replacement = await open('boot-2', false);
      try {
        await commitHostedFileHistory(replacement, {
          schemaVersion: 1,
          state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
          pendingTurn: PROMPT_ID,
          pendingUndo: null,
        });
        await endAction(replacement, state);
        const runtime = await settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        });
        expect(runtime.kind).toBe('ready');
        if (runtime.kind !== 'ready')
          throw new Error('expected a ready verdict');
        // F9: the turn acquired its Workspace before it asked — the
        // verdict hands its promptId-named runtime session back for the
        // caller to release, exactly like the await_runtime arm.
        // F9: ターンは承認を求める前にワークスペースを acquire していた。判定は、promptId 名のランタイム
        // セッションを呼び出し側が release できるよう返す。await_runtime 分岐とまったく同じ。
        expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
        expect(status).not.toHaveBeenCalled();
        // The durable wait moved past await_action into a phase the
        // terminal record can advance from.
        // 永続的な待ちは await_action を越え、終端レコードが進められるフェーズに移った。
        const authorization =
          await replacement.authority.harnessRunAuthorization();
        expect(authorization.status).toBe('runnable');
        if (authorization.status === 'runnable')
          expect(
            HARNESS_MODEL_START_PHASES.has(
              authorization.checkpoint.continuation.phase,
            ),
          ).toBe(true);
        // call-1 meets a cancelled response — and exactly once on retry.
        // call-1 には cancelled の応答が対応する。再試行しても 1 回だけ。
        const owed = () =>
          replacement.sink
            .project()
            .then((projected) =>
              projected.filter(
                (entry) =>
                  entry.daemonPromptId === PROMPT_ID &&
                  entry.type === 'tool_result',
              ),
            );
        expect(await owed()).toHaveLength(1);
        expect(
          (await owed())[0]!.message?.parts?.[0]?.functionResponse?.response,
        ).toMatchObject({ executionStatus: 'cancelled' });
        expect(
          (await readHostedFileHistory(replacement))?.pendingTurn,
        ).toBeNull();
        await settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        });
        expect(await owed()).toHaveLength(1);
      } finally {
        await replacement.close();
      }
    },
  );

  it('expires an unanswered approval the interrupted owner stopped timing', async () => {
    // R6 P1: the original waiter's expiry timer died with the Harness, so
    // a still-requested Action whose durable deadline already passed must
    // expire here — a still-live deadline keeps holding.
    // R6 P1: 元の待ち手の期限切れタイマー（setTimeout 等のメモリー上のタイマー）はハーネスとともに死んだ。
    // そのため、まだ requested のままで永続的な期限が既に過ぎた Action は、ここで expired にしなければ
    // ならない（誰も期限切れにしてくれないため）。期限がまだ生きていれば held を続ける（次のテスト）。
    await parkAtAwaitAction(Date.now() - 1_000);
    const replacement = await open('boot-2', false);
    try {
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      expect(replacement.authority.action(ACTION_ID)?.state).toBe('expired');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      // The abandoned call meets the same cancelled response the other
      // endings write.
      // 放棄された呼び出しには、他の終わり方（decided/cancelled）と同じ cancelled の応答が書かれる。
      const response = (await replacement.sink.project())
        .filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        )
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse)
        .find(Boolean);
      expect(response?.response).toMatchObject({
        executionStatus: 'cancelled',
      });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】上のテストの対。期限が 1 時間後でまだ生きている承認は held のままで、Action も requested のまま。
  it('holds an unanswered approval whose deadline still lives', async () => {
    await parkAtAwaitAction(Date.now() + 3_600_000);
    const replacement = await open('boot-2', false);
    try {
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).resolves.toEqual({ kind: 'held' });
      expect(replacement.authority.action(ACTION_ID)?.state).toBe('requested');
    } finally {
      await replacement.close();
    }
  });

  it('clears the pending marker on a retry that already left the wait', async () => {
    // First attempt stopped and settled the executions, then died before
    // the history cleanup: the retry's checkpoint is already results_ready,
    // and dropping the marker must not depend on the durable wait still
    // being there (R4 P1 retry arm).
    // 1 回目の試行は実行を止めて決着させた後、履歴の後始末の前に死んだ。再試行時のチェックポイントは既に
    // results_ready であり、マーカーの破棄は永続的な待ちがまだあることに依存してはならない（R4 P1 の再試行分岐）。
    // 【補足】settleParkedTurnCancelled で 1 回目の決着を再現し、その後に pendingTurn を書いてから
    // settleInterruptedTurnRuntime を呼んでいる。
    await parkAtAwaitRuntime('write_file', true);
    const replacement = await open('boot-2', false);
    try {
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
      });
      const settledAuthorization =
        await replacement.authority.harnessRunAuthorization();
      expect(
        settledAuthorization.status === 'runnable' &&
          settledAuthorization.checkpoint.continuation.phase,
      ).toBe('results_ready');
      await commitHostedFileHistory(replacement, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      // The retry owes the handback too, or exactly this shape re-leaks
      // the Workspace (R8 P1).
      // 再試行も返却の責任を負う。そうしないと、まさにこの形でワークスペースが再び漏れる（R8 P1）。
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      expect(status).not.toHaveBeenCalled();
      expect(
        (await readHostedFileHistory(replacement))?.pendingTurn,
      ).toBeNull();
    } finally {
      await replacement.close();
    }
  });

  it('hands the runtime back for a turn that died before its checkpoint bound its identity (F13)', async () => {
    // The acquire-first window: the tool owned the Workspace before any
    // checkpoint named the turn — a file-history marker is the durable
    // trace, and a release against a never-acquired session only ever
    // answers 404, which the caller already tolerates.
    // 「先に acquire する」隙間: どのチェックポイントもターンを名指す前に、ツールがワークスペースを所有していた。
    // ファイル履歴のマーカー（pendingTurn）が唯一の永続的な痕跡であり、もし実際には acquire されていない
    // セッションに release しても 404 が返るだけで、呼び出し側はそれを既に許容している。
    // 【補足】つまり「返却し忘れて漏れる」より「不要な release で 404」の方が安全という判断。
    // toolProfile: false で呼んでも、マーカーを根拠に PROMPT_ID の broker を返すことを確認する。
    const session = await open('boot-1', true);
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'write a file' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    // The turn answered with its call and died while acquiring the
    // Workspace — before a checkpoint could name it.
    // ターンはモデルの呼び出し（functionCall）で応答し、ワークスペースを acquire している最中に死んだ。
    // チェックポイントがそれを名指す前のこと。
    await session.sink.write({
      uuid: 'assistant-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'assistant',
      cwd: root,
      version: 'hosted-harness/1',
      daemonPromptId: PROMPT_ID,
      message: {
        role: 'assistant',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: 'write_file',
              args: { file_path: '0.txt', content: 'x' },
            },
          },
        ],
      },
    });
    await commitHostedFileHistory(session, {
      schemaVersion: 1,
      state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
      pendingTurn: PROMPT_ID,
      pendingUndo: null,
    });
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    const replacement = await open('boot-2', false);
    try {
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: false,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      expect(
        (await readHostedFileHistory(replacement))?.pendingTurn,
      ).toBeNull();
    } finally {
      await replacement.close();
    }
  });

  it('hands the runtime back when the settlement itself split across attempts', async () => {
    // The F9 retry shape, verbatim: the first call advanced the wait and
    // died inside the answer writes; the second one's checkpoint is no
    // longer await_action, so the handback must not be keyed on the phase
    // (R8 P1). The cancelled response is written exactly once.
    // F9 の再試行の形そのもの: 1 回目の呼び出しは待ちを進めた後、回答の書き込み中に死んだ。2 回目の
    // チェックポイントはもう await_action ではないので、返却をフェーズに基づいて判断してはならない（R8 P1）。
    // cancelled の応答はちょうど 1 回だけ書かれる。
    // 【補足】sink.write を mockRejectedValueOnce で 1 回だけ失敗させ（'store flap'＝ストアの一時的な揺らぎ）、
    // mockRestore で元に戻してから 2 回目を呼んでいる。
    await parkAtAwaitAction();
    const replacement = await open('boot-2', false);
    try {
      await endAction(replacement, 'decided');
      const writes = vi.spyOn(replacement.sink, 'write');
      writes.mockRejectedValueOnce(new Error('store flap'));
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).rejects.toThrow('store flap');
      const mid = await replacement.authority.harnessRunAuthorization();
      expect(
        mid.status === 'runnable' && mid.checkpoint.continuation.phase,
      ).toBe('model_output_committed');
      writes.mockRestore();
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      const owed = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(owed).toHaveLength(1);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】回復時に再実行したツールの出力が巨大（2 MiB）でも、読み込み全体を失敗させず、出力を省略
  // （outputOmitted）した結果をジャーナルに書いて results_ready に進めることを確認。
  it('omits an oversized settled output instead of failing the load', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'x'.repeat(2 * 1024 * 1024) }],
    } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      expect(recovered!.report.phase).toBe('results_ready');
      const projected = await replacement.sink.project();
      const result = projected.find(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(JSON.stringify(result)).toContain('outputOmitted');
    } finally {
      await replacement.close();
    }
  });

  it.each([
    { toolName: 'write_file', resident: false },
    { toolName: 'read_file', resident: false },
    { toolName: 'read_file', resident: true },
    { toolName: 'glob', resident: false },
  ])(
    'bounds an oversized recovered $toolName output without replaying it again (resident=$resident)',
    // 【補足】ツールごとの巨大出力の扱いを検証する。深いパス 100 件の長い出力を返させ、次を確認:
    //   1. execute は 1 回だけ（巨大出力を理由に再実行＝replay しない）。
    //   2. ジャーナルの tool_result とチェックポイントの outcomeRef（結果リソース）の両方が
    //      HTTP ストアのインライン上限（maxInlineResourceBytes）以下で、内容が一致する。
    //   3. glob は先頭部分を残して切り詰め（outputTruncated）、「パターンかパスを絞れ」と案内する。
    //   4. それ以外は全体を省略（outputOmitted）。read_file は範囲指定（offset/limit）を案内し、
    //      非常駐（non-resident）ワークスペースでは PDF の pages 範囲も案内する。
    // capabilityDigest は getter なので vi.spyOn(..., 'capabilityDigest', 'get') でモックしている。
    // 常駐（resident）ワークスペースかどうかで、使えるツール入力（pages の有無）が変わる。
    async ({ toolName, resident }) => {
      const readFileInput = resident
        ? { file_path: '0.txt' }
        : { file_path: '0.pdf', pages: '1-3' };
      await parkAtAwaitRuntime(
        toolName,
        false,
        false,
        true,
        undefined,
        PROMPT_ID,
        readFileInput,
      );
      const paths = Array.from(
        { length: 100 },
        (_, index) => 'nested/'.repeat(120) + `file-${index}.ts`,
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'capabilityDigest',
        'get',
      ).mockReturnValue(
        resident
          ? RESIDENT_WORKSPACE_CAPABILITY_DIGEST
          : WORKSPACE_CAPABILITY_DIGEST,
      );
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: paths.join('\n') }],
        } as never);
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: false,
          }),
        );
        expect(recovered.report.phase).toBe('results_ready');
        expect(execute).toHaveBeenCalledTimes(1);
        const projected = await replacement.sink.project();
        const result = projected.find(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        );
        const limit =
          HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
          limit,
        );
        const response =
          result?.message?.parts?.[0]?.functionResponse?.response;
        expect(response?.['executionStatus']).toBe('success');
        const authorization =
          await replacement.authority.harnessRunAuthorization();
        expect(authorization.status).toBe('runnable');
        if (authorization.status !== 'runnable')
          throw new Error('not runnable');
        const outcomeRef = authorization.checkpoint.tools?.items[0]?.outcomeRef;
        expect(outcomeRef).toBeDefined();
        const outcome = await replacement.resources.read(outcomeRef!);
        expect(outcome.byteLength).toBeLessThanOrEqual(limit);
        expect(
          JSON.parse(outcome.toString('utf8')).functionResponse.response,
        ).toEqual(response);
        if (toolName === 'glob') {
          expect(response?.['outputTruncated']).toBe(true);
          expect(response?.['outputOmitted']).toBeUndefined();
          expect(response?.['output']).toContain(paths[0]);
          expect(response?.['output']).not.toContain(paths.at(-1));
          expect(response?.['output']).toContain('Narrow the pattern or path.');
        } else {
          expect(response?.['outputOmitted']).toBe(true);
          expect(response?.['outputTruncated']).toBeUndefined();
          expect(JSON.stringify(response)).not.toContain(
            'Narrow the pattern or path.',
          );
          if (toolName === 'read_file') {
            expect(JSON.parse(execute.mock.calls[0][1])).toEqual({
              toolName: 'read_file',
              input: readFileInput,
            });
            expect(response?.['error']).toContain('offset/limit range');
            if (resident) {
              expect(response?.['error']).not.toContain('pages');
            } else {
              expect(response?.['error']).toContain('pages range for PDFs');
            }
          }
        }
      } finally {
        await replacement.close();
      }
    },
  );

  it.each([false, true])(
    'attempts cancellation but refuses a persistently unknown outcome (afterCancel=%s)',
    // 【補足】status が unknown のまま変わらない場合、stopParkedRuntimeExecutions は cancel を 1 回試みるが、
    // 停止を証明できないので 'Runtime execution outcome is unknown.' で throw し（フェイルクローズ）、
    // release もせず、チェックポイントも await_runtime のまま残すことを確認。
    // afterCancel=true は「最初は executing、cancel 後に unknown になる」ケース。
    async (afterCancel) => {
      await parkAtAwaitRuntime();
      const status = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'status')
        .mockResolvedValue({ state: 'unknown' });
      if (afterCancel) status.mockResolvedValueOnce({ state: 'executing' });
      const cancel = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
        .mockResolvedValue();
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      const replacement = await open('boot-2', false);
      try {
        await expect(
          stopParkedRuntimeExecutions({
            session: replacement,
            promptId: PROMPT_ID,
            brokerOptions,
          }),
        ).rejects.toThrow('Runtime execution outcome is unknown.');
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(release).not.toHaveBeenCalled();
        const authorization =
          await replacement.authority.harnessRunAuthorization();
        expect(authorization.status).toBe('runnable');
        if (authorization.status === 'runnable')
          expect(authorization.checkpoint.continuation.phase).toBe(
            'await_runtime',
          );
      } finally {
        await replacement.close();
      }
    },
  );

  // 【補足】最初の status が unknown でも cancel を発行し、その後 cancel_requested → settled と終端状態を
  // 観測できれば停止完了（unobserved は空）とすることを確認。execute（再実行）は決して呼ばない。
  // mockResolvedValueOnce を連鎖させると、呼び出しごとに異なる値を順番に返せる。
  it('cancels an unknown execution only after its original Runtime proves a terminal stop', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValueOnce({ state: 'cancel_requested' })
      .mockResolvedValue({ state: 'settled' });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const stopped = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(EXECUTION_ID);
      expect(stopped.unobserved.size).toBe(0);
      expect(execute).not.toHaveBeenCalled();
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: stopped.unobserved,
      });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】status が abandoned（終端の柵）なら cancel せずに停止完了として受け入れるが、その実行は
  // unobserved 集合に入り、settleParkedTurnCancelled は 'cancelled' ではなく正直な 'unknown'
  // （'could not be observed'）をジャーナルに書くことを確認。
  it('accepts a terminally abandoned record as cancellation-complete', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      // The Broker fenced the record permanently, so neither a cancel nor
      // the terminal poll could ever observe more: accepted without proof
      // of a stop, unlike a still-reconcilable unknown — and unlike the old
      // sentinel fold, never read back as "the Broker never knew it".
      // Broker はレコードを恒久的にフェンスしたので、cancel も終端ポーリングもそれ以上は何も観測できない。
      // そのため停止の証明なしで受け入れる（まだ照合可能な unknown とは違う）。また、以前の番兵値への
      // 畳み込みとも違い、「Broker はそれを知らなかった」とは決して読み返さない。
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).not.toHaveBeenCalled();
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable')
        expect(authorization.checkpoint.continuation.phase).toBe(
          'await_runtime',
        );
      // The fence ends the wait, but no stop was observed: the settle must
      // journal an honest unobservable outcome for it — never the cancelled
      // record a proved stop earns.
      // 柵は待ちを終わらせるが、停止は観測されていない。決着処理はそれについて正直な「観測不能」の結果を
      // ジャーナルに書かねばならず、停止が証明された場合にだけ得られる cancelled の記録にしてはならない。
      expect([...unobserved]).toEqual([EXECUTION_ID]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      expect(String(response?.['error'])).not.toContain(
        'cancelled with its owner',
      );
      const settled = await replacement.authority.harnessRunAuthorization();
      expect(settled.status).toBe('runnable');
      if (settled.status === 'runnable')
        expect(settled.checkpoint.continuation.phase).not.toBe('await_runtime');
    } finally {
      await replacement.close();
    }
  });

  // 【補足】上のテストの対。cancel 後に settled を観測できた（停止を証明した）場合は、unobserved が空で、
  // 'cancelled with its owner' の cancelled 結果がジャーナルに書かれることを確認。
  it('journals a proved stop as cancelled with its owner', async () => {
    await parkAtAwaitRuntime();
    let stopped = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => ({ state: stopped ? 'settled' : 'executing' }),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      async () => {
        stopped = true;
      },
    );
    const replacement = await open('boot-2', false);
    try {
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      // The stop was observed: nothing lands in the unobserved set, and the
      // settle certifies the cancellation.
      // 停止は観測された。unobserved 集合には何も入らず、決着処理は取り消しを認定する。
      expect(unobserved.size).toBe(0);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('cancelled');
      expect(String(response?.['error'])).toContain('cancelled with its owner');
    } finally {
      await replacement.close();
    }
  });

  // 【補足】cancel 後のポーリング中に abandoned（終端の柵）が返った場合、ループを抜けて停止完了とし、
  // その実行を unobserved に入れることを確認（続いて settle が unknown を書く）。
  it('breaks the terminal poll when an execution is fenced abandoned after the cancel', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValue({ state: 'abandoned' });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      // Loss evidence arriving late must still end the stop: a poll that
      // does not break here spins the full 30 s deadline and throws.
      // 喪失の証拠が遅れて届いても停止は終わらなければならない。ここでループを抜けないポーリングは、
      // 30 秒の期限いっぱいまで回り続けて throw してしまう。
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      // The stop was accepted on the terminal fence alone, so the execution
      // lands in the unobserved set — and the settle journals an honest
      // unknown for it rather than a cancelled nobody witnessed.
      // 停止は終端の柵だけを根拠に受け入れられたので、その実行は unobserved 集合に入る。決着処理は、
      // 誰も目撃していない cancelled ではなく、正直な unknown をジャーナルに書く。
      expect([...unobserved]).toEqual([EXECUTION_ID]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('counts an execution that vanishes mid-cancel as unobserved', async () => {
    await parkAtAwaitRuntime();
    // The pre-cancel read proves the Broker knew the execution; the record
    // then vanishes (a reclaimed owner answers a definitive not-found, not
    // a terminal fence) before the first post-cancel poll.
    // cancel 前の読み取りで、Broker がその実行を知っていたことは証明される。その後、最初の cancel 後
    // ポーリングより前にレコードが消える（回収された所有者は終端の柵ではなく、確定的な not-found
    // ＝status() が undefined を返す、と答える）。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValue(undefined);
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      // A record the Broker knew one read earlier and then lost is not a
      // witnessed stop: it joins the fenced executions in the unobserved
      // set instead of being certified as a cancellation.
      // 1 回前の読み取りでは Broker が知っていたのにその後失われたレコードは、目撃された停止ではない。
      // 取り消しとして認定されず、柵が立った実行と同様に unobserved 集合に入る。
      expect([...unobserved]).toEqual([EXECUTION_ID]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      expect(String(response?.['error'])).not.toContain(
        'cancelled with its owner',
      );
    } finally {
      await replacement.close();
    }
  });

  it('publishes the journaled unobserved outcome on a compensating retry', async () => {
    // 【補足】決着処理が「ジャーナル書き込み後・チェックポイント確定前」に失敗し、再試行した場合の検証。
    // 手順:
    //   1. 1 回目の停止で実行が unobserved に数えられる。
    //   2. 1 回目の settle は tool_result（unknown）を書いた直後、commitCheckpoint を 1 回だけ失敗させて throw。
    //   3. 2 回目の停止では Broker が既にレコードを回収しているので「既に停止済み」と読まれ、unobserved は空。
    //   4. それでも 2 回目の settle が発行する結果（managed-tool-outcome リソース）は、ジャーナルに既にある
    //      正直な unknown と同じでなければならず、tool_result は合計 1 件（重複排除）であること。
    // publish と commitCheckpoint（非公開メソッドなので `as never` / `as unknown as {...}` で型を回避）を
    // prototype ごとモックし、本物の処理は original.call/apply で呼び出している。
    await parkAtAwaitRuntime();
    // Attempt 1 reads the execution pre-cancel, then its record vanishes
    // before the first post-cancel poll: the stop counts it unobserved.
    // 試行 1 は cancel 前に実行を読み、最初の cancel 後ポーリングの前にレコードが消える。
    // 停止処理はそれを unobserved として数える。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const first = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect([...first.unobserved]).toEqual([EXECUTION_ID]);
      const published: Buffer[] = [];
      const publishOriginal =
        LocalManagedSessionResourceStore.prototype.publish;
      vi.spyOn(
        LocalManagedSessionResourceStore.prototype,
        'publish',
      ).mockImplementation(async function (
        this: LocalManagedSessionResourceStore,
        type,
        bytes,
      ) {
        if (type === 'managed-tool-outcome') published.push(bytes);
        return publishOriginal.call(this, type, bytes);
      });
      // Fail the first settle after its journal write: the tool_result is
      // durable while the checkpoint item stays in_progress.
      // 1 回目の決着をジャーナル書き込みの後で失敗させる。tool_result は永続化済みだが、
      // チェックポイントの項目は in_progress のまま残る。
      let failCommit = true;
      const commitOriginal = (
        LocalManagedSessionAuthority.prototype as unknown as {
          commitCheckpoint: (
            this: LocalManagedSessionAuthority,
            ...args: unknown[]
          ) => Promise<unknown>;
        }
      ).commitCheckpoint;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'commitCheckpoint' as never,
      ).mockImplementation(async function (
        this: LocalManagedSessionAuthority,
        ...args: unknown[]
      ) {
        if (failCommit) {
          failCommit = false;
          throw new Error('checkpoint commit rejected');
        }
        return commitOriginal.apply(this, args);
      });
      await expect(
        settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          unobserved: first.unobserved,
        }),
      ).rejects.toThrow('checkpoint commit rejected');
      // Attempt 2: the reclaimed record reads as already-stopped to the
      // fresh stop, so the retry carries an empty unobserved set — but the
      // outcome it publishes must stay the honest one the journal already
      // carries, not a witnessed cancellation recomputed from this
      // attempt's reads.
      // 試行 2: 新しい停止処理には、回収済みのレコードが「既に停止済み」と読める。そのため再試行は空の
      // unobserved 集合を持つ。しかし発行する結果は、この試行の読み取りから計算し直した「目撃された取り消し」
      // ではなく、ジャーナルが既に持っている正直な結果のままでなければならない。
      const second = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(second.unobserved.size).toBe(0);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: second.unobserved,
      });
      const outcomes = published.map(
        (bytes) =>
          JSON.parse(bytes.toString()) as {
            functionResponse?: { response?: Record<string, unknown> };
          },
      );
      expect(outcomes).toHaveLength(2);
      for (const outcome of outcomes)
        expect(outcome.functionResponse?.response?.['executionStatus']).toBe(
          'unknown',
        );
      // The dedup still holds: one durable tool_result total.
      // 重複排除は維持される。永続化された tool_result は合計 1 件。
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose post-cancel poll reads unknown into the retry', async () => {
    // R8-1: the throw exits of the stop loop are terminal exits too — the
    // id must land in the caller's carry before the throw, or the retry
    // reads the reclaimed record as already-stopped and certifies a
    // cancellation nobody witnessed.
    // R8-1: 停止ループの throw による出口も終端の出口である。throw の前に ID を呼び出し側の持ち越し集合
    // （carryUnobservedInto）に入れなければならない。そうしないと、再試行は回収済みのレコードを
    // 「既に停止済み」と読み、誰も目撃していない取り消しを認定してしまう。
    // 【補足】以降の「carries ...」テスト群は、停止処理が throw するさまざまな出口（cancel 後 unknown /
    // 30 秒期限 / cancel 後の読み取り失敗 / cancel 前の読み取り失敗 / cancel 前 unknown）のそれぞれで、
    // 呼び出し側が渡した Set に ID が残ることを確認する。再試行では同じ Set を渡し、
    // retry.unobserved がその Set 自体（toBe＝同一インスタンス）であることも確認している。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValueOnce({ state: 'unknown' })
      // Attempt 2: the Broker reclaimed the record.
      // 試行 2: Broker はレコードを回収済み（status() は undefined）。
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('Runtime execution outcome is unknown.');
      expect([...carried]).toEqual([EXECUTION_ID]);
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect(retry.unobserved).toBe(carried);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: carried,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose post-cancel poll hits the deadline into the retry', async () => {
    // R8-1's second throw exit: the 30 s deadline. Same contract as the
    // unknown arm — the id rides the caller's carry across the throw.
    // R8-1 の 2 つ目の throw 出口: 30 秒の期限。unknown 分岐と同じ約束で、ID は throw をまたいで
    // 呼び出し側の持ち越し集合に乗る。
    // 【補足】Date.now をモックして仮想時刻を進め、実際に 30 秒待たずに期限切れを再現している。
    await parkAtAwaitRuntime();
    let currentTime = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    let cancelled = false;
    let recordReclaimed = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => {
        if (recordReclaimed) return undefined;
        // Every post-cancel poll lands past the deadline; the execution
        // never reaches a terminal state.
        // cancel 後のポーリングは毎回期限を過ぎた時刻になり（1 回ごとに 31 秒進める）、実行は終端状態に達しない。
        if (cancelled) currentTime += 31_000;
        return { state: 'executing' };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      async () => {
        cancelled = true;
      },
    );
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow(
        'Runtime execution did not reach a terminal state after cancellation.',
      );
      expect([...carried]).toEqual([EXECUTION_ID]);
      recordReclaimed = true;
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect(retry.unobserved).toBe(carried);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: carried,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose post-cancel status read rejects into the retry', async () => {
    // R9-1: a status() rejection is an exit the loop's own add sites never
    // reach — the id must land in the caller's carry from the read's
    // catch, or the retry reads the reclaimed record as already-stopped
    // and certifies a cancellation nobody witnessed.
    // R9-1: status() の reject（Promise の失敗）は、ループ内の追加箇所が決して到達しない出口である。
    // 読み取りの catch から ID を呼び出し側の持ち越し集合に入れなければならない。そうしないと、再試行は
    // 回収済みのレコードを「既に停止済み」と読み、誰も目撃していない取り消しを認定してしまう。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockRejectedValue(new Error('transient broker error'));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_ID]);
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose pre-cancel status read rejects into the retry', async () => {
    // R9-1's symmetric exit: the read faults before the cancel is even
    // issued, and the carry is the only place the unproven stop survives
    // the throw.
    // R9-1 の対称的な出口: cancel を発行する前に読み取りが失敗する。証明されていない停止が throw を
    // 越えて生き残れる場所は持ち越し集合だけ。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockRejectedValue(
      new Error('transient broker error'),
    );
    const cancel = vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel');
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_ID]);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose pre-cancel read answers unknown into the retry', async () => {
    // The id must land in the caller's carry before the throw, or the retry
    // reads the reclaimed record as already-stopped and certifies a
    // cancellation nobody witnessed.
    // throw の前に ID を呼び出し側の持ち越し集合に入れなければならない。そうしないと、再試行は回収済みの
    // レコードを「既に停止済み」と読み、誰も目撃していない取り消しを認定してしまう。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValueOnce({ state: 'unknown' })
      // Attempt 2: the Broker reclaimed the record.
      // 試行 2: Broker はレコードを回収済み（status() は undefined）。
      .mockResolvedValue(undefined);
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('Runtime execution outcome is unknown.');
      expect([...carried]).toEqual([EXECUTION_ID]);
      expect(cancel).toHaveBeenCalledExactlyOnceWith(EXECUTION_ID);
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect(retry.unobserved).toBe(carried);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: carried,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('prunes a carried execution a later attempt positively witnesses settled', async () => {
    // R10-3: the carry is add-only at every other exit, so a transient
    // fault's id must leave the carry when a later attempt positively
    // witnesses the stop — otherwise the settle journals a Broker fence
    // that never happened. Two parked executions pin both prune sites:
    // EXECUTION_ID at the pre-cancel read, EXECUTION_2 at the post-cancel
    // poll.
    // R10-3: 持ち越し集合は他のすべての出口で追加のみ（add-only）なので、一時的な障害で入った ID は、
    // 後の試行が停止を積極的に目撃したときに集合から外さなければならない。そうしないと決着処理は、
    // 実際には起きていない Broker の柵（観測不能）をジャーナルに書いてしまう。2 つの駐車中の実行で
    // 両方の削除箇所を固定する: EXECUTION_ID は cancel 前の読み取り、EXECUTION_2 は cancel 後のポーリング。
    // 【補足】statuses は実行 ID ごとの「status() が順に返す値（または投げる Error）」のキュー。
    // shift() で先頭から取り出し、想定外の追加読み取りがあれば Error で気付けるようにしている。
    // 試行 1〜3 を通して carried の中身がどう変わるかを追いかける（最後は空、cancelled が 2 件）。
    const EXECUTION_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await parkAtAwaitRuntime('write_file', false, false, true, EXECUTION_2);
    const statuses: Record<
      string,
      Array<{ state: HostedBrokerExecutionState } | Error>
    > = {
      [EXECUTION_ID]: [
        // Attempt 1: the transient fault that counts the id.
        // 試行 1: ID を数えることになる一時的な障害。
        new Error('transient broker error'),
        // Attempts 2 and 3: the positive pre-cancel witness.
        // 試行 2 と 3: cancel 前の積極的な目撃（settled）。
        { state: 'settled' },
        { state: 'settled' },
      ],
      [EXECUTION_2]: [
        // Attempt 2: executing, then the post-cancel poll faults.
        // 試行 2: executing の後、cancel 後のポーリングで障害。
        { state: 'executing' },
        new Error('transient broker error'),
        // Attempt 3: executing, then the positive post-cancel witness.
        // 試行 3: executing の後、cancel 後の積極的な目撃（settled）。
        { state: 'executing' },
        { state: 'settled' },
      ],
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (executionCallId) => {
        const next = statuses[executionCallId]?.shift();
        if (next === undefined)
          throw new Error(`unexpected status read for ${executionCallId}`);
        if (next instanceof Error) throw next;
        return next;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_ID]);
      // Attempt 2 prunes EXECUTION_ID at the pre-cancel read and counts
      // EXECUTION_2 when its post-cancel poll faults.
      // 試行 2 は cancel 前の読み取りで EXECUTION_ID を集合から外し、cancel 後ポーリングの障害で
      // EXECUTION_2 を数える。
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_2]);
      // Attempt 3 positively witnesses both stops, leaving the carry empty.
      // 試行 3 は両方の停止を積極的に目撃し、持ち越し集合は空になる（よって両方とも cancelled で記録される）。
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect([...carried]).toEqual([]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: retry.unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(2);
      for (const entry of journaled) {
        const response = entry.message?.parts?.[0]?.functionResponse
          ?.response as Record<string, unknown> | undefined;
        expect(response?.['executionStatus']).toBe('cancelled');
        expect(String(response?.['error'])).toContain(
          'cancelled with its owner',
        );
      }
    } finally {
      await replacement.close();
    }
  });

  it('threads the caller-owned unobserved carry through an interrupted-turn settle retry', async () => {
    // The wake funnel retries this helper on the busy cadence, so the
    // R8-1 contract holds one level up: a stop that throws post-cancel
    // hands the counted id to the caller's carry, and the retry that
    // reads the reclaimed record journals the honest unknown.
    // wake の受け口（wake funnel。wake-scheduler.ts）はこのヘルパーを busy 時の周期で再試行するので、
    // R8-1 の約束は 1 つ上の階層（settleInterruptedTurnRuntime）でも成り立つ必要がある。cancel 後に throw
    // した停止は数えた ID を呼び出し側の持ち越し集合に渡し、回収済みのレコードを読んだ再試行は正直な
    // unknown をジャーナルに書く。
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('Runtime execution outcome is unknown.');
      expect([...carried]).toEqual([EXECUTION_ID]);
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
        carryUnobservedInto: carried,
      });
      expect(runtime.kind).toBe('ready');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  // 【補足】駐車前に tool_result が既にジャーナルにある（preJournalResult=true）状態で駆動回復した場合、
  // 重複する書き込みだけを飛ばし、チェックポイントの解決（resolve）は実行して results_ready に進めること、
  // tool_result が 1 件のままであることを確認。二重に書くとモデルへの履歴に同じ結果が 2 回現れる。
  it('does not journal a tool result twice across a recovery retry', async () => {
    await parkAtAwaitRuntime('write_file', true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'done' }],
    } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      // The retry skipped only the duplicate write: the resolve still ran, so
      // the checkpoint reached results_ready and the report says so.
      // 再試行が飛ばしたのは重複する書き込みだけ。解決処理は実行されたので、チェックポイントは
      // results_ready に達し、レポートもそう示す。
      expect(recovered!.report.phase).toBe('results_ready');
      expect(recovered!.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'settled' },
        }),
      ]);
      const results = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(results).toHaveLength(1);
    } finally {
      await replacement.close();
    }
  });

  it.each([false, true])(
    'keeps a shared Runtime owner during recovery (passive=%s)',
    // 【補足】実行が別名の共有ランタイム所有者（'hooks-old-owner'。プロンプト ID と異なるランタイム
    // セッション）に属している場合、回復の両モードがその元の所有者の Broker を使うことを確認。
    // 継続（passive=false）は execute を 1 回、取り消し（passive=true）は status を 1 回呼ぶ。
    // モック内で this.runtimeSessionId を検査し、別のセッションで呼ばれたら失敗させている。
    async (passive) => {
      await parkAtAwaitRuntime(
        'write_file',
        false,
        false,
        true,
        undefined,
        'hooks-old-owner',
      );
      const acquire = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          expect(this.runtimeSessionId).toBe('hooks-old-owner');
        });
      const status = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'status')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          expect(this.runtimeSessionId).toBe('hooks-old-owner');
          return { state: 'executing' };
        });
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          expect(this.runtimeSessionId).toBe('hooks-old-owner');
          return {
            executionStatus: 'success',
            responseParts: [{ text: 'done' }],
          } as never;
        });
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive,
          }),
        );
        expect(recovered?.report.executions[0]?.runtimeSessionId).toBe(
          'hooks-old-owner',
        );
        // Both modes adopt the original owner now: the continuation to
        // re-dispatch into it, the cancellation to read and release it.
        // 今では両モードとも元の所有者を引き取る。継続はそこへ再ディスパッチするため、取り消しはそれを
        // 読んで release するため。
        expect(acquire).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(passive ? 0 : 1);
        expect(status).toHaveBeenCalledTimes(passive ? 1 : 0);
      } finally {
        await replacement.close();
      }
    },
  );

  // 【補足】passive 読み込みのレポートには実行状態だけが載り、結果の中身（ツール出力など）は含まれない
  // ことを toEqual（完全一致）で確認。余計なフィールドがあれば失敗する。
  it('reports only the state, never the result payload, from a passive read', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalled();
      // The adoption is held for the cancel route: loading never releases it.
      // 引き取ったセッションは取り消しルートのために保持する。読み込みでは決して解放しない。
      expect(release).not.toHaveBeenCalled();
      // A passive load only reads: nothing may be journaled for the prompt.
      // passive 読み込みは読むだけ。このプロンプトについて何もジャーナルに書いてはならない。
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
      expect(recovered!.report.executions[0]).toEqual({
        functionCallId: 'call-1',
        toolName: 'write_file',
        executionCallId: EXECUTION_ID,
        runtimeSessionId: PROMPT_ID,
        outcome: 'known',
        status: { state: 'settled' },
      });
    } finally {
      await replacement.close();
    }
  });

  it('adopts the Runtime Session on a passive results_ready load', async () => {
    // The parked turn's executions all settled before the owner died: zero
    // pending, yet the dead owner's Runtime Session still pins the Workspace.
    // 駐車中ターンの実行は所有者の死亡前にすべて決着していた。保留はゼロだが、死んだ所有者の
    // ランタイムセッションはまだワークスペースを押さえている。だから passive でも acquire（引き取り）する。
    // 【補足】ここから末尾までは、acquire したリースを「誰がいつ release するか」の責任分担を検証する。
    //   - passive（取り消し）読み込み: 失敗しても release しない（コーディネーターが再試行するため）。
    //   - 継続読み込み: 失敗の出口で release する（レポートを返さない場合、返却の機会がそこしか無いため）。
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledOnce();
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(recovered.report.phase).toBe('results_ready');
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】passive 読み込みが一時的な障害（status の 1 回目が失敗）で throw しても release せず、
  // 別ワーカー（boot-3）による再試行が同じ ID を再 acquire（サーバー側で冪等）してレポートを作れることを確認。
  it('leaves the adoption owed when a passive load fails transiently', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockRejectedValueOnce(new Error('transient broker error'))
      .mockResolvedValue({ state: 'prepared' });
    const first = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: first,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('transient broker error');
      // No compensation release: a release persists RELEASED and wedges
      // every retried acquire with 409 runtime_session_not_acquirable on the
      // real Broker.
      // 補償の release はしない。release すると RELEASED 状態が永続化され、本物の Broker では以降の
      // 再試行の acquire がすべて 409 runtime_session_not_acquirable で詰まってしまう。
      expect(release).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    // The retried takeover re-acquires the same identity — idempotent
    // server-side — and produces the report.
    // 再試行された引き継ぎは同じ ID を再 acquire し（サーバー側で冪等）、レポートを作る。
    const second = await open('boot-3', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: second,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'prepared' },
        }),
      ]);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  });

  // 【補足】acquire 自体が失敗した場合も、エラーをそのまま伝播し release しないことを確認。
  it('propagates an acquire failure without a compensation release', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockRejectedValue(new Error('broker unreachable'));
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('broker unreachable');
      expect(acquire).toHaveBeenCalledOnce();
      // A lost acquire reply may still have landed READY server-side;
      // releasing here would wedge the retried takeover. Leave it owed.
      // 応答が失われただけで、サーバー側では acquire が成功して READY になっているかもしれない。
      // ここで release すると再試行の引き継ぎが詰まる。返却は保留（owed）のままにしておく。
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】passive 読み込みで、acquire の後の最終的な実行許可の読み直し（2 回目の
  // harnessRunAuthorization）が reject しても release しないことと、再試行で回復できることを確認。
  it('leaves the adoption owed when the final authorization fails on a passive load', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const first = await open('boot-2', false);
    try {
      const authority = first.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          return Promise.reject(new Error('store hiccup'));
        return original();
      });
      await expect(
        recoverHostedRuntimeTurn({
          session: first,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('store hiccup');
      expect(acquire).toHaveBeenCalledOnce();
      // The load route offers the coordinator a retry, so a release here
      // would persist RELEASED and wedge every retried acquire with
      // runtime_session_not_acquirable.
      // 読み込みルートはコーディネーターに再試行を促すので、ここで release すると RELEASED が永続化され、
      // 以降の再試行の acquire がすべて runtime_session_not_acquirable で詰まる。
      expect(release).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    // The retried takeover re-acquires the same identity — idempotent
    // server-side — and produces the report.
    // 再試行された引き継ぎは同じ ID を再 acquire し（サーバー側で冪等）、レポートを作る。
    const second = await open('boot-3', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: second,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  });

  // 【補足】上と同じだが、最終読み直しが reject ではなく「一時的な blocked（message 付き missing_state）」を
  // 返す場合。これも release の理由にならないことを確認。
  it('leaves the adoption owed when the final authorization is not runnable on a passive load', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const first = await open('boot-2', false);
    try {
      const authority = first.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          // A transiently blocked authorization (the erased store read,
          // carrying the authority's message) is not a reason to release:
          // the coordinator retries the load, and a release would wedge it.
          // 一時的に blocked な実行許可（authority の message を伴う、まとめられたストア読み取り失敗）は
          // release の理由にならない。コーディネーターは読み込みを再試行し、release はそれを詰まらせる。
          return Promise.resolve({
            status: 'blocked',
            reason: 'missing_state',
            message: 'the HTTP Managed Session writer is not active.',
          } as never);
        return original();
      });
      await expect(
        recoverHostedRuntimeTurn({
          session: first,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('the HTTP Managed Session writer is not active.');
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    const second = await open('boot-3', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: second,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  });

  it('hands the lease back when the final authorization fails on a continuation load', async () => {
    // The no-pending re-attach shape: the continuation acquires even with
    // nothing left to drive, and this route's failure exits are the only
    // handback that exists when no report is returned.
    // 保留無しで再接続する形: 継続は駆動するものが無くても acquire する。レポートが返らない場合、
    // このルートの失敗の出口が唯一の返却の機会になる。
    // 【補足】passive の場合と逆に、継続読み込みでは失敗時に release が 1 回呼ばれることを確認。
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const authority = replacement.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          return Promise.reject(new Error('store hiccup'));
        return original();
      });
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      ).rejects.toThrow('store hiccup');
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await replacement.close();
    }
  });

  it('hands the lease back when the final authorization is not runnable on a continuation load', async () => {
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const authority = replacement.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          return Promise.resolve({
            status: 'blocked',
            reason: 'missing_state',
          } as never);
        return original();
      });
      // A bare missing_state is the durable absence: the lease is handed
      // back BEFORE the classification, so the decline is the answer.
      // メッセージ無しの missing_state は永続的な欠落。リースは分類の「前に」返却されるので、
      // 答えは（throw ではなく）decline になる。
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await replacement.close();
    }
  });
});

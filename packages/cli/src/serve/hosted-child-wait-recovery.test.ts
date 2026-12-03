/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * #13708: the foreground child wait must be restart-recoverable. A parent
 * that admitted a foreground child and then lost its process wedged every
 * later Turn before this suite's mechanism — recovery could only decline
 * the parked Turn (model_start), the child Session stayed ACTIVE with its
 * result never consumed, and close/delete could never pay the cascade debt
 * because the parent never became attachable again.
 *
 * The suite pins the mechanism's own code: a live authority parks at the
 * durable wait, a replacement authority over the same store classifies
 * through recoverHostedRuntimeTurn, and the settle/fill/resume helpers
 * shared by every settle path fold what the checkpoint still owes. The
 * routes themselves are driven end-to-end — including one wedge minted
 * by the production admission — in hosted-harness-session.takeover-child-waits.test.ts
 * (R1-8); the wedge here is minted by direct harness commits, which the
 * route cases prove reaches the same stored shape.
 *
 * 日本語
 * #13708: フォアグラウンドの子エージェント待ち（foreground child wait）は、プロセス再起動後に
 * 復旧できなければならない。この仕組みが入る前は、フォアグラウンドの子を受け付けた（admit）親が
 * プロセスを失うと、以後のすべての Turn が詰まって（wedged）いた。復旧処理は止まった Turn を
 * 断る（model_start）ことしかできず、子 Session は結果を消費されないまま ACTIVE に残り、
 * 親が二度とアタッチ可能にならないため、close/delete も連鎖的な後始末（cascade debt）を
 * 完了できなかった。
 *
 * このスイートはその仕組み自体のコードを固定する: 稼働中の権威（authority）が永続的な待ち状態で
 * 停止（park）し、同じストアの上に作り直した代替の権威が recoverHostedRuntimeTurn で状態を分類し、
 * すべての決着経路が共有する settle / fill / resume ヘルパーが、チェックポイント上でまだ未払いの
 * 応答を履歴に取り込む（fold）。HTTP ルート自体のエンドツーエンドの検証（本番の受付処理で作った
 * 詰まり状態を含む）は hosted-harness-session.takeover-child-waits.test.ts（R1-8）で行う。
 * ここでの詰まり状態はハーネスへの直接コミットで作るが、ルート側のテストで同じ保存形になることが
 * 証明されている。
 *
 * 【補足】用語:
 * - wedge（詰まり）: 親が子の完了待ちで永続化された後にプロセスが死に、誰も先へ進めない状態
 * - park: Turn を永続的な待ち状態（await_agent）で止めること
 * - fold: 子の結果などを、親の会話履歴に tool_result（functionResponse）として書き込むこと
 * - orphan（孤児）: 同じアシスタントメッセージ内の兄弟ツール呼び出しで、待ちのチェックポイントに
 *   載らなかったもの（例: call-2）
 * - gap fill: 一度も到達・応答されなかったツール呼び出しに、正直な応答を埋めること
 * - ledger（台帳）: 子エージェントの実行記録（HostedChildAgentSession が管理）
 * テスト対象の主な関数は hosted-runtime-recovery.ts にある。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import type { HarnessAgentWaitRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  answerCommittedTurnCalls,
  answerResumedTurnCalls,
  fillParkedRoundAgentGaps,
  fillParkedRoundCommandGaps,
  recoverHostedRuntimeTurn,
  settleCancelledAgentWaitRuns,
  settleInterruptedTurnRuntime,
} from './hosted-runtime-recovery.js';
import { HostedSessionCommandSession } from './hosted-session-command-session.js';
import { parkNeedsNoRuntimeSettlement } from './hosted-harness-session.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedTeamSession } from './hosted-team-session.js';
import { HostedSessionMessageSession } from './hosted-session-message-session.js';
import { sessionMessageId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import {
  HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
// The Broker is mocked below purely so the ToolTurn's constructor warm-up
// never dials out; the agent path never dispatches through it.
//
// 日本語
// Broker を下でモックしているのは、ToolTurn のコンストラクタでのウォームアップ（warm-up）が
// 外部へ接続しないようにするためだけ。エージェント経路は Broker 経由でディスパッチしない。
import './hosted-workspace-broker.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';
// The production derivation (hostedChildRunIdFor), never the mock
// Broker's hardcoded runtimeSessionId ('prompt') — an id no production
// launch would mint is off the surface the fill derives from (R1-8).
//
// 日本語
// 本番と同じ導出方法（hostedChildRunIdFor: '<promptId>:<callId>'）を使う。モック Broker に
// ハードコードされた runtimeSessionId（'prompt'）は使わない。本番の起動では決して作られない ID は、
// gap fill が ID を導出する対象から外れてしまうため（R1-8）。
const CHILD_RUN_ID = `${PROMPT_ID}:call-1`;
const DIGEST = 'a'.repeat(64);

// 【補足】Broker（ランタイムとの通信窓口）の各メソッドのモック。vi.hoisted() を使うのは、
// vi.mock のファクトリがファイル先頭へ巻き上げられて先に実行されるため、通常の変数だと未初期化になるから。
// vi.mock では実モジュールの他のエクスポートは残し（importOriginal）、HostedWorkspaceBroker クラスだけ差し替える。
const broker = vi.hoisted(() => ({
  warm: vi.fn().mockResolvedValue(undefined),
  acquire: vi.fn().mockResolvedValue(undefined),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  acknowledge: vi.fn().mockResolvedValue(undefined),
  registerPublisher: vi.fn().mockResolvedValue('1'),
  fileHistory: vi.fn(),
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt';
    warm = broker.warm;
    acquire = broker.acquire;
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    acknowledge = broker.acknowledge;
    registerPublisher = broker.registerPublisher;
    fileHistory = broker.fileHistory;
  },
}));

describe('hosted child wait recovery (#13708)', () => {
  let root: string;
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };

  // 【補足】各テスト前に、プロセス内のディスパッチゲート（同時実行制御の状態）とモックをリセットし、
  // 一時ディレクトリを作る。テスト間で状態が漏れないようにするため。
  beforeEach(async () => {
    resetManagedRuntimeDispatchGatesForTest();
    vi.clearAllMocks();
    broker.warm.mockResolvedValue(undefined);
    broker.acquire.mockResolvedValue(undefined);
    broker.cancel.mockResolvedValue(undefined);
    broker.release.mockResolvedValue(undefined);
    broker.acknowledge.mockResolvedValue(undefined);
    broker.registerPublisher.mockResolvedValue('1');
    root = await mkdtemp(path.join(tmpdir(), 'hosted-child-wait-recovery-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】テスト用ヘルパー群:
  // - open: 同じ一時ディレクトリのストア（ジャーナル JSONL とリソース）上に Session を開く。
  //   workerId を変えて開き直すことで「プロセスが死んで別プロセスが引き継いだ」状況を模擬する
  // - childrenOf: その Session の子エージェント台帳（HostedChildAgentSession）
  // - toolResultEntries: 投影（project）した記録から、このプロンプトの tool_result だけを取り出す
  async function open(workerId: string, create: boolean) {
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
                toolProfile: 'hosted-workspace-files/1',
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

  function childrenOf(session: ManagedSession): HostedChildAgentSession {
    return new HostedChildAgentSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
    );
  }

  function toolResultEntries(
    projected: Awaited<ReturnType<ManagedSession['sink']['project']>>,
  ) {
    return projected.filter(
      (entry) =>
        entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
    );
  }

  /** A replacement-process ToolTurn: resume arm, real commit channel.
   * The caller keeps `consumption` so the resume arm's replay-safe mark
   * is asserted, never collected silently (R1-11).
   *
   * 日本語
   * 代替プロセス側の ToolTurn（再開経路用、コミット経路は本物）。呼び出し側が `consumption` を
   * 保持するので、再開経路の「再実行しても安全な印（消費キューへの追加）」は黙って捨てられず、
   * 必ずテストで検証される（R1-11）。 */
  function resumeTurn(
    session: ManagedSession,
    consumption: string[],
  ): HostedWorkspaceToolTurn {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      createManagedHarnessHandle(session),
      PROMPT_ID,
      async (type, messageParts, model, identity) => {
        const uuid = identity?.uuid ?? randomUUID();
        await session.sink.write({
          uuid,
          parentUuid: null,
          sessionId: SESSION_ID,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: PROMPT_ID,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        });
        return uuid;
      },
      () => true,
      undefined,
      {
        resources: session.resources,
        assertWritable: async () => undefined,
      },
      undefined,
      {
        profile: 'hosted-workspace-shell/1',
        childAgents: {
          funnel: childrenOf(session),
          depth: 0,
          queueConsumption: (childRunId) => consumption.push(childRunId),
        },
      },
    );
  }

  // 【補足】チェックポイントに記録される「子エージェント 1 件分の待ち」。consumed は結果を
  // 親の履歴に取り込み済みか。
  const waitRun: HarnessAgentWaitRun = {
    childRunId: CHILD_RUN_ID,
    functionCallId: 'call-1',
    toolName: 'agent',
    // The commit-returned uuid of the assistant message that carries the
    // wait's call — production passes it as `modelMessageId`, so the round
    // selector keys on it.
    //
    // 日本語
    // 待ちの対象となる呼び出しを含むアシスタントメッセージの uuid（コミット時に返されるもの）。
    // 本番では `modelMessageId` として渡され、ラウンドの特定はこの値で行われる。
    modelMessageId: 'assistant-1',
    consumed: false,
  };

  /** Parks a live session at the durable wait, then closes it (the wedge). （稼働中の Session を永続的な待ちで停止させてから閉じる＝詰まり状態を作る） */
  async function parkWedged(
    withAssistantRound = false,
    orphanName = 'agent',
  ): Promise<void> {
    const session = await open('boot-1', true);
    try {
      await park(session, withAssistantRound, orphanName);
    } finally {
      await session.close();
    }
    resetManagedRuntimeDispatchGatesForTest();
  }

  /** The wedge's durable record on an already-open owner: input, runnable,
   * one admitted child, the durable wait, and (optionally) the round the
   * dead loop journaled. The RUNNING child must keep its ledger so the
   * comeback can drive it — no terminal event here.
   *
   * 日本語
   * 開いている所有者（owner）の上に、詰まり状態の永続記録を作る: 入力の投入、実行可能化、
   * 子 1 件の受付、永続的な待ち、そして（任意で）死んだループがジャーナルに記録したラウンド。
   * 実行中（RUNNING）の子は台帳を保持し続け、復帰後に進められるようにする必要があるので、
   * ここでは終端イベントは書かない。
   *
   * 【補足】手順: (1) submitInput でユーザー入力を受付 → (2) ensureRunnable で実行可能に →
   * (3) 子エージェント（call-1 用）を admit → (4) commitAwaitAgent で await_agent を永続化 →
   * (5) withAssistantRound なら call-1 と兄弟の call-2（orphanName のツール）を含む
   *     アシスタントメッセージを書く。 */
  async function park(
    session: ManagedSession,
    withAssistantRound: boolean,
    orphanName = 'agent',
    orphanArgs: Record<string, unknown> = {},
  ): Promise<void> {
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
        sessionKey,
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
    const launched = await childrenOf(session).admit({
      childRunId: CHILD_RUN_ID,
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
      executionCallId: CHILD_RUN_ID,
    });
    await harness.commitAwaitAgent(
      [waitRun],
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
      { attemptId: 'attempt-1', routeRef: launched.inputRef },
    );
    if (withAssistantRound) {
      // The wedged batch's own round: the dead loop reached call-1's wait
      // but never the sibling call-2 — the durable journal records the
      // assistant message the resume story must account for.
      //
      // 日本語
      // 詰まったバッチ自身のラウンド: 死んだループは call-1 の待ちには到達したが、兄弟の call-2 には
      // 到達しなかった。再開処理が考慮すべきアシスタントメッセージが永続ジャーナルに記録されている。
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'agent', args: {} } },
            {
              functionCall: {
                id: 'call-2',
                name: orphanName,
                args: orphanArgs,
              },
            },
          ],
        },
      });
    }
  }

  /** The relay lands the child's terminal result and its acceptance. （リレーが子の最終結果と受領（acceptance）を書き込む） */
  // 【補足】子の実行開始 → 子 Session へのアタッチ → 完了（結果と受領証）→ 受領、の順に台帳を進める。
  async function settleTheChild(session: ManagedSession): Promise<void> {
    const children = childrenOf(session);
    await children.dispatchStarted(CHILD_RUN_ID, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(CHILD_RUN_ID, 'child-session-1');
    await children.settleCompleted(CHILD_RUN_ID, {
      result: Buffer.from('{"review":"the diff is clean"}', 'utf8'),
      receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
    });
    await children.accept(CHILD_RUN_ID, {});
  }

  // 【補足】中断点 1: 親が待ちの途中で死んだケース。代替プロセスで recoverHostedRuntimeTurn が
  // await_agent として復旧し、子が完了した後に resumeAgentWaitRuns で結果がちょうど 1 回だけ
  // tool_result として取り込まれることを確認する。取り込み後はチェックポイントが model_output_committed に
  // 進んで consumed=true になり、台帳の配信状態が accepted・親の消費キューに子の ID が入ることも確認する。
  it('interruption point 1: re-enters the wait and folds the settled answer exactly once', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        passive: false,
      });
      expect(outcome.kind).toBe('recovered');
      if (outcome.kind !== 'recovered') return;
      expect(outcome.turn.report.phase).toBe('await_agent');

      // The relay keeps working against the attached daemon: the child
      // settles, then the resume arm folds its answer into the tool call.
      //
      // 日本語
      // リレーはアタッチされたデーモンに対して処理を続ける: 子が完了し、その後で再開経路が
      // その回答をツール呼び出しの結果として取り込む。
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        new AbortController().signal,
      );

      const projected = await replacement.sink.project();
      const results = toolResultEntries(projected);
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0]?.message?.parts)).toContain(
        'the diff is clean',
      );
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'model_output_committed',
        );
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      const children = childrenOf(replacement);
      expect(children.acceptance(CHILD_RUN_ID)).toBeDefined();
      // The replay-safe marks ran outside the fold's journaled gate:
      // the relay's accepted delivery and the parent's consumption
      // queue both advanced (R1-11).
      //
      // 日本語
      // 再実行しても安全な印は、取り込みのジャーナル化されたゲートの外で実行された:
      // リレーの配信は accepted に進み、親の消費キューにも追加された（R1-11）。
      expect(children.record(CHILD_RUN_ID)?.run.delivery?.state).toBe(
        'accepted',
      );
      expect(consumption).toEqual([CHILD_RUN_ID]);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】中断点 2: 所有者が回答を履歴にコミットした直後、待ちの解決前に死んだケース。
  // 代替プロセスはジャーナルにある回答を再コミットせず（tool_result は 1 件のまま）、
  // チェックポイントだけを consumed=true に進めることを確認する。
  it('interruption point 2: the committed answer folds exactly once past a lost reply', async () => {
    await parkWedged();
    // The owner committed the answer, then died before the resolve — the
    // replacement must not re-commit what the journal already carries.
    //
    // 日本語
    // 所有者は回答をコミットした後、解決（resolve）の前に死んだ。代替プロセスは、ジャーナルに
    // すでにあるものを再コミットしてはいけない。
    const first = await open('boot-1b', false);
    try {
      await settleTheChild(first);
      await first.sink.write({
        uuid: 'fold-1',
        parentUuid: 'assistant-1',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'agent',
                response: { executionStatus: 'success' },
              },
            },
          ],
        },
      });
    } finally {
      await first.close();
    }

    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        new AbortController().signal,
      );
      const projected = await replacement.sink.project();
      expect(toolResultEntries(projected)).toHaveLength(1);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      // The acceptance advanced even though the commit was skipped: the
      // wait leaves its marker either way.
      //
      // 日本語
      // コミットは省略されたが受領は進んだ: 待ちはどちらの場合も印を残す。
      expect(childrenOf(replacement).acceptance(CHILD_RUN_ID)).toBeDefined();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】キャンセルによる引き継ぎ（中断済みの AbortSignal で再開）では、待ちを放棄して
  // 「子の完了前にキャンセルされた」という応答を取り込むが、子の実行自体は取り消さない
  // （台帳は残り、リレーが引き続き進められる）ことを確認する。受領された配信が無いので消費キューは空のまま。
  it('a cancellation takeover abandons the wait while the child keeps its ledger', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      const abort = new AbortController();
      abort.abort();
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        abort.signal,
      );
      const projected = await replacement.sink.project();
      const results = toolResultEntries(projected);
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0]?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      // The abandoned child is not revoked: its run record stands for the
      // relay to keep driving. The abandoned fold pays no accepted
      // delivery — there is none — so the resume arm leaves the
      // consumption queue untouched here.
      //
      // 日本語
      // 放棄された子は取り消されない: リレーが進め続けられるよう実行記録は残る。放棄の取り込みでは
      // 受領済みの配信を処理しない（そもそも存在しない）ので、再開経路はここでは消費キューに触れない。
      const record = childrenOf(replacement).record(CHILD_RUN_ID);
      expect(record).toBeDefined();
      expect(record?.run.state).not.toBe('cancelled');
      expect(consumption).toEqual([]);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】settleCancelledAgentWaitRuns（キャンセル時の決着処理）が待ちを放棄・解決し、
  // 同じ処理を再実行しても何も追加しない（tool_result は 1 件、親は assistant-1）ことを確認する。
  it('the cancel settlement abandons and resolves the wait, replayed silently', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      await settleCancelledAgentWaitRuns({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        runs: [waitRun],
      });
      // Replayed cancel: the journaled set already carries the fold.
      //
      // 日本語
      // 再実行されたキャンセル: ジャーナル上にすでに取り込み済みの応答がある。
      await settleCancelledAgentWaitRuns({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        runs: [waitRun],
      });
      const results = toolResultEntries(await replacement.sink.project());
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0]?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      expect(results[0]?.parentUuid).toBe('assistant-1');
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
    } finally {
      await replacement.close();
    }
  });

  // 【補足】2 回目の死亡のケース。1 回目の復帰で call-1 の待ちを取り込んだ後にまた死ぬと、
  // 残るのは応答の無い兄弟 call-2（orphan）だけになる。3 回目のプロセスで
  // fillParkedRoundAgentGaps がその 1 件を埋め、call-1 と call-2 の両方に応答が揃うことを確認する。
  it('a second death past the last fold leaves only the orphan sibling, and the fill answers it', async () => {
    await parkWedged(true);
    // First comeback: the admitted wait folds and the checkpoint lands the
    // carried all-consumed shape — then this owner dies too.
    //
    // 日本語
    // 最初の復帰: 受付済みの待ちが取り込まれ、チェックポイントは「すべて消費済み」の形になる。
    // その後、この所有者も死ぬ。
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      // The carried group classifies as the wait, every run settled — no
      // outstanding run remains, and the route arms pair the orphan call-2.
      //
      // 日本語
      // 引き継がれたグループは待ちとして分類され、全実行が決着済みで未処理の実行は残らない。
      // 孤児の call-2 にはルート側の処理が応答を対応付ける。
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        passive: false,
      });
      expect(outcome.kind).toBe('recovered');
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(1);
      const results = toolResultEntries(await replacement.sink.project());
      const ids = results
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id)
        .sort();
      expect(ids).toEqual(['call-1', 'call-2']);
    } finally {
      await replacement.close();
    }
  });

  /** The admitted orphan's chain completes against the attached daemon. （受付済みの孤児の子が、アタッチ済みデーモン上で完了まで進む） */
  async function settleOrphan(
    session: ManagedSession,
    runId: string,
    text: string,
  ): Promise<HostedChildAgentSession> {
    const children = childrenOf(session);
    await children.dispatchStarted(runId, {
      dispatchId: `dispatch-${runId.split(':').at(-1)}`,
      runtime: { runtimeBindingId: 'binding-2', generation: '1' },
    });
    await children.attach(runId, 'child-session-2');
    await children.settleCompleted(runId, {
      result: Buffer.from(`{"review":"${text}"}`, 'utf8'),
      receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
    });
    await children.accept(runId);
    return children;
  }

  // 【補足】受付済みだが実行途中の孤児（call-2）に対し、gap fill は台帳を繰り返しポーリングして待ち、
  // 遅れて届いた本当の結果（'two late diffs clean'）を取り込むことを確認する。
  // 1 回読んで諦めて「キャンセル」と答えてはいけない（台帳読み取りが 2 回以上あることで確認）。
  it('an admitted orphan polling mid-flight folds its late settlement truthfully', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
      // Mid-flight only: a dispatch, no settlement yet — the fill's own
      // poll must wait, and the late answer must be the truthful one.
      //
      // 日本語
      // 実行途中のみ: ディスパッチ済みだがまだ決着していない。gap fill 自身のポーリングが待つ必要があり、
      // 遅れて届く回答が真実の回答でなければならない。
      await childrenOf(first).dispatchStarted(orphanRunId, {
        dispatchId: 'dispatch-call-2',
        runtime: { runtimeBindingId: 'binding-2', generation: '1' },
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      // The poll's wait is the behavior this case is named for: the
      // ledger read must fire more than once, never a single read that
      // gives up (R1-36).
      //
      // 日本語
      // このケース名が指すのはポーリングの待ちの挙動: 台帳の読み取りは 2 回以上行われる必要があり、
      // 1 回読んで諦めてはいけない（R1-36）。600ms 後に別の非同期処理で孤児を完了させている。
      const ledgerReads = vi.spyOn(HostedChildAgentSession.prototype, 'record');
      const driving = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        await settleOrphan(replacement, orphanRunId, 'two late diffs clean');
      })();
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      await driving;
      expect(filled).toBe(1);
      const orphanReads = ledgerReads.mock.calls.filter(
        ([runId]) => runId === orphanRunId,
      ).length;
      expect(orphanReads).toBeGreaterThan(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'two late diffs clean',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled',
      );
    } finally {
      await replacement.close();
    }
  });

  // 【補足】中断済みのシグナルで gap fill を実行すると、受付済みの孤児は「キャンセルされた」と正直に
  // 応答して放棄されるが、子の台帳は cancelled にならず残ることを確認する。
  it('an aborted signal abandons an admitted orphan honestly, and the child keeps its ledger', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const abort = new AbortController();
      abort.abort();
      await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
        signal: abort.signal,
      });
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      const record = childrenOf(replacement).record(orphanRunId);
      expect(record?.run.state).not.toBe('cancelled');
    } finally {
      await replacement.close();
    }
  });

  // #13753 I2: a worktree orphan's fold carries its merge outcome, as the
  // live wait's answer does; a shared or snapshot one's carries none (I3).
  //
  // 日本語
  // #13753 I2: worktree モードの孤児の取り込みには、通常の待ちの回答と同様にマージ結果が含まれる。
  // shared / snapshot モードのものには含まれない（I3）。
  // 【補足】ワークスペースモードごとに、受付済みの孤児には（作り話の「未到達」応答ではなく）
  // 子自身の結果が取り込まれ、replay-safe な印（配信 accepted・消費キュー）も進むことを確認する。
  it.each(['shared', 'worktree', 'snapshot'] as const)(
    'an admitted %s orphan never gets the fabricated answer: its own outcome folds',
    async (workspaceMode) => {
      await parkWedged(true);
      const first = await open('boot-2', false);
      try {
        const consumption: string[] = [];
        await settleTheChild(first);
        await resumeTurn(first, consumption).resumeAgentWaitRuns(
          [{ ...waitRun, functionCallId: 'call-1' }],
          'recovered',
          new AbortController().signal,
        );
        // The second kill lands exactly in the accepted window: call-2's
        // child is admitted durably, its wait checkpoint never minted. The
        // ledger id derives from promptId, exactly as the launcher derives it.
        //
        // 日本語
        // 2 回目の強制終了は、ちょうど受付済みの時間帯に起きる: call-2 の子は永続的に受付済みだが、
        // その待ちのチェックポイントは作られていない。台帳 ID は起動処理と同じく promptId から導出する。
        const orphanRunId = `${PROMPT_ID}:call-2`;
        await childrenOf(first).admit({
          childRunId: orphanRunId,
          ownerScopeId: SESSION_ID,
          rootSessionId: SESSION_ID,
          completion: 'tool',
          description: 'second audit',
          prompt: 'review two',
          definition: {
            definitionId: 'hosted-agent/hosted-workspace-files/1',
            definitionRevision: 1,
            definitionDigest:
              first.authority.sessionHeader.definitionRef.digest,
          },
          workspaceMode,
          workingDirectory: '.',
          executionCallId: orphanRunId,
        });
      } finally {
        await first.close();
      }
      const replacement = await open('boot-3', false);
      try {
        const orphanRunId = `${PROMPT_ID}:call-2`;
        const children = childrenOf(replacement);
        await children.dispatchStarted(orphanRunId, {
          dispatchId: 'dispatch-2',
          runtime: { runtimeBindingId: 'binding-2', generation: '1' },
        });
        await children.attach(orphanRunId, 'child-session-2');
        await children.settleCompleted(orphanRunId, {
          result: Buffer.from('{"review":"two diffs are clean"}', 'utf8'),
          receipt: Buffer.from(
            JSON.stringify({
              stopReason: 'end_turn',
              workspace: {
                mode: 'worktree',
                childWorkspaceId: 'a'.repeat(32),
                outcome: 'merged',
                code: 'merged',
              },
            }),
            'utf8',
          ),
        });
        await children.accept(orphanRunId);
        const consumed: string[] = [];
        const filled = await fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children,
          consume: (childRunId) => consumed.push(childRunId),
        });
        expect(filled).toBe(1);
        const projected = await replacement.sink.project();
        const callTwo = toolResultEntries(projected).find((entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
        );
        expect(JSON.stringify(callTwo?.message?.parts)).toContain(
          'two diffs are clean',
        );
        expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
          'cancelled',
        );
        const outcome =
          '[child workspace] merged into this Workspace as uncommitted changes.';
        if (workspaceMode === 'worktree')
          expect(JSON.stringify(callTwo?.message?.parts)).toContain(outcome);
        else
          expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
            '[child workspace]',
          );
        expect(children.acceptance(orphanRunId)).toBeDefined();
        // The fill's replay-safe marks rides outside the fold gate: the
        // relay's delivery advanced to accepted and the parent's
        // consumption queue received the run (R1-11). The wait's own
        // call-1 stays out of the fill — its marks belong to the wait arm
        // that already ran them.
        //
        // 日本語
        // gap fill の再実行安全な印は取り込みゲートの外で行われる: リレーの配信は accepted に進み、
        // 親の消費キューにこの実行が入った（R1-11）。待ち自身の call-1 は fill の対象外で、
        // その印はすでに実行済みの待ち側の処理に属する。
        expect(children.record(orphanRunId)?.run.delivery?.state).toBe(
          'accepted',
        );
        expect(consumed).toEqual([orphanRunId]);
      } finally {
        await replacement.close();
      }
    },
  );

  // A started worktree orphan that failed tells the parent to inspect its
  // Workspace; a shared or snapshot one, or one that never started, adds
  // nothing.
  //
  // 日本語
  // 開始済みの worktree モードの孤児が失敗（またはキャンセル）した場合は、親に Workspace を確認するよう
  // 伝える行を追加する。shared / snapshot モード、または開始していないものは何も追加しない。
  // 【補足】パラメーターは [ワークスペースモード, 開始済みか, キャンセルか, 行が付くべきか]。
  it.each([
    ['worktree', true, false, true],
    ['worktree', true, true, true],
    ['worktree', false, false, false],
    ['shared', true, false, false],
    ['snapshot', true, false, false],
    ['snapshot', true, true, false],
  ] as const)(
    'an ended admitted %s orphan (started: %s, cancelled: %s) folds the workspace line: %s',
    async (workspaceMode, started, cancelled, line) => {
      await parkWedged(true);
      const orphanRunId = `${PROMPT_ID}:call-2`;
      const first = await open('boot-2', false);
      try {
        const consumption: string[] = [];
        await settleTheChild(first);
        await resumeTurn(first, consumption).resumeAgentWaitRuns(
          [{ ...waitRun, functionCallId: 'call-1' }],
          'recovered',
          new AbortController().signal,
        );
        await childrenOf(first).admit({
          childRunId: orphanRunId,
          ownerScopeId: SESSION_ID,
          rootSessionId: SESSION_ID,
          completion: 'tool',
          description: 'second audit',
          prompt: 'review two',
          definition: {
            definitionId: 'hosted-agent/hosted-workspace-files/1',
            definitionRevision: 1,
            definitionDigest:
              first.authority.sessionHeader.definitionRef.digest,
          },
          workspaceMode,
          workingDirectory: '.',
          executionCallId: orphanRunId,
        });
        if (started) {
          await childrenOf(first).dispatchStarted(orphanRunId, {
            dispatchId: 'dispatch-2',
            runtime: { runtimeBindingId: 'binding-2', generation: '1' },
          });
          await childrenOf(first).attach(orphanRunId, 'child-session-2');
        }
        if (cancelled)
          await childrenOf(first).settleCancelled(orphanRunId, { started });
        else
          await childrenOf(first).settleFailed(orphanRunId, {
            stopReason: started ? 'child_failed' : 'creation_failed',
            reason: null,
            started,
          });
      } finally {
        await first.close();
      }
      const replacement = await open('boot-3', false);
      try {
        await fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        });
        const projected = await replacement.sink.project();
        const callTwo = JSON.stringify(
          toolResultEntries(projected).find((entry) =>
            entry.message?.parts?.some(
              (part) => part.functionResponse?.id === 'call-2',
            ),
          )?.message?.parts,
        );
        expect(callTwo).toContain(
          cancelled ? 'Child agent run cancelled' : 'Child agent run failed',
        );
        if (line)
          expect(callTwo).toContain(
            "[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.",
          );
        else expect(callTwo).not.toContain('[child workspace]');
      } finally {
        await replacement.close();
      }
    },
  );

  // 【補足】受付済みの孤児の結果が大きすぎる場合も、エラーにせず切り詰めの印（truncated）付きで
  // 取り込み、全文は受領記録側に残ることを確認する。
  it('an oversized admitted-orphan answer folds with the truncation marker, never as an error', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const children = childrenOf(replacement);
      await children.dispatchStarted(orphanRunId, {
        dispatchId: 'dispatch-2',
        runtime: { runtimeBindingId: 'binding-2', generation: '1' },
      });
      await children.attach(orphanRunId, 'child-session-2');
      await children.settleCompleted(orphanRunId, {
        // Under the 65536-byte child-result limit (65513) yet over the
        // 64 KiB inline resource bound once wrapped in the record (~66000),
        // so the exact template predicate — not a caller lambda (R1-7) —
        // measures the fold that ships: halved down to fit with the marker.
        //
        // 日本語
        // 子の結果の上限 65536 バイト未満（65513）だが、レコードに包むとインラインリソースの上限 64 KiB を
        // 超える（約 66000）。そのため（呼び出し側のラムダではなく）実際のテンプレートの判定（R1-7）で
        // 出力される取り込み内容を測り、印付きで収まるまで半分ずつ縮める。
        result: Buffer.from('{"review":"' + 'r'.repeat(65500) + '"}', 'utf8'),
        receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
      });
      await children.accept(orphanRunId);
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children,
      });
      expect(filled).toBe(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'truncated: the full result is on the acceptance record',
      );
      expect(children.acceptance(orphanRunId)).toBeDefined();
    } finally {
      await replacement.close();
    }
  });

  // 【補足】詰まったラウンドで一度も到達しなかった呼び出し（call-2）に、gap fill がちょうど 1 回だけ
  // 応答することを確認する。2 回目の fill は 0 件（何もしない）。応答文は「キャンセル」ではなく
  // 「子エージェントの受付前に中断された」で、親はアシスタントメッセージ assistant-1。
  it("the wedged round's never-reached calls are answered by the gap fill, exactly once", async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      // The admitted wait folds first — only then does the round's true gap
      // stand out: call-2, which the dead loop never even admitted.
      //
      // 日本語
      // まず受付済みの待ちを取り込む。そうして初めてラウンドの本当の欠落が明らかになる:
      // 死んだループが受付すらしなかった call-2。
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      expect(filled).toBe(1);
      // A replayed fill is silent: the journaled set already carries both ids.
      //
      // 日本語
      // 再実行された fill は何もしない: ジャーナル上にすでに両方の ID がある。
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(0);
      const projected = await replacement.sink.project();
      const results = toolResultEntries(projected);
      expect(results).toHaveLength(2);
      const callTwo = results.find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      // The recovery family's wording: nothing was cancelled — the owning
      // turn was interrupted (R1-49).
      //
      // 日本語
      // 復旧系の文言: 何もキャンセルされていない。所有する Turn が中断されたのである（R1-49）。
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'interrupted before this child agent was admitted',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled',
      );
      expect(
        toolResultEntries(projected).map((entry) => entry.parentUuid),
      ).toContain('assistant-1');
    } finally {
      await replacement.close();
    }
  });

  // A6 (G3): the child ledger is the never-started proof for an agent gap.
  // When the ledger adapter is unavailable (child-lane config/version drift
  // between generations), the fill must block — folding "never ran" would
  // answer unavailable evidence as proven absence.
  //
  // 日本語
  // A6 (G3): 子の台帳は、agent 呼び出しの欠落が「一度も開始されていない」ことの証拠になる。
  // 台帳アダプターが使えない場合（世代間で子レーンの設定やバージョンがずれた場合）、fill は停止（block）
  // しなければならない。「実行されなかった（never ran）」と取り込むと、確認できない証拠を
  // 「不在が証明された」として答えてしまうため。
  // 【補足】children: undefined が「台帳が使えない」状態を表し、HostedToolRecoveryRequiredError で止まる。
  it('an agent gap with an unavailable child ledger blocks, never folds never-ran', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const error = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toBe(
        'Child run ledger is unavailable; the gap cannot be proven never-started.',
      );
      // Only the wait's own fold landed; the agent gap owes an answer and
      // must not receive a fabricated one.
      //
      // 日本語
      // 書き込まれたのは待ち自身の取り込みだけ。agent の欠落にはまだ応答が必要だが、
      // 作り話の応答を与えてはいけない。
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id);
      expect(ids).toEqual(['call-1']);
    } finally {
      await replacement.close();
    }
  });

  // A6 (R1-1): workflow launches ride the same child-run ledger as agent
  // calls (the module's other readers treat the two names as one family),
  // so the same unavailable-evidence block must cover them.
  //
  // 日本語
  // A6 (R1-1): workflow の起動も agent 呼び出しと同じ子実行台帳を使う（モジュールの他の読み取り側も
  // この 2 つの名前を同じ系統（family）として扱う）ので、証拠が使えない場合の停止も同様に適用する。
  it('a workflow gap with an unavailable child ledger blocks, never folds never-ran', async () => {
    await parkWedged(true, 'workflow');
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const error = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toBe(
        'Child run ledger is unavailable; the gap cannot be proven never-started.',
      );
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id);
      expect(ids).toEqual(['call-1']);
    } finally {
      await replacement.close();
    }
  });

  // A6 (R1-2): the cancel route and the interrupted-turn settle funnel
  // pre-abort this fill so they terminate at once. Their exempted fold
  // names the unknown outcome — never "never ran" — and only the
  // live-signal continue route blocks.
  //
  // 日本語
  // A6 (R1-2): キャンセルのルートと、中断された Turn の決着処理は、すぐ終わるように
  // この fill を事前に中断（pre-abort）して呼ぶ。その場合は停止の例外として「結果は不明（unknown）」と
  // 取り込み、「実行されなかった」とは書かない。停止するのは、生きたシグナルで呼ぶ continue ルートだけ。
  it('a pre-aborted fill answers the unknown outcome without the ledger', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const preAborted = new AbortController();
      preAborted.abort();
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
        signal: preAborted.signal,
      });
      expect(filled).toBe(1);
      const callTwo = toolResultEntries(await replacement.sink.project()).find(
        (entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
      );
      const body = JSON.stringify(callTwo?.message?.parts);
      expect(body).toContain('outcome is unknown');
      expect(body).not.toContain('never ran');
    } finally {
      await replacement.close();
    }
  });

  // A6 (R2-1): the resumed-turn answer shares the ledger family's rule —
  // with the ledger unavailable it refuses the owed family call instead
  // of writing "The tool call never ran"; with the ledger present the
  // missing record stays the positive never-started proof and folds.
  //
  // 日本語
  // A6 (R2-1): 再開した Turn の応答処理（answerResumedTurnCalls）も台帳系統の規則に従う。
  // 台帳が使えない場合は「ツール呼び出しは実行されなかった」と書かずに拒否する。台帳がある場合は、
  // 記録が無いこと自体が「開始されていない」積極的な証拠になるので取り込む。
  it('the resumed-turn answer refuses a ledger-less family call and folds an honest never-ran with the ledger', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const error = await answerResumedTurnCalls({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        children: undefined,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toBe(
        'Child run ledger is unavailable; the gap cannot be proven never-started.',
      );
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id);
      expect(ids).toEqual(['call-1']);
      // The ledger-present control on the SAME owner (the refusal wrote
      // nothing): call-2 has no child_run record, which is positive
      // never-started evidence, so the answer folds.
      //
      // 日本語
      // 同じ所有者で台帳ありの対照実験（拒否時は何も書いていない）: call-2 には child_run レコードが無く、
      // それが「開始されていない」積極的な証拠になるので、応答が取り込まれる。
      await expect(
        answerResumedTurnCalls({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(1);
      const fold = JSON.stringify(
        toolResultEntries(await replacement.sink.project()).find((entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
        )?.message?.parts,
      );
      expect(fold).toContain('never ran');
    } finally {
      await replacement.close();
    }
  });

  // A6 (R2-3): the interrupted-turn settle funnel must terminate, so its
  // ledger-less family gap folds the unknown-outcome answer — the funnel
  // never writes "never ran" for a call whose ledger it does not hold,
  // neither from the parked-round fill nor from the settlement's own
  // answering pass (an agent call in a round the wait never named).
  //
  // 日本語
  // A6 (R2-3): 中断された Turn の決着処理（settleInterruptedTurnRuntime）は必ず終了しなければならない
  // ので、台帳の無い系統の欠落には「結果は不明」と取り込む。台帳を持たない呼び出しについて
  // 「実行されなかった」とは、停止中ラウンドの fill からも、決着処理自身の応答パス
  // （待ちが名指ししていないラウンドの agent 呼び出し。ここでは assistant-2 の call-3）からも書かない。
  it('the interrupted-turn settle answers the unknown outcome for a ledger-less family gap', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      await replacement.sink.write({
        uuid: 'assistant-2',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [{ functionCall: { id: 'call-3', name: 'agent', args: {} } }],
        },
      });
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions: undefined,
          toolProfile: true,
          children: undefined,
        }),
      ).resolves.toBeDefined();
      const toolResults = toolResultEntries(await replacement.sink.project());
      const folds = JSON.stringify(toolResults);
      expect(folds).toContain('outcome is unknown');
      expect(folds).not.toContain('never ran');
      const callThreeResponse = toolResults
        .flatMap((entry) => entry.message?.parts ?? [])
        .find((part) => part.functionResponse?.id === 'call-3')
        ?.functionResponse?.response;
      expect(callThreeResponse).toMatchObject({ executionStatus: 'unknown' });
    } finally {
      await replacement.close();
    }
  });

  // 【補足】個人メモリへの書き込み系ツール（context_remember / context_forget）が停止中のラウンドに
  // 残っていた場合、実行されたかどうか分からないので executionStatus: 'unknown' と
  // 「自動で再試行しないこと」を答える（'never ran' とは書かない）ことを確認する。
  // 同じ記憶を二重に書き込む／消すのを防ぐため。2 回目の fill は 0 件。
  it.each(['context_remember', 'context_forget'])(
    'folds a parked agent round personal memory write as unknown: %s',
    async (name) => {
      const first = await open('boot-1', true);
      try {
        await park(
          first,
          true,
          name,
          name === 'context_remember'
            ? { content: 'synthetic preference' }
            : { memoryId: 'entry', expectedContent: 'synthetic preference' },
        );
      } finally {
        await first.close();
      }
      const replacement = await open('boot-2', false);
      try {
        const fill = () =>
          fillParkedRoundAgentGaps({
            managed: replacement,
            sessionId: SESSION_ID,
            promptId: PROMPT_ID,
            cwd: root,
            gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
            children: childrenOf(replacement),
          });
        expect(await fill()).toBe(1);
        expect(await fill()).toBe(0);
        const response = toolResultEntries(await replacement.sink.project())
          .flatMap((entry) => entry.message?.parts ?? [])
          .find((part) => part.functionResponse?.id === 'call-2')!;
        expect(response.functionResponse?.response?.['executionStatus']).toBe(
          'unknown',
        );
        expect(JSON.stringify(response)).toContain(
          'do not automatically retry',
        );
        expect(JSON.stringify(response)).not.toContain('never ran');
      } finally {
        await replacement.close();
      }
    },
  );

  // A6 (R2-1): the command-wait gap fill never reads the ledger, so a
  // family sibling of the command wait cannot be proven never started
  // without it — the live continue route refuses, the pre-aborted
  // terminating callers fold the unknown outcome.
  //
  // 日本語
  // A6 (R2-1): コマンド待ち（command wait）の gap fill は台帳を読まないので、コマンド待ちの兄弟にある
  // agent 系統の呼び出しは「開始されていない」と証明できない。生きた continue ルートは拒否し、
  // 事前中断して終了させる呼び出し側は「結果は不明」と取り込む。
  // 【補足】tool が個人メモリ系の場合は、拒否せず unknown として 1 件取り込むことを確認する。
  it.each([
    {
      name: 'refuses a ledger-less family sibling of a command wait, and answers the unknown outcome when pre-aborted',
      tool: 'agent',
    },
    {
      name: 'folds a parked command round personal memory remember as unknown',
      tool: 'context_remember',
    },
    {
      name: 'folds a parked command round personal memory forget as unknown',
      tool: 'context_forget',
    },
  ])('$name', async ({ tool }) => {
    // 【補足】コマンド待ちの詰まり状態を作るヘルパー。入力の投入 → 実行可能化 → call-1（task_list）と
    // call-2（tool）を含むアシスタントメッセージの書き込み → call-1 だけを commitAwaitCommand で待ちにする。
    const parkCommandWait = async (session: ManagedSession) => {
      const harness = createManagedHarnessHandle(session);
      const contentRef = await session.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'plan' }])),
      );
      const admissionRef = await session.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
          contentDigest: 'a'.repeat(64),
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
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'task_list', args: {} } },
            {
              functionCall: {
                id: 'call-2',
                name: tool,
                args:
                  tool === 'context_remember'
                    ? { content: 'synthetic preference' }
                    : tool === 'context_forget'
                      ? {
                          memoryId: 'entry',
                          expectedContent: 'synthetic preference',
                        }
                      : {},
              },
            },
          ],
        },
      });
      await harness.commitAwaitCommand(
        [
          {
            commandId: 'cmd-1',
            functionCallId: 'call-1',
            toolName: 'task_list',
            modelMessageId: 'assistant-1',
            folded: false,
          },
        ],
        { turnId: PROMPT_ID, promptId: PROMPT_ID },
        {
          holdsWorkspaceMount: false,
          attempt: { attemptId: 'attempt-1', routeRef: contentRef },
        },
      );
    };
    const commandsOf = (session: ManagedSession) =>
      new HostedSessionCommandSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
        childrenOf(session),
        undefined,
      );
    const first = await open('boot-1', true);
    try {
      await parkCommandWait(first);
      const commands = commandsOf(first);
      const error = await fillParkedRoundCommandGaps({
        managed: first,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        commands,
        children: undefined,
      }).catch((cause: unknown) => cause);
      if (tool !== 'agent') {
        expect(error).toBe(1);
        const response = toolResultEntries(await first.sink.project())
          .flatMap((entry) => entry.message?.parts ?? [])
          .find((part) => part.functionResponse?.id === 'call-2')!;
        expect(response.functionResponse?.response?.['executionStatus']).toBe(
          'unknown',
        );
        expect(JSON.stringify(response)).toContain(
          'do not automatically retry',
        );
        expect(JSON.stringify(response)).not.toContain('never ran');
        return;
      }
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      // The refusal wrote nothing, so the same parked session serves the
      // pre-aborted arm: the terminating caller folds the unknown outcome.
      //
      // 日本語
      // 拒否時は何も書いていないので、同じ停止中の Session を事前中断の経路にも使える:
      // 終了させる呼び出し側は「結果は不明」を取り込む。
      const preAborted = new AbortController();
      preAborted.abort();
      const filled = await fillParkedRoundCommandGaps({
        managed: first,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        commands,
        children: undefined,
        signal: preAborted.signal,
      });
      expect(filled).toBe(1);
      const callTwo = JSON.stringify(
        toolResultEntries(await first.sink.project()).find((entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
        )?.message?.parts,
      );
      expect(callTwo).toContain('outcome is unknown');
      expect(callTwo).not.toContain('never ran');
    } finally {
      await first.close();
    }
  });

  // 【補足】agent 系統でないツール（write_file）の欠落は台帳を必要としないので、
  // 台帳が使えなくても通常どおり正直な応答（受付前に中断された）を取り込むことを確認する。
  it('a non-agent gap with an unavailable child ledger keeps its honest fold', async () => {
    await parkWedged(true, 'write_file');
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
      });
      expect(filled).toBe(1);
      const callTwo = toolResultEntries(await replacement.sink.project()).find(
        (entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'interrupted before this child agent was admitted',
      );
    } finally {
      await replacement.close();
    }
  });

  // 【補足】台帳ありで一度 fill した後、台帳が使えない後の世代で fill を再実行しても、
  // 再取り込みも停止もせず 0 件で終わることを確認する（ジャーナルにすでに応答があるため）。
  it('a replayed fill stays silent for a journaled agent gap even without the ledger', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      // The first fill lands the honest never-admitted answer with the
      // ledger present; a later generation whose child lane drifted away
      // replays the fill and must neither re-fold nor block.
      //
      // 日本語
      // 最初の fill は台帳ありで「受付されなかった」という正直な応答を書く。子レーンがずれてしまった
      // 後の世代が fill を再実行しても、再取り込みも停止もしてはいけない。
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(1);
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: undefined,
        }),
      ).resolves.toBe(0);
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id)
        .sort();
      expect(ids).toEqual(['call-1', 'call-2']);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】待ちの取り込み後は、親が次のモデル呼び出しへすぐ進める（model_output_committed で実行可能）こと、
  // そして別プロセスで開き直しても同じ健全な状態（待ちは consumed、停止した認可なし）であることを確認する。
  it('after the re-entry the durable basis stands clean for the next turn', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        new AbortController().signal,
      );
      // The model round the consumed wait owed may start at once: the
      // wedged parent is attachable again with no owed checkpoint debt —
      // the precondition the close cascade's child operations ride on.
      //
      // 日本語
      // 消費済みの待ちが借りていたモデルのラウンドはすぐ開始できる: 詰まっていた親は、
      // チェックポイント上の未払いなしで再びアタッチ可能になる。これは close の連鎖処理で行う
      // 子への操作の前提条件である。
      const harness = createManagedHarnessHandle(replacement);
      const runnable = await harness.ensureRunnable();
      expect(runnable.continuation.phase).toBe('model_output_committed');
      const nextAuthorization =
        await replacement.authority.harnessRunAuthorization();
      expect(nextAuthorization.status).toBe('runnable');
    } finally {
      await replacement.close();
    }
    // A cold open sees the same healthy basis: no blocked authorization,
    // no agent wait leak into the next turn boundary.
    //
    // 日本語
    // コールドオープン（新規に開き直し）でも同じ健全な状態が見える: 停止した認可は無く、
    // エージェント待ちが次の Turn の境界へ漏れ出していない。
    const reopened = await open('boot-3', false);
    try {
      const authorization = await reopened.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { consumed: true },
        ]);
      }
    } finally {
      await reopened.close();
    }
  });

  // 【補足】parkNeedsNoRuntimeSettlement（ランタイム側の決着が不要で、近道としてすぐ終端化できるか）の判定を確認する。
  // チェックポイントが無い新規 Session では true、エージェント待ちで停止していれば false
  // （子の決着が必要なので近道は不可）。開き直した Session でも同じ判定になること。
  it('the parked wait is never the cancellation-takeover short-circuit (R1-3)', async () => {
    const fresh = await open('boot-0', true);
    try {
      // Baseline: no checkpoint yet — the journal alone answers the park.
      //
      // 日本語
      // 基準: まだチェックポイントが無いので、ジャーナルだけで停止状態に答えられる。
      await expect(parkNeedsNoRuntimeSettlement(fresh)).resolves.toBe(true);
      await park(fresh, false);
      // The dead wait owes the child runs their settlement: settling the
      // terminal record directly would strand the dangling functionCall
      // and orphan the ledger, so the separation must refuse — at once,
      // against the still-open owner whose durable wait predicates the
      // verdict.
      //
      // 日本語
      // 死んだ待ちには子の実行の決着という未払いがある: 終端レコードを直接書いて決着させると、
      // 応答の無い functionCall が取り残され、台帳も孤立してしまう。そのため近道は拒否されなければならない。
      // それも、永続的な待ちが判定の根拠となる、まだ開いている所有者に対してすぐに。
      await expect(parkNeedsNoRuntimeSettlement(fresh)).resolves.toBe(false);
    } finally {
      await fresh.close();
    }
    resetManagedRuntimeDispatchGatesForTest();
    // A cold open judges the same park the same way.
    //
    // 日本語
    // コールドオープンでも同じ停止状態を同じように判定する。
    const replacement = await open('boot-1', false);
    try {
      await expect(parkNeedsNoRuntimeSettlement(replacement)).resolves.toBe(
        false,
      );
    } finally {
      await replacement.close();
    }
  });

  // 【補足】親が死ぬ前に失敗（quota_exceeded）していた受付済みの孤児には、その終端の原因
  // （'Child agent run failed'）を取り込み、「受付前に中断された」という作り話の記録を作らないことを確認する。
  it('a failed admitted orphan folds its terminal cause, never the never-admitted answer (R1-10)', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
      // The orphan failed before its parent died: the poll's third exit
      // must fold that terminal cause, not mint a never-admitted record.
      //
      // 日本語
      // 孤児は親が死ぬ前に失敗していた: ポーリングの 3 つ目の終了経路でその終端原因を取り込む必要があり、
      // 「受付されなかった」記録を作ってはいけない。
      await childrenOf(first).settleFailed(orphanRunId, {
        stopReason: 'quota_exceeded',
        reason: 'byte_limit',
        started: false,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      expect(filled).toBe(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'Child agent run failed',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'interrupted before this child agent was admitted',
      );
    } finally {
      await replacement.close();
    }
  });

  // 【補足】バックグラウンド実行（completion: 'sent'）の孤児は、完了をポーリングで待たず、
  // 「バックグラウンドで開始された」という受領を取り込むことを確認する。
  it('a background-completion orphan folds the started receipt, never a poll (R1-24)', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      // Background delegations complete through the task surface, never
      // the wait's poll: the sent-completion record is all the fill has.
      //
      // 日本語
      // バックグラウンドの委任はタスクの仕組みを通じて完了し、待ちのポーリングでは完了しない:
      // fill が持っているのは送信済み（sent）の完了記録だけ。
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'sent',
        description: 'background audit',
        prompt: 'review later',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      expect(filled).toBe(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      // The live background arm's started receipt names the task the
      // model should track — never the wait's abandoned answer nor the
      // never-admitted one.
      //
      // 日本語
      // 稼働中のバックグラウンド経路と同じ「開始」の受領が、モデルが追跡すべきタスクを示す。
      // 待ちの放棄応答や、受付されなかった応答にはしない。
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'started in the background',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled before the child agent finished',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled before this child agent was admitted',
      );
    } finally {
      await replacement.close();
    }
  });

  // #13858 R4-7/R3-8: the gap fill answers a workflow orphan with the
  // workflow kind, background receipt and terminal cause alike.
  //
  // 日本語
  // #13858 R4-7/R3-8: gap fill は workflow の孤児に対して、バックグラウンドの受領でも終端原因でも
  // workflow 種別の文言で応答する。
  it('a workflow orphan folds its own kind on both fill arms', async () => {
    await parkWedged(true);
    const first = await open('boot-2', false);
    try {
      await settleTheChild(first);
      await resumeTurn(first, []).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const orphanRunId = await admitWorkflowChild(first, 'call-2', 'sent');
      expect(orphanRunId).toBe(`${PROMPT_ID}:call-2`);
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      expect(
        await fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).toBe(1);
      const callTwo = toolResultEntries(await replacement.sink.project()).find(
        (entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'Workflow child started in the background',
      );
    } finally {
      await replacement.close();
    }
  });

  // 【補足】settleInterruptedTurnRuntime（中断された Turn の決着処理）が、待ち（call-1）には放棄応答、
  // 未受付の兄弟（call-2）には中断の文言を取り込み、チェックポイントを実行可能に戻すこと、
  // 再実行しても応答が増えない（2 件のまま）ことを確認する。
  it('the interrupted-turn settlement folds the wait and answers the gaps, replayed silently (R1-3)', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const settle = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
      });
      expect(settle.kind).toBe('ready');
      let results = toolResultEntries(await replacement.sink.project());
      expect(results).toHaveLength(2);
      const texts = results.flatMap((entry) =>
        (entry.message?.parts ?? []).map((part) =>
          JSON.stringify(part.functionResponse?.response),
        ),
      );
      // call-1 meets the live arm's abandoned answer; call-2, never
      // admitted, meets the interruption's own wording (R1-49).
      //
      // 日本語
      // call-1 には稼働中の経路と同じ放棄応答が、受付されなかった call-2 には中断専用の文言が入る（R1-49）。
      expect(
        texts.some((text) =>
          text.includes('cancelled before the child agent finished'),
        ),
      ).toBe(true);
      expect(
        texts.some((text) =>
          text.includes('interrupted before this child agent was admitted'),
        ),
      ).toBe(true);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'model_output_committed',
        );
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      // A replayed settlement is silent: the wait stands resolved and the
      // journal already carries both answers.
      //
      // 日本語
      // 再実行した決着処理は何もしない: 待ちは解決済みで、ジャーナルにはすでに両方の応答がある。
      const replayed = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
      });
      expect(replayed.kind).toBe('ready');
      results = toolResultEntries(await replacement.sink.project());
      expect(results).toHaveLength(2);
    } finally {
      await replacement.close();
    }
  });

  // 【補足】その Session のチーム機能（team_create / task_create 等）を扱う HostedTeamSession を作る。
  function teamsOf(session: ManagedSession): HostedTeamSession {
    return new HostedTeamSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
      new HostedChildAgentSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
      ),
    );
  }

  // A batch of team calls parks nothing, so in yolo mode the checkpoint
  // never binds the Turn: the settlement still answers what committed and
  // leaves every other call to the answer core's orphan repair gives.
  //
  // 日本語
  // チーム系の呼び出しのバッチは何も停止（park）させないので、yolo モード（自動承認）では
  // チェックポイントが Turn に結び付かない。それでも決着処理はコミット済みのもの（call-2, call-3）には
  // 応答し、それ以外の呼び出し（call-6）は core の孤児修復が与える応答に任せる。
  it('the interrupted-turn settlement answers committed team calls on a checkpoint the Turn never bound', async () => {
    const first = await open('boot-1', true);
    try {
      const contentRef = await first.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'team up' }])),
      );
      const admissionRef = await first.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
      );
      await first.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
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
      await createManagedHarnessHandle(first).ensureRunnable();
      const call = (id: string, name: string) => ({
        functionCall: { id, name, args: {} },
      });
      await first.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            call('call-2', 'team_create'),
            call('call-3', 'task_create'),
            call('call-6', 'read_file'),
          ],
        },
      });
      const teams = teamsOf(first);
      await teams.run(
        'team_create',
        { team_name: 'review' },
        `${PROMPT_ID}:call-2`,
      );
      await teams.run(
        'task_create',
        { subject: 'Audit', description: 'a' },
        `${PROMPT_ID}:call-3`,
      );
      const verdict = await first.authority.harnessRunAuthorization();
      expect(
        verdict.status === 'runnable'
          ? verdict.checkpoint.identity.turnId
          : null,
      ).not.toBe(PROMPT_ID);
    } finally {
      await first.close();
    }
    resetManagedRuntimeDispatchGatesForTest();
    const replacement = await open('boot-2', false);
    try {
      const settle = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
        teams: teamsOf(replacement),
      });
      expect(settle.kind).toBe('ready');
      const answers = new Map(
        toolResultEntries(await replacement.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      expect(answers.get('call-2')).toContain('committed its team change');
      expect(answers.get('call-3')).toContain('committed its team change');
      // A call that committed nothing keeps the answer its route gives.
      //
      // 日本語
      // 何もコミットしていない呼び出しは、そのルートが与える応答のままにする（ここでは応答を書かない）。
      expect(answers.has('call-6')).toBe(false);
    } finally {
      await replacement.close();
    }
  }, 10_000);

  // A resuming route answers only the calls no Runtime settlement ever
  // will: a team or agent call that committed nothing is told it never
  // ran, a Runtime call stays with the checkpoint, and an admitted
  // foreground child is never told it did not start.
  //
  // 日本語
  // 再開（resume）するルートは、ランタイム側の決着が今後も決して応答しない呼び出しにだけ応答する:
  // 何もコミットしていないチーム／agent の呼び出しには「実行されなかった」と伝え、ランタイムで実行される
  // 呼び出し（read_file）はチェックポイント側に任せ、受付済みのフォアグラウンドの子（call-1）には
  // 「開始しなかった」とは決して伝えない。
  // 【補足】結果として call-3（task_create）と call-4（agent）の 2 件だけに応答する。
  it('answers a resumed Turn whole except its Runtime calls and admitted children', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'agent', args: {} } },
            { functionCall: { id: 'call-2', name: 'read_file', args: {} } },
            { functionCall: { id: 'call-3', name: 'task_create', args: {} } },
            { functionCall: { id: 'call-4', name: 'agent', args: {} } },
          ],
        },
      });
      expect(
        await answerResumedTurnCalls({
          session,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          children: childrenOf(session),
          teams: teamsOf(session),
        }),
      ).toBe(2);
      const answers = new Map(
        toolResultEntries(await session.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      // call-1 is the admitted foreground child the wait owns.
      //
      // 日本語
      // call-1 は待ちが所有する受付済みのフォアグラウンドの子なので、ここでは応答しない。
      expect(answers.has('call-1')).toBe(false);
      expect(answers.has('call-2')).toBe(false);
      expect(answers.get('call-3')).toContain('The tool call never ran');
      expect(answers.get('call-4')).toContain('The tool call never ran');
    } finally {
      await session.close();
    }
  });

  // H4d-b: a send_message writes only to the journal before its answer,
  // like a team call: what it committed is answered as sent on every
  // route, and one that committed nothing is told it never ran where the
  // turn resumes.
  //
  // 日本語
  // H4d-b: send_message はチーム系の呼び出しと同様、応答の前にジャーナルにしか書き込まない:
  // コミット済みのものはどのルートでも「送信済み」と応答し、何もコミットしていないものには
  // Turn を再開するルートで「実行されなかった」と伝える。
  // 【注意: 実装との差異】このコメントは send_message のテスト（下の 'answers an interrupted
  // send_message by what it committed'）の説明だが、直下にあるのは workflow 用ヘルパー
  // admitWorkflowChild である（配置がずれている）。
  /** A workflow launch of call `callId`, admitted with `completion`. （呼び出し `callId` の workflow 起動を、`completion` 指定で受付する） */
  // 【補足】completion: 'sent' はバックグラウンド実行（結果はタスク経由）、'tool' はフォアグラウンド
  // （ツール結果として待つ）。戻り値は '<promptId>:<callId>' 形式の子実行 ID。
  async function admitWorkflowChild(
    session: ManagedSession,
    callId: string,
    completion: 'sent' | 'tool',
  ): Promise<string> {
    const childRunId = `${PROMPT_ID}:${callId}`;
    await childrenOf(session).admitWorkflow({
      childRunId,
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion,
      script: 'return 1;',
      args: null,
      definition: {
        definitionId: 'workflow/unnamed',
        definitionRevision: 1,
        definitionDigest: 'a'.repeat(64),
      },
      workingDirectory: '.',
      executionCallId: childRunId,
    });
    return childRunId;
  }

  // #13858 R3-9: a committed workflow launch is answered by what committed
  // on both the settling and the resuming route, exactly like an agent
  // launch — and its started receipt names the workflow kind (R4-7).
  //
  // 日本語
  // #13858 R3-9: コミット済みの workflow 起動は、決着ルートでも再開ルートでも、agent の起動と
  // まったく同じくコミット内容に基づいて応答される。その「開始」の受領には workflow 種別が示される（R4-7）。
  // 【補足】call-5（バックグラウンド）は決着ルート（answerCommittedTurnCalls）で「バックグラウンドで開始」、
  // call-6（フォアグラウンド）は待ちの担当なので応答しない、call-7（未起動）は再開ルート
  // （answerResumedTurnCalls）で「実行されなかった」になることを確認する。
  it('answers an interrupted workflow launch by what it committed', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      const children = childrenOf(session);
      const background = await admitWorkflowChild(session, 'call-5', 'sent');
      await admitWorkflowChild(session, 'call-6', 'tool');
      await session.sink.write({
        uuid: 'assistant-2',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: ['call-5', 'call-6', 'call-7'].map((id) => ({
            functionCall: { id, name: 'workflow', args: {} },
          })),
        },
      });
      const funnels = {
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        children,
      };
      const answers = async () =>
        new Map(
          toolResultEntries(await session.sink.project()).flatMap((entry) =>
            (entry.message?.parts ?? []).map((part) => [
              part.functionResponse?.id,
              JSON.stringify(part.functionResponse?.response),
            ]),
          ),
        );
      expect(await answerCommittedTurnCalls(funnels)).toBe(1);
      expect((await answers()).get('call-5')).toContain(
        `Workflow child started in the background as ${children.taskIdOf(background)}`,
      );
      // The admitted foreground launch stays its wait's to answer.
      //
      // 日本語
      // 受付済みのフォアグラウンド起動への応答は、その待ちが担当する。
      expect((await answers()).has('call-6')).toBe(false);
      expect(await answerResumedTurnCalls(funnels)).toBe(1);
      const resumed = await answers();
      expect(resumed.get('call-7')).toContain('The tool call never ran');
      expect(resumed.has('call-6')).toBe(false);
    } finally {
      await session.close();
    }
  });

  // 【補足】バックグラウンドの子へ send_message した call-5（コミット済み）、何もコミットしていない
  // call-6、ランタイムで実行される call-7（read_file）を含むラウンドで、
  // 決着ルートは call-5 にだけ「子へ配信待ち」と応答し、再開ルートは追加で call-6 に
  // 「実行されなかった」と応答する（call-7 には応答しない）ことを確認する。
  it('answers an interrupted send_message by what it committed', async () => {
    const session = await open('boot-1', true);
    try {
      const contentRef = await session.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'ask the child' }])),
      );
      const admissionRef = await session.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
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
      await createManagedHarnessHandle(session).ensureRunnable();
      const children = childrenOf(session);
      const childRunId = `${PROMPT_ID}:call-4`;
      await children.admit({
        childRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'sent',
        description: 'audit the diff',
        prompt: 'review the change',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-shell/1',
          definitionRevision: 1,
          definitionDigest:
            session.authority.sessionHeader.definitionRef.digest,
        },
        workingDirectory: '.',
        workspaceMode: 'shared',
        executionCallId: childRunId,
      });
      await children.dispatchStarted(childRunId, {
        dispatchId: 'dispatch-1',
        runtime: { runtimeBindingId: 'binding-1', generation: '1' },
      });
      await children.attach(childRunId, 'child-session-1');
      const sent = await children.sendToChild({
        taskId: children.taskIdOf(childRunId),
        text: 'also check the tests',
        messageId: sessionMessageId({
          senderSessionId: SESSION_ID,
          turnId: PROMPT_ID,
          callId: 'call-5',
        }),
        continuationRunId: `${PROMPT_ID}:call-5`,
        executionCallId: `${PROMPT_ID}:call-5`,
        closing: false,
      });
      expect(sent.kind).toBe('message');
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: { id: 'call-5', name: 'send_message', args: {} },
            },
            {
              functionCall: { id: 'call-6', name: 'send_message', args: {} },
            },
            { functionCall: { id: 'call-7', name: 'read_file', args: {} } },
          ],
        },
      });
      const funnels = {
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        children,
        teams: teamsOf(session),
        messages: new HostedSessionMessageSession(
          { authority: session.authority, resources: session.resources },
          sessionKey,
          children,
          undefined,
        ),
      };
      const answers = async () =>
        new Map(
          toolResultEntries(await session.sink.project()).flatMap((entry) =>
            (entry.message?.parts ?? []).map((part) => [
              part.functionResponse?.id,
              JSON.stringify(part.functionResponse?.response),
            ]),
          ),
        );
      // A settling route answers only what committed.
      //
      // 日本語
      // 決着ルートはコミット済みのものにだけ応答する。
      expect(await answerCommittedTurnCalls(funnels)).toBe(1);
      expect((await answers()).get('call-5')).toContain(
        `Message queued for delivery to child agent ${children.taskIdOf(childRunId)}`,
      );
      expect((await answers()).has('call-6')).toBe(false);
      // A resuming route also tells the one that committed nothing.
      //
      // 日本語
      // 再開ルートは、何もコミットしていないものにも応答する。
      expect(await answerResumedTurnCalls(funnels)).toBe(1);
      const resumed = await answers();
      expect(resumed.get('call-6')).toContain('The tool call never ran');
      expect(resumed.has('call-7')).toBe(false);
    } finally {
      await session.close();
    }
  });

  /** A background child of call `callId`, attached and running. （呼び出し `callId` のバックグラウンドの子を、アタッチ済み・実行中の状態で用意する） */
  async function launchBackgroundChild(
    session: ManagedSession,
    callId: string,
  ): Promise<string> {
    const children = childrenOf(session);
    const childRunId = `${PROMPT_ID}:${callId}`;
    await children.admit({
      childRunId,
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion: 'sent',
      description: 'audit the diff',
      prompt: 'review the change',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-shell/1',
        definitionRevision: 1,
        definitionDigest: session.authority.sessionHeader.definitionRef.digest,
      },
      workingDirectory: '.',
      workspaceMode: 'shared',
      executionCallId: childRunId,
    });
    await children.dispatchStarted(childRunId, {
      dispatchId: `dispatch-${callId}`,
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, `child-session-${callId}`);
    return childRunId;
  }

  // 【補足】send_message のメッセージ ID を、本番と同じ導出方法（送信者 Session・Turn・呼び出し ID）で作る。
  function messageIdOf(callId: string): string {
    return sessionMessageId({
      senderSessionId: SESSION_ID,
      turnId: PROMPT_ID,
      callId,
    });
  }

  // 【補足】完了済みの子へ send_message すると「継続（continuation）」として新しい子実行になり（call-5）、
  // 子 Session から親への send_message（call-6）は親宛てのキューに入る。どちらもコミット済みなので、
  // 決着ルートがそれぞれ「継続した」「親へ配信待ち」と応答することを確認する。
  it('answers an interrupted send_message to the parent and a continuation by what they committed', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      const children = childrenOf(session);
      const childRunId = await launchBackgroundChild(session, 'call-4');
      await children.settleCompleted(childRunId, {
        result: Buffer.from('{"review":"clean"}', 'utf8'),
        receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
      });
      await children.accept(childRunId, {});
      const continued = await children.sendToChild({
        taskId: children.taskIdOf(childRunId),
        text: 'now check the tests',
        messageId: messageIdOf('call-5'),
        continuationRunId: `${PROMPT_ID}:call-5`,
        executionCallId: `${PROMPT_ID}:call-5`,
        closing: false,
      });
      expect(continued.kind).toBe('continuation');
      const messages = new HostedSessionMessageSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
        children,
        { parentSessionId: randomUUID(), parentChildRunId: 'run-up' },
      );
      await messages.sendToParent({
        text: 'which branch?',
        messageId: messageIdOf('call-6'),
        executionCallId: `${PROMPT_ID}:call-6`,
        closing: false,
      });
      await session.sink.write({
        uuid: 'assistant-2',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: { id: 'call-5', name: 'send_message', args: {} },
            },
            {
              functionCall: { id: 'call-6', name: 'send_message', args: {} },
            },
          ],
        },
      });
      expect(
        await answerCommittedTurnCalls({
          session,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          children,
          messages,
        }),
      ).toBe(2);
      const answers = new Map(
        toolResultEntries(await session.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      expect(answers.get('call-5')).toContain(
        `continued it as ${children.taskIdOf(`${PROMPT_ID}:call-5`)}`,
      );
      expect(answers.get('call-6')).toContain(
        'Message queued for delivery to the parent agent',
      );
    } finally {
      await session.close();
    }
  });

  // The parked round's gap fill runs first on the continue, cancel and
  // funnel routes: a send_message that committed keeps the answer it
  // earned there too, and one that committed nothing gets the fill's.
  //
  // 日本語
  // 停止中ラウンドの gap fill は、continue・cancel・決着処理の各ルートで最初に実行される:
  // コミット済みの send_message（call-5）はそこでも本来の応答を得て、何もコミットしていないもの（call-7）は
  // fill の応答（未到達の文言）を受け取る。待ちが所有する call-1 には応答しない。
  it('the parked-round gap fill answers a committed send_message by what it sent', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      const children = childrenOf(session);
      const childRunId = await launchBackgroundChild(session, 'call-4');
      expect(
        (
          await children.sendToChild({
            taskId: children.taskIdOf(childRunId),
            text: 'also check the tests',
            messageId: messageIdOf('call-5'),
            continuationRunId: `${PROMPT_ID}:call-5`,
            executionCallId: `${PROMPT_ID}:call-5`,
            closing: false,
          })
        ).kind,
      ).toBe('message');
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'agent', args: {} } },
            {
              functionCall: { id: 'call-5', name: 'send_message', args: {} },
            },
            {
              functionCall: { id: 'call-7', name: 'send_message', args: {} },
            },
          ],
        },
      });
      expect(
        await fillParkedRoundAgentGaps({
          managed: session,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children,
          messages: new HostedSessionMessageSession(
            { authority: session.authority, resources: session.resources },
            sessionKey,
            children,
            undefined,
          ),
        }),
      ).toBe(2);
      const answers = new Map(
        toolResultEntries(await session.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      expect(answers.get('call-5')).toContain(
        `Message queued for delivery to child agent ${children.taskIdOf(childRunId)}`,
      );
      expect(answers.get('call-7')).toContain(
        JSON.stringify(HOSTED_AGENT_CALL_NOT_REACHED_TEXT).slice(1, -1),
      );
      expect(answers.has('call-1')).toBe(false);
    } finally {
      await session.close();
    }
  });

  // 【補足】中断された Turn の決着処理は、終わらない受付済みの孤児を待たずに、すぐ放棄応答を
  // 取り込んで ready になる（テストのタイムアウト 10 秒以内に終わる）ことを確認する。孤児の台帳は残る。
  it('the interrupted-turn settlement does not wait on an admitted orphan (R3-1)', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      // The admitted orphan never terminates in this test: the funnel's
      // settlement must fold the abandoned answer at once, exactly like
      // the takeover cancellation, not poll past its own settle.
      //
      // 日本語
      // このテストでは受付済みの孤児は終了しない: 決着処理は、引き継ぎ時のキャンセルと同じく
      // 放棄応答をすぐに取り込む必要があり、自身の決着を越えてポーリングしてはいけない。
      const settle = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
      });
      expect(settle.kind).toBe('ready');
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      // The ledger keeps the orphan: it is abandoned, never revoked.
      //
      // 日本語
      // 台帳には孤児が残る: 放棄されただけで、取り消されてはいない。
      const record = childrenOf(replacement).record(orphanRunId);
      expect(record).toBeDefined();
      expect(record?.run.state).not.toBe('cancelled');
    } finally {
      await replacement.close();
    }
  }, 10_000);
});

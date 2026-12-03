/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-harness-checkpoint.ts（Harness チェックポイント v1）の単体テスト。
// Harness はエージェントの 1 ターンを包む制御層で、クラッシュ後も安全に再開できるよう、
// ターンの進行段階（continuation.phase）と未完了の作業グループ（attempt=モデル呼び出し、
// tools / runtime=ツール実行、approval=承認待ち、agentWait=子エージェント待ち、
// commandWait / commandLock=コマンド待ち）をチェックポイントとして永続化する。
// このテストは次の 2 種類を検証する:
// 1. 読み取り側（parseHarnessCheckpointV1 / tryParseHarnessCheckpointV1）: バイト列を厳密に検証し、
//    フェーズと作業グループの組み合わせが不正なら fail-closed（例外 / ok:false）にすること。
// 2. 書き込み側（create*HarnessCheckpoint 群）: 直前のチェックポイントから次のフェーズへの
//    遷移関数が、許されない遷移を生成前に拒否すること。
// 主なフェーズ: before_model → (await_action | await_runtime | await_agent | await_command)
//   → model_output_committed / results_ready → turn_settled → 次ターンの before_model。
// 本番での利用元: managed-harness-factory.ts（Harness ハンドル）、managed-session-authority.ts など。
import { describe, expect, it } from 'vitest';
import {
  authorizeParsedHarnessCheckpoint,
  createAwaitActionHarnessCheckpoint,
  createAwaitAgentHarnessCheckpoint,
  createAwaitRuntimeHarnessCheckpoint,
  createConsumedAgentWaitHarnessCheckpoint,
  createConsumedRuntimeResultsHarnessCheckpoint,
  createHookStoppedRuntimeHarnessCheckpoint,
  createInitialHarnessCheckpoint,
  createModelOutputCommittedHarnessCheckpoint,
  createNextTurnReadyHarnessCheckpoint,
  createResultsReadyHarnessCheckpoint,
  createTurnSettledHarnessCheckpoint,
  encodeHarnessCheckpointV1,
  parseHarnessCheckpointV1,
  tryParseHarnessCheckpointV1,
  type HarnessAgentWaitGroup,
  type HarnessCheckpointV1,
} from './managed-harness-checkpoint.js';
import {
  createAwaitCommandHarnessCheckpoint,
  createConsumedCommandWaitHarnessCheckpoint,
  harnessCommandLocked,
  type HarnessCommandWaitGroup,
} from './managed-harness-checkpoint.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

// 【補足】テスト共通の定数。DIGEST は SHA-256 形式（64 桁 hex）のダミー値、
// SESSION_KEY はチェックポイントが属するセッションの識別子（テナント / ワークスペース / セッション）。
const DIGEST = 'b'.repeat(64);
const SESSION_KEY = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: 'managed-session',
};

// 【補足】指定した kind のダミー永続参照（リソースストア上の資源を指す参照）を作る。
function ref(kind = 'managed-test'): ManagedSessionDurableRef {
  return {
    resourceId: 'res-1',
    kind,
    schemaVersion: 1,
    byteLength: 4,
    digest: DIGEST,
  };
}

// 【補足】初期チェックポイント（phase=before_model、作業グループはすべて null）を作るヘルパー。
// overrides で一部の識別子だけ差し替えられる。`Partial<Parameters<typeof f>[0]>` は
// 「関数 f の第 1 引数の型の全プロパティを省略可能にした型」を表す TypeScript の型演算。
function seed(
  overrides: Partial<Parameters<typeof createInitialHarnessCheckpoint>[0]> = {},
): HarnessCheckpointV1 {
  return createInitialHarnessCheckpoint({
    sessionKey: SESSION_KEY,
    checkpointId: 'ckpt-4',
    coveredSequence: 3,
    activationId: 'act-1',
    turnId: 'turn-1',
    promptId: null,
    definitionRevision: 'def-1',
    configRevision: 'cfg-1',
    inputDigest: DIGEST,
    previousCheckpointId: null,
    ...overrides,
  });
}

// 【補足】チェックポイントを永続化用のバイト列にエンコードする（本番と同じエンコーダを使う）。
function bytesOf(checkpoint: HarnessCheckpointV1): Buffer {
  return encodeHarnessCheckpointV1(checkpoint);
}

// 【補足】チェックポイントを JSON 経由でディープコピーし、edit で直接書き換えてからバイト列にする。
// 生成関数（create*）では作れない「壊れた・不正な」永続データを再現し、読み取り側の検証を試すために使う。
function mutate(
  checkpoint: HarnessCheckpointV1,
  edit: (value: Record<string, unknown>) => void,
): Buffer {
  const value = JSON.parse(JSON.stringify(checkpoint)) as Record<
    string,
    unknown
  >;
  edit(value);
  return Buffer.from(JSON.stringify(value), 'utf8');
}

// 【補足】出力をコミット済み（output_committed）のモデル呼び出し試行（attempt）のフィクスチャ。
function committedAttempt() {
  return {
    attemptId: 'att-1',
    routeRef: ref('managed-route'),
    capabilityRef: null,
    samplingRef: null,
    outputState: 'output_committed' as const,
    usageRef: ref('managed-usage'),
    budgetConsumed: 1,
  };
}

// 【補足】ユーザー操作（user_operation）由来で、回答待ち（requested）の承認のフィクスチャ。
// user_operation の承認はツール呼び出しに紐づかないので invocationRef は null。
function requestedUserApproval() {
  return {
    requestId: 'apr-1',
    kind: 'ask_user',
    source: 'user_operation' as const,
    optionsRef: ref('managed-approval'),
    inputRevision: 'rev-1',
    confirmationVersion: null,
    state: 'requested' as const,
    decisionRef: null,
    invocationRef: null,
  };
}

// 【補足】ツール 1 件が実行中（in_progress）で、Runtime 側へのディスパッチ（dispatch）が
// バインドされている状態のフィクスチャ。tools.items と runtime.bindings は executionCallId で対応する。
function inProgressRuntime() {
  return {
    tools: {
      batchId: 'batch-1',
      items: [
        {
          functionCallId: 'fc-1',
          toolName: 'read_file',
          executionCallId: 'ex-1',
          modelMessageId: 'msg-1',
          partIndex: 0,
          ordinal: 0,
          inputDigest: DIGEST,
          outcomeSource: 'runtime' as const,
          state: 'in_progress' as const,
          outcomeRef: null,
          consumed: false,
        },
      ],
    },
    runtime: {
      bindings: [
        {
          executionCallId: 'ex-1',
          invocationBindingId: 'bind-1',
          capabilityVersion: 'cap-1',
          policyVersion: 'pol-1',
          mediaVersion: null,
          state: 'dispatch' as const,
          progressCursor: null,
        },
      ],
    },
  };
}

// 【補足】指定した子エージェント実行（childRunId）を待つ agentWait グループを作る。
// 各 run は functionCallId（fc-1, fc-2, ...）を持ち、consumed=false（結果をまだ取り込んでいない）。
function agentWaitOf(childRunIds: readonly string[]): HarnessAgentWaitGroup {
  return {
    runs: childRunIds.map((childRunId, index) => ({
      childRunId,
      functionCallId: `fc-${index + 1}`,
      toolName: 'agent',
      modelMessageId: 'msg-1',
      consumed: false,
    })),
  };
}

describe('harness checkpoint v1', () => {
  // 【補足】初期チェックポイントが before_model で全グループ null であり、
  // エンコード → パースで元と同一に戻る（ラウンドトリップ）ことを検証する。
  it('round-trips a before_model checkpoint with all groups', () => {
    const checkpoint = seed();
    expect(checkpoint.continuation.phase).toBe('before_model');
    expect(checkpoint.attempt).toBeNull();
    expect(checkpoint.tools).toBeNull();
    expect(checkpoint.runtime).toBeNull();
    expect(checkpoint.approval).toBeNull();
    expect(parseHarnessCheckpointV1(bytesOf(checkpoint))).toEqual(checkpoint);
    expect(tryParseHarnessCheckpointV1(bytesOf(checkpoint))).toEqual({
      ok: true,
      checkpoint,
    });
  });

  // 【補足】未知のフェーズ（'streaming'）は契約エラーで拒否され、tryParse では reason='invalid' になることを検証する。
  it('rejects an unknown continuation phase', () => {
    const bytes = mutate(seed(), (value) => {
      const continuation = value['continuation'] as Record<string, unknown>;
      continuation['phase'] = 'streaming';
    });
    expect(() => parseHarnessCheckpointV1(bytes)).toThrow(
      ManagedSessionRecordError,
    );
    expect(() => parseHarnessCheckpointV1(bytes)).toThrow(
      /continuation.phase must be one of/,
    );
    const parsed = tryParseHarnessCheckpointV1(bytes);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('invalid');
  });

  // 【補足】before_model（モデル呼び出し前）なのに attempt を持つのは矛盾なので拒否することを検証する。
  it('rejects a before_model checkpoint that already carries an attempt', () => {
    const checkpoint = {
      ...seed(),
      attempt: committedAttempt(),
    };
    expect(() => parseHarnessCheckpointV1(bytesOf(checkpoint))).toThrow(
      /before_model cannot carry a model attempt/,
    );
  });

  // 【補足】承認の出所（source）と invocationRef の整合性チェック。
  // user_operation 由来なら invocationRef は null 必須、tool_call 由来なら必須（次のテスト）。
  it('rejects a user_operation approval that carries an invocation ref', () => {
    const checkpoint = {
      ...seed(),
      continuation: {
        phase: 'await_action' as const,
        pendingEventIds: [],
      },
      attempt: committedAttempt(),
      approval: {
        ...requestedUserApproval(),
        invocationRef: ref('managed-invocation'),
      },
    };
    expect(() => parseHarnessCheckpointV1(bytesOf(checkpoint))).toThrow(
      /approval.invocationRef must be null for a user_operation approval/,
    );
  });

  it('rejects a tool_call approval without an invocation ref', () => {
    const checkpoint = {
      ...seed(),
      continuation: {
        phase: 'await_action' as const,
        pendingEventIds: [],
      },
      attempt: committedAttempt(),
      approval: {
        ...requestedUserApproval(),
        source: 'tool_call' as const,
      },
    };
    expect(() => parseHarnessCheckpointV1(bytesOf(checkpoint))).toThrow(
      /approval.invocationRef is required for a tool_call approval/,
    );
  });

  // 【補足】await_runtime（Runtime 上のツール実行待ち）は、実行中ツールとディスパッチのバインドが無ければ不正。
  it('rejects await_runtime without in-flight tools and dispatch bindings', () => {
    const checkpoint = {
      ...seed(),
      continuation: {
        phase: 'await_runtime' as const,
        pendingEventIds: [],
      },
      attempt: committedAttempt(),
    };
    expect(() => parseHarnessCheckpointV1(bytesOf(checkpoint))).toThrow(
      /await_runtime requires in-progress tools and dispatch bindings/,
    );
  });

  // 【補足】以下 2 件は正常系: 承認待ちの await_action と、実行中ツール付きの await_runtime が受理されること。
  it('accepts await_action for a requested user_operation', () => {
    const checkpoint = {
      ...seed(),
      continuation: {
        phase: 'await_action' as const,
        pendingEventIds: [],
      },
      attempt: committedAttempt(),
      approval: requestedUserApproval(),
    };
    expect(parseHarnessCheckpointV1(bytesOf(checkpoint))).toEqual(checkpoint);
  });

  it('accepts await_runtime with in-progress tools and dispatch bindings', () => {
    const checkpoint = {
      ...seed(),
      continuation: {
        phase: 'await_runtime' as const,
        pendingEventIds: [],
      },
      attempt: committedAttempt(),
      tools: {
        batchId: 'batch-1',
        items: [
          {
            functionCallId: 'fc-1',
            toolName: 'read_file',
            executionCallId: 'ex-1',
            modelMessageId: 'msg-1',
            partIndex: 0,
            ordinal: 0,
            inputDigest: DIGEST,
            outcomeSource: 'runtime' as const,
            state: 'in_progress' as const,
            outcomeRef: null,
            consumed: false,
          },
        ],
      },
      runtime: {
        bindings: [
          {
            executionCallId: 'ex-1',
            invocationBindingId: 'bind-1',
            capabilityVersion: 'cap-1',
            policyVersion: 'pol-1',
            mediaVersion: null,
            state: 'dispatch' as const,
            progressCursor: 'cur-1',
          },
        ],
      },
    };
    expect(parseHarnessCheckpointV1(bytesOf(checkpoint))).toEqual(checkpoint);
  });

  // 【補足】チェックポイントに未知のフィールドがあれば拒否する（閉じたスキーマ。古い実装が
  // 新しい形式の意味を取り違えて再開するのを防ぐ）。
  it('rejects unknown fields on the checkpoint object', () => {
    const bytes = mutate(seed(), (value) => {
      value['agentSnapshot'] = { tokens: 1 };
    });
    expect(() => parseHarnessCheckpointV1(bytes)).toThrow(
      /harness checkpoint has the unknown field "agentSnapshot"/,
    );
    const parsed = tryParseHarnessCheckpointV1(bytes);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('invalid');
  });

  // 【補足】JSON でないデータや schemaVersion を持たない JSON は「不正（invalid）」ではなく
  // 「不透明（opaque）」= Harness チェックポイントではない別形式のデータとして分類されることを検証する。
  // 呼び出し側はこの区別で「壊れたチェックポイント」と「旧形式のデータ」を扱い分ける。
  it('classifies non-JSON and unversioned blobs as opaque', () => {
    expect(tryParseHarnessCheckpointV1(Buffer.from('first', 'utf8'))).toEqual({
      ok: false,
      reason: 'opaque',
      message: expect.stringMatching(/JSON/),
    });
    expect(
      tryParseHarnessCheckpointV1(
        Buffer.from('{"turn":1,"pending":[]}', 'utf8'),
      ),
    ).toEqual({
      ok: false,
      reason: 'opaque',
      message: 'checkpoint state has no Harness schemaVersion.',
    });
  });

  // 【補足】モデルのストリーミング出力が途中（outputState='started'）の状態は再開可能なフェーズではないため、
  // model_output_committed として永続化されていても拒否することを検証する。
  it('does not treat an in-flight model stream as a runnable phase', () => {
    const checkpoint = {
      ...seed(),
      continuation: {
        phase: 'model_output_committed' as const,
        pendingEventIds: [],
      },
      attempt: {
        ...committedAttempt(),
        outputState: 'started' as const,
        usageRef: null,
      },
    };
    expect(() => parseHarnessCheckpointV1(bytesOf(checkpoint))).toThrow(
      /an in-flight model stream is not a runnable checkpoint phase/,
    );
  });

  // 【補足】authorizeParsedHarnessCheckpoint は、パース済みチェックポイントの識別子（セッションキー、
  // チェックポイント ID、カバー済みシーケンス）が期待と一致するときだけ runnable を返し、
  // 別セッションのものなら blocked / identity_mismatch にすることを検証する。
  it('authorizes a parsed checkpoint only when identity matches', () => {
    const checkpoint = seed();
    expect(
      authorizeParsedHarnessCheckpoint(checkpoint, {
        sessionKey: SESSION_KEY,
        checkpointId: 'ckpt-4',
        coveredSequence: 3,
      }),
    ).toEqual({ status: 'runnable', checkpoint });
    expect(
      authorizeParsedHarnessCheckpoint(checkpoint, {
        sessionKey: { ...SESSION_KEY, sessionId: 'other-session' },
        checkpointId: 'ckpt-4',
        coveredSequence: 3,
      }),
    ).toMatchObject({ status: 'blocked', reason: 'identity_mismatch' });
  });

  // 【補足】turn_settled（ターン確定）から次ターン用チェックポイントを作ると、フェーズが before_model に戻り、
  // 保留イベント・attempt・tools などターン内の作業がクリアされ、識別子は新しいターンのものに更新される一方、
  // followUp の保留入力（pendingInputIds）は次ターンへ引き継がれることを検証する。
  it('clears in-flight groups when preparing the next-turn-ready checkpoint', () => {
    const previous = {
      ...seed(),
      continuation: {
        phase: 'turn_settled' as const,
        pendingEventIds: ['evt-1'],
      },
      attempt: committedAttempt(),
      followUp: {
        ...seed().followUp,
        pendingInputIds: ['in-2'],
      },
    };
    const next = createNextTurnReadyHarnessCheckpoint({
      previous,
      checkpointId: 'ckpt-6',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      activationId: 'act-2',
      turnId: 'turn-2',
      promptId: 'turn-2',
    });
    expect(next.continuation.phase).toBe('before_model');
    expect(next.continuation.pendingEventIds).toEqual([]);
    expect(next.attempt).toBeNull();
    expect(next.tools).toBeNull();
    expect(next.identity).toMatchObject({
      checkpointId: 'ckpt-6',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      activationId: 'act-2',
      turnId: 'turn-2',
      promptId: 'turn-2',
    });
    expect(next.resume.throughSequence).toBe(4);
    expect(next.followUp.pendingInputIds).toEqual(['in-2']);
    expect(parseHarnessCheckpointV1(bytesOf(next))).toEqual(next);
  });

  // 【補足】承認待ち（await_action）を作り、承認解決後に model_output_committed へ進むと
  // approval がクリアされ、待っていた attempt が引き継がれることを検証する。
  it('builds await_action from a previous checkpoint and resumes to model_output_committed', () => {
    const wait = createAwaitActionHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      approval: requestedUserApproval(),
    });
    expect(wait.continuation.phase).toBe('await_action');
    expect(wait.approval?.state).toBe('requested');
    expect(wait.resume.throughSequence).toBe(4);
    expect(parseHarnessCheckpointV1(bytesOf(wait))).toEqual(wait);

    const resumed = createModelOutputCommittedHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
    });
    expect(resumed.continuation.phase).toBe('model_output_committed');
    expect(resumed.approval).toBeNull();
    expect(resumed.attempt).toEqual(wait.attempt);
    expect(parseHarnessCheckpointV1(bytesOf(resumed))).toEqual(resumed);
  });

  // 【補足】待機中の attempt が無いチェックポイントからは model_output_committed を作れないことを検証する。
  it('rejects model_output_committed resume without the waited attempt', () => {
    expect(() =>
      createModelOutputCommittedHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-5',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
      }),
    ).toThrow(/requires the waited attempt/);
  });

  // 【補足】ツール実行の一連の流れを検証する:
  // 1. await_runtime: ツールが in_progress、バインドが dispatch
  // 2. results_ready: 実行結果（outcomeRef）が届き settled、まだ consumed=false
  // 3. フックによる停止（createHookStoppedRuntime）: 未消費の結果を保持したまま turn_settled にできる
  // 4. 通常の turn_settled は全結果の消費が前提なので、未消費のままでは作れない
  // 5. 結果を消費（consumed=true）した後は、フック停止の対象（未消費の結果）が無いので拒否される
  it('builds await_runtime from a previous checkpoint and resumes to results_ready', () => {
    const wait = createAwaitRuntimeHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      ...inProgressRuntime(),
    });
    expect(wait.continuation.phase).toBe('await_runtime');
    expect(wait.approval).toBeNull();
    expect(wait.tools?.items[0]?.state).toBe('in_progress');
    expect(wait.runtime?.bindings[0]?.state).toBe('dispatch');
    expect(parseHarnessCheckpointV1(bytesOf(wait))).toEqual(wait);

    const outcomeRef = ref('managed-tool-outcome');
    const ready = createResultsReadyHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      executionCallId: 'ex-1',
      outcomeRef,
    });
    expect(ready.continuation.phase).toBe('results_ready');
    expect(ready.tools?.items[0]).toMatchObject({
      state: 'settled',
      outcomeRef,
      consumed: false,
    });
    expect(ready.runtime?.bindings[0]?.state).toBe('settled');
    expect(parseHarnessCheckpointV1(bytesOf(ready))).toEqual(ready);

    const stopped = createHookStoppedRuntimeHarnessCheckpoint({
      previous: ready,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
    });
    expect(stopped.continuation.phase).toBe('turn_settled');
    expect(stopped.tools).toEqual(ready.tools);
    expect(stopped.runtime).toEqual(ready.runtime);
    expect(stopped.tools?.items[0]?.consumed).toBe(false);
    expect(parseHarnessCheckpointV1(bytesOf(stopped))).toEqual(stopped);
    expect(() =>
      createTurnSettledHarnessCheckpoint({
        previous: ready,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
      }),
    ).toThrow('every Runtime receipt to be consumed');
    expect(() =>
      createHookStoppedRuntimeHarnessCheckpoint({
        previous: wait,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
      }),
    ).toThrow('settled Runtime results not yet consumed');

    const consumed = createConsumedRuntimeResultsHarnessCheckpoint({
      previous: ready,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
    });
    expect(consumed.continuation.phase).toBe('results_ready');
    expect(consumed.tools?.items[0]).toMatchObject({
      state: 'settled',
      outcomeRef,
      consumed: true,
    });
    expect(parseHarnessCheckpointV1(bytesOf(consumed))).toEqual(consumed);
    expect(() =>
      createHookStoppedRuntimeHarnessCheckpoint({
        previous: consumed,
        checkpointId: 'ckpt-8',
        coveredSequence: 7,
        previousCheckpointId: 'ckpt-7',
      }),
    ).toThrow('settled Runtime results not yet consumed');
  });

  // 【補足】ツール 2 件を並行実行し、後のもの（ex-2）から先に結果が届いても個別に settled になること、
  // 全件そろうまでは await_runtime のままで、そろった時点で results_ready になることを検証する。
  it('settles multiple Runtime executions independently in reverse order', () => {
    const runtime = inProgressRuntime();
    const wait = createAwaitRuntimeHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      tools: {
        ...runtime.tools,
        items: [
          ...runtime.tools.items,
          {
            ...runtime.tools.items[0],
            functionCallId: 'fc-2',
            executionCallId: 'ex-2',
            ordinal: 1,
          },
        ],
      },
      runtime: {
        bindings: [
          ...runtime.runtime.bindings,
          {
            ...runtime.runtime.bindings[0],
            executionCallId: 'ex-2',
            invocationBindingId: 'bind-2',
          },
        ],
      },
    });
    const secondRef = ref('managed-tool-outcome-2');
    const partial = createResultsReadyHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      executionCallId: 'ex-2',
      outcomeRef: secondRef,
    });
    expect(partial.continuation.phase).toBe('await_runtime');
    expect(partial.tools?.items).toMatchObject([
      { executionCallId: 'ex-1', state: 'in_progress', outcomeRef: null },
      { executionCallId: 'ex-2', state: 'settled', outcomeRef: secondRef },
    ]);
    expect(partial.runtime?.bindings.map((binding) => binding.state)).toEqual([
      'dispatch',
      'settled',
    ]);
    expect(parseHarnessCheckpointV1(bytesOf(partial))).toEqual(partial);

    const firstRef = ref('managed-tool-outcome-1');
    const ready = createResultsReadyHarnessCheckpoint({
      previous: partial,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      executionCallId: 'ex-1',
      outcomeRef: firstRef,
    });
    expect(ready.continuation.phase).toBe('results_ready');
    expect(ready.tools?.items.map((item) => item.outcomeRef)).toEqual([
      firstRef,
      secondRef,
    ]);
    expect(ready.runtime?.bindings.map((binding) => binding.state)).toEqual([
      'settled',
      'settled',
    ]);
    expect(parseHarnessCheckpointV1(bytesOf(ready))).toEqual(ready);
  });

  // 【補足】承認待ちが残っている状態からツール実行待ちへは進めない（承認を飛ばして実行しない）ことを検証する。
  it('rejects await_runtime that still has a requested approval', () => {
    const previous = createAwaitActionHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      approval: requestedUserApproval(),
    });
    expect(() =>
      createAwaitRuntimeHarnessCheckpoint({
        previous,
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: committedAttempt(),
        ...inProgressRuntime(),
      }),
    ).toThrow(/cannot keep a requested approval/);
  });

  // 【補足】以下 2 件は遷移の前提フェーズ違反: 結果の消費は results_ready からのみ、
  // results_ready への遷移は await_runtime からのみ可能であることを検証する。
  it('rejects consumed Runtime results without a results_ready checkpoint', () => {
    expect(() =>
      createConsumedRuntimeResultsHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-5',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
      }),
    ).toThrow(/require a results_ready checkpoint/);
  });

  it('rejects results_ready resume without an await_runtime checkpoint', () => {
    expect(() =>
      createResultsReadyHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-5',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
        executionCallId: 'ex-1',
        outcomeRef: ref('managed-tool-outcome'),
      }),
    ).toThrow(/requires an await_runtime checkpoint/);
  });

  // 【補足】子エージェント待ち（await_agent）の流れを検証する。2 つの子実行を待ち、
  // 1 つ目を取り込む（consumed）と await_agent のまま、2 つ目も取り込むと model_output_committed へ進む。
  // 各段階でラウンドトリップできることも確認する。
  it('round-trips an await_agent checkpoint and its consumed advancement', () => {
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1', 'run-2']),
    });
    expect(wait.continuation.phase).toBe('await_agent');
    expect(wait.approval).toBeNull();
    expect(wait.agentWait?.runs).toHaveLength(2);
    expect(parseHarnessCheckpointV1(bytesOf(wait))).toEqual(wait);

    const partial = createConsumedAgentWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      childRunId: 'run-1',
    });
    expect(partial.continuation.phase).toBe('await_agent');
    expect(partial.agentWait?.runs).toMatchObject([
      { childRunId: 'run-1', consumed: true },
      { childRunId: 'run-2', consumed: false },
    ]);
    expect(parseHarnessCheckpointV1(bytesOf(partial))).toEqual(partial);

    const advanced = createConsumedAgentWaitHarnessCheckpoint({
      previous: partial,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      childRunId: 'run-2',
    });
    expect(advanced.continuation.phase).toBe('model_output_committed');
    expect(advanced.agentWait?.runs.every((run) => run.consumed)).toBe(true);
    expect(parseHarnessCheckpointV1(bytesOf(advanced))).toEqual(advanced);
  });

  // 【補足】agentWait / commandWait / commandLock の各キーは値が null でも必須であり、
  // キー自体が欠けたチェックポイントは拒否されることを検証する（旧形式との取り違え防止）。
  it.each(['agentWait', 'commandWait', 'commandLock'])(
    'rejects a checkpoint without the %s group',
    (group) => {
      const bytes = mutate(seed(), (value) => {
        delete value[group];
      });
      expect(() => parseHarnessCheckpointV1(bytes)).toThrow(group);
    },
  );

  // 【補足】await_agent を作れない前提状態を網羅する:
  // 承認待ちが残っている、未完了の子エージェント待ちがある、Runtime 上の実行中ツールがある、
  // 待機の原因となったモデル呼び出し（attempt）が無い。
  it('rejects an await_agent checkpoint against the other wait families', () => {
    expect(() =>
      createAwaitAgentHarnessCheckpoint({
        previous: createAwaitActionHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          approval: requestedUserApproval(),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        agentWait: agentWaitOf(['run-1']),
      }),
    ).toThrow(/cannot keep a requested approval/);
    expect(() =>
      createAwaitAgentHarnessCheckpoint({
        previous: createAwaitAgentHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          agentWait: agentWaitOf(['run-1']),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        agentWait: agentWaitOf(['run-2']),
      }),
    ).toThrow(/cannot replace an unfinished agent wait/);
    expect(() =>
      createAwaitAgentHarnessCheckpoint({
        previous: createAwaitRuntimeHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          ...inProgressRuntime(),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        agentWait: agentWaitOf(['run-1']),
      }),
    ).toThrow(/cannot carry in-flight Runtime work/);
    expect(() =>
      createAwaitAgentHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-5',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
        attempt: null,
        agentWait: agentWaitOf(['run-1']),
      }),
    ).toThrow(/requires the attempt/);
  });

  // 【補足】全件取り込み済みの agentWait グループは「履歴」なので、同じバッチの次の待機で上書きできるが、
  // 未完了の待機は上書きできないことを検証する。
  it('replaces an all-consumed carried group, never an unfinished wait', () => {
    const first = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    const consumedFirst = createConsumedAgentWaitHarnessCheckpoint({
      previous: first,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      childRunId: 'run-1',
    });
    // The first wait folded: its group is history — the second foreground
    // call of the same batch commits its own wait over it.
    // 最初の待機は取り込み済み（fold 済み）なので、そのグループは履歴にすぎない。
    // 同じバッチの 2 つ目のフォアグラウンド呼び出しは、その上に自分の待機をコミットする。
    const second = createAwaitAgentHarnessCheckpoint({
      previous: consumedFirst,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      attempt: null,
      agentWait: agentWaitOf(['run-2']),
    });
    expect(second.continuation.phase).toBe('await_agent');
    expect(second.agentWait?.runs).toMatchObject([{ childRunId: 'run-2' }]);
    expect(parseHarnessCheckpointV1(bytesOf(second))).toEqual(second);
    expect(() =>
      createAwaitAgentHarnessCheckpoint({
        previous: first,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
        attempt: null,
        agentWait: agentWaitOf(['run-2']),
      }),
    ).toThrow(/cannot replace an unfinished agent wait/);
  });

  // 【補足】agentWait の run 一覧で childRunId / functionCallId が重複している、
  // またはグループや run に未知のキーがある永続データを、パーサーが拒否することを検証する。
  it('rejects agentWait runs that repeat an identity or carry unknown keys', () => {
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    // A duplicated childRunId is one wait named twice.
    // childRunId の重複は、1 つの待機を 2 回挙げていることになる。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          const group = value['agentWait'] as { runs: unknown[] };
          group.runs = [
            group.runs[0],
            { ...(group.runs[0] as object), functionCallId: 'fc-dup' },
          ];
        }),
      ),
    ).toThrow(/repeats "run-1"/);
    // A duplicated functionCallId defeats the resume's exactly-once key.
    // functionCallId の重複は、再開時の「ちょうど 1 回（exactly-once）」のキーを無効にしてしまう。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          const group = value['agentWait'] as { runs: unknown[] };
          group.runs = [
            group.runs[0],
            { ...(group.runs[0] as object), childRunId: 'run-dup' },
          ];
        }),
      ),
    ).toThrow(/repeats "fc-1"/);
    // A would-be third field family is not silently tolerated.
    // 3 つ目のフィールド群になりそうな未知のキーを黙って許容しない。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['agentWait'] = { runs: [], extra: true };
        }),
      ),
    ).toThrow(/unknown field/);
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          const group = value['agentWait'] as {
            runs: Array<Record<string, unknown>>;
          };
          group.runs[0]!['ordinal'] = 0;
        }),
      ),
    ).toThrow(/unknown field/);
  });

  // 【補足】全件取り込み済みの agentWait グループが、次のモデル呼び出しラウンド
  // （model_output_committed）へそのまま引き継がれ、ラウンドトリップできることを検証する。
  it('carries the consumed group into the next model round', () => {
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    const consumed = createConsumedAgentWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      childRunId: 'run-1',
    });
    const round = createModelOutputCommittedHarnessCheckpoint({
      previous: consumed,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
    });
    expect(round.agentWait?.runs).toMatchObject([
      { childRunId: 'run-1', consumed: true },
    ]);
    // The carried advance is the exact shape §4's branch classifies: a
    // crash here classifies the wait instead of declining model_start.
    // (R1-58: this case pins the constructor's contract — production
    // delivers the carry through createConsumedAgentWaitHarnessCheckpoint
    // above; createModelOutputCommitted's sole production caller,
    // resolveDurableWait, can never see a non-null group, and the guard's
    // legal-carry side keeps exactly this case alive.)
    //
    // 日本語
    // 引き継がれた前進状態は、§4 の分岐が分類するまさにその形である。ここでクラッシュしても、
    // model_start を拒否するのではなく、待機として分類される。
    // （R1-58: このケースは生成関数の契約を固定するもの。本番では上の
    // createConsumedAgentWaitHarnessCheckpoint を通じて引き継ぎが行われる。
    // createModelOutputCommitted の本番での唯一の呼び出し元 resolveDurableWait は
    // null でないグループを見ることがなく、ガードの「正当な引き継ぎ」側がまさにこのケースを生かしている。）
    expect(parseHarnessCheckpointV1(bytesOf(round))).toEqual(round);
  });

  // 【補足】子実行の取り込み（createConsumedAgentWait）の前提違反を検証する:
  // await_agent でない、待っていない childRunId を指定した、既に前進済み（model_output_committed）。
  it('rejects consumed agent waits without the matching wait', () => {
    expect(() =>
      createConsumedAgentWaitHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-5',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
        childRunId: 'run-1',
      }),
    ).toThrow(/requires an await_agent checkpoint/);
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    expect(() =>
      createConsumedAgentWaitHarnessCheckpoint({
        previous: wait,
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        childRunId: 'run-other',
      }),
    ).toThrow(/has no run run-other/);
    const consumed = createConsumedAgentWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      childRunId: 'run-1',
    });
    expect(() =>
      createConsumedAgentWaitHarnessCheckpoint({
        previous: consumed,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
        childRunId: 'run-1',
      }),
    ).toThrow(/requires an await_agent checkpoint/);
  });

  // 【補足】読み取り側（パーサー）が、agentWait グループの置き場所が不正なチェックポイントを拒否することを検証する。
  // mutate() で生成関数では作れない不正データを直接作っている。
  it('rejects phase shapes that misplace the agent wait', () => {
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    // Empty run list cannot authorize the phase (read-path cardinality
    // fires before the phase shape ever judges it, R3-3).
    // 空の run 一覧ではこのフェーズを正当化できない（読み取り経路では、フェーズ形状の判定より先に
    // 件数チェックが発動する。R3-3）。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['agentWait'] = { runs: [] };
        }),
      ),
    ).toThrow(/requires at least one run/);
    // In-flight Runtime work excludes the agent wait.
    // Runtime 上で実行中の作業があるなら、子エージェント待ちとは両立しない。
    const runtime = inProgressRuntime();
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['tools'] = JSON.parse(JSON.stringify(runtime.tools));
          value['runtime'] = JSON.parse(JSON.stringify(runtime.runtime));
        }),
      ),
    ).toThrow(/cannot carry in-flight Runtime work/);
    // The runtime wait cannot carry the agent group either.
    // 逆に Runtime 待ち（await_runtime）も子エージェント待ちグループを持てない。
    const runtimeWait = createAwaitRuntimeHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      ...inProgressRuntime(),
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(runtimeWait, (value) => {
          value['agentWait'] = JSON.parse(JSON.stringify(wait.agentWait));
        }),
      ),
    ).toThrow(/cannot carry an agent wait/);
    // model_output_committed carries the group only once fully consumed.
    // model_output_committed がグループを持てるのは、全件取り込み済みになってからだけ。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(
          createModelOutputCommittedHarnessCheckpoint({
            previous: wait,
            checkpointId: 'ckpt-6',
            coveredSequence: 5,
            previousCheckpointId: 'ckpt-5',
          }),
          (value) => {
            value['agentWait'] = JSON.parse(JSON.stringify(wait.agentWait));
          },
        ),
      ),
    ).toThrow(/cannot carry an unconsumed agent wait/);
  });

  // 【補足】await_agent / model_output_committed 以外のすべてのフェーズ（before_model, await_action,
  // results_ready, turn_settled）で agentWait グループを持つデータが拒否されることを網羅的に検証する。
  it('rejects the agent group at every other phase too (R1-13)', () => {
    const group = agentWaitOf(['run-1']);
    // before_model: author a shape instead of mutating one.
    // before_model: 既存の形を書き換えるのではなく、形を自作して試す。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(seed(), (value) => {
          value['agentWait'] = JSON.parse(JSON.stringify(group));
        }),
      ),
    ).toThrow(/cannot carry an agent wait/);
    // await_action with a live approval.
    // 有効な承認待ちを持つ await_action。
    const awaited = createAwaitActionHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      approval: requestedUserApproval(),
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(awaited, (value) => {
          value['agentWait'] = JSON.parse(JSON.stringify(group));
        }),
      ),
    ).toThrow(/cannot carry an agent wait/);
    // await_agent carrying a requested approval is refused by both the
    // constructor and the parser.
    // 承認待ちを持つ await_agent は、生成関数とパーサーの両方で拒否される。
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: group,
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['approval'] = JSON.parse(
            JSON.stringify(requestedUserApproval()),
          );
        }),
      ),
    ).toThrow(/cannot keep a requested approval/);
    // results_ready never carries the group.
    // results_ready は決してグループを持たない。
    const runtimeWait = createAwaitRuntimeHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      ...inProgressRuntime(),
    });
    const results = createResultsReadyHarnessCheckpoint({
      previous: runtimeWait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      executionCallId: 'ex-1',
      outcomeRef: ref('managed-tool-outcome'),
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(results, (value) => {
          value['agentWait'] = JSON.parse(JSON.stringify(group));
        }),
      ),
    ).toThrow(/cannot carry an agent wait/);
    // turn_settled never carries it either.
    // turn_settled も同様に持たない。
    const consumedResults = createConsumedRuntimeResultsHarnessCheckpoint({
      previous: results,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
    });
    const settled = createTurnSettledHarnessCheckpoint({
      previous: consumedResults,
      checkpointId: 'ckpt-8',
      coveredSequence: 7,
      previousCheckpointId: 'ckpt-7',
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(settled, (value) => {
          value['agentWait'] = JSON.parse(JSON.stringify(group));
        }),
      ),
    ).toThrow(/turn_settled cannot carry/);
  });

  // 【補足】同じ子実行を 2 回取り込もうとすると「取り込み済み」として拒否されることを検証する
  // （二重取り込みで結果を 2 回モデルへ渡すことを防ぐ）。
  it('double-consume of the same run is refused while runs remain (R1-13)', async () => {
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1', 'run-2']),
    });
    const first = createConsumedAgentWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      childRunId: 'run-1',
    });
    // With run-2 outstanding the phase stays await_agent — so the second
    // fold of run-1 reaches the consumed guard rather than the phase
    // guard.
    // run-2 が未完了なのでフェーズは await_agent のまま。そのため run-1 の 2 回目の取り込みは、
    // フェーズのガードではなく「取り込み済み」のガードに到達する。
    expect(first.continuation.phase).toBe('await_agent');
    expect(() =>
      createConsumedAgentWaitHarnessCheckpoint({
        previous: first,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
        childRunId: 'run-1',
      }),
    ).toThrow(/is already consumed/);
  });

  // 【補足】書き込み側（生成関数）のガードと読み取り側の fail-closed を併せて検証する:
  // 空グループでの await_agent 生成、未取り込みグループの model_output_committed への引き継ぎは拒否、
  // 全件取り込み済みの引き継ぎは許可。
  it('write-side guards refuse the two rejected shapes (R1-6)', () => {
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    // An empty group cannot mint an await_agent even directly.
    // 空のグループでは、直接呼び出しでも await_agent を生成できない。
    expect(() =>
      createAwaitAgentHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: committedAttempt(),
        agentWait: { runs: [] },
      }),
    ).toThrow(/requires at least one run/);
    // Forwarding an unconsumed group into model_output_committed is
    // refused before the bytes could exist; this same module mints the
    // carried all-consumed shape through createConsumedAgentWait.
    // 未取り込みのグループを model_output_committed へ引き継ぐことは、バイト列が生成される前に拒否される。
    // 全件取り込み済みの引き継ぎ形は、同じモジュールの createConsumedAgentWait が生成する。
    expect(() =>
      createModelOutputCommittedHarnessCheckpoint({
        previous: wait,
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
      }),
    ).toThrow(/cannot carry an unconsumed agent wait/);
    // The legal carry stays open: fully consumed forwards the group.
    // 正当な引き継ぎは引き続き可能: 全件取り込み済みならグループを先へ渡す。
    const consumed = createConsumedAgentWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      childRunId: 'run-1',
    });
    // The read path is fail-closed on cardinality too: no producer mints
    // an empty group, at any phase (R3-3).
    // 読み取り経路も件数について fail-closed: どのフェーズでも空のグループを生成する処理は存在しない（R3-3）。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(consumed, (value) => {
          value['agentWait'] = { runs: [] };
        }),
      ),
    ).toThrow(/requires at least one run/);
    // And an all-consumed group read as still awaited fails closed: that
    // shape only ever means the wait already advanced (R3-3).
    // また、全件取り込み済みのグループが「まだ待機中（await_agent）」として読まれたら fail-closed にする。
    // その形は「待機が既に前進済み」以外の意味を持ち得ないため（R3-3）。
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['agentWait'] = JSON.parse(
            JSON.stringify({
              runs: wait.agentWait!.runs.map((run) => ({
                ...run,
                consumed: true,
              })),
            }),
          );
        }),
      ),
    ).toThrow(/cannot keep an all-consumed agent wait/);
    expect(
      createModelOutputCommittedHarnessCheckpoint({
        previous: consumed,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
      }).agentWait?.runs,
    ).toMatchObject([{ childRunId: 'run-1', consumed: true }]);
  });

  // 【補足】子エージェント待ちが無いときも agentWait キーは省略せず null として書き出されることを検証する
  // （キー欠落は旧形式扱いで拒否されるため、書き込み側は常にキーを出す必要がある）。
  it('writes a null agentWait group when no child wait is active', () => {
    const bytes = bytesOf(seed());
    expect(JSON.parse(bytes.toString('utf8'))).toHaveProperty(
      'agentWait',
      null,
    );
    expect(parseHarnessCheckpointV1(bytes).agentWait).toBeNull();
    // And the group itself always writes the key.
    // グループがある場合も、当然キーは常に書き出される。
    const wait = createAwaitAgentHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      agentWait: agentWaitOf(['run-1']),
    });
    const waitBytes = bytesOf(wait);
    expect(Object.keys(JSON.parse(waitBytes.toString('utf8')))).toContain(
      'agentWait',
    );
    expect(parseHarnessCheckpointV1(waitBytes).agentWait?.runs).toHaveLength(1);
  });
});

// 【補足】指定したコマンド ID を待つ commandWait グループを作る。folded=false は結果未取り込み。
// holdsWorkspaceMount はこの待機がワークスペースのマウント（共有ファイル領域）を保持しているかを表す。
function commandWaitOf(
  commandIds: readonly string[],
  holdsWorkspaceMount = false,
): HarnessCommandWaitGroup {
  return {
    runs: commandIds.map((commandId, index) => ({
      commandId,
      functionCallId: `fc-${index + 1}`,
      toolName: 'task_update',
      modelMessageId: 'msg-1',
      folded: false,
    })),
    holdsWorkspaceMount,
  };
}

// 【補足】コマンド待ち（await_command）に関するテスト群。構造は子エージェント待ち（agentWait）と
// ほぼ同じだが、取り込みを folded と呼ぶ点と、タイムアウト時にターン単位のロック
// （commandLock）を刻む点が異なる。
describe('command wait', () => {
  // 【補足】2 つのコマンドを待ち、1 つずつ取り込む（fold）流れを検証する。全件取り込みで
  // model_output_committed へ進み、holdsWorkspaceMount は途中でも保持される。
  it('round-trips an await_command checkpoint and its folded advancement', () => {
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1', 'cmd_2'], true),
    });
    expect(wait.continuation.phase).toBe('await_command');
    expect(wait.approval).toBeNull();
    expect(wait.agentWait).toBeNull();
    expect(wait.commandWait?.runs).toHaveLength(2);
    expect(wait.commandWait?.holdsWorkspaceMount).toBe(true);
    expect(parseHarnessCheckpointV1(bytesOf(wait))).toEqual(wait);

    const partial = createConsumedCommandWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      commandId: 'cmd_1',
    });
    expect(partial.continuation.phase).toBe('await_command');
    expect(partial.commandWait?.runs).toMatchObject([
      { commandId: 'cmd_1', folded: true },
      { commandId: 'cmd_2', folded: false },
    ]);
    expect(partial.commandWait?.holdsWorkspaceMount).toBe(true);
    expect(parseHarnessCheckpointV1(bytesOf(partial))).toEqual(partial);

    const advanced = createConsumedCommandWaitHarnessCheckpoint({
      previous: partial,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      commandId: 'cmd_2',
    });
    expect(advanced.continuation.phase).toBe('model_output_committed');
    expect(advanced.commandWait?.runs.every((run) => run.folded)).toBe(true);
    expect(parseHarnessCheckpointV1(bytesOf(advanced))).toEqual(advanced);
  });

  // Decision 4: the fold that carried the timeout stamps the Turn's lock,
  // and every later fold of the same wait carries it — a replacement
  // owner re-arms from it.
  // Decision 4: タイムアウトを運んできた取り込み（fold）がターンのロックを刻印し、同じ待機の
  // それ以降の取り込みはすべてそのロックを引き継ぐ。交代した所有者（別ワーカー）はそこから再武装する。
  // 【補足】タイムアウト付きの取り込み（timedOut: true）で commandLock = { turnId } が刻まれ、
  // その後の取り込み・前進でもロックが維持されることを検証する。
  it('carries the timeout lock on every fold after the one that stamped it', () => {
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1', 'cmd_2']),
    });
    expect(wait.commandLock).toBeNull();
    const stamped = createConsumedCommandWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      commandId: 'cmd_1',
      timedOut: true,
    });
    expect(stamped.continuation.phase).toBe('await_command');
    expect(stamped.commandLock).toEqual({ turnId: 'turn-1' });
    const advanced = createConsumedCommandWaitHarnessCheckpoint({
      previous: stamped,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      commandId: 'cmd_2',
    });
    expect(advanced.continuation.phase).toBe('model_output_committed');
    expect(advanced.commandLock).toEqual({ turnId: 'turn-1' });
    expect(parseHarnessCheckpointV1(bytesOf(advanced))).toEqual(advanced);
  });

  // The lock is the Turn's, not the wait group's: the Turn's next command
  // batch replaces the group and its Runtime work clears it, and neither
  // may unlock the Turn. The Turn's end drops it.
  // ロックは待機グループではなくターンに属する。ターンの次のコマンドバッチはグループを置き換え、
  // Runtime 作業はグループを消すが、どちらもターンのロックを解除してはならない。ロックはターンの終了で外れる。
  // 【補足】ロックが次のコマンドバッチや Runtime 待ちに移っても維持され（harnessCommandLocked が true）、
  // 次ターン準備チェックポイントを作った時点で null に戻ることを検証する。
  it("keeps the timeout lock through the Turn's later checkpoints and drops it when the Turn ends", () => {
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1']),
    });
    const locked = createConsumedCommandWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      commandId: 'cmd_1',
      timedOut: true,
    });
    expect(harnessCommandLocked(locked, 'turn-1')).toBe(true);
    const nextBatch = createAwaitCommandHarnessCheckpoint({
      previous: locked,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      attempt: null,
      commandWait: commandWaitOf(['cmd_2']),
    });
    expect(nextBatch.commandWait?.runs.map((run) => run.commandId)).toEqual([
      'cmd_2',
    ]);
    expect(harnessCommandLocked(nextBatch, 'turn-1')).toBe(true);
    expect(
      harnessCommandLocked(
        parseHarnessCheckpointV1(bytesOf(nextBatch)),
        'turn-1',
      ),
    ).toBe(true);
    const runtime = createAwaitRuntimeHarnessCheckpoint({
      previous: locked,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      attempt: committedAttempt(),
      ...inProgressRuntime(),
    });
    expect(runtime.commandWait).toBeNull();
    expect(harnessCommandLocked(runtime, 'turn-1')).toBe(true);
    expect(
      harnessCommandLocked(
        parseHarnessCheckpointV1(bytesOf(runtime)),
        'turn-1',
      ),
    ).toBe(true);
    // The ready checkpoint the settled Turn writes under its own id ends
    // it too, so an idle Session carries no lock key.
    // 確定したターンが自身の ID で書く次ターン準備チェックポイントでもロックは終わるので、
    // アイドル状態のセッションはロックを持たない。
    const settled = createNextTurnReadyHarnessCheckpoint({
      previous: locked,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      activationId: 'act-1',
      turnId: 'turn-1',
      promptId: null,
    });
    expect(settled.commandLock).toBeNull();
    expect(JSON.parse(bytesOf(settled).toString('utf8'))).toHaveProperty(
      'commandLock',
      null,
    );
    const nextTurn = createNextTurnReadyHarnessCheckpoint({
      previous: locked,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      activationId: 'act-1',
      turnId: 'turn-2',
      promptId: null,
    });
    expect(nextTurn.commandLock).toBeNull();
    expect(harnessCommandLocked(nextTurn, 'turn-2')).toBe(false);
  });

  // 【補足】ロックが無いときも commandLock キーは null として書き出されること、
  // 未知のキーや空の turnId を持つロック、commandWait 側に残った timedOut を拒否することを検証する。
  it('writes a null commandLock while the Turn is unlocked and rejects a malformed lock', () => {
    const bytes = bytesOf(seed());
    expect(JSON.parse(bytes.toString('utf8'))).toHaveProperty(
      'commandLock',
      null,
    );
    expect(parseHarnessCheckpointV1(bytes).commandLock).toBeNull();
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(seed(), (value) => {
          value['commandLock'] = { turnId: 'turn-1', timedOut: true };
        }),
      ),
    ).toThrow(/commandLock/);
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(seed(), (value) => {
          value['commandLock'] = { turnId: '' };
        }),
      ),
    ).toThrow(/commandLock\.turnId/);
    // The group no longer holds the lock: a stale stamp there is refused.
    // ロックはもう待機グループには保持されない: そこに残った古い刻印（timedOut）は拒否される。
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1']),
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          (value['commandWait'] as Record<string, unknown>)['timedOut'] = true;
        }),
      ),
    ).toThrow(/commandWait/);
  });

  // 【補足】await_command を作れない前提状態を網羅する: 承認待ちが残っている、未完了のコマンド待ち /
  // 子エージェント待ちがある、Runtime 上の実行中作業がある、attempt が無い。
  it('rejects an await_command checkpoint against the other wait families', () => {
    expect(() =>
      createAwaitCommandHarnessCheckpoint({
        previous: createAwaitActionHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          approval: requestedUserApproval(),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        commandWait: commandWaitOf(['cmd_1']),
      }),
    ).toThrow(/cannot keep a requested approval/);
    expect(() =>
      createAwaitCommandHarnessCheckpoint({
        previous: createAwaitCommandHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          commandWait: commandWaitOf(['cmd_1']),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        commandWait: commandWaitOf(['cmd_2']),
      }),
    ).toThrow(/cannot replace an unfinished command wait/);
    expect(() =>
      createAwaitCommandHarnessCheckpoint({
        previous: createAwaitAgentHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          agentWait: agentWaitOf(['run-1']),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        commandWait: commandWaitOf(['cmd_1']),
      }),
    ).toThrow(/cannot replace an unfinished agent wait/);
    expect(() =>
      createAwaitCommandHarnessCheckpoint({
        previous: createAwaitRuntimeHarnessCheckpoint({
          previous: seed(),
          checkpointId: 'ckpt-5',
          coveredSequence: 4,
          previousCheckpointId: 'ckpt-4',
          attempt: committedAttempt(),
          ...inProgressRuntime(),
        }),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: null,
        commandWait: commandWaitOf(['cmd_1']),
      }),
    ).toThrow(/cannot carry in-flight Runtime work/);
    expect(() =>
      createAwaitCommandHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-5',
        coveredSequence: 4,
        previousCheckpointId: 'ckpt-4',
        attempt: null,
        commandWait: commandWaitOf(['cmd_1']),
      }),
    ).toThrow(/requires the attempt/);
  });

  // 【補足】全件取り込み済みのコマンド待ちグループは、次のバッチの待機で置き換えられることを検証する。
  it('replaces an all-folded carried group, never an unfinished wait', () => {
    const first = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1']),
    });
    const folded = createConsumedCommandWaitHarnessCheckpoint({
      previous: first,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      commandId: 'cmd_1',
    });
    const next = createAwaitCommandHarnessCheckpoint({
      previous: folded,
      checkpointId: 'ckpt-7',
      coveredSequence: 6,
      previousCheckpointId: 'ckpt-6',
      attempt: null,
      commandWait: commandWaitOf(['cmd_2', 'cmd_3']),
    });
    expect(next.continuation.phase).toBe('await_command');
    expect(next.commandWait?.runs.map((run) => run.commandId)).toEqual([
      'cmd_2',
      'cmd_3',
    ]);
  });

  // 【補足】書き込み側のガード（空グループでの生成、未取り込みグループの引き継ぎ）と、
  // 読み取り側の検証（空グループ、boolean でない holdsWorkspaceMount）を検証する。
  // 全件取り込み済みグループの model_output_committed への引き継ぎは許可される。
  it('write-side guards refuse the two rejected shapes', () => {
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1']),
    });
    expect(() =>
      createAwaitCommandHarnessCheckpoint({
        previous: seed(),
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
        attempt: committedAttempt(),
        commandWait: { runs: [], holdsWorkspaceMount: false },
      }),
    ).toThrow(/requires at least one run/);
    expect(() =>
      createModelOutputCommittedHarnessCheckpoint({
        previous: wait,
        checkpointId: 'ckpt-6',
        coveredSequence: 5,
        previousCheckpointId: 'ckpt-5',
      }),
    ).toThrow(/cannot carry an unfolded command wait/);
    const folded = createConsumedCommandWaitHarnessCheckpoint({
      previous: wait,
      checkpointId: 'ckpt-6',
      coveredSequence: 5,
      previousCheckpointId: 'ckpt-5',
      commandId: 'cmd_1',
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(folded, (value) => {
          value['commandWait'] = { runs: [], holdsWorkspaceMount: false };
        }),
      ),
    ).toThrow(/requires at least one run/);
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(folded, (value) => {
          value['commandWait'] = JSON.parse(
            JSON.stringify({
              runs: folded.commandWait!.runs,
              holdsWorkspaceMount: 'maybe',
            }),
          );
        }),
      ),
    ).toThrow(/holdsWorkspaceMount must be a boolean/);
    expect(
      createModelOutputCommittedHarnessCheckpoint({
        previous: folded,
        checkpointId: 'ckpt-7',
        coveredSequence: 6,
        previousCheckpointId: 'ckpt-6',
      }).commandWait?.runs,
    ).toMatchObject([{ commandId: 'cmd_1', folded: true }]);
  });

  // 【補足】before_model / await_action で commandWait を持つデータ、承認待ちを持つ await_command、
  // 全件取り込み済みなのに await_command のままのデータを、パーサーが拒否することを検証する。
  it('rejects the command group at every other phase too', () => {
    const group = commandWaitOf(['cmd_1']);
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(seed(), (value) => {
          value['commandWait'] = JSON.parse(JSON.stringify(group));
        }),
      ),
    ).toThrow(/before_model cannot carry a command wait/);
    const awaited = createAwaitActionHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      approval: requestedUserApproval(),
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(awaited, (value) => {
          value['commandWait'] = JSON.parse(JSON.stringify(group));
        }),
      ),
    ).toThrow(/await_action cannot carry a command wait/);
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: group,
    });
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['approval'] = JSON.parse(
            JSON.stringify(requestedUserApproval()),
          );
        }),
      ),
    ).toThrow(/cannot keep a requested approval/);
    expect(() =>
      parseHarnessCheckpointV1(
        mutate(wait, (value) => {
          value['commandWait'] = JSON.parse(
            JSON.stringify({
              runs: [{ ...group.runs[0], folded: true }],
              holdsWorkspaceMount: false,
            }),
          );
        }),
      ),
    ).toThrow(/all-folded command wait/);
  });

  // 【補足】コマンド待ちが無いときも commandWait キーは null として書き出され、待機中は値付きで書き出されることを検証する。
  it('writes a null commandWait group when no command wait is active', () => {
    const bytes = bytesOf(seed());
    expect(JSON.parse(bytes.toString('utf8'))).toHaveProperty(
      'commandWait',
      null,
    );
    expect(parseHarnessCheckpointV1(bytes).commandWait).toBeNull();
    const wait = createAwaitCommandHarnessCheckpoint({
      previous: seed(),
      checkpointId: 'ckpt-5',
      coveredSequence: 4,
      previousCheckpointId: 'ckpt-4',
      attempt: committedAttempt(),
      commandWait: commandWaitOf(['cmd_1']),
    });
    const waitBytes = bytesOf(wait);
    expect(Object.keys(JSON.parse(waitBytes.toString('utf8')))).toContain(
      'commandWait',
    );
    expect(parseHarnessCheckpointV1(waitBytes).commandWait?.runs).toHaveLength(
      1,
    );
  });
});

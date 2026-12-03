/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ManagedSessionRecordError } from './managed-session-records.js';
import {
  isChildRunStart,
  isChildRunSuccessor,
  parseChildRun,
  type ChildAgentRun,
  type ChildSessionRun,
} from './managed-child-run-record.js';
import {
  isChildAcceptanceStart,
  isChildAcceptanceSuccessor,
  parseChildAcceptance,
} from './managed-child-acceptance-record.js';
import {
  MANAGED_CHILD_LIMITS,
  admitChildLaunch,
  childAcceptanceBody,
  childAcceptanceConsumedBody,
  childAttachBody,
  childCancelBody,
  childContinuationBody,
  childDeliveryBody,
  childDispatchBody,
  childFailBody,
  childLaunchBody,
  childRecoveryBlockedBody,
  childSettleCompletedBody,
  childStopRequestedBody,
  decodeChildLaunchEnvelope,
  decodeWorkflowLaunchEnvelope,
  encodeChildLaunchEnvelope,
  encodeWorkflowLaunchEnvelope,
  workflowLaunchBody,
} from './managed-child-operations.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

// 【補足】このファイルの役割: managed-child-operations.ts（子エージェント / ワークフローの子セッションを
// 起動・追跡するための純粋関数群）のテスト。主な観点:
// - 起動入力エンベロープ（ChildLaunchEnvelope / WorkflowLaunchEnvelope）の往復・上限・不正値の拒否
// - 起動の受け入れ判定 admitChildLaunch（終了処理中・ワークスペースモード・定義スコープ・深さ・同時実行数・
//   累計起動数・サイズ）がそれぞれ固有の理由で拒否すること
// - managed-child_run レコードのリビジョン組み立て関数を連鎖させた結果が、記録側の検証
//   （managed-child-run-record.ts の isChildRunStart / isChildRunSuccessor）で正当なチェーンになること
// - 親による受領（managed-child_acceptance）と、前回の子実行を引き継ぐ継続実行（continuation）
// 本番では packages/cli/src/serve/hosted-child-agent-session.ts がこれらの関数でレコードを書き込む。

// 【補足】テスト共通の固定値: 子エージェントの定義（ID・リビジョン・ダイジェスト）、各種リソース参照、
// ランタイムバインディング（どのランタイムの何世代目で実行しているか）。

const DEFINITION = {
  definitionId: 'agent-main',
  definitionRevision: 3,
  definitionDigest: 'f'.repeat(64),
};

function ref(kind: string, id: string): ManagedSessionDurableRef {
  return Object.freeze({
    resourceId: id,
    kind,
    schemaVersion: 1,
    byteLength: 2,
    digest: 'c'.repeat(64),
  });
}

const INPUT = ref('managed-input', 'input-1');
const RESULT = ref('managed-child-result', 'result-1');
const RECEIPT = ref('managed-runtime-receipt', 'receipt-1');
const BINDING = { runtimeBindingId: 'binding-1', generation: '1' };

// 【補足】子エージェントの起動リビジョン（child_run の最初のレコード）を作るヘルパー。
// completion: 'sent' は結果を親セッションへメッセージとして送る方式（'tool' はツール呼び出しの結果として返す方式）。
function launch(): ChildAgentRun {
  return childLaunchBody({
    childRunId: 'run-1',
    ownerScopeId: 'scope-main',
    rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
    completion: 'sent',
    inputRef: INPUT,
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: 'call-1',
    definition: DEFINITION,
  });
}

// 【補足】起動リビジョンから始め、steps の各関数を直前のリビジョンに順に適用してリビジョン列を作る。
// 可変長引数（...steps）は Java の可変長引数（varargs）と同様。
function chain(
  ...steps: Array<(previous: ChildSessionRun) => ChildSessionRun>
) {
  const bodies: ChildSessionRun[] = [launch()];
  for (const step of steps) bodies.push(step(bodies[bodies.length - 1]!));
  return bodies;
}

// 【補足】リビジョン列が正当なチェーンであることを検証する: 先頭は開始として妥当、全件がパース可能、
// 隣接する各組が「前 → 次」の正当な後継。失敗時はどのリビジョンで崩れたかをメッセージで示す。
function expectValidChain(bodies: readonly ChildSessionRun[]) {
  expect(isChildRunStart(bodies[0])).toBe(true);
  for (const body of bodies) expect(parseChildRun(body)).toBeDefined();
  for (let index = 1; index < bodies.length; index++) {
    expect(
      isChildRunSuccessor(bodies[index - 1], bodies[index]),
      `revision ${index + 1} must follow`,
    ).toBe(true);
  }
}

describe('managed child operations (H4b)', () => {
  describe('launch envelope', () => {
    // 【補足】基本的なエンベロープ（説明・プロンプト・定義）が encode → decode で元に戻ること。
    it('round-trips the bounded envelope', () => {
      const envelope = {
        description: 'audit the diff',
        prompt: 'review the change',
        definition: DEFINITION,
      };
      expect(
        decodeChildLaunchEnvelope(encodeChildLaunchEnvelope(envelope)),
      ).toEqual(envelope);
    });

    // 【補足】公開起動スナップショット（publicLaunch: 承認モード・モデル・モデル経路など起動時点の設定）を含む
    // エンベロープの往復と、フォールバック元のモデル経路（origin）付きの往復を確認する。
    // origin や publicLaunch の各フィールドに不正値（余分なキー、型違い、負数、範囲外、空白のみ、長すぎる値）が
    // あれば拒否される（閉じたスキーマ = closed snapshot）。
    it('round-trips a closed public snapshot without changing legacy envelopes', () => {
      const publicLaunch = {
        version: 1 as const,
        sourcePromptId: 'prompt-1',
        approvalMode: 'auto-edit' as const,
        approvalRevision: 7,
        modelId: 'model-1',
        modelRevision: 2,
        modelRoute: {
          authType: 'openai',
          endpointDigest: 'a'.repeat(64),
          providerPin: 'b'.repeat(64),
        },
        skillsRef: null,
      };
      const envelope = {
        description: 'audit',
        prompt: 'review',
        definition: DEFINITION,
        publicLaunch,
      };
      expect(
        decodeChildLaunchEnvelope(encodeChildLaunchEnvelope(envelope)),
      ).toEqual(envelope);
      const origin = { modelId: 'source-model', ...publicLaunch.modelRoute };
      const fallbackEnvelope = {
        ...envelope,
        publicLaunch: {
          ...publicLaunch,
          modelRoute: { ...publicLaunch.modelRoute, origin },
        },
      };
      expect(
        decodeChildLaunchEnvelope(encodeChildLaunchEnvelope(fallbackEnvelope)),
      ).toEqual(fallbackEnvelope);
      for (const invalid of [
        null,
        { ...origin, extra: true },
        { ...origin, modelId: ' ' },
        { ...origin, providerPin: 'bad' },
      ]) {
        expect(() =>
          encodeChildLaunchEnvelope({
            ...fallbackEnvelope,
            publicLaunch: {
              ...fallbackEnvelope.publicLaunch,
              modelRoute: {
                ...publicLaunch.modelRoute,
                origin: invalid as typeof origin,
              },
            },
          }),
        ).toThrow();
      }
      for (const patch of [
        { extra: true },
        { version: '1' },
        { version: true },
        { version: ['1'] },
        { approvalMode: ['yolo'] },
        { approvalRevision: -1 },
        { modelRevision: Number.MAX_SAFE_INTEGER + 1 },
        { sourcePromptId: ' ' },
        { modelId: '中'.repeat(200) },
        { skillsRef: {} },
      ]) {
        const bytes = Buffer.from(
          JSON.stringify({
            ...envelope,
            publicLaunch: { ...publicLaunch, ...patch },
          }),
        );
        expect(() => decodeChildLaunchEnvelope(bytes)).toThrow();
      }
    });

    // 【補足】説明文とエンベロープ全体のサイズ上限を検証する。上限ちょうどは許可、1 超過で 'byte_limit'。
    it('refuses an oversized description and envelope', () => {
      expect(() =>
        encodeChildLaunchEnvelope({
          description: 'd'.repeat(MANAGED_CHILD_LIMITS.maxDescriptionBytes + 1),
          prompt: 'p',
          definition: DEFINITION,
        }),
      ).toThrow('byte_limit');
      // The at-limit description encodes without a throw — a bound that
      // only rejects would leave the lawful window untested.
      // 日本語: 上限ちょうどの説明文は例外なくエンコードできる。拒否側だけを検証すると、
      // 許可されるべき範囲が未検証のまま残ってしまう。
      expect(() =>
        encodeChildLaunchEnvelope({
          description: 'd'.repeat(MANAGED_CHILD_LIMITS.maxDescriptionBytes),
          prompt: 'p',
          definition: DEFINITION,
        }),
      ).not.toThrow();
      expect(() =>
        encodeChildLaunchEnvelope({
          description: 'd',
          prompt: 'p'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes),
          definition: DEFINITION,
        }),
      ).toThrow('byte_limit');
    });

    // 【補足】JSON でない・配列・必須キー欠落・型違い・空の定義といった不正なバイト列は、
    // 'Child launch' を含むエラーで拒否される。
    it('refuses malformed envelope bytes', () => {
      for (const bytes of [
        Buffer.from('not json', 'utf8'),
        Buffer.from('[]', 'utf8'),
        Buffer.from('{"description":"d"}', 'utf8'),
        Buffer.from(
          JSON.stringify({
            description: 1,
            prompt: 'p',
            definition: DEFINITION,
          }),
          'utf8',
        ),
        Buffer.from(
          JSON.stringify({ description: 'd', prompt: 'p', definition: {} }),
          'utf8',
        ),
      ]) {
        expect(() => decodeChildLaunchEnvelope(bytes)).toThrow('Child launch');
      }
    });
  });

  // 【補足】起動の受け入れ判定 admitChildLaunch の検証。base は「受け入れられる既定の状況」で、
  // そこから 1 項目だけ変えて結果を確認する。
  // Parameters<typeof f>[0] は「関数 f の第 1 引数の型」を取り出す TypeScript のユーティリティ型。
  describe('launch admission', () => {
    const base: Parameters<typeof admitChildLaunch>[0] = {
      closing: false,
      depth: 1,
      activeInScope: 0,
      launchedInScope: 0,
      envelopeBytes: 100,
      workspaceMode: 'shared',
      childWorkspaces: false,
      childSnapshots: false,
      sameDefinition: true,
    };

    // 【補足】既定の状況（共有ワークスペース、深さ 1、枠に余裕あり）なら受け入れられる。
    it('admits the default launch', () => {
      expect(admitChildLaunch(base)).toEqual({ admitted: true });
    });

    // 【補足】worktree モード（git worktree で子専用の作業ツリーを使う）は、子ワークスペースを提供できるホストでのみ受け入れる。
    // 子ワークスペースがあってもスナップショットモードは受け入れない。
    it('admits a worktree launch only on a host that serves child Workspaces', () => {
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'worktree',
          childWorkspaces: true,
        }),
      ).toEqual({ admitted: true });
      expect(admitChildLaunch({ ...base, workspaceMode: 'worktree' })).toEqual({
        admitted: false,
        reason: 'workspace_mode',
      });
      // Child Workspaces alone never admit a snapshot (#13753 I3).
      // 子ワークスペースだけでは、スナップショットは決して受け入れられない（#13753 I3）。
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'snapshot',
          childWorkspaces: true,
        }),
      ).toEqual({ admitted: false, reason: 'workspace_mode' });
    });

    // 【補足】snapshot モードは子ワークスペースとスナップショットの両方を提供できるホストでのみ受け入れる。
    // スナップショットのフラグ単独では意味を持たず、他のモードの判定にも影響しない。
    it('admits a snapshot launch only on a host that serves child Workspaces and snapshots', () => {
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'snapshot',
          childWorkspaces: true,
          childSnapshots: true,
        }),
      ).toEqual({ admitted: true });
      // The snapshot flag counts only beside the child Workspace one.
      // スナップショットのフラグは、子ワークスペースのフラグと並んだときだけ意味を持つ。
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'snapshot',
          childSnapshots: true,
        }),
      ).toEqual({ admitted: false, reason: 'workspace_mode' });
      // And it changes nothing for the other modes.
      // そして、他のモードについては何も変えない。
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'worktree',
          childSnapshots: true,
        }),
      ).toEqual({ admitted: false, reason: 'workspace_mode' });
      expect(admitChildLaunch({ ...base, childSnapshots: true })).toEqual({
        admitted: true,
      });
    });

    // 【補足】違反ごとに固有の拒否理由が返ることを表形式で確認する
    // （終了処理中 → closing、深さ 2 → depth_limit、同時実行数上限 → count_limit、累計起動数上限 → budget_exhausted など）。
    it('refuses each violation with its own reason', () => {
      const cases: Array<[Partial<typeof base>, string]> = [
        [{ closing: true }, 'closing'],
        [{ workspaceMode: 'snapshot' }, 'workspace_mode'],
        [{ workspaceMode: 'worktree' }, 'workspace_mode'],
        [{ sameDefinition: false }, 'definition_scope'],
        [{ depth: 2 }, 'depth_limit'],
        [
          { activeInScope: MANAGED_CHILD_LIMITS.maxActivePerScope },
          'count_limit',
        ],
        [
          { launchedInScope: MANAGED_CHILD_LIMITS.maxLaunchesPerScope },
          'budget_exhausted',
        ],
        [
          { envelopeBytes: MANAGED_CHILD_LIMITS.maxEnvelopeBytes + 1 },
          'byte_limit',
        ],
      ];
      for (const [patch, reason] of cases) {
        expect(admitChildLaunch({ ...base, ...patch })).toEqual({
          admitted: false,
          reason,
        });
      }
    });

    // 【補足】累計起動数の予算は終了した実行も含めて消費される。予算切れは回復しないので、
    // 同時実行数の上限（後で空く可能性がある）より優先して budget_exhausted を返す。
    it('spends the launch budget on every launch, ended ones included', () => {
      expect(
        admitChildLaunch({
          ...base,
          launchedInScope: MANAGED_CHILD_LIMITS.maxLaunchesPerScope - 1,
        }),
      ).toEqual({ admitted: true });
      // A spent budget never recovers, so it wins over the concurrency
      // cap, which a later launch may find cleared.
      // 使い切った予算は決して回復しないので、同時実行数の上限（後の起動時には空いているかもしれない）より優先される。
      expect(
        admitChildLaunch({
          ...base,
          activeInScope: MANAGED_CHILD_LIMITS.maxActivePerScope,
          launchedInScope: MANAGED_CHILD_LIMITS.maxLaunchesPerScope,
        }),
      ).toEqual({ admitted: false, reason: 'budget_exhausted' });
    });
  });

  describe('run revision builders', () => {
    // 【補足】'sent' 方式の全段階: launch → dispatch（ランタイムへ送出）→ attach（子セッション ID の確定）→
    // settle（完了: 結果と終端レシート）→ delivery accepted（親が受領）→ consumed（モデルへ渡した）が
    // 正当なチェーンになり、決着時点で停止理由が completed・配信状態が accepting であることを確認する。
    it('builds the full sent-arm pipeline as a valid chain', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
        (p) => childDeliveryBody(p, 'accepted'),
        (p) => childDeliveryBody(p, 'consumed'),
      );
      expectValidChain(bodies);
      const settled = parseChildRun(bodies[3]!);
      if (settled.kind !== 'child_agent') throw new Error('kind');
      expect(settled.stopReason).toBe('completed');
      expect(settled.run.delivery).toEqual({
        target: 'session',
        state: 'accepting',
      });
    });

    // 【補足】起動時に指定したワークスペースモード（worktree）がそのままレコードに記録される。
    it('records the launch workspace mode the producer names', () => {
      const worktree = childLaunchBody({
        childRunId: 'run-1',
        ownerScopeId: 'scope-main',
        rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
        completion: 'sent',
        inputRef: INPUT,
        workspaceMode: 'worktree',
        workingDirectory: '.',
        executionCallId: 'call-1',
        definition: DEFINITION,
      });
      expect(isChildRunStart(worktree)).toBe(true);
      expect((parseChildRun(worktree) as ChildAgentRun).workspaceMode).toBe(
        'worktree',
      );
      expect(worktree).toEqual({ ...launch(), workspaceMode: 'worktree' });
    });

    // 【補足】キャンセルの連鎖: dispatch → 停止要求 → キャンセル（開始していない）。停止理由は stop_requested、
    // 実行状態は not_started_proven（開始していないことが証明済み）、配信は cancelled になる。
    it('builds the cancel cascade as a valid chain', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childStopRequestedBody(p),
        (p) => childCancelBody(p, { started: false }),
      );
      expectValidChain(bodies);
      const cancelled = parseChildRun(bodies[3]!);
      if (cancelled.kind !== 'child_agent') throw new Error('kind');
      expect(cancelled.stopReason).toBe('stop_requested');
      expect(cancelled.run.execution).toBe('not_started_proven');
      expect(cancelled.run.delivery).toEqual({
        target: 'session',
        state: 'cancelled',
      });
    });

    // 【補足】attach 後のキャンセル（started: true）と、各種の失敗（作成失敗・クォータ超過・子の実行失敗）も
    // 正当なチェーンとして組み立てられることを確認する。
    it('builds a post-attach cancel and proven failures', () => {
      expectValidChain(
        chain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childAttachBody(p, { childSessionId: 'session-child' }),
          (p) => childStopRequestedBody(p),
          (p) => childCancelBody(p, { started: true }),
        ),
      );
      expectValidChain([
        launch(),
        childFailBody(launch(), {
          stopReason: 'creation_failed',
          reason: null,
          started: false,
        }),
      ]);
      expectValidChain([
        launch(),
        childFailBody(launch(), {
          stopReason: 'quota_exceeded',
          reason: 'count_limit',
          started: false,
        }),
      ]);
      expectValidChain(
        chain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childAttachBody(p, { childSessionId: 'session-child' }),
          (p) =>
            childFailBody(p, {
              stopReason: 'child_failed',
              reason: null,
              started: true,
            }),
        ),
      );
    });

    // 【補足】ランタイム世代が失われた（runtime_lost）場合の回復ブロック状態（recovery_blocked）の検証:
    // 結果は不明（outcome_unknown）だが「終了」ではないため、停止理由は null・配信は planned のまま開いておく。
    // 同じ子セッションでの再実行（リプレイ）は同一リビジョンを返し、別の子セッション ID なら衝突として拒否する。
    it('builds the recovery-blocked settlement over a lost generation', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, {
            dispatchId: 'dispatch-1',
            runtime: BINDING,
          }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childRecoveryBlockedBody(p, {
            reason: 'runtime_lost',
            childSessionId: 'session-child',
          }),
      );
      expectValidChain(bodies);
      const blocked = parseChildRun(bodies[3]!);
      if (blocked.kind !== 'child_agent') throw new Error('kind');
      expect(blocked.run.state).toBe('recovery_blocked');
      expect(blocked.run.reason).toBe('runtime_lost');
      expect(blocked.run.execution).toBe('outcome_unknown');
      // Blocked, never ended: no stop reason, and the delivery stays open
      // — the run can still settle if evidence of it ever arrives.
      // 日本語: ブロックされているだけで終了ではない。停止理由は無く、配信は開いたままにする。
      // 実行の証拠がいつか届けば、まだ決着できる。
      expect(blocked.stopReason).toBeNull();
      expect(blocked.run.delivery).toEqual({
        target: 'session',
        state: 'planned',
      });
      // A replay restating the same Session is the same revision; a
      // different one conflicts instead of renaming it.
      // 同じセッションを再度述べるリプレイは同じリビジョンになる。別のセッションは名前を付け替えるのではなく衝突する。
      expect(
        childRecoveryBlockedBody(bodies[2]!, {
          reason: 'runtime_lost',
          childSessionId: 'session-child',
        }),
      ).toEqual(bodies[3]);
      expect(() =>
        childRecoveryBlockedBody(bodies[2]!, {
          reason: 'runtime_lost',
          childSessionId: 'session-other',
        }),
      ).toThrow(ManagedSessionRecordError);
    });

    // 【補足】開始に至らなかった決着（作成失敗・開始前キャンセル）でも、すでに払い出した子セッション ID を記録できる。
    // 同じ ID での再記述は同一リビジョン、別の ID は ManagedSessionRecordError で拒否する。
    it('names the minted Session on never-started settlements', () => {
      const failed = childFailBody(launch(), {
        stopReason: 'creation_failed',
        reason: null,
        started: false,
        childSessionId: 'session-child',
      });
      expect(failed.childSessionId).toBe('session-child');
      expectValidChain([launch(), failed]);
      // A replay restating the same Session is the same revision, a
      // different one conflicts instead of renaming it.
      // 同じセッションを再度述べるリプレイは同じリビジョンになり、別のセッションは名前を付け替えるのではなく衝突する。
      const restated = childFailBody(failed, {
        stopReason: 'creation_failed',
        reason: null,
        started: false,
        childSessionId: 'session-child',
      });
      expect(restated).toEqual(failed);
      expect(() =>
        childFailBody(failed, {
          stopReason: 'creation_failed',
          reason: null,
          started: false,
          childSessionId: 'session-other',
        }),
      ).toThrow(ManagedSessionRecordError);
      const cancelled = childCancelBody(launch(), {
        started: false,
        childSessionId: 'session-child',
      });
      expect(cancelled.childSessionId).toBe('session-child');
      expect(cancelled.stopReason).toBe('stop_requested');
      expectValidChain([launch(), cancelled]);
      expect(() =>
        childCancelBody(cancelled, {
          started: false,
          childSessionId: 'session-other',
        }),
      ).toThrow(ManagedSessionRecordError);
    });

    // 【補足】受領前に配信状態を unknown（届いたか不明）にする段階も正当な後継として認められる。
    it('allows the pre-acceptance unknown delivery step', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
        (p) => childDeliveryBody(p, 'unknown'),
      );
      expectValidChain(bodies);
    });
  });

  describe('acceptance builders', () => {
    // 【補足】完了した子実行から受領レコード（acceptance）を作り、それが開始として妥当であること、
    // 'sent' 方式なので親の実行呼び出し ID は null であること、唯一の後継が consumed であることを確認する。
    it('builds the settled acceptance and its only successor', () => {
      const settled = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
      );
      const child = settled[settled.length - 1]!;
      const accepted = childAcceptanceBody(child, {
        contentRef: RESULT,
        terminalReceiptRef: RECEIPT,
      });
      expect(parseChildAcceptance(accepted)).toBeDefined();
      expect(isChildAcceptanceStart(accepted)).toBe(true);
      expect(accepted.parentExecutionCallId).toBeNull();
      const consumed = childAcceptanceConsumedBody(accepted);
      expect(isChildAcceptanceSuccessor(accepted, consumed)).toBe(true);
      expect(parseChildAcceptance(consumed).run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
    });

    // 【補足】'tool' 方式（ツール呼び出しの結果として返す）では、受領レコードに元の実行呼び出し ID（call-1）が付く。
    // 親はこの ID で、どのツール呼び出しの結果かを対応付ける。
    it('attaches the original call on a tool-completion acceptance', () => {
      const launched = childLaunchBody({
        childRunId: 'run-1',
        ownerScopeId: 'scope-main',
        rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
        completion: 'tool',
        inputRef: INPUT,
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: 'call-1',
        definition: DEFINITION,
      });
      const accepting = childAcceptanceBody(launched, {
        contentRef: RESULT,
        terminalReceiptRef: RECEIPT,
      });
      expect(accepting.parentExecutionCallId).toBe('call-1');
    });
  });

  describe('continueChildRun (H4d)', () => {
    // 【補足】継続実行（H4d: 完了した子にさらに指示を送る）は新しい childRunId の開始レコードになり、
    // predecessorChildRunId で前の実行を指す。種類・深さ・ワークスペースの隔離方式は既定値ではなく前の実行から引き継ぐ。
    it('opens a new run that keeps the predecessor identities', () => {
      const completed = chain(
        (previous) =>
          childDispatchBody(previous, {
            dispatchId: 'dispatch-1',
            runtime: BINDING,
          }),
        (previous) =>
          childAttachBody(previous, { childSessionId: 'session-child' }),
        (previous) =>
          childSettleCompletedBody(previous, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
      ).at(-1)!;
      const next = ref('managed-input', 'input-2');
      const continuation = childContinuationBody(completed, {
        childRunId: 'run-2',
        completion: 'tool',
        inputRef: next,
        executionCallId: 'call-2',
      });
      expect(isChildRunStart(continuation)).toBe(true);
      expect(continuation).toEqual({
        ...launch(),
        childRunId: 'run-2',
        completion: 'tool',
        inputRef: next,
        predecessorChildRunId: 'run-1',
        run: { ...launch().run, executionCallId: 'call-2' },
      });
      expect(Object.isFrozen(continuation)).toBe(true);
      // The kind, depth and isolation follow the predecessor, never the
      // launch defaults.
      // 種類・深さ・隔離方式は前の実行に従い、決して起動時の既定値にはならない。
      const nested = childContinuationBody(
        {
          ...completed,
          kind: 'workflow',
          depth: 2,
          workspaceMode: 'snapshot',
        },
        {
          childRunId: 'run-2',
          completion: 'sent',
          inputRef: next,
          executionCallId: 'call-2',
        },
      );
      expect(nested).toMatchObject({
        kind: 'workflow',
        depth: 2,
        workspaceMode: 'snapshot',
      });
    });
  });
});

// 【補足】ワークフロー（スクリプトで記述された処理を子セッションとして実行する種類）向けの検証。
// 子エージェントと同じリビジョン組み立て関数がワークフローのチェーンでも正しく機能することを確認する。
describe('managed workflow child operations (#13803)', () => {
  const WORKFLOW_DEFINITION = {
    definitionId: 'workflow/audit',
    definitionRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const SCRIPT = 'return args.x + 1;';

  // 【補足】ワークフローの起動リビジョン、およびそこから steps を順に適用してリビジョン列を作るヘルパー。
  function workflowLaunch(): ChildSessionRun {
    return workflowLaunchBody({
      childRunId: 'run-1',
      ownerScopeId: 'scope-main',
      rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
      completion: 'sent',
      inputRef: INPUT,
      workingDirectory: '.',
      executionCallId: 'call-1',
      definition: WORKFLOW_DEFINITION,
    });
  }

  function workflowChain(
    ...steps: Array<(previous: ChildSessionRun) => ChildSessionRun>
  ) {
    const bodies: ChildSessionRun[] = [workflowLaunch()];
    for (const step of steps) bodies.push(step(bodies[bodies.length - 1]!));
    return bodies;
  }

  describe('workflow launch envelope', () => {
    // 【補足】定義・スクリプト・引数の往復。引数が undefined の場合は null として記録される（JSON に undefined は無いため）。
    it('round-trips definition, script and args, with args null when absent', () => {
      const envelope = {
        definition: WORKFLOW_DEFINITION,
        script: SCRIPT,
        args: { x: 1 },
      };
      expect(
        decodeWorkflowLaunchEnvelope(encodeWorkflowLaunchEnvelope(envelope)),
      ).toEqual(envelope);
      expect(
        decodeWorkflowLaunchEnvelope(
          encodeWorkflowLaunchEnvelope({
            definition: WORKFLOW_DEFINITION,
            script: SCRIPT,
            args: undefined,
          }),
        ),
      ).toEqual({ ...envelope, args: null });
    });

    // 【補足】サイズ上限（UTF-8 バイト数で数える）と、JSON に正しく直列化できない引数の拒否を検証する:
    // 循環参照、関数、Symbol、非有限数（Infinity / NaN）。JSON.stringify はこれらを黙って落としたり null にしたりするため、
    // そのまま記録すると呼び出し側が渡していない引数が残ってしまう。
    it('refuses an oversized envelope and non-serializable args', () => {
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: 's'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes),
          args: null,
        }),
      ).toThrow('byte_limit');
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: null,
        }),
      ).not.toThrow();
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: cyclic,
        }),
      ).toThrow(ManagedSessionRecordError);
      // R1-14: exactly-at-limit is lawful — the check uses `>`, and its
      // exact-boundary window needs no rescaling. The same byte over even
      // one more must refuse.
      // 日本語: R1-14: 上限ちょうどは正当である。チェックは `>` を使っており、境界ちょうどの範囲を
      // 調整し直す必要はない。そこから 1 バイトでも多ければ拒否しなければならない。
      const baseline = Buffer.byteLength(
        JSON.stringify({
          definition: WORKFLOW_DEFINITION,
          script: '',
          args: null,
        }),
        'utf8',
      );
      const slack = MANAGED_CHILD_LIMITS.maxEnvelopeBytes - baseline;
      expect(slack).toBeGreaterThan(0);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: 's'.repeat(slack),
          args: null,
        }),
      ).not.toThrow();
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: 's'.repeat(slack + 1),
          args: null,
        }),
      ).toThrow('byte_limit');
      // The bound counts UTF-8 bytes, not UTF-16 units: three-byte
      // characters that fit the slack as units still refuse as bytes
      // (#13858 R2-8).
      // 日本語: 上限は UTF-16 の単位ではなく UTF-8 のバイト数で数える。単位数では余裕に収まる 3 バイト文字も、
      // バイト数では拒否される（#13858 R2-8）。
      const wide = '界'.repeat(Math.floor(slack / 3) + 1);
      expect(wide.length).toBeLessThanOrEqual(slack);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: wide,
          args: null,
        }),
      ).toThrow('byte_limit');
      // R1-6: a function or a symbol in args must throw here — without the
      // replacer `JSON.stringify` silently drops those members and the
      // encoder would emit bytes its own decoder refuses, or (worse)
      // truncated launch evidence. A plain object stays a weapon's
      // negative control.
      //
      // 日本語
      // R1-6: args 内の関数や Symbol はここで例外にしなければならない。replacer が無いと `JSON.stringify` は
      // それらのメンバーを黙って落とし、エンコーダーは自分のデコーダーが拒否するバイト列や、（さらに悪いことに）
      // 切り詰められた起動証拠を出力してしまう。プレーンなオブジェクト（x: 1）は、攻撃手段に対する陰性対照として残している。
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: { cb: () => undefined, x: 1 },
        }),
      ).toThrow(ManagedSessionRecordError);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: () => undefined,
        }),
      ).toThrow(ManagedSessionRecordError);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: { s: Symbol('k'), x: 1 },
        }),
      ).toThrow(ManagedSessionRecordError);
      // R1-36: JSON.stringify writes a non-finite number as null, which
      // would commit an argument the caller never passed.
      // R1-36: JSON.stringify は非有限数を null として書くので、呼び出し側が渡していない引数をコミットしてしまう。
      for (const n of [Infinity, -Infinity, NaN]) {
        expect(() =>
          encodeWorkflowLaunchEnvelope({
            definition: WORKFLOW_DEFINITION,
            script: SCRIPT,
            args: { n: [n] },
          }),
        ).toThrow(ManagedSessionRecordError);
      }
    });

    // 【補足】不正なバイト列（JSON でない、オブジェクトでない、キーの過不足、定義の不正なダイジェスト
    // （大文字の 16 進）・リビジョン 0、空のスクリプト）が、それぞれ期待するエラー文言で拒否されることを確認する。
    it('refuses malformed envelope bytes', () => {
      for (const [bytes, message] of [
        [Buffer.from('not json', 'utf8'), 'must be JSON'],
        [Buffer.from('[]', 'utf8'), 'must be a JSON object'],
        [Buffer.from('{"script":"s"}', 'utf8'), 'must have exactly'],
        [
          Buffer.from(
            JSON.stringify({ definition: WORKFLOW_DEFINITION, script: SCRIPT }),
            'utf8',
          ),
          'must have exactly',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: {},
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'must have exactly the keys',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: { ...WORKFLOW_DEFINITION, extra: true },
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'must have exactly the keys',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: {
                ...WORKFLOW_DEFINITION,
                definitionDigest: 'F'.repeat(64),
              },
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'digest',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: {
                ...WORKFLOW_DEFINITION,
                definitionRevision: 0,
              },
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'integer from 1 or more',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: WORKFLOW_DEFINITION,
              script: '',
              args: null,
            }),
            'utf8',
          ),
          'must be non-empty text',
        ],
      ] as const) {
        expect(() => decodeWorkflowLaunchEnvelope(bytes)).toThrow(message);
      }
    });
  });

  describe('workflow run revision builders', () => {
    // 【補足】ワークフローの起動リビジョンは最初からワークフロー定義を固定（pin）している必要があり、
    // 定義が null の最初のリビジョンはパースで拒否される（H4c の規則）。深さ 1・共有ワークスペースが既定。
    it('opens with the pin from revision 1, as the contract requires', () => {
      const launch = workflowLaunch();
      expect(launch.kind).toBe('workflow');
      expect(isChildRunStart(launch)).toBe(true);
      expect(launch.run.definition).toEqual(WORKFLOW_DEFINITION);
      expect(launch.depth).toBe(1);
      expect(launch.workspaceMode).toBe('shared');
      // H4c's parse rule: a first revision without the pin is refused.
      // H4c のパース規則: 固定（pin）の無い最初のリビジョンは拒否される。
      expect(() =>
        parseChildRun({
          ...launch,
          run: { ...launch.run, definition: null },
        }),
      ).toThrow('Workflow run must pin its workflow definition from launch.');
    });

    // 【補足】子エージェントと同じ 'sent' 方式の全段階と、受領レコードの作成・消費がワークフローでも成立すること。
    it('replays the full sent-arm pipeline over a workflow chain', () => {
      const bodies = workflowChain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
        (p) => childDeliveryBody(p, 'accepted'),
        (p) => childDeliveryBody(p, 'consumed'),
      );
      expectValidChain(bodies);
      const settled = parseChildRun(bodies[3]!);
      if (settled.kind !== 'workflow') throw new Error('kind');
      expect(settled.stopReason).toBe('completed');
      expect(settled.run.delivery).toEqual({
        target: 'session',
        state: 'accepting',
      });
      const acceptance = childAcceptanceBody(bodies[3]!, {
        contentRef: RESULT,
        terminalReceiptRef: RECEIPT,
      });
      expect(isChildAcceptanceStart(acceptance)).toBe(true);
      expect(
        isChildAcceptanceSuccessor(
          acceptance,
          childAcceptanceConsumedBody(acceptance),
        ),
      ).toBe(true);
    });

    // 【補足】キャンセルの連鎖と失敗の決着がワークフローでも成立し、dispatch 前の停止要求 → キャンセルも
    // 停止理由 stop_requested・配信 cancelled になることを確認する。
    it('replays the cancel cascade and proven failures over a workflow chain', () => {
      expectValidChain(
        workflowChain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childStopRequestedBody(p),
          (p) => childCancelBody(p, { started: false }),
        ),
      );
      expectValidChain(
        workflowChain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childAttachBody(p, { childSessionId: 'session-child' }),
          (p) =>
            childFailBody(p, {
              stopReason: 'child_failed',
              reason: null,
              started: true,
            }),
        ),
      );
      const cancelled = parseChildRun(
        workflowChain(
          (p) => childStopRequestedBody(p),
          (p) => childCancelBody(p, { started: false }),
        ).at(-1)!,
      );
      if (cancelled.kind !== 'workflow') throw new Error('kind');
      expect(cancelled.stopReason).toBe('stop_requested');
      expect(cancelled.run.delivery).toEqual({
        target: 'session',
        state: 'cancelled',
      });
    });
  });
});

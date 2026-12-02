/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: permissionMediator.ts の MultiClientPermissionMediator（エージェントからの
// ツール実行許可要求を保留し、複数の HTTP クライアントからの投票（vote）で解決する仲介役）の単体テスト。
// - 実運用では bridgeClient.ts の requestPermission() が mediator.request() で保留を登録し、
//   HTTP の POST /permission/:requestId（bridge の respondToPermission()）が mediator.vote() を呼ぶ。
// - ポリシー（permission.ts の PermissionPolicy）は 4 種類:
//   first-responder（最初の有効な投票が勝つ・既定）、designated（プロンプト開始者だけが回答できる）、
//   consensus（発行時の投票者集合の過半数などの定足数）、local-only（ループバックの投票だけを受け付ける）。
// - 仲介役は副作用として SSE イベント（emit: permission_resolved など）と監査記録（audit）を出すので、
//   テストでは両方を配列に記録する偽物（makeRecordingAudit / makeRecordingEmit）を注入して検証する。
// - タイムアウトを扱うため、多くの describe で vi.useFakeTimers()（偽のタイマー。時間を手動で進められる）
//   を使っている。
// - 英語コメント中の O8・A4・F3・N1 などは設計レビュー時の項目番号（不変条件の識別子）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CANCEL_VOTE_SENTINEL,
  MultiClientPermissionMediator,
  type MediatorDeps,
  type PermissionAuditPublisher,
  type PermissionDecisionReason,
} from './permissionMediator.js';
import {
  type PermissionPolicy,
  type PermissionRequestRecord,
  type PermissionResolution,
  type PermissionVote,
  type PermissionVoteOutcome,
} from './permission.js';
import { type BridgeEvent } from './eventBus.js';
import {
  CancelSentinelCollisionError,
  InvalidPermissionOptionError,
} from './bridgeErrors.js';

// 【補足】監査フックの呼び出し 1 回分の記録（種類と引数）。
interface AuditCall {
  readonly kind: 'requested' | 'voted' | 'forbidden' | 'resolved' | 'timeout';
  readonly args: readonly unknown[];
}

// 【補足】PermissionAuditPublisher の全メソッドを、呼ばれた順に calls 配列へ記録する偽物として実装する。
// 監査記録の順序（requested → voted → resolved など）を検証するために使う。
function makeRecordingAudit(): {
  audit: PermissionAuditPublisher;
  calls: AuditCall[];
} {
  const calls: AuditCall[] = [];
  const audit: PermissionAuditPublisher = {
    recordRequested(record, policy, votersAtIssue) {
      calls.push({
        kind: 'requested',
        args: [record, policy, votersAtIssue],
      });
    },
    recordVoted(record, vote, outcome) {
      calls.push({ kind: 'voted', args: [record, vote, outcome] });
    },
    recordForbidden(record, vote, reason) {
      calls.push({ kind: 'forbidden', args: [record, vote, reason] });
    },
    recordResolved(record, resolution, decisionReason) {
      calls.push({
        kind: 'resolved',
        args: [record, resolution, decisionReason],
      });
    },
    recordTimeout(record) {
      calls.push({ kind: 'timeout', args: [record] });
    },
  };
  return { audit, calls };
}

// 【補足】emit（セッションのイベントバスへの SSE イベント発行）の呼び出し 1 回分。
// `Omit<BridgeEvent, 'id' | 'v'>` は BridgeEvent から id と v を除いた型（id/v はバス側で付与されるため）。
interface EmitCall {
  readonly sessionId: string;
  readonly event: Omit<BridgeEvent, 'id' | 'v'>;
}

function makeRecordingEmit(): {
  emit: MediatorDeps['emit'];
  events: EmitCall[];
} {
  const events: EmitCall[] = [];
  const emit: MediatorDeps['emit'] = (sessionId, event) => {
    events.push({ sessionId, event });
  };
  return { emit, events };
}

// 【補足】テスト用の許可要求レコードを作る。overrides で一部だけ上書きできる。
// `'promptId' in overrides` で「キーが明示的に渡されたか」を判定しているのは、undefined を明示的に
// 渡した場合（＝開始者なし）と、省略した場合（＝既定値）を区別するため。
function makeRecord(
  overrides: Partial<PermissionRequestRecord> = {},
): PermissionRequestRecord {
  return {
    requestId: overrides.requestId ?? 'req-1',
    sessionId: overrides.sessionId ?? 'sess-1',
    ...('promptId' in overrides ? { promptId: overrides.promptId } : {}),
    originatorClientId:
      'originatorClientId' in overrides
        ? overrides.originatorClientId
        : 'client_A',
    allowedOptionIds:
      overrides.allowedOptionIds ??
      new Set(['proceed_once', 'proceed_always', 'reject_once']),
    issuedAtMs: overrides.issuedAtMs ?? 1_000_000,
  };
}

// 【補足】テスト用の投票を作る。fromLoopback はループバック（同じマシンのローカル TUI など）からの
// 投票かどうか（local-only ポリシーで意味を持つ）。
function makeVote(overrides: Partial<PermissionVote> = {}): PermissionVote {
  return {
    requestId: overrides.requestId ?? 'req-1',
    sessionId: overrides.sessionId ?? 'sess-1',
    clientId: 'clientId' in overrides ? overrides.clientId : 'client_A',
    optionId: overrides.optionId ?? 'proceed_once',
    receivedAtMs: overrides.receivedAtMs ?? 1_000_010,
    fromLoopback: overrides.fromLoopback ?? false,
  };
}

// 【補足】テスト対象の仲介役を作る。now は固定時刻、votersForSession はセッションの投票者集合
// （consensus の定足数計算や designated の判定に使う）を返す依存関数。
function makeMediator(
  policy: PermissionPolicy = 'first-responder',
  voters: ReadonlySet<string> = new Set(['client_A', 'client_B', 'client_C']),
) {
  const { audit, calls } = makeRecordingAudit();
  const { emit, events } = makeRecordingEmit();
  const deps: MediatorDeps = {
    emit,
    audit,
    now: () => 1_000_000,
    votersForSession: () => voters,
  };
  const mediator = new MultiClientPermissionMediator(policy, deps);
  return { mediator, deps, audit, calls, emit, events };
}

// 【補足】first-responder ポリシー（既定）の基本動作: 最初の有効な投票で解決し、遅れた投票には
// already_resolved を返す。
describe('MultiClientPermissionMediator — first-responder', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】request() を呼んだ時点で（await の前に）保留エントリーが同期的に登録されていること。
  // 登録が非同期だと、直後に届いた投票が unknown_request として捨てられてしまう。
  it('synchronously registers pending in `request()` (N1 invariant)', () => {
    const { mediator } = makeMediator();
    const record = makeRecord({ promptId: 'prompt-permission' });

    // The Promise returned by request() must be already-pending; the
    // pending entry must be visible to peekSessionFor BEFORE we await.
    //
    // 日本語
    // request() が返す Promise は既に保留状態でなければならない。保留エントリーは await する
    // 「前に」peekSessionFor から見えていなければならない。
    // 【補足】`void` は戻り値の Promise を意図的に無視することを示す（未処理 Promise の lint 警告を抑える）。
    void mediator.request(record, 5_000);

    // No await between request() and peekSessionFor; the pending must
    // be in the map synchronously.
    //
    // 日本語
    // request() と peekSessionFor の間に await は無い。保留は同期的にマップに入っていなければならない。
    expect(mediator.peekSessionFor(record.requestId)).toBe(record.sessionId);
  });

  // 【補足】最初の有効な投票で解決し、permission_resolved イベントが 1 件出ること、その
  // originatorClientId には（プロンプト開始者ではなく）投票者の clientId が入ること（O8 の不変条件）、
  // 監査が requested → voted → resolved の順で、決定理由が first-responder であることを確認する。
  it('resolves on first valid vote and emits permission_resolved with voter clientId as originator (O8)', async () => {
    const { mediator, calls, events } = makeMediator();
    const record = makeRecord({ promptId: 'prompt-permission' });
    const promise = mediator.request(record, 5_000);

    const outcome = mediator.vote(makeVote({ clientId: 'client_B' }));
    expect(outcome).toEqual({
      kind: 'resolved',
      resolvedOptionId: 'proceed_once',
    });

    const resolution = await promise;
    expect(resolution).toEqual({ kind: 'option', optionId: 'proceed_once' });

    // Emitted exactly one permission_resolved event for the session.
    // O8 INVARIANT: originatorClientId is the VOTER's clientId, not the
    // prompt originator. This is a documented pre-F3 inconsistency
    // (permission_request stamps prompt-originator; permission_resolved
    // stamps voter). F3 deliberately preserves it for wire compat.
    //
    // 日本語
    // そのセッションに permission_resolved イベントがちょうど 1 件発行された。
    // O8 の不変条件: originatorClientId はプロンプト開始者ではなく「投票者」の clientId である。これは
    // F3 以前から文書化されている不整合（permission_request はプロンプト開始者を、permission_resolved は
    // 投票者を刻む）。F3 は通信形式の互換性のため、意図的にこれを維持している。
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      sessionId: 'sess-1',
      event: {
        type: 'permission_resolved',
        promptId: 'prompt-permission',
        data: {
          requestId: 'req-1',
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
          // A4: canonical voterClientId in data, same value as the
          // (deprecated) envelope originatorClientId below.
          //
          // 日本語
          // A4: data 内の正式な voterClientId。下にある（非推奨の）エンベロープの originatorClientId と同じ値。
          voterClientId: 'client_B',
        },
        originatorClientId: 'client_B',
      },
    });

    // Audit trail: requested → voted → resolved.
    // 日本語訳: 監査の記録順: requested → voted → resolved。
    expect(calls.map((c) => c.kind)).toEqual([
      'requested',
      'voted',
      'resolved',
    ]);

    const resolvedCall = calls[2]!;
    const decisionReason = resolvedCall.args[2] as PermissionDecisionReason;
    expect(decisionReason).toEqual({
      type: 'first-responder',
      resolverClientId: 'client_B',
    });
  });

  // 【補足】clientId を持たない投票者（X-Qwen-Client-Id ヘッダーの無いループバック等）が解決した場合、
  // イベントに voterClientId も originatorClientId も含めない（undefined のキーを残さない）ことを確認する。
  it('omits both voterClientId and originatorClientId on permission_resolved when voter has no clientId', async () => {
    const { mediator, events } = makeMediator();
    const record = makeRecord({ promptId: 'prompt-permission' });
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote({ clientId: undefined }));
    await promise;

    // Loopback voter without X-Qwen-Client-Id — the spread guard omits
    // both fields entirely (A4: no-voter resolutions carry neither).
    //
    // 日本語
    // X-Qwen-Client-Id を持たないループバックの投票者 — スプレッドによるガード（`...(x ? {x} : {})`）で
    // 両フィールドを丸ごと省く（A4: 投票者のいない解決ではどちらも付けない）。
    expect(events).toHaveLength(1);
    expect(events[0]!.event).not.toHaveProperty('originatorClientId');
    expect(events[0]!.event.data).not.toHaveProperty('voterClientId');
  });

  // 【補足】解決済みの要求への遅れた投票は already_resolved（解決済みの選択肢付き）を返し、遅れた投票者の
  // ために permission_already_resolved イベントを再発行することを確認する。
  it('returns already_resolved on a duplicate vote and re-emits the SSE notification', async () => {
    const { mediator, events } = makeMediator();
    const record = makeRecord({ promptId: 'prompt-permission' });
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote({ clientId: 'client_A' }));
    await promise;

    // Late voter — same requestId, different clientId.
    // 日本語訳: 遅れた投票者 — 同じ requestId、別の clientId。
    const outcome = mediator.vote(
      makeVote({ clientId: 'client_C', optionId: 'proceed_always' }),
    );
    expect(outcome).toEqual({
      kind: 'already_resolved',
      resolvedOptionId: 'proceed_once',
    });

    // First permission_resolved + a re-emitted permission_already_resolved
    // for the late voter. The replayed event does NOT carry
    // `originatorClientId` — pre-F3 publishPermissionAlreadyResolved
    // omitted the field and `httpAcpBridge.test.ts:2880` enshrines
    // that wire shape. Resolver attribution lives in audit only.
    //
    // 日本語
    // 最初の permission_resolved と、遅れた投票者のために再発行される permission_already_resolved。
    // 再発行イベントには `originatorClientId` を付けない — F3 以前の publishPermissionAlreadyResolved は
    // このフィールドを省いており、`httpAcpBridge.test.ts:2880` がその通信形式を固定している。
    // 誰が解決したかは監査記録にだけ残る。
    expect(events.map((e) => e.event.type)).toEqual([
      'permission_resolved',
      'permission_already_resolved',
    ]);
    const lateEvent = events[1]!;
    expect(lateEvent.event.promptId).toBe('prompt-permission');
    expect(lateEvent.event.data).toEqual({
      requestId: 'req-1',
      sessionId: 'sess-1',
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    expect(lateEvent.event).not.toHaveProperty('originatorClientId');
  });

  // 【補足】一度も登録されていない requestId への投票は unknown_request になること。
  it('returns unknown_request when the requestId was never seen', () => {
    const { mediator } = makeMediator();
    const outcome = mediator.vote(makeVote({ requestId: 'nonexistent' }));
    expect(outcome).toEqual({ kind: 'unknown_request' });
  });

  // 【補足】requestId が一致しても sessionId が違う投票は unknown_request として拒否されること
  // （別セッションの許可要求を横取りされないため）。
  it('rejects cross-session votes as unknown_request', async () => {
    const { mediator } = makeMediator();
    const record = makeRecord();
    void mediator.request(record, 5_000);

    const outcome = mediator.vote(makeVote({ sessionId: 'sess-other' }));
    expect(outcome).toEqual({ kind: 'unknown_request' });
  });

  // 【補足】エージェントが提示していない選択肢（偽造された 'proceed_always_forged' など）への投票は
  // InvalidPermissionOptionError を投げること。勝手に「常に許可」へ格上げされるのを防ぐ。
  it('throws InvalidPermissionOptionError when optionId is not in the allow set', () => {
    const { mediator } = makeMediator();
    const record = makeRecord();
    void mediator.request(record, 5_000);

    expect(() =>
      mediator.vote(makeVote({ optionId: 'proceed_always_forged' })),
    ).toThrow(InvalidPermissionOptionError);
  });
});

// 【補足】キャンセル番兵（CANCEL_VOTE_SENTINEL）の検証。ブリッジは投票者の {outcome: 'cancelled'} を
// この特別な optionId に変換して vote() に渡す。キャンセルはどのポリシーでも、誰からでも受け付ける
// 「非常口」として扱われる。
describe('MultiClientPermissionMediator — voter cancel sentinel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】4 つのポリシーすべてで、キャンセル番兵の投票が cancelled（reason: 'agent_cancelled'）として
  // 解決され、決定理由が voter-cancelled になることを確認する。
  // `as const satisfies readonly PermissionPolicy[]` は、配列をリテラル型の読み取り専用タプルにしつつ、
  // 各要素が PermissionPolicy であることをコンパイル時に検査する書き方。
  it('resolves cancelled on cancel sentinel regardless of policy', async () => {
    for (const policy of [
      'first-responder',
      'designated',
      'consensus',
      'local-only',
    ] as const satisfies readonly PermissionPolicy[]) {
      const { mediator, events, calls } = makeMediator(policy);
      const record = makeRecord();
      const promise = mediator.request(record, 5_000);

      const outcome = mediator.vote(
        makeVote({ optionId: CANCEL_VOTE_SENTINEL }),
      );
      expect(outcome).toEqual({
        kind: 'resolved',
        resolvedOptionId: CANCEL_VOTE_SENTINEL,
      });

      const resolution = await promise;
      expect(resolution).toEqual({
        kind: 'cancelled',
        reason: 'agent_cancelled',
      });

      expect(events.map((e) => e.event.type)).toEqual(['permission_resolved']);
      expect(events[0]!.event.data).toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
      expect(events[0]!.event.originatorClientId).toBe('client_A');

      const decisionReason = calls.find((c) => c.kind === 'resolved')!
        .args[2] as PermissionDecisionReason;
      expect(decisionReason).toEqual({
        type: 'voter-cancelled',
        resolverClientId: 'client_A',
      });
    }
  });

  // 【補足】キャンセル番兵は許可された選択肢集合に含まれていなくても受け付けること。
  it('does NOT validate cancel sentinel against allowedOptionIds', () => {
    // The bridge constructs the sentinel from `{outcome:'cancelled'}` which
    // never carries an optionId; the mediator must accept it without
    // checking the allow set.
    //
    // 日本語
    // ブリッジは optionId を持たない `{outcome:'cancelled'}` から番兵を組み立てる。仲介役は選択肢集合を
    // 確認せずにそれを受け入れなければならない。
    const { mediator } = makeMediator();
    const record = makeRecord({
      allowedOptionIds: new Set(['proceed_once']),
    });
    void mediator.request(record, 5_000);

    expect(() =>
      mediator.vote(makeVote({ optionId: CANCEL_VOTE_SENTINEL })),
    ).not.toThrow();
  });

  // Wenshao review #4335 / 3271978359 — the existing
  // `resolves cancelled on cancel sentinel regardless of policy`
  // test uses a voter (`client_A`) that would be ACCEPTED by every
  // policy: it's the prompt originator under designated and is in
  // votersAtIssue under consensus. The cross-policy guarantee only
  // matters for voters who would otherwise be REJECTED — these two
  // adversarial cases lock in the cross-policy escape hatch
  // semantics described on the CANCEL_VOTE_SENTINEL JSDoc.
  //
  // 日本語
  // Wenshao のレビュー #4335 / 3271978359 — 既存の
  // `resolves cancelled on cancel sentinel regardless of policy` テストは、どのポリシーでも
  // 「受け入れられる」投票者（`client_A`）を使っている: designated ではプロンプト開始者であり、
  // consensus では votersAtIssue に含まれる。ポリシー横断の保証が意味を持つのは、本来なら「拒否される」
  // 投票者の場合だけ — 以下の 2 つの敵対的ケースは、CANCEL_VOTE_SENTINEL の JSDoc に書かれた
  // ポリシー横断の非常口としての意味を固定する。
  it('cancel sentinel resolves under `designated` even when voter is NOT the originator', async () => {
    const { mediator, events } = makeMediator('designated');
    const record = makeRecord(); // originator = 'client_A' （開始者は client_A）
    const promise = mediator.request(record, 5_000);

    // A normal `proceed_once` vote from client_B would be
    // forbidden:designated_mismatch — but cancel must still resolve.
    //
    // 日本語
    // client_B からの通常の `proceed_once` 投票なら forbidden:designated_mismatch になるが、キャンセルは
    // それでも解決しなければならない。
    const outcome = mediator.vote(
      makeVote({ clientId: 'client_B', optionId: CANCEL_VOTE_SENTINEL }),
    );
    expect(outcome).toEqual({
      kind: 'resolved',
      resolvedOptionId: CANCEL_VOTE_SENTINEL,
    });
    const resolution = await promise;
    expect(resolution).toEqual({
      kind: 'cancelled',
      reason: 'agent_cancelled',
    });
    expect(events.map((e) => e.event.type)).toEqual(['permission_resolved']);
  });

  // 【補足】consensus で発行時スナップショットに含まれない投票者からのキャンセルでも解決すること。
  it('cancel sentinel resolves under `consensus` even when voter is NOT in votersAtIssue', async () => {
    const { mediator, events } = makeMediator(
      'consensus',
      // votersAtIssue snapshot does NOT contain client_late_join
      // 日本語訳: votersAtIssue のスナップショットには client_late_join が含まれない（後から参加した投票者）
      new Set(['client_A', 'client_B']),
    );
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    // A normal `proceed_once` vote from a non-snapshot voter would
    // be forbidden:designated_mismatch — but cancel must still resolve.
    //
    // 日本語
    // スナップショットに無い投票者からの通常の `proceed_once` 投票なら forbidden:designated_mismatch に
    // なるが、キャンセルはそれでも解決しなければならない。
    // 【補足】consensus のスナップショット外の投票者も、理由コードとしては designated_mismatch で拒否される
    // （permissionMediator.ts の voteConsensus() 参照）。
    const outcome = mediator.vote(
      makeVote({
        clientId: 'client_late_join',
        optionId: CANCEL_VOTE_SENTINEL,
      }),
    );
    expect(outcome).toEqual({
      kind: 'resolved',
      resolvedOptionId: CANCEL_VOTE_SENTINEL,
    });
    const resolution = await promise;
    expect(resolution).toEqual({
      kind: 'cancelled',
      reason: 'agent_cancelled',
    });
    expect(events.map((e) => e.event.type)).toEqual(['permission_resolved']);
  });

  // 【補足】エージェントの選択肢に番兵と同じ '__cancelled__' が含まれる場合は、request() の時点で
  // CancelSentinelCollisionError を投げ、保留エントリーを残さないことを確認する。
  it('rejects request() at issue time when allowedOptionIds collides with cancel sentinel', () => {
    // Collision defense (Commit 1 review I1): if the agent's allow
    // set legitimately contains '__cancelled__', the mediator can no
    // longer disambiguate a real vote on that option from a cancel
    // intent. Fail loud at request() rather than silently flipping
    // a real approval to cancel later.
    //
    // 日本語
    // 衝突への防御（コミット 1 のレビュー I1）: エージェントの選択肢集合に正当に '__cancelled__' が
    // 含まれていると、仲介役はその選択肢への本物の投票とキャンセルの意図を区別できなくなる。後で本物の
    // 承認を黙ってキャンセルにすり替えるのではなく、request() の時点で大きな音を立てて失敗する。
    const { mediator } = makeMediator();
    const record = makeRecord({
      allowedOptionIds: new Set(['proceed_once', CANCEL_VOTE_SENTINEL]),
    });
    expect(() => mediator.request(record, 5_000)).toThrow(
      CancelSentinelCollisionError,
    );

    // The mediator state must remain clean after the throw — no
    // pending entry leaked.
    //
    // 日本語
    // 例外の後も仲介役の状態はきれいなままでなければならない — 保留エントリーが漏れて残らないこと。
    expect(mediator.peekSessionFor('req-1')).toBeUndefined();
  });
});

// 【補足】forgetSession()（セッション終了時に、そのセッションの保留中の要求をすべてキャンセルする）の検証。
describe('MultiClientPermissionMediator — forgetSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】対象セッションの保留要求 2 件が cancelled（reason: 'session_closed'）で解決され、
  // それぞれ permission_resolved が出ること、別セッションの保留は残ることを確認する。
  it('cancels every pending request matching the session', async () => {
    const { mediator, events } = makeMediator();
    const recordA = makeRecord({ requestId: 'req-A', sessionId: 'sess-1' });
    const recordB = makeRecord({ requestId: 'req-B', sessionId: 'sess-1' });
    const recordOther = makeRecord({
      requestId: 'req-C',
      sessionId: 'sess-2',
    });
    const promiseA = mediator.request(recordA, 5_000);
    const promiseB = mediator.request(recordB, 5_000);
    const promiseOther = mediator.request(recordOther, 5_000);

    mediator.forgetSession('sess-1');

    const [resA, resB] = await Promise.all([promiseA, promiseB]);
    expect(resA).toEqual({ kind: 'cancelled', reason: 'session_closed' });
    expect(resB).toEqual({ kind: 'cancelled', reason: 'session_closed' });

    // The other session's pending stays alive.
    // 日本語訳: 別セッションの保留は生き残る。
    expect(mediator.peekSessionFor('req-C')).toBe('sess-2');

    // Two permission_resolved emits, both for sess-1.
    // 日本語訳: permission_resolved が 2 件、どちらも sess-1 向けに発行される。
    const sess1Events = events.filter((e) => e.sessionId === 'sess-1');
    expect(sess1Events).toHaveLength(2);
    expect(sess1Events.map((e) => e.event.type)).toEqual([
      'permission_resolved',
      'permission_resolved',
    ]);

    // Resolve the third so promise doesn't dangle.
    // 日本語訳: 3 件目も解決して、Promise が宙ぶらりんにならないようにする。
    mediator.vote(
      makeVote({
        requestId: 'req-C',
        sessionId: 'sess-2',
        optionId: 'proceed_once',
      }),
    );
    await promiseOther;
  });

  // 【補足】2 回目の forgetSession() は何もしない（イベントが増えない）こと。
  it('is idempotent — second call is a no-op', () => {
    const { mediator, events } = makeMediator();
    const record = makeRecord();
    void mediator.request(record, 5_000);

    mediator.forgetSession('sess-1');
    const eventsAfterFirst = events.length;

    mediator.forgetSession('sess-1');
    expect(events.length).toBe(eventsAfterFirst);
  });

  // 【補足】解決済みの要求は forgetSession() 後も peekSessionFor() で参照できること。
  it('does not affect resolved entries (already-decided permissions stay queryable)', async () => {
    const { mediator } = makeMediator();
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);
    mediator.vote(makeVote());
    await promise;

    mediator.forgetSession('sess-1');

    // peekSessionFor still works for the resolved record (legacy
    // bridge.respondToPermission relies on this for the
    // permission_already_resolved fallback).
    //
    // 日本語
    // 解決済みレコードについても peekSessionFor は引き続き機能する（旧来の bridge.respondToPermission が
    // permission_already_resolved へのフォールバックでこれに依存している）。
    expect(mediator.peekSessionFor('req-1')).toBe('sess-1');
  });
});

// 【補足】cancelForPrompt()（ターン＝プロンプトの終了時に、そのターンに属する保留要求だけをキャンセルする）の検証。
describe('MultiClientPermissionMediator — cancelForPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】promptId が 'turn-1' の保留だけがキャンセルされ、同じセッションの別プロンプト（'user-1'）や、
  // 同じ promptId でも別セッションの保留は残ることを確認する。後片付けとして最後に forgetSession() で
  // 残りを解決し、Promise を宙ぶらりんにしない。
  it('cancels only the pending requests attributed to the finished turn', async () => {
    const { mediator, events } = makeMediator();
    const promiseTurn = mediator.request(
      makeRecord({
        requestId: 'req-turn',
        sessionId: 'sess-1',
        promptId: 'turn-1',
      }),
      5_000,
    );
    const promiseUser = mediator.request(
      makeRecord({
        requestId: 'req-user',
        sessionId: 'sess-1',
        promptId: 'user-1',
      }),
      5_000,
    );
    const promiseOtherSession = mediator.request(
      makeRecord({
        requestId: 'req-other',
        sessionId: 'sess-2',
        promptId: 'turn-1',
      }),
      5_000,
    );

    mediator.cancelForPrompt('sess-1', 'turn-1');

    await expect(promiseTurn).resolves.toEqual({
      kind: 'cancelled',
      reason: 'agent_cancelled',
    });
    // Same session but a live user prompt: untouched.
    // 日本語訳: 同じセッションでも、生きているユーザーのプロンプトの分は手を付けない。
    expect(mediator.peekSessionFor('req-user')).toBe('sess-1');
    // Same turnId on a different session: untouched.
    // 日本語訳: 同じ turnId でも別セッションのものは手を付けない。
    expect(mediator.peekSessionFor('req-other')).toBe('sess-2');
    const resolved = events.filter(
      (e) => e.event.type === 'permission_resolved',
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0].sessionId).toBe('sess-1');
    expect(resolved[0].event.promptId).toBe('turn-1');

    mediator.forgetSession('sess-1');
    mediator.forgetSession('sess-2');
    await Promise.all([promiseUser, promiseOtherSession]);
  });

  // 【補足】cancelForTurnCancel()（ユーザーによるターンのキャンセル）では、そのセッションの保留要求を
  // promptId に関係なくすべて（MCP App 呼び出し由来のものも含め）キャンセルするが、ターンから切り離された
  // ワークフロー承認（workflowApprovalToolCallId を持つもの）と別セッションの保留は残すことを確認する。
  it('cancels every request of the session but detached workflow approvals on a turn cancel', async () => {
    const { mediator } = makeMediator();
    const turn = mediator.request(
      makeRecord({ requestId: 'req-turn', promptId: 'turn-1' }),
      5_000,
    );
    const appCall = mediator.request(
      makeRecord({ requestId: 'req-app', promptId: 'app-call-1' }),
      5_000,
    );
    const workflow = mediator.request(
      {
        ...makeRecord({ requestId: 'req-workflow' }),
        workflowApprovalToolCallId: 'workflow:sess-1:wf_1:wfap_1',
      },
      5_000,
    );
    const otherSession = mediator.request(
      makeRecord({ requestId: 'req-other', sessionId: 'sess-2' }),
      5_000,
    );

    mediator.cancelForTurnCancel('sess-1');

    const cancelled = { kind: 'cancelled', reason: 'agent_cancelled' };
    await expect(turn).resolves.toEqual(cancelled);
    await expect(appCall).resolves.toEqual(cancelled);
    expect(mediator.peekSessionFor('req-workflow')).toBe('sess-1');
    expect(mediator.peekSessionFor('req-other')).toBe('sess-2');

    mediator.forgetSession('sess-1');
    mediator.forgetSession('sess-2');
    await Promise.all([workflow, otherSession]);
  });

  // 【補足】該当するプロンプトの保留が無ければ何もしない（イベントを出さない）こと。
  it('is a no-op when nothing pending matches the prompt', () => {
    const { mediator, events } = makeMediator();
    void mediator.request(
      makeRecord({ requestId: 'req-1', promptId: 'user-1' }),
      5_000,
    );

    mediator.cancelForPrompt('sess-1', 'turn-gone');
    expect(events).toHaveLength(0);

    mediator.forgetSession('sess-1');
  });
});

// 【補足】タイムアウトの検証。vi.advanceTimersByTime() で偽のタイマーを進めて発火させる。
describe('MultiClientPermissionMediator — timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】投票が無いまま 5 秒経つと cancelled（reason: 'timeout'）で解決され、投票者がいないので
  // originatorClientId を持たない permission_resolved が出ること、監査が requested → timeout → resolved の
  // 順で、決定理由に発行時刻・タイムアウト値・発火時刻が入ることを確認する（now() は固定値なので
  // firedAtMs も 1_000_000 になる）。
  it('resolves cancelled when the timer fires before any vote', async () => {
    const { mediator, events, calls } = makeMediator();
    const record = makeRecord({ promptId: 'prompt-timeout' });
    const promise = mediator.request(record, 5_000);

    vi.advanceTimersByTime(5_000);

    const resolution = await promise;
    expect(resolution).toEqual({ kind: 'cancelled', reason: 'timeout' });

    // Timer-driven resolution has no voter — `permission_resolved`
    // must omit `originatorClientId` rather than spread `undefined`.
    //
    // 日本語
    // タイマーによる解決には投票者がいない — `permission_resolved` は `undefined` を展開するのではなく
    // `originatorClientId` を省かなければならない。
    expect(events).toHaveLength(1);
    expect(events[0]!.event.type).toBe('permission_resolved');
    expect(events[0]!.event.promptId).toBe('prompt-timeout');
    expect(events[0]!.event).not.toHaveProperty('originatorClientId');

    expect(calls.map((c) => c.kind)).toEqual([
      'requested',
      'timeout',
      'resolved',
    ]);

    const resolvedCall = calls[2]!;
    const decisionReason = resolvedCall.args[2] as PermissionDecisionReason;
    expect(decisionReason).toMatchObject({
      type: 'timeout',
      issuedAtMs: 1_000_000,
      timeoutMs: 5_000,
    });
    expect((decisionReason as { firedAtMs: number }).firedAtMs).toBe(1_000_000);
  });

  // 【補足】投票で解決した後はタイマーが解除され、時間を進めても timeout の監査が記録されないこと。
  it('clears the timer when the entry resolves via vote', async () => {
    const { mediator, calls } = makeMediator();
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote());
    await promise;

    // Fast-forward — the cleared timer must NOT fire.
    // 日本語訳: 時間を早送りする — 解除済みのタイマーは発火してはならない。
    vi.advanceTimersByTime(10_000);

    expect(calls.some((c) => c.kind === 'timeout')).toBe(false);
  });

  // Wenshao review #4335 / 3270622304 — pre-F3 wrote a stderr line on
  // every permission timeout; F3's mediator timer must preserve that
  // breadcrumb so operators tailing daemon stderr still see timeouts
  // even when the audit publisher is the no-op fallback (embedded
  // callers / unit tests).
  //
  // 日本語
  // Wenshao のレビュー #4335 / 3270622304 — F3 以前は許可要求がタイムアウトするたびに stderr に 1 行
  // 書いていた。F3 の仲介役のタイマーもこの痕跡（breadcrumb）を残さなければならない。そうすれば、
  // 監査の発行先が何もしないフォールバック（組み込み利用者や単体テスト）であっても、デーモンの stderr を
  // 追っている運用者はタイムアウトに気付ける。
  it('writes a stderr breadcrumb when the timer fires', async () => {
    const writes: string[] = [];
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
        return true;
      });
    try {
      const { mediator } = makeMediator();
      const record = makeRecord();
      const promise = mediator.request(record, 5_000);
      vi.advanceTimersByTime(5_000);
      await promise;

      const breadcrumb = writes.find((w) =>
        w.includes('timed out after 5000ms'),
      );
      expect(breadcrumb).toBeDefined();
      expect(breadcrumb).toContain('req-1');
      expect(breadcrumb).toContain('sess-1');
    } finally {
      writeSpy.mockRestore();
    }
  });
});

// 【補足】peekSessionFor()（requestId からセッション ID を引く。HTTP の投票ルートが、どのセッションの
// 要求かを判定するのに使う）の検証。未知なら undefined、保留中でも解決済みでもセッション ID を返す。
describe('MultiClientPermissionMediator — peekSessionFor', () => {
  // 【補足】一度も見たことのない requestId には undefined を返すこと。
  it('returns undefined for unknown requestIds', () => {
    const { mediator } = makeMediator();
    expect(mediator.peekSessionFor('never-seen')).toBeUndefined();
  });

  // 【補足】保留中でも解決済みでも、同じセッション ID を返すこと。
  it('returns sessionId for pending and resolved alike', async () => {
    const { mediator } = makeMediator();
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);
    expect(mediator.peekSessionFor('req-1')).toBe('sess-1');

    mediator.vote(makeVote());
    await promise;
    expect(mediator.peekSessionFor('req-1')).toBe('sess-1');
  });
});

// 【補足】designated ポリシー: プロンプトを開始したクライアント（originatorClientId）だけが回答できる。
describe('MultiClientPermissionMediator — designated', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】開始者本人の投票で解決し、決定理由が designated-originator になること。
  it('resolves when the originator votes', async () => {
    const { mediator, calls } = makeMediator('designated');
    const record = makeRecord({ originatorClientId: 'client_A' });
    const promise = mediator.request(record, 5_000);
    const outcome = mediator.vote(makeVote({ clientId: 'client_A' }));
    expect(outcome).toEqual({
      kind: 'resolved',
      resolvedOptionId: 'proceed_once',
    });
    await promise;
    const decisionReason = calls.find((c) => c.kind === 'resolved')!
      .args[2] as PermissionDecisionReason;
    expect(decisionReason).toEqual({
      type: 'designated-originator',
      originatorClientId: 'client_A',
    });
  });

  // 【補足】開始者以外の投票は forbidden（designated_mismatch）になり、permission_forbidden イベントが出ること、
  // 拒否された後も保留は生きたまま（別の正しい投票を待てる）であることを確認する。
  it('rejects votes from non-originators with permission_forbidden', async () => {
    const { mediator, events, calls } = makeMediator('designated');
    const record = makeRecord({
      promptId: 'prompt-forbidden',
      originatorClientId: 'client_A',
    });
    const promise = mediator.request(record, 5_000);
    const outcome = mediator.vote(makeVote({ clientId: 'client_B' }));
    expect(outcome).toEqual({
      kind: 'forbidden',
      reason: 'designated_mismatch',
    });
    expect(events.map((e) => e.event.type)).toEqual(['permission_forbidden']);
    expect(events[0]!.event.promptId).toBe('prompt-forbidden');
    expect(events[0]!.event.data).toEqual({
      requestId: 'req-1',
      sessionId: 'sess-1',
      clientId: 'client_B',
      reason: 'designated_mismatch',
    });
    expect(events[0]!.event.originatorClientId).toBe('client_A');
    expect(calls.find((c) => c.kind === 'forbidden')).toBeDefined();
    // The pending must still be alive after a forbidden vote.
    // 日本語訳: 拒否された投票の後も、保留は生きていなければならない。
    expect(mediator.peekSessionFor('req-1')).toBe('sess-1');
    mediator.forgetSession('sess-1');
    await promise;
  });

  // 【補足】開始者が不明（匿名）のプロンプトでは first-responder にフォールバックし、誰の投票でも解決すること。
  it('falls back to first-responder when prompt has no originator (anonymous)', async () => {
    const { mediator, calls } = makeMediator('designated');
    const record = makeRecord({ originatorClientId: undefined });
    const promise = mediator.request(record, 5_000);
    const outcome = mediator.vote(makeVote({ clientId: 'client_C' }));
    expect(outcome).toEqual({
      kind: 'resolved',
      resolvedOptionId: 'proceed_once',
    });
    await promise;
    const decisionReason = calls.find((c) => c.kind === 'resolved')!
      .args[2] as PermissionDecisionReason;
    expect(decisionReason).toEqual({
      type: 'first-responder',
      resolverClientId: 'client_C',
    });
  });
});

// 【補足】consensus ポリシー: 要求発行時の投票者集合（votersAtIssue、M 人）のうち、定足数 N 人が同じ
// 選択肢に投票したら解決する（既定の N は過半数。M=3 なら 2）。途中経過は permission_partial_vote で通知する。
describe('MultiClientPermissionMediator — consensus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】1 票目で recorded（あと 1 票必要）と途中経過イベント（得票数・必要数・定足数・選択肢ごとの
  // 集計）が出て、2 票目で定足数に達して解決し、決定理由が consensus-quorum になることを確認する。
  it('resolves on first option to reach quorum (M=3, default N=2)', async () => {
    const { mediator, events, calls } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B', 'client_C']),
    );
    const record = makeRecord({ promptId: 'prompt-consensus' });
    const promise = mediator.request(record, 5_000);

    const v1 = mediator.vote(makeVote({ clientId: 'client_A' }));
    expect(v1).toEqual({ kind: 'recorded', votesNeeded: 1 });
    expect(events.map((e) => e.event.type)).toEqual([
      'permission_partial_vote',
    ]);
    expect(events[0]!.event.promptId).toBe('prompt-consensus');
    expect(events[0]!.event.data).toEqual({
      requestId: 'req-1',
      sessionId: 'sess-1',
      votesReceived: 1,
      votesNeeded: 1,
      quorum: 2,
      optionTallies: { proceed_once: 1 },
    });

    const v2 = mediator.vote(makeVote({ clientId: 'client_B' }));
    expect(v2).toEqual({
      kind: 'resolved',
      resolvedOptionId: 'proceed_once',
    });
    await promise;

    expect(events.map((e) => e.event.type)).toEqual([
      'permission_partial_vote',
      'permission_resolved',
    ]);
    expect(events[1]!.event.promptId).toBe('prompt-consensus');

    const decisionReason = calls.find((c) => c.kind === 'resolved')!
      .args[2] as PermissionDecisionReason;
    expect(decisionReason).toEqual({
      type: 'consensus-quorum',
      resolvedOptionId: 'proceed_once',
      quorum: 2,
      tally: 2,
    });
  });

  // 【補足】同じ投票者が別の選択肢で再投票しても、最初の投票が維持され（集計は変わらない）、途中経過
  // イベントも再発行されないこと（冪等な再投票）を確認する。
  it('keeps the original vote on idempotent re-vote (no tally change, no partial_vote re-emit)', async () => {
    const { mediator, events } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B', 'client_C']),
    );
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote({ clientId: 'client_A', optionId: 'proceed_once' }));
    expect(events).toHaveLength(1);

    const v2 = mediator.vote(
      makeVote({ clientId: 'client_A', optionId: 'proceed_always' }),
    );
    expect(v2).toEqual({ kind: 'recorded', votesNeeded: 1 });
    expect(events).toHaveLength(1);

    mediator.vote(makeVote({ clientId: 'client_B', optionId: 'proceed_once' }));
    await promise;
  });

  // Wenshao review #4335 / 3271041464 — when a voter's idempotent
  // re-vote attempts a different optionId, the audit ring must
  // record the ORIGINALLY-voted option (the one in the tally), not
  // the new attempt. Otherwise an operator reading the audit trail
  // sees `client_A voted for option_B` while the tally has client_A
  // in option_A's bucket — a misleading record of a vote that
  // never counted.
  //
  // 日本語
  // Wenshao のレビュー #4335 / 3271041464 — 投票者の冪等な再投票が別の optionId を試みた場合、監査の
  // リングバッファには新しい試みではなく「最初に投票した」選択肢（集計に入っているもの）を記録しなければ
  // ならない。さもないと、監査記録を読む運用者には `client_A が option_B に投票した` と見えるのに、
  // 集計上は client_A が option_A の枠にいる — 一度も数えられていない投票の誤解を招く記録になる。
  it('records the original optionId in audit on idempotent re-vote (3271041464)', async () => {
    const { mediator, calls } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B', 'client_C']),
    );
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    // Original vote: client_A → proceed_once.
    // 日本語訳: 最初の投票: client_A → proceed_once。
    mediator.vote(makeVote({ clientId: 'client_A', optionId: 'proceed_once' }));

    // Re-vote attempt: client_A → proceed_always (silently kept as
    // proceed_once in the tally; SHOULD be audited as proceed_once).
    //
    // 日本語
    // 再投票の試み: client_A → proceed_always（集計上は黙って proceed_once のまま維持される。監査にも
    // proceed_once として記録される「べき」）。
    mediator.vote(
      makeVote({ clientId: 'client_A', optionId: 'proceed_always' }),
    );

    // Resolve to terminate the test cleanly.
    // 日本語訳: テストをきれいに終えるために解決させる。
    mediator.vote(makeVote({ clientId: 'client_B', optionId: 'proceed_once' }));
    await promise;

    // Two `voted` audit calls fired (one per vote attempt). The
    // first records the original option as cast; the second records
    // the original option even though the wire attempt was different.
    //
    // 日本語
    // `voted` の監査呼び出しが（投票の試みごとに 1 回）発生した。1 回目は投じられたとおりの最初の選択肢を、
    // 2 回目は通信上の試みが異なっていても最初の選択肢を記録する。
    // 【注意: 実装との差異】コメントでは「2 回」とあるが、直後の検証は client_B の決定票を含めた 3 回を
    // 期待している（行末コメントのとおり）。client_A に関する呼び出しが 2 回、という意味と読める。
    const votedCalls = calls.filter((c) => c.kind === 'voted');
    expect(votedCalls).toHaveLength(3); // client_A original, client_A re-vote, client_B winning vote （client_A の最初の投票、client_A の再投票、client_B の決定票）
    // First call — straightforward: client_A cast proceed_once.
    // 日本語訳: 1 回目 — 素直なケース: client_A が proceed_once を投じた。
    expect((votedCalls[0]!.args[1] as { optionId: string }).optionId).toBe(
      'proceed_once',
    );
    // Second call — the idempotent re-vote case: the audit must show
    // proceed_once (the option in the tally), NOT proceed_always
    // (the attempted re-vote). This is the regression-guard the
    // pre-fix code violated.
    //
    // 日本語
    // 2 回目 — 冪等な再投票のケース: 監査には（試みられた再投票の proceed_always ではなく）集計に入っている
    // proceed_once が出なければならない。修正前のコードはこの回帰防止条件に違反していた。
    expect((votedCalls[1]!.args[1] as { optionId: string }).optionId).toBe(
      'proceed_once',
    );
  });

  // 【補足】consensus では clientId の無い（匿名の）投票者は数えられないので forbidden になること、
  // permission_forbidden イベントの originatorClientId には（拒否された投票者ではなく）プロンプト開始者が
  // 入り、data に clientId キー自体が無いことを確認する。
  it('rejects anonymous voter with permission_forbidden', () => {
    const { mediator, events } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B', 'client_C']),
    );
    const record = makeRecord();
    void mediator.request(record, 5_000);

    const v = mediator.vote(makeVote({ clientId: undefined }));
    expect(v).toEqual({ kind: 'forbidden', reason: 'designated_mismatch' });
    expect(events.map((e) => e.event.type)).toEqual(['permission_forbidden']);
    // I-4 (Commit 4 review) — N3 invariant: forbidden event stamps
    // the prompt originator, not the rejected voter.
    //
    // 日本語
    // I-4（コミット 4 のレビュー）— N3 の不変条件: forbidden イベントには拒否された投票者ではなく、
    // プロンプト開始者を刻む。
    expect(events[0]!.event.originatorClientId).toBe('client_A');
    // Anonymous voter — `clientId` MUST NOT appear on the data
    // object (no field rather than `clientId: undefined`).
    //
    // 日本語
    // 匿名の投票者 — data オブジェクトに `clientId` が現れてはならない（`clientId: undefined` ではなく
    // フィールド自体を持たない）。
    expect(events[0]!.event.data).not.toHaveProperty('clientId');
    mediator.forgetSession('sess-1');
  });

  // 【補足】要求発行時の投票者スナップショットに含まれない（後から参加した）投票者は forbidden になること。
  // 途中参加者が票を水増しして定足数を操作するのを防ぐため。
  it('rejects voter not in votersAtIssue snapshot', () => {
    const { mediator, events } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B']),
    );
    const record = makeRecord();
    void mediator.request(record, 5_000);

    const v = mediator.vote(makeVote({ clientId: 'client_late_join' }));
    expect(v).toEqual({ kind: 'forbidden', reason: 'designated_mismatch' });
    expect(events.map((e) => e.event.type)).toEqual(['permission_forbidden']);
    // I-4 (Commit 4 review) — prompt originator on N3 forbidden event.
    // 日本語訳: I-4（コミット 4 のレビュー）— N3 の forbidden イベントにはプロンプト開始者を刻む。
    expect(events[0]!.event.originatorClientId).toBe('client_A');
    expect(events[0]!.event.data).toMatchObject({
      clientId: 'client_late_join',
      reason: 'designated_mismatch',
    });
    mediator.forgetSession('sess-1');
  });

  // Wenshao review #4335 / 3272568031 — `writeForbiddenStderr` has 3
  // call sites (voteDesignated / voteConsensus / voteLocalOnly) but
  // before this commit only the SSE event + audit record were tested.
  // Pin the stderr breadcrumb format and presence so a refactor can't
  // silently drop it.
  //
  // 日本語
  // Wenshao のレビュー #4335 / 3272568031 — `writeForbiddenStderr` には 3 つの呼び出し箇所
  // （voteDesignated / voteConsensus / voteLocalOnly）があるが、このコミット以前は SSE イベントと監査記録
  // しかテストされていなかった。stderr の痕跡の書式と存在を固定し、リファクタリングで黙って
  // 消されないようにする。
  it('writes stderr breadcrumbs for all 3 forbidden-vote paths', () => {
    const writes: string[] = [];
    const writeSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
        return true;
      });
    try {
      // 1. designated — non-originator voter rejected.
      // 日本語訳: 1. designated — 開始者以外の投票者が拒否される。
      {
        const { mediator } = makeMediator('designated');
        void mediator.request(makeRecord(), 5_000);
        mediator.vote(makeVote({ clientId: 'client_B' }));
        mediator.forgetSession('sess-1');
      }
      // 2. consensus — voter not in votersAtIssue rejected.
      // 日本語訳: 2. consensus — votersAtIssue に無い投票者が拒否される。
      {
        const { mediator } = makeMediator(
          'consensus',
          new Set(['client_A', 'client_B']),
        );
        void mediator.request(makeRecord(), 5_000);
        mediator.vote(makeVote({ clientId: 'client_late_join' }));
        mediator.forgetSession('sess-1');
      }
      // 3. local-only — non-loopback voter rejected.
      // 日本語訳: 3. local-only — ループバック以外の投票者が拒否される。
      {
        const { mediator } = makeMediator('local-only');
        void mediator.request(makeRecord(), 5_000);
        mediator.vote(
          makeVote({ clientId: 'client_remote', fromLoopback: false }),
        );
        mediator.forgetSession('sess-1');
      }

      const breadcrumbs = writes.filter((w) => w.includes('vote rejected'));
      expect(breadcrumbs).toHaveLength(3);
      expect(breadcrumbs[0]).toContain('designated_mismatch');
      expect(breadcrumbs[0]).toContain('voter is not the prompt originator');
      expect(breadcrumbs[1]).toContain('designated_mismatch');
      expect(breadcrumbs[1]).toContain('not in consensus votersAtIssue');
      expect(breadcrumbs[2]).toContain('remote_not_allowed');
      expect(breadcrumbs[2]).toContain('local-only policy');
      // Each breadcrumb names the requestId + sessionId for grep-ability.
      // 日本語訳: grep で探せるよう、各痕跡には requestId と sessionId を含める。
      for (const b of breadcrumbs) {
        expect(b).toContain('req-1');
        expect(b).toContain('sess-1');
      }
    } finally {
      writeSpy.mockRestore();
    }
  });

  // 【補足】4 人中 3 票が必要なときに 2 対 2 で割れると、どちらも定足数に届かず解決しないまま
  // タイムアウトで cancelled になることを確認する。
  it('M=4 N=3 split 2-2 never resolves and times out', async () => {
    // I-5 (Commit 4 review) — explicitly cover the
    // "no winner; only cancel via timeout / forgetSession" case
    // that the M=3 N=2 property test cannot reach.
    //
    // 日本語
    // I-5（コミット 4 のレビュー）— 「勝者なし。タイムアウトか forgetSession でしかキャンセルできない」
    // ケースを明示的に扱う。これは M=3 N=2 のプロパティテストでは到達できない。
    const { mediator } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B', 'client_C', 'client_D']),
    );
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote({ clientId: 'client_A', optionId: 'proceed_once' }));
    mediator.vote(makeVote({ clientId: 'client_B', optionId: 'proceed_once' }));
    mediator.vote(
      makeVote({ clientId: 'client_C', optionId: 'proceed_always' }),
    );
    const v4 = mediator.vote(
      makeVote({ clientId: 'client_D', optionId: 'proceed_always' }),
    );
    // Quorum N = floor(4/2)+1 = 3. Top tally is 2/2 split. No winner.
    // 日本語訳: 定足数 N = floor(4/2)+1 = 3。最多得票は 2 対 2 で割れている。勝者なし。
    expect(v4).toEqual({ kind: 'recorded', votesNeeded: 1 });

    // Timeout fires → cancelled.
    // 日本語訳: タイムアウトが発火 → cancelled。
    vi.advanceTimersByTime(5_000);
    const resolution = await promise;
    expect(resolution).toEqual({ kind: 'cancelled', reason: 'timeout' });
  });

  // 【補足】依存（MediatorDeps）の consensusQuorum で定足数を上書きできるが、投票者数 M を超える値（100）は
  // M（3）に切り詰められ、全員一致の 3 票目で解決することを確認する（上限なしだと永久に解決しない）。
  it('honors consensusQuorum override capped at M', async () => {
    const { audit } = makeRecordingAudit();
    const { emit } = makeRecordingEmit();
    const deps: MediatorDeps = {
      emit,
      audit,
      consensusQuorum: 100,
      now: () => 1_000_000,
      votersForSession: () => new Set(['client_A', 'client_B', 'client_C']),
    };
    const mediator = new MultiClientPermissionMediator('consensus', deps);
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote({ clientId: 'client_A' }));
    mediator.vote(makeVote({ clientId: 'client_B' }));
    const v3 = mediator.vote(makeVote({ clientId: 'client_C' }));
    expect(v3).toEqual({ kind: 'resolved', resolvedOptionId: 'proceed_once' });
    await promise;
  });

  // 【補足】プロパティテスト風の網羅検証。3 人の投票者それぞれに 2 つの選択肢のどちらを割り当てるか
  // （ビットマスクで 2^3 = 8 通り）と、投票順（3! = 6 通り）の全 48 通りについて、
  // 1. テスト内の参照実装（refTally）で「最初に 2 票に達した選択肢」を求め、
  // 2. 仲介役の結果（resolved になった選択肢）と一致するか
  // を確認する。勝者がいない組み合わせは forgetSession() で後始末する。
  it('property-style: enumerate vote interleavings for M=3 N=2 — first option to N wins', async () => {
    const voters = ['client_A', 'client_B', 'client_C'];
    const options: ReadonlyArray<'option_yes' | 'option_no'> = [
      'option_yes',
      'option_no',
    ];
    for (let assignmentMask = 0; assignmentMask < 8; assignmentMask++) {
      const assignments = voters.map((_, idx) =>
        ((assignmentMask >> idx) & 1) === 1 ? options[0] : options[1],
      );
      const orderings: Array<[number, number, number]> = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ];
      for (const order of orderings) {
        const { mediator } = makeMediator('consensus', new Set(voters));
        const record = makeRecord({
          requestId: `req-prop-${assignmentMask}-${order.join('')}`,
          allowedOptionIds: new Set(options),
        });
        const promise = mediator.request(record, 5_000);

        let referenceWinner: string | null = null;
        const refTally = new Map<string, Set<string>>();
        const recordedOutcomes: PermissionVoteOutcome[] = [];
        for (const idx of order) {
          const voter = voters[idx]!;
          const option = assignments[idx]!;
          if (referenceWinner === null) {
            let set = refTally.get(option);
            if (!set) {
              set = new Set();
              refTally.set(option, set);
            }
            set.add(voter);
            if (set.size >= 2) referenceWinner = option;
          }
          const outcome = mediator.vote({
            requestId: record.requestId,
            sessionId: record.sessionId,
            clientId: voter,
            optionId: option,
            receivedAtMs: 0,
            fromLoopback: false,
          });
          recordedOutcomes.push(outcome);
          if (outcome.kind === 'resolved') break;
        }

        const mediatorWinner = recordedOutcomes.find(
          (o) => o.kind === 'resolved',
        ) as { kind: 'resolved'; resolvedOptionId: string } | undefined;
        if (referenceWinner !== null) {
          expect(mediatorWinner).toBeDefined();
          expect(mediatorWinner!.resolvedOptionId).toBe(referenceWinner);
          await promise;
        } else {
          mediator.forgetSession(record.sessionId);
          await promise;
        }
      }
    }
  });

  // 【補足】途中経過イベント（permission_partial_vote）が必ず解決イベント（permission_resolved）より前に
  // 出ること（UI が進捗表示→確定の順で描画できるための順序の不変条件）。
  it('emits permission_partial_vote BEFORE permission_resolved (ordering invariant)', async () => {
    const { mediator, events } = makeMediator(
      'consensus',
      new Set(['client_A', 'client_B', 'client_C']),
    );
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);
    mediator.vote(makeVote({ clientId: 'client_A' }));
    mediator.vote(makeVote({ clientId: 'client_B' }));
    await promise;
    const types = events.map((e) => e.event.type);
    const partialIdx = types.indexOf('permission_partial_vote');
    const resolvedIdx = types.indexOf('permission_resolved');
    expect(partialIdx).toBeGreaterThanOrEqual(0);
    expect(resolvedIdx).toBeGreaterThan(partialIdx);
  });
});

// 【補足】local-only ポリシー: ループバック（同じマシン上のローカルクライアント）からの投票だけを受け付ける。
describe('MultiClientPermissionMediator — local-only', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】fromLoopback: true の投票で解決し、決定理由が local-only-loopback になること。
  it('resolves on a loopback vote', async () => {
    const { mediator, calls } = makeMediator('local-only');
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);
    const outcome = mediator.vote(makeVote({ fromLoopback: true }));
    expect(outcome).toEqual({
      kind: 'resolved',
      resolvedOptionId: 'proceed_once',
    });
    await promise;
    const decisionReason = calls.find((c) => c.kind === 'resolved')!
      .args[2] as PermissionDecisionReason;
    expect(decisionReason).toEqual({
      type: 'local-only-loopback',
      resolverClientId: 'client_A',
    });
  });

  // 【補足】リモート（非ループバック）の投票は forbidden（remote_not_allowed）になり、forbidden イベントの
  // originatorClientId には投票者ではなくプロンプト開始者が入ることを確認する。
  it('rejects a non-loopback vote with permission_forbidden / remote_not_allowed', async () => {
    // Use a distinct prompt originator from the voter so the N3
    // stamping invariant is observable (I-4 Commit 4 review).
    //
    // 日本語
    // 投票者とは別のプロンプト開始者を使い、N3 の刻印に関する不変条件が観測できるようにする
    // （I-4、コミット 4 のレビュー）。
    const { mediator, events, calls } = makeMediator('local-only');
    const record = makeRecord({ originatorClientId: 'client_PROMPT' });
    const promise = mediator.request(record, 5_000);
    const outcome = mediator.vote(makeVote({ fromLoopback: false }));
    expect(outcome).toEqual({
      kind: 'forbidden',
      reason: 'remote_not_allowed',
    });
    expect(events.map((e) => e.event.type)).toEqual(['permission_forbidden']);
    expect(events[0]!.event.data).toEqual({
      requestId: 'req-1',
      sessionId: 'sess-1',
      clientId: 'client_A',
      reason: 'remote_not_allowed',
    });
    // I-4 (Commit 4 review) — N3 invariant: forbidden event stamps
    // the prompt originator (`client_PROMPT`), NOT the rejected
    // voter (`client_A`).
    //
    // 日本語
    // I-4（コミット 4 のレビュー）— N3 の不変条件: forbidden イベントには拒否された投票者（`client_A`）
    // ではなく、プロンプト開始者（`client_PROMPT`）を刻む。
    expect(events[0]!.event.originatorClientId).toBe('client_PROMPT');
    expect(calls.find((c) => c.kind === 'forbidden')).toBeDefined();
    mediator.forgetSession('sess-1');
    await promise;
  });
});

// 【補足】N2 の不変条件（後片付けの順序）: emit や監査が例外を投げても、保留エントリーの削除と Promise の
// 解決は必ず行われること。これが崩れると、エージェント側の許可待ちが永久に返らなくなる。
describe('MultiClientPermissionMediator — N2 cleanup ordering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】シャットダウン中にイベントバスが閉じていて emit が例外を投げても、request() の Promise が
  // 解決され、2 回目の投票が already_resolved になる（保留から解決済みに移っている）ことを確認する。
  it('resolves the Promise even when emit throws', async () => {
    const { audit } = makeRecordingAudit();
    const emit = vi.fn(() => {
      throw new Error('bus closed during shutdown');
    });
    const deps: MediatorDeps = {
      emit,
      audit,
      now: () => 0,
      votersForSession: () => new Set(['client_A']),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', deps);
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote());

    const resolution: PermissionResolution = await promise;
    expect(resolution).toEqual({ kind: 'option', optionId: 'proceed_once' });

    // Pending must have been deleted despite emit throwing.
    // 日本語訳: emit が例外を投げても、保留は削除されていなければならない。
    expect(mediator.peekSessionFor('req-1')).toBe('sess-1');
    const dupOutcome: PermissionVoteOutcome = mediator.vote(makeVote());
    expect(dupOutcome.kind).toBe('already_resolved');
  });

  // 【補足】監査の記録（recordRequested / recordResolved）が例外を投げても Promise が解決されること。
  it('resolves the Promise even when audit throws on recordRequested + recordResolved', async () => {
    const audit: PermissionAuditPublisher = {
      recordRequested: vi.fn(() => {
        throw new Error('audit ring full');
      }),
      recordVoted: vi.fn(),
      recordForbidden: vi.fn(),
      recordResolved: vi.fn(() => {
        throw new Error('audit ring full');
      }),
      recordTimeout: vi.fn(),
    };
    const { emit } = makeRecordingEmit();
    const deps: MediatorDeps = {
      emit,
      audit,
      now: () => 0,
      votersForSession: () => new Set(['client_A']),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', deps);
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    mediator.vote(makeVote());
    const resolution = await promise;
    expect(resolution).toEqual({ kind: 'option', optionId: 'proceed_once' });
  });

  // 【補足】通常の投票経路で recordVoted が例外を投げても、vote() 自体は例外にならず Promise が解決されること。
  it('resolves the Promise even when audit.recordVoted throws (vote path)', async () => {
    const audit: PermissionAuditPublisher = {
      recordRequested: vi.fn(),
      recordVoted: vi.fn(() => {
        throw new Error('audit publisher transient error');
      }),
      recordForbidden: vi.fn(),
      recordResolved: vi.fn(),
      recordTimeout: vi.fn(),
    };
    const { emit } = makeRecordingEmit();
    const deps: MediatorDeps = {
      emit,
      audit,
      now: () => 0,
      votersForSession: () => new Set(['client_A']),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', deps);
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    // Pre-fix bug: recordVoted threw before resolveEntry, leaving the
    // Promise hung. With safeAudit wrapping, vote() must still resolve.
    //
    // 日本語
    // 修正前のバグ: recordVoted が resolveEntry の前に例外を投げ、Promise が宙ぶらりんのまま残った。
    // safeAudit で包んだので、vote() は引き続き解決しなければならない。
    expect(() => mediator.vote(makeVote())).not.toThrow();
    const resolution = await promise;
    expect(resolution).toEqual({ kind: 'option', optionId: 'proceed_once' });
  });

  // 【補足】キャンセル番兵の経路でも同様に、recordVoted の例外で解決が妨げられないこと。
  it('resolves the Promise even when audit.recordVoted throws (cancel sentinel path)', async () => {
    const audit: PermissionAuditPublisher = {
      recordRequested: vi.fn(),
      recordVoted: vi.fn(() => {
        throw new Error('audit publisher transient error');
      }),
      recordForbidden: vi.fn(),
      recordResolved: vi.fn(),
      recordTimeout: vi.fn(),
    };
    const { emit } = makeRecordingEmit();
    const deps: MediatorDeps = {
      emit,
      audit,
      now: () => 0,
      votersForSession: () => new Set(['client_A']),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', deps);
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    expect(() =>
      mediator.vote(makeVote({ optionId: CANCEL_VOTE_SENTINEL })),
    ).not.toThrow();
    const resolution = await promise;
    expect(resolution).toEqual({
      kind: 'cancelled',
      reason: 'agent_cancelled',
    });
  });

  // 【補足】タイムアウト経路で recordTimeout が例外を投げても、cancelled（timeout）で解決され、
  // エントリーが解決済みに移る（peekSessionFor で参照できる）こと。
  it('resolves the Promise even when audit.recordTimeout throws (timeout path)', async () => {
    const audit: PermissionAuditPublisher = {
      recordRequested: vi.fn(),
      recordVoted: vi.fn(),
      recordForbidden: vi.fn(),
      recordResolved: vi.fn(),
      recordTimeout: vi.fn(() => {
        throw new Error('audit publisher transient error');
      }),
    };
    const { emit } = makeRecordingEmit();
    const deps: MediatorDeps = {
      emit,
      audit,
      now: () => 9_999,
      votersForSession: () => new Set(['client_A']),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', deps);
    const record = makeRecord();
    const promise = mediator.request(record, 5_000);

    // Pre-fix bug: recordTimeout was naked inside the timer callback;
    // a throw left the Promise hung permanently and the pending entry
    // leaked. With safeAudit wrapping, the timeout still resolves.
    //
    // 日本語
    // 修正前のバグ: recordTimeout がタイマーのコールバック内でむき出しで呼ばれていた。例外が出ると Promise は
    // 永久に宙ぶらりんになり、保留エントリーも漏れていた。safeAudit で包んだので、タイムアウトは引き続き解決する。
    vi.advanceTimersByTime(5_000);
    const resolution = await promise;
    expect(resolution).toEqual({ kind: 'cancelled', reason: 'timeout' });
    expect(mediator.peekSessionFor('req-1')).toBe('sess-1');
  });
});

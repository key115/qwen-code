/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-session-diagnostics.ts の ManagedSessionDiagnostics が
// ジャーナル（イベント列）とリソースからモデル利用統計を復元する restore() と、
// ターン完了時の代替公開 publishTurnFallback() / 明示的な publish() の挙動をテストする。
// 主な検証観点:
// - 旧形式の履歴（legacy_history）や未完了の試行・ターン（unclosed_*）を gap として正しく記録するか
// - 統計スナップショットの読み込みを同時 8 件に制限しつつ、最大 revision を採用するか
// - 同じ revision で内容が食い違うなどの不整合を検出して例外にするか
// 実際の ManagedSession は使わず、authority / resources を最小限に模したフェイクで動かす。

import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from './managed-session-assembly.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { ManagedSessionDiagnostics } from './managed-session-diagnostics.js';
import {
  createManagedModelStatistics,
  MANAGED_MODEL_STATISTICS_KINDS,
  recordManagedModelObservation,
} from './managed-model-statistics.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';

// 【補足】uiTelemetryService はプロセス全体で共有されるシングルトンなので、テストごとに
// 作った sessionId の出力トークン集計を afterEach で破棄し、テスト間の干渉を防ぐ。
// `splice(0)` は配列を空にしつつ取り出した要素を返す書き方。
const sessionIds: string[] = [];
afterEach(() => {
  sessionIds.splice(0).forEach((id) => uiTelemetryService.resetSession(id));
});

// 【補足】テスト用の偽 Session と診断インスタンスを作る。
//   1. bytes: リソース ID → 内容 のインメモリのリソースストア。resource() で JSON を保存し、
//      SHA-256 ダイジェスト付きの永続参照（DurableRef）を返す。
//   2. revisions の各値について、その revision の統計スナップショット（出力トークン = revision×10、
//      予算 promptId = `turn-<revision>`）を作って保存する。
//   3. maintenance=false: 各スナップショットを usageRef に持つ turn.settled イベントを作る。
//      maintenance=true: スナップショットを modelStatsRef に持つ history_maintenance v2 レコード
//      （carrier）を作り、それを指す domain.committed イベントにする。さらに先頭イベントを重複させ、
//      同じ carrier が 1 回しか読まれない（ダイジェストで重複排除される）ことを後で確認できるようにする。
//   4. read / publish は vi.fn() のモックで、呼び出し回数・引数を検証できる。
//   5. `as unknown as ManagedSession` で、restore() が使う最小限のメンバーだけを持つ
//      オブジェクトを ManagedSession 型として扱う（テスト用の型キャスト）。
function fixture(revisions: number[], maintenance = false) {
  const sessionId = randomUUID();
  sessionIds.push(sessionId);
  const bytes = new Map<string, Buffer>();
  const resource = (kind: string, value: object): ManagedSessionDurableRef => {
    const content = Buffer.from(JSON.stringify(value));
    const resourceId = randomUUID();
    bytes.set(resourceId, content);
    return {
      resourceId,
      kind,
      schemaVersion: 1,
      byteLength: content.length,
      digest: createHash('sha256').update(content).digest('hex'),
    };
  };
  const refs = revisions.map((revision) => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(statistics, {
      executionId: `00000000-0000-4000-8000-${String(revision).padStart(12, '0')}`,
      source: 'main',
      model: 'main',
      at: revision,
      outcome: 'success',
      durationMs: 1,
      failureKind: null,
      statusCode: null,
      backoffRetryOrdinal: 0,
      usage: {
        promptTokenCount: revision * 2,
        candidatesTokenCount: revision * 10,
        totalTokenCount: revision * 12,
        cachedContentTokenCount: 0,
        thoughtsTokenCount: 0,
      },
    });
    statistics.snapshotRevision = revision;
    statistics.rawOutputTokensTotal = revision * 10;
    return resource(MANAGED_MODEL_STATISTICS_KINDS.snapshot, {
      version: 1,
      budget: {
        sessionId,
        promptId: `turn-${revision}`,
        budget: 5000,
        outputTokensAtTurnStart: 0,
      },
      statistics,
      context: null,
    });
  });
  const carriers = maintenance
    ? refs.map((modelStatsRef, index) =>
        resource('managed-history_maintenance', {
          schemaVersion: 2,
          kind: 'context_compression',
          operationId: `compression-${index}`,
          expectedCompactionRevision: 0,
          historyCutSequence: 1,
          requestRef: { ...modelStatsRef, kind: 'managed-compaction-request' },
          phase: 'settled',
          attempt: 1,
          candidateRef: null,
          modelStatsRef,
          outcome: 'noop',
          failureCode: null,
          compactionRevision: null,
          run: {
            state: 'settled',
            reason: null,
            definition: null,
            executionCallId: null,
            effectId: null,
            dispatchId: null,
            deliveryId: null,
            execution: null,
            runtime: null,
            delivery: null,
          },
        }),
      )
    : [];
  const events: Array<{ kind: string; payload: Record<string, unknown> }> =
    refs.map((usageRef, index) =>
      maintenance
        ? {
            kind: 'domain.committed',
            payload: {
              domain: 'history_maintenance',
              recordRef: carriers[index],
            },
          }
        : {
            kind: 'turn.settled',
            payload: { turnId: `turn-${revisions[index]}`, usageRef },
          },
    );
  if (maintenance) events.push(events[0]);
  const read = vi.fn(
    async (ref: ManagedSessionDurableRef) => bytes.get(ref.resourceId)!,
  );
  const publish = vi.fn(async (_kind: string, _bytes: Buffer) => refs[0]);
  const session = {
    authority: {
      get committedSequence() {
        return events.length;
      },
      sessionHeader: { sessionKey: { sessionId } },
      eventsInSequenceRange: () => events,
      extensionRecordsInDomain: () => [],
    },
    resources: { read, publish },
  } as unknown as ManagedSession;
  return {
    diagnostics: new ManagedSessionDiagnostics(session),
    sessionId,
    refs,
    carriers,
    bytes,
    read,
    publish,
    events,
    resource,
  };
}

describe('Managed diagnostic restore', () => {
  // 【補足】統計スナップショットが 1 件も無いジャーナルで、モデル履歴（message.committed）だけから
  // 旧形式かどうかを推定するテスト。各行は [role, clientSkills, interrupted, 期待 gap]:
  // - user メッセージは判定に使わない（gap なし）
  // - assistant メッセージに clientInitiatedSkills マーカーが無ければ legacy_history
  //   （マーカー付きはクライアント起動の Skill の足場なので旧履歴ではない）
  // - started のまま終わっていない model.attempt があれば unclosed_model_attempt
  // gap が無ければ dirty にならず publishTurnFallback は何も公開しない。
  it.each([
    ['user', false, false, []],
    ['user', false, true, ['unclosed_model_attempt']],
    ['assistant', false, false, ['legacy_history']],
    ['assistant', true, false, []],
    ['assistant', true, true, ['unclosed_model_attempt']],
  ] as const)(
    'infers legacy coverage from model history only (role=%s, clientSkills=%s, interrupted=%s)',
    async (role, clientSkills, interrupted, gaps) => {
      const state = fixture([]);
      const contentRef = state.resource('managed-message', {
        type: role,
        ...(clientSkills ? { clientInitiatedSkills: true } : {}),
      });
      state.events.push({
        kind: 'message.committed',
        payload: { role, contentRef },
      });
      if (interrupted)
        state.events.push({
          kind: 'model.attempt',
          payload: {
            attemptId: 'interrupted',
            state: 'started',
            usageRef: null,
          },
        });
      await state.diagnostics.restore();
      await state.diagnostics.publishTurnFallback('next-turn');
      if (gaps.length === 0) expect(state.publish).not.toHaveBeenCalled();
      else {
        const saved = JSON.parse(state.publish.mock.calls[0][1].toString());
        expect(saved.statistics.coverage.gaps).toEqual(gaps);
      }
    },
  );

  // 【補足】マーカー付き assistant メッセージの後にマーカー無しのものが続く場合、最初の 1 件で
  // 判定を打ち切らずに後続も調べ、legacy_history を検出することを確認する。
  it('does not let client Skill scaffolding hide later legacy model history', async () => {
    const state = fixture([]);
    for (const clientSkills of [true, false]) {
      const contentRef = state.resource('managed-message', {
        type: 'assistant',
        ...(clientSkills ? { clientInitiatedSkills: true } : {}),
      });
      state.events.push({
        kind: 'message.committed',
        payload: { role: 'assistant', contentRef },
      });
    }
    await state.diagnostics.restore();
    await state.diagnostics.publishTurnFallback('next-turn');
    const saved = JSON.parse(state.publish.mock.calls[0][1].toString());
    expect(saved.statistics.coverage.gaps).toEqual(['legacy_history']);
  });

  // 【補足】大きなメッセージは managed-message-chunks（部分リソースの一覧）として保存される。
  // その場合も readManagedMessageBody で本体を組み立ててマーカーを読み取れること
  // （= legacy と誤判定せず、何も公開しない）を確認する。
  it('recognizes the client Skill marker in a chunked assistant record', async () => {
    const state = fixture([]);
    const part = state.resource('managed-message-part', {
      type: 'assistant',
      clientInitiatedSkills: true,
    });
    const contentRef = state.resource('managed-message-chunks', {
      parts: [part],
    });
    state.events.push({
      kind: 'message.committed',
      payload: { role: 'assistant', contentRef },
    });
    await state.diagnostics.restore();
    await state.diagnostics.publishTurnFallback('next-turn');
    expect(state.publish).not.toHaveBeenCalled();
  });

  // 【補足】(1) usageRef が null の abandoned（放棄）試行は旧形式とはみなさない。
  // (2) 保存済みスナップショットに既にあった gap（unclosed_model_attempt）は復元後も消えない。
  // スナップショットの内容を書き換えたので、参照の byteLength / digest も更新して整合させている。
  // requests.total=1 はスナップショットに記録済みの 1 回の観測がそのまま引き継がれたことを示す。
  it('does not classify null abandoned usage as legacy or clear earlier recovery gaps', async () => {
    const state = fixture([1]);
    const ref = state.refs[0];
    const prior = JSON.parse(state.bytes.get(ref.resourceId)!.toString());
    prior.statistics.coverage.gaps = ['unclosed_model_attempt'];
    const bytes = Buffer.from(JSON.stringify(prior));
    state.bytes.set(ref.resourceId, bytes);
    Object.assign(ref, {
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    });
    state.events.unshift(
      {
        kind: 'model.attempt',
        payload: {
          attemptId: 'interrupted',
          state: 'started',
          usageRef: null,
        },
      },
      {
        kind: 'model.attempt',
        payload: {
          attemptId: 'interrupted',
          state: 'abandoned',
          usageRef: null,
        },
      },
    );

    await state.diagnostics.restore();
    await state.diagnostics.publishTurnFallback('next-turn');
    const saved = JSON.parse(state.publish.mock.calls[0][1].toString());
    expect(saved.statistics.coverage.gaps).toEqual(['unclosed_model_attempt']);
    expect(saved.statistics.totals.requests.total).toBe(1);
  });

  // 【補足】旧形式の usage リソース（kind=managed-hosted-model-usage）だけがある場合、
  // 各モデルの candidates（出力トークン）を合計した値（27 + 11.25 = 38.25、小数も切り捨てない）を
  // uiTelemetryService の基準値と公開スナップショットの rawOutputTokensTotal に引き継ぐ。
  // 新形式の観測は無いので requests.total は 0、gap は legacy_history。
  it('retains fractional legacy raw output when enabling diagnostics', async () => {
    const state = fixture([1]);
    const ref = { ...state.refs[0], kind: 'managed-hosted-model-usage' };
    state.bytes.set(
      ref.resourceId,
      Buffer.from(
        JSON.stringify({
          version: 1,
          models: {
            main: { tokens: { candidates: 27 } },
            hook: { tokens: { candidates: 11.25 } },
          },
        }),
      ),
    );
    state.events.splice(0, state.events.length, {
      kind: 'model.attempt',
      payload: {
        attemptId: 'legacy-attempt',
        state: 'output_committed',
        usageRef: ref,
      },
    });
    await state.diagnostics.restore();
    expect(uiTelemetryService.getTotalOutputTokens(state.sessionId)).toBe(
      38.25,
    );
    await state.diagnostics.publishTurnFallback('next-turn');
    const saved = JSON.parse(state.publish.mock.calls[0][1].toString());
    expect(saved.statistics.rawOutputTokensTotal).toBe(38.25);
    expect(saved.statistics.coverage.gaps).toEqual(['legacy_history']);
    expect(saved.statistics.totals.requests.total).toBe(0);
  });

  // 【補足】コールドスタート（プロセス再起動後）で復元した予算（budget）を、どのターンの
  // フォールバック公開に添付するかを検証する。保存済み budget は turn-3 / 当該 Session のもの。
  // - matching: 公開対象のターンも turn-3 → budget を添付
  // - different-turn: turn-3 は settled 済みで別ターン（interrupted-turn）が中断 → 添付しない
  // - foreign-session: budget の sessionId が別 Session → 添付しない
  // いずれの場合も getBudget() 自体は復元した値を返し、統計本体（totals・出力トークン 30）は
  // 引き継がれ、revision は 3 → 4 に進む。未完了ターン・未完了試行の gap も付く。
  it.each(['matching', 'different-turn', 'foreign-session'] as const)(
    'keeps a cold-restored fallback budget only for its %s owner',
    async (owner) => {
      const state = fixture([3]);
      const savedRef = state.refs[0];
      const saved = JSON.parse(
        state.bytes.get(savedRef.resourceId)!.toString(),
      );
      if (owner === 'foreign-session') saved.budget.sessionId = 'other-session';
      state.bytes.set(savedRef.resourceId, Buffer.from(JSON.stringify(saved)));
      const turnId = owner === 'different-turn' ? 'interrupted-turn' : 'turn-3';
      state.events.splice(
        0,
        state.events.length,
        { kind: 'input.accepted', payload: { turnId: 'turn-3' } },
        {
          kind: 'model.attempt',
          payload: {
            attemptId: 'saved-attempt',
            state: 'output_committed',
            usageRef: savedRef,
          },
        },
        ...(owner === 'different-turn'
          ? [
              { kind: 'turn.settled', payload: { turnId: 'turn-3' } },
              { kind: 'input.accepted', payload: { turnId } },
            ]
          : []),
        {
          kind: 'model.attempt',
          payload: {
            attemptId: 'interrupted-attempt',
            state: 'started',
            usageRef: null,
          },
        },
      );
      await state.diagnostics.restore();
      await state.diagnostics.publishTurnFallback(turnId);
      const fallback = JSON.parse(state.publish.mock.calls[0][1].toString());
      expect(fallback.budget).toEqual(
        owner === 'matching' ? saved.budget : null,
      );
      expect(state.diagnostics.getBudget()).toEqual(saved.budget);
      expect(fallback.statistics.snapshotRevision).toBe(4);
      expect(fallback.statistics.totals).toEqual(saved.statistics.totals);
      expect(fallback.statistics.rawOutputTokensTotal).toBe(30);
      expect(fallback.statistics.coverage.gaps).toEqual([
        'unclosed_turn',
        'unclosed_model_attempt',
      ]);
    },
  );

  // 【補足】リソース読み込みの同時実行数が 8 に制限されること、および最大 revision（17）の
  // スナップショットが採用されることを検証する。revision は [17, 1..16] の 17 件で、最大値を
  // 先頭に置いて「後から読んだ小さい revision で上書きされない」ことも確かめている。
  // 仕組み: read のモックは Promise を保留して pending に積み、テスト側のループが
  // setImmediate でイベントループを 1 周させるたびに溜まった分（= 1 波）をまとめて解決する。
  // 波の大きさが [8, 8, 1] なら 8 件ずつのバッチ処理になっている。maintenance=true では
  // carrier（17 件、重複イベントは 1 回だけ読む）→ スナップショット（17 件）の 2 段なので
  // [8, 8, 1, 8, 8, 1] で計 34 回。解決順を reverse() して完了順に依存しないことも確認する。
  // 公開後の snapshotRevision は 17 + 1 = 18、出力トークンは 17×10 = 170。
  it.each([false, true])(
    'bounds concurrent reads and keeps the highest revision when maintenance=%s',
    async (maintenance) => {
      const state = fixture(
        [17, ...Array.from({ length: 16 }, (_, index) => index + 1)],
        maintenance,
      );
      let inFlight = 0;
      let maxInFlight = 0;
      const pending: Array<() => void> = [];
      state.read.mockImplementation(async (ref) => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await new Promise<void>((resolve) => pending.push(resolve));
        inFlight--;
        return state.bytes.get(ref.resourceId)!;
      });
      let finished = false;
      const restoring = state.diagnostics.restore().finally(() => {
        finished = true;
      });
      const waves: number[] = [];
      while (!finished) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (pending.length) {
          const wave = pending.splice(0);
          waves.push(wave.length);
          wave.reverse().forEach((resolve) => resolve());
        }
      }
      await restoring;
      expect(maxInFlight).toBe(8);
      expect(waves).toEqual(maintenance ? [8, 8, 1, 8, 8, 1] : [8, 8, 1]);
      expect(state.read).toHaveBeenCalledTimes(maintenance ? 34 : 17);
      if (maintenance)
        expect(
          state.read.mock.calls.filter(
            ([ref]) => ref.resourceId === state.carriers[0].resourceId,
          ),
        ).toHaveLength(1);
      expect(state.diagnostics.getBudget()?.promptId).toBe('turn-17');
      expect(uiTelemetryService.getTotalOutputTokens(state.sessionId)).toBe(
        170,
      );
      await state.diagnostics.publish(MANAGED_MODEL_STATISTICS_KINDS.snapshot);
      const saved = JSON.parse(state.publish.mock.calls[0][1].toString());
      expect(saved.statistics.snapshotRevision).toBe(18);
      expect(saved.statistics.rawOutputTokensTotal).toBe(170);
      expect(saved.statistics.coverage.gaps).toEqual([]);
    },
  );

  // 【補足】revision 1..8 を読んだ後、2 回目の波で遅れて届く 9 件目（revision 1 の別リソース）が
  // 壊れている場合、既により高い revision を得ていても復元全体が失敗することを確認する
  // （「古いから無視」ではなく不整合として扱う）:
  // - read: リソース読み込み自体が失敗 → その例外がそのまま伝播
  // - json: 内容が不正な JSON → 'record is not valid JSON.'
  // - revision: 同じ revision 1 なのに内容が異なる → 'Conflicting model statistics revision.'
  // 失敗時は何も公開されない。
  it.each(['read', 'json', 'revision'] as const)(
    'rejects a late older resource with a %s failure after restoring a higher revision',
    async (failure) => {
      const state = fixture([
        ...Array.from({ length: 8 }, (_, index) => index + 1),
        1,
      ]);
      const late = state.refs[8];
      if (failure === 'read')
        state.read.mockImplementation(async (ref) => {
          if (ref.resourceId === late.resourceId)
            throw new Error('Resource unavailable');
          return state.bytes.get(ref.resourceId)!;
        });
      else if (failure === 'json')
        state.bytes.set(late.resourceId, Buffer.from('{'));
      else {
        const body = JSON.parse(state.bytes.get(late.resourceId)!.toString());
        body.statistics.observedAt = 123;
        state.bytes.set(late.resourceId, Buffer.from(JSON.stringify(body)));
      }
      await expect(state.diagnostics.restore()).rejects.toThrow(
        failure === 'read'
          ? 'Resource unavailable'
          : failure === 'json'
            ? 'record is not valid JSON.'
            : 'Conflicting model statistics revision.',
      );
      expect(state.read).toHaveBeenCalledTimes(9);
      expect(state.publish).not.toHaveBeenCalled();
    },
  );
});

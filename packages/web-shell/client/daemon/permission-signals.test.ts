import { describe, expect, it } from 'vitest';
import { derivePermissionSignals } from './permission-signals.js';

// 【補足】このファイルの役割: ./permission-signals.ts の derivePermissionSignals() を検証する。
// この関数は「前回の保留中権限リクエスト集合」「今回の保留集合」「このコントローラーが回答済みの
// 集合」の 3 つから、有効性（currency: [requestId, live]）と決定確定（decisions）を導出する。
// 呼び出し元は ./useDaemonChatController.ts で、結果がツール承認 UI の有効/無効表示に影響する。
// 引数の順は derivePermissionSignals(prevPending, nextPending, answered)。

// 【補足】可変長引数から Set を作る小さなヘルパー（テストを短く書くため）。
const set = (...ids: string[]) => new Set(ids);

describe('derivePermissionSignals', () => {
  // 【補足】前回なし → 今回保留: 新しい承認待ちとして live=true が出ることを確認。
  it('a newly pending request becomes live', () => {
    const signals = derivePermissionSignals(set(), set('r1'), set());
    expect(signals.currency).toEqual([['r1', true]]);
    expect(signals.decisions).toEqual([]);
  });

  // 【補足】前回も今回も保留中なら変化なし。毎レンダーで重複シグナルを出さないことを確認。
  it('a still-pending request emits nothing', () => {
    const signals = derivePermissionSignals(set('r1'), set('r1'), set());
    expect(signals.currency).toEqual([]);
    expect(signals.decisions).toEqual([]);
  });

  it('an answered request that resolves emits an applied decision and stays live', () => {
    const signals = derivePermissionSignals(set('r1'), set(), set('r1'));
    expect(signals.decisions).toEqual([{ requestId: 'r1', applied: true }]);
    // No not-live currency signal: the engine releases the identity on establish.
    // not-live の有効性シグナルは出さない: 決定の確立時にエンジンが識別子を解放するため。
    expect(signals.currency).toEqual([]);
    expect(signals.answered.has('r1')).toBe(false);
  });

  // 【補足】回答していないのに保留から消えた = 別の要求に置き換えられた（superseded）ので live=false。
  it('an unanswered request that resolves is superseded (not live)', () => {
    const signals = derivePermissionSignals(set('r1'), set(), set());
    expect(signals.currency).toEqual([['r1', false]]);
    expect(signals.decisions).toEqual([]);
  });

  it('separates answered from superseded requests in one transition', () => {
    const signals = derivePermissionSignals(
      set('r1', 'r2', 'r3'),
      set('r3', 'r4'),
      set('r1'),
    );
    // r1 answered -> decision; r2 unanswered -> superseded; r4 new -> live.
    // r1 は回答済み → 決定確定、r2 は未回答 → 置き換え（無効）、r4 は新規 → 有効。r3 は保留継続で何も出ない。
    // 【補足】currency の順序は「新規 live を先に、消えたものを後に」という実装のループ順に従う。
    expect(signals.decisions).toEqual([{ requestId: 'r1', applied: true }]);
    expect(signals.currency).toEqual([
      ['r4', true],
      ['r2', false],
    ]);
    expect(signals.answered.has('r1')).toBe(false);
  });

  it('does not re-emit a decision for an answer already consumed', () => {
    // First transition: the answered request resolves, emitting the decision and
    // consuming the answered entry.
    // 1 回目の遷移: 回答済みリクエストが解決され、決定が出て、answered の項目が消費される。
    const first = derivePermissionSignals(set('r1'), set(), set('r1'));
    expect(first.decisions).toEqual([{ requestId: 'r1', applied: true }]);
    expect(first.answered.has('r1')).toBe(false);
    // A later departure of the same id with the consumed (empty) answered set
    // must not re-emit a decision — it is superseded, not answered. A regression
    // that kept the entry in `answered` would re-emit here.
    // 同じ id が後で再び保留から外れても、消費済み（空）の answered 集合では決定を再発行しては
    // ならない — それは回答ではなく置き換えである。`answered` に項目を残してしまう退行
    // （regression）があると、ここで決定が二重に出てしまう。
    const second = derivePermissionSignals(set('r1'), set(), first.answered);
    expect(second.decisions).toEqual([]);
    expect(second.currency).toEqual([['r1', false]]);
  });
});

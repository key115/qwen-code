/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { DaemonGeneratedUiStateWriteResult } from '@qwen-code/sdk/daemon';
import {
  generatedUiCardId,
  ViewStateCoordinator,
  type ViewStateStatus,
  type ViewStateStore,
} from './view-state';

// 【補足】このファイルの役割: ./view-state.ts の ViewStateCoordinator（Generated UI カード 1 枚分の
// 「表示状態」をデーモンへ保存・読込する調整役）と generatedUiCardId() のテスト。
// 保存はリビジョン番号による楽観的排他制御（optimistic concurrency）で行われ、
// 「書き込み中の連続保存はまとめる（coalesce）」「他者が先に更新したら stale で保存停止」
// 「16 KiB 超は送らない」「失敗後は次の変更で再試行」といった状態遷移を、
// 応答のタイミングをテスト側で制御しながら検証する。
// 実運用では components/messages/McpApp.tsx が ViewStateCoordinator を生成する。

// 【補足】形式（gc_ + 16〜64 文字）を満たすテスト用カード ID。
const CARD = 'gc_aaaaaaaaaaaaaaaaaaaaaa';

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Deferred パターン）。
// デーモンへの書き込み応答を「好きなタイミングで成功・失敗させる」ために使う。
// `let resolve!:` の ! は「代入前に使われない」ことをコンパイラに約束する明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// 【補足】テスト用の組み立て一式（harness）。
// - store: ViewStateStore の偽物。get は initial を返し、set は呼ばれるたびに書き込み内容と
//   未解決の応答（deferred）を writes に積む。応答はテスト側が writes[i].reply で後から返す。
// - statuses: コーディネーターが通知した状態（'saving' / 'saved' / 'stale' など）の履歴。
// - saved(i, rev): i 番目の書き込みを revision=rev で成功させ、状態が 'saving' から抜けるまで待つ。
// sessions カウンタで harness ごとに別の sessionId を割り当てる。
let sessions = 0;
function harness(
  initial: { revision: number; value: unknown } = {
    revision: 0,
    value: null,
  },
) {
  const writes: Array<{
    write: { baseRevision: number; value: unknown };
    reply: ReturnType<typeof deferred<DaemonGeneratedUiStateWriteResult>>;
  }> = [];
  const store: ViewStateStore = {
    sessionId: `session-${++sessions}`,
    get: vi.fn(async () => ({ cardId: CARD, ...initial })),
    set: vi.fn((_cardId, write) => {
      const reply = deferred<DaemonGeneratedUiStateWriteResult>();
      writes.push({ write, reply });
      return reply.promise;
    }),
  };
  const statuses: ViewStateStatus[] = [];
  const coordinator = new ViewStateCoordinator(store, CARD, (status) =>
    statuses.push(status),
  );
  const saved = async (index: number, revision: number) => {
    writes[index]!.reply.resolve({ outcome: 'saved', cardId: CARD, revision });
    await vi.waitFor(() => expect(statuses.at(-1)).not.toBe('saving'));
  };
  return { store, writes, statuses, coordinator, saved };
}

describe('Generated UI card id', () => {
  // 【補足】ツール結果の _meta['qwen/generated-ui'].cardId から、形式が正しい ID だけを取り出す。
  // 欠損・短すぎる・接頭辞なし・数値などは undefined になることを確認する。
  it('reads only a well-formed id from the bundled result metadata', () => {
    expect(
      generatedUiCardId({ _meta: { 'qwen/generated-ui': { cardId: CARD } } }),
    ).toBe(CARD);
    for (const cardId of [undefined, 'gc_short', 'card', 7])
      expect(
        generatedUiCardId({ _meta: { 'qwen/generated-ui': { cardId } } }),
      ).toBeUndefined();
    expect(generatedUiCardId({})).toBeUndefined();
  });
});

describe('one card’s saved state', () => {
  // 【補足】load() で現在のリビジョンを知る前は、baseRevision が分からないため保存しない。
  it('saves nothing before the state was read', () => {
    const h = harness();
    h.coordinator.save({ items: [1] });
    expect(h.store.set).not.toHaveBeenCalled();
  });

  // 【補足】保存のまとめ（coalesce）の確認:
  //   1. 読込値と同じ値の save は送らない（変更なし）
  //   2. 最初の変更 [1] は即座に送信（baseRevision=4）
  //   3. 応答待ちの間の [1,2]・[1,2,3] は送らず、最後の値だけを保留する
  //   4. 応答（revision=9）を受けたら、保留中の最新値を baseRevision=9 で送る
  // これにより連打されてもデーモンへの書き込みは最小限になり、リビジョンも正しく追跡される。
  it('sends at once, coalesces while a write is in flight and tracks the revision', async () => {
    const h = harness({ revision: 4, value: { items: [] } });
    await expect(h.coordinator.load()).resolves.toEqual({ items: [] });
    h.coordinator.save({ items: [] });
    expect(h.store.set).not.toHaveBeenCalled();
    h.coordinator.save({ items: [1] });
    h.coordinator.save({ items: [1, 2] });
    h.coordinator.save({ items: [1, 2, 3] });
    expect(h.writes.map(({ write }) => write)).toEqual([
      { baseRevision: 4, value: { items: [1] } },
    ]);
    expect(h.statuses).toEqual(['saving']);
    h.writes[0]!.reply.resolve({ outcome: 'saved', cardId: CARD, revision: 9 });
    await vi.waitFor(() => expect(h.writes).toHaveLength(2));
    expect(h.writes[1]!.write).toEqual({
      baseRevision: 9,
      value: { items: [1, 2, 3] },
    });
    await h.saved(1, 10);
    expect(h.statuses).toEqual(['saving', 'saved']);
  });

  // 【補足】書き込み中に「元の値に戻す」変更をした場合の確認。送信中の 'changed' が保存されると
  // サーバー側は 'changed' になるため、'start' に戻した変更も送らなければならない。
  // 後半は、保留中の値が最終的に保存済みの値（'changed'）と同じなら追加送信しないことを確認する。
  it('sends a change back to the saved value made while a write is in flight', async () => {
    const h = harness({ revision: 1, value: 'start' });
    await h.coordinator.load();
    h.coordinator.save('changed');
    h.coordinator.save('start');
    h.writes[0]!.reply.resolve({ outcome: 'saved', cardId: CARD, revision: 2 });
    await vi.waitFor(() => expect(h.writes).toHaveLength(2));
    expect(h.writes[1]!.write).toEqual({ baseRevision: 2, value: 'start' });
    await h.saved(1, 3);
    h.coordinator.save('changed');
    h.coordinator.save('other');
    h.coordinator.save('changed');
    await h.saved(2, 4);
    expect(h.writes).toHaveLength(3);
  });

  // 【補足】書き込み中に 16 KiB 超の値を保存しようとすると 'too_large' が報告される。
  // その後、値を保存済みの 1 に戻したら（送信なしで）'saved' に戻ることを確認する。
  it('clears a too-large report when the value returns to what is saved', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save(1);
    h.coordinator.save('x'.repeat(16 * 1024));
    await h.saved(0, 1);
    expect(h.statuses.at(-1)).toBe('too_large');
    h.coordinator.save(1);
    expect(h.statuses.at(-1)).toBe('saved');
    expect(h.writes).toHaveLength(1);
  });

  // 【補足】書き込みが 'stale'（他の画面などが先に更新し、baseRevision が古い）で返ったら、
  // 相手の変更を上書きしないよう、以後の保存を止めることを確認する。
  it('stops saving after a stale write', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save(1);
    h.writes[0]!.reply.resolve({
      outcome: 'stale',
      cardId: CARD,
      revision: 3,
      value: 'theirs',
    });
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe('stale'));
    h.coordinator.save(2);
    expect(h.writes).toHaveLength(1);
  });

  // 【補足】上限（16 KiB）を超える値は送信せずに 'too_large' を報告し、次の小さい値は普通に保存できる。
  it('reports a value over 16 KiB without sending it', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save('x'.repeat(16 * 1024));
    expect(h.store.set).not.toHaveBeenCalled();
    expect(h.statuses).toEqual(['too_large']);
    h.coordinator.save(1);
    await h.saved(0, 1);
    expect(h.statuses).toEqual(['too_large', 'saving', 'saved']);
  });

  // 【補足】通信エラー（例: 503）で書き込みが失敗したら 'failed' を報告し、
  // 次の変更時に（リビジョンは進んでいないので baseRevision=0 のまま）再送する。
  it('reports a failed write and retries with the next change', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save(1);
    h.writes[0]!.reply.reject(new Error('503'));
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe('failed'));
    h.coordinator.save(2);
    expect(h.writes[1]!.write).toEqual({ baseRevision: 0, value: 2 });
  });

  // 【補足】captureWrite は、保存を受け付ける時点でセッションの所有者（リース）を確認するフック。
  // それが例外（例: セッションが非アクティブ）を投げたら、save も例外を伝播し、送信せずに 'failed' を報告する。
  // captureWrite を外せば、次の保存は正しい baseRevision=1 で送られることも確認する。
  it('reports a refused save after a previous value was saved', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save(1);
    await h.saved(0, 1);
    h.store.captureWrite = () => {
      throw new Error('inactive');
    };
    expect(() => h.coordinator.save(2)).toThrow('inactive');
    expect(h.writes).toHaveLength(1);
    expect(h.statuses.at(-1)).toBe('failed');

    h.store.captureWrite = undefined;
    h.coordinator.save(2);
    expect(h.writes[1]!.write).toEqual({ baseRevision: 1, value: 2 });
    await h.saved(1, 2);
    expect(h.statuses.at(-1)).toBe('saved');
  });

  // 【補足】保存拒否（'failed'）の後で、先行の書き込みが 'stale' で返った場合でも、
  // 'stale' が優先されて保存停止状態になる（failed の再試行で上書きしない）ことを確認する。
  it('reports that a stale revision stops saving even after a later save refusal', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save(1);
    h.store.captureWrite = () => {
      throw new Error('inactive');
    };
    expect(() => h.coordinator.save(2)).toThrow('inactive');
    h.writes[0]!.reply.resolve({
      outcome: 'stale',
      cardId: CARD,
      revision: 2,
      value: 'theirs',
    });
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe('stale'));
    h.store.captureWrite = undefined;
    h.coordinator.save(3);
    expect(h.writes).toHaveLength(1);
  });

  // 【補足】応答が失われた書き込み（実はサーバーには保存されたかもしれない）の後に元の値へ戻した場合、
  // 「元の値＝保存済み」とみなして 'saved' と誤表示してはいけない。必ず送信して確認し、
  // 実際にサーバーが進んでいれば 'stale' になることを検証する。
  it('does not report a revert as saved after a write loses its response', async () => {
    const h = harness({ revision: 1, value: 'start' });
    await h.coordinator.load();
    h.coordinator.save('changed');
    h.writes[0]!.reply.reject(new Error('Response lost'));
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe('failed'));

    h.coordinator.save('start');
    expect(h.writes[1]!.write).toEqual({ baseRevision: 1, value: 'start' });
    h.writes[1]!.reply.resolve({
      outcome: 'stale',
      cardId: CARD,
      revision: 2,
      value: 'changed',
    });
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe('stale'));
    expect(h.statuses).not.toContain('saved');
  });

  // 【補足】読込に失敗したら 'unavailable' を報告し、リビジョン不明のまま保存はしない。
  // vi.mocked() は既存のモック関数に型を付けて mockRejectedValueOnce 等を呼べるようにするヘルパー。
  it('reports a load failure and then saves nothing', async () => {
    const h = harness();
    vi.mocked(h.store.get).mockRejectedValueOnce(new Error('503'));
    await expect(h.coordinator.load()).rejects.toThrow('503');
    expect(h.statuses).toEqual(['unavailable']);
    h.coordinator.save(1);
    expect(h.store.set).not.toHaveBeenCalled();
  });

  // 【補足】カードが再マウント（例: スクロールで一度消えて再表示）された場合、新しいコーディネーターの
  // load() は、同じカードに対する先行の書き込みがすべて完了するまで get を待つ。
  // そうしないと保存途中の古い値を読んでしまうため。get は 2 回目（書き込み完了後）の結果 2 を返す。
  it('lets a remounted card read only after the earlier writes landed', async () => {
    const h = harness();
    await h.coordinator.load();
    h.coordinator.save(1);
    h.coordinator.save(2);
    const remounted = new ViewStateCoordinator(h.store, CARD, () => {});
    const loading = remounted.load();
    h.writes[0]!.reply.resolve({ outcome: 'saved', cardId: CARD, revision: 1 });
    await vi.waitFor(() => expect(h.writes).toHaveLength(2));
    expect(h.store.get).toHaveBeenCalledTimes(1);
    vi.mocked(h.store.get).mockResolvedValueOnce({
      cardId: CARD,
      revision: 2,
      value: 2,
    });
    await h.saved(1, 2);
    await expect(loading).resolves.toBe(2);
    expect(h.store.get).toHaveBeenCalledTimes(2);
  });

  // 【補足】リセット（clear）は最新のリビジョンを読み直してから null を書き込むので、
  // stale 状態の後でも成功する。clear 開始時点でこのマウントは保存停止扱い（stale）になるため、
  // 成功（true）後の save は送られないことも確認する（成功したカードは instance-store.ts 側で作り直される）。
  it('clears the saved state from a fresh read, even after a stale write', async () => {
    const h = harness({ revision: 2, value: 'mine' });
    await h.coordinator.load();
    h.coordinator.save('newer');
    h.writes[0]!.reply.resolve({
      outcome: 'stale',
      cardId: CARD,
      revision: 5,
      value: 'theirs',
    });
    await vi.waitFor(() => expect(h.statuses.at(-1)).toBe('stale'));
    vi.mocked(h.store.get).mockResolvedValueOnce({
      cardId: CARD,
      revision: 5,
      value: 'theirs',
    });
    const clearing = h.coordinator.clear();
    await vi.waitFor(() => expect(h.writes).toHaveLength(2));
    expect(h.writes[1]!.write).toEqual({ baseRevision: 5, value: null });
    h.writes[1]!.reply.resolve({ outcome: 'saved', cardId: CARD, revision: 6 });
    await expect(clearing).resolves.toBe(true);
    h.coordinator.save('after');
    expect(h.writes).toHaveLength(2);
  });

  // 【補足】clear の書き込みが失敗したら false を返し、'failed' を報告する。
  it('reports a reset whose clear failed', async () => {
    const h = harness({ revision: 2, value: 'mine' });
    const clearing = h.coordinator.clear();
    await vi.waitFor(() => expect(h.writes).toHaveLength(1));
    h.writes[0]!.reply.reject(new Error('503'));
    await expect(clearing).resolves.toBe(false);
    expect(h.statuses.at(-1)).toBe('failed');
  });
});

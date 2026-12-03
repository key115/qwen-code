/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ModAssistantMessageInput } from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { ModRows } from './mod-rows.js';

// 【補足】このファイルの役割: ./mod-rows.ts の ModRows クラスの単体テスト。
// ModRows は transcript（会話履歴）の行を Mod の ui.render フックに描き直させるキュー兼キャッシュで、
// packages/cli/src/services/mod-session.ts の ModSession が保持している。ここでは
//   - 1 行ずつ順番に描画し、他の Mod ディスパッチ（ツール呼び出しフックなど）を長く待たせないこと
//   - 表示されなくなった行の描画を飛ばしつつ、再表示（remount）用に答えをキャッシュすること
//   - invalidate / clear / 描画失敗 / 中断（abort）時の振る舞い
//   - 一度だけ問い合わせるクライアント（ask(): デスクトップ/ACP 向け）への応答
// を検証する。実際の Mod ワーカーは使わず、描画関数（render）をモックに差し替えている。

// 【補足】テスト用の 1 行分の描画入力（ターミナルのアシスタント発言）を作るヘルパー。
// `satisfies` は「型に合っているか検査するが、推論された具体的な型はそのまま保つ」TypeScript 構文
// （Java のキャストと違い値の型を広げない）。
const row = (requestId: string, text = `text ${requestId}`) =>
  ({
    surface: 'terminal',
    component: 'AssistantMessage',
    requestId,
    props: { text, isFirstOfReply: true },
  }) satisfies ModAssistantMessageInput;

// A session's dispatch queue: tasks run one after another, in order.
// セッションのディスパッチキューの模擬。タスクは登録順に 1 つずつ実行される。
// 【補足】Promise チェーン（tail = tail.then(task)）でタスクを直列化している。
// - schedule: ModRows のコンストラクタに渡すスケジューラ（行の描画タスクを積む）。
// - other: 行描画以外のディスパッチ（例: 'tool.call'）を積み、実行順を ran に記録する。
// - settled: チェーンに後から追加されるタスクも含めて消化されるまで、tail を繰り返し待つ。
function queue() {
  let tail = Promise.resolve();
  const ran: string[] = [];
  return {
    ran,
    schedule: (task: () => Promise<void>) => {
      tail = tail.then(task);
    },
    other: (name: string) => {
      tail = tail.then(async () => void ran.push(name));
    },
    settled: async () => {
      for (let i = 0; i < 20; i++) await tail;
    },
  };
}

describe('ModRows', () => {
  // 【補足】3 行を同時に表示しても描画タスクは 1 行ずつしか積まれないため、後から積んだ 'tool.call' は
  // 1 行目の描画完了の直後に実行される（3 行全部を待たされない）ことを確認する。
  // releases は各描画を手動で完了させるための resolve 関数の置き場。
  it('renders one row at a time, so other dispatches wait behind one row', async () => {
    const dispatches = queue();
    const releases: Array<() => void> = [];
    const rows = new ModRows(dispatches.schedule, async (input) => {
      dispatches.ran.push(`row ${input.requestId}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { ...input.props, text: `译 ${input.requestId}` };
    });
    for (const id of ['1', '2', '3']) rows.watch(row(id), () => {});
    dispatches.other('tool.call');
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases[0]!();
    await vi.waitFor(() => expect(dispatches.ran).toContain('tool.call'));
    expect(dispatches.ran.slice(0, 2)).toEqual(['row 1', 'tool.call']);
    for (let i = 1; i < 3; i++) {
      await vi.waitFor(() => expect(releases).toHaveLength(i + 1));
      releases[i]!();
    }
    await dispatches.settled();
    expect(rows.get(row('3'))).toEqual({
      text: '译 3',
      isFirstOfReply: true,
    });
  });

  // 【補足】watch() の戻り値（release）を呼ぶと「もう表示していない」扱いになる。
  // 1. 行 2 は描画前に release されたので描画されない。
  // 2. 行 1 は描画され、release 後も答えがキャッシュに残る（再マウント時に即座に読める）。
  // 3. 同じ入力で再表示しても再描画しないが、テキストが変わった入力は描画し直す。
  it('skips a row no longer shown and keeps answers for a remount', async () => {
    const dispatches = queue();
    const render = vi.fn(async (input: ModAssistantMessageInput) => ({
      ...input.props,
      text: `译 ${input.requestId}`,
    }));
    const rows = new ModRows(dispatches.schedule, async (input) =>
      render(input as ModAssistantMessageInput),
    );
    const heard = vi.fn();
    const releaseFirst = rows.watch(row('1'), heard);
    const release = rows.watch(row('2'), () => {});
    release();
    await dispatches.settled();
    expect(render.mock.calls.map(([input]) => input.requestId)).toEqual(['1']);
    expect(heard).toHaveBeenCalledTimes(1);
    // A remount can read the answer before its subscription runs.
    // 再マウントされた行は、購読（watch）が走る前でも答えを読める。
    releaseFirst();
    expect(rows.get(row('1'))).toEqual({
      text: '译 1',
      isFirstOfReply: true,
    });
    const edited = row('1', 'edited');
    expect(rows.get(edited)).toBeUndefined();
    rows.watch(row('1'), () => {});
    await dispatches.settled();
    expect(render).toHaveBeenCalledTimes(1);
    // A changed input renders again.
    // 入力が変われば再描画する。
    rows.watch(edited, () => {});
    expect(rows.get(edited)).toBeUndefined();
    await dispatches.settled();
    expect(render).toHaveBeenCalledTimes(2);
  });

  // 【補足】先に 'tool.call' が積まれているため行 1 の描画は待たされる。その間に非表示になった行は、
  // 順番が来ても描画しない（無駄な Mod 呼び出しを避ける）。再表示すれば改めて 1 回描画される。
  it('skips a row hidden while waiting behind another dispatch', async () => {
    const dispatches = queue();
    const render = vi.fn(async () => undefined);
    const rows = new ModRows(dispatches.schedule, render);
    dispatches.other('tool.call');
    const release = rows.watch(row('1'), () => {});
    release();
    await dispatches.settled();
    expect(dispatches.ran).toEqual(['tool.call']);
    expect(render).not.toHaveBeenCalled();

    rows.watch(row('1'), () => {});
    await dispatches.settled();
    expect(render).toHaveBeenCalledOnce();
  });

  // 【補足】1,100 行を表示→即 release しても、キューから外れた後にキャッシュが KEPT_ROWS（1,000）件以下に
  // 刈り込まれることを確認する（長いセッションでのメモリ増加を防ぐ）。
  // rows['rows'] はブラケット記法で private フィールドを覗くテスト用の書き方（TS の private は実行時には見える）。
  it('trims the cache once queued rows are skipped', async () => {
    const dispatches = queue();
    const render = vi.fn(async () => undefined);
    const rows = new ModRows(dispatches.schedule, render);
    dispatches.other('tool.call');
    for (let id = 0; id < 1_100; id++) rows.watch(row(String(id)), () => {})();

    await dispatches.settled();
    expect(render).not.toHaveBeenCalled();
    expect(rows['rows'].size).toBeLessThanOrEqual(1_000);
  });

  // 【補足】invalidate()（Mod の再読み込みなどで描画し直しが必要になった時に呼ばれる）の検証。
  // 再描画中は古い答え（round 0）を表示し続け、描画中にもう一度 invalidate されたら完了後にもう 1 回描画する。
  // listener は答えが変わるたび（round 0 → 1 → 2 の 3 回）呼ばれる。
  it('renders shown rows again on invalidate, drawing the old answer meanwhile', async () => {
    const dispatches = queue();
    let round = 0;
    const releases: Array<() => void> = [];
    const rows = new ModRows(dispatches.schedule, async (input) => {
      const answer = { ...input.props, text: `round ${round}` };
      if (round === 1) await new Promise<void>((r) => releases.push(r));
      return answer;
    });
    const heard = vi.fn();
    rows.watch(row('1'), heard);
    await dispatches.settled();
    round = 1;
    rows.invalidate('AssistantMessage');
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    expect(rows.get(row('1'))).toMatchObject({ text: 'round 0' });
    // Asked again while it renders: it renders once more after.
    // 描画中に再要求されたら、終わった後にもう一度描画する。
    round = 2;
    rows.invalidate('AssistantMessage');
    releases[0]!();
    await dispatches.settled();
    expect(rows.get(row('1'))).toMatchObject({ text: 'round 2' });
    expect(heard).toHaveBeenCalledTimes(3);
  });

  // 【補足】clear()（/clear などでセッションが切り替わった時）の検証。前セッションの答えを捨て、
  // 表示中の行の listener に通知して元の表示に戻させる。その後は自動で再描画せず、新しい watch()
  // （新セッションでの購読）を待ってから描画する。古い購読の release が後から来ても新しい行を壊さない。
  it('on clear drops old rows and waits for new subscriptions', async () => {
    const dispatches = queue();
    let session = 'old';
    const render = vi.fn(async (input: ModAssistantMessageInput) => ({
      ...input.props,
      text: `${session} ${input.requestId}`,
    }));
    const rows = new ModRows(dispatches.schedule, async (input) =>
      render(input as ModAssistantMessageInput),
    );
    const heard = vi.fn();
    const releaseOld = rows.watch(row('1'), heard);
    rows.watch(row('2'), () => {})();
    await dispatches.settled();
    expect(render).toHaveBeenCalledTimes(1);
    session = 'new';
    rows.clear();
    expect(rows.get(row('1'))).toBeUndefined();
    await dispatches.settled();
    expect(render).toHaveBeenCalledTimes(1);

    rows.watch(row('1'), heard);
    releaseOld();
    await dispatches.settled();
    expect(rows.get(row('1'))).toMatchObject({ text: 'new 1' });
    expect(render.mock.calls.map(([input]) => input.requestId)).toEqual([
      '1',
      '1',
    ]);
    // Answer, clear, answer.
    // 通知は「答え → clear → 答え」の 3 回。
    expect(heard).toHaveBeenCalledTimes(3);
  });

  // 【補足】ターミナル表示中の行で描画が例外（例: Mod ワーカーが閉じた）になった場合は、元の行のまま
  // 表示し、同じ入力では再試行しない（失敗を何度も繰り返してディスパッチを塞がないため）。
  it('keeps the row as it is when its render fails', async () => {
    const dispatches = queue();
    const render = vi.fn(async () => {
      throw new Error('worker closed');
    });
    const rows = new ModRows(dispatches.schedule, render);
    const release = rows.watch(row('1'), () => {});
    await dispatches.settled();
    expect(rows.get(row('1'))).toBeUndefined();
    release();
    rows.watch(row('1'), () => {});
    await dispatches.settled();
    expect(render).toHaveBeenCalledOnce();
  });

  // 【補足】ask(): 購読し続けず 1 回だけ答えを求めるクライアント（デスクトップアプリ/ACP 経由の要求。
  // mod-session.ts の askRow() から呼ばれる）向け API の検証。
  // 戻り値は { props }（書き換えあり）/ {}（フックが手を付けなかった）/ undefined（失敗・中断・clear）。
  describe('a client that asks once', () => {
    // 【補足】書き換えた行は { props }、フックが undefined を返した行は {} を返し、2 回目はキャッシュから
    // 答える（render は行ごとに 1 回、計 2 回だけ）。
    it('answers a rewrite, then from the cache, and a row its hooks left alone', async () => {
      const dispatches = queue();
      const render = vi.fn(async (input: ModAssistantMessageInput) =>
        input.requestId === '1'
          ? { ...input.props, text: `译 ${input.requestId}` }
          : undefined,
      );
      const rows = new ModRows(dispatches.schedule, async (input) =>
        render(input as ModAssistantMessageInput),
      );
      const signal = new AbortController().signal;
      await expect(rows.ask(row('1'), signal)).resolves.toEqual({
        props: { text: '译 1', isFirstOfReply: true },
      });
      await expect(rows.ask(row('1'), signal)).resolves.toEqual({
        props: { text: '译 1', isFirstOfReply: true },
      });
      await expect(rows.ask(row('2'), signal)).resolves.toEqual({});
      await expect(rows.ask(row('2'), signal)).resolves.toEqual({});
      expect(render).toHaveBeenCalledTimes(2);
    });

    // 【補足】デスクトップ（surface: 'desktop'）の行は、描画失敗時に答えを確定させず stale のまま残す。
    // 1. 初回は 'first' で答える。
    // 2. invalidate 後の再描画が失敗 → 待っていた 2 つのクライアントは両方 undefined で解決する（待ち続けない）。
    // 3. 次の ask で再試行し 'retried' が返る。
    it('settles every client when an invalidated desktop row fails and retries on the next ask', async () => {
      const dispatches = queue();
      const input = { ...row('1'), surface: 'desktop' } as const;
      const render = vi
        .fn(async () => ({ ...input.props, text: 'retried' }))
        .mockResolvedValueOnce({ ...input.props, text: 'first' })
        .mockRejectedValueOnce(new Error('render failed'));
      const rows = new ModRows(dispatches.schedule, render);
      const signal = new AbortController().signal;
      await expect(rows.ask(input, signal)).resolves.toEqual({
        props: { ...input.props, text: 'first' },
      });

      rows.invalidate('AssistantMessage');
      const results = await Promise.all([
        rows.ask(input, signal),
        rows.ask(input, signal),
      ]);
      expect(results).toEqual([undefined, undefined]);
      await dispatches.settled();
      expect(render).toHaveBeenCalledTimes(2);

      await expect(rows.ask(input, signal)).resolves.toEqual({
        props: { ...input.props, text: 'retried' },
      });
      expect(render).toHaveBeenCalledTimes(3);
    });

    // 【補足】同時に来た 2 つの ask は 1 回の描画を共有し、invalidate 後の ask は描画し直す（round が 2 になる）。
    it('asks again for a row invalidated since, and once for two clients', async () => {
      const dispatches = queue();
      let round = 0;
      const render = vi.fn(async (input: ModAssistantMessageInput) => ({
        ...input.props,
        text: `${++round} ${input.requestId}`,
      }));
      const rows = new ModRows(dispatches.schedule, async (input) =>
        render(input as ModAssistantMessageInput),
      );
      const signal = new AbortController().signal;
      const [first, second] = await Promise.all([
        rows.ask(row('1'), signal),
        rows.ask(row('1'), signal),
      ]);
      expect(first).toEqual(second);
      expect(render).toHaveBeenCalledTimes(1);
      rows.invalidate('AssistantMessage');
      await expect(rows.ask(row('1'), signal)).resolves.toEqual({
        props: { text: '2 1', isFirstOfReply: true },
      });
    });

    // 【補足】中断（AbortSignal）と clear の扱い。
    // - 行 2: 行 1 の描画待ちの間に abort → undefined で解決し、その後も描画されない。
    // - 行 1: 描画中に clear → undefined で解決する（描画結果は捨てられる）。
    // - 行 3: 最初から中断済みのシグナル（AbortSignal.abort()）なら即 undefined。
    it('answers none once aborted or cleared, and leaves no row in the queue', async () => {
      const dispatches = queue();
      const releases: Array<() => void> = [];
      const render = vi.fn(async (input: ModAssistantMessageInput) => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return { ...input.props, text: `译 ${input.requestId}` };
      });
      const rows = new ModRows(dispatches.schedule, async (input) =>
        render(input as ModAssistantMessageInput),
      );
      const running = rows.ask(row('1'), new AbortController().signal);
      const aborted = new AbortController();
      const waiting = rows.ask(row('2'), aborted.signal);
      aborted.abort();
      await expect(waiting).resolves.toBeUndefined();
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      rows.clear();
      await expect(running).resolves.toBeUndefined();
      releases[0]!();
      await dispatches.settled();
      // The aborted row was never rendered.
      // 中断された行は一度も描画されていない。
      expect(render.mock.calls.map(([input]) => input.requestId)).toEqual([
        '1',
      ]);
      await expect(
        rows.ask(row('3'), AbortSignal.abort()),
      ).resolves.toBeUndefined();
    });
  });
});

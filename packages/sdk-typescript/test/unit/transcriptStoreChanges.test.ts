/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// デーモンのトランスクリプト（会話履歴の表示用ブロック列）ストア
// createDaemonTranscriptStore / reduceDaemonTranscriptEvents（src/daemon/ui/store.ts）が返す
// 「ブロック変更サマリー（block change summary）」の正しさを検証する。
// サマリーの各フィールド:
//   - source: どのストアが作ったかの識別子（別ストアの値と混同しないため）
//   - revision: ブロック列が変わるたびに +1 される版番号
//   - tailAppendBarrierRevision: 「末尾ブロックへのテキスト追記だけ」ではない変更が最後に起きた revision
//   - tailBlockId: 直近の変更が純粋な末尾追記だった場合、その追記先ブロックの ID
// UI 側はバリアが変わっていなければ「末尾ブロックのテキストを伸ばすだけ」で済む差分描画ができる。
// 逆に、追記以外の変更でバリアを進め忘れると、UI がツール更新などを描画し損ねるため、
// 「迷ったらバリアを進める（無効化する）」ことを多数のケースで確認している。
// 後半は reducer がイミュータブル（不変）な状態更新で、無関係なインデックスを使い回しつつ
// 共有オブジェクトを書き換えないことを確認する。
import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  createDaemonTranscriptStore,
  reduceDaemonTranscriptEvents,
  type DaemonTranscriptStore,
} from '../../src/daemon/index.js';

// 【補足】getBlockChangeSummary はオプショナルメソッド（`?.()` で呼ぶ）なので、
// 無ければテストを失敗させ、以降は非 undefined として扱えるようにするヘルパー。
function requireSummary(store: DaemonTranscriptStore) {
  const summary = store.getBlockChangeSummary?.();
  if (!summary) throw new Error('block change summary unavailable');
  return summary;
}

describe('daemon transcript store block change summary', () => {
  // 【補足】アシスタント本文/思考（thought）のストリーミング差分が同じブロックへ連続追記される間は、
  // revision だけが進み、バリアは据え置き・tailBlockId はアクティブなブロックを指すことを確認する。
  // 別ストアとは source が異なることも確認する。
  it.each(['assistant', 'thought'] as const)(
    'keeps the barrier stable across consecutive %s tail appends',
    (kind) => {
      const store = createDaemonTranscriptStore();
      const otherStore = createDaemonTranscriptStore();
      const type = `${kind}.text.delta` as const;
      store.dispatch({ type, text: 'one' });
      const initial = requireSummary(store);
      const blockId =
        kind === 'assistant'
          ? store.getSnapshot().activeAssistantBlockId
          : store.getSnapshot().activeThoughtBlockId;

      expect(initial.source).not.toBe(requireSummary(otherStore).source);
      store.dispatch({ type, text: ' two' });
      store.dispatch({ type, text: ' three' });

      const summary = requireSummary(store);
      expect(summary.source).toBe(initial.source);
      expect(summary).toEqual({
        source: initial.source,
        revision: initial.revision + 2,
        tailAppendBarrierRevision: initial.tailAppendBarrierRevision,
        tailBlockId: blockId,
      });
    },
  );

  // 【補足】ローカルでユーザー発言を追加すると新しいブロックが増えるので、末尾追記ではない。
  // バリアが現在の revision まで進み、tailBlockId が消えることを確認する。
  it('invalidates a tail append after a local user message', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch({ type: 'assistant.text.delta', text: 'one' });
    const before = requireSummary(store);

    store.appendLocalUserMessage('next');

    const summary = requireSummary(store);
    expect(summary.revision).toBe(before.revision + 1);
    expect(summary.tailAppendBarrierRevision).toBe(summary.revision);
    expect(summary.tailBlockId).toBeUndefined();
  });

  // 【補足】ストリーミング中ブロックの後ろに Mod のログ行（source: 'mod_log' の status）が挟まっても、
  // その後の差分は「末尾追記」として扱える（ログ行は変化しないので）ことを確認する。
  // ただし mod_log 以外の通常ステータスが入った後の追記は、バリアを進める。
  it.each(['assistant', 'thought'] as const)(
    'updates streaming %s behind Mod log lines without setting another barrier',
    (kind) => {
      const store = createDaemonTranscriptStore();
      const type = `${kind}.text.delta` as const;
      store.dispatch({ type, text: 'one' });
      const initial = requireSummary(store);
      store.dispatch({
        type: 'status',
        source: 'mod_log',
        text: '[Mod translator] finished',
        clearActiveText: false,
      });
      const withLog = requireSummary(store);
      expect(withLog.tailAppendBarrierRevision).toBe(initial.revision + 1);
      const [text, log] = store.getSnapshot().blocks;

      store.dispatch({ type, text: ' two' });
      store.dispatch({ type, text: ' three' });
      const [nextText, nextLog] = store.getSnapshot().blocks;
      expect(nextLog).toBe(log);
      expect(nextText).toMatchObject({ text: 'one two three' });
      expect(requireSummary(store)).toEqual({
        source: withLog.source,
        revision: withLog.revision + 2,
        tailAppendBarrierRevision: withLog.tailAppendBarrierRevision,
        tailBlockId: text?.id,
      });

      store.dispatch({
        type: 'status',
        text: 'Other status',
        clearActiveText: false,
      });
      store.dispatch({ type, text: ' four' });
      const summary = requireSummary(store);
      expect(summary.tailAppendBarrierRevision).toBe(summary.revision);
      expect(summary.tailBlockId).toBeUndefined();
    },
  );

  // 【補足】ツール呼び出しの更新（tool.update）や reset() は末尾追記ではないので、
  // バリアが進むことを確認する。
  it('advances the barrier for non-tail mutations and resets', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch({ type: 'assistant.text.delta', text: 'one' });
    store.dispatch({ type: 'assistant.text.delta', text: ' two' });
    const tailAppend = requireSummary(store);

    store.dispatch({
      type: 'tool.update',
      toolCallId: 'call-1',
      toolName: 'read_file',
      status: 'running',
    });
    const toolUpdate = requireSummary(store);
    expect(toolUpdate.revision).toBe(tailAppend.revision + 1);
    expect(toolUpdate.tailAppendBarrierRevision).toBe(toolUpdate.revision);
    expect(toolUpdate.tailBlockId).toBeUndefined();

    store.reset();
    const reset = requireSummary(store);
    expect(reset.revision).toBe(toolUpdate.revision + 1);
    expect(reset.tailAppendBarrierRevision).toBe(reset.revision);
  });

  // 【補足】テキスト差分とツール更新を 1 回の dispatch にまとめて送った場合、
  // テキスト追記として扱うとツール更新が UI から隠れてしまうので、全体を無効化（バリア更新）する。
  it('invalidates a mixed batch instead of hiding a tool update', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch({ type: 'assistant.text.delta', text: 'one' });
    store.dispatch([
      { type: 'assistant.text.delta', text: ' two' },
      {
        type: 'tool.update',
        toolCallId: 'call-1',
        toolName: 'read_file',
        status: 'running',
      },
    ]);

    const summary = requireSummary(store);
    expect(summary.tailAppendBarrierRevision).toBe(summary.revision);
    expect(summary.tailBlockId).toBeUndefined();
  });

  // 【補足】ブロックのテキストには上限があり（ここでは 100,000 文字で到達）、それ以上は差分を
  // そのまま追記できない（切り詰め等が起きる）。そのため「純粋な追記」とみなさずバリアを進める。
  it('invalidates when bounded text can no longer append the full delta', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'assistant.text.delta',
      text: 'x'.repeat(100_000),
    });
    const before = requireSummary(store);

    store.dispatch({ type: 'assistant.text.delta', text: 'y' });

    const summary = requireSummary(store);
    expect(summary.revision).toBe(before.revision + 1);
    expect(summary.tailAppendBarrierRevision).toBe(summary.revision);
    expect(summary.tailBlockId).toBeUndefined();
  });

  // 【補足】テキスト差分に meta（ここではバックグラウンド通知由来）が付いてブロックの属性が変わる場合も、
  // テキスト追記だけではないのでバリアを進める。
  it('invalidates when a text delta also changes projection metadata', () => {
    const store = createDaemonTranscriptStore();
    store.dispatch({ type: 'assistant.text.delta', text: 'one' });
    const before = requireSummary(store);

    store.dispatch({
      type: 'assistant.text.delta',
      text: ' two',
      meta: { source: 'background_notification' },
    });

    const summary = requireSummary(store);
    expect(summary.revision).toBe(before.revision + 1);
    expect(summary.tailAppendBarrierRevision).toBe(summary.revision);
    expect(summary.tailBlockId).toBeUndefined();
  });

  // 【補足】トップレベルのテキスト差分では blocks 配列は新しくなるが、無関係な補助インデックス
  // （toolCallId→ブロック、親ツール→アクティブブロック、権限要求→ブロック、ツール進捗など）は
  // 同じオブジェクト参照を使い回す（toBe で参照同一性を確認）ことを検証する。
  // 無駄なコピーを避けて性能を保ちつつ、内容が変わらず Object.freeze 済み（不変）であることも確認する。
  // sideIndexContents は比較用に事前に取った内容のコピー。
  it.each(['assistant', 'thought'] as const)(
    'reuses unrelated indexes for top-level %s deltas',
    (kind) => {
      const initial = reduceDaemonTranscriptEvents(
        createDaemonTranscriptState(),
        [
          {
            type: 'tool.update',
            toolCallId: 'call-1',
            toolName: 'read_file',
            status: 'completed',
          },
          {
            type: 'thought.text.delta',
            text: 'nested',
            parentToolCallId: 'parent-1',
          },
          { type: `${kind}.text.delta`, text: 'one' },
        ],
      );
      const before = {
        ...initial,
        toolProgress: { 'call-1': { ratio: 0.5 } },
      };
      const progress = before.toolProgress['call-1'];
      const sideIndexContents = {
        toolBlockByCallId: { ...before.toolBlockByCallId },
        activeAssistantBlockByParent: {
          ...before.activeAssistantBlockByParent,
        },
        activeThoughtBlockByParent: { ...before.activeThoughtBlockByParent },
        trimmedToolNotificationByCallId: {
          ...before.trimmedToolNotificationByCallId,
        },
        permissionBlockByRequestId: { ...before.permissionBlockByRequestId },
        toolProgress: { 'call-1': { ...progress } },
      };

      const after = reduceDaemonTranscriptEvents(before, [
        { type: `${kind}.text.delta`, text: ' two' },
      ]);

      expect(after.blocks).not.toBe(before.blocks);
      expect(after.toolBlockByCallId).toBe(before.toolBlockByCallId);
      expect(after.activeAssistantBlockByParent).toBe(
        before.activeAssistantBlockByParent,
      );
      expect(after.activeThoughtBlockByParent).toBe(
        before.activeThoughtBlockByParent,
      );
      expect(after.trimmedToolNotificationByCallId).toBe(
        before.trimmedToolNotificationByCallId,
      );
      expect(after.permissionBlockByRequestId).toBe(
        before.permissionBlockByRequestId,
      );
      expect(after.toolProgress).toBe(before.toolProgress);
      expect(after.toolProgress['call-1']).toBe(progress);
      for (const key of Object.keys(sideIndexContents) as Array<
        keyof typeof sideIndexContents
      >) {
        expect(after[key]).toEqual(sideIndexContents[key]);
        expect(Object.isFrozen(after[key])).toBe(true);
      }
      expect(Object.isFrozen(after.toolProgress['call-1'])).toBe(true);
    },
  );

  // 【補足】maxBlocks の上書き指定でブロックが切り詰められる場合は、インデックスも作り直す必要がある。
  // その際に元の状態（before）のインデックスを書き換えず、新しいオブジェクトを作ることを確認する
  // （イミュータブル更新が守られないと、過去の状態を参照している UI が壊れる）。
  it('does not share side indexes when a reducer maxBlocks override trims', () => {
    const before = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxBlocks: 10 }),
      [
        {
          type: 'tool.update',
          toolCallId: 'call-1',
          toolName: 'read_file',
          status: 'completed',
        },
      ],
    );
    const beforeToolBlockId = before.toolBlockByCallId['call-1'];

    const after = reduceDaemonTranscriptEvents(
      before,
      [{ type: 'thought.text.delta', text: 'one' }],
      { maxBlocks: 1 },
    );

    expect(after.blocks).toHaveLength(1);
    expect(after.toolBlockByCallId).not.toBe(before.toolBlockByCallId);
    expect(before.toolBlockByCallId['call-1']).toBe(beforeToolBlockId);
  });

  // 【補足】保持バイト数の上限（maxRetainedBytes）による切り詰めでも同様に、
  // 共有されていたインデックスを破壊的に変更しないことを確認する。
  it('does not mutate shared side indexes when byte trimming starts', () => {
    const before = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ maxBlocks: 10 }),
      [
        {
          type: 'tool.update',
          toolCallId: 'call-1',
          toolName: 'read_file',
          status: 'completed',
        },
        { type: 'thought.text.delta', text: 'one' },
      ],
    );
    const beforeToolBlockId = before.toolBlockByCallId['call-1'];

    const after = reduceDaemonTranscriptEvents(
      before,
      [{ type: 'thought.text.delta', text: 'x'.repeat(1_000) }],
      { maxRetainedBytes: before.retainedBytes + 1 },
    );

    expect(after.blocks).toHaveLength(1);
    expect(after.toolBlockByCallId).not.toBe(before.toolBlockByCallId);
    expect(before.toolBlockByCallId['call-1']).toBe(beforeToolBlockId);
  });
});

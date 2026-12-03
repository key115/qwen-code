// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { useContextCompressionReconcile } from './useContextCompressionReconcile';

// 【補足】このファイルの役割: useContextCompressionReconcile.ts のテスト。
// このフックは、会話のトランスクリプト（ブロック列）に「コンテキスト圧縮（/compress）
// 完了」ブロックが現れたら、daemon の getContextUsage() を呼んで入力欄のトークン数
// カウンターを最新化する。テストでは getContextUsage をモック（vi.fn）にして、
// 「何回・どの引数で呼ばれたか」だけで判定の正しさを検証する。
// 主な検証観点:
// - ライブ中に届いた圧縮 / 接続（attach）直後のリプレイ末尾の圧縮 → 読み直す
// - 圧縮の後に使用量付きの通常ラウンドがある → カウンターは既に最新なので読まない
// - リプレイ中（live=false）は読まずに、ライブになってから読む
// - 同じブロックの再描画や進行中（progress）フレームでは読まない

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】Props はフックの第 1 引数の型（Parameters<typeof f>[0] で関数の引数型を取り出す
// TypeScript のユーティリティ型）。RenderProps は、getContextUsage をテスト側で必ず
// 差し込み、currentModel / contextWindow は省略可能（既定値あり）にした描画用の型。
type Props = Parameters<typeof useContextCompressionReconcile>[0];
type RenderProps = Omit<
  Props,
  'getContextUsage' | 'currentModel' | 'contextWindow'
> &
  Partial<Pick<Props, 'currentModel' | 'contextWindow'>>;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    const mounted = root;
    act(() => mounted.unmount());
  }
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

// 【補足】contextCompression メタ付きの assistant ブロック（/compress の結果表示）を作る。
// `as DaemonTranscriptBlock` は不足フィールドを許容させるための型アサーション。
function block(
  id: string,
  contextCompression: Record<string, unknown>,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text: 'Context compressed.',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    meta: { source: 'slash_command', contextCompression },
  } as DaemonTranscriptBlock;
}

// 【補足】parentToolCallId を渡すとサブエージェント（ツール呼び出しから起動された子エージェント）
// 由来のブロックになる。
/** An assistant round that reported usage — what a session's counters seed from. （使用量を報告した assistant ラウンド。セッションのカウンター初期値はここから取られる） */
function usageBlock(
  id: string,
  parentToolCallId?: string,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text: 'Round output.',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    usage: { inputTokens: 1000, outputTokens: 10 },
    ...(parentToolCallId ? { parentToolCallId } : {}),
  } as DaemonTranscriptBlock;
}

// 【補足】圧縮完了（phase: 'done'）を表すメタ。200 トークン → 100 トークンに圧縮した想定。
const DONE = {
  phase: 'done',
  originalTokenCount: 200,
  newTokenCount: 100,
  originalTokenCountIsEstimated: false,
  newTokenCountIsEstimated: false,
};

describe('useContextCompressionReconcile', () => {
  // 【補足】Probe を描画し、モックの getContextUsage と、props を変えて再描画する
  // render 関数を返す。h.render(...) は「トランスクリプトが更新された」状況の再現に使う。
  function mount(initial: RenderProps) {
    const getContextUsage = vi.fn().mockResolvedValue({});
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = (props: RenderProps) => {
      const mountedRoot = root!;
      act(() => {
        mountedRoot.render(
          <Probe
            currentModel="test-model"
            contextWindow={31_250}
            {...props}
            getContextUsage={getContextUsage as Props['getContextUsage']}
          />,
        );
      });
    };
    render(initial);
    return { getContextUsage, render };
  }

  function Probe(props: Props) {
    useContextCompressionReconcile(props);
    return null;
  }

  // 【補足】ライブ中に圧縮ブロックが追加されたら 1 回、silent（通知なし）かつ
  // syncCounters（カウンターへ反映）指定で読み直すこと。
  it('reconciles for a compression that arrives after the session is live', () => {
    const h = mount({ blocks: [], sessionId: 's1', live: true });

    h.render({ blocks: [block('c1', DONE)], sessionId: 's1', live: true });

    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
    expect(h.getContextUsage).toHaveBeenCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
  });

  it('reconciles an attach whose transcript ends on a compression', () => {
    // The counters a session seeds from its replay are the last usage frame in
    // it, and a compression emits none — so this attach opens describing the
    // context the compression replaced.
    //
    // 日本語
    // セッションがリプレイから初期化するカウンターは、その中の最後の使用量フレームで
    // あり、圧縮は使用量フレームを送らない。そのため、この接続（attach）は圧縮前の
    // コンテキストを表した状態で始まってしまう（だから読み直しが必要）。
    const h = mount({
      blocks: [block('c1', DONE)],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<Pick<Props, 'currentModel' | 'contextWindow'>>]>([
    ['the model', { currentModel: 'other-model' }],
    ['the context window', { contextWindow: 62_500 }],
  ])(
    'reads again when %s settles after the session is live',
    (_label, settled) => {
      // `syncCounters` refuses the write when either moved while the read was in
      // flight, and an attach resolves both after the session is already live —
      // so the read that raced that resolution is not the last word.
      //
      // 日本語
      // `syncCounters` は、読み込み中にモデルかコンテキストウィンドウのどちらかが
      // 変わると書き込みを拒否する。接続（attach）はセッションがライブになった後で
      // その 2 つを確定させるので、その確定と競合した読み込みを最終結果とみなしてはいけない。
      // 【補足】it.each で「モデルが変わる」「コンテキストウィンドウが変わる」の 2 パターンを
      // 同じ本体で検証する。%s には各行の 1 要素目（ラベル）が入る。
      const h = mount({
        blocks: [block('c1', DONE)],
        sessionId: 's1',
        live: true,
      });

      expect(h.getContextUsage).toHaveBeenCalledTimes(1);

      h.render({
        blocks: [block('c1', DONE)],
        sessionId: 's1',
        live: true,
        ...settled,
      });

      expect(h.getContextUsage).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】圧縮の後に使用量付きの通常ラウンドがあれば、カウンターは既に最新なので読まない。
  it('leaves an attach whose compression a later round already reported', () => {
    const h = mount({
      blocks: [block('c1', DONE), usageBlock('round-1')],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).not.toHaveBeenCalled();
  });

  it('counts only main-session usage, as the seed does', () => {
    // getReplayTokenUsage skips sub-agent usage, so a sub-agent round after the
    // compression cannot leave the seeded counters current.
    // getReplayTokenUsage はサブエージェントの使用量を除外するので、圧縮後に
    // サブエージェントのラウンドがあっても、初期化されたカウンターは最新にならない
    // （だから読み直しが必要）。
    const h = mount({
      blocks: [block('c1', DONE), usageBlock('subagent-1', 'task-1')],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
  });

  it('defers a compression that landed while the transcript was catching up', () => {
    // The write is refused while catching up, so the read has to wait for it to
    // end rather than be issued and dropped.
    // 追いつき中（catching up）は書き込みが拒否されるので、読み込みを発行して捨てられる
    // のではなく、追いつきが終わるまで待たなければならない。
    // 【補足】手順: live=false で圧縮到着 → 呼ばれない → live=true で 1 回 →
    // 新しい圧縮 c2 が追加されて 2 回目。
    const h = mount({ blocks: [], sessionId: 's1', live: false });

    h.render({ blocks: [block('c1', DONE)], sessionId: 's1', live: false });
    expect(h.getContextUsage).not.toHaveBeenCalled();

    h.render({ blocks: [block('c1', DONE)], sessionId: 's1', live: true });
    expect(h.getContextUsage).toHaveBeenCalledTimes(1);

    h.render({
      blocks: [block('c1', DONE), block('c2', DONE)],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).toHaveBeenCalledTimes(2);
  });

  // 【補足】圧縮途中（phase: 'progress'）は結果が出ていないので読まない。
  it('ignores the transient progress frame', () => {
    const h = mount({ blocks: [], sessionId: 's1', live: true });

    h.render({
      blocks: [block('c1', { phase: 'progress' })],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).not.toHaveBeenCalled();
  });

  // 【補足】同じ ID の圧縮ブロックが別オブジェクトとして再描画されても、ID で
  // 処理済みを判定しているので 2 回目は読まない。
  it('does not double-read when the same block re-renders', () => {
    const h = mount({ blocks: [], sessionId: 's1', live: true });

    h.render({ blocks: [block('c1', DONE)], sessionId: 's1', live: true });
    h.render({
      blocks: [block('c1', { ...DONE })],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
  });

  it('settles each session on its own transcript', () => {
    const h = mount({
      blocks: [block('c1', DONE)],
      sessionId: 's1',
      live: true,
    });

    expect(h.getContextUsage).toHaveBeenCalledTimes(1);

    // The next session's transcript already accounts for its own compression:
    // its attach check has to establish that rather than inherit s1's state.
    // 次のセッション（s2）のトランスクリプトは自身の圧縮を既に反映している。
    // s2 の接続時チェックは s1 の状態を引き継がず、自分で判断しなければならない。
    h.render({
      blocks: [block('c2', DONE), usageBlock('round-2')],
      sessionId: 's2',
      live: true,
    });

    expect(h.getContextUsage).toHaveBeenCalledTimes(1);
  });
});

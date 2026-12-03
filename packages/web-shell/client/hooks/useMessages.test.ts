// @vitest-environment jsdom

import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  createDaemonTranscriptStore,
  DaemonHttpError,
  normalizeDaemonEvent,
  type DaemonStatusTranscriptBlock,
  type DaemonTranscriptBlock,
  type DaemonTranscriptBlockChangeSummary,
} from '@qwen-code/sdk/daemon';
import {
  type BackgroundAgentResolution,
  getBackgroundAgentNotificationKey,
  getPendingBackgroundAgentKey,
  projectStreamingTailMessages,
  reconcileBackgroundAgentResolutions,
  transcriptBlocksToLocalizedMessages,
  useMessagesFromBlocks,
} from './useMessages';
import type { Message } from '../adapters/types';
import { getTranslator } from '../i18n';

// 【補足】このファイルの役割: client/hooks/useMessages.ts の単体テスト。
// useMessages.ts は daemon から届くトランスクリプトブロック（DaemonTranscriptBlock、会話履歴の
// 1 要素）を画面表示用の Message 列に変換（射影 / projection）し、さらにバックグラウンドで動く
// サブエージェントの状態を daemon に問い合わせて補正（reconciliation）する。
// テストは大きく 2 グループ:
//   1) describe('transcriptBlocksToLocalizedMessages'): 翻訳ラベル・ループ停止理由の文言・
//      ストリーミング中の末尾だけを更新する高速経路（projectStreamingTailMessages）の正しさと性能
//   2) describe('background agent task reconciliation'): 実行中表示のバックグラウンドエージェントの
//      終了確認、指数バックオフ（3s→6s→…→60s）、404 の猶予（grace）、エラー予算（最大 8 ラウンド）、
//      権限承認待ち中の除外、セッション切替・再接続時の古い応答の破棄
// 呼び出し元: App.tsx / ChatPane.tsx / SubagentDetail.tsx / useDaemonChatController.ts。

// 【補足】vi.hoisted() は vi.mock より前に評価されるモック状態の置き場（vi.mock のファクトリは
// モジュール読み込み時に実行されるため、通常の const は参照できない）。
// blocks: useTranscriptBlocks() が返すブロック列、connection: 接続状態、
// client.resolveSubagentSession: バックグラウンドエージェントの状態を daemon に問い合わせる API のモック。

const hookState = vi.hoisted(() => {
  const resolveSubagentSession = vi.fn();
  return {
    blocks: [] as DaemonTranscriptBlock[],
    connection: {
      sessionId: 'session-1',
      status: 'connected',
      loadingTranscript: false,
      catchingUp: false,
    },
    client: { resolveSubagentSession },
    resolveSubagentSession,
  };
});

// 【補足】全体射影（transcriptBlocksToDaemonMessages）が何回呼ばれたかを数えるためのスパイ。
// 「ストリーミング中は全体を再射影しない」という性能上の約束を、呼び出し回数で検証する。
const adapterSpies = vi.hoisted(() => ({ project: vi.fn() }));

// 【補足】importOriginal で本物のモジュールを読み込み、変換関数だけを「呼び出しを記録してから
// 本物を呼ぶ」ラッパーに差し替える（部分モック）。変換結果は本物のまま保たれる。

vi.mock('../adapters/transcriptToMessages', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../adapters/transcriptToMessages')>();
  return {
    ...actual,
    transcriptBlocksToDaemonMessages: (
      ...args: Parameters<typeof actual.transcriptBlocksToDaemonMessages>
    ) => {
      adapterSpies.project();
      return actual.transcriptBlocksToDaemonMessages(...args);
    },
  };
});

// 【補足】daemon-react-sdk のフックを hookState に差し替え、本物の daemon 接続なしで動かす。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => hookState.connection,
  useTranscriptBlocks: () => hookState.blocks,
  useWorkspace: () => ({ client: hookState.client }),
}));

// 【補足】テスト用ブロック生成ヘルパー。Omit<T, K> は型 T からプロパティ K を除いた型で、
// 時刻系の必須フィールド（clientReceivedAt 等）をここで固定値 1 として補う。
function baseBlock(
  block: Omit<
    DaemonTranscriptBlock,
    'clientReceivedAt' | 'createdAt' | 'updatedAt'
  >,
): DaemonTranscriptBlock {
  return {
    ...block,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  } as DaemonTranscriptBlock;
}

describe('transcriptBlocksToLocalizedMessages', () => {
  // 【補足】外部から渡されたブロック（キャンセル・ブランチ作成・ストリーム中断・ループ検出）にも、
  // ブロック内の英語テキストではなく翻訳関数 t のラベルが使われることを検証する。
  // t のモックは「キー名に localized: を付ける / name 変数があれば key:name」を返すので、
  // どの翻訳キーが選ばれたかが出力文字列から分かる。
  it('uses the same localized labels for externally supplied blocks', () => {
    const t = (key: string, vars?: Record<string, string | number>) =>
      vars?.name ? `${key}:${vars.name}` : `localized:${key}`;
    const blocks: DaemonTranscriptBlock[] = [
      baseBlock({ id: 'cancelled', kind: 'prompt_cancelled' }),
      baseBlock({
        id: 'branch',
        kind: 'status',
        text: 'legacy branch text',
        source: 'session_branched',
        data: { displayName: 'review' },
      } as Omit<
        DaemonStatusTranscriptBlock,
        'clientReceivedAt' | 'createdAt' | 'updatedAt'
      >),
      baseBlock({
        id: 'interrupted',
        kind: 'error',
        text: 'terminated',
        errorKind: 'model_stream_interrupted',
      } as Omit<
        DaemonStatusTranscriptBlock,
        'clientReceivedAt' | 'createdAt' | 'updatedAt'
      >),
      baseBlock({
        id: 'loop',
        kind: 'error',
        text: 'internal fallback',
        errorKind: 'loop_detected',
      } as Omit<
        DaemonStatusTranscriptBlock,
        'clientReceivedAt' | 'createdAt' | 'updatedAt'
      >),
    ];

    expect(transcriptBlocksToLocalizedMessages(blocks, t)).toMatchObject([
      { content: 'localized:request.cancelled' },
      { content: 'branch.success:review' },
      { content: 'localized:error.modelStreamInterrupted' },
      { content: 'localized:error.loopDetected' },
    ]);
  });

  // 【補足】ループ検出（loop_detected）のエラーブロックを作るヘルパーと、それを実際の翻訳
  // （getTranslator で英語/中国語）で文言化して返すヘルパー。loop はループ停止の原因情報。
  const loopBlock = (loop?: DaemonStatusTranscriptBlock['loop']) =>
    baseBlock({
      id: 'loop',
      kind: 'error',
      text: 'internal fallback',
      errorKind: 'loop_detected',
      ...(loop ? { loop } : {}),
    } as Omit<
      DaemonStatusTranscriptBlock,
      'clientReceivedAt' | 'createdAt' | 'updatedAt'
    >);
  const loopText = (
    loop: DaemonStatusTranscriptBlock['loop'],
    language: 'en' | 'zh-CN' = 'en',
  ) =>
    transcriptBlocksToLocalizedMessages(
      [loopBlock(loop)],
      getTranslator(language),
    )[0]?.content;

  // 【補足】daemon が報告したループ停止の原因（1 ターンのツール呼び出し上限
  // model.maxToolCallsPerTurn 到達、プロバイダーによる重複 ID のツール呼び出し）を具体的な文言で
  // 表示することを検証する。中国語（zh-CN）訳も同じ情報（上限値 100）を含むことを確認する。
  it('names the cause of a loop stop the daemon reports', () => {
    expect(
      loopText({
        loopType: 'turn_tool_call_cap',
        loopReason: 'explicit_cap',
        toolCallCount: 4,
        toolCallLimit: 3,
      }),
    ).toBe(
      'This turn reached the limit of 3 tool calls set by model.maxToolCallsPerTurn, so it was stopped. Your session is still open—raise the limit in your settings, or send a new instruction to continue.',
    );
    expect(
      loopText(
        {
          loopType: 'turn_tool_call_cap',
          loopReason: 'explicit_cap',
          toolCallCount: 101,
          toolCallLimit: 100,
        },
        'zh-CN',
      ),
    ).toBe(
      '本轮工具调用达到了 model.maxToolCallsPerTurn 设定的上限（100 次），因此系统停止了本轮操作。会话并未结束，你可以在设置中调高上限，或发送新的指令继续。',
    );
    expect(
      loopText({
        loopType: 'global_tool_call_duplicate',
        loopReason: 'provider_duplicate_id',
      }),
    ).toContain('The model service sent a tool call that had already run');
  });

  // 【補足】原因情報が欠けている、または未知・廃止済みの原因の場合は、汎用のループ検出文言に
  // フォールバックすることを検証する（不正確な原因を表示しないため）。
  it('keeps the generic loop text when the cause is missing or unknown', () => {
    const generic = getTranslator('en')('error.loopDetected');
    expect(loopText(undefined)).toBe(generic);
    // A cap stop without its limit, a shared type without a reason, and a
    // detector the daemon does not run all fall back.
    // 上限値のない上限停止、理由のない共通タイプ、daemon が実行していない検出器は、いずれも汎用文言に戻る。
    expect(
      loopText({ loopType: 'turn_tool_call_cap', loopReason: 'explicit_cap' }),
    ).toBe(generic);
    expect(loopText({ loopType: 'global_tool_call_duplicate' })).toBe(generic);
    expect(loopText({ loopType: 'consecutive_identical_tool_calls' })).toBe(
      generic,
    );
    // Causes an older session recorded before those detectors were removed.
    // それらの検出器が削除される前の古いセッションに記録されていた原因。
    for (const loop of [
      {
        loopType: 'turn_tool_call_cap',
        loopReason: 'backstop',
        toolCallLimit: 1000,
      },
      {
        loopType: 'turn_tool_call_cap',
        loopReason: 'stuck_repetition',
        toolCallLimit: 100,
      },
      { loopType: 'global_tool_call_duplicate', loopReason: 'repeated_call' },
      { loopType: 'invalid_tool_params_stagnation' },
      { loopType: 'repeated_tool_execution_failure' },
    ]) {
      expect(loopText(loop)).toBe(generic);
    }
  });

  // 【補足】古い daemon がライブで送ってくる turn_error（backstop = 安全装置による停止）イベントを
  // 本物のトランスクリプトストア（createDaemonTranscriptStore）に流し、ブロックには loop 情報が
  // 保存されるが、表示は汎用文言になることを検証する。
  it('shows generic text for a live backstop from an older daemon', () => {
    const loop = {
      loopType: 'turn_tool_call_cap',
      loopReason: 'backstop',
      toolCallCount: 1001,
      toolCallLimit: 1000,
    };
    const store = createDaemonTranscriptStore();
    store.dispatch(
      normalizeDaemonEvent({
        v: 1,
        type: 'turn_error',
        data: {
          sessionId: 'session-1',
          message: 'Tool-call loop protection stopped this turn.',
          errorKind: 'loop_detected',
          ...loop,
        },
      }),
    );

    const { blocks } = store.getSnapshot();
    const t = getTranslator('en');
    expect(blocks).toMatchObject([{ kind: 'error', loop }]);
    expect(transcriptBlocksToLocalizedMessages(blocks, t)).toMatchObject([
      { content: t('error.loopDetected') },
    ]);
  });

  // 【補足】ストリーミング中の末尾ブロック（assistant=応答本文 / thought=思考過程）のテキストが伸びる
  // だけの更新では、全体射影（adapterSpies.project）を呼ばずに末尾メッセージだけ作り直すことを検証する。
  // 手順: 1) [user, tail] を初回描画 2) tail のテキストを 'a'→'ab' に伸ばす（summary の
  // tailAppendBarrierRevision が同じ = 末尾追記のみ）→ 全体射影は増えず、先頭メッセージは同一参照、
  // 末尾は新しいオブジェクトで内容・タイムスタンプが更新される 3) user ブロックが変わる（barrier 更新）
  // → 全体射影が 1 回走り、先頭メッセージも作り直される。
  // 同一参照（toBe）の確認は、React の再描画を最小限にするための約束を固定している。
  it.each(['assistant', 'thought'] as const)(
    'skips complete projection for a streaming %s tail update',
    async (kind) => {
      const container = document.createElement('div');
      const root = createRoot(container);
      const t = (key: string) => key;
      const source = {};
      let latest: Message[] = [];
      const user = baseBlock({ id: 'user', kind: 'user', text: 'hello' });
      const tail = baseBlock({
        id: kind,
        kind,
        text: 'a',
        streaming: true,
        serverTimestamp: 1_001,
      });
      function Consumer({
        blocks,
        summary,
      }: {
        blocks: DaemonTranscriptBlock[];
        summary: DaemonTranscriptBlockChangeSummary;
      }) {
        latest = useMessagesFromBlocks(t, blocks, summary);
        return null;
      }

      adapterSpies.project.mockClear();
      await act(async () =>
        root.render(
          createElement(Consumer, {
            blocks: [user, tail],
            summary: {
              source,
              revision: 1,
              tailAppendBarrierRevision: 1,
            },
          }),
        ),
      );
      const firstProjection = latest;
      const initialProjectionCount = adapterSpies.project.mock.calls.length;
      const grownTail = {
        ...tail,
        text: 'ab',
        updatedAt: 2,
        serverTimestamp: 1_002,
      };
      await act(async () =>
        root.render(
          createElement(Consumer, {
            blocks: [user, grownTail],
            summary: {
              source,
              revision: 2,
              tailAppendBarrierRevision: 1,
              tailBlockId: kind,
            },
          }),
        ),
      );

      expect(adapterSpies.project).toHaveBeenCalledTimes(
        initialProjectionCount,
      );
      expect(latest[0]).toBe(firstProjection[0]);
      expect(latest[1]).not.toBe(firstProjection[1]);
      expect(latest[1]).toMatchObject({
        content: 'ab',
        isStreaming: true,
        timestamp: 1_002,
      });

      const changedUser = { ...user, text: 'changed', updatedAt: 2 };
      await act(async () =>
        root.render(
          createElement(Consumer, {
            blocks: [changedUser, grownTail],
            summary: {
              source,
              revision: 3,
              tailAppendBarrierRevision: 3,
            },
          }),
        ),
      );
      expect(adapterSpies.project).toHaveBeenCalledTimes(
        initialProjectionCount + 1,
      );
      expect(latest[0]).not.toBe(firstProjection[0]);

      await act(async () => root.unmount());
    },
  );

  // 【補足】履歴が 100 件あっても、summary で「末尾追記のみ」と分かる更新では履歴を走査しない
  // （O(1) で済む）ことを検証する。Proxy で配列の添字アクセス（blocks[0] など）を数え、
  // 10 回未満であることを確認する。ストリーミングは 1 秒に何十回も更新されるため、
  // 毎回全履歴を走査すると長い会話で UI が重くなる。
  it('does not scan transcript history for a summarized tail append', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const t = (key: string) => key;
    const source = {};
    const history = Array.from({ length: 100 }, (_, index) =>
      baseBlock({ id: `user-${index}`, kind: 'user', text: `${index}` }),
    );
    const tail = baseBlock({
      id: 'thought',
      kind: 'thought',
      text: 'a',
      streaming: true,
    });
    let indexedReads = 0;
    const countReads = (blocks: DaemonTranscriptBlock[]) =>
      new Proxy(blocks, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) {
            indexedReads += 1;
          }
          return Reflect.get(target, property, receiver);
        },
      });
    function Consumer({
      blocks,
      summary,
    }: {
      blocks: DaemonTranscriptBlock[];
      summary: DaemonTranscriptBlockChangeSummary;
    }) {
      useMessagesFromBlocks(t, blocks, summary);
      return null;
    }

    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: countReads([...history, tail]),
          summary: {
            source,
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        }),
      ),
    );

    indexedReads = 0;
    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: countReads([...history, { ...tail, text: 'ab' }]),
          summary: {
            source,
            revision: 2,
            tailAppendBarrierRevision: 1,
            tailBlockId: tail.id,
          },
        }),
      ),
    );

    expect(indexedReads).toBeLessThan(10);
    await act(async () => root.unmount());
  });

  // 【補足】リビジョン番号が一致していても、summary.source（どのストアから来たかを表すオブジェクト）が
  // 別物なら高速経路を使わない（undefined = 全体射影せよ）ことを検証する。
  // セッション切替などで別ストアの番号が偶然一致しても、誤って差分更新しないため。
  it('rejects matching revisions from a different transcript store', () => {
    const t = (key: string) => key;
    const thought = baseBlock({
      id: 'thought',
      kind: 'thought',
      text: 'a',
      streaming: true,
    });
    const messages = transcriptBlocksToLocalizedMessages([thought], t);

    expect(
      projectStreamingTailMessages(
        {
          blocks: [thought],
          messages,
          t,
          blockChangeSummary: {
            source: {},
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        },
        [{ ...thought, text: 'ab' }],
        t,
        {
          source: {},
          revision: 2,
          tailAppendBarrierRevision: 1,
          tailBlockId: thought.id,
        },
      ),
    ).toBeUndefined();
  });

  // 【補足】summary が無い場合の高速経路の条件を検証する:
  // 1) 末尾より前のブロックが同一で末尾テキストが前方一致で伸びただけ → 先頭は再利用、末尾は更新
  // 2) 末尾より前のブロック（user）が変わった → undefined（全体射影へ）
  // 3) 末尾テキストが伸びたのではなく置き換わった（'a'→'replacement'）→ undefined
  it('reuses only valid streaming history without a block change summary', () => {
    const t = (key: string) => key;
    const user = baseBlock({ id: 'user', kind: 'user', text: 'hello' });
    const assistant = baseBlock({
      id: 'assistant',
      kind: 'assistant',
      text: 'a',
      streaming: true,
    });
    const messages = transcriptBlocksToLocalizedMessages([user, assistant], t);

    const projected = projectStreamingTailMessages(
      { blocks: [user, assistant], messages, t },
      [user, { ...assistant, text: 'ab' }],
      t,
    );

    expect(projected?.[0]).toBe(messages[0]);
    expect(projected?.[1]).not.toBe(messages[1]);
    expect(projected?.[1]).toMatchObject({ content: 'ab' });
    expect(
      projectStreamingTailMessages(
        { blocks: [user, assistant], messages, t },
        [
          { ...user, text: 'changed' },
          { ...assistant, text: 'ab' },
        ],
        t,
      ),
    ).toBeUndefined();
    expect(
      projectStreamingTailMessages(
        { blocks: [user, assistant], messages, t },
        [user, { ...assistant, text: 'replacement' }],
        t,
      ),
    ).toBeUndefined();
  });

  // 【補足】親ツール呼び出しが見つからないサブエージェント出力（orphaned = 孤立した行）がストリーミング中の
  // 末尾にあるとき、その後のトップレベルの応答テキストを同じ行に連結しないことを検証する。
  // 高速経路は undefined を返し、全体射影では別メッセージ（' Model reply'）として分かれる。
  it('does not append a top-level reply to a streaming orphaned subagent row', () => {
    const t = (key: string) => key;
    const store = createDaemonTranscriptStore();
    store.dispatch({
      type: 'assistant.text.delta',
      text: 'Subagent output',
      parentToolCallId: 'missing-call',
    });
    store.dispatch({ type: 'assistant.text.delta', text: ' ' });
    const { blocks } = store.getSnapshot();
    const messages = transcriptBlocksToLocalizedMessages(blocks, t);
    expect(messages).toMatchObject([{ content: 'Subagent output' }]);

    store.dispatch({ type: 'assistant.text.delta', text: 'Model reply' });
    const nextBlocks = store.getSnapshot().blocks;
    expect(
      projectStreamingTailMessages({ blocks, messages, t }, nextBlocks, t),
    ).toBeUndefined();
    expect(transcriptBlocksToLocalizedMessages(nextBlocks, t)).toMatchObject([
      { content: 'Subagent output', parentToolCallId: 'missing-call' },
      { content: ' Model reply' },
    ]);
  });

  // 【補足】ストリーミング中ブロックの後ろに Mod（プラグイン）のログ（mod_log）が 2 件続く場合でも、
  // 高速経路でストリーミング中のメッセージだけを更新し、他の行（index 0, 2, 3）は同一参照のまま
  // 保つことを検証する。結果は全体射影と完全一致（toEqual）することも確認する。
  it.each(['assistant', 'thought'] as const)(
    'updates streaming %s before trailing Mod logs and preserves row identities',
    (kind) => {
      const t = (key: string) => key;
      const store = createDaemonTranscriptStore();
      const type = `${kind}.text.delta` as const;
      store.appendLocalUserMessage('prompt');
      store.dispatch({ type, text: 'one' });
      for (const text of ['started', 'finished']) {
        store.dispatch(
          normalizeDaemonEvent({
            v: 1,
            type: 'mod_log',
            data: { sessionId: 'session', plugin: 'translator', text },
          }),
        );
      }
      const { blocks } = store.getSnapshot();
      const messages = transcriptBlocksToLocalizedMessages(blocks, t);
      const blockChangeSummary = store.getBlockChangeSummary?.();

      store.dispatch({ type, text: ' two' });
      const nextBlocks = store.getSnapshot().blocks;
      const projected = projectStreamingTailMessages(
        { blocks, messages, t, blockChangeSummary },
        nextBlocks,
        t,
        store.getBlockChangeSummary?.(),
      );

      expect(projected).toEqual(
        transcriptBlocksToLocalizedMessages(nextBlocks, t),
      );
      expect(projected?.[1]).toMatchObject({ content: 'one two' });
      for (const index of [0, 2, 3]) {
        expect(projected?.[index]).toBe(messages[index]);
      }
    },
  );

  // 【補足】Insight マーカー（'"insight_'）が前回のテキスト末尾（'"insi'）と追記分（'ght_…'）に
  // またがって現れた場合でも検出し、全体射影を 1 回行うことを検証する。
  // 追記分だけを調べる実装だとマーカーを見逃し、Insight 表示に切り替わらないため。
  it('projects an insight marker that spans the appended-text boundary', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const t = (key: string) => key;
    const source = {};
    const thought = baseBlock({
      id: 'thought',
      kind: 'thought',
      text: 'prefix "insi',
      streaming: true,
    });
    let latest: Message[] = [];
    function Consumer({
      blocks,
      summary,
    }: {
      blocks: DaemonTranscriptBlock[];
      summary: DaemonTranscriptBlockChangeSummary;
    }) {
      latest = useMessagesFromBlocks(t, blocks, summary);
      return null;
    }

    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [thought],
          summary: {
            source,
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        }),
      ),
    );
    adapterSpies.project.mockClear();
    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [{ ...thought, text: 'prefix "insight_progress":{}' }],
          summary: {
            source,
            revision: 2,
            tailAppendBarrierRevision: 1,
            tailBlockId: thought.id,
          },
        }),
      ),
    );

    expect(adapterSpies.project).toHaveBeenCalledOnce();
    expect(latest).toMatchObject([
      { role: 'thinking', content: 'prefix "insight_progress":{}' },
    ]);
    await act(async () => root.unmount());
  });

  // 【補足】JSON が後から閉じられて Insight メッセージ（insight_progress → insight_ready）として
  // 完成する場合に、正しい役割（role）のメッセージに射影されることを検証する。
  // summary あり/なしの両方で確認し、先頭の user メッセージは同一参照で再利用されることも確認する。
  // 手順: 1) 閉じ括弧で insight_progress が完成 2) 続けて insight_ready の途中まで追記
  // 3) 残りの '}}' で insight_ready が完成し path が取り出される。
  it('projects a later append that completes an insight message', () => {
    const t = (key: string) => key;
    const user = baseBlock({ id: 'user', kind: 'user', text: 'hello' });
    const assistant = baseBlock({
      id: 'assistant',
      kind: 'assistant',
      text: '{"insight_progress":{"stage":"scanning","progress":10}',
      streaming: true,
    });
    const completedAssistant = {
      ...assistant,
      text: `${assistant.text}}`,
    };
    const messages = transcriptBlocksToLocalizedMessages([user, assistant], t);
    const source = {};

    const projected = projectStreamingTailMessages(
      {
        blocks: [user, assistant],
        messages,
        t,
        blockChangeSummary: {
          source,
          revision: 1,
          tailAppendBarrierRevision: 1,
        },
      },
      [user, completedAssistant],
      t,
      {
        source,
        revision: 2,
        tailAppendBarrierRevision: 1,
        tailBlockId: assistant.id,
      },
    );

    expect(projected?.[0]).toBe(messages[0]);
    expect(projected).toMatchObject([
      { role: 'user' },
      { role: 'insight_progress' },
    ]);
    expect(
      projectStreamingTailMessages(
        { blocks: [user, assistant], messages, t },
        [user, completedAssistant],
        t,
      ),
    ).toMatchObject([{ role: 'user' }, { role: 'insight_progress' }]);

    const partialReady = {
      ...completedAssistant,
      text: `${completedAssistant.text}\n{"insight_ready":{"path":"/tmp/report.md"`,
    };
    const partialReadyMessages = projectStreamingTailMessages(
      {
        blocks: [user, completedAssistant],
        messages: projected!,
        t,
        blockChangeSummary: {
          source,
          revision: 2,
          tailAppendBarrierRevision: 1,
        },
      },
      [user, partialReady],
      t,
      {
        source,
        revision: 3,
        tailAppendBarrierRevision: 1,
        tailBlockId: assistant.id,
      },
    );
    const completedReady = {
      ...partialReady,
      text: `${partialReady.text}}}`,
    };
    const readyMessages = projectStreamingTailMessages(
      {
        blocks: [user, partialReady],
        messages: partialReadyMessages!,
        t,
        blockChangeSummary: {
          source,
          revision: 3,
          tailAppendBarrierRevision: 1,
        },
      },
      [user, completedReady],
      t,
      {
        source,
        revision: 4,
        tailAppendBarrierRevision: 1,
        tailBlockId: assistant.id,
      },
    );

    expect(readyMessages?.[0]).toBe(messages[0]);
    expect(readyMessages).toMatchObject([
      { role: 'user' },
      { role: 'insight_ready', path: '/tmp/report.md' },
    ]);
  });

  // 【補足】Insight マーカーを含む末尾ブロックに対応する前回メッセージ（ID が一致するもの）が無い場合、
  // 高速経路を諦めて undefined（全体射影）を返すことを検証する。
  it('falls back when an insight tail has no matching projected message', () => {
    const t = (key: string) => key;
    const thought = baseBlock({
      id: 'merged-thought',
      kind: 'thought',
      text: 'prefix "insi',
      streaming: true,
    });

    expect(
      projectStreamingTailMessages(
        {
          blocks: [thought],
          messages: [
            {
              id: 'earlier-assistant',
              role: 'thinking',
              content: thought.text,
              isStreaming: true,
            },
          ],
          t,
        },
        [{ ...thought, text: 'prefix "insight_progress":{}' }],
        t,
      ),
    ).toBeUndefined();
  });

  // 【補足】ストリーミング中ブロックのテキストが undefined または空文字でも例外を出さず、
  // （表示するメッセージが無いので）空配列になることを検証する。`as unknown as string` は
  // 型チェックを一時的に回避して、本来あり得ない undefined を渡すための二重キャスト。
  it.each([undefined, ''])(
    'falls back safely when a streaming block has empty text (%j)',
    async (text) => {
      const container = document.createElement('div');
      const root = createRoot(container);
      const t = (key: string) => key;
      let latest: Message[] = [];
      const assistant = baseBlock({
        id: 'assistant',
        kind: 'assistant',
        text: text as unknown as string,
        streaming: true,
      });
      function Consumer({ blocks }: { blocks: DaemonTranscriptBlock[] }) {
        latest = useMessagesFromBlocks(t, blocks);
        return null;
      }

      await act(async () =>
        root.render(createElement(Consumer, { blocks: [assistant] })),
      );
      await act(async () =>
        root.render(
          createElement(Consumer, {
            blocks: [{ ...assistant, updatedAt: 2 }],
          }),
        ),
      );

      expect(latest).toEqual([]);
      await act(async () => root.unmount());
    },
  );
});

// 【補足】以下はバックグラウンドエージェント補正テスト用のヘルパー群。
// backgroundAgentMessage: 射影済みの Message（tool_group）として、run_in_background=true で起動された
//   agent ツール呼び出しを作る。status 'pending' は「まだ実行中に見えるカード」。
// backgroundAgentResolution: daemon（resolveSubagentSession）が返す終了状態のモック値。
// backgroundAgentBlock: 同じ状況をトランスクリプトブロック側で表したもの。ツール呼び出し自体は
//   'completed' だが、rawOutput.status が 'background'（バックグラウンドで継続中）なので、
//   画面上は実行中カードとして表示され、補正（reconciliation）の対象になる。
function backgroundAgentMessage(status: 'pending' | 'completed' = 'pending') {
  return {
    id: 'agent-block',
    role: 'tool_group',
    tools: [
      {
        callId: 'agent-call',
        toolName: 'agent',
        status,
        args: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
        startTime: 10,
      },
    ],
  } satisfies Message;
}

function backgroundAgentResolution(
  status: 'running' | 'completed' | 'failed' | 'cancelled',
): BackgroundAgentResolution {
  return {
    status,
    durationMs: 20,
  };
}

function backgroundAgentBlock(toolCallId: string): DaemonTranscriptBlock {
  return baseBlock({
    id: `agent-block-${toolCallId}`,
    kind: 'tool',
    toolCallId,
    title: 'Agent',
    status: 'completed',
    toolName: 'agent',
    rawInput: { run_in_background: true },
    rawOutput: { type: 'task_execution', status: 'background' },
  });
}

// 【補足】外部から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// daemon 応答の到着順序をテストから細かく制御するために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】hookState.blocks を useMessagesFromBlocks に渡し、ツールの status を DOM のテキストとして
// 書き出すテスト用コンポーネントをマウントする。container.textContent を見れば
// 'pending' / 'completed' / 'failed' などカードの状態が分かる。
// allTools=true なら全ツールの status をカンマ区切りで出す（複数エージェントのテスト用）。
// StrictMode で包むのは、開発モードで effect が 2 回実行されても問い合わせが重複しないことを確かめるため。
function mountStatusConsumer(
  options: {
    allTools?: boolean;
    getBlockChangeSummary?: () =>
      | DaemonTranscriptBlockChangeSummary
      | undefined;
  } = {},
) {
  const container = document.createElement('div');
  const root = createRoot(container);
  const t = (key: string) => key;
  function Consumer() {
    const messages = useMessagesFromBlocks(
      t,
      hookState.blocks,
      options.getBlockChangeSummary?.(),
    );
    const status = options.allTools
      ? messages
          .flatMap((message) =>
            message.role === 'tool_group'
              ? message.tools.map((tool) => tool.status)
              : [],
          )
          .join(',')
      : messages[0]?.role === 'tool_group'
        ? messages[0].tools[0]?.status
        : undefined;
    return createElement('div', null, status);
  }
  return {
    container,
    render: () =>
      root.render(createElement(StrictMode, null, createElement(Consumer))),
    unmount: () => root.unmount(),
  };
}

// 【補足】バックグラウンドエージェントの状態補正（reconciliation）のテスト群。
// 背景: run_in_background=true で起動したサブエージェントは、ツール呼び出し自体はすぐ終わるが
// 本体は daemon 側で動き続ける。トランスクリプトだけでは終了が分からないことがあるため、
// フックは daemon の resolveSubagentSession(sessionId, callId) に問い合わせてカード表示を補正する。
// 主なルール（useMessages.ts の定数）:
// - 再試行間隔: 3s から倍々で最大 60s（BACKGROUND_AGENT_RECONCILIATION_RETRY_BASE_MS / MAX_MS）
// - 一時エラーの予算: エージェントごとに連続 8 ラウンドまで（..._MAX_ATTEMPTS）
// - 404 不在の猶予: 2 回連続で不在なら failed（MISSING_BACKGROUND_AGENT_GRACE_MISSES）
// - 権限承認待ちのエージェントは問い合わせ対象から外す
// - セッション切替・再接続・ラウンドの置き換え時は古い応答を無視し、カウンターを持ち越さない
describe('background agent task reconciliation', () => {
  // 【補足】補正済み（completed）のエージェントカードがある状態で、後続の thought ブロックが
  // ストリーミングで伸びても、全体射影せずに補正結果を保ったまま末尾だけ更新されることを検証する。
  // vi.waitFor は条件が満たされるまで繰り返し確認する（非同期の問い合わせ完了を待つ）。
  it('reuses reconciled history across a streaming thought tail append', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const t = (key: string) => key;
    const source = {};
    const agent = backgroundAgentBlock('agent-call');
    const tail = baseBlock({
      id: 'thought',
      kind: 'thought',
      text: 'a',
      streaming: true,
    });
    let latest: Message[] = [];
    hookState.connection.status = 'connected';
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('completed'),
    );
    function Consumer({
      blocks,
      summary,
    }: {
      blocks: DaemonTranscriptBlock[];
      summary: DaemonTranscriptBlockChangeSummary;
    }) {
      latest = useMessagesFromBlocks(t, blocks, summary);
      return null;
    }

    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [agent, tail],
          summary: {
            source,
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(latest[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ status: 'completed' }],
      }),
    );

    adapterSpies.project.mockClear();
    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [agent, { ...tail, text: 'ab' }],
          summary: {
            source,
            revision: 2,
            tailAppendBarrierRevision: 1,
            tailBlockId: tail.id,
          },
        }),
      ),
    );

    expect(adapterSpies.project).not.toHaveBeenCalled();
    expect(latest).toMatchObject([
      { role: 'tool_group', tools: [{ status: 'completed' }] },
      { role: 'thinking', content: 'ab' },
    ]);
    await act(async () => root.unmount());
  });

  // 【補足】Insight マーカーの追記で高速経路が使えず全体射影に戻る場合（末尾に対応するメッセージが
  // 無いケース）でも、エージェントカードの補正結果（completed）が失われないことを検証する。
  it('keeps agent reconciliation when an insight tail has no projected message', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const t = (key: string) => key;
    const source = {};
    const agent = backgroundAgentBlock('agent-call');
    // An empty assistant block projects no message (unlike thought), so the
    // insight append below hits the "no matching projected message" fallback.
    // 空の assistant ブロックは（thought と違い）メッセージを生まないので、下の Insight 追記は
    // 「対応する射影メッセージがない」フォールバックに入る。
    const tail = baseBlock({
      id: 'empty-assistant',
      kind: 'assistant',
      text: '',
      streaming: true,
    });
    let latest: Message[] = [];
    hookState.connection.status = 'connected';
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('completed'),
    );
    function Consumer({
      blocks,
      summary,
    }: {
      blocks: DaemonTranscriptBlock[];
      summary: DaemonTranscriptBlockChangeSummary;
    }) {
      latest = useMessagesFromBlocks(t, blocks, summary);
      return null;
    }

    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [agent, tail],
          summary: {
            source,
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(latest[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ status: 'completed' }],
      }),
    );

    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [
            agent,
            { ...tail, text: 'prefix "insight_progress":{}', updatedAt: 2 },
          ],
          summary: {
            source,
            revision: 2,
            tailAppendBarrierRevision: 1,
            tailBlockId: tail.id,
          },
        }),
      ),
    );

    expect(latest[0]).toMatchObject({
      role: 'tool_group',
      tools: [{ status: 'completed' }],
    });
    await act(async () => root.unmount());
  });

  // 【補足】Insight マーカーの追記で全体射影が走る場合（末尾に対応するメッセージがあるケース）でも、
  // 補正済みのエージェントカードが同一参照のまま再利用されることを検証する。
  it('keeps agent reconciliation when an insight tail matches a projected message', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const t = (key: string) => key;
    const source = {};
    const agent = backgroundAgentBlock('agent-call');
    // An empty thought block projects a thinking message (unlike assistant),
    // so the insight append below matches the tail's projected message.
    // 空の thought ブロックは（assistant と違い）thinking メッセージを生むので、下の Insight 追記は
    // 末尾の射影メッセージと一致する。
    const tail = baseBlock({
      id: 'empty-thought',
      kind: 'thought',
      text: '',
      streaming: true,
    });
    let latest: Message[] = [];
    hookState.connection.status = 'connected';
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('completed'),
    );
    function Consumer({
      blocks,
      summary,
    }: {
      blocks: DaemonTranscriptBlock[];
      summary: DaemonTranscriptBlockChangeSummary;
    }) {
      latest = useMessagesFromBlocks(t, blocks, summary);
      return null;
    }

    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [agent, tail],
          summary: {
            source,
            revision: 1,
            tailAppendBarrierRevision: 1,
          },
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(latest[0]).toMatchObject({
        role: 'tool_group',
        tools: [{ status: 'completed' }],
      }),
    );
    const reconciledToolGroup = latest[0];

    adapterSpies.project.mockClear();
    await act(async () =>
      root.render(
        createElement(Consumer, {
          blocks: [
            agent,
            { ...tail, text: 'prefix "insight_progress":{}', updatedAt: 2 },
          ],
          summary: {
            source,
            revision: 2,
            tailAppendBarrierRevision: 1,
            tailBlockId: tail.id,
          },
        }),
      ),
    );

    expect(adapterSpies.project).toHaveBeenCalled();
    expect(latest[0]).toBe(reconciledToolGroup);
    expect(latest).toMatchObject([
      { role: 'tool_group', tools: [{ status: 'completed' }] },
      { role: 'thinking', content: 'prefix "insight_progress":{}' },
    ]);
    await act(async () => root.unmount());
  });

  // 【補足】バックグラウンドエージェントの終了通知ブロック（meta.source='background_notification'）から
  // 補正のトリガーキー「ブロックID:状態」を作ること、旧形式で toolUseId が無くても使えることを検証する。
  // このキーが変わると補正処理が再実行され、カードの状態が daemon に問い合わせ直される。
  it('uses terminal agent notifications as a reconciliation trigger without requiring toolUseId', () => {
    expect(
      getBackgroundAgentNotificationKey([
        baseBlock({
          id: 'notification',
          kind: 'assistant',
          text: '',
          meta: {
            source: 'background_notification',
            backgroundTask: {
              kind: 'agent',
              taskId: 'legacy-agent',
              status: 'completed',
            },
          },
        }),
      ]),
    ).toBe('notification:completed');
  });

  // 【補足】終了通知が複数あっても、キーには最新の 1 件だけを使うことを検証する
  // （履歴全体をキーにすると長い会話でキーが肥大化するため）。
  it('uses only the latest terminal agent notification in the trigger key', () => {
    expect(
      getBackgroundAgentNotificationKey([
        baseBlock({
          id: 'older',
          kind: 'assistant',
          text: '',
          meta: {
            source: 'background_notification',
            backgroundTask: { kind: 'agent', status: 'completed' },
          },
        }),
        baseBlock({
          id: 'latest',
          kind: 'assistant',
          text: '',
          meta: {
            source: 'background_notification',
            backgroundTask: { kind: 'agent', status: 'failed' },
          },
        }),
      ]),
    ).toBe('latest:failed');
  });

  // 【補足】補正の対象（pending キー）になるのは実行中のカードだけで、完了済みカードは空キーになる
  // ことを検証する。
  it('only requests reconciliation for an active background agent', () => {
    expect(getPendingBackgroundAgentKey([backgroundAgentMessage()])).toBe(
      'agent-call',
    );
    expect(
      getPendingBackgroundAgentKey([backgroundAgentMessage('completed')]),
    ).toBe('');
  });

  // 【補足】daemon のタスク状態をカード表示に反映する対応表を検証する（[daemon 状態, 表示 status,
  // rawOutput.status]）。cancelled は表示上 completed にしつつ rawOutput.status で取消を区別する。
  // endTime 30 = startTime 10 + durationMs 20（実行時間から終了時刻を復元している）。
  it.each([
    ['completed', 'completed', undefined],
    ['failed', 'failed', undefined],
    ['cancelled', 'completed', 'cancelled'],
  ] as const)(
    'restores a %s background agent from the task snapshot',
    (taskStatus, expectedStatus, expectedRawStatus) => {
      const [message] = reconcileBackgroundAgentResolutions(
        [backgroundAgentMessage()],
        new Map([['agent-call', backgroundAgentResolution(taskStatus)]]),
      );

      expect(message).toMatchObject({
        role: 'tool_group',
        tools: [
          {
            status: expectedStatus,
            endTime: 30,
            ...(expectedRawStatus
              ? { rawOutput: { status: expectedRawStatus } }
              : {}),
          },
        ],
      });
    },
  );

  // 【補足】daemon が running（まだ実行中）と答えた場合はカードを完了扱いにしないことを検証する。
  it('does not complete the card from a running task snapshot', () => {
    expect(
      reconcileBackgroundAgentResolutions(
        [backgroundAgentMessage()],
        new Map([['agent-call', backgroundAgentResolution('running')]]),
      ),
    ).toMatchObject([{ role: 'tool_group', tools: [{ status: 'pending' }] }]);
  });

  // 【補足】実行中カードについて daemon へ 1 回だけ問い合わせ、completed を得た後は
  // 1) 無関係なブロックの追加 2) 切断→再接続 のいずれでも再問い合わせせず、終了状態を保持することを検証する。
  // 終了済みのエージェントを何度も問い合わせると daemon への無駄な負荷になる。
  it('queries once for a pending card and retains terminal state after reconnect', async () => {
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('completed'),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);
      expect(hookState.resolveSubagentSession).toHaveBeenCalledWith(
        'session-1',
        'agent-call',
      );
      expect(container.textContent).toBe('completed');
    });

    hookState.blocks = [
      ...hookState.blocks,
      baseBlock({
        id: 'stream',
        kind: 'assistant',
        text: 'unrelated',
        streaming: true,
      }),
    ];
    await act(async () => render());

    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);
    hookState.connection.status = 'disconnected';
    await act(async () => render());
    hookState.connection.status = 'connected';
    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);

    await act(async () => unmount());
  });

  // 【補足】daemon が running を返し続ける間、待ち時間を 3s→6s→12s→24s→48s→60s（上限）と倍々に
  // 伸ばしながら再問い合わせし、completed が返った時点でカードが完了表示になることを検証する。
  // 各待ち時間の「1ms 手前では呼ばれず、ちょうどで呼ばれる」ことを確認して、間隔を厳密に固定している。
  // 偽タイマー（vi.useFakeTimers）で実時間を待たずに時間を進める。
  it('retries a running background agent with bounded backoff until terminal', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('running'),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('pending');

    // The backoff doubles after each non-terminal result and caps at 60s.
    // Asserted synchronously at exact 1-ms boundaries: vi.waitFor would
    // advance fake timers by its poll interval and blur them.
    // 終了していない結果のたびに待ち時間は倍になり、60 秒で頭打ちになる。
    // 1ms 単位の境界で同期的に検証する: vi.waitFor を使うとそのポーリング間隔の分だけ
    // 偽タイマーが進んでしまい、境界があいまいになる。
    for (const [index, delay] of [
      3_000, 6_000, 12_000, 24_000, 48_000, 60_000,
    ].entries()) {
      await act(async () => vi.advanceTimersByTimeAsync(delay - 1));
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(index + 1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(index + 2);
      expect(container.textContent).toBe('pending');
    }

    hookState.resolveSubagentSession.mockResolvedValueOnce(
      backgroundAgentResolution('completed'),
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(8);
    expect(container.textContent).toBe('completed');

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】daemon が 404 session_not_found（そのエージェントが見つからない）を返しても 1 回目は
  // 登録待ちの可能性があるので pending のまま、2 回目（猶予 grace を超えた時点）で failed にすることを検証する。
  it('treats a missing background agent as terminal after repeated misses', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', toolCallId: 'agent-call' },
        'not found',
      ),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】1 回目は 404 でも、2 回目に登録が完了して completed が返れば正常に完了表示になることを
  // 検証する（起動直後の登録競合 race condition を吸収する猶予の意味を確認する）。
  it('recovers a missing background agent that registers after a first miss', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockRejectedValueOnce(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', toolCallId: 'agent-call' },
          'not found',
        ),
      )
      .mockResolvedValueOnce(backgroundAgentResolution('completed'));
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('completed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】400（不正なツール呼び出し ID）のような恒久的なクライアントエラーは再試行しても直らないので、
  // 1 回で failed にして再試行しないことを検証する。
  it('treats a permanent client error as terminal without retrying', async () => {
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(400, { code: 'invalid_tool_call_id' }, 'bad request'),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() => expect(container.textContent).toBe('failed'));

    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);
    await act(async () => unmount());
  });

  // 【補足】429（レート制限）は一時的なエラーなので失敗扱いにせず、再試行予定を console.warn で記録し、
  // 次のラウンドで completed を得て完了表示になることを検証する。warn の引数（ログ形式）も固定している。
  it('retries a rate-limited query instead of failing the agent', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockRejectedValueOnce(
        new DaemonHttpError(
          429,
          { code: 'rate_limit_exceeded', retryAfterMs: 500 },
          'rate limited',
        ),
      )
      .mockResolvedValueOnce(backgroundAgentResolution('completed'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');
    await vi.waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith(
        '[web-shell] background agent reconciliation retry scheduled',
        {
          sessionId: 'session-1',
          callIds: ['agent-call'],
          errors: ['HTTP 429 rate_limit_exceeded'],
        },
      ),
    );

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('completed');
    });

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】500 などの一時的エラーが続く場合、最大 8 ラウンド（初回 + 再試行 7 回）でエラー予算を使い切り、
  // カードを failed にして UI のブロックを解除し、それ以降はポーリングを止めることを検証する。
  // 予算が無いと、壊れた daemon に対して永遠に問い合わせ続け、カードも永遠に実行中のままになる。
  it('stops retrying and fails agents whose errors exhaust the retry budget', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(500, { code: 'internal_error' }, 'server error'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    // Seven scheduled retries (3s, 6s, 12s, 24s, 48s, then capped at 60s);
    // the eighth round exhausts the budget instead of scheduling another.
    // 予約される再試行は 7 回（3s, 6s, 12s, 24s, 48s, その後は上限の 60s）。
    // 8 ラウンド目で予算を使い切り、次の再試行は予約しない。
    for (const delay of [
      3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000,
    ]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(8);
      expect(container.textContent).toBe('failed');
    });
    expect(warnSpy).toHaveBeenCalledWith(
      '[web-shell] background agent reconciliation retry budget exhausted; marking agents failed',
      {
        sessionId: 'session-1',
        callIds: ['agent-call'],
        errors: ['HTTP 500 internal_error'],
      },
    );

    // The timer chain has stopped: no further polling.
    // タイマーの連鎖は止まった: これ以上ポーリングしない（5 分進めても呼び出し回数は増えない）。
    await act(async () => vi.advanceTimersByTimeAsync(300_000));
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(8);

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】別のエージェントの終了通知が届くと即座に 1 ラウンド問い合わせるが、それで指数バックオフの
  // 段階がリセットされない（次は 3s ではなく 12s 後）ことを検証する。リセットされると、通知が頻繁に
  // 届くだけで失敗中のエージェントに短い間隔で問い合わせ続けることになる。
  it('keeps the grown retry delay when other agent notifications arrive', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(500, { code: 'internal_error' }, 'server error'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );

    // First retry schedules at the 3s base; it errors, so the next delay
    // grows to 6s.
    // 最初の再試行は基準値の 3 秒で予約される。それがエラーになるので、次の待ち時間は 6 秒に伸びる。
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );

    // A notification for another agent triggers an immediate round but must
    // not reset the backoff: the following retry is attempt 3 (12s), not a
    // fresh 3s base.
    // 別エージェントの通知は即時のラウンドを起こすが、バックオフをリセットしてはならない:
    // 次の再試行は 3 回目（12 秒）であり、新たな 3 秒基準ではない。
    hookState.blocks = [
      ...hookState.blocks,
      baseBlock({
        id: 'terminal-notification',
        kind: 'assistant',
        text: '',
        meta: {
          source: 'background_notification',
          backgroundTask: {
            kind: 'agent',
            taskId: 'other-agent',
            status: 'completed',
          },
        },
      }),
    ];
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3),
    );

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(9_000));
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(4),
    );

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】切断前に数えた 404 の不在回数を再接続後に持ち越さないことを検証する。再接続後の
  // 1 回目の 404 は新しい猶予の 1 回目なので pending のまま、その次の 404 で failed になる。
  it('does not carry missing-agent miss counts across a reconnect', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', toolCallId: 'agent-call' },
        'not found',
      ),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    hookState.connection.status = 'disconnected';
    await act(async () => render());
    hookState.connection.status = 'connected';
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    // The post-reconnect miss starts a fresh grace window, so the agent
    // stays pending instead of failing on a stale second miss.
    // 再接続後の不在は新しい猶予期間を始めるので、古い記録と合わせた 2 回目として失敗にはせず pending のまま。
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】エージェント起動の権限承認（permission ブロック）にユーザーがまだ答えていない間は、
  // サブエージェントのセッションが存在し得ないので daemon に問い合わせず（404 で失敗表示にしない）、
  // 承認された後は通常どおり問い合わせを再開し、404 が猶予を超えれば failed になることを検証する。
  // 承認待ちの間に問い合わせると、ユーザーが承認ダイアログを放置しているだけで「失敗」と表示されてしまう。
  it('does not fail an agent while its launch approval is unanswered', async () => {
    vi.useFakeTimers();
    // The agent call is pending with an unresolved permission request for the
    // same callId; its subagent session cannot exist yet, so the
    // reconciliation 404 probe must be skipped rather than accumulating
    // missing-agent misses and painting a failure.
    // エージェント呼び出しは保留中で、同じ callId の権限要求が未回答のまま。サブエージェントの
    // セッションはまだ存在し得ないので、補正用の 404 確認（probe）は飛ばさなければならない。
    // そうしないと不在回数が積み上がり、失敗表示になってしまう。
    hookState.blocks = [
      baseBlock({
        id: 'perm-agent',
        kind: 'permission',
        requestId: 'req-1',
        sessionId: 'session-1',
        title: 'Launch agent',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call',
          kind: 'other',
          status: 'pending',
          title: 'Launch agent',
          rawInput: { run_in_background: true },
        },
        preview: { kind: 'generic' as const },
      }),
      baseBlock({
        id: 'agent-block-agent-call',
        kind: 'tool',
        toolCallId: 'agent-call',
        title: 'Agent',
        status: 'in_progress',
        toolName: 'agent',
        rawInput: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
    ];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', toolCallId: 'agent-call' },
        'not found',
      ),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    // The pending-permission agent is excluded from reconciliation, so the
    // probe never fires and the card cannot be marked failed.
    // 権限承認待ちのエージェントは補正の対象外なので、確認は一度も行われず、カードが失敗になることもない。
    expect(hookState.resolveSubagentSession).not.toHaveBeenCalled();
    expect(container.textContent).toBe('pending');

    // Even after several retry windows of wall-clock time it stays active.
    // 再試行の待ち時間を何回分も実時間で経過させても、実行中のまま。
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(hookState.resolveSubagentSession).not.toHaveBeenCalled();
    expect(container.textContent).toBe('pending');

    // Once the launch approval resolves, the reconciliation must resume
    // probing: the subagent session may now register, and a missing session
    // crosses the grace into a visible failure exactly like any other
    // background agent.
    // 起動の承認が解決したら、補正は確認を再開しなければならない: サブエージェントのセッションが
    // 登録されたかもしれないし、見つからないままなら他のバックグラウンドエージェントと全く同じく
    // 猶予を超えた時点で目に見える失敗になる。
    // 【補足】resolved: 'selected:proceed_once' は「1 回だけ許可」を選んだことを表す。
    hookState.blocks = [
      {
        ...hookState.blocks[0],
        resolved: 'selected:proceed_once',
      },
      hookState.blocks[1],
    ];
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    // First 404 miss keeps the card pending.
    // 1 回目の 404 ではカードは pending のまま。
    expect(container.textContent).toBe('pending');
    // The retry's second miss crosses the missing-agent grace → failed.
    // 再試行での 2 回目の不在で猶予を超える → failed。
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await vi.waitFor(() => {
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】承認待ちによる除外はエージェント（callId）単位であることを検証する。
  // A は承認待ちなので問い合わせず、承認と無関係な B は問い合わせ続ける。
  it('probes only the healthy agent while a sibling launch approval is pending', async () => {
    vi.useFakeTimers();
    hookState.blocks = [
      baseBlock({
        id: 'perm-agent-a',
        kind: 'permission',
        requestId: 'req-a',
        sessionId: 'session-1',
        title: 'Launch agent A',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call-a',
          kind: 'other',
          status: 'pending',
          title: 'Launch agent A',
          rawInput: { run_in_background: true },
        },
        preview: { kind: 'generic' as const },
      }),
      baseBlock({
        id: 'agent-a',
        kind: 'tool',
        toolCallId: 'agent-call-a',
        title: 'Agent',
        status: 'in_progress',
        toolName: 'agent',
        rawInput: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
      baseBlock({
        id: 'agent-b',
        kind: 'tool',
        toolCallId: 'agent-call-b',
        title: 'Agent',
        status: 'in_progress',
        toolName: 'agent',
        rawInput: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
    ];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue({
      status: 'running',
      sessionId: 'sub-agent-b',
    });
    const { render, unmount } = mountStatusConsumer({ allTools: true });

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalled(),
    );
    // Exclusion is per callId: the healthy sibling keeps probing while the
    // approved agent is skipped.
    // 除外は callId ごと: 承認待ちのエージェントは飛ばされ、健全な兄弟エージェントは確認を続ける。
    // 【補足】mock.calls[i][1] は i 回目の呼び出しの第 2 引数（= callId）。
    const probed = hookState.resolveSubagentSession.mock.calls.map(
      (call) => call[1],
    );
    expect(probed).toContain('agent-call-b');
    expect(probed).not.toContain('agent-call-a');

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】承認待ちによる除外が始まった時点で、それまでに数えた 404 の不在回数をリセットすることを
  // 3 段階（Phase）で検証する。リセットしないと、承認後の最初の 404 で即 failed になってしまう。
  // getBlockChangeSummary で summary を差し替え、ブロック構成が変わったこと（barrier 更新）を伝えている。
  it('resets accumulated missing-agent misses when an approval engages', async () => {
    vi.useFakeTimers();
    const source = {};
    let summary: DaemonTranscriptBlockChangeSummary = {
      source,
      revision: 1,
      tailAppendBarrierRevision: 1,
    };
    // Phase 1: no permission yet — one probe fires and 404s (miss 1).
    // 段階 1: まだ権限要求はない — 確認が 1 回走り 404 になる（不在 1 回目）。
    hookState.blocks = [
      baseBlock({
        id: 'agent-a',
        kind: 'tool',
        toolCallId: 'agent-call-a',
        title: 'Agent',
        status: 'in_progress',
        toolName: 'agent',
        rawInput: { run_in_background: true },
        rawOutput: { type: 'task_execution', status: 'background' },
      }),
    ];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', toolCallId: 'agent-call-a' },
        'not found',
      ),
    );
    const { container, render, unmount } = mountStatusConsumer({
      getBlockChangeSummary: () => summary,
    });

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    // Phase 2: the launch approval arrives — exclusion engages and must reset
    // the accumulated miss, so no further probe fires while it is open.
    // 段階 2: 起動の承認要求が届く — 除外が始まり、積み上がった不在回数をリセットしなければならない。
    // 承認要求が開いている間は、それ以上の確認は行わない。
    hookState.blocks = [
      baseBlock({
        id: 'perm-agent-a',
        kind: 'permission',
        requestId: 'req-a',
        sessionId: 'session-1',
        title: 'Launch agent A',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call-a',
          kind: 'other',
          status: 'pending',
          title: 'Launch agent A',
          rawInput: { run_in_background: true },
        },
        preview: { kind: 'generic' as const },
      }),
      hookState.blocks[0],
    ];
    summary = {
      source,
      revision: 2,
      tailAppendBarrierRevision: 2,
    };
    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);

    // Phase 3: the approval resolves — probing resumes with a fresh grace;
    // the pre-exclusion miss must not carry over, so the second post-approval
    // 404 still leaves the card pending, and a third marks it failed.
    // 段階 3: 承認が解決する — 新しい猶予で確認を再開する。除外前の不在回数を持ち越してはならないので、
    // 承認後の 404（通算 2 回目の呼び出し）ではカードは pending のままで、通算 3 回目で failed になる。
    hookState.blocks = [
      {
        ...hookState.blocks[0],
        resolved: 'selected:proceed_once',
      },
      hookState.blocks[1],
    ];
    summary = {
      source,
      revision: 3,
      tailAppendBarrierRevision: 3,
    };
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    expect(container.textContent).toBe('pending');
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】承認待ちになる前に送った問い合わせが、承認待ちに入った後で恒久エラー（400）として
  // 返ってきても、その結果を無視してカードを failed にしないことを検証する。
  // deferred() で応答の到着を「承認待ちに入った後」まで遅らせている。
  it('ignores a permanent failure that settles after approval engages', async () => {
    const probe = deferred<BackgroundAgentResolution>();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockReturnValueOnce(probe.promise);
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);

    hookState.blocks = [
      baseBlock({
        id: 'perm-agent',
        kind: 'permission',
        requestId: 'req-agent',
        sessionId: 'session-1',
        title: 'Launch agent',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call',
          kind: 'other',
          status: 'pending',
          title: 'Launch agent',
          rawInput: { run_in_background: true },
        },
        preview: { kind: 'generic' as const },
      }),
      backgroundAgentBlock('agent-call'),
    ];
    await act(async () => render());
    await act(async () => {
      probe.reject(
        new DaemonHttpError(
          400,
          { code: 'invalid_subagent_ref' },
          'bad request',
        ),
      );
    });

    expect(container.textContent).toBe('pending');
    await act(async () => unmount());
  });

  // 【補足】承認待ちに入った後に遅れて届いた 404 を不在回数に数えないことを検証する。
  // 承認後の最初の 404 は猶予の 1 回目（pending）、3 秒後の次の 404 で failed になる。
  it('does not count a late 404 after approval engages', async () => {
    vi.useFakeTimers();
    const probe = deferred<BackgroundAgentResolution>();
    const missing = new DaemonHttpError(
      404,
      { code: 'session_not_found', toolCallId: 'agent-call' },
      'not found',
    );
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockReturnValueOnce(probe.promise)
      .mockRejectedValue(missing);
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    hookState.blocks = [
      baseBlock({
        id: 'perm-agent',
        kind: 'permission',
        requestId: 'req-agent',
        sessionId: 'session-1',
        title: 'Launch agent',
        options: [{ optionId: 'proceed_once', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'agent-call',
          kind: 'other',
          status: 'pending',
          title: 'Launch agent',
          rawInput: { run_in_background: true },
        },
        preview: { kind: 'generic' as const },
      }),
      backgroundAgentBlock('agent-call'),
    ];
    await act(async () => render());
    await act(async () => probe.reject(missing));
    expect(container.textContent).toBe('pending');

    hookState.blocks = [
      { ...hookState.blocks[0], resolved: 'selected:proceed_once' },
      hookState.blocks[1],
    ];
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => expect(container.textContent).toBe('failed'));

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】無関係な権限要求（ファイル書き込みの承認）が出たり消えたりするたびに effect が再実行され
  // 即座に問い合わせが走っても、500 エラーの予算は実時間の間隔でしか消費されないことを検証する。
  // 8 回の即時問い合わせが全部エラーでも予算切れ（budget exhausted）の warn は出ず、カードは pending のまま。
  // ラウンド数で予算を数えると、画面の変化が多いだけで健全なエージェントが失敗扱いになってしまう。
  it('paces transient-error attempts across permission churn', async () => {
    vi.useFakeTimers();
    const agent = backgroundAgentBlock('agent-call');
    const permission = baseBlock({
      id: 'perm-file',
      kind: 'permission',
      requestId: 'req-file',
      sessionId: 'session-1',
      title: 'Write file',
      options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
      toolCall: {
        toolCallId: 'file-call',
        kind: 'other',
        status: 'pending',
        title: 'Write file',
        rawInput: {},
      },
      preview: { kind: 'generic' as const },
    });
    hookState.blocks = [agent];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(500, { code: 'internal_error' }, 'server error'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    for (let index = 0; index < 8; index += 1) {
      hookState.blocks = index % 2 === 0 ? [permission, agent] : [agent];
      await act(async () => render());
      await vi.waitFor(() =>
        expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(
          index + 2,
        ),
      );
    }

    expect(container.textContent).toBe('pending');
    expect(warnSpy).not.toHaveBeenCalledWith(
      '[web-shell] background agent reconciliation retry budget exhausted; marking agents failed',
      expect.anything(),
    );

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】404 の不在回数も同様に実時間の間隔で数えることを検証する。無関係な権限要求による
  // 即時の再確認で 404 が返っても猶予を消費せず、基準の待ち時間経過後の確認で初めて failed になる。
  it('keeps the missing-agent grace when an unrelated permission re-probes', async () => {
    vi.useFakeTimers();
    // Phase 1: a background agent probes and 404s once (miss 1).
    // 段階 1: バックグラウンドエージェントを 1 回確認し、404 になる（不在 1 回目）。
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', toolCallId: 'agent-call' },
        'not found',
      ),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    // Phase 2: an unrelated permission appears inside the retry window. The
    // effect re-runs and probes again immediately; that second 404 must not
    // count toward the grace because the base backoff has not elapsed — the
    // ladder is wall-clock paced, not round-paced.
    // 段階 2: 再試行の待ち時間内に無関係な権限要求が現れる。effect が再実行されて即座にもう一度確認するが、
    // 基準のバックオフ時間が経っていないので、その 2 回目の 404 を猶予に数えてはならない —
    // 段階（ladder）はラウンド数ではなく実時間で進む。
    hookState.blocks = [
      baseBlock({
        id: 'perm-file',
        kind: 'permission',
        requestId: 'req-file',
        sessionId: 'session-1',
        title: 'Write file',
        options: [{ optionId: 'allow', label: 'Allow', raw: {} }],
        toolCall: {
          toolCallId: 'file-call',
          kind: 'other',
          status: 'pending',
          title: 'Write file',
          rawInput: {},
        },
        preview: { kind: 'generic' as const },
      }),
      backgroundAgentBlock('agent-call'),
    ];
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    // Two immediate 404s inside the backoff window must leave the miss count
    // at 1, so the card stays pending.
    // バックオフ期間内の即時の 404 が 2 回あっても不在回数は 1 のままなので、カードは pending のまま。
    expect(container.textContent).toBe('pending');

    // Phase 3: the next probe after the base backoff crosses the grace.
    // 段階 3: 基準のバックオフ経過後の次の確認で猶予を超える（failed）。
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】エージェント単位ではなくセッション単位の 404（body に toolCallId ではなく sessionId）でも、
  // エージェント不在と同じ猶予（1 回目は pending、2 回目で failed）を適用することを検証する。
  it('gives a session-level 404 the same grace as a missing agent', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', sessionId: 'session-1' },
        'not found',
      ),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    // The daemon answers this shape for transient workspace states too, so
    // a first session-level miss keeps polling instead of failing the card.
    // daemon はワークスペースの一時的な状態でもこの形の応答を返すので、セッション単位の 1 回目の不在では
    // カードを失敗にせずポーリングを続ける。
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】セッション単位の 404 の後、次のラウンドで daemon に正常に届いて completed が返れば
  // 完了表示に回復することを検証する。
  it('recovers a session-level 404 when the next round reaches the daemon', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockRejectedValueOnce(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', sessionId: 'session-1' },
          'not found',
        ),
      )
      .mockResolvedValueOnce(backgroundAgentResolution('completed'));
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('completed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】404 の body が別のツール呼び出し（other-call）を指している場合、このエージェントの不在とは
  // みなさず（一時的なエラーとして扱い）、失敗にせずポーリングを続けることを検証する。
  it('does not fail an agent on a 404 identifying a different tool call', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'session_not_found', toolCallId: 'other-call' },
        'not found',
      ),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    // The mismatched 404 is transient; reconciliation must keep polling
    // instead of abandoning the card at pending.
    // ID が一致しない 404 は一時的なもの。補正はカードを pending のまま放置せず、ポーリングを続けなければならない。
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】1 回目は running だったが、その後 toolUseId の無い（旧形式の）終了通知ブロックが届いたら
  // 待ち時間を待たずに即座に再問い合わせし、completed に更新されることを検証する。
  it('reconciles after a terminal agent notification without toolUseId', async () => {
    hookState.connection.sessionId = 'session-1';
    hookState.connection.status = 'connected';
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockResolvedValueOnce(backgroundAgentResolution('running'))
      .mockResolvedValueOnce(backgroundAgentResolution('completed'));
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    expect(container.textContent).toBe('pending');
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);

    hookState.blocks = [
      ...hookState.blocks,
      baseBlock({
        id: 'terminal-notification',
        kind: 'assistant',
        text: '',
        meta: {
          source: 'background_notification',
          backgroundTask: {
            kind: 'agent',
            taskId: 'legacy-agent',
            status: 'completed',
          },
        },
      }),
    ];
    await act(async () => render());
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('completed');
    });

    await act(async () => unmount());
  });

  // 【補足】実行中エージェントの集合が A → A,B に増えて新しいラウンドが始まった後、古いラウンドの
  // 応答（A が running）が遅れて届いても、新しいラウンドの結果（両方 completed）を上書きしないことを検証する。
  it('ignores an older response after the pending Agent set expands', async () => {
    hookState.connection.sessionId = 'session-1';
    hookState.connection.status = 'connected';
    hookState.blocks = [backgroundAgentBlock('agent-a')];
    const older = deferred<BackgroundAgentResolution>();
    const newerA = deferred<BackgroundAgentResolution>();
    const newerB = deferred<BackgroundAgentResolution>();
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newerA.promise)
      .mockReturnValueOnce(newerB.promise);
    const { container, render, unmount } = mountStatusConsumer({
      allTools: true,
    });

    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);
    hookState.blocks = [
      backgroundAgentBlock('agent-a'),
      backgroundAgentBlock('agent-b'),
    ];
    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);

    await act(async () => {
      newerA.resolve(backgroundAgentResolution('completed'));
      newerB.resolve(backgroundAgentResolution('completed'));
    });
    expect(container.textContent).toBe('completed,completed');
    await act(async () => older.resolve(backgroundAgentResolution('running')));
    expect(container.textContent).toBe('completed,completed');

    await act(async () => unmount());
  });

  // 【補足】終了通知で古いラウンドが新しいラウンドに置き換えられた（superseded）場合、両方が 404 になっても
  // 古いラウンドの 404 を不在回数に数えないことを検証する。数えてしまうと新しいラウンドの最初の 404 で
  // 猶予を超えて failed になる。
  it('does not consume grace misses for a superseded round', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    const older = deferred<BackgroundAgentResolution>();
    const newer = deferred<BackgroundAgentResolution>();
    hookState.resolveSubagentSession
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise)
      .mockResolvedValue(backgroundAgentResolution('completed'));
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1);

    // A notification supersedes the in-flight round while it is pending.
    // 進行中のラウンドがまだ保留の間に、通知がそれを置き換える。
    hookState.blocks = [
      ...hookState.blocks,
      baseBlock({
        id: 'terminal-notification',
        kind: 'assistant',
        text: '',
        meta: {
          source: 'background_notification',
          backgroundTask: {
            kind: 'agent',
            taskId: 'legacy-agent',
            status: 'completed',
          },
        },
      }),
    ];
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );

    // Both rounds hit the same unregistered-daemon 404. The stale round's
    // 404 lands first, then the live round's: only the live round's miss
    // may count, so the stale one must not pre-increment the counter and
    // fail the agent on the live round's first miss.
    // 両ラウンドとも同じ「daemon 未登録」の 404 になる。古いラウンドの 404 が先に届き、次に現行ラウンドの
    // 404 が届く: 数えてよいのは現行ラウンドの不在だけ。古い方が先にカウンターを進めて、現行ラウンドの
    // 最初の不在でエージェントを失敗にしてはならない。
    const miss = new DaemonHttpError(
      404,
      { code: 'session_not_found', toolCallId: 'agent-call' },
      'not found',
    );
    await act(async () => {
      older.reject(miss);
      newer.reject(miss);
    });
    expect(container.textContent).toBe('pending');

    // The live round keeps polling and reconciles on the next attempt.
    // 現行ラウンドはポーリングを続け、次の試行で状態を確定させる。
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);
      expect(container.textContent).toBe('completed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】複数の実行中エージェントのうち 1 つ（B）の問い合わせが失敗しても、成功した A の結果
  // （completed）はちゃんと反映されることを検証する。A が確定して実行中集合が B だけに縮むと B への
  // 新しいラウンドが走り（3 回目の呼び出しが agent-b）、その後の終了通知で B も completed になる。
  // Promise.all 的に「1 つ失敗したら全部捨てる」実装だと A の完了が表示されなくなる。
  it('applies successful resolutions when another pending Agent fails', async () => {
    hookState.connection.sessionId = 'session-1';
    hookState.connection.status = 'connected';
    hookState.blocks = [
      backgroundAgentBlock('agent-a'),
      backgroundAgentBlock('agent-b'),
    ];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockImplementation(
      (_sessionId: string, callId: string) =>
        callId === 'agent-a'
          ? Promise.resolve(backgroundAgentResolution('completed'))
          : Promise.reject(new Error('not found')),
    );
    const { container, render, unmount } = mountStatusConsumer({
      allTools: true,
    });

    await act(async () => render());
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3);
      expect(container.textContent).toBe('completed,pending');
    });
    expect(hookState.resolveSubagentSession.mock.calls[2]?.[1]).toBe('agent-b');

    hookState.resolveSubagentSession.mockImplementation(
      (_sessionId: string, callId: string) =>
        callId === 'agent-b'
          ? Promise.resolve(backgroundAgentResolution('completed'))
          : Promise.reject(new Error('not found')),
    );
    hookState.blocks = [
      ...hookState.blocks,
      baseBlock({
        id: 'terminal-notification',
        kind: 'assistant',
        text: '',
        meta: {
          source: 'background_notification',
          backgroundTask: {
            kind: 'agent',
            taskId: 'legacy-agent',
            status: 'completed',
          },
        },
      }),
    ];
    await act(async () => render());
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(4);
      expect(container.textContent).toBe('completed,completed');
    });

    await act(async () => unmount());
  });

  // 【補足】セッション A で問い合わせ中にセッション B へ切り替えた後、A の古い応答（running）が
  // 遅れて届いても、B の結果（completed）を上書きしないことを検証する。
  // 最後に sessionId を 'session-1' に戻すのは、hookState が全テストで共有されているため。
  it('ignores an older response after switching sessions', async () => {
    hookState.connection.sessionId = 'session-a';
    hookState.connection.status = 'connected';
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    const sessionA = deferred<BackgroundAgentResolution>();
    const sessionB = deferred<BackgroundAgentResolution>();
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockReturnValueOnce(sessionA.promise)
      .mockReturnValueOnce(sessionB.promise);
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    hookState.connection.sessionId = 'session-b';
    await act(async () => render());
    expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2);

    await act(async () =>
      sessionB.resolve(backgroundAgentResolution('completed')),
    );
    expect(container.textContent).toBe('completed');
    await act(async () =>
      sessionA.resolve(backgroundAgentResolution('running')),
    );
    expect(container.textContent).toBe('completed');

    await act(async () => unmount());
    hookState.connection.sessionId = 'session-1';
  });

  // 【補足】長時間動くエージェントが running を 8 ラウンド返し続けても（健全な応答なので）エラー予算を
  // 消費せず、最後に終了通知を受けた確認で 500 が 1 回出ても失敗にせず、次の再試行で completed に
  // なることを検証する。健全な応答で予算を消費すると、長いタスクの完了直後の一時エラーで失敗扱いになる。
  it('keeps retry tolerance for the completion query of a long-running agent', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('running'),
    );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    // Drive the agent through the full backoff ladder while it answers
    // running; healthy rounds must not consume the failure budget.
    // エージェントが running と答え続ける間、バックオフの全段階を進める。健全なラウンドは失敗予算を消費してはならない。
    for (const delay of [
      3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000,
    ]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(8),
    );
    expect(container.textContent).toBe('pending');

    // The completion notification triggers the final query; a single transient
    // 500 there must recover rather than permanently fail the completed agent.
    // 完了通知が最後の問い合わせを起こす。そこで一時的な 500 が 1 回出ても、完了したエージェントを
    // 恒久的に失敗にせず回復しなければならない。
    hookState.resolveSubagentSession
      .mockRejectedValueOnce(
        new DaemonHttpError(500, { code: 'internal_error' }, 'server error'),
      )
      .mockResolvedValueOnce(backgroundAgentResolution('completed'));
    hookState.blocks = [
      ...hookState.blocks,
      baseBlock({
        id: 'terminal-notification',
        kind: 'assistant',
        text: '',
        meta: {
          source: 'background_notification',
          backgroundTask: {
            kind: 'agent',
            taskId: 'legacy-agent',
            status: 'completed',
          },
        },
      }),
    ];
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(9),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(10);
      expect(container.textContent).toBe('completed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】エラー予算はエージェントごとに数えることを検証する。A は毎回 500、B は running を返す場合、
  // 予算を使い切った A だけが failed になり、B はポーリングを続けて最終的に completed になる。
  it('fails only the erroring agent when the budget exhausts with several pending agents', async () => {
    vi.useFakeTimers();
    hookState.blocks = [
      backgroundAgentBlock('agent-a'),
      backgroundAgentBlock('agent-b'),
    ];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockImplementation(
      (_sessionId: string, callId: string) =>
        callId === 'agent-a'
          ? Promise.reject(
              new DaemonHttpError(
                500,
                { code: 'internal_error' },
                'server error',
              ),
            )
          : Promise.resolve(backgroundAgentResolution('running')),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer({
      allTools: true,
    });

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    expect(container.textContent).toBe('pending,pending');

    // Agent A errors every round while agent B answers running; once the
    // budget exhausts only the erroring agent is marked failed.
    // A は毎ラウンドエラーになり、B は running と答える。予算を使い切ったとき、失敗になるのはエラー中の A だけ。
    for (const delay of [
      3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000,
    ]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    await vi.waitFor(() => {
      expect(container.textContent).toBe('failed,pending');
    });

    // A's failure shrinks the pending set, opening a fresh retry scope: the
    // healthy sibling keeps polling and still reconciles terminal.
    // A の失敗で実行中集合が縮み、新しい再試行の範囲（scope）が始まる: 健全な兄弟 B はポーリングを続け、
    // 最終的に終了状態が確定する。
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenLastCalledWith(
        'session-1',
        'agent-b',
      ),
    );
    hookState.resolveSubagentSession.mockImplementation(
      (_sessionId: string, callId: string) =>
        callId === 'agent-b'
          ? Promise.resolve(backgroundAgentResolution('completed'))
          : Promise.reject(
              new DaemonHttpError(
                500,
                { code: 'internal_error' },
                'server error',
              ),
            ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(container.textContent).toBe('failed,completed');
    });

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】A が予算を使い切るちょうどそのラウンドで、健全な B に一時エラー（blip）が 1 回だけ起きても、
  // B は自分の連続エラー回数が 1 なので失敗にならないことを検証する（A の予算切れに巻き込まれない）。
  it('does not fail a healthy sibling that blips when another agent exhausts the budget', async () => {
    vi.useFakeTimers();
    hookState.blocks = [
      backgroundAgentBlock('agent-a'),
      backgroundAgentBlock('agent-b'),
    ];
    hookState.resolveSubagentSession.mockReset();
    let bCalls = 0;
    hookState.resolveSubagentSession.mockImplementation(
      (_sessionId: string, callId: string) => {
        if (callId === 'agent-a') {
          return Promise.reject(
            new DaemonHttpError(
              500,
              { code: 'internal_error' },
              'server error',
            ),
          );
        }
        bCalls += 1;
        // Agent B answers running for seven rounds and has a single
        // transient blip exactly in the round that exhausts agent A.
        // B は 7 ラウンド running と答え、A が予算を使い切るまさにそのラウンドで 1 回だけ一時的エラーになる。
        return bCalls === 8
          ? Promise.reject(
              new DaemonHttpError(
                500,
                { code: 'internal_error' },
                'server error',
              ),
            )
          : Promise.resolve(backgroundAgentResolution('running'));
      },
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer({
      allTools: true,
    });

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    for (const delay of [
      3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000,
    ]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    await vi.waitFor(() => {
      expect(container.textContent).toBe('failed,pending');
    });

    // B's own consecutive-error count is one, so it keeps polling on a
    // fresh scope and still reconciles terminal.
    // B 自身の連続エラー回数は 1 なので、新しい範囲でポーリングを続け、最終的に終了状態が確定する。
    hookState.resolveSubagentSession.mockImplementation(
      (_sessionId: string, callId: string) =>
        callId === 'agent-b'
          ? Promise.resolve(backgroundAgentResolution('completed'))
          : Promise.reject(
              new DaemonHttpError(
                500,
                { code: 'internal_error' },
                'server error',
              ),
            ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() => {
      expect(container.textContent).toBe('failed,completed');
    });

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】埋め込み先（ホスト）が接続を保ったままクライアントオブジェクトを差し替えた場合、
  // 1) 同じラウンドを二重に数えず新しい問い合わせを発行すること
  // 2) 差し替えで即時に走ったラウンドは予算を消費せず、実時間間隔のエラーだけで 8 回分の予算を使い切る
  //    （合計 9 回目の呼び出しで failed）ことを検証する。
  // try/finally で、失敗しても共有の hookState.client などを必ず元に戻す。
  it('keeps the full retry budget when the client identity changes between rounds', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(500, { code: 'internal_error' }, 'server error'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalClient = hookState.client;
    const { container, render, unmount } = mountStatusConsumer();

    try {
      await act(async () => render());
      await vi.waitFor(() =>
        expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
      );
      expect(container.textContent).toBe('pending');

      // The embedding host swaps the client identity while staying
      // connected. The settled round was already processed, so the hook must
      // issue a fresh query instead of attaching a second handler to the
      // cached promise and counting the same round twice.
      // 埋め込み先のホストが、接続を保ったままクライアントの同一性（参照）を差し替える。決着済みの
      // ラウンドはすでに処理されているので、フックはキャッシュされた Promise に 2 つ目のハンドラを
      // 付けて同じラウンドを 2 回数えるのではなく、新しい問い合わせを発行しなければならない。
      hookState.client = {
        resolveSubagentSession: hookState.resolveSubagentSession,
      };
      await act(async () => render());
      await vi.waitFor(() =>
        expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
      );
      expect(container.textContent).toBe('pending');

      // The immediate identity-triggered round is inside the pacing window,
      // so only wall-clock-paced errors consume the documented budget.
      // 同一性の変化で即時に起きたラウンドは間隔調整の期間内なので、規定の予算を消費するのは
      // 実時間の間隔に沿ったエラーだけ。
      for (const delay of [
        6_000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000,
      ]) {
        await act(async () => vi.advanceTimersByTimeAsync(delay));
      }
      await vi.waitFor(() => {
        expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(9);
        expect(container.textContent).toBe('failed');
      });
    } finally {
      await act(async () => unmount());
      hookState.client = originalClient;
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】404 → running（成功）→ 404 → 404 の順に応答する場合、成功応答で不在回数がリセットされ
  // 猶予が再装填（re-arm）されるので、3 回目の 404 では pending のまま、4 回目で failed になることを検証する。
  it('re-arms the missing-agent grace after a successful response', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession
      .mockRejectedValueOnce(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', toolCallId: 'agent-call' },
          'not found',
        ),
      )
      .mockResolvedValueOnce(backgroundAgentResolution('running'))
      .mockRejectedValueOnce(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', toolCallId: 'agent-call' },
          'not found',
        ),
      )
      .mockRejectedValueOnce(
        new DaemonHttpError(
          404,
          { code: 'session_not_found', toolCallId: 'agent-call' },
          'not found',
        ),
      );
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    // Round 2 answers running, resetting the miss counter.
    // ラウンド 2 は running と答え、不在カウンターをリセットする。
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(2),
    );
    expect(container.textContent).toBe('pending');

    // Round 3 misses again, but the earlier success re-armed the grace, so a
    // single fresh miss stays pending instead of failing.
    // ラウンド 3 は再び不在だが、直前の成功で猶予が再装填されているので、新しい 1 回の不在では失敗せず pending のまま。
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(3),
    );
    expect(container.textContent).toBe('pending');

    // Round 4 is the second miss of the fresh window and fails the agent.
    // ラウンド 4 は新しい期間での 2 回目の不在なので、エージェントを失敗にする。
    await act(async () => vi.advanceTimersByTimeAsync(12_000));
    await vi.waitFor(() => {
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(4);
      expect(container.textContent).toBe('failed');
    });

    await act(async () => unmount());
    vi.useRealTimers();
  });

  // 【補足】猶予内で許容された 404 は（直後に成功応答が来るなら）エラー予算を消費しないことを検証する。
  // 404 と running を交互に 20 ラウンド返しても（予算 8 を大きく超える回数）カードは pending のまま。
  it('does not consume the error budget for tolerated missing-agent misses', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    // Alternate in-grace 404 misses and healthy answers for far more rounds
    // than the error budget allows; each tolerated miss is followed by a
    // success, so none of them may accumulate toward exhaustion.
    // 猶予内の 404 不在と健全な応答を、エラー予算をはるかに超えるラウンド数だけ交互に返す。
    // 許容された不在のそれぞれの後に成功が続くので、どれも予算切れに向けて積み上がってはならない。
    for (let round = 0; round < 10; round += 1) {
      hookState.resolveSubagentSession
        .mockRejectedValueOnce(
          new DaemonHttpError(
            404,
            { code: 'session_not_found', toolCallId: 'agent-call' },
            'not found',
          ),
        )
        .mockResolvedValueOnce(backgroundAgentResolution('running'));
    }
    hookState.resolveSubagentSession.mockResolvedValue(
      backgroundAgentResolution('running'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    expect(container.textContent).toBe('pending');

    // Drive nineteen more rounds over the full backoff ladder; each step
    // advances exactly one retry so the alternating miss/success rounds
    // interleave with React's flushes.
    // バックオフの全段階にわたってさらに 19 ラウンド進める。各ステップでちょうど 1 回分の再試行だけ
    // 時間を進めるので、不在/成功が交互のラウンドが React の反映処理と交互に噛み合う。
    // 【補足】Math.min(3_000 * 2 ** round, 60_000) は「3 秒 × 2 の round 乗、ただし最大 60 秒」。
    for (let round = 0; round < 19; round += 1) {
      await act(async () =>
        vi.advanceTimersByTimeAsync(Math.min(3_000 * 2 ** round, 60_000)),
      );
    }
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(20),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  // 【補足】切断→再接続でエラー予算がリセットされることを検証する。予算切れ直前（7 回目まで）で
  // 再接続すると、次のエラー（8 回目）で failed にならず、新しいバックオフの段階が始まる。
  it('starts a fresh retry budget after a reconnect', async () => {
    vi.useFakeTimers();
    hookState.blocks = [backgroundAgentBlock('agent-call')];
    hookState.resolveSubagentSession.mockReset();
    hookState.resolveSubagentSession.mockRejectedValue(
      new DaemonHttpError(500, { code: 'internal_error' }, 'server error'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container, render, unmount } = mountStatusConsumer();

    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(1),
    );
    // Six retries take the budget to one transient error short of exhaustion.
    // 6 回の再試行で、予算は予算切れまであと 1 回の一時エラーという状態になる。
    for (const delay of [3_000, 6_000, 12_000, 24_000, 48_000, 60_000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(7),
    );
    expect(container.textContent).toBe('pending');

    // A reconnect resets the budget, so the next error opens a fresh ladder
    // instead of exhausting the pre-disconnect budget.
    // 再接続で予算がリセットされるので、次のエラーは切断前の予算を使い切るのではなく、新しい段階を始める。
    hookState.connection.status = 'disconnected';
    await act(async () => render());
    hookState.connection.status = 'connected';
    await act(async () => render());
    await vi.waitFor(() =>
      expect(hookState.resolveSubagentSession).toHaveBeenCalledTimes(8),
    );
    expect(container.textContent).toBe('pending');

    await act(async () => unmount());
    warnSpy.mockRestore();
    vi.useRealTimers();
  });
});

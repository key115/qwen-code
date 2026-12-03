// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割:
// assistant-turn-settlement.ts の AssistantTurnSettlementObserver（ターン完了の投影処理）のテスト。
// daemon から「プロンプト完了（prompt settled）」イベントが届いたとき、会話ログ（transcript）の
// ブロック列から「そのプロンプトの最終的な AI 回答」を正しく 1 つ選び、ホスト向けの公開イベント
// （WebShellAssistantTurnSettledEvent）として通知できるかを検証する。
// 主な観点: ツール呼び出しをまたいだ最終回答の選択、サブエージェント／システム通知／圧縮行／
// insight フレーム／空白だけのブロックの除外、ストリーミング中ブロックの扱い、他プロンプトとの混同防止、
// 公開フィールドの絞り込み。
// 【補足】通知キー (sessionId, promptId) は一度しか使えない（後から訂正できない）ため、
// 「間違った回答を公開しない」ことが多くのテストの主眼になっている。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { WebShellAssistantTurnSettledEvent } from './customization';
import type {
  DaemonPromptSettledEvent,
  DaemonPromptSettledListener,
} from './daemon/session/types';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される共有オブジェクトを作る。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、通常の変数はまだ初期化されておらず参照できない。
// harness はテストごとに書き換える「偽の接続状態」: sessionId（現在の接続セッション）、
// blocks（会話ログのブロック列）、listener（Observer が登録した完了イベントのリスナー）。
const harness = vi.hoisted(() => ({
  sessionId: undefined as string | undefined,
  blocks: [] as readonly unknown[],
  listener: undefined as ((event: unknown) => void) | undefined,
}));

// 【補足】daemon-react-sdk のフックをモックし、本物の daemon 接続なしで
// 「現在のセッション ID」と「transcript のスナップショット」を harness から返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({ sessionId: harness.sessionId }),
  useTranscriptStore: () => ({
    getSnapshot: () => ({ blocks: harness.blocks }),
  }),
}));

// 【補足】useDaemonPromptSettled をモックし、Observer が登録したリスナーを harness.listener に捕まえる。
// テストではこのリスナーを直接呼んで「プロンプト完了イベントが届いた」状況を再現する。
vi.mock('./daemon/session/DaemonSessionProvider.js', () => ({
  useDaemonPromptSettled: (listener: unknown) => {
    harness.listener = listener as (event: unknown) => void;
  },
}));

import { AssistantTurnSettlementObserver } from './assistant-turn-settlement';
import { cleanupReact, mountReact } from './test/reactHarness';

// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() 外の状態更新を警告するテスト環境として動く。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用の assistant（AI 応答）ブロックを作るファクトリ。
// init で promptId（どのプロンプトのブロックか）、parentToolCallId（サブエージェント所属か）、
// streaming（まだ生成途中か）、meta（通知種別など）を上書きできる。
// `as unknown as` は TypeScript の型チェックを迂回する二重キャスト（テスト用に必要最小限の
// フィールドだけで型を満たしたことにする。Java の無検査キャストに近い）。
function assistantBlock(
  id: string,
  text: string,
  init: {
    promptId?: string;
    parentToolCallId?: string;
    streaming?: boolean;
    meta?: Record<string, unknown>;
  } = {},
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    streaming: false,
    ...init,
  } as unknown as DaemonTranscriptBlock;
}

/**
 * The meta of a `/compress` result block: `source` stays `slash_command`, and
 * the renderer decides it is a system row from the payload keys (#12141).
 */
// 【補足】（上の JSDoc の訳）`/compress`（コンテキスト圧縮コマンド）の結果ブロックの meta。
// `source` は `slash_command` のままで、描画側はペイロードのキー（contextCompression）を見て
// システム行として扱うと判断する（#12141）。meta.source だけでは見分けられない例として使う。
function compressionMeta(): Record<string, unknown> {
  return {
    source: 'slash_command',
    contextCompression: {
      phase: 'done',
      originalTokenCount: 2123,
      newTokenCount: 58,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: true,
    },
  };
}

function toolBlock(id: string, toolCallId: string): DaemonTranscriptBlock {
  // The SDK reducer never stamps `promptId` on tool blocks, so a `promptId`
  // filter over raw blocks drops every tool call of the turn.
  // SDK の reducer はツールブロックに `promptId` を付与しない。そのため生のブロックを
  // `promptId` でフィルタすると、そのターンのツール呼び出しがすべて落ちてしまう。
  // 【補足】つまり tool ブロックは「promptId 無し」で作るのが実態どおり。
  return {
    id,
    kind: 'tool',
    toolCallId,
    title: 'Tool',
    status: 'completed',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as DaemonTranscriptBlock;
}

// 【補足】テスト用のユーザー発言（user）ブロックを作るファクトリ。ターン間の区切りとして使う。
function userBlock(
  id: string,
  text: string,
  promptId?: string,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'user',
    text,
    promptId,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as DaemonTranscriptBlock;
}

// 【補足】AssistantTurnSettlementObserver が完了イベントから公開イベントを正しく作るかの一連のテスト。
describe('assistant turn settlement projection', () => {
  let published: WebShellAssistantTurnSettledEvent[] = [];

  beforeEach(() => {
    published = [];
    harness.sessionId = 'session-1';
    harness.blocks = [];
    harness.listener = undefined;
  });

  afterEach(() => {
    cleanupReact();
  });

  // 【補足】共通手順:
  // 1. Observer をマウントし、onAssistantTurnSettled で公開されたイベントを published に集める。
  // 2. モックで捕まえたリスナーに完了イベントを act() 内で渡す（React の更新を確定させるため）。
  // 3. ちょうど 1 件公開されたことを確認し、その 1 件を返す。
  function mountAndSettle(event: DaemonPromptSettledEvent) {
    mountReact(
      <AssistantTurnSettlementObserver
        onAssistantTurnSettled={(settled) => {
          published.push(settled);
        }}
      />,
    );
    const listener = harness.listener as
      | DaemonPromptSettledListener
      | undefined;
    if (!listener) throw new Error('observer did not subscribe');
    act(() => {
      listener(event);
    });
    if (published.length !== 1) {
      throw new Error(
        `expected one published settlement, got ${published.length}`,
      );
    }
    return published[0]!;
  }

  // 【補足】ツール呼び出しをはさんでも、そのプロンプトの「最後の」回答ブロックが選ばれることを検証。
  // ツール前の「確認します」的な途中発言を最終回答と誤認しないため。
  it('publishes the final top-level assistant message across a tool boundary', () => {
    harness.blocks = [
      assistantBlock('assistant-1', 'Let me check.', {
        promptId: 'prompt-live',
      }),
      toolBlock('tool-2', 'call-1'),
      assistantBlock('assistant-3', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    // Not the pre-tool block: the backward scan takes this prompt's last
    // non-empty top-level block, whatever sits between them.
    // ツール前のブロックではない。逆方向の走査は、間に何があっても、このプロンプトの
    // 最後の「空でないトップレベル」ブロックを採用する。
    expect(settled).toEqual({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
      message: {
        id: 'assistant-3',
        content: 'The answer is 42.',
        isStreaming: false,
        timestamp: 1,
      },
    });
  });

  // 【補足】サブエージェント（parentToolCallId を持つブロック）の発言はターンの回答ではないことを検証。
  // サブエージェントの出力は親のツール呼び出しの一部であり、ユーザーへの最終回答ではないため。
  it('does not return subagent-owned assistant text as the turn answer', () => {
    harness.blocks = [
      assistantBlock('assistant-1', 'Delegating now.', {
        promptId: 'prompt-live',
      }),
      toolBlock('tool-2', 'call-1'),
      assistantBlock('assistant-3', 'subagent final text', {
        promptId: 'prompt-live',
        parentToolCallId: 'call-1',
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toMatchObject({
      id: 'assistant-1',
      content: 'Delegating now.',
    });
  });

  it('does not publish a prompt-stamped vision bridge notice as the turn answer', () => {
    // `emitVisionBridgeNotice` sends `role: 'assistant'` with
    // `qwenDiscreteMessage: true`, so the notice survives as its own top-level
    // assistant block and the bridge stamps it with this prompt's id. The
    // renderer shows it as a `role: 'system'` notice, never as the answer, so
    // it must not win the backward scan — dropping either `meta.source` term
    // from the guard turns this red.
    //
    // 日本語
    // `emitVisionBridgeNotice` は `role: 'assistant'` かつ `qwenDiscreteMessage: true` で送るため、
    // この通知は独立したトップレベルの assistant ブロックとして残り、bridge がこのプロンプトの id を付ける。
    // 描画側はこれを回答ではなく `role: 'system'` の通知として表示するので、逆方向走査で選ばれては
    // ならない。ガード条件から `meta.source` の項のどちらかを外すと、このテストが失敗する。
    // 【補足】vision bridge = 画像を扱えないモデル向けに画像を変換する仕組みの通知。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
      assistantBlock('notice-2', 'Vision bridge: converted 1 image', {
        promptId: 'prompt-live',
        meta: { source: 'vision_bridge_notice' },
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });

    // A turn that ends before the model produces any assistant text (cancel
    // right after the notice, `max_tokens` with no stream, hard `turn_error`)
    // leaves the notice as the only stamped block. Publishing it would certify
    // a system notice as an answer that never existed, uncorrectably.
    //
    // 日本語
    // モデルが assistant テキストを出す前にターンが終わる場合（通知直後のキャンセル、
    // ストリーム無しの `max_tokens`、致命的な `turn_error`）は、通知だけがスタンプ済みブロックとして残る。
    // それを公開すると、存在しなかった回答としてシステム通知を「確定」させてしまい、訂正もできない。
    // 【補足】このため message プロパティ自体を付けずに通知することを検証する。
    cleanupReact();
    published = [];
    harness.blocks = [
      assistantBlock('notice-1', 'Vision bridge: converted 1 image', {
        promptId: 'prompt-live',
        meta: { source: 'vision_bridge_notice' },
      }),
    ];

    const noticeOnly = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'cancelled',
      stopReason: 'cancelled',
    });

    expect(noticeOnly).not.toHaveProperty('message');
  });

  it('does not publish a prompt-stamped background notification as the turn answer', () => {
    // The inline drain of `#takeCurrentTurnBackgroundParts` runs inside the
    // foreground turn, so `bridgeClient` stamps the summary with the
    // foreground prompt's id even though it renders as a system notice.
    // `#takeCurrentTurnBackgroundParts` のインライン処理（バックグラウンド結果の吸い出し）は
    // フォアグラウンドのターン内で走るため、`bridgeClient` はそのサマリーにフォアグラウンドの
    // プロンプト id を付ける。表示上はシステム通知なので、回答として公開してはならない。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
      assistantBlock('assistant-2', 'Background task finished', {
        promptId: 'prompt-live',
        meta: { source: 'background_notification' },
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('does not publish a prompt-stamped compression line as the turn answer', () => {
    // `/compress` stamps its result block with the foreground prompt's id, and
    // the renderer shows it as a `role: 'system'` row. Its `meta.source` is
    // `slash_command`, so a `meta.source` exclusion list cannot see it — the
    // guard has to ask the adapter. Reverting it to that list turns this red.
    // `/compress` はその結果ブロックにフォアグラウンドのプロンプト id を付け、描画側は
    // `role: 'system'` の行として表示する。`meta.source` は `slash_command` なので、
    // `meta.source` の除外リスト方式では見分けられない。ガードはアダプター
    // （assistantBlockRendersAsSystemNotice）に問い合わせる必要がある。除外リスト方式に戻すとこのテストが失敗する。
    harness.blocks = [
      assistantBlock('assistant-1', 'Real answer text.', {
        promptId: 'prompt-live',
      }),
      assistantBlock('assistant-5', 'Context compressed (~2123 -> ~58).', {
        promptId: 'prompt-live',
        meta: compressionMeta(),
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'Real answer text.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('publishes no message when a compression line is the only stamped block', () => {
    // A turn that ends on the compression itself (cancel or `turn_error` right
    // after it) leaves no answer to publish. Certifying the system row as one
    // is unrecoverable: `publishPromptSettlement` burns the key first.
    // 圧縮そのもので終わったターン（直後のキャンセルや `turn_error`）には公開すべき回答が無い。
    // システム行を回答として確定させると取り返しがつかない。`publishPromptSettlement` が
    // 先にキーを使用済みにするため。
    harness.blocks = [
      assistantBlock('assistant-5', 'Context compressed (~2123 -> ~58).', {
        promptId: 'prompt-live',
        meta: compressionMeta(),
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled).not.toHaveProperty('message');
  });

  it('skips a whitespace-only assistant block after a tool boundary', () => {
    // A whitespace-only block renders as nothing, so it must not win the
    // backward scan as the turn's final message and drop the substantive answer
    // one slot earlier.
    // 空白だけのブロックは何も表示されないので、逆方向走査でターンの最終メッセージとして選ばれ、
    // 1 つ前にある本来の回答を押しのけてはならない。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
      toolBlock('tool-2', 'call-1'),
      assistantBlock('assistant-3', '   ', { promptId: 'prompt-live' }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('does not publish an insight payload-only block as the turn answer', () => {
    // The renderer strips insight protocol frames, so a block whose only
    // content is such a frame (`/insight` progress/ready) produces no
    // assistant text. Publishing its raw text would hand the host protocol
    // JSON as the turn's final answer, permanently, while the real answer one
    // slot earlier is never published.
    // 描画側は insight プロトコルのフレームを取り除くため、そのフレームだけを中身に持つブロック
    // （`/insight` の progress/ready）は assistant テキストを生まない。その生テキストを公開すると、
    // ホストにプロトコルの JSON をターンの最終回答として恒久的に渡してしまい、1 つ前の本当の回答は
    // 公開されないままになる。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
      assistantBlock(
        'assistant-2',
        '{"insight_ready":{"path":"/tmp/report.md"}}',
        { promptId: 'prompt-live' },
      ),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('strips insight frames from a glued final block', () => {
    // A block carrying an insight frame glued to trailing text renders to just
    // that trailing text, so the published content must match the renderer's
    // output rather than carry the raw frame alongside it.
    // insight フレームの後ろにテキストがくっついたブロックは、その後ろのテキストだけが表示される。
    // よって公開する content も描画結果に合わせ、生のフレームを含めてはならない。
    harness.blocks = [
      assistantBlock(
        'assistant-1',
        '{"insight_ready":{"path":"/tmp/report.md"}} after',
        { promptId: 'prompt-live' },
      ),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'after',
      isStreaming: false,
      timestamp: 1,
    });
  });

  // 【補足】別セッションの完了イベントでは、現在表示中のセッションのブロックを回答として添付しないことを検証。
  // （分割表示などで複数セッションが並ぶ場合に、他セッションの回答を取り違えないため）
  it('omits the message for a settlement from another session', () => {
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-other',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled).not.toHaveProperty('message');
  });

  it('does not settle a streaming assistant block as the turn answer', () => {
    // This prompt's own final block is still open. Streaming means "not yet
    // settled" rather than "keep looking": the settlement key is burned once,
    // so publishing a fragment here could never be corrected afterwards.
    // このプロンプト自身の最終ブロックがまだ開いている（生成途中）。ストリーミング中は
    // 「探し続けよ」ではなく「まだ確定していない」を意味する。完了キーは一度しか使えないので、
    // ここで断片を公開すると後から訂正できない。
    harness.blocks = [
      assistantBlock(
        'assistant-1',
        '{"insight_progress":{"stage":"planning","progress":0.5}} after',
        { promptId: 'prompt-live', streaming: true },
      ),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled).not.toHaveProperty('message');
  });

  it('publishes this prompt its own final message while a later prompt streams', () => {
    // The next turn is still typing, but its block is stamped `prompt-other`
    // and so is never a candidate here. This turn's own final text is finished
    // and attributable, so withholding it would leave a `completed` turn with no
    // message — and no corrected callback can follow.
    // 次のターンはまだ入力（生成）中だが、そのブロックには `prompt-other` が付いているので
    // ここでは候補にならない。このターン自身の最終テキストは完了済みで帰属も明確なので、
    // 公開を保留すると `completed` なのにメッセージ無しのターンになり、訂正のコールバックも来ない。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-live',
      }),
      assistantBlock('assistant-2', 'next turn still typing', {
        promptId: 'prompt-other',
        streaming: true,
      }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('publishes this prompt its own final message past a finished unstamped sibling', () => {
    // Goal-runtime and background-notification turns never cross the
    // `session/prompt` boundary that sets `entry.activePromptId`, so their
    // frames are forwarded unstamped (`bridgeClient.ts:1066-1071`) and nothing
    // can backfill a block that already finished (`sdk-typescript
    // daemon/ui/transcript.ts:836-840`). The sibling is therefore foreign, but
    // `assistant-1` satisfies every term of the selection — top-level, stamped
    // `prompt-A`, non-empty — so this `completed` turn publishes its own answer.
    // Asserted on exact content, not presence: glued text must fail here.
    //
    // 日本語
    // goal-runtime やバックグラウンド通知のターンは、`entry.activePromptId` を設定する
    // `session/prompt` の境界を通らないため、そのフレームは promptId 無しで転送され
    // （`bridgeClient.ts:1066-1071`）、完了済みのブロックを後から補完する手段も無い
    // （`sdk-typescript daemon/ui/transcript.ts:836-840`）。したがってこの兄弟ブロックは他ターンのものだが、
    // `assistant-1` は選択条件（トップレベル、`prompt-A` 付き、空でない）をすべて満たすので、
    // この `completed` ターンは自分の回答を公開する。
    // 存在ではなく内容を完全一致で検証する: 結合されたテキストならここで失敗しなければならない。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-A',
      }),
      assistantBlock('assistant-2', 'goal turn text'),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-A',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('publishes this prompt its own final message past an unstamped streaming sibling', () => {
    // The unstamped sibling is still open, so a later delta can yet stamp it —
    // but it is not this prompt's block, and `prompt-A`'s own final text is
    // finished. The foreign partial text must not be published as this turn's
    // answer, and its presence must not cost this turn its settlement.
    // promptId 無しの兄弟ブロックはまだ開いているので、後続の差分で id が付く可能性はある。
    // しかしそれはこのプロンプトのブロックではなく、`prompt-A` 自身の最終テキストは完了している。
    // 他ターンの途中テキストを回答として公開してはならず、その存在のせいでこのターンの完了通知が
    // 失われてもならない。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-A',
      }),
      assistantBlock('assistant-2', 'still typing', { streaming: true }),
    ];

    const settled = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-A',
      outcome: 'completed',
      stopReason: 'end_turn',
    });

    expect(settled.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('gives two adjacent prompts their own messages, never a merged one', () => {
    // A continuation carries no user prompt to echo (`bridge.ts` skips
    // `echoPromptToSessionBus` when `isContinue`), so two top-level assistant
    // blocks with different `promptId`s land adjacent with nothing between them
    // and the render adapter merges them into ONE message that keeps the first
    // block's `id` and concatenates both texts. Selecting on the blocks keeps
    // each turn's own: distinct ids, and neither carrying the other's text.
    //
    // 日本語
    // 継続（continuation）ターンにはエコーすべきユーザープロンプトが無い（`isContinue` のとき
    // `bridge.ts` は `echoPromptToSessionBus` を省略する）。そのため異なる `promptId` を持つ
    // トップレベル assistant ブロック 2 つが間に何も挟まず隣接し、描画アダプターはそれらを
    // 1 つのメッセージに結合する（先頭ブロックの `id` を保ち、両方のテキストを連結）。
    // ブロック単位で選択すれば各ターンは自分のものを得る: id は別々で、互いのテキストを含まない。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-A',
      }),
      assistantBlock('assistant-2', 'next turn text', { promptId: 'prompt-B' }),
    ];

    const settledA = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-A',
      outcome: 'completed',
      stopReason: 'end_turn',
    });
    expect(settledA.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });

    cleanupReact();
    published = [];
    const settledB = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-B',
      outcome: 'completed',
      stopReason: 'end_turn',
    });
    // Not A's message id, and not the glued content: B must never inherit a
    // message that also carries A's text.
    // A のメッセージ id でも結合済みの内容でもないこと: B が A のテキストを含むメッセージを
    // 引き継いではならない。
    expect(settledB.message).toEqual({
      id: 'assistant-2',
      content: 'next turn text',
      isStreaming: false,
      timestamp: 1,
    });
  });

  it('still publishes each turn its own message when a user echo separates them', () => {
    // The ordinary shape — a user echo between the two assistant blocks. Each
    // prompt gets its own message id and its own text.
    // 通常の形（2 つの assistant ブロックの間にユーザー発言のエコーがある）。各プロンプトが
    // それぞれ自分のメッセージ id と自分のテキストを得る。
    harness.blocks = [
      assistantBlock('assistant-1', 'The answer is 42.', {
        promptId: 'prompt-A',
      }),
      userBlock('user-2', 'and next?', 'prompt-B'),
      assistantBlock('assistant-3', 'next turn text', { promptId: 'prompt-B' }),
    ];

    const settledA = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-A',
      outcome: 'completed',
      stopReason: 'end_turn',
    });
    expect(settledA.message).toEqual({
      id: 'assistant-1',
      content: 'The answer is 42.',
      isStreaming: false,
      timestamp: 1,
    });

    cleanupReact();
    published = [];
    const settledB = mountAndSettle({
      sessionId: 'session-1',
      promptId: 'prompt-B',
      outcome: 'completed',
      stopReason: 'end_turn',
    });
    expect(settledB.message).toEqual({
      id: 'assistant-3',
      content: 'next turn text',
      isStreaming: false,
      timestamp: 1,
    });
  });

  // 【補足】ホスト向け公開型に宣言されたフィールドだけを通知することを検証。
  // 内部イベントの項目（errorKind, error.loopType など）がホストへ漏れると、公開 API の契約が
  // 意図せず広がってしまうため。
  it('publishes only the fields the host contract declares', () => {
    harness.blocks = [];
    // Internal-only widening: a field added to the internal event (and to no
    // public type) must not reach hosts, at the top level or inside `error`.
    // 内部だけの拡張: 内部イベントに追加された（公開型には無い）フィールドは、トップレベルでも
    // `error` の中でもホストに届いてはならない。
    const internalEvent = {
      sessionId: 'session-1',
      promptId: 'prompt-live',
      outcome: 'failed',
      errorKind: 'loop_detected',
      error: {
        message: 'Loop detected',
        code: 'turn_error',
        loopType: 'tool_loop',
      },
    } as unknown as DaemonPromptSettledEvent;

    const settled = mountAndSettle(internalEvent);

    expect(Object.keys(settled).sort()).toEqual([
      'error',
      'outcome',
      'promptId',
      'sessionId',
    ]);
    expect(settled).not.toHaveProperty('errorKind');
    expect(settled.error).toEqual({
      message: 'Loop detected',
      code: 'turn_error',
    });
  });
});

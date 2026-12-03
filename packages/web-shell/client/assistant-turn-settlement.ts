/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useConnection,
  useTranscriptStore,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { useDaemonPromptSettled } from './daemon/session/DaemonSessionProvider.js';
import type { DaemonPromptSettledEvent } from './daemon/session/types.js';
import type {
  WebShellAssistantMessageInfo,
  WebShellAssistantTurnSettledEvent,
} from './customization.js';
import {
  assistantBlockRendersAsSystemNotice,
  assistantVisibleTextOf,
} from './adapters/transcriptToMessages.js';

// 【補足】このファイルの役割:
// AI の応答ターン（ユーザーが送ったプロンプト 1 回分の処理）が完了（settle）したときに、
// 埋め込み先のホストアプリへ「ターン完了イベント」を通知するための投影（projection）処理。
// - daemon（バックエンド）から来る内部イベント DaemonPromptSettledEvent を受け取り、
//   ホスト向けの公開型 WebShellAssistantTurnSettledEvent（customization.ts で定義）に変換する。
// - その際、トランスクリプト（会話ログのブロック列）から「このプロンプトの最終的な AI 回答テキスト」を探して添付する。
// 呼び出し元: client/App.tsx（useAssistantTurnSettlementProjection）、
// client/components/SplitView.tsx（AssistantTurnSettlementObserver、分割表示の各ペイン用）。

// 【補足】ホストが渡すコールバックの型。Java でいう関数型インターフェース（Consumer<Event>）に相当。
type AssistantTurnSettledHandler = (
  event: WebShellAssistantTurnSettledEvent,
) => void;

function getSettledAssistantMessage(
  blocks: readonly DaemonTranscriptBlock[],
  promptId: string,
): WebShellAssistantMessageInfo | undefined {
  // 【補足】blocks（会話ログ全体）から、promptId に対応するターンの「最後に表示される AI 回答」を返す。
  // 見つからない／まだストリーミング中なら undefined（＝メッセージ無しで通知する）。
  // Select at the block layer, by identity: `blocks` is the array the reducer
  // stamps `promptId` on, so this prompt's final assistant block is read off it
  // directly. Deriving it from the render adapter instead needs ownership
  // reconstructed from `sourceBlockIds` (the adapter drops `promptId`) and
  // inherits the adapter's merge of consecutive top-level assistant blocks,
  // which crosses turn boundaries — a continuation carries no user echo to
  // separate them (`acp-bridge/src/bridge.ts:10582`). Every block shape this
  // module did not hand-model then became a way to publish a foreign turn's
  // text, an earlier non-final message of this turn, or nothing at all, under a
  // `(sessionId, promptId)` key that is burned before the listener runs. The
  // exclusion terms below are the SDK's own for this exact question
  // (`sdk-typescript` `daemon/ui/transcript.ts`,
  // `findFinalVisibleAssistantForPrompt`), kept local because exporting it
  // would widen the `@qwen-code/sdk/daemon` public surface.
  //
  // 日本語
  // 選択はブロック層で、同一性（identity）によって行う。`blocks` は reducer が `promptId` を
  // 付与する配列そのものなので、このプロンプトの最終 assistant ブロックを直接読み取れる。
  // 代わりに描画用アダプター（render adapter）から導出しようとすると、アダプターは `promptId` を
  // 落としてしまうため `sourceBlockIds` から所有関係を再構築する必要があり、さらにアダプターが行う
  // 「連続するトップレベル assistant ブロックの結合」も引き継いでしまう。この結合はターン境界を
  // またぐ（継続ターンには区切りとなるユーザー発言のエコーが無い。`acp-bridge/src/bridge.ts:10582`）。
  // その結果、このモジュールが個別に想定していなかったブロック形状がすべて、他ターンのテキスト、
  // このターンの最終でない途中メッセージ、あるいは何も無しを、`(sessionId, promptId)` キーで
  // 公開してしまう原因になっていた（このキーはリスナー実行前に「使用済み」になるため訂正不可）。
  // 以下の除外条件は、まさに同じ問いに対する SDK 自身の条件（`sdk-typescript` の
  // `daemon/ui/transcript.ts` にある `findFinalVisibleAssistantForPrompt`）と同じもの。
  // それを export すると `@qwen-code/sdk/daemon` の公開 API が広がるため、ここにローカルで持つ。
  //
  // 【補足】末尾（最新）から逆順に走査し、条件に合う最初のブロックを「最終回答」とみなす。
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    // A subagent block belongs to its parent tool call; an unstamped block
    // belongs to a turn that never crossed the `session/prompt` boundary
    // setting `entry.activePromptId` (goal-runtime) or to restored history,
    // which is unstamped by construction; a block stamped with another prompt
    // id belongs to that prompt. A notice this package renders as
    // `role: 'system'` is not an answer either, even though the bridge stamps
    // it with the foreground prompt's id: an inline background-notification
    // drain, the pre-model vision-bridge notice and a `/compress` line all are.
    // The adapter is asked which those are rather than a `meta.source` list
    // consulted, because the renderer does not decide it that way: the
    // compression notice is recognised by payload keys while its `meta.source`
    // is `slash_command`. None is this answer.
    //
    // 日本語
    // サブエージェントのブロックは親のツール呼び出しに属する。promptId 未付与のブロックは、
    // `entry.activePromptId` を設定する `session/prompt` 境界を通らなかったターン（goal-runtime）か、
    // 構造上 promptId を持たない復元済み履歴に属する。別の promptId が付いたブロックはそのプロンプトのもの。
    // また、このパッケージが `role: 'system'` として描画する通知も回答ではない。ブリッジが
    // フォアグラウンドのプロンプト id を付けていても同様で、インラインのバックグラウンド通知の排出、
    // モデル呼び出し前の vision-bridge 通知、`/compress` の行がそれに当たる。
    // どれが通知かは `meta.source` の一覧で判定せずアダプターに問い合わせる。描画側がそういう判定を
    // していないため（圧縮通知はペイロードのキーで識別され、その `meta.source` は `slash_command`）。
    // いずれもこのターンの回答ではない。
    if (
      block?.kind !== 'assistant' ||
      block.parentToolCallId !== undefined ||
      block.promptId !== promptId ||
      assistantBlockRendersAsSystemNotice(block)
    ) {
      continue;
    }
    // Still streaming means "not yet settled", not "keep looking": publishing
    // partial text is unrecoverable, as no corrected callback can follow.
    // 日本語: ストリーミング中は「まだ確定していない」という意味であり「さらに前を探す」ではない。
    // 途中のテキストを公開すると、後から訂正版のコールバックを送れないため取り返しがつかない。
    if (block.streaming) return undefined;
    // The renderer strips insight protocol frames from assistant block text,
    // so the raw `block.text` is not the message a host would see. A
    // payload-only block (an `/insight` progress/ready frame) renders to no
    // assistant text, so the substantive answer one slot earlier is still this
    // turn's final visible message — publishing the raw frame would leak
    // protocol JSON as the answer.
    //
    // 日本語
    // 描画側は assistant ブロックのテキストから insight プロトコルのフレームを取り除くので、
    // 生の `block.text` はホストが目にするメッセージと一致しない。ペイロードだけのブロック
    // （`/insight` の progress/ready フレーム）は表示テキストが空になるので、その 1 つ前にある
    // 実質的な回答が依然としてこのターンの最終表示メッセージとなる。生フレームを公開すると
    // プロトコルの JSON を回答として漏らしてしまう。
    const visibleText = assistantVisibleTextOf(block.text);
    if (visibleText.length === 0) continue;
    return {
      id: block.id,
      content: visibleText,
      isStreaming: block.streaming,
      timestamp: block.serverTimestamp ?? block.clientReceivedAt,
    };
  }
  return undefined;
}

function projectAssistantTurnSettlement(
  event: DaemonPromptSettledEvent,
  currentSessionId: string | undefined,
  blocks: readonly DaemonTranscriptBlock[],
): WebShellAssistantTurnSettledEvent {
  // 【補足】内部イベントをホスト公開用イベントへ変換する。
  // 現在表示中のセッションと同じセッションのイベントのときだけ、ストアの blocks から回答を探す
  // （別セッションの blocks はこのストアに無いので、探すと誤ったテキストを拾う恐れがある）。
  const message =
    currentSessionId === event.sessionId
      ? getSettledAssistantMessage(blocks, event.promptId)
      : undefined;
  // Field by field, not by spread: the published host contract only widens
  // through a deliberate edit here, so an internal-only field added to
  // `DaemonPromptSettledEvent` cannot silently reach every host.
  //
  // 日本語
  // スプレッド（`...event`）でまとめてコピーせず、フィールドを 1 つずつ詰める。公開しているホスト向け
  // 契約はここを意図的に編集したときだけ広がるので、`DaemonPromptSettledEvent` に内部専用フィールドが
  // 追加されても、黙ってすべてのホストに漏れることがない。
  // 【補足】`...(cond ? { key: v } : {})` は「条件が真のときだけプロパティを追加する」TS/JS の定番イディオム。
  // undefined の値を持つキー自体を作らないため、ホスト側で `'stopReason' in event` などが正しく働く。
  return {
    sessionId: event.sessionId,
    promptId: event.promptId,
    outcome: event.outcome,
    ...(event.stopReason !== undefined ? { stopReason: event.stopReason } : {}),
    ...(event.error
      ? {
          error: {
            message: event.error.message,
            ...(event.error.code !== undefined
              ? { code: event.error.code }
              : {}),
          },
        }
      : {}),
    ...(message ? { message } : {}),
  };
}

// 【補足】React フック。onAssistantTurnSettled が渡されたときだけ daemon の「プロンプト完了」イベントを購読し、
// 変換したイベントでホストのコールバックを呼ぶ。undefined を渡すと購読しない。
// store.getSnapshot() はイベント発生時点の最新の blocks を読むため（レンダー時の値を閉じ込めない）。
export function useAssistantTurnSettlementProjection(
  onAssistantTurnSettled: AssistantTurnSettledHandler | undefined,
): void {
  const store = useTranscriptStore();
  const connection = useConnection();
  useDaemonPromptSettled(
    onAssistantTurnSettled
      ? (event) =>
          onAssistantTurnSettled(
            projectAssistantTurnSettlement(
              event,
              connection.sessionId,
              store.getSnapshot().blocks,
            ),
          )
      : undefined,
  );
}

// 【補足】上のフックをコンポーネントとして使うためのラッパー。何も描画しない（return null）。
// フックは条件付きで呼べないため、SplitView.tsx のようにペインごとに JSX で差し込みたい場所で使う。
export function AssistantTurnSettlementObserver({
  onAssistantTurnSettled,
}: {
  onAssistantTurnSettled: AssistantTurnSettledHandler;
}) {
  useAssistantTurnSettlementProjection(onAssistantTurnSettled);
  return null;
}

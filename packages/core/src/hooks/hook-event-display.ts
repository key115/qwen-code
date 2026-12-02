/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { HookEventName } from './types.js';

// 【補足】このファイルの役割: フックイベントごとに「UI でフックの進行状況をどう表示すべきか」のメタ情報を定義する表。
// - highFrequency: 1 ターン中に何度も発火するイベント（1 実行ごとに 1 行出すと画面が埋まる）。
// - hasDedicatedMessage: ブロック時に別の箇所が専用メッセージを出すので、フック側の「blocked」表示は重複になるイベント。
// packages/core/src/hooks/index.ts および core/src/index.ts から公開されている。
// このコミット時点では、テスト以外にこの表（highFrequency / hasDedicatedMessage）を読む箇所は見当たらない。
// 【推測】UI やプロトコル利用側（SDK など）が今後参照するための公開 API。

/** How a consumer should present hook progress for one event. （利用側が 1 つのイベントのフック進行状況をどう表示すべきか） */
export interface HookEventDisplayMeta {
  /**
   * The event fires many times within one turn, so a consumer must not add one
   * line per execution. Only MessageDisplay today: it fires for each debounced
   * chunk of a streaming reply (MESSAGE_DISPLAY_DEBOUNCE_MS, 200 ms), so up to
   * about five start/end pairs a second for every configured hook.
   *
   * 日本語
   * このイベントは 1 ターン中に何度も発火するので、利用側は 1 実行ごとに 1 行追加してはならない。
   * 現在は MessageDisplay のみ: ストリーミング応答のデバウンス（間引き）されたチャンクごとに発火する
   * （MESSAGE_DISPLAY_DEBOUNCE_MS = 200ms）ため、設定されたフック 1 つにつき毎秒最大約 5 組の開始/終了が発生する。
   */
  highFrequency: boolean;
  /**
   * A blocked outcome on this event already produces its own visible message,
   * so a consumer that also renders the hook's blocked outcome would say the
   * same thing twice. Each `true` below names the code that renders it.
   *
   * 日本語
   * このイベントでのブロック結果は、それ自体で見えるメッセージを生成済みなので、
   * 利用側がフックのブロック結果も描画すると同じことを 2 回言うことになる。
   * 下の表で `true` の各行には、そのメッセージを描画しているコードを記している。
   */
  hasDedicatedMessage: boolean;
}

// 【補足】凍結（Object.freeze）したメタ情報を作るヘルパー。凍結により実行時にも書き換え不可になる。
function meta(
  highFrequency: boolean,
  hasDedicatedMessage: boolean,
): Readonly<HookEventDisplayMeta> {
  return Object.freeze({ highFrequency, hasDedicatedMessage });
}

const ORDINARY = meta(false, false);

/**
 * Display metadata for every hook event. The Record type makes a new event a
 * compile error until it is classified here.
 *
 * 日本語
 * すべてのフックイベントの表示メタデータ。Record 型にしているので、新しいイベントを追加すると
 * ここで分類するまでコンパイルエラーになる（分類漏れを型で防ぐ仕組み）。
 * 【補足】`Record<HookEventName, ...>` は「HookEventName の全キーを必ず持つオブジェクト」型。
 * Java でいえば EnumMap の全キー網羅をコンパイラに検査させるイメージ。`[HookEventName.X]:` は計算プロパティ名。
 */
export const HOOK_EVENT_DISPLAY: Readonly<
  Record<HookEventName, Readonly<HookEventDisplayMeta>>
> = Object.freeze({
  // message-display-dispatcher.ts requests the event once per debounced chunk.
  // message-display-dispatcher.ts は、デバウンスされたチャンクごとにこのイベントを要求する。
  [HookEventName.MessageDisplay]: meta(true, false),
  // use-llm-stream.ts adds a `stop_hook_loop` history item.
  // use-llm-stream.ts が `stop_hook_loop` の履歴項目を追加する。
  [HookEventName.Stop]: meta(false, true),
  // use-llm-stream.ts adds a `user_prompt_submit_blocked` history item.
  // use-llm-stream.ts が `user_prompt_submit_blocked` の履歴項目を追加する。
  [HookEventName.UserPromptSubmit]: meta(false, true),
  // coreToolScheduler.ts fails the call with EXECUTION_DENIED and the reason.
  // coreToolScheduler.ts がツール呼び出しを EXECUTION_DENIED と理由付きで失敗させる。
  [HookEventName.PreToolUse]: meta(false, true),
  // formatUserPromptExpansionBlockedMessage is shown by every slash command
  // dispatcher (Ink, OpenTUI and non-interactive).
  //
  // 日本語
  // formatUserPromptExpansionBlockedMessage のメッセージは、すべてのスラッシュコマンドのディスパッチャー
  // （Ink、OpenTUI、非対話モード）で表示される。
  [HookEventName.UserPromptExpansion]: meta(false, true),
  // todoWrite.ts returns createBlockedTodoResult for the new item.
  // todoWrite.ts が新規項目に対して createBlockedTodoResult を返す。
  [HookEventName.TodoCreated]: meta(false, true),
  // todoWrite.ts returns createBlockedTodoResult for the completed item.
  // todoWrite.ts が完了項目に対して createBlockedTodoResult を返す。
  [HookEventName.TodoCompleted]: meta(false, true),
  // coreToolScheduler.ts shows an error only when the hook sets
  // `continue: false`, while progress reports `blocked` for `decision: block`
  // or `deny`. The two tests differ, so a blocked outcome has no message.
  //
  // 日本語
  // coreToolScheduler.ts がエラーを表示するのはフックが `continue: false` を設定したときだけだが、
  // 進行状況は `decision: block` / `deny` のときに `blocked` を報告する。両者の判定条件が異なるので、
  // ブロック結果には専用メッセージが無い（よって ORDINARY 扱い）。
  [HookEventName.PostToolUse]: ORDINARY,
  [HookEventName.PostToolUseFailure]: ORDINARY,
  [HookEventName.PostToolBatch]: ORDINARY,
  [HookEventName.Notification]: ORDINARY,
  [HookEventName.SessionStart]: ORDINARY,
  [HookEventName.SubagentStart]: ORDINARY,
  [HookEventName.SubagentStop]: ORDINARY,
  [HookEventName.PreCompact]: ORDINARY,
  [HookEventName.PostCompact]: ORDINARY,
  [HookEventName.SessionEnd]: ORDINARY,
  [HookEventName.SessionDelete]: ORDINARY,
  [HookEventName.PermissionRequest]: ORDINARY,
  [HookEventName.PermissionDenied]: ORDINARY,
  [HookEventName.StopFailure]: ORDINARY,
  [HookEventName.InstructionsLoaded]: ORDINARY,
  [HookEventName.FileChanged]: ORDINARY,
});

/**
 * Display metadata for one event. An event name this build does not know,
 * for example one that arrived over a protocol, is treated as ordinary: shown
 * once per execution, with no dedicated message.
 *
 * 日本語
 * 1 つのイベントの表示メタデータを返す。このビルドが知らないイベント名（例: プロトコル経由で届いたもの）は
 * 普通のイベントとして扱う: 1 実行ごとに 1 回表示し、専用メッセージは無いものとする。
 */
export function hookEventDisplay(
  eventName: HookEventName,
): Readonly<HookEventDisplayMeta> {
  return HOOK_EVENT_DISPLAY[eventName] ?? ORDINARY;
}

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: UI 履歴（HistoryItem[]）を調べる小さなユーティリティ群。
// - キャンセル時の自動復元（ESC で中断したとき、直前のプロンプトを入力欄に戻す）の判定
//   （isSyntheticHistoryItem / itemsAfterAreOnlySynthetic / findLastUserItemIndex）
//   → packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/hooks/use-llm-stream.ts から使用
// - プロンプト先頭の <system-reminder> を表示用に取り除く（stripLeadingSystemReminders）
// - ↑キーの履歴呼び出し用にユーザープロンプトの文字列を集める（realUserPromptTexts）
// - 思考（thought）表示のグループ化（buildThoughtHeadIdMap）→ MainContent.tsx などから使用

/**
 * Items that don't represent meaningful model output. Used by the
 * auto-restore-on-cancel flow to decide whether the just-submitted user
 * prompt can be rewound (no real response was produced) or must stay in
 * the transcript (the user already saw something worth keeping).
 *
 * Mirrors claude-code's `messagesAfterAreOnlySynthetic` (MessageSelector.tsx):
 * thoughts/info/error/etc. are non-meaningful; assistant text and tool runs
 * are meaningful.
 *
 * Every member of the {@link HistoryItemWithoutId} union must appear in
 * exactly one branch — the trailing `_exhaustive: never` line gives a
 * compile-time error when a new history item type is added without
 * being explicitly classified, so auto-restore can't silently break.
 *
 * 日本語
 * 意味のあるモデル出力を表さない項目かどうか。キャンセル時の自動復元の流れで、直前に送信した
 * ユーザープロンプトを巻き戻せる（実質的な応答が生成されていない）か、トランスクリプトに残すべき
 * （ユーザーが既に残す価値のあるものを見た）かを判断するのに使う。
 *
 * claude-code の `messagesAfterAreOnlySynthetic`（MessageSelector.tsx）を踏襲している:
 * 思考/情報/エラー等は意味のないもの、assistant のテキストとツール実行は意味のあるもの。
 *
 * {@link HistoryItemWithoutId} ユニオンのすべてのメンバーは、ちょうど 1 つの分岐に現れなければならない
 * — 末尾の `_exhaustive: never` の行により、新しい履歴アイテム型を明示的に分類せずに追加すると
 * コンパイルエラーになるので、自動復元が黙って壊れることはない。
 */
export function isSyntheticHistoryItem(
  item: HistoryItem | HistoryItemWithoutId,
): boolean {
  switch (item.type) {
    // Synthetic: system-generated notices that don't represent meaningful
    // model output or user action. Safe to wipe on auto-restore.
    //
    // `gemini_thought` / `gemini_thought_content` are deliberately
    // CLASSIFIED AS SYNTHETIC even though they're visible to the user:
    // (1) Claude Code's auto-restore behavior treats <thinking> output
    // identically — auto-restore fires when the model emitted thoughts
    // but no real `gemini_content` (i.e. the model was still reasoning
    // when the user cancelled);
    // (2) Promoting thoughts to MEANINGFUL would block restore on every
    // cancel-during-thinking case, which is exactly the case where
    // restore is most valuable (user wanted to abandon the in-flight
    // turn before any committed text). The user can still see the
    // thoughts in scrollback if the terminal preserves them; the
    // restore only affects the next ↑-history pull and prompt buffer.
    //
    // 日本語
    // 合成（synthetic）: 意味のあるモデル出力やユーザー操作を表さない、システム生成の通知。
    // 自動復元時に消しても安全。
    //
    // `gemini_thought` / `gemini_thought_content` は、ユーザーに見えているにもかかわらず
    // 意図的に「合成」に分類している:
    // (1) Claude Code の自動復元は <thinking> 出力を同じように扱う — モデルが思考は出力したが
    // 本当の `gemini_content` を出していない（つまりユーザーがキャンセルしたときモデルはまだ推論中だった）
    // 場合に自動復元が発動する。
    // (2) 思考を「意味あり」に格上げすると、思考中のキャンセルではいつも復元が妨げられるが、それこそ
    // 復元が最も役立つ場面である（ユーザーは確定したテキストが出る前に進行中のターンを捨てたかった）。
    // 端末がスクロールバックを保持していれば、ユーザーは思考を引き続き見られる。復元が影響するのは
    // 次の ↑ 履歴呼び出しとプロンプトバッファだけである。
    case 'info':
    case 'error':
    case 'warning':
    case 'success':
    case 'retry_countdown':
    case 'vision_notice':
    case 'notification':
    case 'tool_use_summary':
    case 'gemini_thought':
    case 'gemini_thought_content':
    case 'away_recap':
    case 'insight_progress':
    case 'user_prompt_submit_blocked':
    case 'stop_hook_loop':
    case 'stop_hook_system_message':
      return true;

    // Steer messages (mid-turn user injections) are typed 'user' but
    // carry sentToModel === false; treat them as synthetic so the
    // cancel handler can still do a full rewind when only a steer
    // follows the real prompt.
    //
    // 日本語
    // ステアメッセージ（ターン途中にユーザーが差し込む入力）は 'user' 型だが sentToModel === false を持つ。
    // 本物のプロンプトの後にステアしか続いていない場合でもキャンセル処理が完全な巻き戻しを行えるよう、
    // これらは合成として扱う。
    case 'user':
      return item.sentToModel === false;

    // Meaningful: user input, model text, tool runs, slash-command
    // results the user explicitly asked for. Auto-restore must bail
    // when any of these appear after the candidate user prompt.
    //
    // 日本語
    // 意味あり: ユーザー入力、モデルのテキスト、ツール実行、ユーザーが明示的に求めたスラッシュコマンドの結果。
    // 候補のユーザープロンプトの後にこれらが 1 つでもあれば、自動復元は中止しなければならない。
    case 'user_shell':
    case 'gemini':
    case 'gemini_content':
    case 'tool_group':
    case 'btw':
    case 'advisor':
    case 'memory_saved':
    case 'about':
    case 'help':
    case 'stats':
    case 'model_stats':
    case 'tool_stats':
    case 'skill_stats':
    case 'quit':
    case 'compression':
    case 'summary':
    case 'extensions_list':
    case 'tools_list':
    case 'skills_list':
    case 'mcp_status':
    case 'context_usage':
    case 'doctor':
    case 'diff_stats':
    case 'arena_agent_complete':
    case 'arena_session_complete':
    case 'goal_status':
    case 'goal_state':
      return false;

    default: {
      // Compile-time exhaustiveness — adding a new HistoryItem variant
      // without classifying it here triggers a TS2322 on this line.
      // At runtime any genuinely unknown type defaults to "meaningful"
      // (safe — auto-restore bails rather than wiping content).
      //
      // 日本語
      // コンパイル時の網羅性チェック — 新しい HistoryItem の種類をここで分類せずに追加すると、
      // この行で TS2322 エラーになる。実行時に本当に未知の型が来た場合は「意味あり」を既定とする
      // （安全側 — 内容を消すのではなく自動復元を中止する）。
      // 【補足】`void _exhaustive;` は「未使用変数」の lint/コンパイルエラーを避けるための参照。
      const _exhaustive: never = item;
      void _exhaustive;
      return false;
    }
  }
}

/**
 * Returns true when every item AFTER `fromIndex` is non-meaningful
 * (synthetic). An empty trailing slice also returns true.
 *
 * Used by the cancel handler: if the user hit ESC right after submitting
 * and the model produced nothing real, the prompt+trailing INFO can be
 * rewound and the prompt text restored to the input box — same UX as
 * claude-code (REPL.tsx auto-restore branch).
 *
 * 日本語
 * `fromIndex` より後のすべての項目が意味のないもの（合成）なら true を返す。後ろが空の場合も true。
 *
 * キャンセル処理で使う: ユーザーが送信直後に ESC を押し、モデルが実質的なものを何も生成していなければ、
 * プロンプトと後続の INFO を巻き戻し、プロンプトの文字列を入力欄に戻せる — claude-code
 * （REPL.tsx の自動復元分岐）と同じ UX。
 */
export function itemsAfterAreOnlySynthetic(
  history: readonly HistoryItem[],
  fromIndex: number,
): boolean {
  for (let i = fromIndex + 1; i < history.length; i++) {
    if (!isSyntheticHistoryItem(history[i])) return false;
  }
  return true;
}

/** Index of the last `user` (real prompt) item, or -1. （最後の `user`（本物のプロンプト）項目の位置。無ければ -1。ステアは除外） */
export function findLastUserItemIndex(history: readonly HistoryItem[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item.type === 'user' && item.sentToModel !== false) return i;
  }
  return -1;
}

/**
 * The user-authored text of a model-bound prompt, with the one-shot
 * `<system-reminder>` envelopes the TUI prepends left out.
 *
 * `handleFinalSubmit` folds recovered-agent, worktree-restore and
 * workflow-steering notices into the same string that is queued, sent to the
 * model, and rendered. The model must keep seeing them; the transcript, the
 * cross-session recall log and the cancel-restore buffer must not (#11553).
 * Only a leading run of complete envelopes is removed, so text the user typed
 * is never touched or swallowed, and a prompt that is nothing but envelopes
 * keeps its raw text rather than displaying as empty.
 *
 * 日本語
 * モデル向けプロンプトのうちユーザーが書いた部分を返す。TUI が先頭に付ける一回限りの
 * `<system-reminder>` の囲みは除く。
 *
 * `handleFinalSubmit` は、復旧したエージェント・worktree の復元・ワークフローの誘導（steering）の
 * 通知を、キューに積まれ・モデルに送られ・描画されるのと同じ文字列に織り込む。モデルはそれらを見続ける
 * 必要があるが、トランスクリプト、セッション横断の呼び出しログ、キャンセル時の復元バッファには
 * 出してはならない（#11553）。取り除くのは先頭に連続する「完全な」囲みだけなので、ユーザーが入力した
 * テキストに手を付けたり飲み込んだりすることはなく、囲みだけのプロンプトは空表示ではなく元の文字列を保つ。
 * 【補足】呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（スラッシュコマンド以外の送信時）。
 */
export function stripLeadingSystemReminders(text: string): string {
  let rest = text;
  while (rest.startsWith(SYSTEM_REMINDER_OPEN)) {
    const close = rest.indexOf(
      SYSTEM_REMINDER_CLOSE,
      SYSTEM_REMINDER_OPEN.length,
    );
    // Require the closing tag to end its own line (or the string), the shape
    // every producer emits; anything else is text the user typed.
    //
    // 日本語
    // 閉じタグがその行の末尾（または文字列の末尾）で終わっていることを要求する。これはすべての生成元が
    // 出力する形であり、それ以外はユーザーが入力したテキストとみなす。
    const after = close === -1 ? -1 : close + SYSTEM_REMINDER_CLOSE.length;
    if (after === -1 || (after < rest.length && rest[after] !== '\n')) {
      return text;
    }
    rest = rest.slice(after).replace(/^\n+/, '');
  }
  return rest.trim() === '' ? text : rest.trim();
}

// 【補足】下の realUserPromptTexts() は recallText（↑キー呼び出し用に保存された文字列）があればそれを優先する。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx、packages/cli/src/ui/opentui/opentui-app-shell.tsx など。

/** Texts of real (non-steer) user prompts in `history`, oldest-first. （`history` 内の本物の（ステアでない）ユーザープロンプトの文字列を古い順に返す） */
export function realUserPromptTexts(history: readonly HistoryItem[]): string[] {
  return history
    .filter(
      (item): item is HistoryItem & { type: 'user'; text: string } =>
        item.type === 'user' &&
        item.sentToModel !== false &&
        typeof item.text === 'string' &&
        item.text.trim() !== '',
    )
    .map((item) => item.recallText ?? item.text);
}

/**
 * Map every thought item to the id of its group's `gemini_thought` head.
 *
 * A "thought" is one `gemini_thought` head followed by zero or more
 * `gemini_thought_content` continuations. Both the head and its continuations
 * map to the head id, so a single click on the head can expand/collapse the
 * whole group as a unit (see the per-thought inline expansion in
 * HistoryItemDisplay).
 *
 * 日本語
 * すべての思考（thought）項目を、そのグループの先頭 `gemini_thought` の id に対応付ける。
 *
 * 1 つの「思考」は、1 つの `gemini_thought` の先頭と、0 個以上の `gemini_thought_content` の続きから成る。
 * 先頭も続きもすべて先頭の id に対応付けるので、先頭を 1 回クリックするだけでグループ全体を
 * 1 単位として展開/折りたたみできる（HistoryItemDisplay の思考ごとのインライン展開を参照）。
 * 【補足】Map のキーは HistoryItem オブジェクト自体（参照の同一性で比較される）。
 */
export function buildThoughtHeadIdMap(
  items: readonly HistoryItem[],
): Map<HistoryItem, number> {
  const map = new Map<HistoryItem, number>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.type !== 'gemini_thought') continue;
    const headId = item.id;
    map.set(item, headId);
    for (let j = i + 1; j < items.length; j++) {
      const next = items[j]!;
      if (next.type !== 'gemini_thought_content') break;
      map.set(next, headId);
    }
  }
  return map;
}

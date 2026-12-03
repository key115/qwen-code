/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Words the daemon reads as "drop the goal" rather than as a condition.
 *
 * Mirrors CLEAR_KEYWORDS in packages/cli/src/ui/commands/goalCommand.ts, which
 * is the authority. The test beside this file reads that source and fails on
 * drift — this client bundles for the browser and cannot import from core.
 *
 * 日本語
 * デーモンが「条件」ではなく「ゴールを破棄せよ」と解釈する単語。
 *
 * packages/cli/src/ui/commands/goalCommand.ts の CLEAR_KEYWORDS を写したもので、正本はそちら。
 * このファイルの隣のテストがその元ソースを読み込み、内容がずれると失敗する。このクライアントは
 * ブラウザ向けにバンドルされるので core から import できない。
 * 【補足】このファイルの役割: Web Shell の入力欄で `/goal …` コマンドを解析する（CLI の文法と同じ）。
 * 主な呼び出し元: App.tsx、components/ChatPane.tsx。
 */
export const GOAL_CLEAR_KEYWORDS: ReadonlySet<string> = new Set([
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
]);

// 【補足】解析結果。status = 現状表示、set/edit = 目標の設定/編集、pause/resume/clear = 状態操作、
// error = set/edit の後に目標文がない。
export type ParsedWebShellGoalCommand =
  | { kind: 'status' }
  | { kind: 'set' | 'edit'; objective: string }
  | { kind: 'pause' | 'resume' | 'clear' }
  | { kind: 'error'; keyword: 'set' | 'edit' };

/** The argument of a `/goal …` command; `''` for a bare `/goal`. （`/goal …` コマンドの引数部分。引数なしの `/goal` なら `''`） */
export function goalArgOf(text: string): string {
  return text.replace(/^\/goal\b/i, '').trim();
}

/** Browser-side mirror of the CLI's Goal v3 command grammar. （CLI の Goal v3 コマンド文法をブラウザ側で再現したもの） */
// 【補足】解析ルール（例）:
// - "/goal"                  → status
// - "/goal set テストを通す" → set（objective = "テストを通す"）
// - "/goal edit"             → error（目標文がない）
// - "/goal pause" / "resume" / "clear"（単語 1 つだけのとき）→ 各操作
// - それ以外（"/goal テストを通す" や "/goal pause the build"）→ 引数全体を目標として set
export function parseWebShellGoalCommand(
  text: string,
): ParsedWebShellGoalCommand {
  const input = goalArgOf(text);
  if (!input) return { kind: 'status' };

  const [head = '', ...tail] = input.split(/\s+/);
  const keyword = head.toLowerCase();
  const objective = tail.join(' ').trim();
  if (keyword === 'set' || keyword === 'edit') {
    // The message is the caller's to render: this module is imported by both
    // composers and must not bake in an untranslated English string.
    // エラーメッセージの表示は呼び出し側に任せる。このモジュールは両方の入力欄から import されるので、
    // 翻訳されていない英語の文字列を埋め込んではならない。
    return objective
      ? { kind: keyword, objective }
      : { kind: 'error', keyword };
  }
  if (tail.length === 0) {
    if (keyword === 'pause') return { kind: 'pause' };
    if (keyword === 'resume') return { kind: 'resume' };
    if (GOAL_CLEAR_KEYWORDS.has(keyword)) return { kind: 'clear' };
  }
  return { kind: 'set', objective: input };
}

/**
 * True when `text` is a `/goal <clear-keyword>` invocation.
 *
 * The prefix is checked here rather than assumed. `goalArgOf` strips `/goal`
 * only when it is present and otherwise returns the text unchanged, so without
 * this guard a bare `"clear"` — a perfectly ordinary thing to type into a chat
 * box — would answer true to "is this a goal-clear command?".
 *
 * 日本語
 * `text` が `/goal <解除キーワード>` の呼び出しなら true。
 *
 * 接頭辞 `/goal` の有無は前提にせず、ここで確認する。`goalArgOf` は `/goal` があるときだけ取り除き、
 * なければテキストをそのまま返すので、このガードがないと、チャット欄に普通に打ち込みうる
 * 単なる `"clear"` が「ゴール解除コマンドか？」に true と答えてしまう。
 */
export function isGoalClearCommand(text: string): boolean {
  if (!/^\/goal\b/i.test(text.trim())) return false;
  return isGoalClearKeyword(goalArgOf(text.trim()));
}

/**
 * True when a would-be goal condition is really a clear keyword. `/goal clear`
 * clears rather than sets, so a form that accepts "clear" as a condition would
 * silently start a session that immediately drops the goal.
 *
 * 日本語
 * ゴールの条件として入力された文字列が、実は解除キーワードなら true。`/goal clear` は設定ではなく
 * 解除になるので、"clear" を条件として受け付けるフォームがあると、ゴールを即座に破棄する
 * セッションを黙って開始してしまう。
 */
export function isGoalClearKeyword(condition: string): boolean {
  return GOAL_CLEAR_KEYWORDS.has(condition.trim().toLowerCase());
}

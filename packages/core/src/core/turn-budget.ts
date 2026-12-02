/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview The output-token target a user sets for one turn.
 *
 * A user who writes `+500k` (or "use 500k tokens") in a message is sizing the
 * whole turn: the main loop and every agent a workflow dispatches draw from
 * the same pool, so a workflow script can scale its fan-out to what is left
 * rather than to a guess. This module owns the two halves of that contract
 * that do not depend on a workflow: reading the directive out of the prompt,
 * and remembering where the turn started so its spend can be measured.
 *
 * The directive is read from what the user typed, not from what the harness
 * or an `@` reference added to it — a `+500k` inside an attached file or a
 * system reminder is somebody else's text.
 *
 * 日本語
 * ユーザーが 1 ターンに対して設定する出力トークンの目標値。
 *
 * メッセージに `+500k`（または「use 500k tokens」）と書いたユーザーは、ターン全体の規模を指定している:
 * メインループとワークフローが起動するすべてのエージェントが同じ予算枠から消費するので、ワークフローの
 * スクリプトは当て推量ではなく残量に合わせて並列数（fan-out）を調整できる。このモジュールは、その取り決めのうち
 * ワークフローに依存しない 2 つの部分を受け持つ: プロンプトからの指示（directive）の読み取りと、
 * 消費量を測れるようにターン開始時点を記録しておくこと。
 *
 * 指示はユーザーが入力した文章から読み取り、ハーネスや `@` 参照が付け加えたものからは読まない —
 * 添付ファイルやシステムリマインダーの中の `+500k` は他人の文章だからである。
 *
 * 【補足】主な呼び出し元: packages/core/src/core/client.ts と
 * packages/core/src/managed-runtime/managed-hook-activation.ts
 * （parseTurnBudgetDirective / extractTurnBudgetDirectiveText でプロンプトから読み取り、TurnBudget.beginTurn() で記録）。
 * TurnBudget のインスタンスは packages/core/src/config/config.ts が Config ごとに 1 つ持ち（getTurnBudget()）、
 * packages/cli/src/serve/hosted-hook-model.ts などがワークフロー起動時に読み取る。
 * MAX_TURN_BUDGET_TOKENS は agents/runtime/workflow-budget.ts からも参照される。
 */

import type { PartListUnion } from '@google/genai';
import { createDebugLogger } from '../utils/debugLogger.js';
import { partToString } from '../utils/partUtils.js';

const debugLogger = createDebugLogger('TURN_BUDGET');

/**
 * Largest target a directive can set. A fat-fingered `+100b` would otherwise
 * read as "no limit worth checking"; the same ceiling bounds the per-run env
 * cap (`HARD_MAX_TOKENS_CEILING` in `workflow-budget.ts`).
 *
 * 日本語
 * 指示で設定できる最大の目標値（1 億トークン）。これが無いと、打ち間違いの `+100b` が
 * 「確認するまでもない無制限」として読まれてしまう。同じ上限が、実行単位の環境変数による上限
 * （`workflow-budget.ts` の `HARD_MAX_TOKENS_CEILING`）にも適用される。
 */
export const MAX_TURN_BUDGET_TOKENS = 100_000_000;

/**
 * Smallest target a directive can set. Below this a match is far more likely
 * to be ordinary prose (`+5k` of something) than a budget, and no workflow
 * could dispatch a single agent inside it anyway.
 *
 * 日本語
 * 指示で設定できる最小の目標値（1,000 トークン）。これ未満の一致は予算ではなく普通の文章
 * （何かの `+5k` など）である可能性がはるかに高く、そもそもその範囲ではワークフローは
 * エージェントを 1 つも起動できない。
 */
export const MIN_TURN_BUDGET_TOKENS = 1_000;

/** A token target read out of a user prompt. （ユーザーのプロンプトから読み取ったトークン目標値） */
export interface TurnBudgetDirective {
  /** Output tokens, rounded and clamped to `MAX_TURN_BUDGET_TOKENS`. （出力トークン数。四捨五入し、`MAX_TURN_BUDGET_TOKENS` で上限を抑えた値） */
  total: number;
  /** The text that set it, as the user wrote it (`+500k`, `use 2m tokens`). （それを設定したテキスト。ユーザーが書いたまま（`+500k`、`use 2m tokens`）） */
  text: string;
}

// 【補足】単位文字 → 倍率（k = 千、m = 百万、b = 十億）。
const UNIT_MULTIPLIERS: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
};

/**
 * `+500k`, `+1m`, `+2.5m` — a standalone token (start of text, whitespace or
 * an opening bracket before it; no letter or digit after the unit, so
 * `+5bugs` and `+500km` do not count).
 *
 * 日本語
 * `+500k`、`+1m`、`+2.5m` — 独立したトークンであること（直前が文頭・空白・開き括弧のいずれかで、
 * 単位の直後に英字・数字が続かない。そのため `+5bugs` や `+500km` は該当しない）。
 *
 * 【補足】キャプチャグループ: [1] 指示全体（`+500k`）、[2] 数値（`500`）、[3] 単位（`k`）。
 * `(?![a-z0-9_])` は否定先読み（negative lookahead）で、直後に続く文字を条件にする。
 */
const PLUS_DIRECTIVE = /(?:^|[\s([{])(\+(\d+(?:\.\d+)?)([kmb]))(?![a-z0-9_])/gi;

/** "use 500k tokens", "spend 2 m tokens". （「use 500k tokens」「spend 2 m tokens」のような英語の言い回し） */
const PHRASE_DIRECTIVE =
  /\b((?:use|spend)\s+(\d+(?:\.\d+)?)\s*([kmb])\s*tokens?)\b/gi;

/**
 * Parse the first valid token target in `text`, or `null` when there is
 * none. `text` should already be the user's own words — see
 * {@link extractTurnBudgetDirectiveText}. A slash command is never a
 * directive: its arguments belong to the command.
 *
 * 日本語
 * `text` の中で最初に現れる有効なトークン目標値を解析して返す。無ければ `null`。
 * `text` はすでにユーザー自身の言葉だけになっているべきである — {@link extractTurnBudgetDirectiveText} を参照。
 * スラッシュコマンドは決して指示にならない: その引数はコマンドのものだから。
 *
 * 【補足】2 種類のパターンそれぞれで全一致を集め、文中の出現位置が最も前のものを採用する。
 */
export function parseTurnBudgetDirective(
  text: string,
): TurnBudgetDirective | null {
  if (text.trimStart().startsWith('/')) return null;
  const candidates: Array<{ index: number; directive: TurnBudgetDirective }> =
    [];
  for (const pattern of [PLUS_DIRECTIVE, PHRASE_DIRECTIVE]) {
    // 【補足】`g` フラグ付き正規表現は lastIndex（前回の一致位置）を状態として持つため、使う前に 0 に戻す。
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const directive = toDirective(match[1]!, match[2]!, match[3]!);
      if (directive) {
        // 【補足】match.index は前置の空白・括弧を含む一致全体の位置なので、指示本体（match[1]）の位置に補正する。
        candidates.push({
          index: (match.index ?? 0) + match[0].indexOf(match[1]!),
          directive,
        });
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0]!.directive;
}

// 【補足】数値と単位からトークン数を計算する。最小値未満なら無効（null）、最大値超なら警告して最大値に抑える。
// 例: ('+2.5m', '2.5', 'm') → { total: 2_500_000, text: '+2.5m' }。
function toDirective(
  text: string,
  amount: string,
  unit: string,
): TurnBudgetDirective | null {
  const multiplier = UNIT_MULTIPLIERS[unit.toLowerCase()];
  const value = Number(amount);
  if (multiplier === undefined || !Number.isFinite(value)) return null;
  const total = Math.round(value * multiplier);
  if (total < MIN_TURN_BUDGET_TOKENS) return null;
  if (total > MAX_TURN_BUDGET_TOKENS) {
    debugLogger.warn(
      `Turn budget directive "${text}" exceeds ${MAX_TURN_BUDGET_TOKENS} output tokens; clamping.`,
    );
    return { total: MAX_TURN_BUDGET_TOKENS, text };
  }
  return { total, text };
}

/** Harness reminders prepended to a user message. （ユーザーメッセージの前に付加されるハーネスのリマインダー） */
const SYSTEM_REMINDER_BLOCK =
  /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;
/** `@path` references expanded by `read_many_files`. （`read_many_files` によって展開された `@path` 参照） */
const REFERENCED_FILES_BLOCK =
  /--- Content from referenced files ---[\s\S]*?(?:--- End of content ---|$)/g;
/** `@server:uri` references; the closing marker repeats the opening nonce. （`@server:uri` 参照。終了マーカーは開始マーカーの nonce を繰り返す） */
// 【補足】`\1` は後方参照で、開始マーカーの [...] 内（nonce）と同じ文字列で閉じているものだけを 1 ブロックとみなす。
const MCP_RESOURCE_BLOCK =
  /--- Content from MCP resource .*? \[([^\]\n]+)\] ---[\s\S]*?(?:--- End of MCP resource .*? \[\1\] ---|$)/g;
/** Fenced code blocks, then inline code spans. （フェンス付きコードブロック、次にインラインのコード片） */
const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;

/**
 * The user's own words in a request: every text part joined, with harness
 * reminders, expanded `@` references (files and MCP resources, which ACP may
 * place before the prompt rather than after it) and code removed. Whatever is
 * removed is replaced by a space so the text on either side stays separated.
 *
 * 日本語
 * リクエスト中のユーザー自身の言葉: すべてのテキストパートを連結し、ハーネスのリマインダー、
 * 展開された `@` 参照（ファイルと MCP リソース。ACP はこれらをプロンプトの後ではなく前に置くことがある）、
 * およびコードを取り除いたもの。取り除いた部分は空白に置き換え、前後のテキストがくっつかないようにする。
 *
 * 【補足】各正規表現の `(?:終了マーカー|$)` は、終了マーカーが無い場合は文末までをまとめて除去する指定。
 */
export function extractTurnBudgetDirectiveText(request: PartListUnion): string {
  return partToString(request)
    .replace(SYSTEM_REMINDER_BLOCK, ' ')
    .replace(REFERENCED_FILES_BLOCK, ' ')
    .replace(MCP_RESOURCE_BLOCK, ' ')
    .replace(FENCED_CODE, ' ')
    .replace(INLINE_CODE, ' ');
}

/** Where a turn started, and what it may spend. （ターンがどこから始まり、どれだけ消費してよいか） */
// 【補足】消費量は「現在のセッション出力トークン合計 − outputTokensAtTurnStart」で測る想定。
export interface TurnBudgetSnapshot {
  /** The prompt id of the interaction that opened the turn. （ターンを開始したやり取りのプロンプト ID） */
  readonly promptId: string;
  /** The session whose token ledger the turn is measured against. （このターンの消費量を測る基準となるトークン台帳を持つセッション） */
  readonly sessionId: string;
  /** Output-token target from the directive, or `null` when none was set. （指示による出力トークン目標値。設定されていなければ `null`） */
  readonly budget: number | null;
  /** The directive text that set `budget`, for display. （表示用の、`budget` を設定した指示テキスト） */
  readonly directiveText?: string;
  /** The session's output-token total when the turn started. （ターン開始時点でのセッションの出力トークン合計） */
  readonly outputTokensAtTurnStart: number;
}

/**
 * The current turn's snapshot for one session. One instance per `Config`;
 * the client writes it when an interaction starts and a workflow reads it
 * once, at launch — a workflow that outlives its turn keeps measuring against
 * the turn it was started in.
 *
 * 日本語
 * 1 つのセッションにおける現在のターンのスナップショット。`Config` ごとに 1 インスタンス。
 * クライアントはやり取りの開始時にこれを書き込み、ワークフローは起動時に一度だけ読む —
 * ターンより長く生き残るワークフローは、起動されたときのターンを基準に測り続ける。
 */
export class TurnBudget {
  private snapshot: TurnBudgetSnapshot | null = null;

  // 【補足】新しいターンのスナップショットで置き換える（前のターンの情報は破棄）。
  beginTurn(snapshot: TurnBudgetSnapshot): void {
    this.snapshot = snapshot;
  }

  /**
   * The turn in progress for `sessionId`, or `null` when no turn has started
   * or the last one belonged to another session (a `/resume` or `/clear`
   * switched the ledger out from under it).
   *
   * 日本語
   * `sessionId` で進行中のターンを返す。まだターンが始まっていない場合や、直前のターンが
   * 別のセッションのものだった場合（`/resume` や `/clear` によって台帳が差し替えられた場合）は `null`。
   */
  current(sessionId: string): TurnBudgetSnapshot | null {
    return this.snapshot?.sessionId === sessionId ? this.snapshot : null;
  }

  // 【補足】スナップショットを破棄する（ターンの予算情報を無しに戻す）。
  reset(): void {
    this.snapshot = null;
  }
}

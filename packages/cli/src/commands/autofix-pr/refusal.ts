/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// How a helper says no. A refusal carries a code — what happened — and the
// step the skill takes next, so the skill acts on a field instead of on the
// wording of a message. A helper that refuses prints, as the last line on
// stderr, one JSON object:
//
//   {"refused":"busy","next":"retry","message":"another autofix-pr helper…"}
//
// and exits 1. Any other failure (git or gh failing, a file that cannot be
// read) is a refusal too, with the code `failed`.
// ヘルパーの拒否は理由のコード、次の手順、メッセージから成る。
// スキルは文面の解釈でなくフィールドに基づいて動く。
// 拒否時は標準エラーの最終行に refused、next、message を含む JSON オブジェクトを1つ出して終了コード1とする。
// git や gh の失敗、ファイルの読み取り不能など、他のエラーも failed というコードの拒否として扱う。

// 【補足】このファイルの役割: autofix-pr の全ヘルパー共通の「拒否（refusal）」の仕組み。
// 1. 各ヘルパー（prepare.ts, push.ts, fix.ts, cleanup.ts, ci-log.ts など）は、続行できない状況で
//    AutofixPrRefusal（コード付きの例外）を throw する。
// 2. autofix-pr.ts が各サブコマンドを withRefusals() で包み、例外を捕まえて JSON 1 行に変換する。
// 3. /autofix-pr スキル（LLM エージェント）はその JSON の next フィールドを見て次の行動を決める。
// エラー文言の解釈を LLM に任せず、機械可読なコードで分岐させるのが設計意図。

import { stripVTControlCharacters } from 'node:util';
import type { ArgumentsCamelCase, CommandModule } from 'yargs';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

export const REFUSAL_CODES = [
  /** Another helper of the PR holds the lock: this one did nothing. */
  // PR の別のヘルパーがロックを保持しており、このヘルパーは何もしていない。
  'busy',
  /** `snapshot` spent a round's eight minutes asking GitHub about bot
   * threads it did not know yet, and kept the answers. */
  // snapshot が1周期分の8分を使って GitHub に未確認のボットスレッドを問い合わせ、取得できた回答を保存した。
  'partial',
  /** The PR was merged or closed. */
  // PR はマージ済みかクローズ済み。
  'pr_closed',
  /** The PR has no watch in this clone. */
  // このクローンに対象 PR の監視がない。
  'not_prepared',
  /** `stop` ended the watch, keeping its worktree. */
  // stop が作業ツリーを保持したまま監視を終了した。
  'watch_stopped',
  /** The `--task` given no longer drives the watch. */
  // 指定された --task はすでに監視を担当していない。
  'task_replaced',
  /** Another session owns the watch. */
  // 別のセッションが監視を所有している。
  'watched_elsewhere',
  /** A fix agent is working in the worktree. */
  // 修正エージェントが作業ツリーで作業中。
  'fix_in_flight',
  /** The worktree holds uncommitted changes or another branch. */
  // 作業ツリーに未コミットの変更があるか、別のブランチがチェックアウトされている。
  'worktree_dirty',
  /** `ci-log`: the run has no finished job that failed or timed out. */
  // ci-log で、その実行に「完了済みで、失敗またはタイムアウトした」ジョブが無い。
  'no_failed_job',
  /** `fix-start`: this round's fix cannot run in the background. */
  // fix-start で、今回の修正をバックグラウンドで実行できない。
  'no_background_fix',
  /** `rerun`: GitHub refused the re-run, or its answer was lost. */
  // rerun で、GitHub が再実行を拒否したか応答が失われた。
  'rerun_failed',
  /** `push`: git refused the push (a pre-push hook, the remote). */
  // push で、pre-push フックやリモートなどが原因で git がプッシュを拒否した。
  'push_failed',
  /** `reply`: the plan names something the round may not answer. */
  // reply で、計画がこの周期には返信できない対象を指定している。
  'plan_invalid',
  /** Anything else. */
  // その他の理由。
  'failed',
] as const;

// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、`(typeof X)[number]` で
// その要素のユニオン型（'busy' | 'partial' | ...）を取り出している。
// Java の enum に近いが、実体はただの文字列で、配列（実行時の値）と型を一か所で定義できる。
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/**
 * What the skill does next (Section "Refusals" of the skill):
 * - `retry`: run the same call again — `busy` once the other helper has
 *   finished, `partial` up to three times in a round, anything else once;
 * - `stop`: Section "Stop";
 * - `end_task`: delete this task and end the round with one line;
 * - `take_over`: ask whether this session takes the watch over;
 * - `discard`: run `sync <n> --discard` in its place, and go on;
 * - `foreground`: run the fix in the foreground;
 * - `rerun`: treat the run's checks as items with outcome `rerun`;
 * - `needs_human`: the items the call was for are `needs_human`;
 * - `fix_plan`: correct the reply plan and run `reply` again;
 * - `report`: report the message; a start or a round ends there.
 */
// スキルの「Refusals」節で定める次の手順。
// retry は同じ呼び出しを再試行する。
// busy は他のヘルパーの終了後、partial は1周期につき最大3回、それ以外は1回。
// stop は「Stop」節に従う。
// end_task はタスクを削除し1行報告して周期を終了する。
// take_over はこのセッションで引き継ぐか尋ねる。
// discard は代わりに sync <n> --discard を実行して続行する。
// foreground は修正を前面で実行する。
// rerun は該当実行のチェック結果を rerun として扱う。
// needs_human は対象項目を人の対応待ちにする。
// fix_plan は返信計画を直して reply をやり直す。
// report はメッセージを報告し、開始処理またはその周期を終える。
export type RefusalNext =
  | 'retry'
  | 'stop'
  | 'end_task'
  | 'take_over'
  | 'discard'
  | 'foreground'
  | 'rerun'
  | 'needs_human'
  | 'fix_plan'
  | 'report';

/** The helpers a round runs with `--task`: a refusal that says the task no
 * longer drives the watch ends that task. */
// 1周期が --task 付きで実行するヘルパー。
// そのタスクがもう監視を担当していないという拒否なら、タスクを終了する。
const ROUND_COMMANDS = new Set([
  'sync',
  'snapshot',
  'ci-log',
  'push',
  'reply',
  'rerun',
]);

// 【補足】ヘルパー名（command）と拒否コードの組み合わせから、スキルが取るべき次の手順を決める。
// 同じコードでも呼び出し元によって意味が変わる（例: worktree_dirty は sync なら discard、push なら needs_human）。
// 末尾の default 節は `never` 型への代入で網羅性チェックを行う TS の定番パターン。
// RefusalCode に新しい値を追加して case を書き忘れると、ここでコンパイルエラーになる。
export function nextStep(command: string, code: RefusalCode): RefusalNext {
  switch (code) {
    case 'busy':
    case 'partial':
      return 'retry';
    case 'pr_closed':
      // A start has no watch to stop yet.
      // 開始処理の段階では終了させる監視はまだない。
      return command === 'prepare' ? 'report' : 'stop';
    case 'watched_elsewhere':
      if (command === 'prepare') return 'take_over';
      return ROUND_COMMANDS.has(command) ? 'end_task' : 'report';
    case 'not_prepared':
    case 'watch_stopped':
    case 'task_replaced':
      return ROUND_COMMANDS.has(command) ? 'end_task' : 'report';
    case 'worktree_dirty':
      if (command === 'sync') return 'discard';
      return command === 'push' ? 'needs_human' : 'report';
    case 'no_failed_job':
      return 'rerun';
    case 'no_background_fix':
      return 'foreground';
    case 'rerun_failed':
    case 'push_failed':
      return 'needs_human';
    case 'plan_invalid':
      return 'fix_plan';
    case 'fix_in_flight':
      return 'report';
    case 'failed':
      // Whatever stopped a push or a re-run, nothing was pushed or re-run
      // for sure: its items need a person. A reply that failed is still
      // owed, and its second run skips what the first one posted.
      // push または再実行を妨げたものにかかわらず、プッシュ・再実行が成功したと確認できないため、対象項目は人の対応を求める。
      // 返信失敗なら返信がまだ必要で、2回目の実行では1回目に投稿できたものを飛ばす。
      if (command === 'push' || command === 'rerun') return 'needs_human';
      return command === 'reply' ? 'retry' : 'report';
    default: {
      const unknown: never = code;
      return unknown;
    }
  }
}

// 【補足】ヘルパーが「想定内の理由で続行しない」ことを表す例外。
// `readonly code` はコンストラクタ引数に修飾子を付けた「パラメータプロパティ」で、
// Java でいうフィールド宣言＋コンストラクタ内代入を 1 行で書く TS の省略記法。
export class AutofixPrRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'AutofixPrRefusal';
  }
}

export interface RefusalLine {
  refused: RefusalCode;
  next: RefusalNext;
  message: string;
}

/** The longest message a refusal line carries, as JSON: the tool keeps the
 * last 16 KiB of a helper's stderr, and the line must fit whole. */
// 拒否メッセージの JSON 表現の最大長。
// ツールが保持するのは標準エラーの末尾16 KiB なので、行全体を収める必要がある。
export const MAX_REFUSAL_MESSAGE = 8000;

// What a message drops of the text it quotes — a pre-push hook's output is
// the PR's: after escape sequences, whole, the class of the daemon's
// `LOG_LINE_UNSAFE_RE` (C0 and C1 controls, `\r`, bidi overrides,
// invisible formatters) but the tab and the newline, which a message keeps.
// 引用元のテキストから取り除くものを定める。
// pre-push フックの出力は PR 側が供給するため、エスケープシーケンスを丸ごと除いてから、デーモンの LOG_LINE_UNSAFE_RE と同じ範囲（C0/C1 制御文字、復帰、双方向テキストの上書き、見えない書式文字）を除く。
// ただしタブと改行はメッセージに残す。
/* eslint-disable no-control-regex */
const UNSAFE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
/* eslint-enable no-control-regex */

// 【補足】任意の例外を拒否行（RefusalLine）に変換する。AutofixPrRefusal 以外はすべて failed 扱い。
// メッセージは制御文字を除去した後、JSON 化した長さが MAX_REFUSAL_MESSAGE を超える間、
// 先頭と末尾を half 文字ずつ残して中央を「…」で省略し、half を半分ずつ縮めて収まるまで繰り返す。
// （JSON 化でエスケープにより長さが増えるため、単純な切り詰めでなくループで確認している。）
export function refusalOf(command: string, error: unknown): RefusalLine {
  const code = error instanceof AutofixPrRefusal ? error.code : 'failed';
  const whole = stripVTControlCharacters(
    error instanceof Error ? error.message : String(error ?? 'unknown error'),
  ).replace(UNSAFE, '');
  // What failed comes first, and what git or gh said last: both are kept.
  // メッセージの先頭には何が失敗したか、末尾には git や gh の出力が来るので、先頭と末尾を残して両方を保持する。
  let message = whole;
  for (
    let half = MAX_REFUSAL_MESSAGE / 2;
    JSON.stringify(message).length > MAX_REFUSAL_MESSAGE && half >= 1;
    half = Math.floor(half / 2)
  ) {
    message = `${whole.slice(0, half)} … ${whole.slice(-half)}`;
  }
  return { refused: code, next: nextStep(command, code), message };
}

/**
 * The helper `command` as yargs runs it, its refusals printed as one JSON
 * line on stderr instead of thrown: a thrown error reaches the CLI's
 * "unexpected critical error" handler, which prints its stack.
 */
// ヘルパー command を yargs から実行する形。
// 拒否は例外にせず標準エラーに JSON 1行で表示する。
// 例外を出すと CLI の予期しない重大エラー用ハンドラーへ届き、スタックが表示されてしまう。
// 【補足】元の CommandModule をスプレッドでコピーし、handler だけを try/catch 付きの非同期関数に差し替える
// デコレーター的なラッパー。終了は process.exit() ではなく process.exitCode = 1 を設定するだけなので、
// 標準エラーへの書き込みが完了してから Node.js が自然に終了する【推測】。
export function withRefusals(command: CommandModule): CommandModule {
  const name = String(command.command).split(' ')[0];
  return {
    ...command,
    handler: async (argv: ArgumentsCamelCase) => {
      try {
        await command.handler(argv);
      } catch (error) {
        // A defect rather than a refusal keeps where it happened: its
        // frames go first, so the coded line stays the last.
        // 拒否でなく不具合の場合は発生場所も残す。
        // スタックフレームを先に出し、コード付きの行が末尾にくるようにする。
        if (!(error instanceof AutofixPrRefusal) && error instanceof Error) {
          const frames = (error.stack ?? '')
            .split('\n')
            .filter((line) => /^\s+at /.test(line));
          if (frames.length > 0) writeStderrLine(frames.join('\n'));
        }
        writeStderrLine(JSON.stringify(refusalOf(name, error)));
        process.exitCode = 1;
      }
    },
  };
}

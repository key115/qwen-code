/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 実行を再開する Workflow({...}) の呼び出しを組み立てます。この呼び出しを案内する全ての経路が共有します。
 * モデルには、フォアグラウンド実行の結果の末尾と、バックグラウンド実行の完了通知の <recovery> または <diagnostics> ブロックの二箇所でこの文字列を渡します。どちらも次のツール呼び出しへそのままコピーされます。別々に実装すると挙動が食い違い、元の args がなくても再開自体は動くため、差に気付きにくくなります。この場合は全てのジャーナルのキーが一致せず、並列処理を丸ごと実行し直します。
 * @fileoverview The `Workflow({...})` call that resumes a run, as one
 * builder shared by every surface that offers it.
 *
 * Two surfaces hand this string to the model — the run trailer on a
 * foreground result and the `<recovery>` / `<diagnostics>` block on a
 * backgrounded run's completion notification — and both are copied verbatim
 * into the next tool call. Two implementations would drift, and the drift is
 * silent: a resume call missing the original `args` still runs, it just
 * misses every journal key and re-dispatches the whole fan-out.
 */

import { stripAnsiAndControl } from '../utils/textUtils.js';

/**
 * Characters of serialized `args` inlined into a resume call. Anything
 * larger is named rather than truncated: half a JSON literal pasted into a
 * `Workflow` call is a call that does not parse.
 *
 * 日本語
 * args のシリアライズ結果を再開呼び出しに埋め込める文字数です。長すぎる場合は、途中で切らず必要な引数を示します。JSON リテラルの断片を Workflow の呼び出しに貼り付けても、構文エラーになるためです。
 */
export const RESUME_ARGS_CHARS = 300;

/** What a resume call needs from the run it resumes. （再開の呼び出しが対象の実行から必要とする情報です。） */
export interface WorkflowResumeTarget {
  runId: string;
  /** The script on disk. Without it there is nothing to resume from. （ディスク上のスクリプトです。なければ、再開に使うスクリプトがありません。） */
  scriptPath?: string;
  /** The structured value the original run was launched with. （元の実行を起動したときに渡した構造化データです。） */
  args?: unknown;
  /** Preserve background execution when the current surface accepts it. （現在の呼び出し元がバックグラウンド実行に対応する場合は、バックグラウンドの指定を引き継ぎます。） */
  resumeInBackground?: boolean;
  /**
   * The name this run can be resumed by: set by the runner only when the name
   * resolved, when the run started, to the very script it ran. Read only when
   * `nameOnly` is set.
   *
   * 日本語
   * この実行を再開できる名前です。ランナーは、起動時にその名前が実際に実行したスクリプトを指した場合だけ設定します。nameOnly が設定されている場合だけ参照します。
   */
  resumeName?: string;
  /**
   * The session runs named workflows only (`tools.workflowNameOnly`), where a
   * `scriptPath` call is refused. The resume call then names the workflow, and
   * a run without a `resumeName` has none the model could make.
   *
   * 日本語
   * セッションで名前付きワークフローだけを実行する設定です（tools.workflowNameOnly）。この場合は scriptPath を指定した呼び出しを拒否するため、再開時は名前を使います。resumeName がない実行では、モデルに渡せる呼び出しはありません。
   */
  nameOnly?: boolean;
}

/**
 * Told to the model when `args` were too large to inline. The cache replays
 * only the longest unchanged prefix, and a script that reads `args` bakes
 * them into that rolling key chain — so resuming without them misses every
 * key.
 *
 * 日本語
 * args が大きすぎて埋め込めないときに、モデルへ伝える説明です。キャッシュで再生できるのは、先頭から連続して変更のない呼び出しだけです。args を読むスクリプトは引数を一連のキーに組み込むため、引数なしで再開するとどのキーにも一致しません。
 */
export const RESUME_ARGS_TOO_LARGE_NOTE =
  'The original run also had `args`, too large to inline here; pass the same ' +
  'value or the cache will not apply.';

/** `args` as a pasteable JSON literal, or `null` when it cannot be inlined. （貼り付け可能な JSON リテラルとしての args です。埋め込みできない場合は null を返します。） */
export function serializeResumeArgs(args: unknown): string | null {
  if (args === undefined) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(args);
  } catch {
    return null;
  }
  if (json === undefined || json.length > RESUME_ARGS_CHARS) return null;
  return json;
}

/** True when the run had `args` the resume call could not carry. （実行に args があり、再開の呼び出しに含められない場合は true です。） */
export function hasUninlinableResumeArgs(
  target: WorkflowResumeTarget,
): boolean {
  return target.args !== undefined && serializeResumeArgs(target.args) === null;
}

/**
 * Said in place of a resume call for a run that wrote no journal: a resume
 * replays the journal, and with none on disk the call would be refused.
 *
 * 日本語
 * ジャーナルを書かなかった実行には、再開の呼び出しの代わりにこのメッセージを示します。再開はジャーナルを再生するため、ディスクになければ呼び出しを拒否します。
 */
export const NO_JOURNAL_NO_RESUME_NOTE =
  'No journal was written for this run, so it cannot be resumed; run the workflow again without resumeFromRunId.';

/**
 * The resume call for this run, or `null` when there is none to offer: no
 * script on disk to resume from (an inline script that could not be
 * persisted), or, in a name-only session, no name that leads back to it.
 *
 * 日本語
 * この実行を再開する呼び出しを返します。インラインスクリプトの保存に失敗してディスクに再開元がない場合や、名前だけを許可するセッションでそのスクリプトにつながる名前がない場合は null を返します。
 */
export function buildResumeCall(target: WorkflowResumeTarget): string | null {
  let source: string;
  if (target.nameOnly) {
    if (!target.resumeName) return null;
    source = `name: ${JSON.stringify(stripAnsiAndControl(target.resumeName))}`;
  } else {
    if (!target.scriptPath) return null;
    source = `scriptPath: ${JSON.stringify(stripAnsiAndControl(target.scriptPath))}`;
  }
  const runId = stripAnsiAndControl(target.runId);
  const args = serializeResumeArgs(target.args);
  const argsPart = args === null ? '' : `, args: ${args}`;
  const backgroundPart = target.resumeInBackground
    ? ', run_in_background: true'
    : '';
  return `Workflow({ ${source}, resumeFromRunId: ${JSON.stringify(runId)}${argsPart}${backgroundPart} })`;
}

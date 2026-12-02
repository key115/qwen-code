/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Attribution Trailer Utility
 *
 * Generates git notes commands for storing per-file AI attribution metadata
 * on commits. This keeps the commit message clean (only Co-Authored-By trailer)
 * while storing detailed contribution data in git notes.
 *
 * 日本語
 * 帰属（attribution）トレーラー用ユーティリティ
 *
 * コミットにファイル単位の AI 帰属メタデータを保存するための git notes コマンドを生成する。
 * これによりコミットメッセージはすっきり保ったまま（Co-Authored-By トレーラーのみ）、
 * 詳細な貢献データは git notes に保存できる。
 * 【補足】このファイルの役割: Shell ツールで AI が `git commit` を実行した後、どのファイルのどれだけを AI が
 * 書いたかという情報（commitAttribution.ts の CommitAttributionNote）を refs/notes/ai-attribution に
 * 書き込むための引数配列を組み立てる。呼び出し元: packages/core/src/tools/shell.ts（コミット検出後）。
 * git notes はコミットオブジェクト自体を変えずに後から付けられる注釈で、コミットハッシュは変わらない。
 */

import type { CommitAttributionNote } from './commitAttribution.js';

// 【補足】既定の refs/notes/commits と分けて専用の notes 参照に保存し、ユーザーの通常の git notes と混ざらないようにしている。
const GIT_NOTES_REF = 'refs/notes/ai-attribution';

/**
 * Maximum byte length for the JSON note. Sized for the most
 * restrictive ARG_MAX in the wild: Windows' `CreateProcess`
 * lpCommandLine is capped around 32,768 UTF-16 chars including the
 * git executable path, the other argv entries, and separators, so
 * the note itself has to fit in that minus a safety margin (~2 KB)
 * for everything else. Linux/macOS ARG_MAX is much larger; sizing
 * for Windows just means we cap earlier on those platforms — the
 * note is meant to be small metadata, not a payload, so the limit
 * is rarely the binding constraint.
 *
 * 日本語
 * JSON ノートの最大バイト長。実環境で最も厳しい ARG_MAX（コマンドライン長の上限）に合わせている:
 * Windows の `CreateProcess` の lpCommandLine は、git 実行ファイルのパス・他の argv 要素・区切り文字を含めて
 * 約 32,768 UTF-16 文字が上限なので、ノート自体はそこから他の要素のための安全余白（約 2KB）を引いた範囲に
 * 収める必要がある。Linux/macOS の ARG_MAX はずっと大きく、Windows に合わせるとそれらのプラットフォームでは
 * 早めに上限がかかるだけである — ノートは小さなメタデータであってペイロードではないので、
 * この上限が実際に効いてくることはまれ。
 */
const MAX_NOTE_BYTES = 30 * 1024; // 30 KB （30 キロバイト）

/**
 * argv-form git notes invocation, designed for `child_process.execFile`.
 *
 * We return argv rather than a shell-quoted command string because the JSON
 * note travels as a separate argv entry — no shell quoting is needed and no
 * shell metacharacters can be re-evaluated. This matters most on Windows
 * where bash-style single-quote escaping (`'\''`) is invalid and would
 * corrupt the note (or, worse, allow interpolation under PowerShell/cmd).
 *
 * 日本語
 * `child_process.execFile` 向けに設計した、argv 形式の git notes 呼び出し。
 *
 * シェル用にクォートしたコマンド文字列ではなく argv を返すのは、JSON ノートが独立した argv 要素として渡るため
 * シェルのクォートが不要で、シェルのメタ文字が再評価される余地も無いから。これが最も効くのは Windows で、
 * bash 流のシングルクォートのエスケープ（`'\''`）は無効なのでノートを壊してしまう
 * （さらに悪いと PowerShell/cmd で変数展開などの割り込みを許してしまう）。
 * 【補足】Java の ProcessBuilder に引数リストを渡すのと同じ考え方で、コマンドインジェクションを構造的に防ぐ。
 */
export interface GitNotesCommand {
  command: string;
  args: string[];
}

/**
 * Build the git notes add invocation to attach attribution metadata to a
 * specific commit. `targetCommit` MUST be the SHA the caller captured
 * after detecting the commit's HEAD movement — passing the symbolic
 * `'HEAD'` opens a TOCTOU window where a post-commit hook, a chained
 * `git commit && git tag -m ...`, or a parallel process can advance
 * HEAD between capture and exec, and `-f` would silently overwrite the
 * note on the wrong commit.
 *
 * Caller should pass the result to a process-spawning API
 * (`child_process.execFile`) along with a `cwd` option.
 *
 * Returns null if the serialized note exceeds MAX_NOTE_BYTES.
 *
 * 日本語
 * 特定のコミットに帰属メタデータを付ける `git notes add` の呼び出しを組み立てる。`targetCommit` は、
 * 呼び出し元がコミットによる HEAD の移動を検出した後に取得した SHA でなければならない — シンボリックな
 * `'HEAD'` を渡すと TOCTOU（検査と使用の間の時間差）の隙が生じ、post-commit フック、連結された
 * `git commit && git tag -m ...`、あるいは並行プロセスが取得から実行までの間に HEAD を進められてしまい、
 * `-f`（強制上書き）によって誤ったコミットのノートが黙って上書きされる。
 *
 * 呼び出し元は結果を `cwd` オプション付きでプロセス起動 API（`child_process.execFile`）に渡すこと。
 *
 * シリアライズしたノートが MAX_NOTE_BYTES を超える場合は null を返す。
 */
export function buildGitNotesCommand(
  note: CommitAttributionNote,
  targetCommit: string,
): GitNotesCommand | null {
  const noteJson = JSON.stringify(note);
  if (Buffer.byteLength(noteJson, 'utf-8') > MAX_NOTE_BYTES) {
    return null;
  }
  return {
    command: 'git',
    args: [
      'notes',
      `--ref=${GIT_NOTES_REF}`,
      'add',
      '-f',
      '-m',
      noteJson,
      targetCommit,
    ],
  };
}

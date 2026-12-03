/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isFileContentInContext,
  trackFileStateResult,
  type FileState,
  type FileStateCache,
} from '../utils/fileStateCache.js';
import type { ToolResult } from './tools.js';

// 【補足】このファイルの役割: Edit / Write ツールでファイルを書き込んだ後、モデルへ返す結果文
// （llmContent）の末尾に「ファイルの最新状態はもうコンテキストにあるので読み直さなくてよい」という
// ヒントを付け足す／取り除く。
// - withFileWriteFeedback: tools/edit.ts と tools/write-file.ts の実行結果を返す直前に呼ばれる。
// - removeFileWriteFeedback: core/coreToolHookTriggers.ts で、フック（hook）がツール出力を
//   差し替えるときに呼ばれ、このモジュールが付けたヒントだけを外す。
// 目的は、書き込み直後にモデルが無駄に Read を呼んでトークンを浪費するのを防ぐこと。

// 【補足】ownedFeedback は「どの ToolResult に、どんな文字列でヒントを付けたか」を覚えておく表。
// WeakMap はキー（ToolResult）がどこからも参照されなくなれば自動で GC される Map
// （Java の WeakHashMap に相当）なので、結果オブジェクトのライフサイクルに後始末を任せられる。
const currentFileHint =
  'The file state is current in your context; no need to read it back.';
const ownedFeedback = new WeakMap<
  ToolResult,
  { original: string; withHint: string }
>();

/** Bind feedback to the state captured by this write, not a later operation. （フィードバックは後続の操作ではなく、この書き込みで記録された状態に結び付ける） */
// 【補足】処理の流れ:
// 1. 書き込み時に記録した状態（writtenState）がキャッシュ上の現在値と同一オブジェクトでなければ、
//    その間に別の操作でファイル状態が変わっているので何もしない（古いヒントを付けない）。
// 2. trackFileStateResult で結果オブジェクトとファイル状態の対応を記録する。
// 3. ファイル全体の内容がモデルのコンテキストに入っていて、llmContent が文字列なら、ヒントを追記し、
//    元の文字列とヒント付き文字列を ownedFeedback に保存する（後で removeFileWriteFeedback が使う）。
// ジェネリクス `<T extends ToolResult>` は Java の `<T extends ToolResult>` と同じで、渡した型のまま返す。
export function withFileWriteFeedback<T extends ToolResult>(
  result: T,
  cache: FileStateCache,
  path: string,
  writtenState: FileState | undefined,
): T {
  if (!writtenState || cache.get(path) !== writtenState) return result;
  trackFileStateResult(result, cache, path);
  if (
    isFileContentInContext(writtenState) &&
    typeof result.llmContent === 'string'
  ) {
    const original = result.llmContent;
    const withHint = `${original} ${currentFileHint}`;
    ownedFeedback.set(result, { original, withHint });
    result.llmContent = withHint;
  }
  return result;
}

/** Remove only our own feedback; hook replacement text belongs to the hook. （自分が付けたフィードバックだけを取り除く。フックが差し替えたテキストはフックのものなので触らない） */
// 【補足】llmContent がまだ「ヒント付き文字列そのもの」である場合に限って元に戻す。
// すでに別の内容に書き換えられていれば、それを壊さないよう何もしない。
export function removeFileWriteFeedback(result: ToolResult): void {
  const feedback = ownedFeedback.get(result);
  if (feedback && result.llmContent === feedback.withHint) {
    result.llmContent = feedback.original;
  }
  ownedFeedback.delete(result);
}

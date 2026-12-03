/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 更新処理のエラーに「どの工程で失敗したか」やエラーコード、
// 補足情報を付けたり読み出したりする補助関数群。
// - withErrorContext() は update/manifest.ts の annotateNetworkError() と nativeVersionStore.ts で使う。
// - tagUpdateStage()/readUpdateStage()/readErrorCode() は packages/harness/cli/installation.ts から
//   パッケージ外へ公開され、更新結果の報告（error_stage / error_code）に使われる【推測】。

/** Step an update attempt failed in, reported as error_stage. */
// 更新に失敗した工程。error_stage として報告する。
export type UpdateStage =
  | 'check'
  | 'lock'
  | 'manifest'
  | 'download'
  | 'checksum'
  | 'extract'
  | 'install'
  | 'link'
  | 'cleanup'
  | 'brew_update'
  | 'brew_upgrade'
  | 'package_manager';

// 【補足】エラーオブジェクト → 工程 の対応表。WeakMap はキーへの弱参照を持つ Map で、
// エラーが不要になればエントリーごとガベージコレクションされる（Java の WeakHashMap に相当）。
// エラーオブジェクト自体にプロパティを足さずに情報を紐付けられる。
const errorStages = new WeakMap<object, UpdateStage>();

/**
 * Remember the step an error was thrown from, so the caller's terminal event
 * reports the same stage as the updater's own. The innermost tag wins.
 */
// 例外が発生した工程を記録し、呼び出し元の終了イベントと更新処理自身が
// 同じ段階を報告できるようにする。最も内側で付けた印を優先する。
export function tagUpdateStage<T>(error: T, stage: UpdateStage): T {
  if (typeof error === 'object' && error !== null && !errorStages.has(error)) {
    errorStages.set(error, stage);
  }
  return error;
}

// 【補足】tagUpdateStage() で記録した工程を読み出す。記録がなければ undefined。
export function readUpdateStage(error: unknown): UpdateStage | undefined {
  return typeof error === 'object' && error !== null
    ? errorStages.get(error)
    : undefined;
}

// 【補足】エラーの code プロパティ（例: 'EACCES'）が空でない文字列なら返す。
// 'code' in error は「そのプロパティを持つか」を調べる演算子で、型ガードとしても働く。
export function readErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code : undefined;
}

/**
 * Re-throw an error with extra context appended in brackets. The original
 * message stays at the front so substring-based classifiers keep matching, and
 * name / code are carried over so error_code still resolves.
 */
// 補足情報を括弧で追記し、エラーを投げ直す。部分文字列を使った分類が
// 引き続き機能するように元のメッセージを先頭に残し、error_code を
// 解決できるように name と code も引き継ぐ。
//
// 【補足】例: message "fetch failed"、context "url: https://x/manifest.json" →
// "fetch failed [url: https://x/manifest.json]"。元のエラーは cause に残る。
// 新しい Error を作るので、元のエラーに付けた tagUpdateStage の記録は引き継がれない。
export function withErrorContext(error: unknown, context: string): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  if (!context) return base;
  const annotated = new Error(`${base.message} [${context}]`, { cause: base });
  annotated.name = base.name;
  const code = (base as { code?: unknown }).code;
  if (code !== undefined) (annotated as { code?: unknown }).code = code;
  return annotated;
}

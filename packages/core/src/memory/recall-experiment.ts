/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Internal experiment for #13003: skip the model selector when the published
 * fast result is one title/keyword match with no body in history. Structured only.
 * Off unless set to `1` or `true`; not a user setting until an ablation shows
 * recall quality is unchanged.
 *
 * The flag name and its predicate live here, in a module with no imports,
 * because they are read from both sides of a module cycle: `memory/recall.ts`
 * owns the experiment but already imports `../telemetry/index.js`, so
 * `telemetry/loggers.ts` cannot import the name back from it. A single
 * definition here means renaming the flag moves every reader at compile time
 * instead of leaving a hand-copied predicate silently testing the old name.
 *
 * 日本語
 * #13003 向けの内部実験: 公開済みの高速（fast）リコール結果が「タイトル/キーワードの一致が
 * 1 件だけで、その本文が履歴にまだ無い」場合に、モデルによる選択（selector）を省略する。
 * 構造化（structured）モードのみが対象。環境変数が `1` か `true` でない限り無効。
 * リコール品質が変わらないことをアブレーション（ablation）で確認するまでは、ユーザー設定にはしない。
 *
 * フラグ名とその判定関数をインポートを持たないこのモジュールに置いているのは、モジュール循環
 * （module cycle）の両側から読まれるため: 実験の持ち主は `memory/recall.ts` だが、それは既に
 * `../telemetry/index.js` をインポートしているので、`telemetry/loggers.ts` が逆に recall.ts から
 * 名前をインポートすることはできない。定義をここ 1 か所にまとめておけば、フラグ名を変更したときに
 * すべての参照箇所がコンパイル時に追従し、手でコピーした判定関数が古い名前を黙って調べ続ける
 * ことを防げる。
 *
 * 【補足】このファイルの役割: 上記実験フラグ（環境変数名）と、その有効判定関数を提供する。
 * 呼び出し元は packages/core/src/memory/recall.ts（selector 省略の判定）と
 * packages/core/src/telemetry/loggers.ts（テレメトリに実験の有効状態を記録）。
 */
export const RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV =
  'QWEN_CODE_MEMORY_RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT';

// 【補足】環境変数を毎回読み直す（キャッシュしない）。`?.` はオプショナルチェーンで、変数が未定義なら
// undefined になり比較は false になる（Java の null チェックを簡潔に書いたもの）。
export function isSkipSelectorOnUniqueStrongHitEnabled(): boolean {
  const raw =
    process.env[
      RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV
    ]?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

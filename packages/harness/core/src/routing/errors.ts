/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A routing error that must not be swallowed by fallback routing.
 *
 * Use this for hard constraints such as invalid model keys or repository
 * security restrictions. The original domain error is kept in `cause` so
 * callers can surface the more specific error type.
 *
 * 日本語
 * フォールバック（代替）ルーティングで握りつぶしてはならないルーティングエラー。
 *
 * 不正なモデルキーやリポジトリのセキュリティ制限のような「絶対に守るべき制約」に使う。
 * 元のドメインエラーは `cause` に保持されるため、呼び出し側はより具体的なエラー型を表に出せる。
 *
 * 【補足】このファイルの役割: モデル選択（ルーティング）で「別モデルに切り替えて続行」してはいけない
 * 失敗を表すエラー型。例えば core/src/provider/impl/sessionModelSelector.ts のコンパクト用モデル選択では、
 * 通常の失敗なら現在のモデルにフォールバックするが、このエラーなら処理を止めて利用者に伝える。
 * core/src/event-bus/conversation/tools-settled.ts でも instanceof で判定している。
 * ErrorOptions の `cause` は ES2022 の標準機能（Java の Exception(message, cause) に相当）。
 */
export class FatalRoutingError extends Error {
  // 【補足】判別用のマーカー。instanceof はモジュールが二重に読み込まれる（バンドル違い等）と
  // false になりうるため、isFatalRoutingError() ではこのフラグで判定する（ダックタイピング）。
  readonly isFatalRoutingError = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FatalRoutingError';
  }
}

export function isFatalRoutingError(
  error: unknown,
): error is FatalRoutingError {
  return (
    typeof error === 'object' &&
    error !== null &&
    'isFatalRoutingError' in error &&
    (error as { isFatalRoutingError?: unknown }).isFatalRoutingError === true
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「リクエストが実際にネットワークへ送出された瞬間」を
// LoggingContentGenerator（loggingContentGenerator.ts）へ通知するための小さな仕組み。
// - LoggingContentGenerator が observeRequestDispatch() でコールバックを登録して処理を実行し、
// - 各プロバイダー実装（openaiContentGenerator/pipeline.ts、anthropicContentGenerator.ts、
//   openaiResponsesContentGenerator/responses-pipeline.ts、llm-content-generator.ts など）が
//   SDK / fetch 呼び出し直前に markRequestDispatched() を呼ぶ。
// AsyncLocalStorage を使うことで、引数でコールバックを引き回さずに済む。
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Lets `LoggingContentGenerator` time a request from the moment a provider
 * hands the built request to its SDK or fetch, so client-side request
 * building is not counted as time to first token.
 *
 * 日本語
 * プロバイダーが組み立て済みリクエストを SDK や fetch に渡した瞬間から
 * `LoggingContentGenerator` が計時できるようにする。これにより、クライアント側での
 * リクエスト構築時間が「最初のトークンまでの時間（TTFT: time to first token）」に含まれない。
 * 【補足】AsyncLocalStorage は Java の ThreadLocal に近いが、スレッドではなく
 * 非同期の呼び出しチェーン（Promise / await をまたいだ実行文脈）単位で値を保持する。
 */
const requestDispatchContext = new AsyncLocalStorage<
  (() => void) | undefined
>();

// 【補足】onDispatch を「現在の非同期文脈の値」として設定した状態で fn を実行する。
// fn 内（およびそこから await される処理）で markRequestDispatched() が呼ばれると
// onDispatch が実行される。戻り値は fn の戻り値そのもの（Promise ならそのまま返る）。
export function observeRequestDispatch<T>(
  onDispatch: (() => void) | undefined,
  fn: () => T,
): T {
  return requestDispatchContext.run(onDispatch, fn);
}

/** Called by providers immediately before sending a built request. （プロバイダーが組み立て済みリクエストを送信する直前に呼ぶ。） */
// 【補足】`?.()` はオプショナル呼び出し。文脈外（observeRequestDispatch の外）や
// onDispatch が undefined のときは何もしない。
export function markRequestDispatched(): void {
  requestDispatchContext.getStore()?.();
}

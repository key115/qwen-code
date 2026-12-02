/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Chat Completions パイプラインが SDK に渡した最終リクエストを、
// ロギング用デコレーターがそのまま観測できるようにする AsyncLocalStorage を定義する。
// - 値を設定する側: core/loggingContentGenerator/loggingContentGenerator.ts（openaiRequestCaptureContext.run(...)）
// - 値を読み出して呼ぶ側: core/openaiContentGenerator/pipeline.ts（getStore()?.(openaiRequest)）
// 引数で受け渡すと ContentGenerator の API を変える必要があるため、非同期コンテキスト経由で受け渡している【推測】。
import { AsyncLocalStorage } from 'node:async_hooks';
import type OpenAI from 'openai';

/**
 * Lets the `LoggingContentGenerator` decorator observe the exact OpenAI
 * request that `ContentGenerationPipeline` built and handed to the SDK,
 * including provider-injected fields (`extra_body`, `metadata`,
 * `stream_options`, `samplingParams` pass-through keys, etc.) — without
 * which the logger would have to reconstruct a parallel request and
 * silently miss those fields.
 *
 * 日本語
 * `LoggingContentGenerator` デコレーターが、`ContentGenerationPipeline` が組み立てて SDK に渡した
 * 正確な OpenAI リクエストを観測できるようにする。プロバイダーが注入したフィールド（`extra_body`、
 * `metadata`、`stream_options`、`samplingParams` のパススルーキーなど）も含まれる。これが無いと
 * ロガーは並行してリクエストを再構築する必要があり、それらのフィールドを黙って取りこぼしてしまう。
 * 【補足】型としては「リクエストを受け取って何も返さないコールバック」。
 */
export type OpenAIRequestCapture = (
  request: OpenAI.Chat.ChatCompletionCreateParams,
) => void;

// 【補足】run(callback, fn) で設定したコールバックは fn 内の await を跨いでも getStore() で取得できる。
// 設定されていなければ getStore() は undefined になるので、呼び出し側は `?.()` で安全に呼ぶ。
export const openaiRequestCaptureContext =
  new AsyncLocalStorage<OpenAIRequestCapture>();

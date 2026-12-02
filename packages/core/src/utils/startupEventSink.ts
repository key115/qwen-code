/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-package sink for startup-time profiler events.
 *
 * The cli package owns the actual startup profiler (`packages/cli/src/utils/startupProfiler.ts`)
 * but core-package code (config init, MCP discovery, LlmClient.setTools, etc.) is
 * the source of several first-screen / first-paint metrics. To avoid an
 * undesirable core → cli dependency, core code records events via this sink,
 * and the cli registers a real handler at startup.
 *
 * When no handler is registered (the common case in tests / non-interactive
 * paths / when QWEN_CODE_PROFILE_STARTUP=0), `recordStartupEvent` is a no-op
 * with O(1) overhead.
 *
 * 日本語
 * 起動時プロファイラーのイベントを受け取る、パッケージ横断の受け口（sink）。
 *
 * 実際の起動プロファイラーは cli パッケージが持っている（`packages/cli/src/utils/startupProfiler.ts`）が、
 * 初回描画（first-screen / first-paint）系の指標のいくつかは core パッケージのコード
 * （設定初期化、MCP サーバー探索、LlmClient.setTools など）で発生する。core → cli という望ましくない
 * 依存を避けるため、core のコードはこの sink 経由でイベントを記録し、cli が起動時に実際のハンドラーを登録する。
 *
 * ハンドラー未登録時（テスト、非対話モード、QWEN_CODE_PROFILE_STARTUP=0 のときなど、よくあるケース）は
 * `recordStartupEvent` は何もしない（O(1) のオーバーヘッドのみ）。
 *
 * 【補足】このファイルの役割: 依存性逆転のための単純なコールバック登録口。モジュールスコープの変数
 * `sink` に関数を 1 つ保持する（ESM モジュールはシングルトンとして 1 度だけ評価されるので、
 * Java の static フィールドに近い）。cli 側の登録箇所は packages/cli/src/llm.tsx の setStartupEventSink(...) 呼び出し。
 */

import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('STARTUP_EVENT_SINK');

// 【補足】イベントに付ける属性（キー → 文字列/数値/真偽値）。`Record<K, V>` は Java の Map<K, V> 相当の型。
export type StartupEventAttrs = Record<string, string | number | boolean>;

// 【補足】sink の関数型（イベント名と任意の属性を受け取り、何も返さない）。
export type StartupEventSink = (
  name: string,
  attrs?: StartupEventAttrs,
) => void;

let sink: StartupEventSink | null = null;

/**
 * Registers the active sink. Typically called once at cli entry.
 *
 * 日本語
 * 有効な sink を登録する。通常は cli の起動時に 1 度だけ呼ばれる。null を渡すと登録解除になる。
 */
export function setStartupEventSink(handler: StartupEventSink | null): void {
  sink = handler;
}

/**
 * Records a startup event. Safe to call from any package; no-op when no sink
 * is registered.
 *
 * 日本語
 * 起動イベントを記録する。どのパッケージから呼んでも安全で、sink 未登録時は何もしない。
 */
export function recordStartupEvent(
  name: string,
  attrs?: StartupEventAttrs,
): void {
  if (sink) {
    try {
      sink(name, attrs);
    } catch (err) {
      // Profiler sinks must never throw into hot paths (this is called
      // from startup-critical code: config init, MCP discovery, setTools),
      // but route the failure through `debugLogger` so a corrupted sink
      // doesn't silently drop every subsequent event. `debugLogger` is
      // quiet by default and visible under `QWEN_CODE_DEBUG=1` and in the
      // debug log file — matching how other "must never throw" sites in
      // this PR (e.g. AppContainer's `setTools` flush) surface errors.
      //
      // 日本語
      // プロファイラーの sink は性能上重要な経路（ホットパス）に例外を投げてはならない（ここは設定初期化、
      // MCP 探索、setTools といった起動に不可欠なコードから呼ばれる）。ただし、壊れた sink のせいで
      // 以降のイベントがすべて黙って失われないよう、失敗は `debugLogger` に記録する。`debugLogger` は
      // 既定では出力されず、`QWEN_CODE_DEBUG=1` やデバッグログファイルで見える。これは同じ PR 内の
      // 他の「決して例外を投げてはならない」箇所（例: AppContainer の `setTools` フラッシュ）のエラー表出方法に合わせている。
      debugLogger.error(
        `startup event sink threw for '${name}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

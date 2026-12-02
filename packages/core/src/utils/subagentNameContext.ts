/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「今実行中の処理がどのサブエージェントに属するか」を、引数で受け渡さずに
// 非同期処理の連鎖全体で参照できるようにするコンテキスト（AsyncLocalStorage）を定義する。
// AsyncLocalStorage は Java の ThreadLocal に近いが、スレッドではなく async/await や Promise の
// 呼び出し連鎖（非同期コンテキスト）単位で値が引き継がれる点が異なる。
// 値を設定する側: packages/core/src/agents/runtime/agent-core.ts（subagentNameContext.run / subagentIdentityContext.run）、
//   packages/core/src/tools/advisor.ts（'advisor' 名で run）。
// 値を読む側: packages/core/src/telemetry/request-lifecycle.ts、tool-lifecycle.ts、LoggingContentGenerator など（getStore()）。

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Label used for API calls that do not originate from a subagent
 * (i.e. calls made by the main conversation).
 *
 * 日本語
 * サブエージェント由来ではない API 呼び出し（つまりメインの会話から行われた呼び出し）に付けるラベル。
 */
export const MAIN_SOURCE = 'main';

/**
 * AsyncLocalStorage carrying the name of the subagent that owns the current
 * execution context. When set, `LoggingContentGenerator` annotates emitted
 * telemetry events with this name so the `/stats` panel can attribute API
 * calls to the originating subagent. When unset, API calls are attributed
 * to `MAIN_SOURCE` ("main").
 *
 * AgentCore wraps its reasoning loop in `subagentNameContext.run(this.name,
 * ...)`; the content generator reads the store inside its per-call logging
 * helpers.
 *
 * 日本語
 * 現在の実行コンテキストを所有するサブエージェントの名前を保持する AsyncLocalStorage。
 * 値が設定されていれば、`LoggingContentGenerator` は送出するテレメトリイベントにこの名前を付与し、
 * `/stats` パネルで API 呼び出しを発生元のサブエージェントに帰属できるようにする。
 * 未設定なら API 呼び出しは `MAIN_SOURCE`（"main"）に帰属する。
 *
 * AgentCore は推論ループを `subagentNameContext.run(this.name, ...)` で包み、
 * コンテンツジェネレーターは呼び出しごとのログ出力ヘルパー内でこのストアを読む。
 */
export const subagentNameContext = new AsyncLocalStorage<string>();

/** Stable per-invocation identity of the current subagent. （現在のサブエージェントの、呼び出し単位で安定した識別情報） */
export interface SubagentIdentity {
  /** Agent type name (e.g. "general-purpose"), from the agent config. （エージェント設定由来のエージェント種別名。例: "general-purpose"） */
  type: string;
  /** Unique id for this invocation, so repeated calls stay distinguishable. （この呼び出し固有の ID。同じ種別を繰り返し呼んでも区別できるようにする） */
  id: string;
  /** Human-readable business/task name for this invocation. （この呼び出しの人間が読める業務/タスク名） */
  taskName?: string;
}

/**
 * Carries the current subagent's local UI identity alongside
 * `subagentNameContext`, which retains the stable agent type used by existing
 * telemetry consumers.
 *
 * 日本語
 * 現在のサブエージェントのローカル UI 用の識別情報を保持する。`subagentNameContext` と並行して使われ、
 * そちらは既存のテレメトリ利用側が使う安定したエージェント種別名をそのまま保持し続ける
 * （【補足】互換性のため名前用と詳細識別用の 2 つのストアに分けている）。
 */
export const subagentIdentityContext =
  new AsyncLocalStorage<SubagentIdentity>();

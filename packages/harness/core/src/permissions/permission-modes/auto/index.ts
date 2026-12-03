/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Auto mode: the host implementation behind `PermissionModes.Auto`.
 *
 * Verdicts come from a process-wide LLM classifier; each session/agent uses a
 * `(sessionId, agentId)` view. `auto-classifier` owns the views and state,
 * `classifier` assembles and calls the prompt, `denial-tracking` holds the
 * breaker, `denials` feeds `/permissions`.
 *
 * The barrel exports only `SessionPermissionManager` and `config-checker-deps`.
 *
 * 日本語
 * auto モード: `PermissionModes.Auto` の背後にあるホスト側実装。
 *
 * 判定（verdict）はプロセス全体で共有される LLM 分類器（classifier）が出す。各セッション/エージェントは
 * `(sessionId, agentId)` 単位のビュー（view）を通して使う。`auto-classifier` がビューと状態を保持し、
 * `classifier` がプロンプトを組み立てて呼び出し、`denial-tracking` がブレーカー（連続拒否時の
 * 遮断装置）を持ち、`denials` が `/permissions` コマンドに拒否履歴を提供する。
 *
 * バレル（barrel: まとめて re-export する入口ファイル）が公開するのは
 * `SessionPermissionManager` と `config-checker-deps` だけ。
 */

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Auto mode: the host implementation behind `PermissionModes.Auto`.
 *
 * Verdicts come from a process-wide LLM classifier; each session/agent uses a
 * `(sessionId, agentId)` view. `auto-classifier` owns the views and state,
 * `classifier` assembles and calls the prompt, `denial-tracking` holds the
 * breaker, `denials` feeds `/permissions`.
 *
 * The barrel exports only `SessionPermissionManager` and `config-checker-deps`.
 *
 * 日本語
 * auto モード: `PermissionModes.Auto` の背後にあるホスト側実装。
 *
 * 判定（verdict）はプロセス全体で共有される LLM 分類器（classifier）が出す。各セッション/エージェントは
 * `(sessionId, agentId)` 単位のビュー（view）を通して使う。`auto-classifier` がビューと状態を保持し、
 * `classifier` がプロンプトを組み立てて呼び出し、`denial-tracking` がブレーカー（連続拒否時の
 * 遮断装置）を持ち、`denials` が `/permissions` コマンドに拒否履歴を提供する。
 *
 * バレル（barrel: まとめて re-export する入口ファイル）が公開するのは
 * `SessionPermissionManager` と `config-checker-deps` だけ。
 */

// 【補足】このファイルの役割: auto モード実装（このディレクトリ）の公開窓口。
// auto-classifier.ts の分類器クラス群と、classifier.ts のツール情報参照・メッセージ変換ヘルパーを
// re-export する。上と同じ説明コメントがライセンスヘッダーの前後に 2 回あるのは元のソースのまま。
// 【注意: 実装との差異】コメントは「SessionPermissionManager と config-checker-deps だけを export」と
// あるが、このファイル自体は AutoClassifier などを export している。上位の permissions 側バレルの
// 方針を指している可能性がある【推測】。

export {
  AutoClassifier,
  AutoClassifierView,
  SESSION_AUTO_KEY,
  type AutoClassifierSession,
} from './auto-classifier.js';

export {
  buildClassifierToolLookup,
  toClassifierMessages,
} from './classifier.js';

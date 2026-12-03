/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createAskFactsStore,
  type AskFactsStore,
} from './ask-handler/ask-facts.js';

// 【補足】このファイルの役割: セッション（Config 1 つ）ごとに 1 個ずつ持つ
// 「権限確認（ask）の副経路（side-channel）」の状態をまとめたクラスを定義する。
// 中身は ask-handler/ask-facts.ts の AskFactsStore（ask が誰によってどう決着したかの記録）だけ。
// config/config.ts で Config 生成時に作られ、権限チェーン全体（プロンプト表示側＝presenter と
// 実行前ゲート tool-executor/streaming/pre-execution-gate.ts など）から共有フィールドとして参照される。

/**
 * Per-session permission side-channel state.
 *
 * The ask facts used to be a module-level map keyed by the bare tool call id
 * with no session in the key at all, so two sessions using the same id shared
 * one entry and whichever consumed it first emptied it for the other. Holding
 * one store per `Config` puts the cap at session scope, and a session can no
 * longer read facts recorded for another session's ask.
 *
 * Created eagerly with the config so the whole permission chain can take it as
 * a plain field rather than threading it through optional accessors.
 *
 * 日本語
 * セッション単位の、権限確認（permission）用の副経路（side-channel）状態。
 *
 * 以前は ask の事実（ask facts）をモジュールレベルの Map に保持し、キーは素のツール呼び出し ID
 * だけでセッションが含まれていなかった。そのため同じ ID を使う 2 つのセッションが 1 つのエントリを
 * 共有し、先に読み取った（消費した）側がもう一方の分まで空にしてしまっていた。
 * `Config` ごとにストアを 1 つ持たせることで影響範囲をセッション内に閉じ込め、
 * 他セッションの ask で記録された事実を読めないようにしている。
 *
 * Config と同時に即座に（eager に）生成するので、権限チェーン全体はこれを
 * オプショナルなアクセサ経由で受け渡すのではなく、普通のフィールドとして受け取れる。
 *
 * 【補足】Java でいえば「グローバルな static Map をやめて、セッションスコープの Bean にした」変更に相当する。
 */
export class PermissionAskChannel {
  /** Ask-settlement facts the presenter records and the execution gate reads. （ask の決着結果。プロンプト表示側が記録し、実行ゲートが読む） */
  readonly askFacts: AskFactsStore = createAskFactsStore();
}

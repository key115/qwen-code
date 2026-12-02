/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemPrompt } from '../prompts/types.js';
import type { Message } from '../protocol/transcript/message.js';

import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import { stripThoughtSignaturesFromMessages } from '../protocol/transcript/conversation-history.js';

// 【補足】このファイルの役割: 1 回のサブエージェント実行における「現在の会話履歴」と
// 「プロンプトキャッシュ用スナップショット（CacheSafeQuerySnapshot）」を保持する入れ物。
// このサブエージェントの中からさらに fork（親の会話を引き継ぐ分岐エージェント）を起動するとき、
// fork 側はここに保持された会話・システムプロンプト・ツールスキーマを読んで
// 親と同じリクエスト接頭辞（prefix）を再現し、LLM プロバイダーのプロンプトキャッシュを共有する。
// 生成: agents/agent-setup.ts の buildSubagentRegistries()（new SubagentForkContext()）
// 書き込み: agents/run-subagent.ts の runSubagent()（seed / appendMessage / setCacheSafeSnapshot）
// 読み出し: AgentLoopContext の各アクセサ経由で core/forkedAgent.ts などの fork 処理

/**
 * Live conversation and prompt-cache state of a single subagent invocation.
 *
 * `buildSubagentRegistries()` creates the holder and wires the child's
 * `AgentLoopContext` fork accessors to it up front, so a nested fork inherits
 * its direct caller's live state without anyone having to rewrite the
 * (readonly) context afterwards. `runSubagent()` calls {@link seed} with the
 * invocation's context messages and rendered system prompt right before the
 * query loop starts, then feeds it via {@link appendMessage} /
 * {@link setCacheSafeSnapshot}.
 *
 * A class instead of a set of closures: it retains only these three fields for
 * the subagent's lifetime rather than the whole setup scope that produced them.
 * The accessors are bound properties so they can be handed to the context and
 * to query() directly.
 *
 * 日本語
 * 1 回のサブエージェント呼び出しにおける、生きた（実行中に更新される）会話と
 * プロンプトキャッシュの状態。
 *
 * `buildSubagentRegistries()` がこの保持オブジェクトを作り、子の `AgentLoopContext` の
 * fork 用アクセサを最初からここへ結び付けておく。そのため、入れ子の fork は
 * 直接の呼び出し元の生きた状態を引き継げ、（readonly な）コンテキストを後から
 * 書き換える必要がない。`runSubagent()` はクエリループ開始直前に、その呼び出しの
 * コンテキストメッセージと描画済みシステムプロンプトで {@link seed} を呼び、
 * 以降は {@link appendMessage} / {@link setCacheSafeSnapshot} で更新していく。
 *
 * クロージャ群ではなくクラスにしている理由: サブエージェントの存続期間中に保持するのを
 * この 3 フィールドだけに限り、それらを作ったセットアップ処理のスコープ全体を
 * 保持し続けない（メモリリーク回避）ため。アクセサはバインド済みプロパティ
 * （アロー関数のフィールド）なので、コンテキストや query() にそのまま渡せる。
 * 【補足】通常のメソッド `foo() {}` を関数値として渡すと `this` が失われるが、
 * `readonly foo = () => {...}` のアロー関数フィールドは定義時の `this` を保持する。
 * Java のメソッド参照 `this::foo` と同じ感覚で渡せるようにする工夫。
 */
export class SubagentForkContext {
  private messages: Message[] = [];
  private systemPrompt: SystemPrompt | undefined;
  private cacheSafeSnapshot: CacheSafeQuerySnapshot | null = null;
  // 【補足】messages: このサブエージェントの会話履歴（クエリループが出すメッセージを逐次追加）。
  // systemPrompt: seed 時のシステムプロンプト。cacheSafeSnapshot: 直近の LLM リクエストの
  // キャッシュ安全なスナップショット（モデル・システムプロンプト・ツールスキーマ等）。まだ無ければ null。

  /** Installs the starting state for one invocation. Called once. （1 回の呼び出しの初期状態を設定する。1 度だけ呼ばれる。） */
  seed(state: {
    messages?: readonly Message[];
    systemPrompt: SystemPrompt;
  }): void {
    this.messages = [...(state.messages ?? [])];
    this.systemPrompt = state.systemPrompt;
  }

  // 【補足】以下は AgentLoopContext の同名アクセサとしてそのまま渡される関数群。
  // getSystemPrompt / getParentToolSchemas は、実際に送ったリクエストのスナップショットが
  // あればそれを優先する（キャッシュ共有のため「実際に送った値」と一致させる必要がある）。
  // stripThoughtsFromConversationHistory は、履歴から思考署名（thought signature）を除去した
  // 新しい配列に差し替える。プロバイダーによっては別バックエンドが出した思考署名を
  // 拒否するため、プロバイダー切替時などに次のリクエスト前に除去する
  // （protocol/transcript/conversation-history.ts の説明より）。

  readonly getConversationMessages = (): readonly Message[] => this.messages;

  readonly stripThoughtsFromConversationHistory = (): void => {
    this.messages = stripThoughtSignaturesFromMessages(this.messages);
  };

  readonly getSystemPrompt = (): SystemPrompt | undefined =>
    this.cacheSafeSnapshot?.systemPrompt ?? this.systemPrompt;

  readonly getParentToolSchemas = () => this.cacheSafeSnapshot?.toolSchemas;

  readonly getCacheSafeQuerySnapshot = (): CacheSafeQuerySnapshot | null =>
    this.cacheSafeSnapshot;

  readonly appendMessage = (message: Message): void => {
    this.messages.push(message);
  };

  readonly setCacheSafeSnapshot = (snapshot: CacheSafeQuerySnapshot): void => {
    this.cacheSafeSnapshot = snapshot;
  };
}

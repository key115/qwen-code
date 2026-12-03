/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../interface/message/message.js';
import type { Turn } from '../../interface/turn/turn.js';

/**
 * Standard in-memory implementation of the {@link Turn} aggregate.
 *
 * A turn represents one agent-loop: it starts with a human-authored user
 * message and contains every message produced for that prompt (assistant
 * responses, tool results, system events). All messages in a turn share the
 * same {@link promptId}.
 *
 * Fields are kept package-visible so that the factory can populate them
 * directly after `new TurnImpl()`. External callers consume the aggregate
 * through the {@link Turn} interface.
 *
 * 日本語
 * Turn 集約の標準的なインメモリ実装。
 *
 * 1 つのターンはエージェントループ 1 回分を表す。人間が書いた user メッセージから始まり、
 * そのプロンプトのために生まれた全メッセージ（アシスタントの応答、ツール結果、システムイベント）を含む。
 * ターン内の全メッセージは同じ promptId を共有する。
 *
 * ファクトリーが `new TurnImpl()` の直後に値を直接詰められるよう、フィールドはパッケージ内から
 * 見える（public の）ままにしている。外部の呼び出し側は Turn インターフェース経由で使う。
 *
 * 【補足】このファイルの役割: Turn の実装クラス。生成と値の設定は factory/turn-factory.ts が行う。
 * TypeScript には Java のような package-private が無いため、「public だが外部は interface 型で
 * 受け取る」ことで実質的に読み取り専用として扱わせている。
 */
export class TurnImpl implements Turn {
  promptId = '';
  sessionId = '';
  requestSetId: string | undefined;
  promptText = '';
  inputMode: 'prompt' | 'bash' = 'prompt';
  agentId: string | undefined;
  compactBoundary = false;
  messages: readonly Message[] = [];

  constructor() {
    // Intentionally empty: all construction logic lives in the factory.
    // 意図的に空にしている: 組み立てロジックはすべてファクトリー側にある。
  }

  getPromptId(): string {
    return this.promptId;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getRequestSetId(): string | undefined {
    return this.requestSetId;
  }

  // 【補足】ターン内で最初に現れる user ロールのメッセージを起点とみなす。
  // ファクトリーは必ず user メッセージから始まるターンを作るので、見つからない場合は不整合として例外にする。
  getUserMessage(): Message {
    const user = this.messages.find((m) => m.getRole() === 'user');
    if (!user) {
      throw new Error(`Turn ${this.promptId} has no user message.`);
    }
    return user;
  }

  getPromptText(): string {
    return this.promptText;
  }

  getInputMode(): 'prompt' | 'bash' {
    return this.inputMode;
  }

  getAgentId(): string | undefined {
    return this.agentId;
  }

  // 【補足】サブエージェント ID を持つ＝サイドチェーン上のターン、という判定。
  isSidechain(): boolean {
    return this.agentId !== undefined;
  }

  getRewindTargetUuid(): string {
    return this.getUserMessage().getUuid();
  }

  isCompactBoundary(): boolean {
    return this.compactBoundary;
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }
}

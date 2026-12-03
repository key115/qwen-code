/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../../interface/message/message.js';
import type { MessageForkInfo } from '../../interface/message/message-fork-info.js';

/**
 * Standard in-memory implementation of the {@link Message} aggregate.
 *
 * Fields are kept package-visible so that the factory can populate them
 * directly after `new MessageImpl()`. External callers consume the aggregate
 * through the {@link Message} interface.
 *
 * 日本語
 * {@link Message} 集約（aggregate）の標準的なインメモリ実装。
 *
 * ファクトリーが `new MessageImpl()` の直後にフィールドへ直接値を入れられるよう、
 * フィールドはパッケージ内から見える状態（public）にしてある。外部の利用者は
 * {@link Message} インターフェース経由でのみこの集約を扱う。
 *
 * 【補足】このファイルの役割:
 * - セッション記録（transcript、JSONL）の 1 行 = 1 メッセージを表すドメインオブジェクト。
 * - 生成元: `sessions/factory/message-factory.ts`（`new MessageImpl()` して各フィールドを埋める）。
 * - 利用先: `session-impl.ts`（Session がメッセージ列を保持）、turn-factory.ts（ターン分割）など。
 * - TypeScript にはパッケージプライベートが無いため、Java の「package-private + ファクトリー」を
 *   「public フィールド + インターフェース型で公開」で代用している。
 */
export class MessageImpl implements Message {
  // 【補足】メッセージ同士の関係（会話グラフ DAG の構造）を表すフィールド群。
  // - uuid: このメッセージ自身の ID（DAG のノードキー）
  // - parent: 直前に追記されたメッセージの uuid（会話チェーンの辺）。先頭なら null
  // - logicalParent: 圧縮（compaction）後の先頭が「要約された元の末尾」を指す意味上の辺
  // - sidechainOf / sidechain / agentId: サブエージェントの会話（サイドチェーン）に属するかどうか
  // 初期値の '' / null / false は「ファクトリーが値を入れる前」の仮の値。
  uuid = '';
  sessionId = '';
  turnId: string | undefined;
  parent: string | null = null;
  logicalParent: string | null | undefined;
  sidechainOf: string | undefined;
  timestamp = '';
  // 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
  // この 4 つ以外の値を代入するとコンパイルエラーになる。
  role: 'user' | 'assistant' | 'system' | 'attachment' = 'user';
  // 【補足】payload はプロトコル上の生メッセージ（JSONL に書かれる中身）。
  // 型を決め打ちせず Record<string, unknown>（任意キーの辞書）として保持する。
  payload: Record<string, unknown> | undefined;
  promptId: string | undefined;
  requestSetId: string | undefined;
  agentId: string | undefined;
  hiddenUserMessage = false;
  toolResult = false;
  compactSummary = false;
  meta = false;
  sidechain = false;
  // 【補足】ユーザーメッセージの発生源（'human'、'auto-continuation' など）。
  // isLocallySourced() の判定に使う。
  origin: { readonly kind: string } | undefined;
  resumable = true;
  forkedFrom: MessageForkInfo | undefined;

  getUuid(): string {
    return this.uuid;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getTurnId(): string | undefined {
    return this.turnId;
  }

  getParent(): string | null {
    return this.parent;
  }

  getLogicalParent(): string | null | undefined {
    return this.logicalParent;
  }

  getSidechainOf(): string | undefined {
    return this.sidechainOf;
  }

  getTimestamp(): string {
    return this.timestamp;
  }

  getPromptId(): string | undefined {
    return this.promptId;
  }

  getRequestSetId(): string | undefined {
    return this.requestSetId;
  }

  getAgentId(): string | undefined {
    return this.agentId;
  }

  getRole(): 'user' | 'assistant' | 'system' | 'attachment' {
    return this.role;
  }

  isHiddenUserMessage(): boolean {
    return this.hiddenUserMessage;
  }

  isToolResult(): boolean {
    return this.toolResult;
  }

  isCompactSummary(): boolean {
    return this.compactSummary;
  }

  isMeta(): boolean {
    return this.meta;
  }

  isSidechain(): boolean {
    return this.sidechain;
  }

  // 【補足】このメッセージが「ローカル（人間の入力 or 自動継続）」由来かを返す。
  // origin は user メッセージにしか意味がないため、user 以外は常に true。
  // origin が未設定の古い記録も人間の入力とみなす（後方互換）。
  isLocallySourced(): boolean {
    if (this.role !== 'user') {
      return true;
    }
    const kind = this.origin?.kind;
    return kind === undefined || kind === 'human' || kind === 'auto-continuation';
  }

  // 【補足】セッション検索用のテキスト。assistant は本文テキスト、user は表示用テキストを返す。
  // system / attachment は getDisplayableUserText() が undefined なので '' になる。
  getSearchText(): string {
    if (this.role === 'assistant') {
      return extractTextFromPayload(this.payload);
    }
    return this.getDisplayableUserText() ?? '';
  }

  // 【補足】履歴表示用のユーザーテキスト。本物のプロンプトがあればそれを、無ければ
  // フォールバック表示（スラッシュコマンドなど）を返す。`??` は左辺が null/undefined の時だけ右辺を使う演算子。
  getDisplayableUserText(): string | undefined {
    if (this.role !== 'user') {
      return undefined;
    }
    return this.getRealUserPromptText() ?? this.getPromptFallbackText();
  }

  getRealUserPromptText(): string | null {
    if (this.role !== 'user') {
      return null;
    }
    const text = extractTextFromPayload(this.payload);
    // 【補足】`||` なので空文字列も null に変換される（「プロンプト無し」と同じ扱い）。
    return text || null;
  }

  // 【補足】この標準実装ではフォールバック表示を持たないので常に undefined。
  // 【推測】コマンド/スラッシュのラッパー表示を持つ派生実装やサブクラスで上書きする想定。
  getPromptFallbackText(): string | undefined {
    return undefined;
  }

  isResumable(): boolean {
    return this.resumable;
  }

  getForkedFrom(): MessageForkInfo | undefined {
    return this.forkedFrom;
  }

  getPayload(): Record<string, unknown> | undefined {
    return this.payload;
  }
}

// 【補足】payload の content からテキストを取り出すヘルパー。content は次の 2 形式がある:
//   1. 文字列: { content: "こんにちは" } → そのまま返す
//   2. ブロック配列: { content: [{ type: 'text', text: 'a' }, { type: 'tool_use', ... }] }
//      → text を持つブロックだけ連結して "a" を返す（ツール呼び出し等は無視）
// それ以外（payload 無し、想定外の型）は空文字列を返す。
function extractTextFromPayload(
  payload: Record<string, unknown> | undefined,
): string {
  if (!payload) {
    return '';
  }
  const content = payload['content'];
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === 'object' && block && 'text' in block
          ? String(block['text'] ?? '')
          : '',
      )
      .join('');
  }
  return '';
}

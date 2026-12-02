/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マルチエージェント機能で使う「セッションの出所（source type）」定数と、
// 人間向けのセッション一覧から隠すべきセッションの判定、エージェント用ネイティブセッション ID の生成。
// 主な利用箇所: packages/cli/src/serve/server/session-list.ts（isHiddenCatalogSource）、
// serve/server/session-restore.ts、ui/hooks/useSessionPicker.ts、config/config.ts（AGENT_SESSION_SOURCE_TYPE）。

import { createHash } from 'node:crypto';

// TODO(multi-agent): nothing creates `agent-host` sessions since the thread
// subsystem (and its host-session owner) was removed. Persisted ones are still
// hidden and kept read-only; drop the source type once none can remain.
// TODO(multi-agent): スレッドサブシステム（およびそのホストセッションの所有者）が削除されて以降、
// `agent-host` セッションを作るものは無い。永続化済みのものは引き続き隠され読み取り専用で保持される。
// 残存し得るものが無くなったらこの source type を削除すること。
export const AGENT_HOST_SESSION_SOURCE_TYPE = 'agent-host';

/**
 * A top-level task session that belongs to one agent.
 *
 * The bridge's spawn request carries no persona, so an agent session is told
 * who it is by its source type, with the agent's id in `sourceId`. The child
 * recognises itself at `newSession`, reads
 * the workspace roster, and applies its own definition before it goes live.
 * This identifies the agent; the shared ACP process is not a crash boundary.
 *
 * 日本語
 * 1 つのエージェントに属するトップレベルのタスクセッション。
 *
 * ブリッジの spawn 要求はペルソナ（persona）を運ばないため、エージェントセッションは
 * source type によって自分が誰かを知らされ、エージェントの id は `sourceId` に入る。
 * 子プロセスは `newSession` の時点で自分がエージェントセッションだと認識し、ワークスペースの
 * 名簿（roster）を読み、稼働開始前に自分の定義を適用する。
 * これはエージェントを識別するためのもので、共有の ACP プロセスはクラッシュの隔離境界ではない。
 */
export const AGENT_SESSION_SOURCE_TYPE = 'agent';

/**
 * Machine-owned sessions no session listing or count shows: the agent host
 * and each agent's task sessions. A person still opens one by id.
 *
 * 日本語
 * どのセッション一覧・件数にも表示しない、機械が所有するセッション: エージェントホストと
 * 各エージェントのタスクセッション。人が id を指定して開くことはできる。
 */
export const HIDDEN_CATALOG_SOURCE_TYPES: readonly string[] = [
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
];

export function isHiddenCatalogSource(sourceType: string | undefined): boolean {
  return (
    sourceType !== undefined && HIDDEN_CATALOG_SOURCE_TYPES.includes(sourceType)
  );
}

/** UUID v5 in the standard URL namespace: ACP only accepts RFC UUIDs. （標準の URL 名前空間での UUID v5。ACP は RFC 準拠の UUID しか受け付けないため） */
// 【補足】UUID v5 の手順（RFC 4122）:
// 1. 名前空間 UUID（URL 名前空間 6ba7b811-...）のバイト列と name を連結して SHA-1 を計算
// 2. 先頭 16 バイトを取り、byte[6] の上位 4 ビットをバージョン 5、byte[8] の上位 2 ビットを variant (10) に設定
// 3. 8-4-4-4-12 のハイフン区切り 16 進文字列に整形
// 同じ name からは常に同じ UUID が得られる（決定的）。`!` は「undefined ではない」と型に伝える非 null アサーション。
function uuidV5Url(name: string): string {
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update(name)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The hidden Qwen session an agent answers from in one chat session
 * (session multi-agent, session-multi-agent design §3.1). Deterministic per (agent, chat session),
 * so every @-mention of that agent in that session resumes one native
 * session.
 *
 * 日本語
 * あるチャットセッション内でエージェントが応答に使う、隠し Qwen セッション
 * （セッション内マルチエージェント。session-multi-agent 設計 §3.1）。(エージェント, チャットセッション)
 * の組ごとに決定的なので、そのセッション内でそのエージェントを @ メンションするたびに、
 * 同じ 1 つのネイティブセッションが再開される。
 */
export function sessionAgentNativeSessionId(
  agentId: string,
  chatSessionId: string,
): string {
  return uuidV5Url(
    `qwen-code:session-agent:${agentId}:chat-session:${chatSessionId}`,
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { STANDALONE_SESSION_SOURCE_TYPE } from '@qwen-code/acp-bridge/sessionSource';
import { normalizeSessionIdForLookup } from '../config/session-id.js';

// 【補足】このファイルの役割: 永続化されたセッションの作成時メタデータ（parentSessionId/sourceType/sourceId）
// から、そのセッションが「live（リアルタイム音声 realtime_voice 由来）」か「standalone（単独会話）」か、
// また新形式（explicit）か旧形式（legacy）かを分類し、読み込み可能かを判断する。
// 主な呼び出し元: packages/cli/src/serve/acp-http/dispatch.ts、serve/server/session-restore.ts、
// serve/server/session-list.ts、serve/conversations/standalone-session-service.ts。
// 分類ルール（トップレベル）:
// - sourceType='default' かつ sourceId が 'realtime_voice:<何か>' → live / explicit
// - sourceType=STANDALONE_SESSION_SOURCE_TYPE かつ sourceId なし → standalone / explicit
// - sourceType が未設定または 'default' かつ sourceId なし → standalone / legacy（旧ビルドが書いたもの）
export const LIVE_SESSION_SOURCE_PREFIX = 'realtime_voice:';
export { STANDALONE_SESSION_SOURCE_TYPE };

export interface LiveSessionCreationMetadata {
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
}

// 【補足】メタデータを読むストレージの抽象。'active'（通常）と 'archived'（アーカイブ済み）の 2 か所を探せる。
// 読めなければ例外ではなく undefined を返す（"IfReadable"）。テストではこのインターフェースを差し替える。
export interface ConversationSessionMetadataStore {
  readCreationMetadataIfReadable(
    sessionId: string,
    state: 'active' | 'archived',
  ): Promise<LiveSessionCreationMetadata | undefined>;
}

export type ConversationSessionKind = 'live' | 'standalone';

export interface ConversationSessionLineage {
  kind: ConversationSessionKind;
  persistence: 'explicit' | 'legacy';
}

export interface LoadableConversationSession {
  kind: ConversationSessionKind;
  persistence: 'explicit' | 'legacy';
  /**
   * Classification of the persisted parent, set only when this session has a
   * parent and that parent is still readable and classifies as top-level.
   * Undefined for a top-level session, and for an explicit standalone child
   * whose parent has been archived away or deleted: that child is
   * self-describing, so a parent it can no longer produce is not evidence
   * against it. Callers that require proven lineage must check this rather
   * than infer it from `kind`.
   *
   * 日本語
   * 永続化された親セッションの分類。このセッションに親があり、その親がまだ読めて、
   * かつトップレベルとして分類できる場合にのみ設定される。
   * トップレベルのセッションでは undefined。また親がアーカイブで消えた/削除された explicit な
   * standalone 子セッションでも undefined: その子は自己記述的（self-describing）なので、もう出せない
   * 親は不利な証拠にならない。系譜（lineage）の証明が必要な呼び出し側は、`kind` から推測せず
   * このフィールドを確認すること。
   */
  parentSource?: ConversationSessionLineage;
  metadata: LiveSessionCreationMetadata;
}

export function isReservedLiveSessionSource(source: {
  sourceType?: string;
  sourceId?: string;
}): boolean {
  return (
    source.sourceType === 'default' &&
    source.sourceId?.startsWith(LIVE_SESSION_SOURCE_PREFIX) === true
  );
}

export function isCompatibleLiveSessionSource(source: {
  sourceType?: string;
  sourceId?: string;
}): boolean {
  const sourceId = source.sourceId;
  return (
    isReservedLiveSessionSource(source) &&
    typeof sourceId === 'string' &&
    sourceId.length > LIVE_SESSION_SOURCE_PREFIX.length
  );
}

export function isReservedStandaloneSessionSource(source: {
  sourceType?: string;
}): boolean {
  return source.sourceType === STANDALONE_SESSION_SOURCE_TYPE;
}

function isCompatibleLegacyStandaloneSource(source: {
  sourceType?: string;
  sourceId?: string;
}): boolean {
  return (
    source.sourceId === undefined &&
    (source.sourceType === undefined || source.sourceType === 'default')
  );
}

export function classifyTopLevelConversationSource(
  metadata: LiveSessionCreationMetadata,
): LoadableConversationSession | undefined {
  if (metadata.parentSessionId !== undefined) return undefined;
  if (isCompatibleLiveSessionSource(metadata)) {
    return { kind: 'live', persistence: 'explicit', metadata };
  }
  if (
    isReservedStandaloneSessionSource(metadata) &&
    metadata.sourceId === undefined
  ) {
    return { kind: 'standalone', persistence: 'explicit', metadata };
  }
  if (isCompatibleLegacyStandaloneSource(metadata)) {
    return { kind: 'standalone', persistence: 'legacy', metadata };
  }
  return undefined;
}

// Any single-path-segment name the transcript store could hold. Deliberately
// wider than the storage enumeration pattern: parent ids written by older
// builds (nil/v6/v7 UUIDs, agent-suffixed ids) must stay resolvable, while
// path separators can never reach the joined transcript path.
// 日本語
// トランスクリプト（会話記録）ストアが保持し得る、単一パスセグメントの名前すべて。意図的に
// ストレージの列挙パターンより広くしてある: 旧ビルドが書いた親 id（nil/v6/v7 UUID、エージェント接尾辞付き id）
// を解決できるままにしつつ、パス区切り文字が結合後のトランスクリプトパスに決して届かないようにする。
// 【補足】WINDOWS_DEVICE_NAME_PATTERN は CON/NUL/COM1 など Windows の予約デバイス名を拒否するためのもの
// （そうした名前のファイルを開くとデバイスにアクセスしてしまう）。どちらもパストラバーサル対策。
const SAFE_TRANSCRIPT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const WINDOWS_DEVICE_NAME_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

async function readExistingMetadata(
  sessionId: string,
  store: ConversationSessionMetadataStore,
): Promise<LiveSessionCreationMetadata | undefined> {
  if (
    !SAFE_TRANSCRIPT_NAME_PATTERN.test(sessionId) ||
    WINDOWS_DEVICE_NAME_PATTERN.test(sessionId)
  ) {
    return undefined;
  }
  // Creation metadata is immutable, so one tolerant read per location
  // decides. Probing the location around the read would only turn a
  // concurrent archive move into a spurious "not found": a session moved
  // before the active read is found by the archived read, and a session
  // moved after it was already read correctly.
  // 作成時メタデータは不変なので、場所ごとに 1 回の寛容な読み取りで決まる。読み取りの前後で
  // 場所を確認（probe）しても、並行するアーカイブ移動を偽の「見つからない」に変えるだけである:
  // active の読み取り前に移動したセッションは archived の読み取りで見つかり、読み取り後に移動した
  // セッションはすでに正しく読めている。
  // 【補足】`??` は左辺が null/undefined のときだけ右辺を評価する演算子。active で見つからなければ archived を読む。
  return (
    (await store.readCreationMetadataIfReadable(sessionId, 'active')) ??
    (await store.readCreationMetadataIfReadable(sessionId, 'archived'))
  );
}

// 【補足】セッション id からメタデータを読み、読み込み可能な会話セッションとして分類する。
// 手順:
// 1. メタデータが無ければ undefined。
// 2. トップレベル（親なし）として分類できればそれを返す。
// 3. 親 id が無い、または自分自身を親にしている（正規化後に一致）なら undefined。
// 4. explicit standalone 子: 親が消えていれば子だけで成立。親が読めるなら standalone トップレベルでなければ拒否。
// 5. sourceType/sourceId を持つその他の子は拒否。
// 6. 旧形式の子: 親を読んでトップレベル分類できれば、その kind を引き継いで legacy として返す。
export async function readLoadableConversationSession(
  sessionId: string,
  store: ConversationSessionMetadataStore,
): Promise<LoadableConversationSession | undefined> {
  const metadata = await readExistingMetadata(sessionId, store);
  if (!metadata) return undefined;

  const topLevel = classifyTopLevelConversationSource(metadata);
  if (topLevel) return topLevel;

  const parentSessionId = metadata.parentSessionId;
  // No shape validation beyond the reader's own path-safety gate: the storage
  // layer decides what resolves, so ids written by older builds keep working.
  // 読み取り側自身のパス安全ゲート以外に形の検証はしない: 何が解決できるかはストレージ層が決めるので、
  // 旧ビルドが書いた id も引き続き動作する。
  if (
    parentSessionId === undefined ||
    normalizeSessionIdForLookup(parentSessionId) ===
      normalizeSessionIdForLookup(sessionId)
  ) {
    return undefined;
  }

  if (
    isReservedStandaloneSessionSource(metadata) &&
    metadata.sourceId === undefined
  ) {
    // Self-describing: the reserved source decides the kind, so a parent that
    // is gone cannot disqualify the child. A parent that is still readable and
    // contradicts depth-1 standalone lineage can — which also rejects a
    // grandchild or a lineage cycle, because neither parent classifies as
    // top-level.
    // 自己記述的: 予約された source が kind を決めるので、消えた親が子を失格にすることはない。
    // まだ読めて、かつ深さ 1 の standalone 系譜と矛盾する親は失格にできる — これにより孫セッションや
    // 系譜の循環も拒否される（どちらの場合も親がトップレベルとして分類されないため）。
    const parent = await readExistingMetadata(parentSessionId, store);
    if (parent === undefined) {
      return { kind: 'standalone', persistence: 'explicit', metadata };
    }
    const parentSource = classifyTopLevelConversationSource(parent);
    if (parentSource?.kind !== 'standalone') return undefined;
    return {
      kind: 'standalone',
      persistence: 'explicit',
      parentSource: {
        kind: parentSource.kind,
        persistence: parentSource.persistence,
      },
      metadata,
    };
  }

  if (metadata.sourceType !== undefined || metadata.sourceId !== undefined) {
    return undefined;
  }

  const parent = await readExistingMetadata(parentSessionId, store);
  if (!parent) return undefined;
  const parentSource = classifyTopLevelConversationSource(parent);
  if (!parentSource) return undefined;
  return {
    kind: parentSource.kind,
    persistence: 'legacy',
    parentSource: {
      kind: parentSource.kind,
      persistence: parentSource.persistence,
    },
    metadata,
  };
}

// 【補足】live 会話（またはそれと互換な旧形式）として読み込める場合のみメタデータを返す。
// explicit standalone は live の経路では扱わないので除外。旧形式の standalone 子は、
// 親も旧形式 standalone の場合だけ許可する。呼び出し元: serve/server/session-restore.ts、serve/acp-http/dispatch.ts、
// serve/routes/session.ts、serve/live/live-task-service.ts。
export async function readLoadableLiveConversationMetadata(
  sessionId: string,
  store: ConversationSessionMetadataStore,
): Promise<LiveSessionCreationMetadata | undefined> {
  const result = await readLoadableConversationSession(sessionId, store);
  if (
    !result ||
    (result.kind === 'standalone' && result.persistence === 'explicit')
  ) {
    return undefined;
  }
  if (
    result.kind === 'standalone' &&
    result.metadata.parentSessionId !== undefined
  ) {
    // The general reader already classified the parent; re-reading the store
    // here would only duplicate that work.
    // 汎用の読み取り関数がすでに親を分類済み。ここでストアを読み直しても同じ作業の重複になるだけ。
    if (
      result.parentSource?.kind !== 'standalone' ||
      result.parentSource.persistence !== 'legacy'
    ) {
      return undefined;
    }
  }
  return result.metadata;
}

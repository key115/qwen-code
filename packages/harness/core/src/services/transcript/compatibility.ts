/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { drainTranscriptSteps } from './cooperative.js';
import type {
  AssistantMessage,
  CompactMetadata,
  UserMessage,
} from '../../protocol/transcript/message.js';
import type {
  Entry,
  TranscriptMessage,
} from '../../protocol/transcript/entry.js';
import { isTranscriptMessage } from '../../protocol/transcript/entry.js';
import { isTaskLifecycleSubtype } from '../../protocol/transcript/message-utils.js';
import type { TranscriptIndex } from './index.js';
import { isToolResultMessage } from './graph-resolver.js';
import { COMPACT_TAIL_THRESHOLD_BYTES } from './scanner.js';

// 【補足】このファイルの役割: 過去バージョンのトランスクリプトに残る「古い形」を、読み込み時だけ
// 現在の形に直す（ファイルは書き換えない、読み取り専用のマイグレーション）。
// index.ts で作ったインデックスを入力に、会話グラフ解決（graph-resolver.ts）が使えるメッセージ集合を作る。
// 主な補正内容:
// 1. 圧縮（compact）境界より前のメッセージの刈り込み（大きいファイルのみ）
// 2. 旧形式で parentUuid にプロバイダーのメッセージ ID が入っていたものを UUID に付け替え
// 3. キュー投入コマンド（queued_command）直後で親を失ったメッセージの親を補完
// 4. 圧縮時に要約されずに残した区間（preserved segment）を要約の後ろにつなぎ直し
// 各補正の件数は diagnostics に記録される。主な利用元: repository.ts、resume-reader.ts。

// 【補足】どの互換補正を何件適用したかの記録（ログやテストでの確認用）。
export interface CompatibilityDiagnostic {
  readonly kind:
    | 'legacy-provider-parent-repaired'
    | 'queued-command-parent-repaired'
    | 'preserved-segment-relinked'
    | 'preserved-segment-broken'
    | 'pre-compact-message-pruned';
  readonly count: number;
}

// 【補足】補正後のビュー。messagesByUuid は Map の挿入順 = ファイル順を保っている点が重要
// （後続処理が「前のメッセージ」を参照するため）。
export interface CompatibleTranscriptView {
  readonly messagesByUuid: ReadonlyMap<string, TranscriptMessage>;
  readonly orderByUuid: ReadonlyMap<string, number>;
  readonly diagnostics: readonly CompatibilityDiagnostic[];
  readonly hasCompactBoundary: boolean;
}

export interface TranscriptCompatibilityOptions {
  /** Keeps active-lineage nodes that precede a Compact Boundary. （圧縮境界より前にあるアクティブ系列のノードも保持する。） */
  // 【補足】通常のレジュームでは不要だが、巻き戻し（rewind）や fork で圧縮前の地点を選ぶ場合に true にする。
  readonly retainPreCompactHistory?: boolean;
}

/** Applies named, read-only migrations for historical transcript shapes. （過去のトランスクリプト形式に対して、名前付きの読み取り専用マイグレーションを適用する。） */
// 【補足】yield* は別のジェネレーターに処理を委譲し、その戻り値を受け取る構文。
// これにより各補正ステップも cooperative.ts の実行器で細かく中断可能になる。
export function* applyTranscriptCompatibilitySteps(
  index: TranscriptIndex,
  options: TranscriptCompatibilityOptions = {},
): Generator<void, CompatibleTranscriptView> {
  const diagnostics: CompatibilityDiagnostic[] = [];
  const messages = yield* collectResumeMessagesSteps(
    index,
    diagnostics,
    options.retainPreCompactHistory === true,
  );
  const providerParentRepairs =
    yield* normalizeLegacyProviderParentsSteps(messages);
  if (providerParentRepairs > 0) {
    diagnostics.push({
      kind: 'legacy-provider-parent-repaired',
      count: providerParentRepairs,
    });
  }
  const queuedCommandRepairs = yield* repairQueuedCommandParentsSteps(messages);
  if (queuedCommandRepairs > 0) {
    diagnostics.push({
      kind: 'queued-command-parent-repaired',
      count: queuedCommandRepairs,
    });
  }
  const preservedResult = options.retainPreCompactHistory
    ? yield* applyHistoricalPreservedSegmentRelinksSteps(messages)
    : yield* applyPreservedSegmentRelinksSteps(messages);
  if (preservedResult.kind) {
    diagnostics.push({
      kind: preservedResult.kind,
      count: preservedResult.count,
    });
  }
  return {
    messagesByUuid: messages,
    orderByUuid: new Map(
      [...messages.keys()].map((uuid) => [
        uuid,
        index.orderByUuid.get(uuid) ?? Number.MAX_SAFE_INTEGER,
      ]),
    ),
    diagnostics,
    hasCompactBoundary: [...messages.values()].some(isCompactBoundary),
  };
}

// 【補足】インデックスからメッセージだけを集める。ファイルが大きい（COMPACT_TAIL_THRESHOLD_BYTES 超）
// 場合は、確定済みの圧縮境界（preserved segment なし）に出会うたびにそれまでのメッセージを捨てる。
// 境界以降の要約だけあれば会話を再開できるので、メモリと処理時間を節約できる。
// 一時的なシステムメッセージ（shouldSkipPersistedMessage）はここで除外する。
function* collectResumeMessagesSteps(
  index: TranscriptIndex,
  diagnostics: CompatibilityDiagnostic[],
  retainPreCompactHistory: boolean,
): Generator<void, Map<string, TranscriptMessage>> {
  const messages = new Map<string, TranscriptMessage>();
  const prunePreCompact =
    !retainPreCompactHistory &&
    index.snapshot.size > COMPACT_TAIL_THRESHOLD_BYTES;
  const compactCommits = yield* collectCompactCommitsSteps(index);
  let pruned = 0;
  for (const indexed of index.entriesInFileOrder) {
    yield;
    const entry = indexed.entry;
    if (!isTranscriptMessage(entry) || shouldSkipPersistedMessage(entry)) {
      continue;
    }
    if (
      prunePreCompact &&
      isCompactBoundary(entry) &&
      !entry.compactMetadata?.preservedSegment &&
      isCommittedCompactBoundary(entry, indexed.order, compactCommits)
    ) {
      pruned += messages.size;
      messages.clear();
    }
    messages.set(entry.uuid, entry);
  }
  if (pruned > 0) {
    diagnostics.push({ kind: 'pre-compact-message-pruned', count: pruned });
  }
  return messages;
}

// 【補足】圧縮境界の「確定（コミット）」記録。active-leaf エントリ（explicit=false）が compactBoundaryUuid を
// 持つと、その境界が確定したことを意味する。order はそのエントリのファイル内位置。
export interface CompactCommit {
  readonly order: number;
  readonly sessionId: string;
}

/** 结构扫描与完整兼容读取共用隐式提交语义，按边界 UUID 独立追踪。 */
// 構造スキャン（scanner.ts）と完全な互換読み込みで、同じ「暗黙のコミット」セマンティクスを共有する。
// 境界 UUID ごとに独立して追跡する。
export function recordCompactCommit(
  entry: Entry,
  order: number,
  commits: Map<string, CompactCommit>,
): void {
  if (
    entry.type === 'active-leaf' &&
    !entry.explicit &&
    entry.compactBoundaryUuid
  ) {
    commits.set(entry.compactBoundaryUuid, {
      order,
      sessionId: entry.sessionId,
    });
  }
}

function* collectCompactCommitsSteps(
  index: TranscriptIndex,
): Generator<void, ReadonlyMap<string, CompactCommit>> {
  const commits = new Map<string, CompactCommit>();
  for (const indexed of index.entriesInFileOrder) {
    yield;
    recordCompactCommit(indexed.entry, indexed.order, commits);
  }
  return commits;
}

// 【補足】圧縮境界が確定済みかを判定する。
// - requiresActiveLeafCommit が無い境界（旧形式や preserved segment 付き）は無条件で確定扱い。
// - ある場合は、境界より後ろ（order が大きい）に同じセッションのコミット記録があるときだけ確定。
// 圧縮処理の途中でクラッシュした場合に、未確定の境界で古い履歴を捨ててしまう事故を防ぐ二段階コミット。
export function isCommittedCompactBoundary(
  boundary: Pick<TranscriptMessage, 'type' | 'uuid' | 'sessionId'> & {
    readonly requiresActiveLeafCommit?: boolean;
  },
  boundaryOrder: number,
  commits: ReadonlyMap<string, CompactCommit>,
): boolean {
  if (
    boundary.type !== 'system' ||
    boundary.requiresActiveLeafCommit !== true
  ) {
    return true;
  }
  const commit = commits.get(boundary.uuid);
  return (
    commit !== undefined &&
    commit.order > boundaryOrder &&
    commit.sessionId === boundary.sessionId
  );
}

// 【補足】レジューム時に復元すべきでない一時的なシステムメッセージを判定する:
// タスクのライフサイクル通知、一時的な権限モード表示、古い権限モード切替の警告文。
function shouldSkipPersistedMessage(message: TranscriptMessage): boolean {
  if (message.type !== 'system') {
    return false;
  }
  return (
    isTaskLifecycleSubtype(message.subtype) ||
    message.subtype === 'permission_mode_transient' ||
    (message.subtype === 'informational' &&
      isStalePermissionModeWarning(message.content))
  );
}

// 【補足】YOLO モード等の切替案内（Shift+Tab / Alt+Q）を含む情報メッセージかを文字列で判定する
// 旧データ向けのヒューリスティック。
function isStalePermissionModeWarning(content: string): boolean {
  if (typeof content !== 'string') return false;
  const hasSwitchHint =
    content.includes('Shift+Tab') || content.includes('Alt+Q');
  return (
    hasSwitchHint &&
    (content.includes('YOLO mode') || content.includes("Don't Ask mode"))
  );
}

// 【補足】旧バージョンでは parentUuid/logicalParentUuid に、トランスクリプトの UUID ではなく
// LLM プロバイダー側のメッセージ ID（message.message.id）が入っていることがあった。
// 1. まず「プロバイダーメッセージ ID → それを持つ UUID 一覧」の対応表を作る。
// 2. 各メッセージの親参照が UUID として見つからなければ、対応表で UUID に変換する。
// 変換したメッセージは新しいオブジェクトで Map を上書きする（元のインデックスは変更しない）。
function* normalizeLegacyProviderParentsSteps(
  messages: Map<string, TranscriptMessage>,
): Generator<void, number> {
  const nestedMessageIdToUuids = new Map<string, string[]>();
  for (const [uuid, message] of messages) {
    yield;
    const nestedMessageId = getNestedMessageId(message);
    if (!nestedMessageId) {
      continue;
    }
    const uuids = nestedMessageIdToUuids.get(nestedMessageId) ?? [];
    uuids.push(uuid);
    nestedMessageIdToUuids.set(nestedMessageId, uuids);
  }

  let repairs = 0;
  for (const [uuid, message] of messages) {
    yield;
    const parentUuid = yield* normalizeLegacyParentReferenceSteps(
      message,
      message.parentUuid,
      messages,
      nestedMessageIdToUuids,
    );
    const logicalParentUuid = yield* normalizeLegacyParentReferenceSteps(
      message,
      message.logicalParentUuid,
      messages,
      nestedMessageIdToUuids,
    );
    if (
      parentUuid === message.parentUuid &&
      logicalParentUuid === message.logicalParentUuid
    ) {
      continue;
    }
    const normalized: TranscriptMessage = {
      ...message,
      parentUuid: parentUuid ?? null,
    };
    if (logicalParentUuid !== undefined) {
      normalized.logicalParentUuid = logicalParentUuid;
    }
    messages.set(uuid, normalized);
    repairs++;
  }
  return repairs;
}

// 【補足】parentUuid が無い（null）メッセージの直前が「キュー投入コマンド」の添付で、かつその添付に
// 親がある場合、同じ親を引き継がせる。旧バージョンの書き込みでチェーンが途切れていたケースの修復。
function* repairQueuedCommandParentsSteps(
  messages: Map<string, TranscriptMessage>,
): Generator<void, number> {
  const orderedUuids = [...messages.keys()];
  let repairs = 0;
  for (let index = 1; index < orderedUuids.length; index++) {
    yield;
    const uuid = orderedUuids[index];
    const message = uuid ? messages.get(uuid) : undefined;
    if (!message || message.parentUuid) {
      continue;
    }
    const previousUuid = orderedUuids[index - 1];
    const previous = previousUuid ? messages.get(previousUuid) : undefined;
    if (
      !previous ||
      !isQueuedCommandAttachment(previous) ||
      !previous.parentUuid
    ) {
      continue;
    }
    messages.set(message.uuid, { ...message, parentUuid: previous.parentUuid });
    repairs++;
  }
  return repairs;
}

// 【補足】通常レジューム用の preserved segment つなぎ直し。
// 圧縮時、直近の応答区間（head〜tail）は要約せずそのまま残され、要約メッセージ（anchor）の後ろに
// つながるべきだが、ファイル上の parentUuid は圧縮前のまま。そこで読み込み時に親を付け替える。
// 1. 最後の圧縮境界と、最後の preserved segment 付き境界の位置を探す。
// 2. 両者が同じ（= 最新の境界が preserved segment を持つ）ときだけ区間をつなぎ直す。
// 3. 最後の境界より前にあり、保持区間に含まれないメッセージは削除する（要約で置き換え済みのため）。
function* applyPreservedSegmentRelinksSteps(
  messages: Map<string, TranscriptMessage>,
): Generator<
  void,
  {
    kind?: CompatibilityDiagnostic['kind'];
    count: number;
  }
> {
  let lastSegment: PreservedSegment | undefined;
  let lastSegmentBoundaryIndex = -1;
  let lastBoundaryIndex = -1;
  const entryIndex = new Map<string, number>();
  let index = 0;
  for (const message of messages.values()) {
    yield;
    entryIndex.set(message.uuid, index);
    if (isCompactBoundary(message)) {
      lastBoundaryIndex = index;
      if (message.compactMetadata?.preservedSegment) {
        lastSegment = message.compactMetadata.preservedSegment;
        lastSegmentBoundaryIndex = index;
      }
    }
    index++;
  }
  if (!lastSegment) {
    return { count: 0 };
  }

  let preservedUuids = new Set<string>();
  let relinkCount = 0;
  if (lastSegmentBoundaryIndex === lastBoundaryIndex) {
    const relinked = yield* relinkPreservedSegmentSteps(messages, lastSegment);
    if (!relinked.ok) {
      return { kind: 'preserved-segment-broken', count: relinked.count };
    }
    preservedUuids = relinked.preservedUuids;
    relinkCount = relinked.count;
  }

  for (const [uuid] of messages) {
    yield;
    const messageIndex = entryIndex.get(uuid);
    if (
      messageIndex !== undefined &&
      messageIndex < lastBoundaryIndex &&
      !preservedUuids.has(uuid)
    ) {
      messages.delete(uuid);
      relinkCount++;
    }
  }
  return { kind: 'preserved-segment-relinked', count: relinkCount };
}

/**
 * Historical view keeps pre-compact records, so every preserved segment must
 * be placed after its summary prefix instead of only the latest one. The
 * boundary then continues from the last summarized record (the original
 * parent of the segment head), keeping the boundary on the active lineage so
 * runtime projections of post-compact targets restart at the right summary.
 *
 * 日本語
 * 履歴ビューは圧縮前のレコードも保持するため、最新のものだけでなく全ての preserved segment を、
 * それぞれの要約部分の後ろに配置しなければならない。そのうえで境界は、要約された最後のレコード
 * （区間の先頭 head の元の親）から続くようにする。これにより境界がアクティブな系列上に残り、
 * 圧縮後の地点を対象にした実行時射影が、正しい要約から再開される。
 *
 * 【補足】retainPreCompactHistory=true（巻き戻し・fork 用）のときに使われる。
 * 壊れた区間（head が見つからない等）は数えるだけで処理を続け、最後に broken として報告する。
 */
function* applyHistoricalPreservedSegmentRelinksSteps(
  messages: Map<string, TranscriptMessage>,
): Generator<
  void,
  {
    kind?: CompatibilityDiagnostic['kind'];
    count: number;
  }
> {
  const boundaries: Array<TranscriptMessage & { type: 'system' }> = [];
  for (const message of messages.values()) {
    yield;
    if (
      isCompactBoundary(message) &&
      message.compactMetadata?.preservedSegment
    ) {
      boundaries.push(message);
    }
  }
  let relinkCount = 0;
  let broken = 0;
  for (const boundary of boundaries) {
    yield;
    const segment = boundary.compactMetadata?.preservedSegment;
    const head = segment ? messages.get(segment.headUuid) : undefined;
    if (!segment || !head) {
      broken++;
      continue;
    }
    const summarizedParentUuid = head.parentUuid;
    const relinked = yield* relinkPreservedSegmentSteps(messages, segment);
    if (!relinked.ok) {
      broken++;
      continue;
    }
    relinkCount += relinked.count;
    // Already-relinked copies (for example a forked historical chain) keep
    // their recorded logical parent; pointing it at the anchor would cycle.
    // 既につなぎ直し済みのコピー（例: fork された過去チェーン）は、記録済みの論理的な親を維持する。
    // それを anchor に向けると循環参照になってしまう。
    if (summarizedParentUuid !== segment.anchorUuid) {
      const current = messages.get(boundary.uuid) ?? boundary;
      messages.set(boundary.uuid, {
        ...current,
        logicalParentUuid: summarizedParentUuid,
      });
      relinkCount++;
    }
  }
  if (broken > 0) {
    return { kind: 'preserved-segment-broken', count: broken };
  }
  return relinkCount > 0
    ? { kind: 'preserved-segment-relinked', count: relinkCount }
    : { count: 0 };
}

type PreservedSegment = NonNullable<CompactMetadata['preservedSegment']>;

/** Relinks one preserved segment after its anchor; validates before mutating. （1 つの preserved segment を anchor の後ろにつなぎ直す。変更する前に検証を行う。） */
// 【補足】2 通りの方式がある:
// - messageUuids あり（新形式）: 記録された順序どおりに anchor → u1 → u2 → … と一直線に親を付け替える。
//   先頭が head、末尾が tail か、重複や欠落が無いかを先に全部検証し、問題があれば何も変更せず ok:false。
// - messageUuids なし（旧形式）: tail から parentUuid を遡って head に到達できるかを確認し、head の親だけを anchor にする。
// 最後に、元々 anchor を親にしていた他のメッセージ（要約後に続いた会話）を tail の後ろに付け替える。
function* relinkPreservedSegmentSteps(
  messages: Map<string, TranscriptMessage>,
  segment: PreservedSegment,
): Generator<
  void,
  { ok: boolean; preservedUuids: Set<string>; count: number }
> {
  const preservedUuids = new Set<string>();
  let relinkCount = 0;
  if (segment.messageUuids !== undefined) {
    const ordered = segment.messageUuids;
    if (
      !Array.isArray(ordered) ||
      ordered[0] !== segment.headUuid ||
      ordered.at(-1) !== segment.tailUuid ||
      !messages.has(segment.anchorUuid)
    )
      return { ok: false, preservedUuids, count: 0 };
    // A response with parallel tools has sibling result parents. Following
    // only the final result's ancestry would silently drop the other results.
    // 並列ツール呼び出しを含む応答では、各ツール結果が兄弟関係の親を持つ。最後の結果の祖先だけを
    // 辿ると、他の結果が黙って失われてしまう（そのため記録済みの全 UUID リストを使う）。
    for (const uuid of ordered) {
      yield;
      if (
        typeof uuid !== 'string' ||
        preservedUuids.has(uuid) ||
        !messages.has(uuid) ||
        uuid === segment.anchorUuid
      ) {
        return { ok: false, preservedUuids, count: preservedUuids.size };
      }
      preservedUuids.add(uuid);
    }
    let parentUuid = segment.anchorUuid;
    for (const uuid of ordered) {
      yield;
      const message = messages.get(uuid)!;
      messages.set(uuid, { ...message, parentUuid });
      parentUuid = uuid;
      relinkCount++;
    }
  } else {
    const seen = new Set<string>();
    let current = messages.get(segment.tailUuid);
    let reachedHead = false;
    while (current && !seen.has(current.uuid)) {
      yield;
      seen.add(current.uuid);
      preservedUuids.add(current.uuid);
      if (current.uuid === segment.headUuid) {
        reachedHead = true;
        break;
      }
      current = current.parentUuid
        ? messages.get(current.parentUuid)
        : undefined;
    }
    if (!reachedHead) {
      return { ok: false, preservedUuids, count: seen.size };
    }
    const head = messages.get(segment.headUuid);
    if (head) {
      messages.set(head.uuid, {
        ...head,
        parentUuid: segment.anchorUuid,
      });
      relinkCount++;
    }
  }
  for (const [uuid, message] of messages) {
    yield;
    if (
      message.parentUuid === segment.anchorUuid &&
      uuid !== segment.headUuid
    ) {
      messages.set(uuid, { ...message, parentUuid: segment.tailUuid });
      relinkCount++;
    }
  }
  return { ok: true, preservedUuids, count: relinkCount };
}

// 【補足】1 つの親参照を正規化する。
// - 参照が無い、または既に有効な UUID ならそのまま。
// - プロバイダー ID に対応する UUID が 1 つならそれを採用。
// - 複数ある場合（1 つの応答がストリーミング中に複数レコードへ分割保存されたケース）:
//   ツール結果メッセージなら、そのツール呼び出し ID をすべて含む assistant レコードが一意に決まればそれを採用。
//   決まらなければ、タイムスタンプがこのメッセージ以前のもののうち最後の候補（splitMatch）を採用。
function* normalizeLegacyParentReferenceSteps(
  message: TranscriptMessage,
  parentUuid: string | null | undefined,
  messages: ReadonlyMap<string, TranscriptMessage>,
  nestedMessageIdToUuids: ReadonlyMap<string, readonly string[]>,
): Generator<void, string | null | undefined> {
  if (!parentUuid || messages.has(parentUuid)) {
    return parentUuid;
  }
  const candidates = nestedMessageIdToUuids.get(parentUuid);
  if (!candidates || candidates.length === 0) {
    return parentUuid;
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  let parallelMatch: string | undefined;
  let parallelMatches = 0;
  let splitMatch: string | undefined;
  const toolUseIds = isToolResultMessage(message)
    ? getToolResultIds(message)
    : undefined;
  for (const uuid of candidates) {
    yield;
    const candidate = messages.get(uuid);
    if (toolUseIds && assistantContainsToolUseIds(candidate, toolUseIds)) {
      parallelMatch = uuid;
      parallelMatches++;
    }
    if (candidate && candidate.timestamp <= message.timestamp)
      splitMatch = uuid;
  }
  return (parallelMatches === 1 ? parallelMatch : splitMatch) ?? parentUuid;
}

// 【補足】user/assistant レコード内の、プロバイダー由来のメッセージ ID（message.id）を取り出す。
function getNestedMessageId(message: TranscriptMessage): string | undefined {
  if (message.type !== 'assistant' && message.type !== 'user') {
    return undefined;
  }
  const nestedId = 'id' in message.message ? message.message.id : undefined;
  return typeof nestedId === 'string' && nestedId.length > 0
    ? nestedId
    : undefined;
}

function getToolResultIds(message: TranscriptMessage & UserMessage): string[] {
  if (!Array.isArray(message.message.content)) {
    return [];
  }
  return message.message.content.flatMap((block) =>
    block?.type === 'tool_result' && block.tool_use_id
      ? [block.tool_use_id]
      : [],
  );
}

function assistantContainsToolUseIds(
  candidate: TranscriptMessage | undefined,
  toolUseIds: readonly string[],
): candidate is TranscriptMessage & AssistantMessage {
  if (
    candidate?.type !== 'assistant' ||
    !Array.isArray(candidate.message.content)
  ) {
    return false;
  }
  const candidateIds = new Set(
    candidate.message.content.flatMap((block) =>
      block?.type === 'tool_use' ? [block.id] : [],
    ),
  );
  return toolUseIds.every((id) => candidateIds.has(id));
}

// 【補足】圧縮境界（subtype 'compact_boundary' のシステムメッセージ）かを判定する型ガード。
export function isCompactBoundary(
  message: TranscriptMessage,
): message is TranscriptMessage & {
  type: 'system';
  subtype: 'compact_boundary';
} {
  return message.type === 'system' && message.subtype === 'compact_boundary';
}

function isQueuedCommandAttachment(message: TranscriptMessage): boolean {
  return (
    message.type === 'attachment' &&
    message.attachment?.type === 'queued_command'
  );
}

// 【補足】同期版のエントリーポイント。
export function applyTranscriptCompatibility(
  index: TranscriptIndex,
  options: TranscriptCompatibilityOptions = {},
): CompatibleTranscriptView {
  return drainTranscriptSteps(
    applyTranscriptCompatibilitySteps(index, options),
  );
}

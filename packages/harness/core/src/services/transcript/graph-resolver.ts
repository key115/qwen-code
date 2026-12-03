/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { drainTranscriptSteps } from './cooperative.js';

import type {
  AssistantMessage,
  UserMessage,
} from '../../protocol/transcript/message.js';
import type { TranscriptMessage } from '../../protocol/transcript/entry.js';

// 【補足】このファイルの役割: トランスクリプトに保存されたメッセージ群（parentUuid で親を指す木構造）から、
// 「再開すべき 1 本の会話チェーン」を解決する。
// - 会話は分岐（rewind や再生成）しうるので、まず「どの葉（leaf: 末端メッセージ）から辿るか」を選ぶ。
// - 選んだ葉から親へ遡り、ルートまでの経路を時系列順に並べ直したものがチェーン。
// - 旧データの欠陥（親の欠落、ストリーミング分割された assistant 応答、取り残されたツール結果）を
//   可能な範囲で補って復元する。
// 主な利用元: repository.ts、resume-reader.ts、compatibility.ts（isToolResultMessage）。
// 各処理は Generator（cooperative.ts 参照）で書かれ、同期版/非同期版の両方で使われる。

// 【補足】グラフ解決に必要な最小のビュー（UUID → メッセージ、UUID → ファイル内順序）。
// index.ts の TranscriptIndex や compatibility.ts の CompatibleTranscriptView がこの形を満たす（構造的型付け）。
export interface TranscriptGraphView {
  readonly messagesByUuid: ReadonlyMap<string, TranscriptMessage>;
  readonly orderByUuid: ReadonlyMap<string, number>;
}

// 【補足】葉を自動選択するときの方針。
// includeSidechains: サブエージェント（サイドチェーン）のメッセージも候補にするか。
// includeTeamMessages / includeMetaMessages: チームメッセージ・メタメッセージを候補にするか。
// preferStableAssistant: 応答が完了した（stop_reason あり）assistant を優先するか。
// order: 「最新」を判定する基準（ファイル順 or タイムスタンプ）。
export interface LeafSelectionPolicy {
  readonly includeSidechains: boolean;
  readonly includeTeamMessages: boolean;
  readonly includeMetaMessages: boolean;
  readonly preferStableAssistant: boolean;
  readonly order: 'file-order' | 'timestamp';
  /** Restrict sidechain recovery to one persistent agent identity. （サイドチェーンの復元を、永続的な 1 つのエージェント ID に限定する。） */
  readonly agentId?: string;
}

// 【補足】メインセッションのレジューム用既定方針: サブエージェントは除外し、タイムスタンプで最新を選ぶ。
export const DEFAULT_RESUME_LEAF_POLICY: LeafSelectionPolicy = {
  includeSidechains: false,
  includeTeamMessages: true,
  includeMetaMessages: true,
  preferStableAssistant: true,
  order: 'timestamp',
};

/**
 * Policy for resuming one agent's sidechain. `includeSidechains` and `agentId`
 * only make sense together, and an interrupted agent's last message is often an
 * unfinished assistant turn, so the three overrides live here rather than being
 * reassembled at each call site.
 *
 * 日本語
 * 1 つのエージェントのサイドチェーンを再開するための方針。`includeSidechains` と `agentId` は
 * 組み合わせてはじめて意味を持つ。また中断されたエージェントの最後のメッセージは未完了の assistant ターンで
 * あることが多い。そのため、この 3 つの上書き設定を各呼び出し箇所で組み立て直すのではなく、ここにまとめている。
 */
export function subagentResumeLeafPolicy(agentId: string): LeafSelectionPolicy {
  return {
    ...DEFAULT_RESUME_LEAF_POLICY,
    includeSidechains: true,
    preferStableAssistant: false,
    agentId,
  };
}

// 【補足】チェーン解決時の問題: parent-cycle（親を辿ったら循環した）、broken-chain（親が見つからない）。
export type GraphDiagnostic =
  | { readonly kind: 'parent-cycle'; readonly uuid: string }
  | {
      readonly kind: 'broken-chain';
      readonly uuid: string;
      readonly parentUuid: string;
    };

export interface ResolvedTranscriptChain {
  readonly leafUuid?: string;
  readonly messages: readonly TranscriptMessage[];
  readonly diagnostics: readonly GraphDiagnostic[];
}

// 【補足】明示的に指定された葉（active-leaf で記録された UUID 等）が見つからない、または対象エージェントに
// 属さない場合の例外。黙って別の葉にすると意図しない会話が復元されるため、明確にエラーにする。
export class TranscriptConsistencyError extends Error {
  readonly code = 'TRANSCRIPT_ACTIVE_LEAF_INVALID';

  constructor(
    readonly leafUuid: string,
    message = `Active transcript leaf not found: ${leafUuid}`,
  ) {
    super(message);
    this.name = 'TranscriptConsistencyError';
  }
}

type ConversationTranscriptMessage = TranscriptMessage &
  (UserMessage | AssistantMessage);

interface ResumeLeafCandidate {
  /** The user or assistant message that identifies a resumable branch. （再開可能な分岐を識別する user または assistant メッセージ。） */
  readonly leaf: ConversationTranscriptMessage;
}

// 【補足】再開可能な葉候補の UUID 集合を返す（同期版）。
export function computeLeafUuids(
  graph: TranscriptGraphView,
): ReadonlySet<string> {
  return new Set(
    drainTranscriptSteps(computeResumeLeafCandidatesSteps(graph)).map(
      (candidate) => candidate.leaf.uuid,
    ),
  );
}

// 【補足】再開可能な葉候補を計算する。手順:
// 1. 親として参照されている UUID を集める（会話メッセージ user/assistant からの参照は別集合にも記録）。
// 2. 誰の親でもない末端メッセージ（terminal）ごとに、親を遡って最も近い user/assistant を探す
//    （system や attachment で終わっている枝でも、その手前の会話メッセージを葉とみなすため）。
//    探索結果は ancestors にメモ化し、同じ経路を何度も辿らないようにする。
// 3. その会話メッセージが他の会話メッセージの親でなければ、葉候補として登録する。
function* computeResumeLeafCandidatesSteps(
  graph: TranscriptGraphView,
): Generator<void, readonly ResumeLeafCandidate[]> {
  const parentUuids = new Set<string>();
  const conversationParentUuids = new Set<string>();
  for (const message of graph.messagesByUuid.values()) {
    yield;
    if (message.parentUuid) {
      parentUuids.add(message.parentUuid);
      if (message.type === 'user' || message.type === 'assistant') {
        conversationParentUuids.add(message.parentUuid);
      }
    }
  }

  const candidates = new Map<string, ResumeLeafCandidate>();
  const ancestors = new Map<
    string,
    ConversationTranscriptMessage | undefined
  >();
  for (const terminal of graph.messagesByUuid.values()) {
    yield;
    if (parentUuids.has(terminal.uuid)) {
      continue;
    }
    const seen = new Set<string>();
    let current: TranscriptMessage | undefined = terminal;
    let ancestor: ConversationTranscriptMessage | undefined;
    while (current && !seen.has(current.uuid)) {
      yield;
      if (ancestors.has(current.uuid)) {
        ancestor = ancestors.get(current.uuid);
        break;
      }
      seen.add(current.uuid);
      if (current.type === 'user' || current.type === 'assistant') {
        ancestor = current;
        break;
      }
      current = current.parentUuid
        ? graph.messagesByUuid.get(current.parentUuid)
        : undefined;
    }
    for (const uuid of seen) {
      yield;
      ancestors.set(uuid, ancestor);
    }
    if (ancestor && !conversationParentUuids.has(ancestor.uuid)) {
      candidates.set(ancestor.uuid, { leaf: ancestor });
    }
  }
  return [...candidates.values()];
}

// 【補足】葉が明示されていないときに、方針に従って既定の葉を 1 つ選ぶ。
// 候補をフィルタ → 完了済み応答を優先（無ければ全候補）→ 最も新しいものを reduce で選ぶ。
function* selectDefaultLeafSteps(
  graph: TranscriptGraphView,
  policy: LeafSelectionPolicy = DEFAULT_RESUME_LEAF_POLICY,
): Generator<void, ConversationTranscriptMessage | undefined> {
  const candidateGraph = scopeLeafCandidatesToAgent(graph, policy.agentId);
  const candidates = (yield* computeResumeLeafCandidatesSteps(candidateGraph))
    .filter(
      // An agent-scoped policy has already narrowed to that agent's sidechain,
      // so it implies includeSidechains — without this, pairing `agentId` with
      // the default `includeSidechains: false` would drop every candidate and
      // resolve to an empty chain instead of the agent's history.
      // エージェント限定の方針では、既にそのエージェントのサイドチェーンに絞り込まれているので、
      // includeSidechains を暗に含むとみなす。これが無いと、`agentId` と既定の `includeSidechains: false`
      // の組み合わせで全候補が落とされ、エージェントの履歴ではなく空のチェーンが解決されてしまう。
      ({ leaf }) =>
        policy.agentId !== undefined ||
        policy.includeSidechains ||
        !leaf.isSidechain,
    )
    .filter(({ leaf }) => policy.includeTeamMessages || !leaf.teamName)
    .filter(({ leaf }) => policy.includeMetaMessages || !leaf.isMeta);
  const stableCandidates = policy.preferStableAssistant
    ? candidates.filter(({ leaf }) => isStableResumeLeaf(leaf))
    : candidates;
  const selectable =
    stableCandidates.length > 0 ? stableCandidates : candidates;
  return selectable.reduce<ResumeLeafCandidate | undefined>(
    (latest, candidate) => {
      if (!latest) {
        return candidate;
      }
      return compareLeafOrder(
        candidate.leaf,
        latest.leaf,
        graph.orderByUuid,
        policy.order,
      ) >= 0
        ? candidate
        : latest;
    },
    undefined,
  )?.leaf;
}

// 【補足】実行時（runtime）用のチェーン解決（同期版）。leafUuid の意味:
// undefined = 方針に従って自動選択、null = 空の会話（明示的に何も無い状態）、文字列 = その葉から辿る。
export function resolveTranscriptChain(
  graph: TranscriptGraphView,
  leafUuid?: string | null,
  policy: LeafSelectionPolicy = DEFAULT_RESUME_LEAF_POLICY,
): ResolvedTranscriptChain {
  return drainTranscriptSteps(
    resolveTranscriptChainWithParentModeSteps(
      graph,
      leafUuid,
      policy,
      'runtime',
    ),
  );
}

/**
 * Resolves the complete historical chain for the active branch.
 *
 * Runtime traversal restarts at a Compact Boundary. Historical traversal
 * follows its `logicalParentUuid` to the pre-compact ancestor. Both views
 * otherwise share leaf selection and compatibility repair behavior.
 *
 * 日本語
 * アクティブな分岐について、完全な過去のチェーンを解決する。
 *
 * 実行時の走査は圧縮境界（Compact Boundary）で打ち切られて再スタートする。過去（historical）の走査は
 * 境界の `logicalParentUuid` を辿って圧縮前の祖先まで遡る。それ以外の葉の選択や互換修復の挙動は両者で共通。
 */
export function resolveHistoricalTranscriptChain(
  graph: TranscriptGraphView,
  leafUuid?: string | null,
  policy: LeafSelectionPolicy = DEFAULT_RESUME_LEAF_POLICY,
): ResolvedTranscriptChain {
  return drainTranscriptSteps(
    resolveTranscriptChainWithParentModeSteps(
      graph,
      leafUuid,
      policy,
      'historical',
    ),
  );
}

// 【補足】チェーン解決の本体。手順:
// 1. leafUuid が null なら空、undefined なら既定の葉を選択、指定ありなら存在とエージェント範囲を検証。
// 2. 葉が system 等なら、親を遡って最も近い user/assistant に正規化する。
// 3. 葉から親を辿ってリストに積む（循環を検出したら診断を残して打ち切り）。
//    親が見つからない場合は、タイムスタンプが 5 秒以内で直前のメッセージを代わりの親とみなす（旧データ救済）。
// 4. 逆順にして古い順に並べ、ストリーミングで分割保存された assistant の断片や取り残されたツール結果を補う。
// 5. 葉の後ろにぶら下がる非会話メッセージ（system など）を追加する。
// 6. エージェント指定があれば、そのエージェントのメッセージだけに絞る。
function* resolveTranscriptChainWithParentModeSteps(
  graph: TranscriptGraphView,
  leafUuid: string | null | undefined,
  policy: LeafSelectionPolicy,
  mode: 'runtime' | 'historical',
): Generator<void, ResolvedTranscriptChain> {
  if (leafUuid === null) {
    return { messages: [], diagnostics: [] };
  }
  const requestedLeaf =
    leafUuid === undefined
      ? yield* selectDefaultLeafSteps(graph, policy)
      : graph.messagesByUuid.get(leafUuid);
  if (leafUuid !== undefined && !requestedLeaf) {
    throw new TranscriptConsistencyError(leafUuid);
  }
  if (requestedLeaf && !isMessageInAgentScope(requestedLeaf, policy.agentId)) {
    throw new TranscriptConsistencyError(
      requestedLeaf.uuid,
      `Active transcript leaf ${requestedLeaf.uuid} does not belong to agent ${policy.agentId}.`,
    );
  }
  const normalizedLeaf = requestedLeaf
    ? yield* normalizeConversationLeafSteps(graph, requestedLeaf)
    : undefined;
  const leaf =
    normalizedLeaf && isMessageInAgentScope(normalizedLeaf, policy.agentId)
      ? normalizedLeaf
      : yield* selectDefaultLeafSteps(graph, policy);
  if (!leaf) {
    return { messages: [], diagnostics: [] };
  }

  const reversed: TranscriptMessage[] = [];
  const seen = new Set<string>();
  const diagnostics: GraphDiagnostic[] = [];
  let current: TranscriptMessage | undefined = leaf;
  while (current) {
    yield;
    if (seen.has(current.uuid)) {
      diagnostics.push({ kind: 'parent-cycle', uuid: current.uuid });
      break;
    }
    seen.add(current.uuid);
    reversed.push(current);
    const parentUuid = getTraversalParentUuid(current, mode);
    if (!parentUuid) {
      break;
    }
    const parent = graph.messagesByUuid.get(parentUuid);
    if (!parent || seen.has(parent.uuid)) {
      const fallback: TranscriptMessage | undefined =
        yield* findTimestampFallbackSteps(graph, current, seen);
      if (fallback) {
        current = fallback;
        continue;
      }
      diagnostics.push(
        parent
          ? { kind: 'parent-cycle', uuid: parent.uuid }
          : {
              kind: 'broken-chain',
              uuid: current.uuid,
              parentUuid,
            },
      );
      break;
    }
    current = parent;
  }
  reversed.reverse();
  const grouped = yield* recoverGroupedAssistantMessagesSteps(
    graph,
    reversed,
    seen,
  );
  const recovered = yield* recoverNonConversationalDescendantsSteps(
    graph,
    leaf,
    grouped,
  );
  return {
    leafUuid: leaf.uuid,
    messages:
      policy.agentId === undefined
        ? recovered
        : recovered.filter((message) =>
            isMessageInAgentScope(message, policy.agentId),
          ),
    diagnostics,
  };
}

// 【補足】走査で辿る親を決める。historical モードの圧縮境界だけは、圧縮前の祖先を指す
// logicalParentUuid を優先する（runtime モードでは境界が実質的なルートになる）。
function getTraversalParentUuid(
  message: TranscriptMessage,
  mode: 'runtime' | 'historical',
): string | null | undefined {
  if (
    mode === 'historical' &&
    message.type === 'system' &&
    message.subtype === 'compact_boundary'
  ) {
    return message.logicalParentUuid ?? message.parentUuid;
  }
  return message.parentUuid;
}

// 【補足】agentId 指定時は、そのエージェントのメッセージだけを含むグラフビューを作る。
function scopeLeafCandidatesToAgent(
  graph: TranscriptGraphView,
  agentId: string | undefined,
): TranscriptGraphView {
  if (agentId === undefined) {
    return graph;
  }
  return {
    messagesByUuid: new Map(
      [...graph.messagesByUuid].filter(([, message]) =>
        isMessageInAgentScope(message, agentId),
      ),
    ),
    // Order is only ever looked up by uuid, so the unscoped map is safe to
    // share — extra entries for filtered-out messages are never consulted.
    // 順序は UUID で引くだけなので、絞り込み前の Map を共有しても安全。除外されたメッセージの
    // 余分なエントリが参照されることはない。
    orderByUuid: graph.orderByUuid,
  };
}

// 【補足】agentId 未指定なら常に true。指定時はそのエージェントのサイドチェーンメッセージのみ true。
export function isMessageInAgentScope(
  message: TranscriptMessage,
  agentId: string | undefined,
): boolean {
  return (
    agentId === undefined ||
    (message.agentId === agentId && message.isSidechain === true)
  );
}

// 【補足】親が欠落したときのタイムスタンプ代替で許容する最大の時間差（5 秒）。5_000 の _ は数値区切り（Java と同じ）。
const MAX_TIMESTAMP_FALLBACK_MS = 5_000;

// 【補足】start から親を遡り、最初に見つかった user/assistant メッセージを返す。
function* normalizeConversationLeafSteps(
  graph: TranscriptGraphView,
  start: TranscriptMessage,
): Generator<void, ConversationTranscriptMessage | undefined> {
  const seen = new Set<string>();
  let current: TranscriptMessage | undefined = start;
  while (current && !seen.has(current.uuid)) {
    yield;
    seen.add(current.uuid);
    if (current.type === 'user' || current.type === 'assistant') {
      return current;
    }
    current = current.parentUuid
      ? graph.messagesByUuid.get(current.parentUuid)
      : undefined;
  }
  return undefined;
}

// 【補足】親が欠落している場合の救済策。current より前（delta >= 0）かつ 5 秒以内で、
// サイドチェーンかどうかが同じ未訪問メッセージのうち、最も時間が近いものを代わりの親として返す。
function* findTimestampFallbackSteps(
  graph: TranscriptGraphView,
  current: TranscriptMessage,
  seen: ReadonlySet<string>,
): Generator<void, TranscriptMessage | undefined> {
  const currentTimestamp = Date.parse(current.timestamp);
  if (Number.isNaN(currentTimestamp)) {
    return undefined;
  }

  let closest: TranscriptMessage | undefined;
  let closestDelta = Number.POSITIVE_INFINITY;
  for (const candidate of graph.messagesByUuid.values()) {
    yield;
    if (seen.has(candidate.uuid)) {
      continue;
    }
    if (candidate.isSidechain !== current.isSidechain) {
      continue;
    }
    const candidateTimestamp = Date.parse(candidate.timestamp);
    if (Number.isNaN(candidateTimestamp)) {
      continue;
    }
    const delta = currentTimestamp - candidateTimestamp;
    if (
      delta >= 0 &&
      delta <= MAX_TIMESTAMP_FALLBACK_MS &&
      delta < closestDelta
    ) {
      closest = candidate;
      closestDelta = delta;
    }
  }
  return closest;
}

// 【補足】葉の子孫のうち、user/assistant 以外（system や attachment など）のメッセージを幅優先探索で集め、
// 時系列順にチェーンの末尾へ追加する。葉選択では会話メッセージしか見ないため、その後ろに付いた
// 通知などが失われないようにする。
function* recoverNonConversationalDescendantsSteps(
  graph: TranscriptGraphView,
  leaf: TranscriptMessage,
  chain: readonly TranscriptMessage[],
): Generator<void, readonly TranscriptMessage[]> {
  const seen = new Set(chain.map((message) => message.uuid));
  const childrenByParentUuid = new Map<string, TranscriptMessage[]>();
  for (const message of graph.messagesByUuid.values()) {
    yield;
    if (
      !message.parentUuid ||
      message.type === 'user' ||
      message.type === 'assistant'
    ) {
      continue;
    }
    const children = childrenByParentUuid.get(message.parentUuid) ?? [];
    children.push(message);
    childrenByParentUuid.set(message.parentUuid, children);
  }

  const recovered: TranscriptMessage[] = [];
  const pending = [leaf.uuid];
  for (let cursor = 0; cursor < pending.length; cursor++) {
    yield;
    const parentUuid = pending[cursor];
    for (const child of childrenByParentUuid.get(parentUuid) ?? []) {
      yield;
      if (seen.has(child.uuid)) {
        continue;
      }
      seen.add(child.uuid);
      recovered.push(child);
      pending.push(child.uuid);
    }
  }
  recovered.sort((left, right) =>
    compareByTimestampThenFileOrder(left, right, graph.orderByUuid),
  );
  return [...chain, ...recovered];
}

// 【補足】ストリーミング応答の復元。1 つの LLM 応答（同じ message.id）が、テキスト・ツール呼び出しごとに
// 複数の assistant レコードとして保存されることがあり、チェーンにはその一部しか乗らない場合がある。
// 手順:
// 1. チェーン上の assistant を message.id ごとのアンカーとして記録する。
// 2. グラフ全体から同じ message.id の兄弟レコードと、各 assistant を親に持つツール結果を集める。
// 3. チェーンに含まれていない兄弟・ツール結果を「取り残し」として回収する。
// 4. アンカーの前後に挿入する（ファイル順でアンカーより前の兄弟は前、それ以外は後ろ）。
// これをしないと、並列ツール呼び出しの一部の tool_use/tool_result が欠け、LLM API がエラーを返す。
function* recoverGroupedAssistantMessagesSteps(
  graph: TranscriptGraphView,
  chain: readonly TranscriptMessage[],
  initiallySeen: ReadonlySet<string> = new Set(
    chain.map((message) => message.uuid),
  ),
): Generator<void, readonly TranscriptMessage[]> {
  const chainAssistants = chain.filter(
    (message): message is TranscriptMessage & AssistantMessage =>
      message.type === 'assistant',
  );
  if (chainAssistants.length === 0) {
    return chain;
  }
  const seen = new Set(initiallySeen);
  const anchorByMessageId = new Map<
    string,
    TranscriptMessage & AssistantMessage
  >();
  for (const assistant of chainAssistants) {
    yield;
    if (assistant.message.id) {
      anchorByMessageId.set(assistant.message.id, assistant);
    }
  }

  const siblingsByMessageId = new Map<string, TranscriptMessage[]>();
  const toolResultsByAssistantUuid = new Map<string, TranscriptMessage[]>();
  for (const message of graph.messagesByUuid.values()) {
    yield;
    if (message.type === 'assistant' && message.message.id) {
      const siblings = siblingsByMessageId.get(message.message.id) ?? [];
      siblings.push(message);
      siblingsByMessageId.set(message.message.id, siblings);
    } else if (isToolResultMessage(message) && message.parentUuid) {
      const results = toolResultsByAssistantUuid.get(message.parentUuid) ?? [];
      results.push(message);
      toolResultsByAssistantUuid.set(message.parentUuid, results);
    }
  }

  const processedGroups = new Set<string>();
  const inserts = new Map<string, TranscriptMessage[]>();
  for (const assistant of chainAssistants) {
    yield;
    const messageId = assistant.message.id;
    if (!messageId || processedGroups.has(messageId)) {
      continue;
    }
    processedGroups.add(messageId);
    const group = siblingsByMessageId.get(messageId) ?? [assistant];
    const orphanedSiblings = group.filter((sibling) => !seen.has(sibling.uuid));
    const orphanedToolResults = group.flatMap(
      (member) =>
        toolResultsByAssistantUuid
          .get(member.uuid)
          ?.filter((result) => !seen.has(result.uuid)) ?? [],
    );
    if (orphanedSiblings.length === 0 && orphanedToolResults.length === 0) {
      continue;
    }
    const anchor = anchorByMessageId.get(messageId);
    if (!anchor) {
      continue;
    }
    const groupOrdered = [...group].sort((left, right) =>
      compareByTimestampThenFileOrder(left, right, graph.orderByUuid),
    );
    orphanedToolResults.sort((left, right) =>
      compareByTimestampThenFileOrder(left, right, graph.orderByUuid),
    );
    const anchorIndex = groupOrdered.findIndex(
      (message) => message.uuid === anchor.uuid,
    );
    const recovered = [
      ...groupOrdered
        .slice(0, Math.max(anchorIndex, 0))
        .filter((message) => !seen.has(message.uuid)),
      ...groupOrdered
        .slice(anchorIndex + 1)
        .filter((message) => !seen.has(message.uuid)),
      ...orphanedToolResults,
    ];
    for (const message of recovered) {
      yield;
      seen.add(message.uuid);
    }
    inserts.set(anchor.uuid, recovered);
  }

  if (inserts.size === 0) {
    return chain;
  }
  return chain.flatMap((message) => {
    const recovered = inserts.get(message.uuid);
    if (!recovered) {
      return [message];
    }
    const anchorOrder =
      graph.orderByUuid.get(message.uuid) ?? Number.MAX_SAFE_INTEGER;
    const before: TranscriptMessage[] = [];
    const after: TranscriptMessage[] = [];
    for (const candidate of recovered) {
      const candidateOrder =
        graph.orderByUuid.get(candidate.uuid) ?? Number.MAX_SAFE_INTEGER;
      const isBefore =
        message.type === 'assistant' &&
        candidate.type === 'assistant' &&
        candidate.message.id === message.message.id &&
        candidateOrder < anchorOrder;
      (isBefore ? before : after).push(candidate);
    }
    return [...before, message, ...after];
  });
}

/**
 * True when a user message carries at least one `tool_result` block. Distinct
 * from `isToolResultUserMessage` in protocol/message-utils, which requires
 * *every* block to be a tool_result.
 *
 * 日本語
 * user メッセージが `tool_result` ブロックを 1 つ以上含むとき true。protocol/message-utils の
 * `isToolResultUserMessage` とは異なる（あちらは *すべての* ブロックが tool_result であることを要求する）。
 */
export function isToolResultMessage(
  message: TranscriptMessage,
): message is TranscriptMessage & UserMessage {
  return (
    message.type === 'user' &&
    Array.isArray(message.message.content) &&
    message.message.content.some((block) => block?.type === 'tool_result')
  );
}

// 【補足】再開地点として安定しているか。assistant の場合、stop_reason がある（応答が最後まで完了した）か
// API エラーメッセージなら安定。生成途中で中断された応答は再開地点として避けたい。
function isStableResumeLeaf(message: TranscriptMessage): boolean {
  return (
    message.type !== 'assistant' ||
    message.message.stop_reason != null ||
    message.isApiErrorMessage === true
  );
}

// 【補足】葉の新旧比較（Java の Comparator と同じく、正なら left が新しい）。timestamp 方針では
// 時刻で比較し、同時刻・解析不能ならファイル順で決める。
function compareLeafOrder(
  left: TranscriptMessage,
  right: TranscriptMessage,
  orderByUuid: ReadonlyMap<string, number>,
  order: LeafSelectionPolicy['order'],
): number {
  if (order === 'timestamp') {
    const timestamp = Date.parse(left.timestamp) - Date.parse(right.timestamp);
    if (!Number.isNaN(timestamp) && timestamp !== 0) {
      return timestamp;
    }
  }
  return (
    (orderByUuid.get(left.uuid) ?? Number.MIN_SAFE_INTEGER) -
    (orderByUuid.get(right.uuid) ?? Number.MIN_SAFE_INTEGER)
  );
}

// 【補足】ISO 8601 形式のタイムスタンプは文字列比較で時系列順になるため localeCompare で比較し、同値ならファイル順。
function compareByTimestampThenFileOrder(
  left: TranscriptMessage,
  right: TranscriptMessage,
  orderByUuid: ReadonlyMap<string, number>,
): number {
  const timestamp = left.timestamp.localeCompare(right.timestamp);
  if (timestamp !== 0) {
    return timestamp;
  }
  return (
    (orderByUuid.get(left.uuid) ?? Number.MAX_SAFE_INTEGER) -
    (orderByUuid.get(right.uuid) ?? Number.MAX_SAFE_INTEGER)
  );
}

export function selectDefaultLeaf(
  graph: TranscriptGraphView,
  policy: LeafSelectionPolicy = DEFAULT_RESUME_LEAF_POLICY,
): ConversationTranscriptMessage | undefined {
  return drainTranscriptSteps(selectDefaultLeafSteps(graph, policy));
}

export function recoverGroupedAssistantMessages(
  graph: TranscriptGraphView,
  chain: readonly TranscriptMessage[],
  initiallySeen?: ReadonlySet<string>,
): readonly TranscriptMessage[] {
  return drainTranscriptSteps(
    recoverGroupedAssistantMessagesSteps(graph, chain, initiallySeen),
  );
}

/** Same traversal as historical readers, yielded in bounded resume batches. （過去履歴リーダーと同じ走査を、上限付きのレジューム用バッチで yield しながら行う。） */
// 【補足】ジェネレーターをそのまま返すので、呼び出し側（resume-reader.ts 等）が runTranscriptSteps で非同期実行できる。
export function resolveTranscriptChainSteps(
  graph: TranscriptGraphView,
  leafUuid?: string | null,
  policy: LeafSelectionPolicy = DEFAULT_RESUME_LEAF_POLICY,
  mode: 'runtime' | 'historical' = 'runtime',
): Generator<void, ResolvedTranscriptChain> {
  return resolveTranscriptChainWithParentModeSteps(
    graph,
    leafUuid,
    policy,
    mode,
  );
}

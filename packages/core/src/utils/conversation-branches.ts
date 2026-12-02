/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from '../services/chatRecordingService.js';
import { projectUserTranscriptForDisplay } from './transcript-records.js';

// 【補足】このファイルの役割: セッションログ（ChatRecord の列）は parentUuid で親を指すツリー（森）構造であり、
// /rewind（巻き戻し）や分岐によって複数の「枝（branch）」を持ちうる。ここでは全レコードを解析して
// 各枝の葉（leaf）・分岐点・/rewind との関係・最初／最後のユーザー発言などを要約し、
// 欠落した親・循環・矛盾する親といった構造上の異常を診断（diagnostics）として報告する。
// 公開 API は inspectConversationBranches のみで、packages/core/src/index.ts から export されている
// （リポジトリ内の直接の利用はテストのみ。セッション分岐の一覧表示・診断用ツール向け【推測】）。
// 関連: ./conversation-chain.ts（1 本の枝を一直線化する処理）。

// 【補足】要約テキスト（ユーザー／アシスタント発言）の最大文字数。
const SUMMARY_TEXT_LIMIT = 200;
// 【補足】type は 'user' だが、ユーザーが実際に入力したプロンプトではない（通知・cron 実行・
// ターン途中の割り込みメッセージ・マルチエージェント関連）レコードの subtype。枝のラベル付けから除外する。
const SYNTHETIC_USER_SUBTYPES = new Set([
  'notification',
  'cron',
  'mid_turn_user_message',
  // Session multi-agent records: their `message` is the model envelope, not
  // text the user typed as a prompt to the main model.
  // TODO(multi-agent): an `agent_mention` IS user-typed; consider labelling
  // branches with its `systemPayload.displayText` instead of skipping it.
  //
  // 日本語
  // セッションのマルチエージェント関連レコード: その `message` はモデル向けのエンベロープであり、
  // ユーザーがメインモデルへのプロンプトとして入力したテキストではない。
  // TODO(multi-agent): `agent_mention` は実際にはユーザーが入力したものなので、スキップする代わりに
  // その `systemPayload.displayText` で枝にラベルを付けることを検討する。
  'agent_mention',
  'agent_message',
]);
// 【補足】会話の中身に影響しない「中立な」system レコードの subtype（タイトル設定、成果物スナップショット、
// ターン結果など）。枝の末尾にこれらだけが付いている場合は取り除き、その手前の実質的なレコードを
// 「意味上の葉（semantic leaf）」とみなす。
const NEUTRAL_TAIL_SUBTYPES = new Set([
  'custom_title',
  'session_artifact_event',
  'session_artifact_snapshot',
  'session_sources_snapshot',
  'generated_ui_state',
  'turn_result',
  'turn_attempt',
  'goal_turn_end',
]);

// 【補足】枝の分類:
// - 'ordinary': /rewind と無関係な通常の枝
// - 'rewind-descendant': 枝の経路上に /rewind レコードを含む（巻き戻した後に続いた枝）
// - 'rewind-sibling': 経路上には含まないが、同じ木の別の枝に /rewind がある（巻き戻しで捨てられた側の枝など【推測】）
// - 'mixed-rewind': 上の両方に当てはまる
export type ConversationBranchClassification =
  | 'ordinary'
  | 'rewind-descendant'
  | 'rewind-sibling'
  | 'mixed-rewind';

// 【補足】1 本の枝の要約。branchPointUuid は他の枝と分かれる直前の共通祖先（分岐がなければ null）、
// recordCounts は経路上のレコード種別ごとの件数、startedAt / updatedAt は枝の最初と（物理的な）最後の時刻。
// `?:` のプロパティは該当テキストがない場合に省略される。
export interface ConversationBranchSummary {
  leafUuid: string;
  branchPointUuid: string | null;
  classification: ConversationBranchClassification;
  containsRewindUuids: string[];
  siblingRewindUuids: string[];
  firstUserTextAfterBranchPoint?: string;
  lastUserText?: string;
  lastAssistantText?: string;
  recordCounts: {
    user: number;
    assistant: number;
    toolResult: number;
    system: number;
  };
  startedAt: string;
  updatedAt: string;
}

// 【補足】構造上の異常の診断結果（判別可能なユニオン型。kind で種類を区別する）:
// - 'missing-parent': 親 uuid がファイル内に存在しない（ログの一部欠落）
// - 'parent-cycle': 親をたどると循環している
// - 'conflicting-parent': 同じ uuid のレコードが複数あり、それぞれ異なる親を指している
export type ConversationBranchDiagnostic =
  | {
      kind: 'missing-parent';
      childUuid: string;
      missingParentUuid: string;
    }
  | {
      kind: 'parent-cycle';
      uuids: string[];
    }
  | {
      kind: 'conflicting-parent';
      uuid: string;
      parentUuids: Array<string | null>;
    };

export interface ConversationBranchAnalysis {
  branches: ConversationBranchSummary[];
  diagnostics: ConversationBranchDiagnostic[];
}

// 【補足】解析用の索引。
// - firstByUuid: uuid → 最初に出現したレコード（同じ uuid が複数回書かれることがあるため）
// - recordsByUuid: uuid → 同じ uuid の全レコード（テキスト抽出時に結合する）
// - childrenByUuid: 親 uuid → 子 uuid の配列（ファイル内の出現順）
// - physicalIndexByUuid: uuid → ファイル内で最初に出現した位置（枝の並び順に使う）
interface ConversationIndex {
  firstByUuid: Map<string, ChatRecord>;
  recordsByUuid: Map<string, ChatRecord[]>;
  childrenByUuid: Map<string, string[]>;
  physicalIndexByUuid: Map<string, number>;
  diagnostics: ConversationBranchDiagnostic[];
}

// 【補足】深さ優先探索（DFS）での各ノードの位置。enteredAt / exitedAt は訪問開始／終了時の通し番号で、
// 「A の区間が B の区間を含む ⇔ A は B の祖先」という性質で祖先判定を O(1) で行うために使う
// （オイラーツアー／入り時刻・出時刻の手法）。rootUuid はそのノードが属する木のルート。
interface ForestPosition {
  rootUuid: string;
  enteredAt: number;
  exitedAt: number;
}

// 【補足】意味上の葉（中立な末尾を除いた葉）と、実際にファイル上で末端にある物理的な葉の組。
interface SemanticLeaf {
  leafUuid: string;
  physicalLeafUuid: string;
}

// 【補足】公開エントリポイント。処理の流れ:
// 1. buildConversationIndex で索引と診断を作る。
// 2. findSemanticLeaves で各枝の意味上の葉を求める（ファイル上の出現順に並べる）。
// 3. countLeafDescendants で「各ノードの下に葉がいくつあるか」を数える（2 以上なら分岐点）。
// 4. /rewind レコードの一覧と、DFS による森の位置情報を作る。
// 5. 葉ごとに summarizeBranch で要約する。
export function inspectConversationBranches(
  records: readonly ChatRecord[],
): ConversationBranchAnalysis {
  if (records.length === 0) return { branches: [], diagnostics: [] };

  const index = buildConversationIndex(records);
  const semanticLeaves = findSemanticLeaves(index);
  const leafCountByAncestor = countLeafDescendants(
    semanticLeaves.map(({ leafUuid }) => leafUuid),
    index.firstByUuid,
  );
  const rewindUuids = [...index.firstByUuid.values()]
    .filter(isRewindRecord)
    .map((record) => record.uuid);
  const forestPositions = indexForest(index);

  const branches = semanticLeaves.map(({ leafUuid, physicalLeafUuid }) =>
    summarizeBranch(
      leafUuid,
      physicalLeafUuid,
      leafCountByAncestor,
      rewindUuids,
      forestPositions,
      index,
    ),
  );

  return { branches, diagnostics: index.diagnostics };
}

// 【補足】親がない（または親が存在しない）ノードを木のルートとして、明示的なスタックを使った
// 反復的 DFS で各ノードに enteredAt / exitedAt を割り当てる。再帰を使わないのは、長い会話でも
// コールスタックがあふれないようにするため【推測】。子を逆順に積むことで、ファイル内の順に訪問する。
// exiting: true のフレームは「子をすべて処理し終えた」タイミングを表す。
function indexForest(index: ConversationIndex): Map<string, ForestPosition> {
  const positions = new Map<string, ForestPosition>();
  let clock = 0;
  for (const [uuid, record] of index.firstByUuid) {
    if (
      record.parentUuid !== null &&
      index.firstByUuid.has(record.parentUuid)
    ) {
      continue;
    }
    const stack: Array<{ uuid: string; exiting: boolean }> = [
      { uuid, exiting: false },
    ];
    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (frame.exiting) {
        const position = positions.get(frame.uuid);
        if (position) position.exitedAt = clock++;
        continue;
      }
      if (positions.has(frame.uuid)) continue;
      positions.set(frame.uuid, {
        rootUuid: uuid,
        enteredAt: clock++,
        exitedAt: -1,
      });
      stack.push({ uuid: frame.uuid, exiting: true });
      const children = index.childrenByUuid.get(frame.uuid) ?? [];
      for (
        let childIndex = children.length - 1;
        childIndex >= 0;
        childIndex--
      ) {
        stack.push({ uuid: children[childIndex]!, exiting: false });
      }
    }
  }
  return positions;
}

// 【補足】レコード列から ConversationIndex を作る。同じ uuid の重複レコードは recordsByUuid にまとめ、
// 親の値が食い違っていれば 'conflicting-parent'、親が見つからなければ 'missing-parent' を診断に追加する。
// 親子関係は最初のレコードの parentUuid で決める。最後に循環検出の結果も診断に加える。
function buildConversationIndex(
  records: readonly ChatRecord[],
): ConversationIndex {
  const firstByUuid = new Map<string, ChatRecord>();
  const recordsByUuid = new Map<string, ChatRecord[]>();
  const physicalIndexByUuid = new Map<string, number>();

  for (const [physicalIndex, record] of records.entries()) {
    const grouped = recordsByUuid.get(record.uuid);
    if (grouped) {
      grouped.push(record);
    } else {
      firstByUuid.set(record.uuid, record);
      recordsByUuid.set(record.uuid, [record]);
      physicalIndexByUuid.set(record.uuid, physicalIndex);
    }
  }

  const diagnostics: ConversationBranchDiagnostic[] = [];
  const childrenByUuid = new Map<string, string[]>();

  for (const [uuid, grouped] of recordsByUuid) {
    const parentUuids = [
      ...new Set(grouped.map((record) => record.parentUuid)),
    ];
    if (parentUuids.length > 1) {
      diagnostics.push({ kind: 'conflicting-parent', uuid, parentUuids });
    }

    const parentUuid = firstByUuid.get(uuid)?.parentUuid;
    if (parentUuid === undefined || parentUuid === null) continue;
    if (!firstByUuid.has(parentUuid)) {
      diagnostics.push({
        kind: 'missing-parent',
        childUuid: uuid,
        missingParentUuid: parentUuid,
      });
      continue;
    }
    const children = childrenByUuid.get(parentUuid);
    if (children) {
      children.push(uuid);
    } else {
      childrenByUuid.set(parentUuid, [uuid]);
    }
  }

  diagnostics.push(...findParentCycles(firstByUuid));
  return {
    firstByUuid,
    recordsByUuid,
    childrenByUuid,
    physicalIndexByUuid,
    diagnostics,
  };
}

// 【補足】各ノードから親をたどり、同じ経路内で既に通ったノードに戻ったら循環として報告する。
// 一度調べ終えたノードは complete に入れ、以後の探索をそこで打ち切ることで全体を線形時間に近づけている。
function findParentCycles(
  firstByUuid: ReadonlyMap<string, ChatRecord>,
): ConversationBranchDiagnostic[] {
  const complete = new Set<string>();
  const diagnostics: ConversationBranchDiagnostic[] = [];

  for (const startUuid of firstByUuid.keys()) {
    if (complete.has(startUuid)) continue;
    const path: string[] = [];
    const positionByUuid = new Map<string, number>();
    let currentUuid: string | null = startUuid;

    while (currentUuid !== null && firstByUuid.has(currentUuid)) {
      if (complete.has(currentUuid)) break;
      const existingPosition = positionByUuid.get(currentUuid);
      if (existingPosition !== undefined) {
        diagnostics.push({
          kind: 'parent-cycle',
          uuids: path.slice(existingPosition),
        });
        break;
      }
      positionByUuid.set(currentUuid, path.length);
      path.push(currentUuid);
      currentUuid = firstByUuid.get(currentUuid)?.parentUuid ?? null;
    }

    for (const uuid of path) complete.add(uuid);
  }

  return diagnostics;
}

// 【補足】意味上の葉を求める。
// 1. 子を持たないノード（物理的な葉）ごとに、末尾の中立レコードを取り除いた葉の候補を求める。
// 2. ある候補が別の候補の祖先になっている場合（中立レコードを除いた結果、片方が他方の途中に来た場合）、
//    祖先側は独立した枝ではないので除外する（superseded）。
// 3. 物理的な葉のファイル内位置の順に並べて返す。
function findSemanticLeaves(index: ConversationIndex): SemanticLeaf[] {
  const candidates = new Set<string>();
  const physicalLeafBySemanticLeaf = new Map<string, string>();
  for (const uuid of index.firstByUuid.keys()) {
    if ((index.childrenByUuid.get(uuid)?.length ?? 0) > 0) continue;
    const leafUuid = collapseNeutralTail(uuid, index.firstByUuid);
    if (leafUuid === null) continue;
    candidates.add(leafUuid);
    physicalLeafBySemanticLeaf.set(leafUuid, uuid);
  }

  const superseded = new Set<string>();
  for (const candidate of candidates) {
    const visited = new Set<string>();
    let currentUuid = index.firstByUuid.get(candidate)?.parentUuid ?? null;
    while (
      currentUuid !== null &&
      index.firstByUuid.has(currentUuid) &&
      !visited.has(currentUuid)
    ) {
      if (candidates.has(currentUuid)) superseded.add(currentUuid);
      visited.add(currentUuid);
      currentUuid = index.firstByUuid.get(currentUuid)?.parentUuid ?? null;
    }
  }

  const leaves = [...candidates].filter(
    (candidate) => !superseded.has(candidate),
  );

  return leaves
    .sort((left, right) => {
      const leftPhysicalLeaf = physicalLeafBySemanticLeaf.get(left)!;
      const rightPhysicalLeaf = physicalLeafBySemanticLeaf.get(right)!;
      return (
        index.physicalIndexByUuid.get(leftPhysicalLeaf)! -
        index.physicalIndexByUuid.get(rightPhysicalLeaf)!
      );
    })
    .map((leafUuid) => ({
      leafUuid,
      physicalLeafUuid: physicalLeafBySemanticLeaf.get(leafUuid)!,
    }));
}

// 【補足】各葉からルートまでの経路上の全ノードについてカウントを 1 増やし、
// 「そのノードを通る枝（葉）の数」を求める。2 以上のノードは複数の枝の共通祖先＝分岐の候補になる。
function countLeafDescendants(
  semanticLeaves: readonly string[],
  firstByUuid: ReadonlyMap<string, ChatRecord>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const leafUuid of semanticLeaves) {
    for (const uuid of buildChain(leafUuid, firstByUuid)) {
      counts.set(uuid, (counts.get(uuid) ?? 0) + 1);
    }
  }
  return counts;
}

// 【補足】葉から親方向へ、中立な system レコードを飛ばして最初の実質的なレコードの uuid を返す。
// ルートまで中立レコードだけ、親が欠落、または循環している場合は null（その葉は枝として扱わない）。
function collapseNeutralTail(
  leafUuid: string,
  firstByUuid: ReadonlyMap<string, ChatRecord>,
): string | null {
  const visited = new Set<string>();
  let currentUuid = leafUuid;

  while (!visited.has(currentUuid)) {
    visited.add(currentUuid);
    const record = firstByUuid.get(currentUuid);
    if (!record) return null;
    if (!isNeutralTailRecord(record)) return currentUuid;
    const parentUuid = record.parentUuid;
    if (parentUuid === null || !firstByUuid.has(parentUuid)) return null;
    currentUuid = parentUuid;
  }

  return null;
}

// 【補足】1 本の枝（ルート→葉の経路）の要約を作る。経路上の /rewind（containsRewindUuids）と、
// 経路外だが同じ木の別の枝にある /rewind（siblingRewindUuids）を集めて分類し、レコード件数・
// 分岐点以降の最初のユーザー発言・最後のユーザー／アシスタント発言・開始／更新時刻をまとめる。
function summarizeBranch(
  leafUuid: string,
  physicalLeafUuid: string,
  leafCountByAncestor: ReadonlyMap<string, number>,
  rewindUuids: readonly string[],
  forestPositions: ReadonlyMap<string, ForestPosition>,
  index: ConversationIndex,
): ConversationBranchSummary {
  const chain = buildChain(leafUuid, index.firstByUuid);
  const chainSet = new Set(chain);
  const branchPointUuid = findBranchPoint(chain, leafCountByAncestor);
  const containsRewindUuids = chain.filter((uuid) =>
    isRewindRecord(index.firstByUuid.get(uuid)),
  );
  const siblingRewindUuids = rewindUuids.filter(
    (rewindUuid) =>
      !chainSet.has(rewindUuid) &&
      isSiblingPath(
        leafUuid,
        chain,
        rewindUuid,
        forestPositions,
        index.firstByUuid,
      ),
  );

  const firstRecord = index.firstByUuid.get(chain[0])!;
  const physicalLeafRecord = index.firstByUuid.get(physicalLeafUuid)!;
  const recordCounts = { user: 0, assistant: 0, toolResult: 0, system: 0 };
  for (const uuid of chain) {
    const record = index.firstByUuid.get(uuid)!;
    if (record.type === 'tool_result') {
      recordCounts.toolResult++;
    } else {
      recordCounts[record.type]++;
    }
  }

  const firstDistinctIndex = branchPointUuid
    ? chain.indexOf(branchPointUuid) + 1
    : 0;
  const firstUserTextAfterBranchPoint = findUserText(
    chain.slice(firstDistinctIndex),
    index,
  );
  const lastUserText = findUserText([...chain].reverse(), index);
  const lastAssistantText = findAssistantText([...chain].reverse(), index);

  return {
    leafUuid,
    branchPointUuid,
    classification: classifyBranch(
      containsRewindUuids.length > 0,
      siblingRewindUuids.length > 0,
    ),
    containsRewindUuids,
    siblingRewindUuids,
    ...(firstUserTextAfterBranchPoint ? { firstUserTextAfterBranchPoint } : {}),
    ...(lastUserText ? { lastUserText } : {}),
    ...(lastAssistantText ? { lastAssistantText } : {}),
    recordCounts,
    startedAt: firstRecord.timestamp,
    updatedAt: physicalLeafRecord.timestamp,
  };
}

// 【補足】葉の 1 つ手前から根に向かってさかのぼり、複数の葉の祖先になっている最初のノード
// （＝この枝が他の枝と分かれる地点）を返す。なければ null（分岐のない単独の枝）。
function findBranchPoint(
  chain: readonly string[],
  leafCountByAncestor: ReadonlyMap<string, number>,
): string | null {
  for (let index = chain.length - 2; index >= 0; index--) {
    const candidate = chain[index];
    if (candidate && (leafCountByAncestor.get(candidate) ?? 0) > 1) {
      return candidate;
    }
  }
  return null;
}

// 【補足】uuid 列を先頭から見て、合成でない（ユーザーが実際に入力した）最初のユーザー発言のテキストを返す。
// 逆順の列を渡せば「最後の」発言を得られる。
function findUserText(
  uuids: readonly string[],
  index: ConversationIndex,
): string | undefined {
  for (const uuid of uuids) {
    const record = index.firstByUuid.get(uuid);
    if (!record || record.type !== 'user' || isSyntheticUserRecord(record)) {
      continue;
    }
    const text = extractText(index.recordsByUuid.get(uuid) ?? [], 'user');
    if (text) return text;
  }
  return undefined;
}

// 【補足】uuid 列を先頭から見て、最初にテキストを持つアシスタント発言を返す。
function findAssistantText(
  uuids: readonly string[],
  index: ConversationIndex,
): string | undefined {
  for (const uuid of uuids) {
    if (index.firstByUuid.get(uuid)?.type !== 'assistant') continue;
    const text = extractText(index.recordsByUuid.get(uuid) ?? [], 'assistant');
    if (text) return text;
  }
  return undefined;
}

// 【補足】同じ uuid の複数レコードから、指定種別のテキスト Part を連結し、空白を詰めて
// SUMMARY_TEXT_LIMIT 文字に切り詰める。ユーザー発言は projectUserTranscriptForDisplay で
// 表示用に整形したテキストを優先する。思考（thought: true）の Part は除外する。
function extractText(
  records: readonly ChatRecord[],
  type: 'user' | 'assistant',
): string | undefined {
  const text = records
    .filter(
      (record) =>
        record.type === type &&
        (type !== 'user' || !isSyntheticUserRecord(record)),
    )
    .flatMap((record) => {
      if (type !== 'user') return record.message?.parts ?? [];
      const projection = projectUserTranscriptForDisplay(record);
      return projection.displayText !== undefined
        ? [{ text: projection.displayText }]
        : projection.parts;
    })
    .map((part) => {
      const textPart = part as { text?: unknown; thought?: unknown };
      return typeof textPart.text === 'string' && textPart.thought !== true
        ? textPart.text
        : '';
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > SUMMARY_TEXT_LIMIT
    ? `${text.slice(0, SUMMARY_TEXT_LIMIT)}...`
    : text;
}

// 【補足】葉から親をたどってルート→葉の順の uuid 配列を作る。欠落した親や循環に当たったらそこで止める。
function buildChain(
  leafUuid: string,
  firstByUuid: ReadonlyMap<string, ChatRecord>,
): string[] {
  const chain: string[] = [];
  const visited = new Set<string>();
  let currentUuid: string | null = leafUuid;
  while (
    currentUuid !== null &&
    firstByUuid.has(currentUuid) &&
    !visited.has(currentUuid)
  ) {
    visited.add(currentUuid);
    chain.push(currentUuid);
    currentUuid = firstByUuid.get(currentUuid)?.parentUuid ?? null;
  }
  chain.reverse();
  return chain;
}

// 【補足】/rewind レコードが、この枝と「兄弟関係」（同じ木に属するが、葉の子孫ではない。経路上のものは
// 呼び出し元の summarizeBranch で事前に除外済み）にあるかを判定する。
// 森の位置情報があれば区間の包含で判定し、なければ両者の経路を比較する pathsDiverge にフォールバックする。
function isSiblingPath(
  leafUuid: string,
  leafChain: readonly string[],
  rewindUuid: string,
  forestPositions: ReadonlyMap<string, ForestPosition>,
  firstByUuid: ReadonlyMap<string, ChatRecord>,
): boolean {
  const leafPosition = forestPositions.get(leafUuid);
  const rewindPosition = forestPositions.get(rewindUuid);
  if (leafPosition && rewindPosition) {
    return (
      leafPosition.rootUuid === rewindPosition.rootUuid &&
      !isAncestorPosition(leafPosition, rewindPosition)
    );
  }
  return pathsDiverge(leafChain, buildChain(rewindUuid, firstByUuid));
}

// 【補足】DFS の訪問区間 [enteredAt, exitedAt] が相手の区間を含んでいれば祖先（自分自身も含む）。
function isAncestorPosition(
  ancestor: ForestPosition,
  descendant: ForestPosition,
): boolean {
  return (
    ancestor.enteredAt <= descendant.enteredAt &&
    ancestor.exitedAt >= descendant.exitedAt
  );
}

// 【補足】2 つのルート→末端の経路について、最も深い共通ノードを探し、それがどちらの経路でも
// 末端でなければ（共通ノードの後にそれぞれ別の続きがあれば）「分岐している」と判定する。
// 共通ノードがなければ false。
function pathsDiverge(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const rightPositions = new Map(right.map((uuid, index) => [uuid, index]));
  for (let leftIndex = left.length - 1; leftIndex >= 0; leftIndex--) {
    const uuid = left[leftIndex];
    if (!uuid) continue;
    const rightIndex = rightPositions.get(uuid);
    if (rightIndex === undefined) continue;
    return leftIndex < left.length - 1 && rightIndex < right.length - 1;
  }
  return false;
}

// 【補足】NEUTRAL_TAIL_SUBTYPES に該当する system レコードかどうか。
function isNeutralTailRecord(record: ChatRecord): boolean {
  return (
    record.type === 'system' &&
    record.subtype !== undefined &&
    NEUTRAL_TAIL_SUBTYPES.has(record.subtype)
  );
}

// 【補足】ユーザーが入力したものではない合成のユーザーレコード（外部通知、cron など）かどうか。
function isSyntheticUserRecord(record: ChatRecord): boolean {
  return (
    record.externalInputKind === 'notification' ||
    (record.subtype !== undefined &&
      SYNTHETIC_USER_SUBTYPES.has(record.subtype))
  );
}

// 【補足】/rewind コマンドで書き込まれる system レコード（subtype: 'rewind'）かどうか。
function isRewindRecord(record: ChatRecord | undefined): boolean {
  return record?.type === 'system' && record.subtype === 'rewind';
}

// 【補足】/rewind との関係（経路上に含むか／兄弟にあるか）から分類を決める。
function classifyBranch(
  containsRewind: boolean,
  hasSiblingRewind: boolean,
): ConversationBranchClassification {
  if (containsRewind && hasSiblingRewind) return 'mixed-rewind';
  if (containsRewind) return 'rewind-descendant';
  if (hasSiblingRewind) return 'rewind-sibling';
  return 'ordinary';
}

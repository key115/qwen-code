/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptTimingMeta,
} from '@qwen-code/sdk/daemon';
import type {
  Trajectory,
  TrajectoryEntry,
  TrajectoryRequestRow,
  TrajectoryRow,
  TrajectoryToolRow,
  TrajectoryTurn,
} from './types';

import { resolveToolCallName } from '../adapters/toolClassification';

// 【補足】このファイルの役割: TrajectoryEntry（ブロック/タイミング/トークン使用量）の並びを、
// 表示用のターン（TrajectoryTurn）と行（TrajectoryRow）に組み立てる純粋関数 buildTrajectory() を提供する。
// - trajectory/useTrajectoryWindow.ts と components/artifacts/loadTurnCalls.ts から呼ばれる。
// - 結果は components/artifacts/TrajectoryPanel.tsx などの表・ウォーターフォール表示の元データになる。
// - ポイントはタイミングフレーム（所要時間）と行の対応付けと、サブエージェントの消費量の親ツールへの集計。

/**
 * User records the daemon injects mid-turn. They are real rows, but they do not
 * open a turn — the same split the transcript reader makes server-side with
 * `isReplayTurnStartType`.
 *
 * 日本語
 * デーモンがターンの途中に注入するユーザー記録の種類（source）。行としては実在するが、
 * 新しいターンを開始しない。サーバー側のトランスクリプト読み取りが `isReplayTurnStartType` で
 * 行っているのと同じ区別。
 */
const INJECTED_USER_SOURCES: ReadonlySet<string> = new Set([
  'background_notification',
  'cron',
  'mid_turn_message_injected',
  'goal_runtime',
  'goal_control',
  // An @-mention of a workspace agent (or an agent's post) is recorded inline
  // and never opens a turn. The agent's reply (`agent_message`) arrives as an
  // assistant block, which never opens one either.
  // （ワークスペースのエージェントへの @メンション（またはエージェントの投稿）はインラインで記録され、
  //  ターンを開始しない。エージェントの返信（`agent_message`）は assistant ブロックとして届き、それもターンを開始しない）
  'agent_mention',
]);

/**
 * Subagent prompt ids are `<session>#<subagentId>#<round>`; the main session
 * uses an empty middle (`<session>########<n>`). Same test core applies in
 * `openaiLogger`, kept in step with it.
 *
 * This is the only marker a tool timing frame carries: `logToolCall` does not
 * expand subagent identity, so unlike a request frame there is no
 * `subagentId` field to read.
 *
 * 日本語
 * サブエージェントの prompt id は `<session>#<subagentId>#<round>` の形式。メインセッションは
 * 中央が空（`<session>########<n>`）。core の `openaiLogger` にも同じ判定があり、歩調を合わせている。
 *
 * ツールのタイミングフレームが持つ手がかりはこれだけ: `logToolCall` はサブエージェントの
 * 識別情報を展開しないので、リクエストフレームと違って読める `subagentId` フィールドが無い。
 * 【補足】'#' で 3 分割でき、中央が空でなく、末尾が数字のときだけサブエージェント ID を返す。
 */
function subagentIdFromPromptId(promptId?: string): string | undefined {
  if (promptId === undefined) return undefined;
  const parts = promptId.split('#');
  if (parts.length !== 3) return undefined;
  const [, subagentId, round] = parts;
  if (!subagentId || !round || !/^\d+$/.test(round)) return undefined;
  return subagentId;
}

/**
 * A subagent id is `<agentType>-<parentCallId>` and the type itself may contain
 * `-`, so the split point is found by testing suffixes against the tool calls
 * actually seen. Subagents with no spawning tool call (the managed memory
 * extractor, for one) simply resolve to nothing.
 *
 * 日本語
 * サブエージェント ID は `<agentType>-<parentCallId>` 形式で、種類名自体に `-` を含むことがある。
 * そのため分割位置は、実際に見たツール呼び出し ID と後半部分を照合して見つける。
 * 起動元のツール呼び出しが無いサブエージェント（例: 管理されたメモリ抽出器）は何も解決しない。
 * 【補足】例: 'general-purpose-call_abc' なら 'purpose-call_abc' → 'call_abc' と順に試し、
 * toolRowByCallId に存在する最初の候補を返す。
 */
function resolveParentToolCallId(
  subagentId: string,
  toolRowByCallId: ReadonlyMap<string, number>,
): string | undefined {
  for (
    let i = subagentId.indexOf('-');
    i >= 0;
    i = subagentId.indexOf('-', i + 1)
  ) {
    const candidate = subagentId.slice(i + 1);
    if (toolRowByCallId.has(candidate)) return candidate;
  }
  return undefined;
}

/** Only message and tool blocks can sit under a subagent's tool call. （サブエージェントのツール呼び出し配下に入りうるのはメッセージとツールのブロックだけ） */
function parentToolCallIdOf(block: DaemonTranscriptBlock): string | undefined {
  return 'parentToolCallId' in block ? block.parentToolCallId : undefined;
}

// 【補足】source メタが無いか注入系以外なら、本物のユーザー入力としてターンを開始する。
function isTurnStart(block: DaemonTextTranscriptBlock): boolean {
  const source = block.meta?.['source'];
  return typeof source !== 'string' || !INJECTED_USER_SOURCES.has(source);
}

/**
 * Fold a run of raw entries into turns and rows, pairing each timing frame with
 * what it measured.
 *
 * Nothing here invents a duration. A row whose frame never arrived — an
 * in-flight call, a session written before timing frames existed — carries no
 * timing at all rather than a value derived from arrival times.
 *
 * 日本語
 * 生のエントリ列をターンと行に畳み込み、各タイミングフレームを計測対象と対応付ける。
 *
 * ここでは所要時間を一切捏造しない。フレームが届かなかった行（実行中の呼び出しや、
 * タイミングフレーム導入前に書かれたセッション）は、到着時刻から推定した値ではなく
 * タイミング無しのままにする。
 *
 * 【補足】処理の流れ（entries を先頭から 1 回走査）:
 *   1. block: ユーザー発言ならターンを開始、それ以外は現在ターンの行として追加。
 *   2. timing(request): LLM リクエスト行を追加。サブエージェントなら親ツールの集計に加算。
 *   3. timing(tool): 既存のツール行に所要時間・ステータスを書き込む（行は増やさない）。
 *   4. usage: 直前のリクエスト行にトークン使用量を付ける。
 * ターン開始前に行が来た場合（ウィンドウがターン途中から）は partial なターンを自動で開く。
 */
export function buildTrajectory(
  entries: readonly TrajectoryEntry[],
): Trajectory {
  const rows: TrajectoryRow[] = [];
  const turns: TrajectoryTurn[] = [];
  const rowIndexByKey = new Map<string, number>();
  const toolRowByCallId = new Map<string, number>();

  let turn: TrajectoryTurn | undefined;
  let requestCount = 0;
  let currentRequestIndex: number | undefined;
  // Request row still waiting for the round's usage; cleared once one lands so
  // a later round's counts cannot be read back onto it.
  // （ラウンドの usage を待っているリクエスト行。届いたらクリアし、後のラウンドの数値が誤って付かないようにする）
  let usageRowIndex: number | undefined;

  const openTurn = (partial: boolean): TrajectoryTurn => {
    const created: TrajectoryTurn = {
      index: turns.length + 1,
      rowKeys: [],
      requestCount: 0,
      toolCount: 0,
      requestMs: 0,
      partial,
    };
    turns.push(created);
    turn = created;
    currentRequestIndex = undefined;
    usageRowIndex = undefined;
    return created;
  };

  // 【補足】キーが重複したら '#2', '#3' … を付けて一意にする。
  const uniqueKey = (candidate: string): string => {
    if (!rowIndexByKey.has(candidate)) return candidate;
    for (let n = 2; ; n += 1) {
      const suffixed = `${candidate}#${n}`;
      if (!rowIndexByKey.has(suffixed)) return suffixed;
    }
  };

  const push = (row: TrajectoryRow): number => {
    const index = rows.length;
    rows.push(row);
    rowIndexByKey.set(row.key, index);
    (turn ?? openTurn(true)).rowKeys.push(row.key);
    return index;
  };

  const blockKey = (prefix: string, block: DaemonTranscriptBlock): string =>
    uniqueKey(
      `${prefix}:${block.segmentId ?? block.sourceRecordIds?.[0] ?? block.id}`,
    );

  // 【補足】親ツール行の subagentSummary を取得（無ければ 0 で初期化）。親が見つからなければ undefined。
  const summaryFor = (
    parentCallId: string,
  ): TrajectoryToolRow['subagentSummary'] => {
    const parent = rows[toolRowByCallId.get(parentCallId) ?? -1];
    if (parent?.kind !== 'tool') return undefined;
    parent.subagentSummary ??= { requests: 0, tools: 0, requestMs: 0 };
    return parent.subagentSummary;
  };

  const addRequest = (
    timing: DaemonTranscriptTimingMeta,
    recordId: string | undefined,
  ) => {
    const active = turn ?? openTurn(true);
    const subagentId =
      timing.subagentId ?? subagentIdFromPromptId(timing.promptId);
    const span = {
      durationMs: timing.durationMs,
      ...(timing.startedAt !== undefined
        ? { startedAt: timing.startedAt }
        : {}),
      ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
      ...(timing.firstVisibleOffsetMs !== undefined
        ? { firstVisibleOffsetMs: timing.firstVisibleOffsetMs }
        : {}),
    };
    const row: TrajectoryRequestRow = {
      kind: 'request',
      key: uniqueKey(`req:${recordId ?? timing.responseId ?? rows.length}`),
      turnIndex: active.index,
      depth: subagentId !== undefined ? 1 : 0,
      status: timing.status ?? 'unknown',
      timing: span,
      ...(recordId !== undefined ? { recordId } : {}),
      ...(timing.model !== undefined ? { model: timing.model } : {}),
      ...(timing.executionId !== undefined
        ? { executionId: timing.executionId }
        : {}),
      ...(timing.responseId !== undefined
        ? { responseId: timing.responseId }
        : {}),
      ...(timing.promptId !== undefined ? { promptId: timing.promptId } : {}),
    };

    if (subagentId !== undefined) {
      // A delegated round is its own row but does not renumber the main
      // session, so main-session rows after it keep belonging to their request.
      // （委譲されたラウンドは独立した行になるが、メインセッションのリクエスト番号は進めない。
      //  そのため後続のメインセッション行は引き続き元のリクエストに属する）
      row.subagentId = subagentId;
      const parentCallId = resolveParentToolCallId(subagentId, toolRowByCallId);
      if (parentCallId !== undefined) {
        row.parentToolCallId = parentCallId;
        const summary = summaryFor(parentCallId);
        if (summary) {
          summary.requests += 1;
          summary.requestMs += timing.durationMs;
        }
      }
      push(row);
      return;
    }

    requestCount += 1;
    currentRequestIndex = requestCount;
    row.requestIndex = currentRequestIndex;
    active.requestCount += 1;
    active.requestMs += timing.durationMs;
    usageRowIndex = push(row);
  };

  const addToolTiming = (timing: DaemonTranscriptTimingMeta) => {
    if (timing.callId === undefined) return;
    const fromSubagent = subagentIdFromPromptId(timing.promptId);
    if (fromSubagent !== undefined) {
      const parentCallId = resolveParentToolCallId(
        fromSubagent,
        toolRowByCallId,
      );
      // Counted on the frame, not on the claim below: when subagent blocks are
      // not in the window there is no row to claim and the rollup is all that
      // is left of the call.
      // （集計は下の「行の確保」ではなくフレーム単位で数える。サブエージェントのブロックがウィンドウに
      //  無い場合、確保すべき行は存在せず、集計値だけがその呼び出しの痕跡になるため）
      if (parentCallId !== undefined) {
        const summary = summaryFor(parentCallId);
        if (summary) summary.tools += 1;
      }
    }
    const row = rows[toolRowByCallId.get(timing.callId) ?? -1];
    if (row?.kind !== 'tool' || row.timing !== undefined) return;
    // A subagent's call id can repeat a main-session one, and the frame cannot
    // say which it is beyond its prompt id — so both the tool name and the side
    // of the session must agree before a frame is allowed to claim a row.
    // （サブエージェントの呼び出し ID はメインセッションのものと重複しうるが、フレームは prompt id 以外に
    //  どちらかを示せない。だからツール名とセッションの側（メイン/サブ）の両方が一致したときだけ行を確保させる）
    if (
      timing.toolName !== undefined &&
      row.block.toolName !== undefined &&
      timing.toolName !== row.block.toolName &&
      timing.toolName !==
        resolveToolCallName(row.block.toolName, row.block.rawInput)
    ) {
      return;
    }
    if ((fromSubagent !== undefined) !== row.depth > 0) return;
    row.timing = {
      durationMs: timing.durationMs,
      ...(timing.startedAt !== undefined
        ? { startedAt: timing.startedAt }
        : {}),
    };
    if (timing.toolStatus !== undefined) row.toolStatus = timing.toolStatus;
  };

  const addBlock = (block: DaemonTranscriptBlock) => {
    const depth = parentToolCallIdOf(block) ? 1 : 0;
    if (block.kind === 'user' && depth === 0 && isTurnStart(block)) {
      const opened = openTurn(false);
      const key = blockKey('user', block);
      opened.userRowKey = key;
      push({ kind: 'user', key, turnIndex: opened.index, depth, block });
      return;
    }
    const active = turn ?? openTurn(true);
    const base = {
      turnIndex: active.index,
      depth,
      ...(depth === 0 && currentRequestIndex !== undefined
        ? { requestIndex: currentRequestIndex }
        : {}),
    };

    switch (block.kind) {
      case 'user':
        push({ kind: 'user', key: blockKey('user', block), ...base, block });
        return;
      case 'assistant':
      case 'thought':
        push({
          kind: 'message',
          key: blockKey(block.kind, block),
          ...base,
          block: block as DaemonTextTranscriptBlock,
          thought: block.kind === 'thought',
        });
        return;
      case 'tool': {
        const tool = block as DaemonToolTranscriptBlock;
        const index = push({
          kind: 'tool',
          key: uniqueKey(`tool:${tool.toolCallId}`),
          ...base,
          block: tool,
        });
        // First writer wins: a repeated call id means replay rewrote one of
        // them, and the earlier row is the one its frame will name.
        // （先勝ち: 呼び出し ID の重複はリプレイがどちらかを書き換えたことを意味し、
        //  フレームが指すのは先の行の方）
        if (!toolRowByCallId.has(tool.toolCallId)) {
          toolRowByCallId.set(tool.toolCallId, index);
        }
        if (depth === 0) active.toolCount += 1;
        return;
      }
      default:
        push({ kind: 'other', key: blockKey('other', block), ...base, block });
    }
  };

  for (const entry of entries) {
    if (entry.kind === 'block') {
      addBlock(entry.block);
    } else if (entry.kind === 'usage') {
      // The first counts reported after a round's frame are that round's.
      // （ラウンドのフレームの後に最初に報告された数値が、そのラウンドのもの）
      const request =
        usageRowIndex !== undefined ? rows[usageRowIndex] : undefined;
      if (request?.kind === 'request') request.usage = entry.usage;
      usageRowIndex = undefined;
    } else if (entry.timing.kind === 'request') {
      addRequest(entry.timing, entry.recordId);
    } else {
      addToolTiming(entry.timing);
    }
  }

  return { turns, rows, rowIndexByKey };
}

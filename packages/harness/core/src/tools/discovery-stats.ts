/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-session discovery effort, shared by CodeMode scripts and mcp_list /
 * mcp_get so both lazy and eager arms are measured the same way: the rank a tool
 * had in the earliest search of the session that returned it, and how many
 * discovery operations preceded the first successful MCP call.
 *
 * 日本語
 * セッションごとの「ツール探索（discovery）にかかった手間」を記録する。CodeMode のスクリプトと
 * mcp_list / mcp_get の両方で共有し、遅延（lazy）方式と即時（eager）方式の両方を同じ基準で測れるようにする。
 * 記録するのは、(1) あるツールが最初に検索結果に現れたときの順位、
 * (2) 最初の MCP 呼び出しが成功するまでに何回の探索操作があったか、の 2 つ。
 *
 * 【補足】このファイルの役割:
 * MCP（Model Context Protocol）ツールが多いと、LLM はツール一覧の検索・スキーマ取得をしてから呼び出す。
 * その「探すコスト」を統計として集めるためのモジュール（統計用途で、ツールの動作自体には影響しない）。
 * 主な利用箇所: codemode/host.ts（検索結果の記録、順位の参照、初回成功の取得）、
 * codemode/result.ts（統計フィールドへの変換）。
 * 状態はモジュール内の変数 sessions に保持する（モジュールスコープのシングルトン。Java の static フィールドに相当）。
 */
import { BoundedLruMap } from '../utils/boundedLruMap.js';

// 【補足】記録を保持するセッション数の上限。BoundedLruMap は上限を超えると最も長く使われていないエントリを
// 捨てる LRU マップなので、長時間動くプロセスでもメモリが増え続けない。
const MAX_SESSIONS = 32;

// 【補足】1 セッション分の記録。ranks はツール名 → 初めて検索に出たときの順位（1 始まり）、
// operations は探索操作の回数、succeeded は初回 MCP 成功をすでに報告済みかどうか。
interface SessionDiscovery {
  ranks: Map<string, number>;
  operations: number;
  /** Prompt (user turn) of the first discovery operation. （最初の探索操作が行われたプロンプト＝ユーザーのターンの ID） */
  firstPromptId?: string;
  succeeded: boolean;
}

// 【補足】初回 MCP 成功時に報告する値。sameTurn は「最初の探索と同じユーザーターン内で成功したか」。
export interface FirstMcpSuccess {
  operations: number;
  firstPromptId?: string;
  sameTurn: boolean;
}

const sessions = new BoundedLruMap<string, SessionDiscovery>(MAX_SESSIONS);

// 【補足】セッションの記録を取得し、無ければ新規作成して登録する（get-or-create）。
function session(sessionId: string): SessionDiscovery {
  let entry = sessions.get(sessionId);
  if (!entry) {
    entry = { ranks: new Map(), operations: 0, succeeded: false };
    sessions.set(sessionId, entry);
  }
  return entry;
}

/** A discovery operation, such as a listing or a schema lookup. （一覧取得やスキーマ参照といった探索操作を 1 回記録する） */
// 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。最初の探索のプロンプト ID だけを残す。
export function recordDiscovery(sessionId: string, promptId?: string): void {
  const entry = session(sessionId);
  entry.operations++;
  entry.firstPromptId ??= promptId;
}

/** A ranked search; each tool keeps the rank of the earliest search that returned it. （順位付き検索を記録する。各ツールは、自分を返した最初の検索での順位を保持し続ける） */
export function recordSearchResults(
  sessionId: string,
  names: readonly string[],
  promptId?: string,
): void {
  recordDiscovery(sessionId, promptId);
  const { ranks } = session(sessionId);
  names.forEach((name, index) => {
    if (!ranks.has(name)) ranks.set(name, index + 1);
  });
}

// 【補足】指定ツールが最初に検索結果に出たときの順位を返す。検索に一度も出ていなければ undefined。
export function searchRank(
  sessionId: string,
  name: string,
): number | undefined {
  return sessions.get(sessionId)?.ranks.get(name);
}

/** The discovery effort before the session's first successful MCP call; reported once. （セッション最初の MCP 呼び出し成功までの探索の手間を返す。報告は 1 回だけ） */
// 【補足】2 回目以降の呼び出しでは succeeded が true なので undefined を返し、統計の重複計上を防ぐ。
// `...(条件 ? {} : { key: value })` は、値があるときだけプロパティを付け足すための TS/JS の定番イディオム。
export function takeFirstMcpSuccess(
  sessionId: string,
  promptId?: string,
): FirstMcpSuccess | undefined {
  const entry = session(sessionId);
  if (entry.succeeded) return undefined;
  entry.succeeded = true;
  return {
    operations: entry.operations,
    ...(entry.firstPromptId === undefined
      ? {}
      : { firstPromptId: entry.firstPromptId }),
    sameTurn: entry.firstPromptId === undefined || entry.firstPromptId === promptId,
  };
}

/** Stats fields of a first MCP success, under the caller's key prefix. （初回 MCP 成功の統計を、呼び出し側が指定したキー接頭辞を付けたフィールドに変換する） */
// 【補足】例: prefix='codemode_' なら { codemode_discovery_ops: 3, codemode_discovery_same_turn: true, ... } を返す。
export function firstMcpSuccessFields(
  first: FirstMcpSuccess | undefined,
  prefix = '',
): Record<string, string | number | boolean> {
  if (!first) return {};
  return {
    [`${prefix}discovery_ops`]: first.operations,
    [`${prefix}discovery_same_turn`]: first.sameTurn,
    ...(first.firstPromptId
      ? { [`${prefix}discovery_first_prompt_id`]: first.firstPromptId }
      : {}),
  };
}

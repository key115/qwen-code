/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Trajectory, TrajectoryRow } from './types';

// 【補足】このファイルの役割: トラジェクトリ表の検索・絞り込み機能。
//   1. buildTrajectorySearchIndex() で各行の検索用テキスト（小文字化済み）を事前に抽出して索引を作る。
//   2. filterTrajectory() で検索語・行の種類・実行ステータスに一致する行キーを返す。
// - components/artifacts/TrajectoryPanel.tsx / TrajectoryToolbar.tsx から使われる。
// - ツールの入出力は巨大になりうる（ファイル内容や画像の base64 など）ため、文字数・ノード数・深さに
//   上限を設けてブラウザが固まらないようにしているのが実装の要点。

// 【補足】ツールバーで選ぶ絞り込み条件。type は 'all' か TrajectoryRow['kind']（インデックス型で行の種類のユニオンを参照）。
export interface TrajectoryFilter {
  query: string;
  type: 'all' | TrajectoryRow['kind'];
  status: 'all' | 'success' | 'error' | 'cancelled' | 'running' | 'unknown';
}

// 【補足】検索索引。truncatedCount は上限で切り詰められた行の数（UI で「一部のみ検索対象」と示すため）。
// `Exclude<T, 'all'>` は ユニオン型 T から 'all' を除いた型を作るユーティリティ型。
export interface TrajectorySearchIndex {
  rows: Array<{
    key: string;
    kind: TrajectoryRow['kind'];
    status?: Exclude<TrajectoryFilter['status'], 'all'>;
    fields: string[];
  }>;
  truncatedCount: number;
}

// 【補足】索引化の上限値:
// - METADATA_LIMIT: 1 行のメタデータ（モデル名・ID 等）として保持する最大文字数。
// - BODY_LIMIT: 1 行の本文（テキスト・ツール入出力）として保持する最大文字数。
// - TOOL_SLOT_LIMIT: ツール行では入力と出力を別枠（slot）として、それぞれこの文字数まで保持。
// - WINDOW_BODY_LIMIT: ウィンドウ全体（全行合計）で保持する本文の最大文字数（約 2M 文字）。
// - MAX_DEPTH / MAX_NODES / TOOL_SLOT_NODES: JSON をたどる深さ・ノード数の上限。
const METADATA_LIMIT = 2048;
const BODY_LIMIT = 8192;
const TOOL_SLOT_LIMIT = 4096;
const WINDOW_BODY_LIMIT = 2_097_152;
const MAX_DEPTH = 8;
const MAX_NODES = 512;
const TOOL_SLOT_NODES = 256;
// Excluded URI payloads can exceed the amount of text retained in the index.
// （除外される data: URI の中身は、索引に残すテキスト量を超えうる。そのため走査量の上限は保持量とは別に設ける）
const SOURCE_SCAN_LIMIT = 65_536;

// 【補足】行を絞り込み用の実行ステータスに正規化する。リクエスト行は 'ok' → 'success'、
// ツール行はプロトコルごとに異なる表記（completed/failed/canceled/in_progress 等）を統一する。
// それ以外の行（ユーザー発言など）はステータスを持たない（undefined）。
function executionStatus(
  row: TrajectoryRow,
): Exclude<TrajectoryFilter['status'], 'all'> | undefined {
  if (row.kind === 'request') {
    return row.status === 'ok' ? 'success' : row.status;
  }
  if (row.kind !== 'tool') return undefined;
  switch (row.toolStatus ?? row.block.status) {
    case 'success':
    case 'completed':
      return 'success';
    case 'error':
    case 'failed':
      return 'error';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    case 'pending':
    case 'in_progress':
    case 'running':
      return 'running';
    default:
      return 'unknown';
  }
}

// 【補足】行の種類ごとに、検索対象とするメタデータ（ID・モデル名・ツール名など）を列挙する。
function metadata(row: TrajectoryRow): Array<string | undefined> {
  switch (row.kind) {
    case 'request':
      return [
        row.model,
        row.recordId,
        row.responseId,
        row.promptId,
        row.subagentId,
        row.parentToolCallId,
      ];
    case 'tool':
      return [
        row.block.toolName,
        row.block.toolCallId,
        row.block.parentToolCallId,
        row.block.subagentType,
        row.block.title,
      ];
    case 'user':
    case 'message':
      return [row.block.id];
    case 'other':
      return [row.block.kind, row.block.id];
  }
}

// 【補足】行の種類ごとに、検索対象とする本文を返す。ツール行は [入力, 出力] の 2 要素で、
// 出力は rawOutput が無ければ表示用 content を使う。値は任意の JSON（unknown）でありうる。
function body(row: TrajectoryRow): unknown[] {
  if (row.kind === 'request') return [];
  if (row.kind === 'tool') {
    return [
      row.block.rawInput,
      row.block.rawOutput === undefined
        ? row.block.content
        : row.block.rawOutput,
    ];
  }
  if (row.kind === 'user' || row.kind === 'message') return [row.block.text];
  switch (row.block.kind) {
    case 'shell':
    case 'status':
    case 'error':
    case 'debug':
      return [row.block.text];
    case 'user_shell':
      return [row.block.command, row.block.text];
    case 'permission':
      return [row.block.title];
    case 'prompt_cancelled':
      return [row.block.reason];
    default:
      return [];
  }
}

// 【補足】索引を作る。処理の要点:
//   1. 行を新しい順（reverse）に処理する。ウィンドウ全体の上限 WINDOW_BODY_LIMIT を新しい行から
//      優先的に使い切るため【推測】。最後に再度 reverse して元の順に戻す。
//   2. append(): テキストから data: URI（画像の base64 等）を正規表現で取り除き、残りを上限まで小文字で保持。
//   3. visit(): 本文の JSON を再帰的にたどり、キーと値の両方を append する。深さ・ノード数・残り文字数の
//      いずれかが尽きたら打ち切って truncated を立てる。ancestors で循環参照を検出する。
//      プレーンオブジェクトと配列以外（Date やクラスインスタンス等）は無視し、base64/blob/mimeType などの
//      バイナリ系キーも飛ばす。
//   4. 1 つでも切り詰めがあった行は truncatedCount に数える。
export function buildTrajectorySearchIndex(
  trajectory: Trajectory,
): TrajectorySearchIndex {
  let windowRemaining = WINDOW_BODY_LIMIT;
  let truncatedCount = 0;
  const rows = [...trajectory.rows].reverse().map((row) => {
    const fields: string[] = [];
    let truncated = false;
    let remaining = METADATA_LIMIT;
    let scanRemaining = SOURCE_SCAN_LIMIT;
    const append = (text: string) => {
      const scanned = text.slice(0, scanRemaining);
      scanRemaining -= scanned.length;
      if (scanned.length < text.length) truncated = true;
      const retain = (value: string) => {
        const part = value.slice(0, remaining);
        if (part.length < value.length) truncated = true;
        remaining -= part.length;
        if (part.length > 0) fields.push(part.toLowerCase());
      };
      const dataUri =
        /data:(?:[a-z0-9!#$&^_.+-]{1,128}\/[a-z0-9!#$&^_.+-]{1,128})?(?:;[^,\s;"'<>]{1,128}){0,4},[^\s"'<>)]*/gi;
      let start = 0;
      for (const match of scanned.matchAll(dataUri)) {
        retain(scanned.slice(start, match.index));
        start = match.index + match[0].length;
      }
      retain(scanned.slice(start));
    };
    for (const field of metadata(row)) {
      if (field !== undefined) append(field);
    }
    let rowRemaining = BODY_LIMIT;
    let rowNodes = MAX_NODES;
    let rowScanRemaining = SOURCE_SCAN_LIMIT;
    for (const value of body(row)) {
      const splitSlots =
        row.kind === 'tool' ||
        (row.kind === 'other' && row.block.kind === 'user_shell');
      remaining = Math.min(
        splitSlots ? TOOL_SLOT_LIMIT : rowRemaining,
        windowRemaining,
      );
      const allotted = remaining;
      scanRemaining = splitSlots ? SOURCE_SCAN_LIMIT : rowScanRemaining;
      let nodes = splitSlots ? TOOL_SLOT_NODES : rowNodes;
      const allottedNodes = nodes;
      const ancestors = new Set<object>();
      const visit = (item: unknown, depth: number) => {
        if (depth > MAX_DEPTH || nodes === 0) {
          truncated = true;
          return;
        }
        nodes--;
        if (item === undefined) return;
        if (
          item === null ||
          typeof item === 'string' ||
          typeof item === 'boolean' ||
          typeof item === 'number'
        ) {
          append(String(item));
          return;
        }
        if (typeof item !== 'object') return;
        if (
          !Array.isArray(item) &&
          Object.getPrototypeOf(item) !== Object.prototype &&
          Object.getPrototypeOf(item) !== null
        )
          return;
        if (ancestors.has(item)) {
          truncated = true;
          return;
        }
        ancestors.add(item);
        if (Array.isArray(item)) {
          for (let i = 0; i < item.length; i++) {
            if (nodes === 0 || remaining === 0 || depth === MAX_DEPTH) {
              truncated = true;
              break;
            }
            visit(item[i], depth + 1);
          }
        } else {
          const record = item as Record<string, unknown>;
          const visitProperty = (key: string) => {
            if (nodes === 0 || remaining === 0 || depth === MAX_DEPTH) {
              truncated = true;
              return false;
            }
            visit(key, depth + 1);
            if (nodes === 0 || remaining === 0) {
              truncated = true;
              return false;
            }
            visit(record[key], depth + 1);
            return true;
          };
          for (const key in record) {
            if (!Object.hasOwn(record, key)) continue;
            if (
              [
                'base64',
                'blob',
                'inlineData',
                'inline_data',
                'mimeType',
                'mime_type',
              ].includes(key) ||
              (key === 'data' && typeof record[key] === 'string')
            )
              continue;
            if (!visitProperty(key)) break;
          }
        }
        ancestors.delete(item);
      };
      visit(value, 0);
      const consumed = allotted - remaining;
      windowRemaining -= consumed;
      rowRemaining -= consumed;
      rowNodes -= allottedNodes - nodes;
      rowScanRemaining = scanRemaining;
    }
    if (truncated) truncatedCount++;
    return {
      key: row.key,
      kind: row.kind,
      status: executionStatus(row),
      fields,
    };
  });
  return { rows: rows.reverse(), truncatedCount };
}

// 【補足】索引に対して条件を適用し、一致した行キーの配列を返す。検索語は部分一致（大文字小文字無視）。
export function filterTrajectory(
  index: TrajectorySearchIndex,
  filter: TrajectoryFilter,
): string[] {
  const query = filter.query.trim().toLowerCase();
  return index.rows
    .filter(
      (row) =>
        (filter.type === 'all' || row.kind === filter.type) &&
        (filter.status === 'all' || row.status === filter.status) &&
        (!query || row.fields.some((field) => field.includes(query))),
    )
    .map((row) => row.key);
}

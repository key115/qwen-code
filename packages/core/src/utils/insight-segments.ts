/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /insight コマンドの進捗を表すテキスト中に埋め込まれた JSON
// （{"insight_progress": {...}} / {"insight_ready": {...}} / {"insight_error": {...}}）を探し出し、
// 通常テキストとインサイト情報のセグメント列に分割する。
// - 主な呼び出し元: packages/cli/src/acp-integration/session/acp-display-translation-rows.ts（ACP 表示変換）、
//   packages/web-shell/client/adapters/transcriptToMessages.ts（Web Shell のメッセージ変換）。
// - テキストとして流れてきた進捗イベントを、UI が進捗バー等で表示できる構造化データに戻すためのもの。
// 【補足】解析済みのインサイトイベント。type で判別する判別可能ユニオン:
// 進捗（段階名・進捗率・詳細）／完了（生成されたレポートのパス）／エラー。
export type ParsedInsight =
  | {
      type: 'insight_progress';
      stage: string;
      progress: number;
      detail?: string;
    }
  | { type: 'insight_ready'; path: string }
  | { type: 'insight_error'; error: string };

// 【補足】分割結果の 1 要素。通常テキストか、解析済みインサイトのどちらか。
type InsightSegment =
  | { kind: 'text'; text: string }
  | { kind: 'insight'; data: ParsedInsight };

// 【補足】インサイト JSON の先頭キー。`{` の直後がこれらで始まるものだけをインサイトの候補とみなす。
const INSIGHT_PREFIXES = [
  '"insight_progress":',
  '"insight_ready":',
  '"insight_error":',
];

// 【補足】値が（配列ではない）プレーンなオブジェクトならそのまま返し、そうでなければ undefined。
function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// 【補足】JSON 文字列を解析し、3 種類のいずれかの形に合致すれば ParsedInsight を返す。
// 必須フィールドの型が合わない、または JSON として不正なら null。
function parseInsightJson(json: string): ParsedInsight | null {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    const prog = getRecord(parsed['insight_progress']);
    if (
      prog &&
      typeof prog['stage'] === 'string' &&
      typeof prog['progress'] === 'number'
    ) {
      return {
        type: 'insight_progress',
        stage: prog['stage'] as string,
        progress: prog['progress'] as number,
        detail:
          typeof prog['detail'] === 'string'
            ? (prog['detail'] as string)
            : undefined,
      };
    }
    const ready = getRecord(parsed['insight_ready']);
    if (ready && typeof ready['path'] === 'string') {
      return { type: 'insight_ready', path: ready['path'] as string };
    }
    const insightError = getRecord(parsed['insight_error']);
    if (insightError && typeof insightError['error'] === 'string') {
      return { type: 'insight_error', error: insightError['error'] as string };
    }
  } catch {
    // not valid JSON
    // JSON として不正
  }
  return null;
}

// Balanced-braces JSON extractor. Handles string escapes but not standalone
// arrays — sufficient for the insight protocol's object-only payloads.
//
// 日本語
// 波括弧の対応を数えて JSON オブジェクトを取り出す抽出器。文字列内のエスケープは扱うが、
// 単独の配列は扱わない。オブジェクトのみを使うインサイトのプロトコルにはこれで十分。
// 【補足】text[start] の `{` から深さ（depth）を数え、0 に戻った位置までを返す。文字列リテラル内の
// 波括弧は数えない。閉じ括弧が見つからなければ null。
function extractJsonObject(text: string, start: number): string | null {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// 【補足】テキストをセグメント列に分割する。インサイトが 1 つも無ければ null を返す
// （呼び出し側は null なら元のテキストをそのまま表示すればよい）。
// 手順: 1) 先頭キーが含まれなければ即 null 2) `{` を順に探し、直後がインサイトの先頭キーなら
// JSON を抽出・解析 3) 成功したら手前のテキストとインサイトをセグメントに追加 4) 最後に残りのテキストを追加。
export function splitInsightSegments(text: string): InsightSegment[] | null {
  if (!INSIGHT_PREFIXES.some((prefix) => text.includes(prefix))) return null;
  const segments: InsightSegment[] = [];
  let lastIndex = 0;
  let pos = 0;
  let hasInsight = false;

  while (pos < text.length) {
    const braceIdx = text.indexOf('{', pos);
    if (braceIdx === -1) break;

    const afterBrace = text.slice(braceIdx + 1).trimStart();
    const isInsight = INSIGHT_PREFIXES.some((p) => afterBrace.startsWith(p));
    if (!isInsight) {
      pos = braceIdx + 1;
      continue;
    }

    const json = extractJsonObject(text, braceIdx);
    if (!json) {
      pos = braceIdx + 1;
      continue;
    }

    const insight = parseInsightJson(json);
    if (!insight) {
      pos = braceIdx + 1;
      continue;
    }

    hasInsight = true;
    const before = text.slice(lastIndex, braceIdx).trim();
    if (before) {
      segments.push({ kind: 'text', text: before });
    }
    segments.push({ kind: 'insight', data: insight });
    lastIndex = braceIdx + json.length;
    pos = lastIndex;
  }

  if (!hasInsight) return null;

  const after = text.slice(lastIndex).trim();
  if (after) {
    segments.push({ kind: 'text', text: after });
  }

  return segments.length > 0 ? segments : null;
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP クライアントへ送る `tool_call_update`（ツール結果）のうち、
// テキスト部分（content のテキストブロックと rawOutput）を JSON 換算で 64 KiB
// （ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET）以内に収まるよう切り詰める（射影 = projection）。
// 巨大なシェル出力やファイル内容がそのまま送られると、ACP の転送路やクライアントの描画が
// 重くなるため、送信直前に縮める【推測: 目的】。モデルへ返すツール結果自体は変えない。
// 主な呼び出し元: Session.ts（ライブのツール結果送信時）と history-replay-page.ts（履歴リプレイ時）が
// projectAcpToolResultUpdate() を呼ぶ。バイト計算は ../../utils/json-string-byte-projection.ts に依存する。
// 用語: payload = JSON 文字列リテラルの両端の `"` を除いた中身（エスケープ後のバイト数で数える）。
import {
  isShellResultDisplay,
  mapShellResultText,
} from '@qwen-code/qwen-code-core/shellResult';
import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { isA2uiToolMeta } from '@qwen-code/acp-bridge/bridgeClient';
import {
  JSON_STRING_DELIMITER_BYTES,
  jsonStringJsonByteLength,
  jsonStringPayloadByteLength,
  truncateJsonStringPayload,
} from '../../utils/json-string-byte-projection.js';

// 【補足】テキスト部分の JSON バイト数の上限（64 KiB）と、切り詰めた箇所に挿入する目印の文字列。
export const ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET = 65_536;
export const ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER =
  '\n[... truncated for ACP transport ...]\n';

interface CanonicalTextContentBlock {
  type: 'content';
  content: {
    type: 'text';
    text: string;
  };
}

// 【補足】JSON の「骨格」部分のバイト数を事前計算した定数群:
// - EMPTY_CONTENT_ARRAY_JSON_BYTES: 空配列 `[]`
// - EMPTY_TEXT_BLOCK_JSON_BYTES: text が空のテキストブロック 1 個
// - JSON_ARRAY_SEPARATOR_BYTES: 配列要素の区切り `,`
// - TRUNCATION_MARKER_PAYLOAD_BYTES: 切り詰めマーカーの payload バイト数
// - MAX_CANONICAL_TEXT_BLOCKS: 空のブロックだけでも予算に収まる最大ブロック数（超えたらマーカーのみにする）
// なお createTextBlock は下で宣言される関数だが、function 宣言は巻き上げ（hoisting）されるのでここで使える。
const EMPTY_CONTENT_ARRAY_JSON_BYTES = Buffer.byteLength('[]', 'utf8');
const EMPTY_TEXT_BLOCK_JSON_BYTES = Buffer.byteLength(
  JSON.stringify(createTextBlock('')),
  'utf8',
);
const JSON_ARRAY_SEPARATOR_BYTES = 1;
const TRUNCATION_MARKER_PAYLOAD_BYTES =
  jsonStringJsonByteLength(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER) -
  JSON_STRING_DELIMITER_BYTES;
const MAX_CANONICAL_TEXT_BLOCKS = Math.floor(
  (ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET -
    EMPTY_CONTENT_ARRAY_JSON_BYTES +
    JSON_ARRAY_SEPARATOR_BYTES) /
    (EMPTY_TEXT_BLOCK_JSON_BYTES + JSON_ARRAY_SEPARATOR_BYTES),
);

function createTextBlock(text: string): CanonicalTextContentBlock {
  return {
    type: 'content',
    content: { type: 'text', text },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  first: string,
  second: string,
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    Object.hasOwn(value, first) &&
    Object.hasOwn(value, second)
  );
}

// 【補足】content が「正規形のテキストブロック配列」（各要素がちょうど
// `{ type: 'content', content: { type: 'text', text: string } }` で余分なキーが無い）なら
// その配列を返し、1 つでも違えば undefined を返す。余分なキーや画像・差分などのブロックを
// 含む場合は、構造を壊さないよう content の切り詰めを行わない。
function canonicalTextBlocks(
  value: unknown,
): CanonicalTextContentBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const block of value) {
    if (
      !isObjectRecord(block) ||
      !hasExactKeys(block, 'type', 'content') ||
      block['type'] !== 'content' ||
      !isObjectRecord(block['content']) ||
      !hasExactKeys(block['content'], 'type', 'text') ||
      block['content']['type'] !== 'text' ||
      typeof block['content']['text'] !== 'string'
    ) {
      return undefined;
    }
  }
  return value as CanonicalTextContentBlock[];
}

// 【補足】text をすべて空にしたときの content 配列の JSON バイト数（予算から差し引く固定分）。
function contentSkeletonBytes(blockCount: number): number {
  if (blockCount === 0) return EMPTY_CONTENT_ARRAY_JSON_BYTES;
  return (
    EMPTY_CONTENT_ARRAY_JSON_BYTES +
    blockCount * EMPTY_TEXT_BLOCK_JSON_BYTES +
    (blockCount - 1) * JSON_ARRAY_SEPARATOR_BYTES
  );
}

function fallbackContent(): CanonicalTextContentBlock[] {
  return [createTextBlock(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER)];
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

// 【補足】複数のテキストに、合計 availableBytes の予算を「水位を上げるように」公平に配分する
// （water-filling 方式）。手順:
// 1. まず各テキストに最低保証（base = 元のサイズとマーカー分の小さい方）を割り当てる。
//    base の合計が予算を超えるなら undefined（配分不能）。
// 2. 残りの予算で、全テキストの割当を同じ水位（level）まで一斉に引き上げる。小さいテキストは
//    自分のサイズに達した時点で打ち切られ、その分の余りが大きいテキストに回る。
// 3. 端数（remainder）は元の並び順で 1 バイトずつ配る。
// 例: サイズ [10, 1000, 1000]、予算 1000 → 小さいものは全量、大きい 2 つは残りを等分する。
// 戻り値は各テキストの割当バイト数（元の順序）。
function allocatePayloadBudgets(
  payloadBytes: readonly number[],
  availableBytes: number,
): number[] | undefined {
  const base = payloadBytes.map((bytes) =>
    Math.min(bytes, TRUNCATION_MARKER_PAYLOAD_BYTES),
  );
  let remaining = availableBytes - base.reduce((sum, bytes) => sum + bytes, 0);
  if (remaining < 0) return undefined;

  const capacities = payloadBytes.map((bytes, index) => ({
    index,
    capacity: bytes - base[index],
  }));
  const sorted = capacities
    .filter(({ capacity }) => capacity > 0)
    .sort((left, right) =>
      left.capacity === right.capacity
        ? left.index - right.index
        : left.capacity - right.capacity,
    );
  let active = sorted.length;
  let position = 0;
  let level = 0;
  let remainder = 0;
  while (position < sorted.length && active > 0 && remaining > 0) {
    const nextLevel = sorted[position].capacity;
    const cost = (nextLevel - level) * active;
    if (cost > remaining) {
      level += Math.floor(remaining / active);
      remainder = remaining % active;
      remaining = 0;
      break;
    }
    level = nextLevel;
    remaining -= cost;
    while (
      position < sorted.length &&
      sorted[position].capacity === nextLevel
    ) {
      position++;
      active--;
    }
  }

  const allocations = base.map(
    (bytes, index) => bytes + Math.min(capacities[index].capacity, level),
  );
  if (remainder > 0) {
    for (const { index, capacity } of capacities) {
      if (remainder === 0) break;
      if (capacity > level) {
        allocations[index]++;
        remainder--;
      }
    }
  }
  return allocations;
}

// 【補足】正規形のテキストブロック配列を予算内に縮める。手順:
// 1. ブロック数が多すぎれば、マーカーだけのブロック 1 個にする（fallbackContent）。
// 2. 合計が予算内に収まるなら元の配列をそのまま返す（同一参照を返すので、呼び出し側は `===` で変更なしを判定できる）。
// 3. 各ブロックのサイズを（予算を超えたら打ち切りつつ）測り、allocatePayloadBudgets で配分する。
// 4. 割当を超えるブロックだけ truncateJsonStringPayload で「先頭 + マーカー + 末尾」に切り詰める。
// 5. 最後に実際に JSON.stringify して予算内かを確認し、超えていればマーカーのみにフォールバックする。
function projectContent(
  original: CanonicalTextContentBlock[],
): CanonicalTextContentBlock[] {
  if (original.length > MAX_CANONICAL_TEXT_BLOCKS) return fallbackContent();
  const skeletonBytes = contentSkeletonBytes(original.length);
  const availablePayloadBytes =
    ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - skeletonBytes;
  let remainingPayloadBytes = availablePayloadBytes;
  let needsProjection = false;
  for (const block of original) {
    const payloadBytes = jsonStringPayloadByteLength(
      block.content.text,
      remainingPayloadBytes,
    );
    if (payloadBytes > remainingPayloadBytes) {
      needsProjection = true;
      break;
    }
    remainingPayloadBytes -= payloadBytes;
  }
  if (!needsProjection) return original;

  const baseScans = original.map((block) =>
    jsonStringPayloadByteLength(
      block.content.text,
      TRUNCATION_MARKER_PAYLOAD_BYTES,
    ),
  );
  const basePayloadBytes = baseScans.map((bytes) =>
    Math.min(bytes, TRUNCATION_MARKER_PAYLOAD_BYTES),
  );
  const baseTotal = basePayloadBytes.reduce((sum, bytes) => sum + bytes, 0);
  if (baseTotal > availablePayloadBytes) return fallbackContent();

  const payloadBytes = original.map((block, index) => {
    if (baseScans[index] <= TRUNCATION_MARKER_PAYLOAD_BYTES) {
      return baseScans[index];
    }
    const maximumAllocation =
      availablePayloadBytes - baseTotal + basePayloadBytes[index];
    const bytes = jsonStringPayloadByteLength(
      block.content.text,
      maximumAllocation,
    );
    // Other blocks always retain their base, so this block cannot receive
    // more than maximumAllocation. One extra byte is enough to mean truncated.
    // 他のブロックは常に base 分を保持するので、このブロックが maximumAllocation を超えて受け取ることはない。
    // 「切り詰めが必要」と示すには 1 バイト多い値で十分（巨大テキストを最後まで数えずに済む）。
    return bytes <= maximumAllocation ? bytes : maximumAllocation + 1;
  });

  const allocations = allocatePayloadBudgets(
    payloadBytes,
    availablePayloadBytes,
  );
  if (!allocations) return fallbackContent();

  const projected = original.map((block, index) => {
    if (payloadBytes[index] <= allocations[index]) return block;
    return createTextBlock(
      truncateJsonStringPayload(
        block.content.text,
        payloadBytes[index],
        allocations[index],
        ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
      ),
    );
  });
  return jsonByteLength(projected) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ? projected
    : fallbackContent();
}

// 【補足】文字列の rawOutput を予算内に切り詰める。収まれば元の値、収まらなければ
// 「先頭 + マーカー + 末尾」、それでも超えればマーカーのみを返す。
function projectRawOutput(value: string): string {
  const payloadBudget =
    ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - JSON_STRING_DELIMITER_BYTES;
  const payloadBytes = jsonStringPayloadByteLength(value, payloadBudget);
  if (payloadBytes <= payloadBudget) return value;
  const projected = truncateJsonStringPayload(
    value,
    payloadBytes,
    payloadBudget,
    ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
  );
  return jsonByteLength(projected) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ? projected
    : ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER;
}

// 【補足】`_meta` から A2UI（エージェントが UI を描画するための構造化出力）判定に必要な
// toolName / serverId だけを、文字列の場合に限り取り出す。どちらも無ければ undefined。
function a2uiMeta(
  meta: Record<string, unknown> | undefined,
): { toolName?: string; serverId?: string } | undefined {
  if (!meta) return undefined;
  const toolName =
    typeof meta['toolName'] === 'string' ? meta['toolName'] : undefined;
  const serverId =
    typeof meta['serverId'] === 'string' ? meta['serverId'] : undefined;
  return toolName === undefined && serverId === undefined
    ? undefined
    : {
        ...(toolName === undefined ? {} : { toolName }),
        ...(serverId === undefined ? {} : { serverId }),
      };
}

// 【補足】公開エントリポイント。ACP の SessionUpdate を受け取り、必要なら切り詰めた新しいオブジェクトを返す
// （変更不要なら引数と同じ参照を返す。元のオブジェクトは変更しない）。処理の流れ:
// 1. `tool_call_update` 以外、または A2UI ツールの結果はそのまま返す（A2UI は構造を壊せないため【推測】）。
// 2. content がテキストブロック 1 個で rawOutput がその text と同一文字列なら、両者を同じ切り詰め結果で揃える。
// 3. それ以外は content と文字列 rawOutput を個別に切り詰める。
// 4. rawOutput がシェル結果の構造化データ（isShellResultDisplay）なら、mapShellResultText で各テキスト
//    フィールドを取り出し、全体が予算を超える場合は allocatePayloadBudgets で配分して各フィールドを切り詰める。
// 5. 変化があったフィールドだけ差し替えた新しいオブジェクトを返す。
// `as unknown as` は SessionUpdate（ユニオン型）と汎用の Record を相互変換するための二段キャスト。
export function projectAcpToolResultUpdate(
  update: SessionUpdate,
): SessionUpdate {
  const record = update as unknown as Record<string, unknown>;
  if (record['sessionUpdate'] !== 'tool_call_update') return update;
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  if (isA2uiToolMeta(a2uiMeta(meta))) return update;

  const content = canonicalTextBlocks(record['content']);
  const rawOutput = record['rawOutput'];
  if (
    content?.length === 1 &&
    typeof rawOutput === 'string' &&
    rawOutput === content[0].content.text
  ) {
    const projectedContent = projectContent(content);
    if (projectedContent === content) return update;
    const projectedText = projectedContent[0].content.text;
    return {
      ...record,
      content: projectedContent,
      rawOutput: projectedText,
    } as unknown as SessionUpdate;
  }

  const projectedContent = content ? projectContent(content) : undefined;
  let projectedRawOutput: unknown =
    typeof rawOutput === 'string' ? projectRawOutput(rawOutput) : undefined;
  if (isShellResultDisplay(rawOutput)) {
    const structured = mapShellResultText(rawOutput, (text) => text);
    projectedRawOutput = isDeepStrictEqual(structured, rawOutput)
      ? rawOutput
      : structured;
    if (
      Buffer.byteLength(JSON.stringify(structured), 'utf8') >
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ) {
      const payloadBytes: number[] = [];
      const skeleton = mapShellResultText(structured, (text) => {
        payloadBytes.push(jsonStringPayloadByteLength(text));
        return '';
      });
      const budgets = allocatePayloadBudgets(
        payloadBytes,
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET -
          Buffer.byteLength(JSON.stringify(skeleton), 'utf8'),
      )!;
      let index = 0;
      projectedRawOutput = mapShellResultText(structured, (text) =>
        truncateJsonStringPayload(
          text,
          jsonStringPayloadByteLength(text),
          budgets[index++],
          ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
        ),
      );
    }
  }
  const contentChanged =
    projectedContent !== undefined && projectedContent !== content;
  const rawOutputChanged =
    projectedRawOutput !== undefined && projectedRawOutput !== rawOutput;
  if (!contentChanged && !rawOutputChanged) return update;
  return {
    ...record,
    ...(contentChanged ? { content: projectedContent } : {}),
    ...(rawOutputChanged ? { rawOutput: projectedRawOutput } : {}),
  } as unknown as SessionUpdate;
}

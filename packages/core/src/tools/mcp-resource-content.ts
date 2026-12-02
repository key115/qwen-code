/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';

// 【補足】このファイルの役割: MCP サーバーの `resources/read` の結果を、LLM に渡せる
// Part 配列（@google/genai の Part 型: テキストまたは inlineData）へ変換する共通処理。
// サイズ上限で切り詰め、信頼できないサーバー内容を推測不能なノンス（nonce）付きの
// 区切り線で囲んで、プロンプトインジェクションによる「枠外への脱出」を防ぐ。
// 主な呼び出し元:
//   - packages/cli/src/ui/hooks/atCommandProcessor.ts（`@server:uri` 参照の展開）
//   - packages/core/src/tools/read-mcp-resource.ts（read_mcp_resource ツール）
//   - packages/core/src/core/coreToolScheduler.ts

/**
 * Cap injected resource text so a misbehaving/hostile MCP server can't blow the
 * context window (files are capped by readManyFiles; resource content was
 * previously uncapped).
 *
 * 日本語
 * 注入するリソーステキストの上限。不具合のある／悪意ある MCP サーバーが
 * コンテキストウィンドウを溢れさせないようにする（ファイルは readManyFiles で
 * 上限があるが、リソース内容は以前は無制限だった）。
 */
export const MAX_MCP_RESOURCE_TEXT_CHARS = 100_000;

/** Cap CUMULATIVE base64 blob payload per resource (~6 MB binary). （リソースごとの base64 バイナリ（blob）の「累計」サイズ上限。バイナリ換算で約 6 MB） */
export const MAX_MCP_RESOURCE_BLOB_CHARS = 8_000_000; // ~6 MB binary as base64 （base64 で約 6 MB のバイナリに相当）

// 【補足】formatMcpResourceContents() の戻り値。parts が LLM へ渡す本体で、
// 残りは表示用サマリー（summarizeMcpResource）や予算計算に使う統計値。
export interface FormattedMcpResource {
  /**
   * Content parts framed with attribution delimiters, or `[]` when the read
   * yielded no text/blob content. Inject (or return as `llmContent`) verbatim.
   *
   * 日本語
   * 出典を示す区切り線で囲んだコンテンツの Part 配列。読み取り結果にテキスト/blob が
   * 無ければ `[]`。そのまま注入する（または `llmContent` として返す）こと。
   */
  parts: Part[];
  /** Total text chars actually injected (after capping). （実際に注入したテキストの合計文字数。上限適用後） */
  textChars: number;
  /** Number of blob attachments actually injected (after capping). （実際に注入した blob 添付の個数。上限適用後） */
  blobCount: number;
  /** Total base64 blob chars actually injected (after capping). （実際に注入した base64 blob の合計文字数。上限適用後） */
  blobChars: number;
  /** True when any text/blob content was dropped or sliced by a cap. （上限によりテキスト/blob の一部が捨てられた、または切り詰められた場合に true） */
  truncated: boolean;
}

/** Options for {@link formatMcpResourceContents}. （{@link formatMcpResourceContents} のオプション） */
export interface FormatMcpResourceOptions {
  /**
   * Max cumulative base64 blob chars this call may inject. Defaults to
   * {@link MAX_MCP_RESOURCE_BLOB_CHARS}. The `read_mcp_resource` tool lowers
   * this to the remaining per-turn budget so many parallel calls can't inject
   * an unbounded total (see its per-turn blob budget).
   *
   * 日本語
   * この呼び出しで注入してよい base64 blob 文字数の累計上限。既定は
   * {@link MAX_MCP_RESOURCE_BLOB_CHARS}。`read_mcp_resource` ツールは、多数の並列呼び出しで
   * 合計が無制限にならないよう、ターンごとの残り予算までこの値を下げて渡す
   * （同ツールのターン単位 blob 予算を参照）。
   */
  maxBlobChars?: number;
}

/**
 * Turn a raw MCP `resources/read` result into model-ready parts. Shared by the
 * `@server:uri` injection path and the `read_mcp_resource` tool so the two
 * can't drift.
 *
 * Text is capped at {@link MAX_MCP_RESOURCE_TEXT_CHARS}, cumulative blob payload
 * at {@link MAX_MCP_RESOURCE_BLOB_CHARS} (a server returning many sub-limit
 * blobs in one response could otherwise still inject unbounded data); blobs
 * become `inlineData` media parts rather than raw base64 text. The returned
 * `parts` are wrapped in `--- Content from MCP resource <label> [<nonce>] ---
 * ... --- End of MCP resource <label> [<nonce>] ---` delimiters, which bound
 * the model's view of untrusted server content. The per-call random `<nonce>`
 * makes the closing marker unforgeable: a hostile server cannot embed a fake
 * `--- End of MCP resource <label> ---` in its own content to smuggle text out
 * of the frame, since it cannot predict the nonce.
 *
 * 日本語
 * MCP の生の `resources/read` 結果を、モデルにそのまま渡せる Part 配列に変換する。
 * `@server:uri` 注入経路と `read_mcp_resource` ツールの両方で共有し、
 * 2 つの挙動がずれないようにしている。
 *
 * テキストは {@link MAX_MCP_RESOURCE_TEXT_CHARS}、blob の累計は
 * {@link MAX_MCP_RESOURCE_BLOB_CHARS} で上限をかける（1 回の応答で上限未満の blob を
 * 大量に返すサーバーがいると、累計で無制限のデータを注入できてしまうため）。
 * blob は生の base64 テキストではなく `inlineData` のメディア Part にする。
 * 返す `parts` は `--- Content from MCP resource <label> [<nonce>] --- ...
 * --- End of MCP resource <label> [<nonce>] ---` という区切り線で囲まれ、
 * 信頼できないサーバー内容がモデルからどこまでに見えるかの境界を示す。
 * 呼び出しごとのランダムな `<nonce>` により終端マーカーを偽造できない。悪意ある
 * サーバーが自分の内容に偽の `--- End of MCP resource <label> ---` を埋め込んで
 * テキストを枠外へ持ち出そうとしても、ノンスを予測できないので成功しない。
 *
 * 【補足】処理手順:
 *   1. result.contents を順に走査し、text は残りのテキスト予算まで切り詰めて追加。
 *      予算を使い切った後の text はスキップして truncated を立てる。
 *   2. blob は「丸ごと入るか」で判定し、入らなければ丸ごとスキップ（途中で切ると
 *      壊れたバイナリになるため、テキストと違い部分切り詰めはしない）。
 *   3. 何か内容があれば先頭/末尾の区切り線で囲む。切り詰めがあれば末尾の前に注記を入れる。
 * `'text' in content` は TypeScript の in 演算子による型の絞り込み（ユニオン型の判別）。
 */
export function formatMcpResourceContents(
  result: ReadResourceResult,
  label: string,
  opts?: FormatMcpResourceOptions,
): FormattedMcpResource {
  const maxBlobChars = opts?.maxBlobChars ?? MAX_MCP_RESOURCE_BLOB_CHARS;
  const contentParts: Part[] = [];
  let textChars = 0;
  let blobChars = 0;
  let blobCount = 0;
  let truncated = false;

  for (const content of result.contents ?? []) {
    if ('text' in content && typeof content.text === 'string') {
      const remaining = MAX_MCP_RESOURCE_TEXT_CHARS - textChars;
      if (remaining <= 0) {
        truncated = content.text.length > 0 || truncated;
        continue;
      }
      const text =
        content.text.length > remaining
          ? content.text.slice(0, remaining)
          : content.text;
      if (text.length < content.text.length) {
        truncated = true;
      }
      if (text.length > 0) {
        contentParts.push({ text });
        textChars += text.length;
      }
    } else if ('blob' in content && typeof content.blob === 'string') {
      if (blobChars + content.blob.length > maxBlobChars) {
        truncated = true;
        continue;
      }
      blobChars += content.blob.length;
      contentParts.push({
        inlineData: {
          mimeType:
            typeof content.mimeType === 'string'
              ? content.mimeType
              : 'application/octet-stream',
          data: content.blob,
        },
      });
      blobCount += 1;
    }
  }

  // Per-call nonce so the closing delimiter can't be forged by server content.
  // 呼び出しごとのノンス。サーバー内容によって終端区切りを偽造できないようにする。
  const nonce = randomUUID().slice(0, 8);
  // Generic on purpose: `truncated` is set by EITHER the text cap or a skipped
  // blob, so don't claim a specific char count that may not apply.
  // あえて汎用的な文言にしている: `truncated` はテキスト上限と blob のスキップの
  // どちらでも立つので、当てはまらないかもしれない具体的な文字数は書かない。
  const truncationNotice = truncated
    ? `\n[Content truncated — part of this resource exceeded size limits and was omitted.]`
    : '';
  const parts: Part[] =
    contentParts.length > 0
      ? [
          { text: `\n--- Content from MCP resource ${label} [${nonce}] ---\n` },
          ...contentParts,
          {
            text: `${truncationNotice}\n--- End of MCP resource ${label} [${nonce}] ---\n`,
          },
        ]
      : [];

  return { parts, textChars, blobCount, blobChars, truncated };
}

/**
 * Model-facing diagnostic injected when a read produced no content parts, so
 * the `@` path and the `read_mcp_resource` tool surface the same attributed
 * explanation instead of diverging (the `@` path would otherwise inject nothing
 * and leave a dangling `@server:uri` reference with no content).
 *
 * 日本語
 * 読み取りで内容の Part が 1 つも得られなかったときにモデルへ注入する診断テキスト。
 * `@` 経路と `read_mcp_resource` ツールが同じ出典付きの説明を出すようにして
 * 挙動の分岐を防ぐ（さもないと `@` 経路は何も注入せず、内容の無い
 * `@server:uri` 参照が宙ぶらりんで残ってしまう）。
 */
export function emptyMcpResourceText(
  formatted: FormattedMcpResource,
  label: string,
): string {
  return `\n--- MCP resource ${label}: ${summarizeMcpResource(formatted)} ---\n`;
}

/**
 * One-line summary of what a formatted read actually injected. Used as the `@`
 * resource card's `resultDisplay`, the `read_mcp_resource` tool's
 * `returnDisplay`, and — when no content parts were produced — as the seed of
 * its `llmContent` fallback (see {@link emptyMcpResourceText}), so a success
 * state never hides an empty/truncated read. Keep it display-and-model safe:
 * no ANSI color or markup that would corrupt `llmContent`.
 *
 * 日本語
 * フォーマット済みの読み取りで実際に何を注入したかの 1 行要約。`@` リソースカードの
 * `resultDisplay`、`read_mcp_resource` ツールの `returnDisplay`、そして内容 Part が
 * 無かった場合には `llmContent` の代替テキストの元（{@link emptyMcpResourceText} 参照）
 * として使われる。これにより、空や切り詰められた読み取りが「成功」表示の陰に隠れない。
 * 表示にもモデルにも安全な文字列に保つこと: `llmContent` を壊す ANSI カラーや
 * マークアップは含めない。
 * 【補足】出力例: "Injected 1200 chars + 2 attachments (truncated)"、
 * 何も無ければ "(no readable content)"、全部上限超過なら "(content too large — skipped)"。
 */
export function summarizeMcpResource(formatted: FormattedMcpResource): string {
  const { textChars, blobCount, truncated } = formatted;
  const summary: string[] = [];
  if (textChars > 0) {
    summary.push(`${textChars} chars`);
  }
  if (blobCount > 0) {
    summary.push(`${blobCount} attachment${blobCount === 1 ? '' : 's'}`);
  }
  if (summary.length > 0) {
    return `Injected ${summary.join(' + ')}${truncated ? ' (truncated)' : ''}`;
  }
  return truncated ? '(content too large — skipped)' : '(no readable content)';
}

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * postCompactAttachments — pure builders for the message blocks injected
 * AFTER the summary in a compacted history. Replaces qwen-code's tail-
 * preservation model (split-point + last 30%) with claude-code's
 * "summary + restored attachments" model.
 *
 * Everything in this module is message-history-driven: no separate state
 * caches, no new message types. Extractors walk `Content[]`, builders
 * produce ordinary user/model `Content` objects with text/inlineData parts.
 *
 * 日本語
 * postCompactAttachments ― 圧縮（compaction）後の履歴で、要約の「後ろ」に注入する
 * メッセージブロックを組み立てる純粋なビルダー群。qwen-code の末尾保持モデル
 * （分割点 + 直近 30%）を、claude-code の「要約 + 復元した添付」モデルに置き換える。
 *
 * このモジュールはすべて会話履歴だけを入力とする: 別個の状態キャッシュも、新しいメッセージ型も
 * 持たない。抽出関数は `Content[]` を走査し、ビルダーは text/inlineData の part を持つ
 * 通常の user/model の `Content` オブジェクトを生成する。
 */

// 【補足】このファイルの役割: 会話圧縮後の「新しい履歴」を組み立てる。
// 主な呼び出し元は packages/core/src/services/chatCompressionService.ts。
// 圧縮後の履歴は次の形になる（composePostCompactHistory）:
//   [user: 要約] → [model: 了解の応答] → [user: 状態リマインダー + 直近ファイル内容 + 直近画像]
//   (+ 末尾に未応答の functionCall があればそれも保持)
// 直近に触ったファイルを再読み込みして埋め込むことで、要約だけでは失われがちな
// 「今まさに編集中のファイル内容」をモデルに渡し直す。安全のため、権限で拒否された呼び出しの
// ファイルやワークスペース外（シンボリックリンク経由を含む）のファイルは復元しない。

import type { Content, Part } from '@google/genai';
import { readFile, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve as resolvePath, sep as pathSep } from 'node:path';
import { CHARS_PER_TOKEN } from './tokenEstimation.js';
import { getFunctionResponseParts } from './compactionInputSlimming.js';
import { escapeXml } from '../utils/xml.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  RESUME_TRAILER,
  stripCompactionTranscriptHint,
} from './compaction-transcript-hint.js';

// 【補足】圧縮後に復元する直近ファイル数の既定上限。
export const POST_COMPACT_MAX_FILES_TO_RESTORE = 5;

/**
 * Find the longest run of consecutive backticks in `s`. Used to choose
 * a CommonMark-safe fence: a fence one backtick longer than any run
 * inside the fenced content cannot be closed prematurely.
 *
 * 日本語
 * `s` 内で連続するバッククォートの最長の長さを求める。CommonMark で安全なコードフェンスを
 * 選ぶのに使う: 中身に含まれるどの連続よりも 1 つ長いフェンスなら、途中で閉じられることはない。
 */
function longestBacktickRun(s: string): number {
  let longest = 0;
  let current = 0;
  for (const ch of s) {
    if (ch === '`') {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return longest;
}

/**
 * Strip control characters from a path before rendering it into an
 * attachment's markdown text. The path itself stays usable for tool
 * calls (we just don't print the dangerous characters). A path with a
 * literal newline could otherwise inject markdown structure into the
 * model's view of the attachment.
 *
 * 日本語
 * パスを添付の markdown テキストに描画する前に、制御文字を取り除く。パス自体はツール呼び出しに
 * 使える状態のまま（危険な文字を表示しないだけ）。改行をそのまま含むパスは、モデルから見た
 * 添付に markdown の構造を注入できてしまうため。
 */
function sanitizePathForDisplay(path: string): string {
  return path.replace(/[\r\n\t]/g, '');
}
// 【補足】予算関連の定数:
// - POST_COMPACT_MAX_TOKENS_PER_FILE: 1 ファイルを丸ごと埋め込める上限トークン数（超えたらパスのみ）
// - POST_COMPACT_TOKEN_BUDGET: 埋め込むファイル内容の合計上限トークン数
// - POST_COMPACT_MAX_IMAGES_TO_RESTORE: 復元する直近画像数の既定上限
export const POST_COMPACT_MAX_TOKENS_PER_FILE = 5_000;
export const POST_COMPACT_TOKEN_BUDGET = 50_000;
export const POST_COMPACT_MAX_IMAGES_TO_RESTORE = 3;

/** Tool names that signal "this turn touched a file at args.file_path". （「このターンで args.file_path のファイルに触れた」ことを示すツール名。） */
const FILE_TOUCHING_TOOLS = new Set<string>([
  'read_file',
  'write_file',
  'edit',
  'replace', // legacy alias for 'edit' — may appear in old sessions (see ToolNamesMigration) （'edit' の旧名。古いセッションに現れることがある（ToolNamesMigration を参照））
]);

/**
 * Collect the ids of tool calls whose `functionResponse` reported an error
 * (`response.error` present) — denied, cancelled, or otherwise failed. A
 * successful call carries `response.output` and no `error`, so it is not
 * collected. Used to keep denied/failed file reads out of restoration.
 *
 * 日本語
 * `functionResponse` がエラー（`response.error` あり）を報告したツール呼び出し ― 拒否・キャンセル・
 * その他の失敗 ― の id を集める。成功した呼び出しは `response.output` を持ち `error` を持たないので
 * 集めない。拒否/失敗したファイル読み込みを復元対象から外すために使う。
 */
function collectFailedCallIds(history: Content[]): Set<string> {
  const failed = new Set<string>();
  for (const content of history) {
    for (const part of content.parts ?? []) {
      const fr = part.functionResponse as
        | { id?: string; response?: Record<string, unknown> }
        | undefined;
      if (fr?.id && fr.response && 'error' in fr.response) {
        failed.add(fr.id);
      }
    }
  }
  return failed;
}

/**
 * Walk the history newest-first, collect the most recently touched file
 * paths, deduplicated. Older mentions of the same path are dropped in
 * favor of the most recent one.
 *
 * 日本語
 * 履歴を新しい順にたどり、直近に触れたファイルパスを重複なしで集める。同じパスの古い言及は
 * 捨て、最も新しいものを優先する。
 * 【補足】戻り値は新しい順のパス配列（最大 maxFiles 件）。Set は挿入順を保持するので、
 * `[...seen]` で発見順（= 新しい順）の配列になる。
 */
export function extractRecentFilePaths(
  history: Content[],
  maxFiles: number,
): string[] {
  if (maxFiles <= 0) return [];

  // A denied / errored tool call still leaves its `functionCall` in history,
  // paired with an error `functionResponse` (`response.error`). Restoring
  // such a path would read the file straight off disk during compaction —
  // bypassing the very permission the call was denied. Collect those failed
  // call ids so we can skip them: never re-read a file the agent didn't
  // successfully read.
  //
  // 日本語
  // 拒否された/エラーになったツール呼び出しも、その `functionCall` はエラーの `functionResponse`
  // （`response.error`）と対になって履歴に残る。そのパスを復元すると、圧縮中にファイルを
  // ディスクから直接読むことになり ― まさにその呼び出しで拒否された権限を迂回してしまう。
  // そこで失敗した呼び出しの id を集めてスキップする: エージェントが読み込みに成功していない
  // ファイルは決して再読み込みしない。
  // 【補足】tool_call（ブリッジ）経由の呼び出しは、成功（output あり・error なし）が確認できた
  // id だけを successfulBridgeCallIds に入れ、それ以外は採用しない（安全側に倒す）。
  const failedCallIds = collectFailedCallIds(history);
  const successfulBridgeCallIds = new Set<string>();
  for (const content of history) {
    for (const part of content.parts ?? []) {
      const response = part.functionResponse;
      if (
        response?.name === ToolNames.TOOL_CALL &&
        response.id &&
        response.response &&
        'output' in response.response &&
        !('error' in response.response)
      ) {
        successfulBridgeCallIds.add(response.id);
      }
    }
  }

  const seen = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const content = history[i];
    if (content.role !== 'model') continue;
    // Iterate parts in REVERSE within a single content so parallel tool
    // calls (multiple functionCall parts in one model turn) are treated
    // as "the last call is the most recent". Forward iteration here would
    // pick the FIRST 5 of a 6-parallel batch, dropping the actually-most-
    // recent call — discovered via real-session E2E.
    // 1 つの Content 内の part も「逆順」に走査し、並列ツール呼び出し（1 つの model ターンに
    // 複数の functionCall part）では「最後の呼び出しが最新」とみなす。ここで順方向に走査すると、
    // 6 件並列のバッチのうち「最初の」5 件を拾い、実際に最新の呼び出しを落としてしまう ―
    // 実セッションの E2E で発覚した。
    const parts = content.parts ?? [];
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      const call = part.functionCall;
      if (!call) continue;
      // Always pair responses with the outer call id before unwrapping.
      // （tool_call を）展開する前に、必ず外側の呼び出し id で応答と対応付ける。
      if (call.id && failedCallIds.has(call.id)) continue;
      const bridged = call.name === ToolNames.TOOL_CALL;
      if (bridged && (!call.id || !successfulBridgeCallIds.has(call.id))) {
        continue;
      }
      const name = bridged ? call.args?.['name'] : call.name;
      if (
        typeof name !== 'string' ||
        !FILE_TOUCHING_TOOLS.has(bridged ? name.toLowerCase() : name)
      ) {
        continue;
      }
      const args = (bridged ? call.args?.['arguments'] : call.args) as
        | { file_path?: unknown }
        | undefined;
      const filePath =
        typeof args?.file_path === 'string' ? args.file_path : undefined;
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      if (seen.size >= maxFiles) return [...seen];
    }
  }
  return [...seen];
}

// 【補足】履歴から抽出した画像 1 件と、その出所情報。
export interface ExtractedImage {
  /** The original `inlineData` part, ready to embed verbatim. （元の `inlineData` part。そのまま埋め込める。） */
  part: Part;
  /** Turn index in the original history (for metadata header). （元の履歴でのターン番号（メタデータの見出し用）。） */
  turnIndex: number;
  /** Name of the tool whose call immediately preceded this image, if any. （この画像の直前にあったツール呼び出しのツール名（あれば）。） */
  sourceToolName?: string;
  /** Args of that tool call, for the metadata header. （そのツール呼び出しの引数（メタデータの見出し用）。） */
  sourceToolArgs?: Record<string, unknown>;
}

/**
 * Walk a single content's parts in REVERSE and return every image part
 * it carries — both top-level `inlineData` (user-pasted images) and
 * images nested inside `functionResponse.parts` (qwen-code's tool-media
 * carrier; see coreToolScheduler.convertToFunctionResponse). Reverse
 * order means the last-emitted image is treated as the most recent.
 *
 * Walking only the top-level shape — as this module originally did —
 * silently drops every tool-returned screenshot, because
 * `convertToFunctionResponse` ALWAYS nests tool media under
 * `functionResponse.parts` and never at the top level. That made the
 * whole screenshot-restoration feature a no-op for real computer-use
 * sessions while the unit tests (which fabricated a top-level shape)
 * stayed green.
 *
 * 日本語
 * 1 つの Content の part を「逆順」にたどり、含まれる画像 part をすべて返す ― 直下の
 * `inlineData`（ユーザーが貼り付けた画像）と、`functionResponse.parts` に入れ子になった画像
 * （qwen-code のツール用メディアの入れ物。coreToolScheduler.convertToFunctionResponse を参照）の
 * 両方。逆順なので、最後に出力された画像が最新として扱われる。
 *
 * このモジュールが当初そうしていたように直下の形だけを見ると、ツールが返したスクリーンショットを
 * すべて黙って落としてしまう。`convertToFunctionResponse` はツールのメディアを「常に」
 * `functionResponse.parts` の下に入れ子にし、直下には置かないためである。その結果、
 * （直下の形をでっち上げていた）単体テストは通り続ける一方で、実際の computer-use セッションでは
 * スクリーンショット復元機能全体が何もしない状態になっていた。
 */
function imagePartsInContentReverse(content: Content): Part[] {
  const result: Part[] = [];
  const parts = content.parts ?? [];
  for (let j = parts.length - 1; j >= 0; j--) {
    const part = parts[j];
    if (part.inlineData?.mimeType?.startsWith('image/')) {
      result.push(part);
      continue;
    }
    const nested = getFunctionResponseParts(part);
    if (nested) {
      for (let k = nested.length - 1; k >= 0; k--) {
        const inner = nested[k];
        if (inner.inlineData?.mimeType?.startsWith('image/')) {
          result.push(inner);
        }
      }
    }
  }
  return result;
}

/**
 * Walk the history newest-first, collect up to `maxImages` image parts
 * (top-level user-pasted images AND tool-returned images nested in
 * `functionResponse.parts`), and pair each with the preceding
 * model+functionCall (if any) as source-tool metadata.
 *
 * Returns oldest-first so callers can compose a chronological strip
 * (last user-visible state ends up at the bottom of the attachment).
 *
 * 日本語
 * 履歴を新しい順にたどって最大 `maxImages` 件の画像 part（直下のユーザー貼り付け画像と、
 * `functionResponse.parts` に入れ子のツール返却画像の両方）を集め、それぞれを直前の
 * model+functionCall（あれば）と出所ツールのメタデータとして対応付ける。
 *
 * 古い順で返すので、呼び出し側は時系列の並びを組み立てられる（ユーザーに見えていた最後の状態が
 * 添付の一番下に来る）。
 * 【補足】`outer:` はラベル付き文で、`break outer` で内側ループから外側ループまで一気に抜ける
 * （Java のラベル付き break と同じ）。unshift は配列の先頭に追加するので、新しい順に走査しつつ
 * 古い順の配列が出来上がる。
 */
export function extractRecentImages(
  history: Content[],
  maxImages: number,
): ExtractedImage[] {
  if (maxImages <= 0) return [];

  const collected: ExtractedImage[] = [];

  outer: for (let i = history.length - 1; i >= 0; i--) {
    const content = history[i];
    const imageParts = imagePartsInContentReverse(content);
    if (imageParts.length === 0) continue;

    // Attribute via the most recent model+functionCall sitting at i-1
    // (the typical (model+fc, user+fr) pair shape). Shared across every
    // image in this turn — for parallel tool calls this attributes all
    // images to the first call, an accepted simplification.
    // i-1 にある直近の model+functionCall に帰属させる（典型的な (model+fc, user+fr) の組の形）。
    // このターンのすべての画像で共有する ― 並列ツール呼び出しではすべての画像が最初の呼び出しに
    // 帰属するが、これは許容した単純化である。
    let sourceToolName: string | undefined;
    let sourceToolArgs: Record<string, unknown> | undefined;
    const prev = history[i - 1];
    if (prev?.role === 'model') {
      const fc = prev.parts?.find((p) => p.functionCall)?.functionCall;
      if (fc) {
        sourceToolName = fc.name ?? undefined;
        sourceToolArgs =
          (fc.args as Record<string, unknown> | undefined) ?? undefined;
      }
    }

    for (const part of imageParts) {
      collected.unshift({ part, turnIndex: i, sourceToolName, sourceToolArgs });
      if (collected.length >= maxImages) break outer;
    }
  }

  return collected;
}

/**
 * Count images RETURNED BY TOOLS across the whole history — inlineData
 * image parts nested inside `functionResponse.parts`. User-pasted
 * top-level images are intentionally excluded: this drives the
 * tool screenshot-overflow auto-compact trigger, whose concern
 * is screenshot accumulation from tool results, not occasional pastes.
 *
 * 日本語
 * 履歴全体で「ツールが返した」画像 ― `functionResponse.parts` に入れ子になった inlineData の
 * 画像 part ― を数える。ユーザーが貼り付けた直下の画像は意図的に除外する: これはツールの
 * スクリーンショット溢れによる自動圧縮トリガーを駆動するもので、その関心はツール結果からの
 * スクリーンショットの蓄積であり、たまの貼り付けではないため。
 * 【補足】chatCompressionService.ts の自動圧縮判定から呼ばれる。
 */
export function countToolResponseImages(history: Content[]): number {
  let count = 0;
  for (const content of history) {
    for (const part of content.parts ?? []) {
      const nested = getFunctionResponseParts(part);
      if (!nested) continue;
      for (const inner of nested) {
        if (inner.inlineData?.mimeType?.startsWith('image/')) count++;
      }
    }
  }
  return count;
}

// 【補足】ファイル読み込み結果の判別可能なユニオン型（discriminated union）。kind の値で
// どの形かが決まり、`if (r.kind === 'embed')` の後では r.content に安全にアクセスできる
// （Java の sealed interface + パターンマッチに近い）。
//   embed: 全文を埋め込む / reference: 大きいのでパスのみ / missing: 無い・読めない / binary: バイナリ
export type FileEmbedResult =
  | { kind: 'embed'; content: string }
  | { kind: 'reference' }
  | { kind: 'missing' }
  | { kind: 'binary' };

// 【補足】バイナリ判定: 先頭 512 バイトのうち非表示文字が 30% を超えたらバイナリとみなす。
const BINARY_DETECT_SAMPLE = 512;
const BINARY_NONPRINTABLE_THRESHOLD = 0.3;

/**
 * Read a file from disk and decide whether to embed its full content
 * (small files, ≤ maxTokens × CHARS_PER_TOKEN) or only return a path
 * reference (large files; the agent must call read_file to view them).
 *
 * Returns 'missing' if the file no longer exists (deleted between when
 * it was last touched and compaction time), 'binary' if it appears to
 * contain non-text data.
 *
 * 日本語
 * ファイルをディスクから読み、全文を埋め込むか（小さいファイル、maxTokens × CHARS_PER_TOKEN 以下）、
 * パス参照だけを返すか（大きいファイル。エージェントは read_file で見る必要がある）を決める。
 *
 * ファイルがもう存在しない（最後に触れてから圧縮までの間に削除された）場合は 'missing'、
 * テキスト以外のデータを含むように見える場合は 'binary' を返す。
 */
export async function readFileSizeAdaptive(
  filePath: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<FileEmbedResult> {
  // Honor abort BEFORE issuing the I/O so a cancelled compaction does not
  // even start the read (per Finding 5).
  // I/O を発行する「前に」中断を確認し、キャンセルされた圧縮では読み込みを始めすらしないようにする
  // （Finding 5 に基づく）。
  if (signal?.aborted) return { kind: 'missing' };

  const maxChars = maxTokens * CHARS_PER_TOKEN;
  // Byte-size pre-check: avoid loading a multi-GB file into a Buffer just to
  // discover it's too large — that would exhaust the V8 heap mid-compaction,
  // exactly when we're trying to REDUCE memory. UTF-8 is at most 4 bytes per
  // char, so any file whose byte size exceeds maxChars*4 cannot fit within
  // maxChars chars; short-circuit it to a reference without reading it.
  // バイトサイズの事前チェック: 大きすぎると分かるだけのために数 GB のファイルを Buffer に
  // 読み込むのを避ける ― それをするとメモリを「減らそう」としている圧縮の最中に V8 ヒープを
  // 使い果たしてしまう。UTF-8 は 1 文字最大 4 バイトなので、バイトサイズが maxChars*4 を超える
  // ファイルは maxChars 文字に収まりえない。読まずに参照扱いで打ち切る。
  try {
    const { size } = await stat(filePath);
    if (size > maxChars * 4) return { kind: 'reference' };
  } catch {
    // ENOENT / permission / etc. — treat as missing, same as the read path.
    // ENOENT（存在しない）/ 権限 / その他 ― 読み込み経路と同じく missing として扱う。
    return { kind: 'missing' };
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(filePath, { signal });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'missing' };
    }
    if ((err as { name?: string }).name === 'AbortError') {
      return { kind: 'missing' };
    }
    // Permission errors, IO errors, etc. — treat as missing for the
    // purpose of compaction. The agent can still retry via read_file
    // and get a real error there if it's load-bearing.
    // 権限エラーや I/O エラーなど ― 圧縮の目的上は missing として扱う。重要な場合は
    // エージェントが read_file で再試行すれば、そこで本当のエラーを得られる。
    return { kind: 'missing' };
  }

  // Binary detection on first BINARY_DETECT_SAMPLE bytes. Counts
  // bytes outside printable ASCII + common whitespace as suspicious.
  // 先頭 BINARY_DETECT_SAMPLE バイトでバイナリ判定を行う。表示可能な ASCII と
  // 一般的な空白文字以外のバイトを疑わしいものとして数える。
  const sample = buffer.subarray(
    0,
    Math.min(buffer.length, BINARY_DETECT_SAMPLE),
  );
  let nonPrintable = 0;
  for (const byte of sample) {
    const printable =
      (byte >= 0x20 && byte <= 0x7e) || // ASCII printable （表示可能な ASCII）
      byte === 0x09 || // tab （タブ）
      byte === 0x0a || // LF （改行）
      byte === 0x0d || // CR （復帰）
      byte >= 0x80; // utf-8 continuation bytes — treat as printable （UTF-8 のマルチバイト部分 ― 表示可能として扱う）
    if (!printable) nonPrintable++;
  }
  if (
    sample.length > 0 &&
    nonPrintable / sample.length > BINARY_NONPRINTABLE_THRESHOLD
  ) {
    return { kind: 'binary' };
  }

  // Decode once and compare against the cap by character length, not
  // byte length. A 3-byte UTF-8 character (e.g. Chinese) would otherwise
  // be triple-counted against the budget. The decoded value is reused
  // for the embed branch so this costs nothing extra.
  // 一度だけデコードし、上限とはバイト長ではなく文字数で比較する。そうしないと 3 バイトの
  // UTF-8 文字（例: 中国語）が予算に対して 3 重に数えられてしまう。デコード結果は埋め込み分岐で
  // 再利用するので追加コストは無い。
  const decoded = buffer.toString('utf-8');
  if (decoded.length > maxChars) {
    return { kind: 'reference' };
  }

  return { kind: 'embed', content: decoded };
}

/**
 * Compose the file-restoration section of a post-compact history. Reads
 * each file from disk, classifies as embed/reference/missing/binary, and
 * produces:
 *  - One reference block listing all large files (path only), if any.
 *  - One embed block per small file with full content.
 *  - Nothing for missing/binary files.
 *
 * Total embedded chars are capped at POST_COMPACT_TOKEN_BUDGET ×
 * CHARS_PER_TOKEN. Files that would push over the budget are downgraded
 * to references.
 *
 * 日本語
 * 圧縮後履歴のファイル復元セクションを組み立てる。各ファイルをディスクから読み、
 * embed/reference/missing/binary に分類して、次を生成する:
 *  - 大きいファイルをすべて列挙した参照ブロック 1 つ（パスのみ）。該当があれば。
 *  - 小さいファイルごとに全文を入れた埋め込みブロック 1 つずつ。
 *  - missing/binary のファイルについては何も出さない。
 *
 * 埋め込む文字数の合計は POST_COMPACT_TOKEN_BUDGET × CHARS_PER_TOKEN が上限。
 * 予算を超えてしまうファイルは参照に格下げされる。
 * 【補足】ファイルは 1 つずつ順番に await して読む（並列にしない）。各ファイルの前に中断シグナルを
 * 確認し、予算は渡された順（新しい順）に消費される。並列にしないのは、予算判定を読み込み順に
 * 依存させるためと考えられる【推測】。
 */
export async function buildFileRestorationBlocks(
  filePaths: string[],
  signal?: AbortSignal,
): Promise<Content[]> {
  const references: string[] = [];
  const embeds: Array<{ path: string; content: string }> = [];

  let usedChars = 0;
  const budgetChars = POST_COMPACT_TOKEN_BUDGET * CHARS_PER_TOKEN;

  for (const filePath of filePaths) {
    if (signal?.aborted) break;
    const result = await readFileSizeAdaptive(
      filePath,
      POST_COMPACT_MAX_TOKENS_PER_FILE,
      signal,
    );
    if (result.kind === 'missing' || result.kind === 'binary') continue;
    if (result.kind === 'reference') {
      references.push(filePath);
      continue;
    }
    // embed — check global budget; downgrade to reference if over.
    // embed の場合 ― 全体予算を確認し、超えるなら参照に格下げする。
    if (usedChars + result.content.length > budgetChars) {
      references.push(filePath);
      continue;
    }
    embeds.push({ path: filePath, content: result.content });
    usedChars += result.content.length;
  }

  const blocks: Content[] = [];

  if (references.length > 0) {
    const lines = [
      'The following files were recently accessed before context was compacted. They are listed as reference only because they are large. Use `read_file` to view current content for any file you need:',
      '',
      ...references.map((p) => `- ${sanitizePathForDisplay(p)}`),
    ];
    blocks.push({
      role: 'user',
      parts: [{ text: lines.join('\n') }],
    });
  }

  for (const { path, content } of embeds) {
    // CommonMark-safe fence: use a backtick run that is one longer than
    // the longest run already in the content. Markdown/CLAUDE.md/README
    // files frequently contain ``` themselves; a fixed 3-backtick fence
    // closes prematurely and leaks the remainder as unfenced text.
    // CommonMark で安全なフェンス: 中身に既にある最長の連続より 1 つ長いバッククォート列を使う。
    // Markdown/CLAUDE.md/README のファイル自体が ``` を含むことはよくあり、固定の 3 連フェンスだと
    // 途中で閉じてしまい、残りがフェンス外のテキストとして漏れ出す。
    const fence = '`'.repeat(longestBacktickRun(content) + 1);
    const safeFence = fence.length >= 3 ? fence : '```';
    blocks.push({
      role: 'user',
      parts: [
        {
          text:
            `Recently accessed file (full current content embedded):\n\n` +
            `## ${sanitizePathForDisplay(path)}\n\n` +
            safeFence +
            '\n' +
            content +
            '\n' +
            safeFence,
        },
      ],
    });
  }

  return blocks;
}

/**
 * Compose the image-restoration block: a single user Content whose first
 * part is a text header listing each image's source (turn index + tool
 * call + args), followed by the inlineData parts in chronological order.
 *
 * Returns null if there are no images so callers can skip it cleanly.
 *
 * 日本語
 * 画像復元ブロックを組み立てる: 1 つの user Content で、最初の part は各画像の出所
 * （ターン番号 + ツール呼び出し + 引数）を列挙したテキストの見出し、続いて inlineData の part を
 * 時系列順に並べる。
 *
 * 画像が無ければ null を返すので、呼び出し側はすっきりスキップできる。
 */
export function buildImageRestorationBlock(
  images: ExtractedImage[],
): Content | null {
  if (images.length === 0) return null;

  const lines = [
    'Recent visual snapshots preserved from before context was compacted (most recent last). Each image corresponds to a tool result or user-pasted image earlier in the conversation:',
    '',
  ];
  for (const img of images) {
    if (img.sourceToolName) {
      const argsStr = JSON.stringify(img.sourceToolArgs ?? {});
      lines.push(
        `- turn ${img.turnIndex}: ${img.sourceToolName} args=${argsStr}`,
      );
    } else {
      lines.push(`- turn ${img.turnIndex}: user-provided image`);
    }
  }

  return {
    role: 'user',
    parts: [{ text: lines.join('\n') }, ...images.map((img) => img.part)],
  };
}

/**
 * Assemble the complete post-compact history from the pre-compact
 * `history` and the summary text the side-query model produced.
 *
 * Output ordering:
 *   1. Summary as a user message (the side-query output)
 *   2. Synthetic model ack ("Got it. Thanks for the additional context.")
 *   3. File reference block (path-only list of large files), if any
 *   4. Per-embedded-file user message with full content
 *   5. Image restoration block, if any
 *
 * The ack message keeps role alternation correct: the next API call will
 * naturally append the model's continuation response.
 *
 * 日本語
 * 圧縮前の `history` と、サイドクエリのモデルが生成した要約テキストから、圧縮後の完全な履歴を
 * 組み立てる。
 *
 * 出力の順序:
 *   1. user メッセージとしての要約（サイドクエリの出力）
 *   2. 合成した model の了解応答（"Got it. Thanks for the additional context."）
 *   3. ファイル参照ブロック（大きいファイルのパスのみの一覧）。あれば。
 *   4. 埋め込むファイルごとの、全文入り user メッセージ
 *   5. 画像復元ブロック。あれば。
 *
 * 了解応答のメッセージはロールの交互性を正しく保つ: 次の API 呼び出しでは自然に
 * モデルの続きの応答が追加される。
 *
 * 【注意: 実装との差異】この JSDoc は composePostCompactHistory() の説明だが、実際には
 * stripAnalysisBlock() の直前（別の JSDoc 2 つと連続した位置）に置かれており、どの宣言にも
 * 紐づいていない。また実装では 3〜5 は 1 つの user Content にまとめられ（その先頭に
 * プランモード/バックグラウンドタスクのリマインダーが入る）、了解応答の文面も末尾が "!" である。
 */
/**
 * Strip the model's drafting scratchpad before the summary becomes the new
 * post-compact context. The compression prompt instructs the summary model
 * to wrap its chain-of-thought reasoning in an `<analysis>...</analysis>`
 * block, which is purely for the model's own benefit; keeping it in history
 * wastes tokens and degrades signal-to-noise for the resuming agent.
 *
 * Defensive design: if the strip removes everything (model produced ONLY an
 * analysis block with no summary content), fall back to the raw summary so
 * the caller sees something rather than an empty string — the inflation
 * guard upstream will still NOOP this round, but we don't want to silently
 * lose the entire model response.
 *
 * 日本語
 * 要約が圧縮後の新しいコンテキストになる前に、モデルの下書き用メモ（scratchpad）を取り除く。
 * 圧縮プロンプトは要約モデルに、思考過程（chain-of-thought）を `<analysis>...</analysis>`
 * ブロックで囲むよう指示している。これはモデル自身のためだけのものであり、履歴に残すと
 * トークンを浪費し、再開するエージェントにとっての情報の S/N 比を下げる。
 *
 * 防御的な設計: 除去ですべてが消えた（モデルが要約本文の無い analysis ブロック「だけ」を
 * 出力した）場合は、生の要約にフォールバックして、呼び出し側が空文字列ではなく何かを
 * 受け取れるようにする ― 上流の肥大化ガードはこの回を NOOP にするが、モデルの応答全体を
 * 黙って失いたくはない。
 *
 * 【注意: 実装との差異】この JSDoc は postProcessSummary() の説明と思われるが、
 * stripAnalysisBlock() の直前に置かれている。また現在の postProcessSummary() は生の要約に
 * フォールバックせず、空になった場合は '[Summary unavailable]' を使う。
 */
/**
 * Strip `<analysis>...</analysis>` chain-of-thought blocks from raw
 * summary text. Exposed separately from `postProcessSummary` so the
 * PostCompact hook event can receive the same stripped text that
 * enters history — without the resume trailer, which is wrapper
 * decoration meant for the next agent turn only (Finding 8a).
 *
 * NOTE on the regex:
 *  - `[\s\S]*?` (non-greedy) handles newlines inside the block AND
 *    stops at the first `</analysis>` — so multiple non-overlapping
 *    blocks each get stripped via the `/g` flag.
 *  - It matches the exact tag `<analysis>` only. If the prompt ever
 *    evolves to use attributes (e.g. `<analysis type="...">`) or
 *    nested `<analysis>` tags, this pattern will leak content. The
 *    compression prompt is under our control, so we keep the pattern
 *    strict rather than over-engineering.
 *  - The unclosed-tag fallback (`<analysis>[\s\S]*$`) catches the case
 *    where the model started an `<analysis>` block and ran out of
 *    output tokens before closing it. Without this, the closed-tag
 *    regex above misses and the entire scratchpad leaks into history
 *    via the fallback path in `postProcessSummary`.
 *
 * 日本語
 * 生の要約テキストから `<analysis>...</analysis>` の思考過程ブロックを取り除く。
 * `postProcessSummary` とは別に公開しているのは、PostCompact フックイベントが履歴に入るのと
 * 同じ除去済みテキストを受け取れるようにするため ― ただし再開用トレーラー（次のエージェントの
 * ターン専用の包装）は含まない（Finding 8a）。
 *
 * 正規表現についての注意:
 *  - `[\s\S]*?`（非貪欲）はブロック内の改行を扱い、かつ最初の `</analysis>` で止まる ―
 *    そのため重ならない複数のブロックは `/g` フラグによりそれぞれ除去される。
 *  - 厳密に `<analysis>` タグだけにマッチする。将来プロンプトが属性付き（例:
 *    `<analysis type="...">`）や入れ子の `<analysis>` タグを使うようになると、このパターンでは
 *    中身が漏れる。圧縮プロンプトは自分たちの管理下にあるので、過剰設計せず厳密なパターンにしている。
 *  - 閉じていないタグ用のフォールバック（`<analysis>[\s\S]*$`）は、モデルが `<analysis>`
 *    ブロックを開始したまま閉じる前に出力トークンを使い切った場合を捕まえる。これが無いと
 *    上の閉じタグ用の正規表現が外れ、`postProcessSummary` のフォールバック経路を通じて
 *    下書き全体が履歴に漏れてしまう。
 */
export function stripAnalysisBlock(rawSummary: string): string {
  // First pass: strip well-formed `<analysis>...</analysis>` blocks
  // (handles multiple via `/g`, newlines via `[\s\S]`).
  // 1 回目: 正しい形の `<analysis>...</analysis>` ブロックを除去する
  // （`/g` で複数に、`[\s\S]` で改行に対応）。
  let result = rawSummary.replace(/<analysis>[\s\S]*?<\/analysis>\s*/g, '');
  // Second pass: strip any remaining unclosed `<analysis>` tag (the
  // model ran out of output tokens before closing). Uses an
  // end-of-string anchor since there's no closing tag to stop at.
  // 2 回目: 残っている閉じていない `<analysis>` タグを除去する（モデルが閉じる前に出力トークンを
  // 使い切った場合）。止まるべき閉じタグが無いので文字列末尾のアンカーを使う。
  result = result.replace(/<analysis>[\s\S]*$/g, '');
  return result.trim();
}

// 【補足】要約テキストを履歴に入れる最終形に整える: analysis ブロックと既存の
// トランスクリプトのヒントを取り除き、本文 + （あれば）新しいトランスクリプトのヒント +
// 再開用トレーラー（RESUME_TRAILER）を空行区切りで連結する。
// `.filter(Boolean)` は undefined や空文字列の要素を除外する慣用句。
export function postProcessSummary(
  rawSummary: string,
  transcriptHint?: string,
): string {
  const stripped = stripCompactionTranscriptHint(
    stripAnalysisBlock(rawSummary),
  ).trim();
  // Defensive sentinel only. Callers gate on `isSummaryEmpty`, which now
  // checks the STRIPPED summary — so a response that strips to nothing is
  // treated as an empty summary upstream (COMPRESSION_FAILED_EMPTY_SUMMARY)
  // and never reaches here. The inflation guard does NOT catch this case
  // (a tiny `[Summary unavailable]` is smaller than the original, so the
  // guard wouldn't fire) — the upstream emptiness check is what prevents it.
  // 防御的な番兵値にすぎない。呼び出し側は `isSummaryEmpty` で判定しており、それは現在「除去後の」
  // 要約を確認する ― そのため除去すると空になる応答は上流で空の要約
  // （COMPRESSION_FAILED_EMPTY_SUMMARY）として扱われ、ここには到達しない。肥大化ガードは
  // このケースを捕まえない（小さな `[Summary unavailable]` は元より小さいのでガードは発火しない）
  // ― これを防いでいるのは上流の空判定である。
  const body = stripped.length > 0 ? stripped : '[Summary unavailable]';
  return [body, transcriptHint, RESUME_TRAILER].filter(Boolean).join('\n\n');
}

/**
 * Minimal projection of a background subagent task carried into post-compact
 * attachments. Decoupled from the registry's `AgentTask` so the attachment
 * layer does not import the registry types and so tests can build cases
 * inline.
 *
 * 日本語
 * 圧縮後の添付に持ち込む、バックグラウンドのサブエージェントタスクの最小限の射影（projection）。
 * レジストリの `AgentTask` から切り離しているのは、添付の層がレジストリの型を import しないで
 * 済むようにするためと、テストでケースをその場で組み立てられるようにするため。
 */
export interface SubagentSnapshot {
  id: string;
  description: string;
  status: 'running' | 'paused';
  /** ms epoch when the task was registered. Used for stable ordering. （タスクが登録された時刻（エポックからのミリ秒）。安定した並び順のために使う。） */
  startTime: number;
}

// 【補足】composePostCompactHistory() のオプション。chatCompressionService.ts が設定値や
// 現在の承認モード・バックグラウンドタスクの状態から組み立てて渡す。
export interface ComposePostCompactOptions {
  // 【補足】要約の後ろに付ける、圧縮前のトランスクリプトの場所を示すヒント文（compaction-transcript-hint.ts）。
  transcriptHint?: string;
  /**
   * Workspace root. When set, file paths from history that resolve
   * outside this root are silently skipped (Finding 4). Without this,
   * an adversarial model that issued `read_file('/etc/passwd')` —
   * even one denied by the permission system — would have its path
   * extracted and re-read off disk into the next prompt.
   *
   * 日本語
   * ワークスペースのルート。設定されている場合、履歴中のファイルパスのうちこのルートの外に
   * 解決されるものは黙ってスキップされる（Finding 4）。これが無いと、`read_file('/etc/passwd')` を
   * 発行した悪意あるモデル ― 権限システムに拒否された場合でさえ ― のパスが抽出され、
   * ディスクから再読み込みされて次のプロンプトに入ってしまう。
   */
  workspaceRoot?: string;
  /**
   * Cancels in-progress file reads (Finding 5). Propagated to
   * `buildFileRestorationBlocks` → `readFileSizeAdaptive` →
   * `readFile(path, { signal })`.
   *
   * 日本語
   * 進行中のファイル読み込みをキャンセルする（Finding 5）。`buildFileRestorationBlocks` →
   * `readFileSizeAdaptive` → `readFile(path, { signal })` へと伝播される。
   */
  signal?: AbortSignal;
  /**
   * Max recent files to restore. Defaults to
   * `POST_COMPACT_MAX_FILES_TO_RESTORE`. Configurable via
   * `chatCompression.maxRecentFilesToRetain` (env
   * `QWEN_COMPACT_MAX_RECENT_FILES`).
   *
   * 日本語
   * 復元する直近ファイルの最大数。既定は `POST_COMPACT_MAX_FILES_TO_RESTORE`。
   * `chatCompression.maxRecentFilesToRetain`（環境変数 `QWEN_COMPACT_MAX_RECENT_FILES`）で設定可能。
   */
  maxFiles?: number;
  /**
   * Max recent images to restore. Defaults to
   * `POST_COMPACT_MAX_IMAGES_TO_RESTORE`. Configurable via
   * `chatCompression.maxRecentImagesToRetain` (env
   * `QWEN_COMPACT_MAX_RECENT_IMAGES`).
   *
   * 日本語
   * 復元する直近画像の最大数。既定は `POST_COMPACT_MAX_IMAGES_TO_RESTORE`。
   * `chatCompression.maxRecentImagesToRetain`（環境変数 `QWEN_COMPACT_MAX_RECENT_IMAGES`）で設定可能。
   */
  maxImages?: number;
  /**
   * When `true`, prepend a `<plan-mode-active>` reminder block before the
   * file/image attachments so the post-compact agent does not forget that
   * destructive tools remain gated. Sourced from `config.getApprovalMode()
   * === ApprovalMode.PLAN` at the call site. The summary itself may
   * mention plan mode but cannot be trusted to — the reminder is a
   * structural guarantee.
   *
   * 日本語
   * `true` のとき、ファイル/画像の添付の前に `<plan-mode-active>` リマインダーブロックを置き、
   * 圧縮後のエージェントが破壊的なツールが引き続き制限されていることを忘れないようにする。
   * 呼び出し箇所で `config.getApprovalMode() === ApprovalMode.PLAN` から設定される。
   * 要約自体がプランモードに触れることもあるが、それを当てにはできない ― リマインダーは
   * 構造的な保証である。
   */
  planModeActive?: boolean;
  /**
   * Snapshot of background subagent tasks (running or paused) at
   * compaction time. Rendered as a `<background-tasks>` reminder block.
   * Empty array or `undefined` renders no block. Terminal-state tasks
   * (completed/failed/cancelled) should already be filtered out by the
   * caller — they have already emitted their notification XML and need
   * no reminder.
   *
   * 日本語
   * 圧縮時点でのバックグラウンドのサブエージェントタスク（running または paused）のスナップショット。
   * `<background-tasks>` リマインダーブロックとして描画される。空配列や `undefined` なら
   * ブロックは出さない。終端状態のタスク（completed/failed/cancelled）は呼び出し側で既に
   * 除外しておくべき ― それらは既に通知 XML を発行済みで、リマインダーは不要である。
   */
  runningSubagents?: SubagentSnapshot[];
}

/**
 * Trailing `model+functionCall` content from the pre-compact history,
 * to be preserved in the post-compact output so a pending
 * `functionResponse` (sitting in `sendMessageStream`'s
 * `pendingUserMessage` waiting to be pushed) has a matching call
 * (Finding 3). Returns `undefined` if the last history entry is not
 * a model turn with a functionCall part.
 *
 * 日本語
 * 圧縮前の履歴の末尾にある `model+functionCall` の Content。圧縮後の出力にも保持し、
 * 保留中の `functionResponse`（`sendMessageStream` の `pendingUserMessage` で追加待ちのもの）が
 * 対応する呼び出しを持てるようにする（Finding 3）。履歴の最後のエントリが functionCall の part を
 * 持つ model ターンでなければ `undefined` を返す。
 * 【補足】functionCall と functionResponse は必ず対になっていないと、多くの LLM API が
 * リクエストを拒否する。ツール実行中に圧縮が走った場合への対策。
 */
function trailingFunctionCallContent(history: Content[]): Content | undefined {
  const last = history[history.length - 1];
  if (!last || last.role !== 'model') return undefined;
  if (!last.parts?.some((p) => !!p.functionCall)) return undefined;
  return last;
}

/**
 * Resolve and validate a file path against an optional workspace
 * root. Returns `true` if the file path lies under `workspaceRoot`
 * (or if no root was supplied — caller chose not to enforce). Used
 * to skip out-of-workspace paths that a model emitted via a denied
 * tool call (Finding 4).
 *
 * 日本語
 * ファイルパスを、任意のワークスペースルートに対して解決・検証する。ファイルパスが
 * `workspaceRoot` 配下にある場合（またはルートが渡されなかった場合 ― 呼び出し側が強制しないことを
 * 選んだ）に `true` を返す。拒否されたツール呼び出しでモデルが出力したワークスペース外のパスを
 * スキップするために使う（Finding 4）。
 */
function isInsideWorkspace(filePath: string, workspaceRoot?: string): boolean {
  if (!workspaceRoot) return true;
  // Resolve symlinks (not just lexical normalization) so a symlink that
  // lives INSIDE the workspace but points OUTSIDE — e.g.
  // `workspace/.env -> ~/.ssh/id_rsa` — cannot smuggle a sensitive file
  // past the boundary and into the post-compact history sent to the
  // provider. Mirrors WorkspaceContext.isPathWithinWorkspace's realpath
  // handling.
  // （字句上の正規化だけでなく）シンボリックリンクを解決し、ワークスペース「内」にあるが「外」を
  // 指すリンク ― 例: `workspace/.env -> ~/.ssh/id_rsa` ― が機密ファイルを境界の内側へ
  // 密輸し、プロバイダーへ送られる圧縮後の履歴に入り込めないようにする。
  // WorkspaceContext.isPathWithinWorkspace の realpath の扱いと同じ。
  const resolvedFile = safeRealpath(filePath);
  const resolvedRoot = safeRealpath(workspaceRoot);
  // Append a trailing separator so a sibling path that shares a prefix
  // (e.g. workspace=/foo/bar, file=/foo/bar2/x.ts) is correctly
  // classified as outside.
  // 末尾に区切り文字を付けることで、接頭辞を共有する兄弟パス（例: workspace=/foo/bar,
  // file=/foo/bar2/x.ts）を正しく外側と判定する。
  const rootWithSep = resolvedRoot.endsWith(pathSep)
    ? resolvedRoot
    : resolvedRoot + pathSep;
  return resolvedFile === resolvedRoot || resolvedFile.startsWith(rootWithSep);
}

/**
 * realpathSync that falls back to lexical resolution when the path does
 * not exist (realpathSync throws ENOENT). A non-existent path can't leak
 * content anyway — readFileSizeAdaptive returns 'missing' for it — so the
 * lexical fallback only affects the boundary classification, not safety.
 *
 * 日本語
 * パスが存在しない（realpathSync が ENOENT を投げる）場合は字句的な解決にフォールバックする
 * realpathSync。存在しないパスはどのみち内容を漏らせない ― readFileSizeAdaptive がそれに対して
 * 'missing' を返す ― ので、字句的フォールバックが影響するのは境界の分類だけで、安全性ではない。
 */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolvePath(p);
  }
}

// Tool names are pulled from the `ToolNames` constant source rather than
// retyped, so a future rename updates this reminder automatically instead of
// leaving stale guidance. Keep the list small (the most common modification
// tools) — an exhaustive enumeration would drift faster than it helps.
//
// 日本語
// ツール名は書き直さずに `ToolNames` 定数から取り込むので、将来の改名時にこのリマインダーも
// 自動で更新され、古い案内が残ることはない。一覧は小さく保つ（最も一般的な変更系ツールのみ）
// ― 網羅的に列挙すると、役に立つより早く実態とずれていく。
const PLAN_MODE_REMINDER_TEXT =
  '<plan-mode-active>\n' +
  'You are currently in PLAN mode. You may research, read files, and ' +
  'propose plans, but you may not execute modification tools (' +
  `${ToolNames.WRITE_FILE}, ${ToolNames.EDIT}, ${ToolNames.SHELL}, etc.) ` +
  'until the user exits plan mode. The summary above may not reflect this ' +
  'constraint — honor plan mode regardless.\n' +
  '</plan-mode-active>';

/** Cap per-task description text in the snapshot block. Prevents a
 *  pathologically long subagent description from inflating the post-compact
 *  history. 200 chars keeps the snapshot useful as a pointer without making
 *  it a full progress log.
 *  （スナップショットブロック内のタスクごとの説明文の上限。異常に長いサブエージェントの説明で
 *  圧縮後の履歴が膨らむのを防ぐ。200 文字あれば、完全な進捗ログにはせずに目印として役立つ。） */
const MAX_SUBAGENT_DESC_CHARS = 200;

/** Cap on the number of subagent rows the snapshot lists. Defends against
 *  pathological sessions with hundreds of backgrounded agents that never
 *  completed — without this, a malformed registry could produce a multi-KB
 *  attachment block that consumes the post-compact prompt budget. Newest
 *  agents (highest startTime) are kept; older ones are dropped with a
 *  trailing "and N more" line so the model knows the snapshot is partial.
 *  （スナップショットに列挙するサブエージェントの行数の上限。完了しないまま何百もの
 *  バックグラウンドエージェントがある異常なセッションへの防御 ― これが無いと、壊れたレジストリが
 *  数 KB の添付ブロックを生成して圧縮後のプロンプト予算を食いつぶしかねない。最新のエージェント
 *  （startTime が最大）を残し、古いものは末尾の「ほか N 件」の行を付けて落とすので、モデルは
 *  スナップショットが一部だけだと分かる。） */
const MAX_SUBAGENT_SNAPSHOT_COUNT = 30;

function buildPlanModeReminderPart(): Part {
  return { text: PLAN_MODE_REMINDER_TEXT };
}

/**
 * Collapse interior whitespace (newlines, tabs, carriage returns) to single
 * spaces before the description goes into a single bullet line. A raw `\n`
 * inside `s.description` would otherwise split the bullet across multiple
 * lines, producing "- [running] id: line1\nline2\n- [running] next: …"
 * which the model reads as a malformed list (and could even read `line2`
 * as a sibling row). Mirrors `sanitizePathForDisplay` further up in this
 * file.
 *
 * 日本語
 * 説明文を 1 行の箇条書きに入れる前に、内部の空白文字（改行・タブ・復帰）を単一の空白に潰す。
 * `s.description` に生の `\n` があると箇条書きが複数行に分かれ、
 * "- [running] id: line1\nline2\n- [running] next: …" となり、モデルはそれを壊れたリストとして
 * 読む（`line2` を兄弟の行と読むことさえある）。このファイルの上の方にある
 * `sanitizePathForDisplay` と同じ考え方。
 */
function flattenWhitespaceForBullet(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ');
}

// 【補足】バックグラウンドタスク一覧を `<background-tasks>` で囲んだテキスト part を作る。
// 古い順に並べ、上限を超えたら新しい方を残す。
function buildSubagentSnapshotPart(snaps: SubagentSnapshot[]): Part | null {
  if (snaps.length === 0) return null;
  const sorted = [...snaps].sort((a, b) => a.startTime - b.startTime);
  // Keep the NEWEST rows (highest startTime). When over the cap, the model
  // is most likely interacting with recent tasks; older long-runners are
  // surfaced via the trailing summary line so nothing silently disappears.
  // 「最新の」行（startTime が最大）を残す。上限を超えた場合、モデルがやり取りしているのは
  // 最近のタスクである可能性が高い。長く動いている古いタスクは末尾の要約行で示すので、
  // 何も黙って消えることはない。
  const overflow = Math.max(0, sorted.length - MAX_SUBAGENT_SNAPSHOT_COUNT);
  const shown = overflow > 0 ? sorted.slice(overflow) : sorted;
  const lines = shown.map((s) => {
    // Order: flatten whitespace FIRST, then truncate. Otherwise a 200-char
    // slice that lands inside a `\n` keeps the newline in the bullet.
    // 順序: 先に空白を潰し、その後に切り詰める。逆にすると、200 文字の切り出しが `\n` を
    // 含む位置で終わった場合に箇条書きに改行が残ってしまう。
    const flattened = flattenWhitespaceForBullet(s.description);
    const truncated =
      flattened.length > MAX_SUBAGENT_DESC_CHARS
        ? flattened.slice(0, MAX_SUBAGENT_DESC_CHARS) + '…'
        : flattened;
    // Escape EVERY interpolated field (id and status as well as the
    // description) with the shared 5-char escaper. Subagent ids derive from
    // a user-configurable `subagentConfig.name`, so a `<`/`&` there could
    // otherwise close the `<background-tasks>` wrapper or forge sibling
    // markup the model would treat as trusted metadata.
    // 埋め込むフィールドは「すべて」（説明文だけでなく id と status も）共通の 5 文字エスケープ関数で
    // エスケープする。サブエージェントの id はユーザーが設定できる `subagentConfig.name` から
    // 作られるので、そこに `<`/`&` があると `<background-tasks>` の外枠を閉じたり、モデルが
    // 信頼できるメタデータとして扱う兄弟のマークアップを偽造したりできてしまう。
    return `- [${escapeXml(s.status)}] ${escapeXml(s.id)}: ${escapeXml(truncated)}`;
  });
  if (overflow > 0) {
    lines.push(
      `- (… and ${overflow} older task${overflow === 1 ? '' : 's'} not shown)`,
    );
  }
  return {
    text:
      '<background-tasks>\n' +
      'The following background subagent tasks were active at compaction. ' +
      'The summary above does not include their per-task state. Use ' +
      '`task_stop` / `send_message` to interact; do not assume they ' +
      'completed.\n' +
      lines.join('\n') +
      '\n</background-tasks>',
  };
}

/**
 * Build the mid-session state-reminder parts (plan-mode banner + background
 * subagent snapshot) that lead the post-compact attachment. Extracted as a
 * single source of truth so BOTH the normal `composePostCompactHistory`
 * path AND its catch-fallback emit the same blocks — otherwise the fallback
 * silently drops plan-mode enforcement and the subagent roster (the exact
 * drift PR #4688 review caught). Pure: no I/O, safe to call from a catch.
 *
 * 日本語
 * 圧縮後の添付の先頭に置く、セッション途中の状態リマインダーの part（プランモードの告知 +
 * バックグラウンドのサブエージェントのスナップショット）を組み立てる。唯一の情報源として
 * 切り出しているのは、通常の `composePostCompactHistory` の経路と、その catch 側の
 * フォールバックの「両方」が同じブロックを出力するようにするため ― そうしないとフォールバックが
 * プランモードの強制とサブエージェント一覧を黙って落としてしまう（まさに PR #4688 の
 * レビューで見つかったずれ）。純粋関数: I/O なしで、catch から呼んでも安全。
 * 【補足】フォールバック側の呼び出し元は chatCompressionService.ts。
 */
export function buildStateReminderParts(options: {
  planModeActive?: boolean;
  runningSubagents?: SubagentSnapshot[];
}): Part[] {
  const parts: Part[] = [];
  if (options.planModeActive) {
    parts.push(buildPlanModeReminderPart());
  }
  if (options.runningSubagents && options.runningSubagents.length > 0) {
    const snap = buildSubagentSnapshotPart(options.runningSubagents);
    if (snap) parts.push(snap);
  }
  return parts;
}

// 【補足】圧縮後の履歴を組み立てるメイン関数（chatCompressionService.ts から呼ばれる）。
// 手順:
//   1. 直近に触ったファイルパスを抽出し、ワークスペース外のものを除外して内容を読む
//   2. 直近の画像を抽出する
//   3. リマインダー + ファイル + 画像を 1 つの user Content（postAckParts）にまとめる
//   4. [user: 要約, model: 了解応答, (user: 添付), (model: 末尾の functionCall)] を返す
// 分割代入の `maxFiles = POST_COMPACT_MAX_FILES_TO_RESTORE` は、プロパティが undefined のときの既定値指定。
export async function composePostCompactHistory(
  history: Content[],
  summary: string,
  options: ComposePostCompactOptions = {},
): Promise<Content[]> {
  const {
    workspaceRoot,
    signal,
    maxFiles = POST_COMPACT_MAX_FILES_TO_RESTORE,
    maxImages = POST_COMPACT_MAX_IMAGES_TO_RESTORE,
    planModeActive,
    runningSubagents,
  } = options;

  // Workspace-boundary filter on the extracted file paths (Finding 4).
  // 抽出したファイルパスに、ワークスペース境界のフィルタをかける（Finding 4）。
  const filePaths = extractRecentFilePaths(history, maxFiles).filter((p) =>
    isInsideWorkspace(p, workspaceRoot),
  );
  const fileBlocks = await buildFileRestorationBlocks(filePaths, signal);

  const images = extractRecentImages(history, maxImages);
  const imageBlock = buildImageRestorationBlock(images);

  // Merge every file restoration block AND the image block into a
  // single user Content (Finding 2). Pushing them as separate user
  // Contents produces consecutive same-role entries, which
  // llm-chat.test.ts:6289 enforces against and which Gemini
  // providers reject as 400 "consecutive same-role content".
  //
  // Order within the merged user Content:
  //   1. plan-mode reminder (if active)        — most behaviourally critical
  //   2. background subagent snapshot          — informs next-turn dispatch
  //   3. file restoration blocks               — model-readable file contents
  //   4. image restoration block               — recent screenshots
  // Reminder text comes first so a token-conservative model that skims the
  // attachment still sees the plan-mode constraint and task pointers before
  // it gets to file bodies.
  //
  // 日本語
  // ファイル復元ブロックと画像ブロックを「すべて」1 つの user Content にまとめる（Finding 2）。
  // 別々の user Content として追加すると同じロールのエントリが連続してしまい、
  // llm-chat.test.ts:6289 がそれを禁止しているうえ、Gemini 系プロバイダーは 400
  // "consecutive same-role content" として拒否する。
  //
  // まとめた user Content 内の順序:
  //   1. プランモードのリマインダー（有効なら）    — 振る舞いの上で最も重要
  //   2. バックグラウンドのサブエージェント一覧      — 次のターンの指示出しに役立つ
  //   3. ファイル復元ブロック                       — モデルが読めるファイル内容
  //   4. 画像復元ブロック                           — 直近のスクリーンショット
  // リマインダーの文章を先頭に置くのは、トークンを節約して添付を流し読みするモデルでも、
  // ファイル本文に行き着く前にプランモードの制約とタスクの目印を目にするようにするため。
  const postAckParts: Part[] = [
    ...buildStateReminderParts({ planModeActive, runningSubagents }),
  ];
  for (const block of fileBlocks) {
    for (const part of block.parts ?? []) postAckParts.push(part);
  }
  if (imageBlock) {
    for (const part of imageBlock.parts ?? []) postAckParts.push(part);
  }

  // Preserve trailing model+functionCall so a pending functionResponse
  // has a matching call (Finding 3). Place it AFTER any merged
  // attachments so role alternation holds:
  //  - with attachments:  [user(sum), model(ack), user(attach), model(fc)]
  //  - without:           [user(sum), model(ack + fc)] — fc lands in
  //                       the ack's own model Content to avoid the
  //                       model→model adjacency that would otherwise
  //                       arise from a separate appended entry.
  //
  // 日本語
  // 末尾の model+functionCall を保持し、保留中の functionResponse が対応する呼び出しを
  // 持てるようにする（Finding 3）。ロールの交互性が保たれるよう、まとめた添付の「後」に置く:
  //  - 添付あり: [user(要約), model(了解), user(添付), model(fc)]
  //  - 添付なし: [user(要約), model(了解 + fc)] ― fc を了解応答自身の model Content に入れ、
  //              別エントリとして追加した場合に生じる model→model の隣接を避ける。
  const trailingFc = trailingFunctionCallContent(history);
  const ackParts: Part[] = [
    { text: 'Got it. Thanks for the additional context!' },
  ];

  const out: Content[] = [
    {
      role: 'user',
      parts: [{ text: postProcessSummary(summary, options.transcriptHint) }],
    },
  ];

  if (postAckParts.length > 0) {
    out.push({ role: 'model', parts: ackParts });
    out.push({ role: 'user', parts: postAckParts });
    if (trailingFc) out.push(trailingFc);
  } else if (trailingFc) {
    // Fold the trailing functionCall into the ack's own Content so we don't
    // produce model→model adjacency. Intentionally keep ONLY the
    // functionCall parts: the trailing turn's text was already captured in
    // the summary, and merging it into the ack would muddy both. (The
    // with-attachments branch above keeps trailingFc as its own model turn,
    // so text survives there — the asymmetry is deliberate, not a bug.)
    // 末尾の functionCall を了解応答自身の Content に畳み込み、model→model の隣接を生まない
    // ようにする。意図的に functionCall の part「だけ」を残す: 末尾ターンのテキストは既に要約に
    // 取り込まれており、了解応答に混ぜると両方が濁る。（上の添付ありの分岐では trailingFc を
    // 独立した model ターンとして残すのでテキストも残る ― この非対称は意図的でありバグではない。）
    const fcParts = (trailingFc.parts ?? []).filter((p) => !!p.functionCall);
    out.push({ role: 'model', parts: [...ackParts, ...fcParts] });
  } else {
    out.push({ role: 'model', parts: ackParts });
  }

  return out;
}

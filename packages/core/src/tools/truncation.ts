/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  measureToolOutput,
  type ToolOutputBudgetSource,
} from './tool-output-size.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { Part, PartListUnion } from '@google/genai';
import { ReadFileTool } from './read-file.js';
import type { Config } from '../config/config.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  logToolOutputTruncated,
  logToolResultSize,
  logToolResultPersisted,
} from '../telemetry/loggers.js';
import {
  ToolOutputTruncatedEvent,
  ToolResultSizeEvent,
  ToolResultPersistedEvent,
} from '../telemetry/types.js';

// 【補足】このファイルの役割: ツール出力が大きすぎるときに、LLM のコンテキストウィンドウを圧迫しない
// よう「切り詰め（truncation）+ 全文のファイル退避（persist/spill）」を行う共通ユーティリティ。
// - truncateAndSaveToFile(): 文字数/行数の上限に収まるよう先頭/末尾を残してプレビュー化し、全文を
//   一時ファイルに保存する低レベル関数。
// - truncateToolOutput(): Config から上限を読み、上記を呼んでテレメトリを記録する高レベル関数
//   （packages/core/src/tools/shell.ts、mcp-tool.ts、web-fetch.ts などから呼ばれる）。
// - truncateLlmContent(): スケジューラー（packages/core/src/core/coreToolScheduler.ts）用の統一入口。
//   string と Part[]（画像などのメディアを含む Gemini 形式のパーツ）の両方を扱う。
// - persistAndTruncateToolResult(): 結果全体を tool-results ディレクトリに保存し `<persisted-output>`
//   スタブに置き換える（coreToolScheduler.ts、tool-response-finalizer.ts から呼ばれる）。
// - 各種接頭辞定数（センチネル）は「既に切り詰め済みか」「ファイルへの参照を持つか」を下流
//   （tool-result-retention.ts、microcompact.ts 等）が判定するのに使う。文字列は変更厳禁。
const debugLogger = createDebugLogger('TRUNCATION');

// 【補足】プレビュー（保存したスタブ内に埋め込む先頭部分）の既定文字数。
export const PREVIEW_SIZE_CHARS = 2000;
const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50MB （1 ファイルとして保存できる上限）
export const MAX_SESSION_BYTES = 500 * 1024 * 1024; // 500MB （1 セッションでツール結果の保存に使えるディスク予算の合計）

/**
 * Label of the line `buildStub` embeds carrying a sha256 of the FULL
 * pre-truncation output. The preview only covers the first
 * PREVIEW_SIZE_CHARS chars and the envelope embeds a per-call unique file
 * path, so a consumer that fingerprints results reads this digest instead of
 * hashing the envelope: a board mutating beyond the preview window still
 * fingerprints differently each poll, and a frozen board identically no
 * matter where it was persisted (issue #9450).
 *
 * 日本語
 * `buildStub` が埋め込む行のラベルで、その行は切り詰め前の「全文」出力の sha256 を持つ。プレビューは
 * 先頭 PREVIEW_SIZE_CHARS 文字しかカバーせず、エンベロープには呼び出しごとに一意なファイルパスが入る。
 * そのため結果のフィンガープリントを取る側は、エンベロープをハッシュする代わりにこのダイジェストを読む:
 * プレビュー範囲より後ろで変化し続ける盤面は毎回のポーリングで異なるフィンガープリントになり、変化しない
 * 盤面はどこに保存されたかに関係なく同一になる（issue #9450）。
 * 【補足】主な利用者はループ検出（同じ結果が繰り返されているかの判定）。
 */
export const FULL_OUTPUT_DIGEST_LABEL = 'Full output sha256: ';

/**
 * Stable prefix every truncated tool output starts with. Used as an
 * idempotency sentinel so content that was already truncated (by a tool's own
 * path — e.g. MCP `truncateTextParts` — or by a prior pass) is not truncated
 * again, which would nest headers and spill a duplicate file.
 *
 * 日本語
 * 切り詰められたツール出力が必ず先頭に持つ固定の接頭辞。冪等性（idempotency）のための目印
 * （sentinel）として使い、既に切り詰め済みの内容（ツール自身の処理 — 例: MCP の `truncateTextParts` —
 * や前回のパスによるもの）を再度切り詰めないようにする。再度切り詰めるとヘッダーが入れ子になり、
 * 重複したファイルが書き出されてしまう。
 */
export const TOOL_OUTPUT_TRUNCATED_PREFIX =
  'Tool output was too large and has been truncated';

/**
 * Opening tag of the envelope `buildStub` emits when the full output was saved
 * to a file. It is the only form that carries a path back to the bytes, so
 * consumers that must not orphan that reference key on it rather than on the
 * broader truncation sentinel.
 *
 * Detection is a `startsWith` test on the literal tag, not a parse, so a tool
 * result that merely opens with that line — a grep hit on the tag, or a file
 * read back that itself begins with an envelope — is treated as a stub too.
 * That tolerance is deliberate: the cost is keeping a clearable result that
 * need not have been kept, never losing the reference a real stub carries.
 *
 * 日本語
 * 全文出力をファイルに保存したときに `buildStub` が出力するエンベロープの開始タグ。バイト列への
 * パスを持ち帰る唯一の形式なので、その参照を孤立させてはならない利用者は、より広い切り詰めの目印では
 * なくこのタグをキーにする。
 *
 * 判定は解析ではなくリテラルのタグに対する `startsWith` で行う。そのため、たまたまその行で始まる
 * ツール結果 — タグへの grep のヒットや、読み戻したファイル自体がエンベロープで始まる場合 — も
 * スタブとして扱われる。この許容は意図的である: 代償は「消去可能な結果を不要に保持する」ことであり、
 * 本物のスタブが持つ参照を失うことは決してない。
 */
export const PERSISTED_OUTPUT_STUB_PREFIX = '<persisted-output>';

/**
 * Header emitted by the send-path finalizer when it moves tool output into a
 * durable artifact. Keep the full artifact phrase: the bare truncation notice
 * is also used when no file could be saved.
 *
 * 日本語
 * 送信経路の最終処理（finalizer、tool-response-finalizer.ts）がツール出力を永続的な成果物
 * （artifact）に移したときに出力するヘッダー。成果物を表す語句全体を保持すること: 単なる切り詰めの
 * 通知は、ファイルを保存できなかった場合にも使われるため。
 */
export const PERSISTED_OUTPUT_ARTIFACT_PREFIX =
  'Tool output truncated. Persisted tool-output artifact';
export const PERSISTED_OUTPUT_ARTIFACTS_PREFIX =
  'Tool output truncated. Persisted tool-output artifacts';

// 【補足】web_fetch の結果メタデータヘッダーの行頭文字列（web-fetch.ts の buildMetadataHeader() 等で
// 使用）。WEB_FETCH_HEADER_LIMIT は「保存済み」注記をヘッダー内として探す範囲の上限（4KB）。
export const WEB_FETCH_URL_PREFIX = 'URL: ';
export const WEB_FETCH_SAVED_TEXT_PREFIX = 'Full extracted text saved to: ';
const WEB_FETCH_HEADER_LIMIT = 4 * 1024;

/**
 * Whether this tool result already paid to move its bytes to a file, so the
 * text that remains is the only reference a consumer can page back from.
 *
 * Four producers spill: `buildStub` (the `<persisted-output>` envelope),
 * `truncateAndSaveToFile`'s `envelope` (the `Tool output was too large...`
 * one), the send-path finalizer's artifact header, and `web_fetch`'s
 * saved-text note behind its metadata header. Bounded envelopes that could
 * NOT save (`Full output could not be saved`, `Could not save full output to
 * file`) carry no path and return false: there is nothing to orphan, so they
 * stay clearable.
 *
 * 日本語
 * このツール結果が既にバイト列をファイルへ移すコストを払っているか（つまり残っているテキストが、
 * 利用者がページングして読み戻すための唯一の参照であるか）を判定する。
 *
 * ファイルへ退避する生成元は 4 つ: `buildStub`（`<persisted-output>` エンベロープ）、
 * `truncateAndSaveToFile` の `envelope`（`Tool output was too large...` のもの）、送信経路の最終処理の
 * 成果物ヘッダー、そして `web_fetch` のメタデータヘッダー内の保存済みテキスト注記。保存「できなかった」
 * 上限付きエンベロープ（`Full output could not be saved`、`Could not save full output to file`）は
 * パスを持たないので false を返す: 孤立させるものが無いため、消去可能なままにする。
 * 【補足】「消去可能（clearable）」とは、コンテキスト圧縮（packages/core/src/services/microcompaction/
 * microcompact.ts 等）で古いツール結果を消してよいかという意味。true の結果を消すと全文ファイルへの
 * 唯一の参照が失われるため保持される。
 */
export function isPersistedOutputStub(content: string): boolean {
  if (content.startsWith(PERSISTED_OUTPUT_STUB_PREFIX)) return true;
  if (content.startsWith(PERSISTED_OUTPUT_ARTIFACT_PREFIX)) return true;
  if (content.startsWith(WEB_FETCH_URL_PREFIX)) {
    // The saved-text note belongs to web_fetch's metadata header, before the
    // fetched content. Do not match the body, which may quote the phrase.
    // 保存済みテキストの注記は web_fetch のメタデータヘッダー（取得内容より前）に属する。
    // 本文はこの語句を引用している可能性があるので、本文には一致させない。
    const headerEnd = content.indexOf('\n\n');
    const savedAt = content.indexOf(`\n${WEB_FETCH_SAVED_TEXT_PREFIX}`);
    if (
      savedAt >= 0 &&
      savedAt < WEB_FETCH_HEADER_LIMIT &&
      (headerEnd === -1 || savedAt < headerEnd)
    ) {
      return true;
    }
  }
  if (!content.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)) return false;
  // The header is the envelope's second line; matching the whole body would
  // also hit the preview, where the truncated content may quote this phrase.
  // ヘッダーはエンベロープの 2 行目である。本文全体に対して照合すると、切り詰められた内容がこの語句を
  // 引用しているかもしれないプレビュー部分にも一致してしまう。
  const header = content.slice(0, 512).split('\n', 2)[1] ?? '';
  return /^(?:The )?full output (?:has been )?saved to: /.test(header);
}

/**
 * Tolerance factor applied by the scheduler's combined (second) pass:
 * metadata appended after truncation is only re-bounded above 2x the
 * applicable budget, so compliant retained content can legitimately
 * measure up to twice its tool's budget. Shared with the retention
 * diagnostics so both use the same tolerance.
 *
 * 日本語
 * スケジューラーの合算（2 回目の）パスで適用する許容係数: 切り詰め後に追加されたメタデータは、
 * 該当予算の 2 倍を超えた場合にだけ再度制限される。そのため規則に従って保持された内容でも、正当に
 * ツールの予算の 2 倍まで大きくなりうる。保持（retention）の診断と共有し、両者で同じ許容値を使う。
 */
export const COMBINED_PASS_TOLERANCE_FACTOR = 2;

/**
 * Slack added to the oversized check to account for the token-aware
 * fallback in `truncateAndSaveToFile`: when the wrapped (prefix + truncated)
 * form is not smaller than the original, the original is returned sentinel-less.
 * The retained original can sit up to ~prefix-length above the budget before
 * the fallback kicks in, so the diagnostics comparison must tolerate that band.
 *
 * 日本語
 * `truncateAndSaveToFile` のトークンを意識したフォールバックを考慮して、サイズ超過チェックに加える余裕。
 * 包んだ形（接頭辞 + 切り詰め内容）が元より小さくならない場合は、元の内容が目印なしで返される。
 * 保持された元の内容は、フォールバックが働くまでに予算を最大で接頭辞の長さ程度上回りうるので、
 * 診断での比較はその幅を許容しなければならない。
 */
export const TRUNCATION_FALLBACK_ENVELOPE_SLACK = 500;

/**
 * Truncates large tool output and saves the full content to a temp file.
 * Used by the shell tool to prevent excessively large outputs from being
 * sent to the LLM context.
 *
 * If content length is within the threshold, returns it unchanged.
 * Otherwise, saves full content to a file and returns a truncated version
 * with head/tail lines and a pointer to the saved file.
 *
 * 日本語
 * 大きなツール出力を切り詰め、全文を一時ファイルに保存する。シェルツールが、過大な出力を LLM の
 * コンテキストに送らないようにするために使う。
 *
 * 内容の長さがしきい値以内ならそのまま返す。そうでなければ全文をファイルに保存し、先頭/末尾の行と
 * 保存ファイルへのポインタを含む切り詰め版を返す。
 * 【補足】実際の呼び出し元は同ファイルの truncateToolOutput()（shell.ts・mcp-tool.ts・web-fetch.ts 等が
 * 経由する）と persistToolResult() のフォールバック。引数:
 * - threshold / truncateLines: 文字数・行数の上限（どちらかを超えたら切り詰め）
 * - keep: 'head'（先頭を残す）/ 'tail'（末尾）/ 'both'（先頭 1/5 + 末尾 4/5）
 * - previewChars: プレビューに使う文字数の予算
 * - exclusive: true なら 'wx' フラグで既存ファイルの上書きを禁止（共有出力ディレクトリ用）
 * - persistenceConfig: セッションのディスク予算を参照・計上するための Config の一部
 *   （`Pick<Config, ...>` は Config 型から指定メソッドだけを取り出した部分型）
 */
export async function truncateAndSaveToFile(
  content: string,
  fileName: string,
  projectTempDir: string,
  threshold: number,
  truncateLines: number,
  keep: 'head' | 'tail' | 'both' = 'both',
  previewChars = threshold,
  exclusive = false,
  persistenceConfig?: Pick<
    Config,
    'getToolResultBytesWritten' | 'trackToolResultBytes'
  >,
): Promise<{ content: string; outputFile?: string }> {
  // Fast path: when no line cap applies (per-tool char budgets pass
  // truncateLines = Infinity) and content is within the char threshold, return
  // early without splitting. read-file (Infinity threshold) and other
  // self-managed tools otherwise allocate a full line array on every call only
  // to reach a guaranteed no-op.
  // 高速経路: 行数の上限が無く（ツールごとの文字数予算は truncateLines = Infinity を渡す）、内容が文字数の
  // しきい値以内なら、分割せずに早期 return する。そうしないと read-file（しきい値 Infinity）や他の自己管理
  // ツールが、確実に何もしない結果のために毎回行の配列全体を確保することになる。
  if (content.length <= threshold && !Number.isFinite(truncateLines)) {
    return { content };
  }

  const lines = content.split('\n');

  // Check both constraints: character threshold and line limit.
  // 文字数のしきい値と行数の上限の両方を確認する。
  if (content.length <= threshold && lines.length <= truncateLines) {
    return { content };
  }

  // Build head and tail within both line and character budgets. The `keep`
  // direction decides how the line/character budget is split:
  //   - 'both' (default): head 1/5 + tail 4/5 (preserves first & last).
  //   - 'head': all budget to the beginning (mirrors CC's Bash tool).
  //   - 'tail': all budget to the end (mirrors CC's Task tool).
  // 行数・文字数の両方の予算内で先頭と末尾を組み立てる。`keep` の向きで行/文字の予算の配分が決まる:
  //   - 'both'（デフォルト）: 先頭 1/5 + 末尾 4/5（最初と最後の両方を残す）。
  //   - 'head': 予算をすべて先頭に（CC の Bash ツールに合わせる）。
  //   - 'tail': 予算をすべて末尾に（CC の Task ツールに合わせる）。
  // 【補足】CC は Claude Code を指すと思われる【推測】。
  const effectiveLines = Math.min(truncateLines, lines.length);
  let headCount: number;
  let tailCount: number;
  if (keep === 'head') {
    headCount = effectiveLines;
    tailCount = 0;
  } else if (keep === 'tail') {
    headCount = 0;
    tailCount = effectiveLines;
  } else {
    headCount = Math.max(Math.floor(effectiveLines / 5), 1);
    tailCount = effectiveLines - headCount;
  }
  const separator = '\n\n---\n... [CONTENT TRUNCATED] ...\n---\n\n';
  const ellipsis = '...';

  // Collect head lines within budget. If a single line exceeds the
  // remaining budget, include a truncated slice of it.
  // 予算内で先頭の行を集める。1 行が残りの予算を超える場合は、その行を切り詰めた断片を含める。
  const previewBudget = Math.max(0, previewChars);

  // The separator sits between (or beside) the head and tail, so it has to
  // come out of the budget rather than be added on top of it. It was emitted
  // unconditionally while the head budget ignored it entirely, so a small
  // previewChars came back over budget every time: 0 produced 39 characters,
  // 10 produced 42, 40 produced 47. Below the separator's own length there is
  // no room to say anything and still show content -- and the wrapper message
  // above already states the output was truncated -- so drop it there.
  // 区切り文字列は先頭と末尾の間（または横）に置かれるので、予算に上乗せするのではなく予算から差し引く
  // 必要がある。以前は先頭の予算がこれを完全に無視したまま無条件に出力していたため、小さな previewChars
  // では毎回予算を超えていた: 0 なら 39 文字、10 なら 42 文字、40 なら 47 文字になった。区切り自体の
  // 長さより小さい予算では、何かを示しつつ内容も見せる余地はない — そして上のラッパーメッセージが既に
  // 切り詰めを伝えている — ので、その場合は区切りを省く。
  const sep = previewBudget > separator.length ? separator : '';
  const contentBudget = previewBudget - sep.length;
  const headBudget =
    keep === 'head'
      ? contentBudget
      : keep === 'tail'
        ? 0
        : Math.floor(contentBudget / 5);
  const beginning: string[] = [];
  let headChars = 0;
  for (let i = 0; i < Math.min(headCount, lines.length); i++) {
    const remaining = headBudget - headChars;
    if (remaining <= 0) break;
    if (lines[i].length + 1 > remaining) {
      // The ellipsis has to fit inside `remaining` too. Emitting it when
      // fewer than three characters were left put the preview over budget by
      // the difference, on top of the separator overrun above.
      // 省略記号も `remaining` の中に収めなければならない。残りが 3 文字未満のときに出力すると、
      // 上記の区切り文字列の超過に加えて、その差分だけプレビューが予算を超えていた。
      if (remaining >= ellipsis.length) {
        const sliceLen = remaining - ellipsis.length;
        beginning.push(lines[i].slice(0, sliceLen) + ellipsis);
      }
      headChars = headBudget;
      break;
    }
    beginning.push(lines[i]);
    headChars += lines[i].length + 1; // +1 for newline （+1 は改行の分）
  }

  // Collect tail lines within remaining budget. If a single line exceeds
  // the remaining budget, include a truncated slice of it.
  // 残りの予算内で末尾の行を集める。1 行が残りの予算を超える場合は、その行を切り詰めた断片を含める。
  // 【補足】末尾から逆順に走査し、unshift で配列の先頭に挿入して元の順序を保つ。tailStart は先頭部分と
  // 重複しないための下限。
  const tailBudget =
    keep === 'head' ? 0 : Math.max(contentBudget - headChars, 0);
  const end: string[] = [];
  let tailChars = 0;
  const tailStart = Math.max(lines.length - tailCount, beginning.length);
  for (let i = lines.length - 1; i >= tailStart; i--) {
    const remaining = tailBudget - tailChars;
    if (remaining <= 0) break;
    if (lines[i].length + 1 > remaining) {
      // As above: below the ellipsis's own length there is no room to mark the
      // cut without overshooting, so mark nothing.
      // 上と同様: 省略記号自体の長さより小さい余地しかなければ、超過せずに切断を示すことはできない
      // ので、何も示さない。
      if (remaining >= ellipsis.length) {
        const sliceLen = remaining - ellipsis.length;
        // slice(-0) === slice(0) returns the WHOLE line, so guard the zero
        // case explicitly: sliceLen === 0 means no budget for any tail chars
        // (the head branch's slice(0, 0) already yields '' correctly).
        // slice(-0) は slice(0) と同じで行「全体」を返すため、0 の場合を明示的に防ぐ: sliceLen === 0 は
        // 末尾の文字に使う予算が無いことを意味する（先頭側の slice(0, 0) は既に正しく '' を返す）。
        end.unshift(ellipsis + (sliceLen > 0 ? lines[i].slice(-sliceLen) : ''));
      }
      tailChars = tailBudget;
      break;
    }
    end.unshift(lines[i]);
    tailChars += lines[i].length + 1;
  }

  // Compose by direction: head-only ends with the separator (content
  // removed after), tail-only starts with it (content removed before),
  // both keeps the existing head+separator+tail shape.
  // 向きに応じて組み立てる: head のみは区切りで終わり（後ろの内容を削除）、tail のみは区切りで始まり
  // （前の内容を削除）、both は従来どおり 先頭 + 区切り + 末尾 の形にする。
  const truncatedContent =
    keep === 'head'
      ? beginning.join('\n') + sep
      : keep === 'tail'
        ? sep + end.join('\n')
        : beginning.join('\n') + sep + end.join('\n');

  // Sanitize fileName to prevent path traversal.
  // パストラバーサル（path traversal、`../` による上位ディレクトリへの脱出）を防ぐため fileName を無害化する。
  const safeFileName = `${path.basename(fileName)}.output`;
  const outputFile = path.join(projectTempDir, safeFileName);
  // A structured sample is deliberately compact (8 keys / 2 rows per level),
  // so it can never fill a preview budget above PREVIEW_SIZE_CHARS. Emitting
  // it anyway would shrink web_fetch's internal ~98k preview and shell's 4k preview to
  // ~2k, silently discarding the content the caller budgeted for. Keep the
  // caller's budget authoritative: sample only inside the sample's own size
  // class, otherwise keep the head/tail preview.
  // The sample always walks the beginning of the payload, so a caller asking
  // for `keep: 'tail'` would get content it explicitly did not request; fall
  // back to the directional preview instead. No production caller does both
  // today, but the contract should not depend on that.
  // 構造化サンプルは意図的にコンパクト（各階層 8 キー / 2 行）なので、PREVIEW_SIZE_CHARS を超える
  // プレビュー予算を埋めることはない。それでも出力すると、web_fetch 内部の約 98k のプレビューや shell の
  // 4k のプレビューが約 2k に縮み、呼び出し元が予算を割り当てた内容が黙って捨てられてしまう。呼び出し元の
  // 予算を優先する: サンプル自身のサイズ帯の中でだけサンプルを使い、それ以外は先頭/末尾のプレビューを使う。
  // サンプルは常にペイロードの先頭から辿るので、`keep: 'tail'` を求める呼び出し元は明示的に求めていない
  // 内容を受け取ることになる。その場合は向きに沿ったプレビューにフォールバックする。現在両方を行う
  // 本番の呼び出し元は無いが、契約がそれに依存すべきではない。
  const jsonPreview =
    previewChars <= PREVIEW_SIZE_CHARS && keep !== 'tail'
      ? structuredPreview(content, previewChars)
      : undefined;
  // 【補足】全文ファイルの読み方をモデルに伝えるヒント。1 行だけのペイロード（巨大な JSON など）は
  // read_file の行オフセットでは途中に到達できないので、別の読み方を案内する。
  const recoveryHint =
    lines.length === 1
      ? `Page in with ${ReadFileTool.Name} using the absolute file_path above, offset (zero-based line) and limit (line count). This is a single-line payload: line offsets cannot reach its middle; use a byte-range shell read or parse/query the saved JSON file.`
      : `Page in with ${ReadFileTool.Name} using the absolute file_path above, offset (zero-based line) and limit (line count).`;
  // Below the separator's own length `sep` is dropped, so no marker is emitted;
  // the description must not claim one it did not write.
  // 区切り自体の長さ未満では `sep` が省かれマーカーは出力されないので、説明文で書いていない
  // マーカーに言及してはならない。
  const removalNote = sep
    ? " The marker '... [CONTENT TRUNCATED] ...' indicates where content was removed."
    : '';
  const truncationDescription = `The truncated output below shows ${keep === 'head' ? 'the beginning' : keep === 'tail' ? 'the end' : 'the beginning and end'} of the content.${removalNote}`;
  const previewDescription = jsonPreview
    ? 'The output below is a structured JSON sample; omitted values remain in the full output file.'
    : truncationDescription;
  // sha256 of the FULL pre-truncation output (see FULL_OUTPUT_DIGEST_LABEL):
  // loop detection fingerprints a bounded result by this digest, so a body
  // that skips persistence must embed it too rather than finger-printing by
  // its unique per-call envelope.
  // 切り詰め前の「全文」出力の sha256（FULL_OUTPUT_DIGEST_LABEL を参照）: ループ検出は上限付きの結果を
  // このダイジェストでフィンガープリントするので、保存をスキップした本文も、呼び出しごとに一意な
  // エンベロープでフィンガープリントされるのではなく、これを埋め込まなければならない。
  const fullOutputDigest = crypto
    .createHash('sha256')
    .update(content)
    .digest('hex');
  // One envelope shape for every bounded body: the sentinel must LEAD it,
  // because downstream guards recognize an already-truncated result by
  // `startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)` (truncateLlmContent,
  // tool-result-retention). Only the header, the
  // recovery hint and the preview description differ between a saved spill
  // and one skipped for disk budget — a skipped body must not claim a file.
  // 上限付きの本文はすべて 1 つのエンベロープ形式にする: 目印は「先頭」になければならない。下流の
  // ガード（truncateLlmContent、tool-result-retention）は既に切り詰め済みの結果を
  // `startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)` で認識するからである。保存できた退避と、ディスク予算の
  // ためにスキップしたものとで異なるのは、ヘッダー、復元のヒント、プレビューの説明文だけである —
  // スキップした本文がファイルの存在を主張してはならない。
  // 【補足】envelope は引数からモデル向けメッセージを組み立てるローカルのアロー関数（クロージャ）で、
  // 外側の content / lines / fullOutputDigest を参照する。
  const envelope = (
    header: string,
    parts: { hint?: string; description: string; preview: string },
  ) => `${TOOL_OUTPUT_TRUNCATED_PREFIX}.
${header}
Total characters: ${content.length}; total lines: ${lines.length}.
${FULL_OUTPUT_DIGEST_LABEL}${fullOutputDigest}
${parts.hint ? `${parts.hint}\n` : ''}${parts.description}

Truncated part of the output:
${parts.preview}`;
  const wrappedMessage = envelope(
    `The full output has been saved to: ${outputFile}`,
    {
      hint: recoveryHint,
      description: previewDescription,
      preview: jsonPreview ?? truncatedContent,
    },
  );

  // Token-aware fallback: if the wrapped (truncated + instructions) output is
  // not actually smaller than the original, truncating wastes effort and
  // loses recoverability for no benefit — keep the original untouched.
  // トークンを意識したフォールバック: 包んだ形（切り詰め + 指示文）の出力が実際には元より小さく
  // ならないなら、切り詰めは労力の無駄で、何の利益もなく復元可能性を失うだけである — 元をそのまま残す。
  if (wrappedMessage.length >= content.length) {
    return { content };
  }

  const byteSize = Buffer.byteLength(content, 'utf-8');
  // Two different reasons can skip the spill. `persistToolResult` keeps them
  // apart (`file too large to persist` vs `session disk budget exhausted`), and
  // this path must too: a body skipped for its own size is not a session that
  // ran out of room, and saying so sends the reader after the wrong cause.
  // 退避をスキップする理由は 2 種類ある。`persistToolResult` はそれらを区別しており
  // （`file too large to persist` と `session disk budget exhausted`）、この経路も区別しなければならない:
  // それ自身のサイズのためにスキップした本文は、セッションの容量が尽きたわけではなく、そう伝えると
  // 読み手を誤った原因の調査に向かわせてしまう。
  // 【補足】persistenceConfig が渡されない呼び出し（persistToolResult のフォールバック）では予算チェックを
  // 行わない（呼び出し元が既に予算を計上済みのため）。
  const sessionBytesWritten =
    persistenceConfig?.getToolResultBytesWritten?.() ?? 0;
  const skipReason =
    byteSize > MAX_FILE_SIZE_BYTES
      ? `file exceeds the ${MAX_FILE_SIZE_BYTES} byte persistence limit`
      : 'session disk budget exhausted';
  if (
    persistenceConfig &&
    (byteSize > MAX_FILE_SIZE_BYTES ||
      sessionBytesWritten + byteSize > MAX_SESSION_BYTES)
  )
    return {
      content: envelope(
        `[Note: Full output could not be saved: ${skipReason}]`,
        {
          description: truncationDescription,
          preview: truncatedContent,
        },
      ),
    };
  persistenceConfig?.trackToolResultBytes?.(byteSize);

  try {
    // Restrictive perms: tool output can contain secrets, and this PR widens
    // persistence to every string-returning tool. The spilled file is created
    // owner-only (0o600). We don't set a mode on the temp dir: it is shared
    // with the logger/checkpoints and is normally created earlier without one,
    // and mkdir would not tighten an already-existing directory anyway.
    // 制限的なパーミッション: ツール出力には秘密情報が含まれうるし、この PR は文字列を返すすべての
    // ツールに保存の対象を広げた。退避ファイルは所有者のみ（0o600）で作成する。一時ディレクトリには
    // mode を設定しない: ロガーやチェックポイントと共有されており、通常はそれより前に mode なしで
    // 作られているし、既存のディレクトリを mkdir で厳しくすることもできないため。
    // 【補足】`exclusive` のとき 'wx' フラグ（存在すれば失敗）で、既存ファイルを上書きしない。
    await fs.mkdir(projectTempDir, { recursive: true });
    await fs.writeFile(outputFile, content, {
      mode: 0o600,
      ...(exclusive ? { flag: 'wx' } : {}),
    });

    return {
      content: wrappedMessage,
      outputFile,
    };
  } catch (error) {
    persistenceConfig?.trackToolResultBytes?.(-byteSize);
    debugLogger.warn(
      `Failed to save truncated output to ${outputFile}:`,
      error,
    );
    // Same envelope as every other bounded body: a write failure must not be
    // the one return that skips the leading sentinel, or the guards that
    // recognize an already-truncated result by `startsWith` re-truncate it.
    // 他のすべての上限付き本文と同じエンベロープ: 書き込み失敗の場合だけ先頭の目印を省く、ということが
    // あってはならない。さもないと、既に切り詰め済みの結果を `startsWith` で認識するガードが再度
    // 切り詰めてしまう。
    return {
      content: envelope('[Note: Could not save full output to file]', {
        description: truncationDescription,
        preview: truncatedContent,
      }),
    };
  }
}

/**
 * High-level truncation helper that reads thresholds from Config,
 * truncates if needed, saves full output to a temp file, and logs
 * telemetry. Returns the (possibly truncated) content and an optional
 * output file path.
 *
 * Callers no longer need to duplicate config extraction, file naming,
 * or telemetry logging.
 *
 * 日本語
 * Config からしきい値を読み、必要なら切り詰め、全文を一時ファイルに保存し、テレメトリを記録する
 * 高レベルの切り詰めヘルパー。（切り詰められているかもしれない）内容と、任意の出力ファイルパスを返す。
 *
 * 呼び出し元は、設定の取り出し、ファイル名の決定、テレメトリの記録を重複して書く必要がなくなる。
 * 【補足】limits の layer はテレメトリ上の「どの段階の切り詰めか」（producer: ツール自身 /
 * per_tool: ツールごとの予算 / combined: メタデータ追加後の 2 回目のパス）を示す。
 */
export async function truncateToolOutput(
  config: Config,
  toolName: string,
  content: string,
  limits?: {
    threshold?: number;
    lines?: number;
    keep?: 'head' | 'tail' | 'both';
    previewChars?: number;
    layer?: 'producer' | 'per_tool' | 'combined';
    source?: ToolOutputBudgetSource;
  },
  promptId?: string,
  callId?: string,
): Promise<{ content: string; outputFile?: string }> {
  // Per-call `limits` override the global config thresholds. Used for
  // per-tool budgets (maxOutputChars) and the combined second-pass that runs
  // a 2x budget after hook/reminder metadata is appended.
  // 呼び出しごとの `limits` はグローバル設定のしきい値を上書きする。ツールごとの予算（maxOutputChars）と、
  // フック/リマインダーのメタデータを追加した後に 2 倍の予算で行う合算の 2 回目のパスで使われる。
  const threshold =
    limits?.threshold ?? config.getTruncateToolOutputThreshold();
  const lines = limits?.lines ?? config.getTruncateToolOutputLines();
  const keep = limits?.keep ?? 'both';
  const previewChars = limits?.previewChars ?? threshold;

  // 【補足】しきい値が 0 以下なら切り詰め機能は無効（設定で無効化された状態）。
  if (threshold <= 0 || lines <= 0) {
    return { content };
  }

  // Fast path: when no line cap applies (char-only budgets pass lines:Infinity)
  // and content is within the char threshold, there is nothing to spill —
  // return before resolving the temp dir, so callers that never truncate (e.g.
  // small MCP outputs) don't require storage to be configured.
  // 高速経路: 行数の上限が無く（文字数のみの予算は lines:Infinity を渡す）、内容が文字数のしきい値以内
  // なら、退避するものは無い — 一時ディレクトリを解決する前に return するので、切り詰めが起きない
  // 呼び出し元（例: 小さな MCP の出力）は storage の設定を必要としない。
  if (content.length <= threshold && !Number.isFinite(lines)) {
    return { content };
  }

  // 【補足】ファイル名はツール名 + ランダムな 12 桁の 16 進数。実行環境（コンテナ等）に出力
  // ディレクトリが指定されていればそこへ、無ければプロジェクトの一時ディレクトリへ保存する。
  // 前者は共有領域なので exclusive（上書き禁止）を有効にする。
  const originalLength = content.length;
  const fileName = `${toolName}_${crypto.randomBytes(6).toString('hex')}`;
  const outputDirectory = config.getExecutionEnvironment?.()?.outputDirectory;
  const result = await truncateAndSaveToFile(
    content,
    fileName,
    outputDirectory ?? config.storage.getProjectTempDir(),
    threshold,
    lines,
    keep,
    previewChars,
    outputDirectory !== undefined,
    config,
  );

  try {
    // Measurement is part of the observation: an estimator throw must not
    // fail the truncation pass it only observes.
    // 計測は観測の一部である: 見積もり処理が例外を投げても、観測しているだけの切り詰め処理を失敗させては
    // ならない。
    const inputSize = measureToolOutput(content, config);
    const outputSize = measureToolOutput(result.content, config);
    logToolResultSize(
      config,
      new ToolResultSizeEvent(
        toolName,
        toolName.startsWith('mcp__') ? 'mcp' : 'native',
        limits?.layer ?? 'per_tool',
        inputSize.chars,
        outputSize.chars,
        inputSize.estimatedTokens,
        outputSize.estimatedTokens,
        result.content !== content,
        Number.isFinite(threshold) ? threshold : undefined,
        limits?.source ??
          (limits?.threshold !== undefined
            ? 'per_tool'
            : config.isTruncateToolOutputThresholdExplicit?.()
              ? 'explicit'
              : 'global'),
        callId,
        promptId,
      ),
    );
  } catch {
    /* Telemetry is observational. */
    /* （テレメトリは観測目的のみ。失敗しても無視する。） */
  }
  if (result.outputFile) {
    try {
      logToolOutputTruncated(
        config,
        new ToolOutputTruncatedEvent(promptId ?? '', {
          toolName,
          originalContentLength: originalLength,
          truncatedContentLength: result.content.length,
          threshold,
          lines,
        }),
      );
    } catch {
      // Telemetry must never break a successful truncation.
      // テレメトリが成功した切り詰めを壊すことがあってはならない。
    }
  }

  return result;
}

/**
 * Unified truncation entry for the tool scheduler. Handles both string and
 * Part[] `llmContent`:
 *   - string is truncated directly;
 *   - Part[] has its text parts merged and truncated, while media parts
 *     (inlineData/fileData) are preserved verbatim;
 *   - empty output is replaced with a no-output marker;
 *   - already-truncated content passes through unchanged (idempotent).
 *
 * 日本語
 * ツールスケジューラー用の統一された切り詰めの入口。string と Part[] の両方の `llmContent` を扱う:
 *   - string は直接切り詰める。
 *   - Part[] はテキストのパーツを結合して切り詰め、メディアのパーツ（inlineData/fileData）は
 *     そのまま保持する。
 *   - 空の出力は「出力なし」の目印に置き換える。
 *   - 既に切り詰め済みの内容は変更せずに通す（冪等）。
 * 【補足】PartListUnion は @google/genai の型で「string | Part | (string | Part)[]」のユニオン。
 * packages/core/src/core/coreToolScheduler.ts からツール結果ごとに呼ばれる。
 */
export async function truncateLlmContent(
  config: Config,
  toolName: string,
  content: PartListUnion,
  limits?: {
    threshold?: number;
    lines?: number;
    keep?: 'head' | 'tail' | 'both';
  },
  promptId?: string,
  callId?: string,
): Promise<{ content: PartListUnion; outputFile?: string }> {
  // --- string path ---
  // --- string の経路 ---
  if (typeof content === 'string') {
    if (content.trim() === '') {
      return { content: `(${toolName} completed with no output)` };
    }
    // Idempotency: a genuine truncation prefix sits at position 0. Use
    // startsWith (not includes) so a tool whose own output merely contains the
    // phrase mid-stream is still bounded rather than passing through unbounded.
    // 冪等性: 本物の切り詰め接頭辞は位置 0 にある。includes ではなく startsWith を使うので、自身の出力の
    // 途中にこの語句がたまたま含まれるだけのツールは、無制限に素通りせずちゃんと制限される。
    if (content.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)) {
      return { content };
    }
    return truncateToolOutput(
      config,
      toolName,
      content,
      limits,
      promptId,
      callId,
    );
  }

  // --- Part[] / single Part path ---
  // --- Part[] / 単一 Part の経路 ---
  // 【補足】単一の値も配列に正規化し、文字列要素は { text } の Part に変換してから、テキストとメディアに分ける。
  const parts: Part[] = (Array.isArray(content) ? content : [content]).map(
    (p) => (typeof p === 'string' ? ({ text: p } as Part) : p),
  );
  const textParts = parts.filter((p) => p.text !== undefined);
  const mediaParts = parts.filter((p) => p.text === undefined);
  const combined = textParts.map((p) => p.text).join('\n');

  if (combined.trim() === '' && mediaParts.length === 0) {
    return { content: `(${toolName} completed with no output)` };
  }
  // Idempotency, mirroring the string path: a part counts as already-truncated
  // only if it STARTS with the sentinel (MCP's truncateTextParts emits such a
  // part). Checking each part's prefix — not `combined.includes` — preserves
  // the multi-part dedup intent while preventing a part that merely contains
  // the phrase mid-stream from bypassing the budget.
  // 冪等性（string の経路と同様）: パーツが既に切り詰め済みと見なされるのは、目印で「始まる」場合だけ
  // である（MCP の truncateTextParts がそのようなパーツを出力する）。`combined.includes` ではなく各パーツの
  // 接頭辞を調べることで、複数パーツでの重複防止の意図を保ちつつ、途中にこの語句を含むだけのパーツが
  // 予算を迂回するのを防ぐ。
  if (textParts.some((p) => p.text?.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX))) {
    return { content };
  }

  const result = await truncateToolOutput(
    config,
    toolName,
    combined,
    limits,
    promptId,
    callId,
  );

  // Unchanged (within budget or token-aware fallback): leave the original
  // Part[] untouched so part structure and ordering are preserved. Compare
  // content identity rather than `outputFile` so a truncated-but-unsaved
  // result (a disk-write failure returns a bounded preview with no file) still
  // bounds the output, matching the string path.
  // 変化なし（予算内、またはトークンを意識したフォールバック）: パーツの構造と順序を保つため、元の
  // Part[] に手を付けない。`outputFile` ではなく内容の同一性で比較するので、切り詰めたが保存できなかった
  // 結果（ディスク書き込みの失敗はファイルなしの上限付きプレビューを返す）でも出力は制限され、string の
  // 経路と一致する。
  if (result.content === combined) {
    return { content };
  }

  // Truncated: collapse text into a single truncated part, then re-append the
  // preserved media parts.
  // 切り詰めあり: テキストを 1 つの切り詰め済みパーツにまとめ、保持していたメディアのパーツを後ろに付け直す。
  return {
    content: [{ text: result.content } as Part, ...mediaParts],
    outputFile: result.outputFile,
  };
}

// 【補足】文字列が既に何らかの形で切り詰め/保存済みかを判定する。coreToolScheduler.ts がエラー
// メッセージや結果を persistAndTruncateToolResult() に渡す前の二重処理防止に使う。
export function isAlreadyTruncated(content: string): boolean {
  return (
    content.includes('... [CONTENT TRUNCATED] ...') ||
    content.startsWith('<persisted-output>') ||
    // A JSON-sample envelope leads with this sentinel and carries no
    // `[CONTENT TRUNCATED]` marker. startsWith, not includes: see above.
    // JSON サンプルのエンベロープはこの目印で始まり、`[CONTENT TRUNCATED]` マーカーを持たない。
    // includes ではなく startsWith を使う理由は上記を参照。
    content.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)
  );
}

// 【補足】スタブ用のプレビューを作る。PREVIEW_SIZE_CHARS を超える場合は最後の改行で切って '...' を付ける。
function generatePreview(content: string): string {
  let text =
    content.length <= PREVIEW_SIZE_CHARS
      ? content
      : (() => {
          const slice = content.slice(0, PREVIEW_SIZE_CHARS);
          const lastNewline = slice.lastIndexOf('\n');
          return (
            (lastNewline > 0 ? slice.slice(0, lastNewline) : slice) + '\n...'
          );
        })();
  // Escape tags that could reshape the model-visible structure
  // モデルから見える構造を変えてしまいうるタグをエスケープする
  // 【補足】プレビュー内に `</persisted-output>` や `<system-reminder>` があると、モデルがエンベロープの
  // 終端やシステム指示と誤認しうる（プロンプトインジェクション対策）。`&lt;...&gt;` に置き換える。
  text = text
    .replace(/<\/?persisted-output>/g, (m) => `&lt;${m.slice(1, -1)}&gt;`)
    .replace(/<\/?system-reminder>/g, (m) => `&lt;${m.slice(1, -1)}&gt;`);
  return text;
}

// 【補足】内容が JSON なら、値の代わりに「構造のサンプル」（各階層の先頭 8 キー / 配列の先頭 2 行、
// 深さ 3 まで、長い文字列は 120 文字で省略）を作る。巨大な JSON の全体像をモデルに伝えるため。
// 100 万文字超、JSON の形でない、解析失敗、結果が maxChars を超える場合は undefined（通常のプレビューを使う）。
function structuredPreview(
  content: string,
  maxChars = PREVIEW_SIZE_CHARS,
): string | undefined {
  if (content.length > 1_000_000 || !/^[\s]*[[{]/.test(content))
    return undefined;
  try {
    const value: unknown = JSON.parse(content);
    const sample = (item: unknown, depth: number): unknown => {
      if (typeof item === 'number') {
        // JSON.parse has already rounded an integer the wire carried verbatim,
        // and JSON.stringify renders a non-finite value as `null`. Showing
        // either as if it were the payload's value sends the model after an id
        // that never existed; name the loss instead.
        // JSON.parse は、通信路上でそのまま運ばれた整数を既に丸めてしまっており、JSON.stringify は有限でない
        // 値を `null` として出力する。どちらかをペイロードの値であるかのように示すと、モデルは存在しない
        // ID を追いかけることになる。代わりに情報が失われたことを明示する。
        // 【補足】JavaScript の number は倍精度浮動小数点なので、2^53 を超える整数（大きな ID など）は
        // 正確に表せない（Java の long とは異なる）。
        if (!Number.isFinite(item)) {
          return '<non-finite number - read the full output file>';
        }
        if (Number.isInteger(item) && !Number.isSafeInteger(item)) {
          return '<integer beyond safe precision - read the full output file>';
        }
        return item;
      }
      if (typeof item === 'string')
        return item.length > 120 ? `${item.slice(0, 120)}…` : item;
      if (Array.isArray(item))
        return {
          rows: item.length,
          sample:
            depth > 0
              ? item.slice(0, 2).map((row) => sample(row, depth - 1))
              : [],
        };
      if (item && typeof item === 'object') {
        const entries = Object.entries(item);
        if (depth > 0) {
          const shown = entries.slice(0, 8);
          return {
            keyCount: entries.length,
            sample: Object.fromEntries(
              shown.map(([key, field]) => [key, sample(field, depth - 1)]),
            ),
          };
        }
        return {
          keys: entries.slice(0, 8).map(([key]) => key),
          keyCount: entries.length,
        };
      }
      return item;
    };
    const preview =
      `Structured sample:\n${JSON.stringify(sample(value, 3), null, 2)}`.replace(
        /<\/?(?:persisted-output|system-reminder)>/g,
        (tag) => `&lt;${tag.slice(1, -1)}&gt;`,
      );
    return preview.length <= maxChars ? preview : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】persistAndTruncateToolResult() の戻り値: モデルに送る内容（スタブ）、保存先ファイル、書き込んだバイト数。
export interface PersistResult {
  content: string;
  outputFile?: string;
  bytesWritten: number;
}

// 【補足】ツール呼び出し ID を安全なファイル名に正規化する（ディレクトリ部分を除去し、NUL 文字を '_' に置換）。
// 空・'.'・'..' はファイル名として不正なので undefined を返す。eslint の no-control-regex 抑止は
// 正規表現内の制御文字（\x00）を意図的に使っているため。
export function normalizeToolResultCallId(callId: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const safeCallId = path.basename(callId).replace(/\x00/g, '_');
  return !safeCallId || safeCallId === '.' || safeCallId === '..'
    ? undefined
    : safeCallId;
}

// 【補足】ツール結果全体をファイルに保存し、`<persisted-output>` スタブに置き換える公開関数。
// 保存できた場合はテレメトリ（ToolResultPersistedEvent）を記録する。
// coreToolScheduler.ts と tool-response-finalizer.ts から呼ばれる。
export async function persistAndTruncateToolResult(
  callId: string,
  toolName: string,
  content: string,
  config: Config,
  promptId?: string,
): Promise<PersistResult> {
  const result = await persistToolResult(callId, toolName, content, config);
  try {
    if (result.outputFile)
      logToolResultPersisted(
        config,
        new ToolResultPersistedEvent(promptId ?? '', {
          toolName,
          bytesWritten: result.bytesWritten,
          outputFile: result.outputFile ?? '',
        }),
      );
  } catch {
    /* Telemetry is observational. */
    /* （テレメトリは観測目的のみ。失敗しても無視する。） */
  }
  return result;
}

// 【補足】保存処理の本体。手順:
// 1) 1 ファイルの上限（50MB）超 → 保存せずスタブ（プレビューのみ）を返す
// 2) セッション予算（500MB）超 → 同上
// 3) 予算を同期的に先取り予約 → 呼び出し ID を検証 → `<callId>.txt` に書き込み
// 4) 書き込み失敗時は truncateAndSaveToFile() で一時ディレクトリへのフォールバック保存を試み、
//    それも失敗したらプレビューのみのスタブを返す（予約した予算は巻き戻す）
async function persistToolResult(
  callId: string,
  toolName: string,
  content: string,
  config: Config,
): Promise<PersistResult> {
  const byteSize = Buffer.byteLength(content, 'utf-8');

  // Hard size cap — content already in memory, just skip disk persistence
  // 絶対的なサイズ上限 — 内容は既にメモリ上にあるので、ディスクへの保存だけをスキップする
  if (byteSize > MAX_FILE_SIZE_BYTES) {
    debugLogger.warn(
      `Tool result for ${toolName} exceeds ${MAX_FILE_SIZE_BYTES} bytes (${byteSize}), skipping disk persistence`,
    );
    return {
      content: buildStub(content, byteSize, '(file too large to persist)'),
      bytesWritten: 0,
    };
  }

  // Session budget check — reserve bytes synchronously before async I/O
  // to prevent parallel tool calls from all passing the check simultaneously.
  // セッション予算のチェック — 非同期 I/O の前に同期的にバイト数を予約し、並行するツール呼び出しが
  // 同時にチェックを通過してしまうのを防ぐ。
  // 【補足】Node.js はシングルスレッドのイベントループなので、await を挟まない「チェック → 予約」は
  // 他の非同期処理に割り込まれない（Java のような synchronized は不要）。
  const budgetUsed = config.getToolResultBytesWritten();
  if (budgetUsed + byteSize > MAX_SESSION_BYTES) {
    debugLogger.warn(
      `Session tool result budget exhausted (${budgetUsed} + ${byteSize} > ${MAX_SESSION_BYTES}), skipping disk persistence`,
    );
    return {
      content: buildStub(content, byteSize, '(session disk budget exhausted)'),
      bytesWritten: 0,
    };
  }
  // Reserve budget before async write; rollback on failure below.
  // 非同期の書き込みの前に予算を予約する。失敗したら下で巻き戻す。
  config.trackToolResultBytes(byteSize);

  const safeCallId = normalizeToolResultCallId(callId);
  if (!safeCallId) {
    debugLogger.warn(
      `Invalid callId for disk persistence: ${JSON.stringify(callId)}`,
    );
    config.trackToolResultBytes(-byteSize);
    return {
      content: buildStub(content, byteSize, '(invalid callId)'),
      bytesWritten: 0,
    };
  }
  const outputDirectory = config.getExecutionEnvironment?.()?.outputDirectory;
  try {
    const toolResultsDir =
      outputDirectory ?? config.storage.getToolResultsDir();
    const outputFile = path.join(toolResultsDir, `${safeCallId}.txt`);
    await fs.mkdir(toolResultsDir, { recursive: true });
    if (outputDirectory !== undefined) {
      // The worker can replace shared entries; never chmod or reopen them by path.
      // ワーカーが共有エントリを置き換えうるので、パス指定で chmod したり開き直したりしない。
      // 【補足】実行環境の出力ディレクトリ（共有領域）では 'wx'（新規作成のみ）で直接書く。それ以外は
      // atomicWriteFile で一時ファイル → リネームの原子的書き込みを行い、noFollow でシンボリックリンク
      // 経由の書き込みを防ぐ。
      await fs.writeFile(outputFile, content, { mode: 0o600, flag: 'wx' });
    } else {
      await atomicWriteFile(outputFile, content, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
        flush: false,
      });
    }

    return {
      content: buildStub(content, byteSize, outputFile),
      outputFile,
      bytesWritten: byteSize,
    };
  } catch (error) {
    debugLogger.warn('Failed to persist tool result:', error);
    try {
      const fallback = await truncateAndSaveToFile(
        content,
        `${toolName}_${crypto.randomBytes(6).toString('hex')}`,
        outputDirectory ?? config.storage.getProjectTempDir(),
        config.getTruncateToolOutputThreshold(),
        config.getTruncateToolOutputLines(),
        'both',
        undefined,
        outputDirectory !== undefined,
      );
      if (fallback.outputFile) {
        return {
          content: fallback.content,
          outputFile: fallback.outputFile,
          bytesWritten: byteSize,
        };
      }
      config.trackToolResultBytes(-byteSize);
      return { content: fallback.content, bytesWritten: 0 };
    } catch (fallbackError) {
      config.trackToolResultBytes(-byteSize);
      debugLogger.warn('Fallback truncation also failed:', fallbackError);
      return {
        content: buildStub(content, byteSize, '(disk persistence unavailable)'),
        bytesWritten: 0,
      };
    }
  }
}

/**
 * Count lines without materialising a line array. `buildStub` runs on exactly
 * the payloads too large to persist, where splitting would allocate one string
 * per line on the path that exists to avoid that cost.
 *
 * 日本語
 * 行の配列を作らずに行数を数える。`buildStub` はまさに保存するには大きすぎるペイロードに対して
 * 実行されるので、split すると、そのコストを避けるために存在する経路で 1 行ごとに文字列を確保する
 * ことになってしまう。
 */
function countLines(content: string): number {
  let count = 1;
  for (
    let index = content.indexOf('\n');
    index !== -1;
    index = content.indexOf('\n', index + 1)
  ) {
    count++;
  }
  return count;
}

// 【補足】モデルに送るスタブ文字列を作る。filePathOrNote が絶対パスなら保存済みとして
// `<persisted-output>` タグで囲んだ形式（保存先・ダイジェスト・行数・読み方・プレビュー）、
// そうでなければ保存できなかった理由の注記付きの形式にする。
function buildStub(
  content: string,
  byteSize: number,
  filePathOrNote: string,
): string {
  const sizeKb = Math.round(byteSize / 1024);
  const isFilePath = path.isAbsolute(filePathOrNote);
  const preview =
    (isFilePath ? structuredPreview(content) : undefined) ??
    generatePreview(content);
  // sha256 of the FULL pre-truncation output (see FULL_OUTPUT_DIGEST_LABEL):
  // the envelope's per-call unique path would otherwise fingerprint uniquely
  // every poll, defeating any consumer that fingerprints results for exactly
  // the largest results (issue #9450).
  // 切り詰め前の「全文」出力の sha256（FULL_OUTPUT_DIGEST_LABEL を参照）: これが無いと、エンベロープ内の
  // 呼び出しごとに一意なパスのせいで毎回のポーリングで一意のフィンガープリントになり、まさに最大級の
  // 結果について、結果をフィンガープリントする利用者の役に立たなくなる（issue #9450）。
  const fullDigest = crypto.createHash('sha256').update(content).digest('hex');

  if (isFilePath) {
    return `${PERSISTED_OUTPUT_STUB_PREFIX}
Output too large (${sizeKb} KB). Full output saved to: ${filePathOrNote}
${FULL_OUTPUT_DIGEST_LABEL}${fullDigest}
Total characters: ${content.length}; total lines: ${countLines(content)}.
Note: this file may be cleaned up after 24 hours.
${content.includes('\n') ? `Page in with ${ReadFileTool.Name} using the absolute file_path above, offset (zero-based line) and limit (line count).` : `Page in with ${ReadFileTool.Name} using the absolute file_path above, offset (zero-based line) and limit (line count). This is a single-line payload: line offsets cannot reach its middle; use a byte-range shell read or parse/query the saved JSON file.`}

Preview (up to ${PREVIEW_SIZE_CHARS} chars):
${preview}
</persisted-output>`;
  }

  return `Output too large (${sizeKb} KB). ${filePathOrNote}
${FULL_OUTPUT_DIGEST_LABEL}${fullDigest}
Total characters: ${content.length}; total lines: ${countLines(content)}.

Preview (up to ${PREVIEW_SIZE_CHARS} chars):
${preview}`;
}

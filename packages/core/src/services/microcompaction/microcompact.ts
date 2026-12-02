/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「マイクロコンパクション（microcompaction）」の実装。
// 会話履歴全体を LLM で要約する通常の圧縮（compress）とは異なり、履歴中の
// 古いツール実行結果や画像などのメディアを、短いプレースホルダー文字列に置き換えるだけの
// 軽量な縮小処理。LLM 呼び出しを伴わないため高速で、コンテキストウィンドウとメモリを節約する。
// 発火条件（トリガー）は 3 種類:
//   - force: `/compress-fast` などで強制実行
//   - idle : 最後の API 応答から一定時間（既定 60 分）経過した（プロンプトキャッシュが切れている想定【推測】）
//   - size : ツール結果の合計文字数がしきい値を超えた
// 主な呼び出し元: packages/core/src/core/client.ts、packages/core/src/core/llm-chat.ts、
// packages/core/src/services/memoryPressureMonitor.ts（メモリ逼迫時の compact_history 手順）。
// 消去したファイル系ツールの結果のパスを返し、呼び出し側がファイル読み込みキャッシュの
// 「未変更なら再送しない」高速経路を解除できるようにする（issue #4239 の対策）。

import type { Content, Part } from '@google/genai';

import type { ClearContextOnIdleSettings } from '../../config/config.js';
import { DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD } from '../../config/clearContextDefaults.js';
import { sanitizeMimeForPlaceholder } from '../compactionInputSlimming.js';
import { ToolNames, canonicalToolName } from '../../tools/tool-names.js';
import { isPersistedOutputStub } from '../../tools/truncation.js';
import { getToolOutputRecovery } from '../../tools/tool-output-recovery.js';

// 【補足】消去したツール結果の output に入れるプレースホルダー文字列と、
// 消去したメディアの代わりに入れるテキストの接頭辞（後ろに MIME タイプと ']' が続く）。
export const MICROCOMPACT_CLEARED_MESSAGE = '[Old tool result content cleared]';
export const MICROCOMPACT_CLEARED_IMAGE_PREFIX = '[Old inline media cleared:';

// Matches the FULL placeholder shape this module emits
// (`${MICROCOMPACT_CLEARED_IMAGE_PREFIX} ${mime}]`; the mime is sanitized
// to contain no `]` and may be EMPTY — sanitizeMimeForPlaceholder returns
// '' for empty/whitespace-only/bracket-only mimeTypes, and the producer's
// `??` fallback only covers null/undefined), not just the prefix. The
// interior also rejects \r/\n/\t because sanitizeMimeForPlaceholder
// normalizes them to spaces, so the producer can never emit them inside
// the placeholder — accepting them would let multi-line user text that
// merely starts with the prefix be misclassified as a placeholder. Derived
// from the constant above so producer and consumer cannot drift. A genuine
// user prompt that merely *begins* with the prefix is NOT a placeholder and
// must keep counting as user text wherever this predicate is used.
//
// 日本語
// このモジュールが出力するプレースホルダーの「完全な形」
// （`${MICROCOMPACT_CLEARED_IMAGE_PREFIX} ${mime}]`）にマッチする。接頭辞だけではない。
// mime は `]` を含まないようサニタイズ済みで、空文字の場合もある ―
// sanitizeMimeForPlaceholder は空・空白のみ・括弧のみの mimeType に対して '' を返し、
// 生成側の `??` フォールバックは null/undefined しかカバーしないため。
// 内部では \r/\n/\t も拒否する。sanitizeMimeForPlaceholder がそれらを空白に正規化するので
// 生成側がプレースホルダー内に出力することはありえず、受け入れてしまうと、たまたま
// 接頭辞で始まる複数行のユーザーテキストがプレースホルダーと誤判定されるため。
// 上の定数から正規表現を組み立てるので、生成側と判定側がずれることはない。
// 接頭辞で「始まるだけ」の本物のユーザープロンプトはプレースホルダーではなく、
// この判定関数を使うすべての場所でユーザーテキストとして数えられ続けなければならない。
// 【補足】replace(/[.*+?^${}()|[\]\\]/g, '\\$&') は正規表現の特殊文字をエスケープする定番の書き方。
const CLEARED_MEDIA_PLACEHOLDER_RE = new RegExp(
  `^${MICROCOMPACT_CLEARED_IMAGE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} [^\\]\\r\\n\\t]*\\]$`,
);

// 【補足】テキストがマイクロコンパクションで置き換えたメディアのプレースホルダーかを判定する。
// packages/core/src/services/api-user-prompt.ts から、本物のユーザー入力と区別するために使われる。
export function isClearedMediaPlaceholder(text: string): boolean {
  return CLEARED_MEDIA_PLACEHOLDER_RE.test(text);
}

// IMPORTANT: any new file-touching tool added here MUST also be added
// to FILE_PATH_TOOLS below, or microcompaction will blank its output
// without reporting the eviction — silently reintroducing issue #4239.
//
// 日本語
// 重要: ここにファイルを扱うツールを新たに追加する場合は、必ず下の FILE_PATH_TOOLS にも
// 追加すること。さもないとマイクロコンパクションがその出力を消去しても追い出しを報告せず、
// issue #4239 を気づかないうちに再発させてしまう。
// 【補足】COMPACTABLE_TOOLS は「結果を丸ごと消去してよいツール」の集合。再実行すれば
// 同じ情報を取り直せる読み取り系・検索系・シェルなどが対象。
const COMPACTABLE_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.SHELL,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.WEB_FETCH,
  ToolNames.WEB_SEARCH,
  ToolNames.READ_MCP_RESOURCE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.SKILL,
  ToolNames.SEARCH_MEMORY,
]);

// 【補足】メモリ（search_memory ツールで取得する保存済み知識）の本文を特定するキー。
// memoryRef が参照名、mtimeMs が版（ファイル更新時刻）を表す。
export interface MemoryBodyVersion {
  memoryRef: string;
  mtimeMs: number;
}

// 【補足】ある search_memory 結果に含まれていた本文の一部分（start〜end、全体長 total）。
// `extends` でインターフェースを継承できるのは Java と同様。
interface MemoryBodySlice extends MemoryBodyVersion {
  start: number;
  end: number;
  total: number;
}

// 【補足】functionResponse が search_memory の結果なら、その JSON 出力をパースして
// 含まれる本文スライスの一覧を返す。戻り値の意味:
//   - [] : search_memory 以外、または本文を含まない形式
//   - undefined : search_memory だが出力をパースできない（呼び出し側は「復元不能」として数える）
function getMemoryBodySlicesForResponse(
  part: Part | undefined,
  callIdentityById: ToolCallIdentityById,
): MemoryBodySlice[] | undefined {
  if (
    getResponseToolIdentity(part, callIdentityById)?.name !==
    ToolNames.SEARCH_MEMORY
  )
    return [];
  const output = part?.functionResponse?.response?.['output'];
  if (typeof output !== 'string') return undefined;
  try {
    const parsed = JSON.parse(output) as {
      mode?: unknown;
      results?: Array<{
        ref?: unknown;
        version?: unknown;
        content?: unknown;
        range?: { start?: unknown; end?: unknown; total?: unknown };
      }>;
    };
    if (
      (parsed.mode !== 'fetch' && parsed.mode !== 'search') ||
      !Array.isArray(parsed.results)
    ) {
      return [];
    }
    return parsed.results
      .filter(
        (result) =>
          typeof result.ref === 'string' &&
          typeof result.version === 'number' &&
          typeof result.content === 'string' &&
          result.content.length > 0 &&
          typeof result.range?.start === 'number' &&
          typeof result.range.end === 'number' &&
          typeof result.range.total === 'number',
      )
      .map((result) => ({
        memoryRef: result.ref as string,
        mtimeMs: result.version as number,
        start: result.range!.start as number,
        end: result.range!.end as number,
        total: result.range!.total as number,
      }));
  } catch {
    return undefined;
  }
}

function memoryBodyVersionKey(body: MemoryBodyVersion): string {
  return `${body.memoryRef}\0${body.mtimeMs}`;
}

// 【補足】履歴中に「全体が揃って」残っているメモリ本文の一覧を返す。
// 同じ版の本文スライスを開始位置順に並べ、0 から total まで隙間なく覆えているものだけを採用する。
// packages/core/src/core/client.ts から、どのメモリ本文が履歴に残っているかの判定に使われる。
export function collectResidentMemoryBodies(
  history: Content[],
): MemoryBodyVersion[] {
  const slicesByVersion = new Map<string, MemoryBodySlice[]>();
  const callIdentityById = buildToolCallIdentityById(history);
  for (const content of history) {
    for (const part of content.parts ?? []) {
      for (const slice of getMemoryBodySlicesForResponse(
        part,
        callIdentityById,
      ) ?? []) {
        const key = memoryBodyVersionKey(slice);
        const slices = slicesByVersion.get(key) ?? [];
        slices.push(slice);
        slicesByVersion.set(key, slices);
      }
    }
  }
  const complete: MemoryBodyVersion[] = [];
  for (const slices of slicesByVersion.values()) {
    const sorted = [...slices].sort((a, b) => a.start - b.start);
    const first = sorted[0];
    if (!first || first.start !== 0) continue;
    let coveredUntil = 0;
    for (const slice of sorted) {
      if (slice.total !== first.total || slice.start > coveredUntil) break;
      coveredUntil = Math.max(coveredUntil, slice.end);
    }
    if (coveredUntil >= first.total) {
      complete.push({ memoryRef: first.memoryRef, mtimeMs: first.mtimeMs });
    }
  }
  return complete;
}

/**
 * Tools whose blanked output drops a file's bytes from history. We
 * report their path so the caller can disarm just that file's
 * fast-path (issue #4239) instead of wiping the whole cache. All three
 * take the target as a `file_path` arg.
 *
 * 日本語
 * 出力を消去すると、そのファイルの内容（バイト列）が履歴から失われるツール。
 * キャッシュ全体を消すのではなく、そのファイルの高速経路だけを解除できるよう
 * 呼び出し側にパスを報告する（issue #4239）。3 つとも対象ファイルを
 * `file_path` 引数で受け取る。
 * 【補足】llm-chat.ts や packages/cli/src/ui/opentui/live-session.ts からも参照される。
 */
export const FILE_PATH_TOOLS = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
]);

// 【補足】ツール呼び出しの「正体」（正規化したツール名と引数）。
interface ToolCallIdentity {
  name: string;
  args: Record<string, unknown>;
}

// 【補足】functionCall.id → その id を持つ呼び出しの正体一覧。同じ id が再利用されることが
// あるため配列で持つ。functionResponse 側にはツール名しか無い（tool_call 経由だと
// 実ツール名すら分からない）ので、要求側の functionCall から引数を引くために使う。
type ToolCallIdentityById = Map<string, ToolCallIdentity[]>;

// 【補足】値がプレーンなオブジェクトならそのまま、そうでなければ空オブジェクトを返す安全なキャスト。
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function resolveTrackedToolName(name: string): string {
  // History parts are unvalidated: a malformed bridged entry may carry a
  // truthy non-string name, and canonical.toLowerCase() would throw on it.
  // 履歴の part は検証されていない: 不正なブリッジ経由のエントリは文字列でない truthy な
  // name を持つことがあり、その場合 canonical.toLowerCase() が例外を投げてしまう。
  // 【補足】この関数はツール名を正規名（canonicalToolName）にした上で、大文字小文字を無視して
  // 追跡対象ツール名（COMPACTABLE_TOOLS と tool_call）に一致すればその表記に揃える。
  if (typeof name !== 'string' || name === '') return name;
  const canonical = canonicalToolName(name);
  const lower = canonical.toLowerCase();
  let match = canonical;
  for (const candidate of [...COMPACTABLE_TOOLS, ToolNames.TOOL_CALL]) {
    if (candidate.toLowerCase() === lower) {
      match = candidate;
    }
  }
  return match;
}

// 【補足】functionCall からツールの正体を取り出す。汎用ラッパーツール tool_call 経由の呼び出しは
// args.name に実ツール名、args.arguments に実引数が入っているので、それを展開して返す。
// `NonNullable<T>` は T から null/undefined を除いた型。llm-chat.ts からも使われる。
export function getFunctionCallIdentity(
  call: NonNullable<Part['functionCall']>,
): ToolCallIdentity | undefined {
  if (!call.name) return undefined;
  const name = resolveTrackedToolName(call.name);
  const args = asRecord(call.args);
  if (name !== ToolNames.TOOL_CALL) {
    return { name, args };
  }
  const targetName = args['name'];
  if (typeof targetName !== 'string') return undefined;
  return {
    name: resolveTrackedToolName(targetName),
    args: asRecord(args['arguments']),
  };
}

/**
 * Recorded for a call that has an id but whose identity could not be parsed.
 * Dropping it would let the unanimity check in getResponseToolIdentity pass
 * on incomplete evidence; the sentinel makes the check fail closed instead,
 * so a reused id with an unparseable sibling is never compacted on a guess
 * (the over-disarm rule above, issue #4239).
 *
 * 日本語
 * id はあるが正体をパースできなかった呼び出しに対して記録する値。これを捨ててしまうと、
 * getResponseToolIdentity の「全員一致」チェックが不完全な証拠で通ってしまう。
 * この番兵値（sentinel）があればチェックは安全側（fail closed）に倒れ、
 * パース不能な兄弟を持つ再利用 id が推測で圧縮されることはない
 * （上記の「過剰に解除する」ルール、issue #4239）。
 */
const UNPARSEABLE_CALL_IDENTITY: ToolCallIdentity = {
  name: '__unparseable__',
  args: {},
};

// 【補足】履歴中の model ロールの functionCall をすべて走査し、id → 正体一覧のマップを作る。
function buildToolCallIdentityById(history: Content[]): ToolCallIdentityById {
  const map: ToolCallIdentityById = new Map();
  for (const content of history) {
    if (content.role !== 'model' || !content.parts) continue;
    for (const part of content.parts) {
      const call = part.functionCall;
      if (!call?.id) continue;
      const identity =
        getFunctionCallIdentity(call) ?? UNPARSEABLE_CALL_IDENTITY;
      const existing = map.get(call.id);
      if (existing) existing.push(identity);
      else map.set(call.id, [identity]);
    }
  }
  return map;
}

// 【補足】functionResponse の part から、どのツールの結果かを判定する。
// - 通常のツール: response.name をそのまま使う（引数は不明なので空）
// - tool_call 経由: response.id で対応する functionCall を引き、同じ id の呼び出しが
//   すべて同じツール名のときだけ（全員一致）その正体を返す。曖昧なら undefined（= 圧縮対象外）。
function getResponseToolIdentity(
  part: Part | undefined,
  callIdentityById: ToolCallIdentityById,
): ToolCallIdentity | undefined {
  const response = part?.functionResponse;
  if (!response?.name) return undefined;
  const name = resolveTrackedToolName(response.name);
  if (name !== ToolNames.TOOL_CALL) return { name, args: {} };
  if (response.id) {
    const identities = callIdentityById.get(response.id);
    if (
      identities?.length &&
      identities.every((identity) => identity.name === identities[0]!.name)
    ) {
      return identities[identities.length - 1];
    }
  }
  return undefined;
}

/**
 * Build a `callId → file_path[]` map for every file-tool call. The path
 * lives on the request-side tool args (inside `tool_call.arguments` for a
 * bridged call), not on the
 * `functionResponse` microcompaction blanks, so this is the only way
 * to recover which file a cleared result referred to. Calls missing an
 * id or file_path are absent (the caller treats that as unresolvable).
 *
 * Paths accumulate per id rather than overwrite: if a (malformed or
 * resumed) history reuses a `functionCall.id` across different files,
 * disarming *all* candidate paths is the safe choice — over-disarming
 * costs at most a redundant re-read, whereas keeping the wrong file
 * armed would resurrect the dangling-placeholder hazard (issue #4239).
 *
 * 日本語
 * すべてのファイル系ツール呼び出しについて `callId → file_path[]` のマップを作る。
 * パスは要求側のツール引数（ブリッジ経由の呼び出しなら `tool_call.arguments` の中）にあり、
 * マイクロコンパクションが消去する `functionResponse` 側には無い。そのため、消去した結果が
 * どのファイルを指していたかを復元する唯一の方法がこれである。id や file_path が
 * 欠けた呼び出しはマップに入らない（呼び出し側はそれを「復元不能」として扱う）。
 *
 * パスは id ごとに上書きせず蓄積する: （不正な、または再開された）履歴が異なるファイルに
 * 対して同じ `functionCall.id` を再利用している場合、候補パスを「すべて」解除するのが
 * 安全な選択である ― 過剰な解除のコストはせいぜい冗長な再読み込み 1 回だが、
 * 誤ったファイルを有効なままにすると、宙に浮いたプレースホルダーの危険が再発する（issue #4239）。
 *
 * 【補足】「高速経路（fast-path）」とは、ファイル読み込みキャッシュが「前回読んだ内容から
 * 変わっていない」とモデルに伝えて本文の再送を省く仕組み。履歴から本文が消えているのに
 * この経路が有効だと、モデルは参照先の無い「変更なし」だけを受け取ってしまう。
 */
function buildCallIdToFilePath(
  callIdentityById: ToolCallIdentityById,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [callId, identities] of callIdentityById) {
    for (const identity of identities) {
      if (!FILE_PATH_TOOLS.has(identity.name)) continue;
      const filePath = identity.args['file_path'];
      if (typeof filePath === 'string' && filePath.length > 0) {
        const existing = map.get(callId);
        if (existing) existing.push(filePath);
        else map.set(callId, [filePath]);
      }
    }
  }
  return map;
}

// --- Trigger evaluation ---
// --- トリガーの評価 ---

/**
 * Check whether the time-based trigger should fire.
 *
 * A toolResultsThresholdMinutes of -1 means disabled (never clear).
 *
 * 日本語
 * 時間基準のトリガーを発火すべきか判定する。
 *
 * toolResultsThresholdMinutes が -1 なら無効（消去しない）を意味する。
 *
 * 【補足】最後の API 応答完了からしきい値（既定 60 分）以上経過していれば { gapMs } を返し、
 * そうでなければ null。長時間アイドル後はプロバイダー側のプロンプトキャッシュが切れている
 * 可能性が高く、履歴を書き換えてもキャッシュ効率を損なわないため、このタイミングで消去する【推測】。
 * 実装上は -1 に限らず負の値はすべて無効扱い。
 */
export function evaluateTimeBasedTrigger(
  lastApiCompletionTimestamp: number | null,
  settings: ClearContextOnIdleSettings,
): { gapMs: number } | null {
  const thresholdMin = settings.toolResultsThresholdMinutes ?? 60;
  // -1 means disabled
  // -1 は無効を意味する
  if (thresholdMin < 0) {
    return null;
  }
  if (lastApiCompletionTimestamp === null) {
    return null;
  }
  const thresholdMs = thresholdMin * 60_000;
  const gapMs = Date.now() - lastApiCompletionTimestamp;
  if (!Number.isFinite(gapMs) || gapMs < thresholdMs) {
    return null;
  }
  return { gapMs };
}

// --- Collection ---
// --- 収集（コレクション） ---

// 【補足】圧縮対象 part の種類（詳細は collectCompactablePartRefs の JSDoc を参照）。
type PartKind = 'tool' | 'media' | 'nested-media';

/** Pointer to a single compactable part. （圧縮可能な 1 つの part を指すポインタ。） */
// 【補足】history[contentIndex].parts[partIndex] の位置を表す。
interface PartRef {
  contentIndex: number;
  partIndex: number;
  kind: PartKind;
}

// 【補足】種類ごとに分けて集めた PartRef。種類ごとに keepRecent（直近いくつ残すか）を適用する。
interface CollectedRefs {
  tool: PartRef[];
  media: PartRef[];
  nestedMedia: PartRef[];
}

// 【補足】read_file 結果を消去せず残すべきファイルかを判定するコールバックの型
// （関数型エイリアス。Java の関数型インターフェース Predicate<String> に相当）。
export type PreserveReadFileResult = (filePath: string) => boolean;

// 【補足】PartRef を Set/Map のキーにするための文字列化（JS の Set はオブジェクトを参照で比較するため）。
function refKey(r: PartRef): string {
  return `${r.contentIndex}:${r.partIndex}`;
}

// 【補足】functionResponse.parts（qwen-code 独自拡張）に画像・ドキュメントなどのメディアが含まれるか。
function hasNestedMedia(part: Part): boolean {
  const nested = (part.functionResponse as { parts?: unknown } | undefined)
    ?.parts;
  if (!Array.isArray(nested)) return false;
  return (nested as Part[]).some((p) => !!(p.inlineData || p.fileData));
}

/**
 * Collect references to individual compactable parts across the
 * history, in encounter order, grouped by kind:
 *
 * - `tool`: functionResponse parts produced by compactable tools — the
 *   whole result (including any nested media) is cleared as a unit.
 * - `media`: top-level `inlineData` / `fileData` parts under user-role
 *   messages (e.g. attachments pasted via @reference).
 * - `nested-media`: `functionResponse` parts from NON-compactable tools
 *   that carry images / documents on `functionResponse.parts`. Only the
 *   nested media is dropped; the tool's text output is preserved.
 *
 * Per-part counting means keepRecent applies to individual results even
 * when multiple are batched into one Content message. Each kind has
 * its own `keepRecent` budget so configuring
 * `toolResultsNumToKeep: 1` keeps 1 tool result AND 1 media item, not
 * 1 entry total across the combined list.
 *
 * 日本語
 * 履歴全体から、圧縮可能な個々の part への参照を出現順に集め、種類ごとにまとめる:
 *
 * - `tool`: 圧縮可能なツールが生成した functionResponse の part ― 結果全体
 *   （入れ子のメディアも含む）を 1 単位として消去する。
 * - `media`: user ロールのメッセージ直下にある `inlineData` / `fileData` の part
 *   （例: @参照で貼り付けた添付ファイル）。
 * - `nested-media`: 圧縮「不可」のツールの `functionResponse` で、`functionResponse.parts` に
 *   画像やドキュメントを持つもの。入れ子のメディアだけを削除し、ツールのテキスト出力は残す。
 *
 * part 単位で数えるので、複数の結果が 1 つの Content メッセージにまとめられていても
 * keepRecent は個々の結果に適用される。種類ごとに独自の `keepRecent` 枠があるため、
 * `toolResultsNumToKeep: 1` と設定するとツール結果 1 件「かつ」メディア 1 件が残る
 * （合算リスト全体で 1 件ではない）。
 *
 * 【補足】preserveReadFileResult が渡された場合、保護対象ファイルの read_file 結果は tool から除外する。
 */
function collectCompactablePartRefs(
  history: Content[],
  callIdentityById: ToolCallIdentityById,
  preserveReadFileResult?: PreserveReadFileResult,
): CollectedRefs {
  const tool: PartRef[] = [];
  const media: PartRef[] = [];
  const nestedMedia: PartRef[] = [];
  for (let ci = 0; ci < history.length; ci++) {
    const content = history[ci]!;
    if (content.role !== 'user' || !content.parts) continue;
    for (let pi = 0; pi < content.parts.length; pi++) {
      const part = content.parts[pi]!;
      const fnName = getResponseToolIdentity(part, callIdentityById)?.name;
      if (fnName && COMPACTABLE_TOOLS.has(fnName)) {
        tool.push({ contentIndex: ci, partIndex: pi, kind: 'tool' });
      } else if (part.functionResponse && hasNestedMedia(part)) {
        // Non-compactable tool result with media attached — clear only
        // the nested media so the tool's text output survives.
        // メディアが付いた圧縮不可ツールの結果 ― ツールのテキスト出力が残るよう、
        // 入れ子のメディアだけを消去対象にする。
        nestedMedia.push({
          contentIndex: ci,
          partIndex: pi,
          kind: 'nested-media',
        });
      } else if (part.inlineData || part.fileData) {
        media.push({ contentIndex: ci, partIndex: pi, kind: 'media' });
      }
    }
  }
  if (!preserveReadFileResult) {
    return { tool, media, nestedMedia };
  }

  const preservedRefs = buildPreservedReadRefs(
    history,
    tool,
    callIdentityById,
    preserveReadFileResult,
  );
  return {
    tool: tool.filter((ref) => !preservedRefs.has(refKey(ref))),
    media,
    nestedMedia,
  };
}

// --- Helpers ---
// --- ヘルパー関数 ---

/** True when the functionResponse carries an error (not a success output). （functionResponse が成功出力ではなくエラーを持つとき true。） */
// 【補足】エラー結果は小さく、モデルが失敗理由を知るのに必要なので消去しない。
function isErrorResponse(part: Part): boolean {
  return part.functionResponse?.response?.['error'] !== undefined;
}

/**
 * Approximate "tokens saved" per cleared part. Used only for metadata
 * reporting (`MicrocompactMeta.tokensSaved`) and the
 * `if (tokensSaved === 0) return { history }` short-circuit, so the
 * value just needs to be roughly proportional to the part's real cost
 * — exactness is not required.
 *
 * Image/document parts use a fixed budget rather than base64 length
 * divided by 4: a 1 MB inline PNG occupies ~1,280 visual tokens on
 * Qwen-VL, not ~350K. Using base64 length would inflate `tokensSaved`
 * by orders of magnitude and is inconsistent with how the slimming
 * module's `estimatePartChars` treats the same content.
 *
 * 日本語
 * 消去した part 1 つあたりの「節約トークン数」の概算。メタデータ報告
 * （`MicrocompactMeta.tokensSaved`）と `if (tokensSaved === 0) return { history }` の
 * 早期リターンにしか使わないので、値は part の実コストにおおよそ比例していればよく、
 * 正確さは求めない。
 *
 * 画像・ドキュメントの part は、base64 長を 4 で割るのではなく固定値を使う:
 * 1 MB のインライン PNG は Qwen-VL で約 1,280 視覚トークンであり、約 35 万ではない。
 * base64 長を使うと `tokensSaved` が桁違いに膨らみ、スリム化モジュールの
 * `estimatePartChars` による同じ内容の扱いとも矛盾する。
 */
const MEDIA_PART_TOKEN_ESTIMATE = 1600;

// 【補足】part のトークン数を概算する。テキスト出力は「4 文字 ≒ 1 トークン」の経験則で換算し、
// メディアは 1 件あたり MEDIA_PART_TOKEN_ESTIMATE とする。
function estimatePartTokens(part: Part): number {
  if (part.functionResponse?.response) {
    let total = 0;
    const output = part.functionResponse.response['output'];
    if (typeof output === 'string') {
      total += Math.ceil(output.length / 4);
    }
    // Tool results may carry nested media on `functionResponse.parts`
    // (see `coreToolScheduler.createFunctionResponsePart`).
    // ツール結果は `functionResponse.parts` に入れ子のメディアを持つことがある
    // （`coreToolScheduler.createFunctionResponsePart` を参照）。
    total += estimateNestedMediaTokens(part);
    return total;
  }
  if (part.inlineData || part.fileData) {
    return MEDIA_PART_TOKEN_ESTIMATE;
  }
  return 0;
}

/** Token estimate for the media nested on `functionResponse.parts`, excluding the text output. （`functionResponse.parts` に入れ子になったメディアのトークン概算。テキスト出力は含まない。） */
function estimateNestedMediaTokens(part: Part): number {
  const nested = (part.functionResponse as { parts?: unknown } | undefined)
    ?.parts;
  if (!Array.isArray(nested)) return 0;
  let total = 0;
  for (const inner of nested as Part[]) {
    if (inner.inlineData || inner.fileData) {
      total += MEDIA_PART_TOKEN_ESTIMATE;
    }
  }
  return total;
}

/** Defensive guard against re-clearing if a future change reshapes a cleared part into a collectable form. （将来の変更で消去済み part が収集可能な形に変わった場合でも二重消去しないための防御的ガード。） */
function isAlreadyCleared(part: Part): boolean {
  return (
    part.functionResponse?.response?.['output'] === MICROCOMPACT_CLEARED_MESSAGE
  );
}

// 【補足】functionResponse から parts（入れ子メディア）だけを取り除いた新しいオブジェクトを返す。
// 分割代入の残余（rest）構文 `{ parts: _x, ...rest }` で「parts 以外のプロパティ」を取り出している
// （元オブジェクトは変更しない＝イミュータブルな更新）。
function stripNestedMedia(
  fnResp: NonNullable<Part['functionResponse']>,
): NonNullable<Part['functionResponse']> {
  // `parts` isn't declared on the standard FunctionResponse type but is
  // a qwen-code extension — see `coreToolScheduler.createFunctionResponsePart`.
  // `parts` は標準の FunctionResponse 型には宣言されていないが、qwen-code 独自の拡張である
  // ― `coreToolScheduler.createFunctionResponsePart` を参照。
  const { parts: _droppedNested, ...rest } = fnResp as typeof fnResp & {
    parts?: unknown;
  };
  return rest;
}

function getPart(history: Content[], ref: PartRef): Part | undefined {
  return history[ref.contentIndex]?.parts?.[ref.partIndex];
}

/**
 * The text output of a tool result this module may clear, and whether it is a
 * persisted-output stub. `persisted` separates a stub the truncation path
 * already paid to make small from an ordinary result: only the former is worth
 * protecting from clearing on the idle path, because no `keepRecent` slot is
 * reserved for it. Both kinds report their full resident length, so `chars` is
 * only safe to read as "reclaimable" when `persisted` is false.
 *
 * 日本語
 * このモジュールが消去しうるツール結果のテキスト出力の長さと、それが「永続化出力スタブ
 * （persisted-output stub）」かどうかを返す。`persisted` は、切り詰め処理が既にコストを払って
 * 小さくしたスタブと通常の結果を区別する: idle 経路で消去から保護する価値があるのは前者だけである。
 * なぜならスタブには `keepRecent` の枠が確保されないため。どちらも現在履歴に常駐している長さを
 * 報告するので、`chars` を「回収可能量」として読んでよいのは `persisted` が false のときだけ。
 *
 * 【補足】永続化出力スタブ: 巨大なツール出力の本体をファイルへ退避し、履歴には
 * 「保存先パス + プレビュー」だけを残したもの（packages/core/src/tools/truncation.ts）。
 * 対象外（ツール不明・圧縮不可・エラー・消去済み・出力が文字列でない）なら { chars: 0 } を返す。
 */
function getClearableToolOutput(
  part: Part | undefined,
  callIdentityById: ToolCallIdentityById,
): { chars: number; persisted: boolean } {
  const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
  if (
    !part ||
    !toolName ||
    !COMPACTABLE_TOOLS.has(toolName) ||
    isErrorResponse(part) ||
    isAlreadyCleared(part)
  ) {
    return { chars: 0, persisted: false };
  }
  const output = part.functionResponse?.response?.['output'];
  if (typeof output !== 'string') return { chars: 0, persisted: false };
  // A persisted-output stub has already had its oversized content moved to
  // a file; the model keeps recovering it by paging that file back in. Clearing
  // the stub would destroy the only reference to the saved bytes, so its text
  // is never clearable. Protection keys on that reference, not on the resident
  // text being small: producers budget their own previews, and `web_fetch`'s
  // failed-summarizer fallback keeps as much as ~98K chars behind its saved-path
  // header. Whatever stays resident still joins the size trigger's total below,
  // so an oversized preview keeps the valve honest instead of hiding from it.
  // Truncations without a saved file keep no such reference and stay
  // clearable. Prefer the Part-aware recovery handle because it covers
  // every producer without recognizing their model-visible text. The string
  // fallback remains necessary after JSON serialization or resume drops the
  // non-enumerable handle.
  //
  // 日本語
  // 永続化出力スタブは、巨大な内容が既にファイルへ移されている。モデルはそのファイルを
  // ページ単位で読み戻して内容を取り戻し続ける。スタブを消去すると保存済みバイト列への
  // 唯一の参照が失われるので、そのテキストは決して消去対象にしない。保護の判定は
  // その参照の有無で行い、常駐テキストが小さいかどうかでは行わない: プレビューの大きさは
  // 生成側がそれぞれ決めており、`web_fetch` の要約失敗時フォールバックは保存先パスの
  // ヘッダーの後ろに最大約 9.8 万文字を残す。常駐し続ける分は下のサイズトリガーの合計に
  // 加算されるので、大きすぎるプレビューもバルブ（安全弁）から隠れずに正しく数えられる。
  // 保存ファイルを伴わない切り詰めにはそうした参照が無いので、消去可能のままとする。
  // Part に紐づく回復ハンドル（recovery handle）を優先するのは、モデルに見えるテキストを
  // 識別しなくてもすべての生成元をカバーできるため。文字列判定のフォールバックは、
  // JSON シリアライズや再開（resume）で列挙不可能なハンドルが失われた後のために依然必要。
  if (
    (getToolOutputRecovery(part)?.persistedOutputFiles?.length ?? 0) > 0 ||
    isPersistedOutputStub(output)
  ) {
    // It is not free, though: the preview its producer budgeted stays resident
    // in the prompt. Counting it as zero would take the largest results out of
    // the size trigger's total and let the valve go blind to them, so the
    // resident length is reported here and only the *clearability* differs.
    // ただしタダではない: 生成側が予算内に収めたプレビューはプロンプトに常駐し続ける。
    // これを 0 と数えると最大級の結果がサイズトリガーの合計から外れ、バルブがそれらを
    // 見落としてしまう。そこで常駐長はここで報告し、*消去可能かどうか* だけを区別する。
    return { chars: output.length, persisted: true };
  }
  return { chars: output.length, persisted: false };
}

// 【補足】まだ履歴に追加されていない送信予定の Content（単体または配列）を配列に正規化する。
function normalizePendingContent(
  pendingContent: Content | Content[] | undefined,
): Content[] {
  if (!pendingContent) return [];
  return Array.isArray(pendingContent) ? pendingContent : [pendingContent];
}

// 【補足】サイズトリガーのしきい値（ツール結果の合計文字数）を決める。
// 明示設定があればそれ、時間トリガーが無効化（負）されていれば -1（サイズトリガーも無効）、
// それ以外は既定値 DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD。
function getToolResultsTotalCharsThreshold(
  settings: ClearContextOnIdleSettings,
): number {
  if (settings.toolResultsTotalCharsThreshold !== undefined) {
    return settings.toolResultsTotalCharsThreshold;
  }
  if ((settings.toolResultsThresholdMinutes ?? 0) < 0) {
    return -1;
  }
  return DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD;
}

// 【補足】末尾（最新）から keepRecent 件を「保護する参照」として返す。slice(-n) は末尾 n 件。
function buildKeepRefs(refs: PartRef[], keepRecent: number): Set<string> {
  return new Set(refs.slice(-keepRecent).map(refKey));
}

// 【補足】消去対象を contentIndex → (partIndex → 種類) の 2 段マップに変換し、
// 履歴を走査しながら高速に引けるようにする。
function buildClearMap(
  clearRefs: PartRef[],
): Map<number, Map<number, PartKind>> {
  const clearMap = new Map<number, Map<number, PartKind>>();
  for (const ref of clearRefs) {
    let parts = clearMap.get(ref.contentIndex);
    if (!parts) {
      parts = new Map();
      clearMap.set(ref.contentIndex, parts);
    }
    parts.set(ref.partIndex, ref.kind);
  }
  return clearMap;
}

// 【補足】ファイル系ツールの結果 part から、対象ファイルのパス一覧（重複除去済み）を復元する。
// 復元できなければ undefined。
function getFilePathsForResponse(
  part: Part | undefined,
  callIdToFilePath: Map<string, string[]>,
  callIdentityById: ToolCallIdentityById,
): string[] | undefined {
  const response = part?.functionResponse;
  const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
  if (!response?.id || !toolName || !FILE_PATH_TOOLS.has(toolName)) {
    return undefined;
  }
  const paths = callIdToFilePath.get(response.id);
  return paths && paths.length > 0 ? [...new Set(paths)] : undefined;
}

// 【補足】成功した read_file 結果のうち、対象パスがすべて preserveReadFileResult で
// 「保護すべき」と判定されたもの（例: 管理対象のメモリファイル）の参照キー集合を返す。
function buildPreservedReadRefs(
  history: Content[],
  refs: PartRef[],
  callIdentityById: ToolCallIdentityById,
  preserveReadFileResult: PreserveReadFileResult,
): Set<string> {
  const callIdToFilePath = buildCallIdToFilePath(callIdentityById);
  const preserved = new Set<string>();
  for (const ref of refs) {
    const part = getPart(history, ref);
    if (
      !part ||
      getResponseToolIdentity(part, callIdentityById)?.name !==
        ToolNames.READ_FILE ||
      isErrorResponse(part)
    ) {
      continue;
    }
    const paths = getFilePathsForResponse(
      part,
      callIdToFilePath,
      callIdentityById,
    );
    if (
      paths &&
      paths.length > 0 &&
      paths.every((filePath) => preserveReadFileResult(filePath))
    ) {
      preserved.add(refKey(ref));
    }
  }
  return preserved;
}

// 【補足】保護（keep）される結果のうち、ファイルの完全な現内容が履歴に残っていると
// 証明できるパスの集合を返す。ここに入ったパスは、同じファイルの古い結果を消去しても
// 高速経路を解除しなくてよい。
function buildKeptFilePaths(
  history: Content[],
  refs: PartRef[],
  keepRefs: Set<string>,
  callIdToFilePath: Map<string, string[]>,
  callIdentityById: ToolCallIdentityById,
): Set<string> {
  const kept = new Set<string>();
  for (const ref of refs) {
    if (!keepRefs.has(refKey(ref))) continue;
    const part = getPart(history, ref);
    if (!part || isErrorResponse(part) || isAlreadyCleared(part)) continue;
    // Only write_file results anchor the file's complete current bytes:
    // the functionCall carries the full `content` on a model-role part
    // microcompaction never blanks. read_file results can be cache-hit
    // placeholders or partial slices, and edit results carry only an
    // old/new snippet while still setting the cache's sticky full-read
    // flags — neither proves the file stays resident (issue #4239).
    //
    // 日本語
    // ファイルの完全な現内容の拠り所になるのは write_file の結果だけ:
    // その functionCall は完全な `content` を、マイクロコンパクションが決して消去しない
    // model ロールの part に持っている。read_file の結果はキャッシュヒット時のプレースホルダーや
    // 部分的な切り出しのことがあり、edit の結果は旧/新の断片しか持たないのにキャッシュの
    // 「全体読み込み済み」フラグを立てたままにする ― どちらもファイルが履歴に常駐していることの
    // 証明にならない（issue #4239）。
    if (
      getResponseToolIdentity(part, callIdentityById)?.name !==
      ToolNames.WRITE_FILE
    ) {
      continue;
    }
    const paths = getFilePathsForResponse(
      part,
      callIdToFilePath,
      callIdentityById,
    );
    // If an id maps to multiple possible paths, a kept result cannot prove
    // which file is still resident. Keep the #4239-safe behavior and do not
    // let it protect any candidate path from disarming.
    // 1 つの id が複数のパス候補に対応する場合、保護された結果からはどのファイルが
    // 常駐しているか証明できない。#4239 に対して安全な挙動を保ち、どの候補パスも
    // 解除から守らないようにする。
    if (paths?.length === 1) {
      kept.add(paths[0]!);
    }
  }
  return kept;
}

// 【補足】サイズトリガーによる消去計画。clearRefs が消去対象、keepToolRefs が保護対象、
// *Chars 系は消去前後の合計文字数や送信予定分、しきい値・目標水位（low watermark）を表す。
interface SizeClearPlan {
  clearRefs: PartRef[];
  toolRefs: PartRef[];
  keepToolRefs: Set<string>;
  toolResultCharsBefore: number;
  toolResultCharsAfter: number;
  pendingToolResultChars: number;
  toolResultsTotalCharsThreshold: number;
  toolResultsLowWatermark: number;
}

// 【補足】サイズトリガーの消去計画を立てる。手順:
//   1. しきい値が無効なら null
//   2. 履歴 + 送信予定（pending）を仮想履歴として、ツール結果の合計文字数を数える
//   3. 合計がしきい値以下なら null（何もしない）
//   4. 直近 keepRecent 件（確定済み・消去可能なもの）を保護し、古いものから順に
//      合計がしきい値の半分（low watermark）を下回るまで消去対象に加える
//   5. 永続化スタブに付いた入れ子メディアも消去対象に加える
// 送信予定の結果は合計には数えるが消去はしない（まだ履歴に入っていないため）。
function planSizeBasedClearing(
  history: Content[],
  settings: ClearContextOnIdleSettings,
  keepRecent: number,
  pendingContent: Content | Content[] | undefined,
  preserveReadFileResult?: PreserveReadFileResult,
): SizeClearPlan | null {
  const threshold = getToolResultsTotalCharsThreshold(settings);
  if (!Number.isFinite(threshold) || threshold < 0) {
    return null;
  }
  // Clear down to half the threshold, not just below it: stopping at the
  // threshold leaves the total riding the limit, so every subsequent turn
  // re-triggers and rewrites one more old result, breaking the provider
  // prompt-cache prefix on every request. The watermark is a best-effort
  // target — protected results may keep the total above it.
  //
  // 日本語
  // しきい値をわずかに下回るまでではなく、しきい値の半分まで消去する: しきい値で止めると
  // 合計が上限すれすれに張り付き、以降のターンごとに再発火して古い結果をもう 1 つずつ
  // 書き換えることになり、毎リクエストでプロバイダーのプロンプトキャッシュの接頭辞（prefix）を
  // 壊してしまう。この水位はベストエフォートの目標であり、保護された結果によって
  // 合計がそれを上回ったままになることもある。
  const lowWatermark = Math.floor(threshold / 2);

  const pending = normalizePendingContent(pendingContent);
  const virtualHistory =
    pending.length > 0 ? [...history, ...pending] : history;
  const callIdentityById = buildToolCallIdentityById(virtualHistory);
  const { tool } = collectCompactablePartRefs(virtualHistory, callIdentityById);
  const charsByRef = new Map<string, number>();
  let totalChars = 0;
  let pendingChars = 0;
  for (const ref of tool) {
    const { chars, persisted } = getClearableToolOutput(
      getPart(virtualHistory, ref),
      callIdentityById,
    );
    if (chars <= 0) continue;
    // A persisted-output stub occupies the prompt like any other result, so it
    // joins the total the trigger reads; it just never joins `charsByRef`,
    // which is the set the clearing loop can spend.
    // 永続化出力スタブも他の結果と同様にプロンプトを占有するので、トリガーが読む合計には加える。
    // ただし消去ループが使える（消去できる）集合である `charsByRef` には決して入れない。
    totalChars += chars;
    if (!persisted) {
      charsByRef.set(refKey(ref), chars);
    }
    if (ref.contentIndex >= history.length) {
      pendingChars += chars;
    }
  }
  if (totalChars <= threshold) {
    return null;
  }

  const preservedToolRefs = preserveReadFileResult
    ? buildPreservedReadRefs(
        virtualHistory,
        tool,
        callIdentityById,
        preserveReadFileResult,
      )
    : new Set<string>();
  const compactableToolRefs = tool.filter(
    (ref) => !preservedToolRefs.has(refKey(ref)),
  );
  // keepRecent protects the most-recent committed results that are
  // actually at risk of clearing — refs present in charsByRef (positive,
  // successful, uncleared output). Zero-char refs (errors, prior
  // placeholders, empty output) are never cleared, so letting them absorb
  // protection slots would strand real recent outputs unprotected.
  // Pending refs are excluded entirely: they are uncleared by
  // construction (contentIndex guard below), and a pending read_file
  // result may be a cache-hit placeholder rather than file bytes, so it
  // must not vouch for path residency either — an over-disarm only costs
  // a redundant re-read (issue #4239).
  //
  // 日本語
  // keepRecent は、実際に消去される恐れのある直近の確定済み結果 ― つまり charsByRef に
  // 存在する参照（正の長さを持つ、成功した、未消去の出力）― を保護する。長さ 0 の参照
  // （エラー、既存のプレースホルダー、空出力）は決して消去されないので、それらに保護枠を
  // 使わせると、本当に直近の出力が保護されずに取り残される。
  // 送信予定（pending）の参照は完全に除外する: 構造上消去されないし（下の contentIndex のガード）、
  // 送信予定の read_file 結果はファイル内容ではなくキャッシュヒット時のプレースホルダーかも
  // しれないので、パスの常駐を保証する根拠にもならない ― 過剰な解除のコストは
  // 冗長な再読み込み 1 回だけである（issue #4239）。
  const keepToolRefs = buildKeepRefs(
    compactableToolRefs.filter(
      (ref) => ref.contentIndex < history.length && charsByRef.has(refKey(ref)),
    ),
    keepRecent,
  );
  const clearRefs: PartRef[] = [];
  let remainingChars = totalChars;
  for (const ref of compactableToolRefs) {
    if (remainingChars <= lowWatermark) break;

    const key = refKey(ref);
    const chars = charsByRef.get(key) ?? 0;
    if (
      chars <= 0 ||
      ref.contentIndex >= history.length ||
      keepToolRefs.has(key)
    ) {
      continue;
    }

    clearRefs.push(ref);
    remainingChars -= chars;
  }

  // Persisted stubs are not spendable — their text is the only reference to
  // the saved bytes — but nested media on such a part is not part of that
  // reference and is re-sent on every request. The idle path reaches the
  // media-strip branch through the `hasNestedMedia` bypass; without these refs
  // the size trigger would keep reporting a total it refuses to reduce and the
  // inline bytes would stay resident until an idle pass. They add no
  // reclaimable chars, so the spend accounting above (and the reported
  // before/after totals) is unchanged; the clearing loop strips only the media
  // and leaves the stub text intact.
  //
  // 日本語
  // 永続化スタブは消費できない（そのテキストが保存済みバイト列への唯一の参照のため）が、
  // そうした part に付いた入れ子メディアはその参照の一部ではなく、毎リクエストで再送される。
  // idle 経路は `hasNestedMedia` の迂回路でメディア除去の分岐に到達する。これらの参照が無いと、
  // サイズトリガーは減らそうとしない合計を報告し続け、インラインのバイト列は idle 処理まで
  // 常駐し続けてしまう。回収可能な文字数は増えないので、上の消費の計算（および報告する
  // 前後の合計）は変わらない。消去ループはメディアだけを取り除き、スタブのテキストは残す。
  for (const ref of compactableToolRefs) {
    const key = refKey(ref);
    if (ref.contentIndex >= history.length || keepToolRefs.has(key)) continue;
    const part = getPart(virtualHistory, ref);
    if (!part || !hasNestedMedia(part)) continue;
    if (!getClearableToolOutput(part, callIdentityById).persisted) continue;
    clearRefs.push(ref);
  }

  return {
    clearRefs,
    toolRefs: compactableToolRefs,
    keepToolRefs,
    toolResultCharsBefore: totalChars,
    toolResultCharsAfter: remainingChars - pendingChars,
    pendingToolResultChars: pendingChars,
    toolResultsTotalCharsThreshold: threshold,
    toolResultsLowWatermark: lowWatermark,
  };
}

// --- Main entry point ---
// --- メインのエントリーポイント ---

// 【補足】どのトリガーで実行されたか（ファイル冒頭の説明を参照）。
export type MicrocompactTriggerReason = 'force' | 'idle' | 'size';

// 【補足】microcompactHistory() のオプション。
// - force: トリガー判定を飛ばして常に idle と同じ全体消去を行う
// - sizeOnly: 時間トリガーを評価せず、サイズトリガーだけを評価する
// - pendingContent: これから履歴に追加される送信予定の Content（サイズ計算にだけ含める）
// - preserveReadFileResult: 消去せず残す read_file 結果を判定するコールバック
// `?:` はオプショナルプロパティ（省略可能、省略時は undefined）。
export interface MicrocompactOptions {
  force?: boolean;
  sizeOnly?: boolean;
  pendingContent?: Content | Content[];
  preserveReadFileResult?: PreserveReadFileResult;
}

// 【補足】何を消去したかのメタデータ。呼び出し側のログ出力や、ファイルキャッシュ・
// メモリマネージャーへの通知（evictedReadPaths / evictedMemoryBodies など）に使われる。
export interface MicrocompactMeta {
  triggerReason: MicrocompactTriggerReason;
  gapMinutes: number;
  thresholdMinutes: number;
  toolResultCharsBefore?: number;
  toolResultCharsAfter?: number;
  pendingToolResultChars?: number;
  toolResultsTotalCharsThreshold?: number;
  toolResultsLowWatermark?: number;
  /** Count of `tool`-kind results cleared (compactable tool outputs). （消去した `tool` 種別の結果数（圧縮可能ツールの出力）。） */
  toolsCleared: number;
  /** Count of media parts cleared (`media` top-level + `nested-media` under non-compactable tools). （消去したメディア part 数（直下の `media` + 圧縮不可ツール配下の `nested-media`）。） */
  mediaCleared: number;
  /** Count of `tool`-kind results retained (recent-budget protected). （残した `tool` 種別の結果数（直近枠で保護されたもの）。） */
  toolsKept: number;
  /** Count of media parts retained across both media kinds. （両方のメディア種別で残したメディア part 数。） */
  mediaKept: number;
  keepRecent: number;
  tokensSaved: number;
  /** Recovered paths of files whose read/edit/write result was blanked; the caller disarms their fast-path (issue #4239). （read/edit/write の結果を消去したファイルの復元済みパス。呼び出し側がその高速経路を解除する（issue #4239）。） */
  evictedReadPaths: string[];
  /** Memory bodies whose last remaining search_memory result was blanked. （最後に残っていた search_memory 結果が消去されたメモリ本文。） */
  evictedMemoryBodies?: MemoryBodyVersion[];
  /**
   * Count of blanked file results whose path could NOT be recovered
   * (e.g. provider didn't populate `functionCall.id`). Non-zero means
   * the caller MUST fall back to the blanket wipe — an unrecovered
   * armed entry would serve a dangling placeholder.
   *
   * 日本語
   * 消去したファイル結果のうち、パスを復元できなかったものの数
   * （例: プロバイダーが `functionCall.id` を設定しなかった）。0 でない場合、呼び出し側は
   * 必ずキャッシュ全体の消去にフォールバックしなければならない ― 復元できず有効なままの
   * エントリは、参照先の無いプレースホルダーを返してしまうため。
   */
  unresolvedEvictedReads: number;
  /** Count of blanked search_memory results whose body refs could not be recovered. （消去した search_memory 結果のうち、本文の参照を復元できなかったものの数。） */
  unresolvedEvictedMemoryBodies: number;
}

/**
 * Microcompact history: clear old compactable tool results and media when the
 * idle/force trigger fires, or clear old compactable tool results only when
 * the cumulative tool-result size trigger fires.
 *
 * Pass `opts.force: true` to skip trigger checks and always run the full
 * clearing logic (used by `/compress-fast`). Pass `opts.sizeOnly: true` with
 * optional `pendingContent` for ToolResult turns.
 *
 * Returns the (potentially modified) history and optional metadata
 * about what was cleared (for logging by the caller).
 *
 * 日本語
 * 履歴をマイクロコンパクションする: idle/force トリガーが発火したら古い圧縮可能ツール結果と
 * メディアを消去し、ツール結果の累積サイズトリガーが発火したら古い圧縮可能ツール結果だけを消去する。
 *
 * `opts.force: true` を渡すとトリガー判定を飛ばし、常に完全な消去処理を行う
 * （`/compress-fast` で使用）。ToolResult のターンでは、`opts.sizeOnly: true` と
 * 任意の `pendingContent` を渡す。
 *
 * （変更されている可能性のある）履歴と、何を消去したかのメタデータ（任意、呼び出し側の
 * ログ用）を返す。
 *
 * 【補足】入力の history 配列は変更せず、変更が必要な Content だけ新しいオブジェクトを作る
 * （変更が無ければ元の配列をそのまま返す）。meta が undefined なら「何もしなかった」。
 * 処理の流れ:
 *   1. keepRecent を決定（環境変数 QWEN_MC_KEEP_RECENT > 設定 toolResultsNumToKeep > 既定 5）
 *   2. force / idle / size のどのトリガーかを判定し、消去対象（clearRefs）と保護対象（keepRefs）を決める
 *   3. 履歴をコピーしながら対象 part をプレースホルダーに置き換え、消えたファイルパスや
 *      メモリ本文を記録する
 *   4. 節約量と各種カウントを meta にまとめて返す
 */
export function microcompactHistory(
  history: Content[],
  lastApiCompletionTimestamp: number | null,
  settings: ClearContextOnIdleSettings,
  opts?: MicrocompactOptions,
): { history: Content[]; meta?: MicrocompactMeta } {
  const keepRecent = resolveKeepRecent(
    process.env['QWEN_MC_KEEP_RECENT'],
    settings.toolResultsNumToKeep,
  );

  let triggerReason: MicrocompactTriggerReason | undefined;
  let gapMs = 0;
  let tool: PartRef[] = [];
  let media: PartRef[] = [];
  let nestedMedia: PartRef[] = [];
  let keepRefs = new Set<string>();
  let clearRefs: PartRef[] = [];
  let toolResultCharsBefore: number | undefined;
  let toolResultCharsAfter: number | undefined;
  let pendingToolResultChars: number | undefined;
  let toolResultsTotalCharsThreshold: number | undefined;
  let toolResultsLowWatermark: number | undefined;
  let keptPathHistory = history;
  let keptPathRefs: PartRef[] = [];
  let callIdentityById = buildToolCallIdentityById(history);

  if (opts?.force) {
    triggerReason = 'force';
  } else if (!opts?.sizeOnly) {
    const timeTrigger = evaluateTimeBasedTrigger(
      lastApiCompletionTimestamp,
      settings,
    );
    if (timeTrigger) {
      triggerReason = 'idle';
      gapMs = timeTrigger.gapMs;
    }
  }

  if (triggerReason === 'force' || triggerReason === 'idle') {
    ({ tool, media, nestedMedia } = collectCompactablePartRefs(
      history,
      callIdentityById,
      opts?.preserveReadFileResult,
    ));
    // Each kind gets its own keepRecent budget: setting
    // `toolResultsNumToKeep: 1` keeps 1 of each, not 1 total. This
    // matches what users typically expect when they configure the
    // threshold for "tool results".
    // Zero-char tool refs (errors, already-cleared placeholders, empty
    // output) are never clearable, so letting them absorb protection
    // slots would strand real recent outputs unprotected. Media-carrying
    // results (image/PDF reads) have empty text output but ARE clearable
    // on this path, so they must stay protection candidates. Media uses
    // the same budget by count but is always clearable.
    //
    // 日本語
    // 種類ごとに独自の keepRecent 枠を持つ: `toolResultsNumToKeep: 1` は各種類 1 件ずつ残し、
    // 合計 1 件ではない。これは「ツール結果」のしきい値を設定するユーザーが通常期待する挙動に合う。
    // 長さ 0 のツール参照（エラー、消去済みプレースホルダー、空出力）は決して消去されないので、
    // それらに保護枠を使わせると本当に直近の出力が保護されず取り残される。メディアを持つ結果
    // （画像/PDF の読み込み）はテキスト出力が空だが、この経路では消去「可能」なので保護候補に
    // 残す必要がある。メディアも件数で同じ枠を使うが、常に消去可能である。
    const keepToolRefs = buildKeepRefs(
      tool.filter((ref) => {
        const part = getPart(history, ref);
        const output = getClearableToolOutput(part, callIdentityById);
        // A persisted-output stub is never cleared, so spending a keepRecent
        // slot on it would strand an older ordinary result that the very same
        // pass then blanks.
        // 永続化出力スタブは決して消去されないので、それに keepRecent 枠を使うと、
        // より古い通常の結果が保護されず、まさに同じ処理で消去されてしまう。
        return (
          (output.chars > 0 && !output.persisted) ||
          (!!part && hasNestedMedia(part))
        );
      }),
      keepRecent,
    );
    keepRefs = new Set([
      ...keepToolRefs,
      ...media.slice(-keepRecent).map(refKey),
      ...nestedMedia.slice(-keepRecent).map(refKey),
    ]);
    const allRefs: PartRef[] = [...tool, ...media, ...nestedMedia];
    const toolKeys = new Set(tool.map(refKey));
    clearRefs = allRefs.filter((r) => {
      if (keepRefs.has(refKey(r))) return false;
      const part = getPart(history, r);
      // A persisted-output stub is resident but not reclaimable: clearing it
      // would destroy the only reference to the saved bytes. Zero-character
      // non-media tool refs are never clearable either (mirrors the size
      // path's skip). Both are excluded from keepRecent candidates above, so
      // without this guard they would be blanked here. The `hasNestedMedia`
      // bypass keeps a stub whose media alone is reclaimable in the list; the
      // clearing loop then drops the media and leaves the text untouched.
      //
      // 日本語
      // 永続化出力スタブは常駐しているが回収はできない: 消去すると保存済みバイト列への
      // 唯一の参照が失われる。長さ 0 の非メディアのツール参照も決して消去されない
      // （サイズ経路のスキップと同じ）。どちらも上の keepRecent 候補から除外されているので、
      // このガードが無いとここで消去されてしまう。`hasNestedMedia` の迂回路により、
      // メディアだけが回収可能なスタブはリストに残り、消去ループはメディアを取り除いて
      // テキストには手を付けない。
      if (toolKeys.has(refKey(r)) && !(part && hasNestedMedia(part))) {
        const { chars, persisted } = getClearableToolOutput(
          part,
          callIdentityById,
        );
        if (chars === 0 || persisted) {
          return false;
        }
      }
      return true;
    });
    keptPathRefs = tool;
  } else {
    // 【補足】時間トリガーが発火しなかった（または sizeOnly）場合はサイズトリガーを評価する。
    // サイズ経路では送信予定分も含めた仮想履歴でパス復元を行うため、
    // keptPathHistory と callIdentityById を作り直している。
    const pending = normalizePendingContent(opts?.pendingContent);
    const sizePlan = planSizeBasedClearing(
      history,
      settings,
      keepRecent,
      pending,
      opts?.preserveReadFileResult,
    );
    if (!sizePlan) {
      return { history };
    }
    triggerReason = 'size';
    tool = sizePlan.toolRefs.filter((r) => r.contentIndex < history.length);
    keptPathHistory =
      pending.length > 0 ? [...history, ...pending] : keptPathHistory;
    callIdentityById = buildToolCallIdentityById(keptPathHistory);
    keptPathRefs = sizePlan.toolRefs;
    keepRefs = sizePlan.keepToolRefs;
    clearRefs = sizePlan.clearRefs;
    toolResultCharsBefore = sizePlan.toolResultCharsBefore;
    toolResultCharsAfter = sizePlan.toolResultCharsAfter;
    pendingToolResultChars = sizePlan.pendingToolResultChars;
    toolResultsTotalCharsThreshold = sizePlan.toolResultsTotalCharsThreshold;
    toolResultsLowWatermark = sizePlan.toolResultsLowWatermark;
  }

  // 【補足】size トリガーの場合は消去対象が 0 件でも meta を返す（しきい値超過の事実と
  // 合計文字数を呼び出し側に伝えるため）。
  if (clearRefs.length === 0 && triggerReason !== 'size') {
    return { history };
  }

  const evictedReadPaths = new Set<string>();
  const clearedMemoryBodies = new Map<string, MemoryBodyVersion>();
  let unresolvedEvictedReads = 0;
  let unresolvedEvictedMemoryBodies = 0;

  let tokensSaved = 0;
  let toolsCleared = 0;
  let mediaCleared = 0;
  let result = history;

  if (clearRefs.length > 0) {
    const clearMap = buildClearMap(clearRefs);
    const callIdToFilePath = buildCallIdToFilePath(callIdentityById);
    const keptFilePaths = buildKeptFilePaths(
      keptPathHistory,
      keptPathRefs,
      keepRefs,
      callIdToFilePath,
      callIdentityById,
    );

    // 【補足】履歴を map で走査して新しい配列を作る。消去対象を含まない Content は
    // 同じオブジェクトを再利用し、含むものだけ parts を差し替えた新オブジェクトにする。
    result = history.map((content, ci) => {
      const partsToClean = clearMap.get(ci);
      if (!partsToClean || !content.parts) return content;

      let touched = false;
      const newParts = content.parts.map((part, pi) => {
        const kind = partsToClean.get(pi);
        if (kind === undefined) return part;
        if (isAlreadyCleared(part)) return part;

        const toolName = getResponseToolIdentity(part, callIdentityById)?.name;
        if (
          kind === 'tool' &&
          part.functionResponse &&
          toolName &&
          COMPACTABLE_TOOLS.has(toolName) &&
          !isErrorResponse(part)
        ) {
          // Same predicate the plan counted with. The plan only sees refs it
          // can account for; re-checking here keeps a stub that reached the
          // clear list some other way from losing its saved-output reference.
          // 計画時と同じ判定条件。計画は自分が把握できる参照しか見ないので、ここで再確認することで、
          // 別の経路で消去リストに入ったスタブが保存済み出力への参照を失わないようにする。
          if (getClearableToolOutput(part, callIdentityById).persisted) {
            // The saved-path text must survive, but the nested media is not
            // part of that reference — and a stub only lands in the clear list
            // through the `hasNestedMedia` bypass, so refusing the whole ref
            // would leave the inline bytes resident for the rest of the
            // conversation. Strip the media, keep the text.
            // 保存先パスのテキストは残さなければならないが、入れ子メディアはその参照の一部ではない ―
            // しかもスタブが消去リストに入るのは `hasNestedMedia` の迂回路経由だけなので、参照全体を
            // 拒否するとインラインのバイト列が会話の残りの間ずっと常駐してしまう。
            // メディアは取り除き、テキストは残す。
            if (!hasNestedMedia(part)) return part;
            tokensSaved += estimateNestedMediaTokens(part);
            mediaCleared++;
            touched = true;
            return {
              functionResponse: stripNestedMedia(part.functionResponse),
            };
          }
          tokensSaved += estimatePartTokens(part);
          toolsCleared++;
          touched = true;
          // Record the blanked file's path so the caller disarms its
          // fast-path unless a kept result for the same path is still
          // quotable from history. If unrecoverable, count it so the
          // caller falls back to the blanket wipe (issue #4239).
          // 消去したファイルのパスを記録し、同じパスの保護された結果がまだ履歴から引用できる
          // 場合を除いて、呼び出し側がその高速経路を解除できるようにする。復元できなければ
          // 件数を数え、呼び出し側がキャッシュ全体の消去にフォールバックするようにする（issue #4239）。
          if (FILE_PATH_TOOLS.has(toolName)) {
            const filePaths = getFilePathsForResponse(
              part,
              callIdToFilePath,
              callIdentityById,
            );
            if (filePaths && filePaths.length > 0) {
              for (const p of filePaths) {
                if (!keptFilePaths.has(p)) {
                  evictedReadPaths.add(p);
                }
              }
            } else {
              unresolvedEvictedReads++;
            }
          }
          // 【補足】search_memory の結果を消す場合は、どのメモリ本文が消えたかを記録する
          // （最終的に履歴に完全な形で残っていないものだけを meta.evictedMemoryBodies として返す）。
          if (toolName === ToolNames.SEARCH_MEMORY) {
            const bodies = getMemoryBodySlicesForResponse(
              part,
              callIdentityById,
            );
            if (!bodies) {
              unresolvedEvictedMemoryBodies++;
            } else {
              for (const body of bodies) {
                clearedMemoryBodies.set(memoryBodyVersionKey(body), body);
              }
            }
          }
          return {
            functionResponse: {
              ...stripNestedMedia(part.functionResponse),
              response: { output: MICROCOMPACT_CLEARED_MESSAGE },
            },
          };
        }

        if (
          kind === 'nested-media' &&
          part.functionResponse &&
          !isErrorResponse(part)
        ) {
          // Non-compactable tool result: keep response.output, drop only
          // the nested media on functionResponse.parts.
          // 圧縮不可ツールの結果: response.output は残し、functionResponse.parts 上の
          // 入れ子メディアだけを削除する。
          tokensSaved += estimatePartTokens(part);
          mediaCleared++;
          touched = true;
          return {
            functionResponse: stripNestedMedia(part.functionResponse),
          };
        }

        if (kind === 'media' && (part.inlineData || part.fileData)) {
          const mime =
            part.inlineData?.mimeType ??
            part.fileData?.mimeType ??
            'application/octet-stream';
          tokensSaved += estimatePartTokens(part);
          mediaCleared++;
          touched = true;
          return {
            text: `${MICROCOMPACT_CLEARED_IMAGE_PREFIX} ${sanitizeMimeForPlaceholder(mime)}]`,
          };
        }

        return part;
      });

      if (!touched) return content;
      return { ...content, parts: newParts };
    });
  }

  if (tokensSaved === 0 && triggerReason !== 'size') {
    return { history };
  }

  const thresholdMinutes = settings.toolResultsThresholdMinutes ?? 60;
  // Only count items that were actually protected by keepRecent, not
  // already-cleared items that were skipped during the clearing pass.
  // keepRecent によって実際に保護された項目だけを数え、消去処理でスキップされた
  // 消去済み項目は数えない。
  const toolsKept = tool.filter((r) => keepRefs.has(refKey(r))).length;
  const mediaKept =
    triggerReason === 'size'
      ? 0
      : Math.min(media.length + nestedMedia.length, keepRecent);
  const residentMemoryBodies = new Set(
    collectResidentMemoryBodies(result).map(memoryBodyVersionKey),
  );

  return {
    history: result,
    meta: {
      triggerReason,
      gapMinutes: Math.round(gapMs / 60_000),
      thresholdMinutes,
      toolResultCharsBefore,
      toolResultCharsAfter,
      pendingToolResultChars,
      toolResultsTotalCharsThreshold,
      toolResultsLowWatermark,
      toolsCleared,
      mediaCleared,
      toolsKept,
      mediaKept,
      keepRecent,
      tokensSaved,
      evictedReadPaths: [...evictedReadPaths],
      evictedMemoryBodies: [...clearedMemoryBodies.values()]
        .filter((body) => !residentMemoryBodies.has(memoryBodyVersionKey(body)))
        .map(({ memoryRef, mtimeMs }) => ({ memoryRef, mtimeMs })),
      unresolvedEvictedReads,
      unresolvedEvictedMemoryBodies,
    },
  };
}

// 【補足】直近いくつの結果を残すか（keepRecent）を決める。優先順位は
// 環境変数 QWEN_MC_KEEP_RECENT（整数文字列のみ有効）→ 設定値 → 既定 5。いずれも最小 1 に丸める。
function resolveKeepRecent(
  envValue: string | undefined,
  settingsValue: number | undefined,
): number {
  const normalize = (value: number | undefined): number | undefined => {
    if (value === undefined || !Number.isSafeInteger(value)) return undefined;
    return Math.max(1, value);
  };

  if (envValue !== undefined) {
    const trimmed = envValue.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const envKeep = normalize(Number(trimmed));
      if (envKeep !== undefined) return envKeep;
    }
  }

  return normalize(settingsValue) ?? 5;
}

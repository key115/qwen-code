/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メディアメモリの「読み出し側」MediaMemoryRecallService。
// モデル（またはサイドクエリ）がセッションのメディアハンドルを指定すると、そのメディアについて
// 既に分かっていること（技術メタデータ、文字起こし・OCR などのポリシー出力、派生メディア、実行記録）を
// 予算（件数・文字数）の範囲で返し、未処理の部分は gaps（欠落）として正直に報告する。
// 主な呼び出し元:
//   - packages/core/src/omni/recall-media-memory-tool.ts（active モード: recall() を呼ぶ）
//   - packages/core/src/omni/memory-side-query.ts（sideQuery モード: candidateSummaries() / recallSelection()）
// 処理の大枠: ハンドル解決 → スナップショット走査で候補収集（collectFromSnapshot）→ フィルタ・並べ替え →
// 派生物の存在確認とハンドル発行 → 予算内に切り詰めて結果を組み立てる。
import fs from 'node:fs/promises';
import { createDebugLogger } from '../../utils/debugLogger.js';
import type { OmniModality } from '../../omni/recognition.js';
import type {
  NormalizedOmniMemoryRecall,
  OmniMemoryRecallKind,
} from './config.js';
import type { MediaResourceRegistry } from './registry.js';
import { resolveMediaReference } from './registry.js';
import { MediaMemoryStore } from './store.js';
import type {
  MediaChannel,
  MediaCoverage,
  MediaFileId,
  MediaFileVersionId,
  MediaFileVersionRecord,
  MediaMemoryEntryId,
  MediaMemorySnapshot,
  MediaPolicyExecutionRecord,
  MediaScope,
  NormalizedPolicyOutput,
  PolicyExecutionId,
} from './types.js';

const debugLogger = createDebugLogger('omni:memory');

// ─── Recall protocol (M §9.2 request / §9.4 minimal return) ──────────────
// （リコールのプロトコル: リクエスト / 最小限の戻り値）

/** One recall request, active tool and sideQuery alike (M §9.2). Every
 * resourceId must have been issued by THIS session's registry — an
 * unknown handle rejects the whole request (never partial fulfilment of
 * a request that references resources the session was not given).
 * （リコールリクエスト 1 件。active ツールでも sideQuery でも同じ形（M §9.2）。すべての resourceId は
 * 「この」セッションのレジストリが発行したものでなければならない — 未知のハンドルがあればリクエスト全体を
 * 拒否する（セッションに与えられていないリソースを参照するリクエストを部分的に満たすことは決してない）。） */
export interface MediaMemoryRecallRequest {
  resourceIds: string[];
  /** Free-text information need. v1 has no semantic index: the query
   * only orders structurally-matched entries (term overlap), it never
   * widens or narrows the match set.
   * （自由記述の情報要求。v1 には意味検索のインデックスが無い: クエリは構造的に一致したエントリの
   * 並び順（語の重なり）を決めるだけで、一致集合を広げたり狭めたりはしない。） */
  query: string;
  kinds?: OmniMemoryRecallKind[];
  roles?: string[];
  scope?: MediaScope;
  includeHistoricalVersions?: boolean;
  limit?: number;
}

export interface MediaMemoryRecallFile {
  fileId: MediaFileId;
  fileVersionId: MediaFileVersionId;
  /** Whether this is the file's CURRENT_VERSION. A stale bound version
   * listed with `current: false` is the explicit history hint of §9.5.
   * （これがファイルの CURRENT_VERSION かどうか。`current: false` で列挙された古いバインド済み
   * バージョンは、§9.5 の明示的な履歴ヒントとなる。） */
  current: boolean;
  mediaType: OmniModality;
}

export interface MediaMemoryRecallProvenance {
  toolName?: string;
  toolVersion?: string;
  policyId?: string;
  stage?: 'preprocessing' | 'transport_guard';
  omniConfigHash: string;
}

export interface MediaMemoryRecallEntry {
  entryId: MediaMemoryEntryId;
  kind: OmniMemoryRecallKind;
  role?: string;
  /** Bounded text payload (`recall.maxTextChars`): inline text for
   * policy outputs, a compact technical summary for synthesized
   * metadata/execution entries.
   * （上限付きのテキスト本体（`recall.maxTextChars`）。ポリシー出力ならインラインテキスト、
   * 合成した metadata/execution エントリなら簡潔な技術的要約。） */
  content?: string;
  /** Fidelity disclosure recorded at collection time — travels with the
   * content so degraded derivatives are never mistaken for originals.
   * （収集時に記録された忠実度の開示 — 内容と一緒に運ばれ、劣化した派生物が原本と誤認されないようにする。） */
  disclosure?: string;
  /**
   * True when `content` is a PREFIX of what memory holds, cut by
   * `recall.maxTextChars`. Coverage speaks for what was PROCESSED, so a
   * transcript entry legitimately reports `complete` — without this flag
   * the model reads a truncated transcript, sees complete coverage and no
   * gap, and answers about late audio it never saw. Defaults collide here
   * by design: maxTextChars (24000 chars) is smaller than the collection
   * bound (65536 bytes), so any long transcript is cut at READ time.
   *
   * 日本語
   * `content` がメモリの保持内容の「先頭部分」で、`recall.maxTextChars` により切られている場合に true。
   * カバレッジは「処理された」範囲を表すので、文字起こしエントリは正当に `complete` を報告する —
   * このフラグが無いと、モデルは切り詰められた文字起こしを読み、complete のカバレッジとギャップ無しを見て、
   * 見ていない後半の音声について答えてしまう。既定値はここで意図的に衝突している: maxTextChars
   * （24000 文字）は収集側の上限（65536 バイト）より小さいので、長い文字起こしは読み出し時に必ず切られる。
   */
  contentTruncated?: boolean;
  /** Session handle for a derived media artifact, freshly bound through
   * the registry (M §5.2). Absent when the artifact is gone.
   * （派生メディア成果物のセッションハンドル。レジストリを通じて新たにバインドされる（M §5.2）。
   * 成果物が消えていれば無い。） */
  resourceId?: string;
  scope: MediaScope;
  channels: MediaChannel[];
  coverage: MediaCoverage;
  evidenceRefs: Array<{
    fileVersionId: MediaFileVersionId;
    executionId?: PolicyExecutionId;
  }>;
  provenance: MediaMemoryRecallProvenance;
}

// 【補足】リコール結果の「欠落」。reason は、未処理（not_processed）、部分的にしか処理されていない
// （partial_coverage）、成果物がディスクから消えている（artifact_unavailable）の 3 種。
export interface MediaMemoryRecallGap {
  scope: MediaScope;
  channels: MediaChannel[];
  reason: 'not_processed' | 'partial_coverage' | 'artifact_unavailable';
}

export interface MediaMemoryNextPolicyAction {
  toolName: string;
  resourceId: string;
  arguments: Record<string, unknown>;
  reason: string;
}

// 【補足】リコールの結果。status は、エントリがありギャップ無し（hit）、エントリはあるがギャップあり
// （partial）、エントリなし（miss）。nextPolicyActions はギャップを埋めるために推奨されるツール呼び出し。
export interface MediaMemoryRecallResult {
  status: 'hit' | 'partial' | 'miss';
  files: MediaMemoryRecallFile[];
  entries: MediaMemoryRecallEntry[];
  gaps: MediaMemoryRecallGap[];
  nextPolicyActions?: MediaMemoryNextPolicyAction[];
  /**
   * Total entries that matched, present ONLY when the entry budget cut the
   * list short. Without it a truncated page is indistinguishable from an
   * exhaustive one: a real audit read 6 clips under `limit: 12` and
   * concluded "no keyframes were ever extracted" while the store held 72
   * of them. The reader was being honest about what it saw — it simply had
   * no way to know it was looking at a page.
   *
   * 日本語
   * 一致したエントリの総数。エントリ予算で一覧が切り詰められた場合にのみ存在する。これが無いと、
   * 切り詰められたページと網羅的なページを区別できない: 実際の監査で `limit: 12` のもと 6 件のクリップを
   * 読み、ストアには 72 件あったのに「キーフレームは一度も抽出されていない」と結論づけた例がある。
   * 読み手は見たものについて正直だった — ただ、自分がページの一部を見ていると知る手段が無かっただけである。
   */
  matchedEntries?: number;
}

/** One candidate-manifest row for the sideQuery selector (M §9.3):
 * enough structure to judge relevance — never the raw media, the full
 * text, a local path, or a secret.
 * （sideQuery の選択器に渡す候補マニフェストの 1 行（M §9.3）。関連性を判断するのに十分な構造だけを含み、
 * 生のメディア、全文、ローカルパス、秘密情報は決して含めない。） */
export interface MediaMemoryCandidateSummary {
  entryId: MediaMemoryEntryId;
  kind: OmniMemoryRecallKind;
  role?: string;
  scope: MediaScope;
  channels: MediaChannel[];
  coverage: MediaCoverage;
  /** Bounded content preview. （上限付きの内容プレビュー。） */
  description?: string;
  /** Producing tool, when known. （生成したツール（分かっている場合）。） */
  producer?: string;
}

/** Character budget for one manifest row's content preview. （マニフェスト 1 行の内容プレビューの文字数予算。） */
const CANDIDATE_DESCRIPTION_MAX_CHARS = 200;

/** Whole-request rejection (M §9.2): the request itself is invalid —
 * distinct from a valid request that finds nothing (`status: 'miss'`).
 * `invalid_selection` is the sideQuery variant (M §9.3): the selector
 * returned an entryId outside the candidate manifest (unknown, cross-root
 * — the manifest is root-bounded by construction) or over budget.
 * （リクエスト全体の拒否（M §9.2）: リクエスト自体が不正 — 何も見つからなかった正当なリクエスト
 * （`status: 'miss'`）とは区別される。`invalid_selection` は sideQuery 版（M §9.3）で、選択器が候補
 * マニフェスト外（未知、別ルート — マニフェストは構造上ルート内に限定されている）の entryId を返したか、
 * 予算を超えた場合。）
 * 【補足】`readonly reason` はコンストラクタ引数に修飾子を付けたパラメータプロパティで、フィールドを兼ねる。 */
export class MediaMemoryRecallRejection extends Error {
  constructor(
    readonly reason: 'empty_request' | 'unknown_resource' | 'invalid_selection',
    message: string,
  ) {
    super(message);
    this.name = 'MediaMemoryRecallRejection';
  }
}

/** Hook for suggesting `nextPolicyActions` from a gap. Recall itself
 * cannot name tools — which media-policy tools exist is session
 * configuration the caller owns — so suggestions only appear when the
 * wiring layer supplies an advisor built from the live tool registry.
 * （ギャップから `nextPolicyActions` を提案するためのフック。リコール自身はツール名を挙げられない —
 * どのメディアポリシーツールが存在するかは呼び出し側が持つセッション設定だから — ので、提案が出るのは、
 * 配線層が実際のツールレジストリから作った advisor を渡したときだけである。） */
export type MediaMemoryRecallAdvisor = (input: {
  resourceId: string;
  mediaType: OmniModality;
  gap: MediaMemoryRecallGap;
}) => MediaMemoryNextPolicyAction[];

// ─── Internals ────────────────────────────────────────────────────────────
// （ここから内部実装。外部には公開しないヘルパー群）

/** Truncate to a character budget without splitting a surrogate pair.
 * (`maxTextChars` is a UTF-16 length bound, unlike the byte-bounded
 * collection-side truncateUtf8.)
 * （サロゲートペアを分断せずに文字数予算まで切り詰める。（`maxTextChars` は UTF-16 の長さによる上限で、
 * バイト数で制限する収集側の truncateUtf8 とは異なる。））
 * 【補足】末尾が上位サロゲート（0xD800〜0xDBFF）なら、ペアの片割れなので 1 文字分削る。 */
function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/** Channels a fully-processed version of this modality would cover.
 * Conservative v1 baseline: onscreen_text (OCR) is not expected by
 * default — its absence is not reported as a gap.
 * （このモダリティのバージョンを完全に処理したら網羅されるはずのチャネル。v1 の保守的な基準:
 * onscreen_text（OCR）は既定では期待しない — それが無くてもギャップとして報告しない。） */
function expectedChannels(mediaType: OmniModality): MediaChannel[] {
  switch (mediaType) {
    case 'image':
      return ['visual'];
    case 'audio':
      return ['acoustic', 'speech_text'];
    case 'video':
      return ['visual', 'acoustic', 'speech_text'];
    default:
      return [];
  }
}

/** Character classes that write without spaces between words. A run of
 * these cannot be split on separators, so it is indexed as overlapping
 * character bigrams instead.
 * （単語の間に空白を入れずに書く文字種（漢字・ひらがな・カタカナ・ハングル）。これらの連続は区切り文字で
 * 分割できないので、代わりに重なり合う 2 文字組（バイグラム）として索引化する。）
 * 【補足】`\p{Script=Han}` は Unicode プロパティエスケープで、`u` フラグが必要。 */
const UNSEGMENTED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Split a separator-delimited run into maximal same-class segments, so a
 * mixed run like `480p字幕` yields `480p` and `字幕` rather than bigrams
 * that straddle the boundary.
 * （区切り文字で区切られた連続を、同じ文字種の最大区間に分割する。これにより `480p字幕` のような混在した
 * 連続は、境界をまたぐバイグラムではなく `480p` と `字幕` になる。） */
const SEGMENT_RUN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/**
 * Query terms for relevance ordering.
 *
 * Splitting on separators alone works for languages that write with them
 * and fails completely for those that do not: `机器人的梦想 剧情` became the
 * two whole phrases `机器人的梦想` and `剧情`, each scored by substring
 * containment — so unless an entry repeated the caller's exact phrasing,
 * every candidate scored zero and ordering silently collapsed to
 * newest-first. Runs in unsegmented scripts therefore become overlapping
 * character bigrams, which match partial phrasings the way word tokens do.
 *
 * 日本語
 * 関連度による並べ替えに使うクエリの語。
 *
 * 区切り文字だけで分割する方法は、区切り文字を使って書く言語では機能するが、使わない言語では完全に失敗する:
 * `机器人的梦想 剧情` は `机器人的梦想` と `剧情` という 2 つのフレーズ全体になり、それぞれ部分文字列の
 * 包含で採点されていた — そのため、エントリが呼び出し側の言い回しをそのまま繰り返していない限り、
 * すべての候補が 0 点になり、並び順は黙って「新しい順」に崩れていた。そこで分かち書きしない文字種の連続は
 * 重なり合う 2 文字組にし、単語トークンと同様に部分的な言い回しにも一致させる。
 * 【補足】例: "机器人" → "机器", "器人"。英数字の語は 2 文字以上のときだけ採用する。
 */
function tokenize(query: string): string[] {
  const tokens = new Set<string>();
  for (const run of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    for (const segment of run.match(SEGMENT_RUN) ?? []) {
      if (!UNSEGMENTED.test(segment)) {
        if (segment.length > 1) tokens.add(segment);
        continue;
      }
      const chars = [...segment];
      if (chars.length === 1) {
        tokens.add(segment);
        continue;
      }
      for (let i = 0; i + 1 < chars.length; i++) {
        tokens.add(chars[i] + chars[i + 1]);
      }
    }
  }
  return [...tokens];
}

/** Temporal-overlap scope filter. Entries without a temporal scope speak
 * for the whole version and always pass. Non-temporal scope dimensions
 * are not filtered in v1.
 * （時間範囲の重なりによるスコープフィルター。時間スコープを持たないエントリはバージョン全体を表すので
 * 常に通過する。時間以外のスコープ次元は v1 ではフィルターしない。）
 * 【補足】2 区間 [a, b) と [c, d) が重なる条件 a < d かつ b > c を使っている。 */
function scopeMatches(
  requested: MediaScope | undefined,
  entryScope: MediaScope,
): boolean {
  const want = requested?.temporal;
  const have = entryScope.temporal;
  if (!want || !have) return true;
  return have.startMs < want.endMs && have.endMs > want.startMs;
}

// 【補足】結果に含める前の候補エントリ（内部用）。予算で切る前の並べ替えやディスク存在確認に使う情報を付帯する。
interface CandidateEntry {
  entry: MediaMemoryRecallEntry;
  createdAt: string;
  /** Resource the entry was recalled for (gap/advisor attribution). （そのエントリがどのリソースのためにリコールされたか（ギャップ/advisor の帰属に使う）。） */
  forResourceId: string;
  /** Set when a derived artifact must exist on disk to be bindable. （派生成果物がバインド可能となるためにディスク上に存在する必要がある場合に設定される。） */
  derived?: {
    versionId: MediaFileVersionId;
    fileId: MediaFileId;
    fileRef: string;
    mediaType: OmniModality;
  };
}

/** The shared output of one snapshot walk (collectFromSnapshot). （スナップショット走査 1 回（collectFromSnapshot）の共通出力。） */
interface CollectedRecall {
  files: Map<MediaFileVersionId, MediaMemoryRecallFile>;
  candidates: Map<MediaMemoryEntryId, CandidateEntry>;
  gaps: Array<
    MediaMemoryRecallGap & { forResourceId: string; mediaType: OmniModality }
  >;
}

/** Deterministic manifest order (M §9.3): newest first, entryId
 * tiebreak — the cap must cut the same rows on every run.
 * （決定的なマニフェストの並び順（M §9.3）: 新しい順、同時刻なら entryId で決める — 上限で切るとき、
 * 毎回同じ行が切られなければならない。）
 * 【補足】`a || b` は、比較結果 a が 0（同値）のときだけ b を使う、複数キーソートの定番イディオム。 */
function orderCandidates(candidates: CandidateEntry[]): CandidateEntry[] {
  return [...candidates].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      a.entry.entryId.localeCompare(b.entry.entryId),
  );
}

interface SnapshotIndexes {
  childrenByParent: Map<MediaFileVersionId, MediaFileVersionRecord[]>;
  entriesByParent: Map<MediaFileVersionId, NormalizedPolicyOutput[]>;
  executionsBySource: Map<MediaFileVersionId, MediaPolicyExecutionRecord[]>;
  versionsByFile: Map<MediaFileId, MediaFileVersionRecord[]>;
}

// 【補足】スナップショットは ID → レコードの平坦な辞書なので、親子関係で辿るための逆引きインデックスを
// 1 回の走査で作る（親バージョン → 子バージョン / エントリ、元バージョン → 実行、ファイル → バージョン）。
// これにより後続の探索を毎回全件走査せずに済む。
function indexSnapshot(snapshot: MediaMemorySnapshot): SnapshotIndexes {
  const childrenByParent = new Map<
    MediaFileVersionId,
    MediaFileVersionRecord[]
  >();
  const versionsByFile = new Map<MediaFileId, MediaFileVersionRecord[]>();
  for (const version of Object.values(snapshot.versions)) {
    if (version.parentVersionId) {
      const list = childrenByParent.get(version.parentVersionId) ?? [];
      list.push(version);
      childrenByParent.set(version.parentVersionId, list);
    }
    const byFile = versionsByFile.get(version.fileId) ?? [];
    byFile.push(version);
    versionsByFile.set(version.fileId, byFile);
  }
  const entriesByParent = new Map<
    MediaFileVersionId,
    NormalizedPolicyOutput[]
  >();
  for (const entry of Object.values(snapshot.entries)) {
    const list = entriesByParent.get(entry.parentVersionId) ?? [];
    list.push(entry);
    entriesByParent.set(entry.parentVersionId, list);
  }
  const executionsBySource = new Map<
    MediaFileVersionId,
    MediaPolicyExecutionRecord[]
  >();
  for (const execution of Object.values(snapshot.executions)) {
    const list = executionsBySource.get(execution.sourceVersionId) ?? [];
    list.push(execution);
    executionsBySource.set(execution.sourceVersionId, list);
  }
  return {
    childrenByParent,
    entriesByParent,
    executionsBySource,
    versionsByFile,
  };
}

/** All versions reachable from `start` over DERIVED_FROM child edges,
 * bounded by the binding's root (M §8: every traversal stays inside one
 * root graph — a version filed under another root is never followed).
 * （`start` から DERIVED_FROM の子辺を辿って到達できるすべてのバージョン。バインドのルートで範囲を限定する
 * （M §8: すべての探索は 1 つのルートのグラフ内にとどまり、別のルートに属するバージョンは決して辿らない）。）
 * 【補足】キューを使った幅優先探索。visited で同じバージョンの再訪を防ぐ。 */
function derivedSubgraph(
  snapshot: MediaMemorySnapshot,
  indexes: SnapshotIndexes,
  start: MediaFileVersionRecord,
  rootFileId: MediaFileId,
): MediaFileVersionRecord[] {
  const result: MediaFileVersionRecord[] = [];
  const visited = new Set<MediaFileVersionId>();
  const queue: MediaFileVersionRecord[] = [start];
  while (queue.length > 0) {
    const version = queue.shift() as MediaFileVersionRecord;
    if (visited.has(version.fileVersionId)) continue;
    visited.add(version.fileVersionId);
    const file = snapshot.files[version.fileId];
    if (!file || file.rootFileId !== rootFileId) continue;
    result.push(version);
    for (const child of indexes.childrenByParent.get(version.fileVersionId) ??
      []) {
      queue.push(child);
    }
  }
  return result;
}

// 【補足】実行レコードから、モデルに見せてよい来歴情報（ツール名・バージョン・固定ポリシー ID と段階・
// 設定ハッシュ）だけを抜き出す。実行が無ければ空の来歴。
function provenanceOf(
  execution: MediaPolicyExecutionRecord | undefined,
): MediaMemoryRecallProvenance {
  if (!execution) return { omniConfigHash: '' };
  const origin = execution.executionOrigin;
  return {
    toolName: execution.toolName,
    ...(execution.toolVersion !== undefined
      ? { toolVersion: execution.toolVersion }
      : {}),
    ...(origin.kind === 'fixed_policy'
      ? { policyId: origin.policyId, stage: origin.stage }
      : {}),
    omniConfigHash: execution.omniConfigHash,
  };
}

// ─── Recall service ───────────────────────────────────────────────────────
// （ここからリコールサービス本体）

/**
 * The read side of multimodal media memory (M §9): given session resource
 * handles, return what memory already knows about the underlying media —
 * current-version-first (§9.5), bounded to each resource's root graph
 * (§8), with honest gaps for what was never processed or is no longer on
 * disk. Both recall surfaces (the active `omni_recall_media_memory` tool
 * and the passive sideQuery selector) sit on this one service.
 *
 * Read-only by constitution (M §14 / D11): the service holds a store but
 * only ever calls `read`. The only state it mutates is the session
 * registry, binding derived artifacts so the model can reference them.
 *
 * 日本語
 * マルチモーダルのメディアメモリの読み出し側（M §9）: セッションのリソースハンドルを受け取り、その元となる
 * メディアについてメモリが既に知っていることを返す — 現在バージョン優先（§9.5）、各リソースのルートの
 * グラフ内に限定（§8）、処理されていないものやもうディスクに無いものは正直にギャップとして示す。
 * 2 つのリコール経路（active の `omni_recall_media_memory` ツールと、受動的な sideQuery 選択器）は
 * どちらもこの 1 つのサービスの上に乗っている。
 *
 * 構造上、読み取り専用（M §14 / D11）: サービスはストアを持つが、呼ぶのは `read` だけである。
 * 唯一変更する状態はセッションレジストリで、モデルが参照できるように派生成果物をバインドする。
 */
export class MediaMemoryRecallService {
  private readonly store: MediaMemoryStore;

  constructor(
    omniRootDir: string,
    private readonly config: NormalizedOmniMemoryRecall,
    private readonly registry: MediaResourceRegistry,
    private readonly options?: { advise?: MediaMemoryRecallAdvisor },
  ) {
    this.store = new MediaMemoryStore(omniRootDir);
  }

  /**
   * Execute one recall request. Throws {@link MediaMemoryRecallRejection}
   * when the request itself is invalid (empty, or referencing a handle
   * this session never issued); an unreadable store degrades to a plain
   * miss — recall is an enhancement and must never break the caller.
   *
   * 日本語
   * リコールリクエストを 1 件実行する。リクエスト自体が不正（空、またはこのセッションが発行していない
   * ハンドルを参照）なら {@link MediaMemoryRecallRejection} を投げる。ストアが読めない場合は単なる miss に
   * 劣化させる — リコールは機能強化であり、呼び出し側を決して壊してはならない。
   * 【補足】resolveBindings() はストアを読む前（try の外）で呼ぶので、拒否の例外はそのまま呼び出し元へ伝わる。
   */
  async recall(
    request: MediaMemoryRecallRequest,
  ): Promise<MediaMemoryRecallResult> {
    const bindings = this.resolveBindings(request.resourceIds);
    const miss: MediaMemoryRecallResult = {
      status: 'miss',
      files: [],
      entries: [],
      gaps: [],
    };
    try {
      return await this.store.read(miss, (snapshot) =>
        this.recallFromSnapshot(snapshot, request, bindings),
      );
    } catch (err) {
      debugLogger.debug(
        `recall failed: ${err instanceof Error ? err.message : err}`,
      );
      return miss;
    }
  }

  /**
   * Bounded candidate manifest for the sideQuery selector (M §9.3): every
   * entry reachable from the named resources — same root-bounded walk as
   * {@link recall}, configured kinds, current-version-first — summarized
   * without full text/paths and capped at `sideQuery.maxCandidateEntries`
   * (newest first; deterministic tiebreak). Rejections propagate like
   * {@link recall}; an unreadable store degrades to an empty manifest.
   *
   * 日本語
   * sideQuery 選択器のための上限付き候補マニフェスト（M §9.3）: 指定リソースから到達できるすべてのエントリ —
   * {@link recall} と同じルート限定の走査、設定された kinds、現在バージョン優先 — を全文/パス抜きで要約し、
   * `sideQuery.maxCandidateEntries` 件で打ち切る（新しい順、決定的な同順位処理）。拒否は {@link recall} と
   * 同様に伝播し、ストアが読めない場合は空のマニフェストに劣化する。
   */
  async candidateSummaries(
    resourceIds: string[],
  ): Promise<MediaMemoryCandidateSummary[]> {
    const bindings = this.resolveBindings(resourceIds);
    const request: MediaMemoryRecallRequest = { resourceIds, query: '' };
    // No catch-all here: an unreadable/absent store already resolves to the
    // empty manifest inside `read`, so anything reaching this frame is a
    // defect in the walk. The caller records it as `manifest_failed` and
    // sends the main request anyway — swallowing it here would only cost us
    // the stack trace.
    // ここでは包括的な catch をしない: 読めない/存在しないストアは `read` の内部で既に空のマニフェストに
    // 解決されるので、ここまで届く例外は走査処理の欠陥である。呼び出し側はそれを `manifest_failed` として
    // 記録し、それでもメインのリクエストは送る — ここで握りつぶしても、スタックトレースを失うだけだ。
    return await this.store.read(
      [] as MediaMemoryCandidateSummary[],
      async (snapshot) => {
        const { candidates } = await this.collectFromSnapshot(
          snapshot,
          request,
          bindings,
        );
        return orderCandidates([...candidates.values()])
          .slice(0, this.config.sideQuery.maxCandidateEntries)
          .map((candidate) => ({
            entryId: candidate.entry.entryId,
            kind: candidate.entry.kind,
            ...(candidate.entry.role !== undefined
              ? { role: candidate.entry.role }
              : {}),
            scope: candidate.entry.scope,
            channels: candidate.entry.channels,
            coverage: candidate.entry.coverage,
            ...(candidate.entry.content !== undefined
              ? {
                  description: truncateChars(
                    candidate.entry.content,
                    CANDIDATE_DESCRIPTION_MAX_CHARS,
                  ),
                }
              : {}),
            ...(candidate.entry.provenance.toolName !== undefined
              ? { producer: candidate.entry.provenance.toolName }
              : {}),
          }));
      },
    );
  }

  /**
   * Materialize a selector's picks by the unified protocol (M §9.3): the
   * selection must be a subset of the manifest {@link candidateSummaries}
   * would produce for the same resources and within
   * `sideQuery.maxSelectedEntries` — anything else (unknown id, cross-root
   * id, over budget) rejects the WHOLE selection with `invalid_selection`,
   * never a partial fulfilment.
   *
   * 日本語
   * 選択器が選んだものを統一プロトコル（M §9.3）で具体化する: 選択は、同じリソースに対して
   * {@link candidateSummaries} が作るマニフェストの部分集合で、かつ `sideQuery.maxSelectedEntries` 以内で
   * なければならない — それ以外（未知の id、別ルートの id、予算超過）は選択「全体」を `invalid_selection` で
   * 拒否し、部分的に満たすことは決してない。
   */
  async recallSelection(
    resourceIds: string[],
    entryIds: string[],
  ): Promise<MediaMemoryRecallResult> {
    const bindings = this.resolveBindings(resourceIds);
    // A repeated pick is one pick: a selector naming the same entry twice
    // asked for the same content, and materializing it twice would spend
    // the budget on a duplicate.
    // 重複した選択は 1 つの選択として扱う: 同じエントリを 2 回挙げた選択器は同じ内容を求めているのであり、
    // 2 回具体化すると予算を重複に使ってしまう。
    const selectedIds = [...new Set(entryIds)];
    if (selectedIds.length > this.config.sideQuery.maxSelectedEntries) {
      throw new MediaMemoryRecallRejection(
        'invalid_selection',
        `selector returned ${selectedIds.length} entryIds; at most ` +
          `${this.config.sideQuery.maxSelectedEntries} may be selected`,
      );
    }
    const request: MediaMemoryRecallRequest = { resourceIds, query: '' };
    return await this.store.read(
      {
        status: 'miss',
        files: [],
        entries: [],
        gaps: [],
      } satisfies MediaMemoryRecallResult,
      async (snapshot) => {
        const collected = await this.collectFromSnapshot(
          snapshot,
          request,
          bindings,
        );
        // The manifest the selector saw is the ordered, capped view —
        // validate against exactly that, so an id beyond the cap (which
        // the selector was never shown) rejects like any unknown id.
        // 選択器が見たマニフェストは、並べ替えて上限で切ったビューである — まさにそれに対して検証するので、
        // 上限を超えた位置の id（選択器には一度も見せていない）は未知の id と同様に拒否される。
        const manifest = new Map(
          orderCandidates([...collected.candidates.values()])
            .slice(0, this.config.sideQuery.maxCandidateEntries)
            .map((candidate) => [candidate.entry.entryId, candidate]),
        );
        const selected: CandidateEntry[] = [];
        for (const entryId of selectedIds) {
          const candidate = manifest.get(entryId);
          if (!candidate) {
            throw new MediaMemoryRecallRejection(
              'invalid_selection',
              `selector returned entryId ${entryId} that is not in the ` +
                `candidate manifest`,
            );
          }
          selected.push(candidate);
        }
        return this.finishResult(snapshot, selected, collected);
      },
    );
  }

  /** Shared request validation (M §9.2): every identifier must resolve to a
   * binding THIS session issued; an empty list or an unresolvable identifier
   * rejects the whole request.
   *
   * A model-visible local source is annotated with its ABSOLUTE PATH rather
   * than a handle, and the model passes that path here. `resolveMediaReference`
   * resolves each identifier as a handle first (the common case), then as a
   * session-bound fileRef — the path form rides VERBATIM (never escaped), so a
   * native Windows path or a `：`-bearing name matches the raw `fileRef` the
   * registry stores byte-for-byte. So the displayed path recalls exactly as
   * the handle would. An identifier that is neither still rejects the whole
   * request.
   *
   * 日本語
   * 共通のリクエスト検証（M §9.2）: すべての識別子は「この」セッションが発行したバインドに解決できなければ
   * ならない。空のリスト、または解決できない識別子があればリクエスト全体を拒否する。
   *
   * モデルから見えるローカルソースはハンドルではなく絶対パスで注記され、モデルはそのパスをここに渡す。
   * `resolveMediaReference` は各識別子をまずハンドルとして（よくあるケース）、次にセッションにバインド
   * された fileRef として解決する — パス形式はそのまま（エスケープせずに）載るので、Windows ネイティブの
   * パスや `：` を含む名前も、レジストリが保持する生の `fileRef` とバイト単位で一致する。したがって表示された
   * パスは、ハンドルとまったく同じようにリコールできる。どちらでもない識別子は、やはりリクエスト全体を拒否する。
   * 【補足】戻り値の型 `NonNullable<ReturnType<MediaResourceRegistry['resolve']>>` は、resolve() の戻り値型
   * （MediaResourceBinding | undefined）から undefined を除いた型、つまり MediaResourceBinding を表す。 */
  private resolveBindings(
    resourceIds: string[],
  ): Array<NonNullable<ReturnType<MediaResourceRegistry['resolve']>>> {
    if (resourceIds.length === 0) {
      throw new MediaMemoryRecallRejection(
        'empty_request',
        'recall request must name at least one resourceId',
      );
    }
    // Deduplicated per resolved binding — not per raw string: a handle and
    // the path form of the SAME resource both resolve to one binding, and
    // gaps/advice are pushed per binding, so an undeduplicated pair would
    // yield identical duplicate gaps and tell the model to run the same
    // follow-up call twice on one resource.
    // 生の文字列単位ではなく、解決後のバインド単位で重複排除する: 同じリソースのハンドルとパス形式は
    // どちらも 1 つのバインドに解決され、ギャップや助言はバインドごとに追加されるので、重複排除しないと
    // 同一のギャップが重複し、1 つのリソースに同じ追加呼び出しを 2 回するようモデルに伝えてしまう。
    const seen = new Set<string>();
    const bindings: Array<
      NonNullable<ReturnType<MediaResourceRegistry['resolve']>>
    > = [];
    for (const resourceId of resourceIds) {
      const binding = resolveMediaReference(this.registry, resourceId);
      if (!binding) {
        throw new MediaMemoryRecallRejection(
          'unknown_resource',
          `reference ${resourceId} matches no media delivered this session ` +
            `(neither a session handle nor the path of a file read this ` +
            `session)`,
        );
      }
      if (seen.has(binding.resourceId)) continue;
      seen.add(binding.resourceId);
      bindings.push(binding);
    }
    return bindings;
  }

  // 【補足】active リコールの本体: 候補を収集し、件数上限（リクエストの limit と設定の maxEntries の小さい方）で
  // クエリとの関連度順に切り詰め、finishResult で結果を組み立てる。
  private async recallFromSnapshot(
    snapshot: MediaMemorySnapshot,
    request: MediaMemoryRecallRequest,
    bindings: ReadonlyArray<ReturnType<MediaResourceRegistry['resolve']>>,
  ): Promise<MediaMemoryRecallResult> {
    const collected = await this.collectFromSnapshot(
      snapshot,
      request,
      bindings,
    );
    const limit = Math.min(
      request.limit ?? this.config.maxEntries,
      this.config.maxEntries,
    );
    const entries = rankAndSlice(
      [...collected.candidates.values()],
      request.query,
      limit,
    );
    return this.finishResult(snapshot, entries, collected);
  }

  /** The shared walk both recall shapes sit on: resolve each binding to
   * its file, list consulted versions (current-first §9.5), collect
   * candidate entries across the root-bounded derivation subgraph, and
   * derive the CURRENT version's honest gaps.
   * （2 つのリコール形式が共通で使う走査: 各バインドをファイルに解決し、参照するバージョンを列挙し
   * （現在バージョン優先 §9.5）、ルート限定の派生部分グラフ全体から候補エントリを集め、
   * 現在バージョンについての正直なギャップを導出する。） */
  private async collectFromSnapshot(
    snapshot: MediaMemorySnapshot,
    request: MediaMemoryRecallRequest,
    bindings: ReadonlyArray<ReturnType<MediaResourceRegistry['resolve']>>,
  ): Promise<CollectedRecall> {
    const indexes = indexSnapshot(snapshot);
    const kinds = this.effectiveKinds(request);
    const includeHistorical =
      request.includeHistoricalVersions ??
      this.config.includeHistoricalVersions;

    const files = new Map<MediaFileVersionId, MediaMemoryRecallFile>();
    const candidates = new Map<MediaMemoryEntryId, CandidateEntry>();
    const gaps: CollectedRecall['gaps'] = [];

    for (const binding of bindings) {
      if (!binding) continue; // narrowed by the caller; keeps types honest （呼び出し側で絞り込み済みだが、型の整合のために確認）
      const boundVersion = snapshot.versions[binding.fileVersionId];
      const file = boundVersion
        ? snapshot.files[boundVersion.fileId]
        : undefined;
      if (!boundVersion || !file) {
        // The persistent graph no longer holds this binding (store was
        // corrupt-rebuilt). The session resource still exists — report
        // the memory about it as unavailable rather than erroring.
        // 永続グラフがこのバインドをもう保持していない（ストアが破損から作り直された）。セッションの
        // リソース自体はまだ存在するので、エラーにするのではなく、そのメモリを利用不可として報告する。
        gaps.push({
          scope: {},
          channels: expectedChannels(binding.mediaType),
          reason: 'artifact_unavailable',
          forResourceId: binding.resourceId,
          mediaType: binding.mediaType,
        });
        continue;
      }

      // Current-version-first (§9.5): consult the CURRENT version's graph
      // by default; historical versions only on explicit request.
      // 現在バージョン優先（§9.5）: 既定では現在バージョンのグラフを参照し、過去のバージョンは
      // 明示的に求められた場合だけ（新しい順で）参照する。
      const fileVersions = indexes.versionsByFile.get(file.fileId) ?? [];
      const currentVersion = snapshot.versions[file.currentVersionId];
      const consulted = includeHistorical
        ? [...fileVersions].sort((a, b) =>
            b.createdAt.localeCompare(a.createdAt),
          )
        : currentVersion
          ? [currentVersion]
          : [];

      for (const version of consulted) {
        files.set(version.fileVersionId, {
          fileId: file.fileId,
          fileVersionId: version.fileVersionId,
          current: version.fileVersionId === file.currentVersionId,
          mediaType: version.mediaType,
        });
      }
      // Explicit history hint (§9.5): the handle points at content that
      // is no longer current — list it as such even when not consulted.
      // 明示的な履歴ヒント（§9.5）: ハンドルがもう現在ではない内容を指している — 参照しない場合でも、
      // そうであることを示して一覧に載せる。
      if (!files.has(binding.fileVersionId)) {
        files.set(binding.fileVersionId, {
          fileId: file.fileId,
          fileVersionId: binding.fileVersionId,
          current: false,
          mediaType: boundVersion.mediaType,
        });
      }

      for (const version of consulted) {
        await this.collectVersion(
          snapshot,
          indexes,
          binding.resourceId,
          binding.rootFileId,
          version,
          kinds,
          request,
          candidates,
        );
      }

      // Gaps speak for the CURRENT version's processing state, always —
      // history inclusion widens the entries, not the obligation.
      // ギャップは常に現在バージョンの処理状態について述べる — 履歴を含めるとエントリは増えるが、
      // 報告すべき義務（ギャップ）は増えない。
      if (currentVersion) {
        gaps.push(
          ...(await this.gapsForVersion(
            snapshot,
            indexes,
            binding.resourceId,
            binding.rootFileId,
            file.fileRef,
            currentVersion,
          )),
        );
      }
    }

    return { files, candidates, gaps };
  }

  /** Availability pass + assembly shared by both recall shapes: bind a
   * session handle for each returned derived artifact still on disk,
   * degrade the lost ones to gaps, derive advisor suggestions and the
   * hit/partial/miss verdict.
   * （両方のリコール形式が共有する、利用可能性チェックと結果の組み立て: 返す派生成果物のうちまだディスクに
   * あるものにはセッションハンドルをバインドし、失われたものはギャップに格下げし、advisor の提案と
   * hit/partial/miss の判定を導出する。） */
  private async finishResult(
    snapshot: MediaMemorySnapshot,
    entries: CandidateEntry[],
    collected: CollectedRecall,
  ): Promise<MediaMemoryRecallResult> {
    const { files, gaps } = collected;
    // Artifact-availability pass for the derived media actually returned:
    // bind a session handle when the object is still on disk; otherwise
    // surface the loss as a gap instead of handing out a dead handle.
    // 実際に返す派生メディアについての成果物利用可能性チェック: オブジェクトがまだディスクにあれば
    // セッションハンドルをバインドし、なければ無効なハンドルを渡す代わりに、失われたことをギャップとして示す。
    for (const candidate of entries) {
      const derived = candidate.derived;
      if (!derived) continue;
      if (await pathExists(derived.fileRef)) {
        candidate.entry.resourceId = this.registry.bind({
          fileId: derived.fileId,
          fileVersionId: derived.versionId,
          rootFileId:
            snapshot.files[derived.fileId]?.rootFileId ?? derived.fileId,
          fileRef: derived.fileRef,
          mediaType: derived.mediaType,
        }).resourceId;
      } else {
        gaps.push({
          scope: candidate.entry.scope,
          channels: candidate.entry.channels,
          reason: 'artifact_unavailable',
          forResourceId: candidate.forResourceId,
          mediaType: derived.mediaType,
        });
      }
    }

    const resultEntries = entries.map((c) => c.entry);
    const resultGaps: MediaMemoryRecallGap[] = gaps.map(
      ({ scope, channels, reason }) => ({ scope, channels, reason }),
    );
    const nextPolicyActions = this.options?.advise
      ? gaps.flatMap((gap) =>
          this.options!.advise!({
            resourceId: gap.forResourceId,
            mediaType: gap.mediaType,
            gap: {
              scope: gap.scope,
              channels: gap.channels,
              reason: gap.reason,
            },
          }),
        )
      : [];

    const status: MediaMemoryRecallResult['status'] =
      resultEntries.length === 0
        ? 'miss'
        : resultGaps.length > 0
          ? 'partial'
          : 'hit';

    // Only when the budget actually cut something: an exhaustive page stays
    // as small as it was before this field existed (§9.4 minimal return).
    // 予算で実際に何かが切られたときだけ付ける: 網羅的なページは、このフィールドが無かった頃と同じ小ささを
    // 保つ（§9.4 の最小限の戻り値）。
    const matched = collected.candidates.size;
    return {
      status,
      files: [...files.values()],
      entries: resultEntries,
      gaps: resultGaps,
      ...(nextPolicyActions.length > 0 ? { nextPolicyActions } : {}),
      ...(matched > resultEntries.length ? { matchedEntries: matched } : {}),
    };
  }

  /** Request kinds narrowed to what configuration allows; an absent
   * request filter means "everything configured".
   * （リクエストの kinds を設定が許すものに絞り込む。リクエストにフィルターが無ければ「設定されたすべて」を意味する。） */
  private effectiveKinds(
    request: MediaMemoryRecallRequest,
  ): Set<OmniMemoryRecallKind> {
    const allowed = new Set(this.config.kinds);
    if (!request.kinds) return allowed;
    return new Set(request.kinds.filter((k) => allowed.has(k)));
  }

  /** Collect every matching entry reachable from one consulted version:
   * synthesized metadata for the version itself, then policy outputs and
   * executions across its whole derivation subgraph (the transcript of an
   * extracted audio track parents on the AUDIO version — only the
   * subgraph walk surfaces it for the movie's handle).
   * （参照する 1 つのバージョンから到達できる一致エントリをすべて集める: まずバージョン自身の合成メタデータ、
   * 次にその派生部分グラフ全体にわたるポリシー出力と実行（抽出した音声トラックの文字起こしの親は「音声」の
   * バージョンであり、部分グラフの走査をしてはじめて動画のハンドルに対してそれが見つかる）。）
   * 【補足】3 種類の候補を out（entryId → 候補）に追加する:
   *   1. metadata: バージョンの技術メタデータを JSON 文字列にした合成エントリ（ID は `metadata:<versionId>`）
   *   2. derived_media / policy_result: 実際の出力エントリ（roles / scope フィルターを適用）
   *   3. execution: 実行記録の要約を合成したエントリ（ID は `execution:<executionId>`）
   * roles フィルター指定時は、ロールを持たない 1 と 3 は対象外になる。 */
  private async collectVersion(
    snapshot: MediaMemorySnapshot,
    indexes: SnapshotIndexes,
    forResourceId: string,
    rootFileId: MediaFileId,
    version: MediaFileVersionRecord,
    kinds: Set<OmniMemoryRecallKind>,
    request: MediaMemoryRecallRequest,
    out: Map<MediaMemoryEntryId, CandidateEntry>,
  ): Promise<void> {
    const rolesFilter = request.roles;
    if (kinds.has('metadata') && !rolesFilter) {
      const entryId = `metadata:${version.fileVersionId}`;
      out.set(entryId, {
        entry: {
          entryId,
          kind: 'metadata',
          content: truncateChars(
            JSON.stringify({
              mediaType: version.mediaType,
              mimeType: version.mimeType,
              sizeBytes: version.sizeBytes,
              source: version.source,
              ...version.metadata,
            }),
            this.config.maxTextChars,
          ),
          scope: {},
          channels: ['technical_metadata'],
          coverage: { mode: 'complete', scope: {} },
          evidenceRefs: [{ fileVersionId: version.fileVersionId }],
          provenance: {
            omniConfigHash: version.recognition.ingestionConfigHash,
          },
        },
        createdAt: version.createdAt,
        forResourceId,
      });
    }

    for (const node of derivedSubgraph(
      snapshot,
      indexes,
      version,
      rootFileId,
    )) {
      if (kinds.has('derived_media') || kinds.has('policy_result')) {
        for (const entry of indexes.entriesByParent.get(node.fileVersionId) ??
          []) {
          if (!kinds.has(entry.kind)) continue;
          if (rolesFilter && (!entry.role || !rolesFilter.includes(entry.role)))
            continue;
          if (!scopeMatches(request.scope, entry.scope)) continue;
          const execution = snapshot.executions[entry.producedByExecutionId];
          const derivedVersion = entry.derivedVersionId
            ? snapshot.versions[entry.derivedVersionId]
            : undefined;
          out.set(entry.outputId, {
            entry: {
              entryId: entry.outputId,
              kind: entry.kind,
              ...(entry.role !== undefined ? { role: entry.role } : {}),
              ...(entry.inlineText !== undefined
                ? {
                    content: truncateChars(
                      entry.inlineText,
                      this.config.maxTextChars,
                    ),
                    // Say so when the payload is a prefix: coverage speaks
                    // for what was processed, so it stays `complete` and
                    // no gap is raised — the flag is the only signal that
                    // the model is not holding the whole text.
                    // 本体が先頭部分だけならそう明示する: カバレッジは処理された範囲を表すので `complete` の
                    // ままでギャップも出ない — モデルが全文を持っていないことを示すのはこのフラグだけである。
                    ...(entry.inlineText.length > this.config.maxTextChars
                      ? { contentTruncated: true }
                      : {}),
                  }
                : {}),
              ...(entry.disclosure !== undefined
                ? { disclosure: entry.disclosure }
                : {}),
              scope: entry.scope,
              channels: entry.channels,
              coverage: entry.coverage,
              evidenceRefs: [
                {
                  fileVersionId: entry.parentVersionId,
                  executionId: entry.producedByExecutionId,
                },
              ],
              provenance: provenanceOf(execution),
            },
            createdAt: entry.createdAt,
            forResourceId,
            ...(derivedVersion
              ? {
                  derived: {
                    versionId: derivedVersion.fileVersionId,
                    fileId: derivedVersion.fileId,
                    fileRef:
                      snapshot.files[derivedVersion.fileId]?.fileRef ?? '',
                    mediaType: derivedVersion.mediaType,
                  },
                }
              : {}),
          });
        }
      }

      if (kinds.has('execution') && !rolesFilter) {
        for (const execution of indexes.executionsBySource.get(
          node.fileVersionId,
        ) ?? []) {
          if (!scopeMatches(request.scope, execution.inputScope)) continue;
          const entryId = `execution:${execution.executionId}`;
          out.set(entryId, {
            entry: {
              entryId,
              kind: 'execution',
              content: truncateChars(
                JSON.stringify({
                  toolName: execution.toolName,
                  ...(execution.toolVersion !== undefined
                    ? { toolVersion: execution.toolVersion }
                    : {}),
                  finalArguments: execution.finalArguments,
                  completedAt: execution.completedAt,
                  outputCount: execution.outputRefs.length,
                }),
                this.config.maxTextChars,
              ),
              scope: execution.inputScope,
              channels: [],
              coverage: { mode: 'complete', scope: execution.inputScope },
              evidenceRefs: [
                {
                  fileVersionId: execution.sourceVersionId,
                  executionId: execution.executionId,
                },
              ],
              provenance: provenanceOf(execution),
            },
            createdAt: execution.completedAt,
            forResourceId,
          });
        }
      }
    }
  }

  /** Honest-gaps derivation (§9.4) for one CURRENT version: which of the
   * modality's expected channels have no evidence (not_processed), only
   * sampled/partial evidence (partial_coverage), and whether the source
   * bytes themselves are still on disk (artifact_unavailable, D5). Gap
   * truth is computed from the FULL subgraph, unfiltered — what the
   * request chose to see never changes what was processed.
   * （1 つの現在バージョンについての正直なギャップの導出（§9.4）: モダリティの期待チャネルのうち、
   * 根拠がまったく無いもの（not_processed）、サンプリング/部分的な根拠しか無いもの（partial_coverage）、
   * そして元のバイト列自体がまだディスクにあるか（artifact_unavailable、D5）。ギャップの真偽は
   * フィルターをかけない部分グラフ「全体」から計算する — リクエストが何を見ることにしたかで、
   * 何が処理されたかが変わることはない。）
   * 【補足】coverage.mode が complete / continuous の出力があるチャネルは「処理済み」、
   * それ以外の mode しか無いチャネルは「部分的」と判定する。 */
  private async gapsForVersion(
    snapshot: MediaMemorySnapshot,
    indexes: SnapshotIndexes,
    forResourceId: string,
    rootFileId: MediaFileId,
    fileRef: string,
    version: MediaFileVersionRecord,
  ): Promise<
    Array<
      MediaMemoryRecallGap & { forResourceId: string; mediaType: OmniModality }
    >
  > {
    const gaps: Array<
      MediaMemoryRecallGap & { forResourceId: string; mediaType: OmniModality }
    > = [];
    if (!(await pathExists(fileRef))) {
      // The source bytes are gone (D5): report the loss and STOP. Continuing
      // the channel scan would emit sibling `not_processed` gaps, and the
      // advisor — which only filters `artifact_unavailable` — would then
      // suggest evidence-gathering calls carrying a handle whose file no
      // longer exists: the gate resolves it and `assertMediaPolicyIo` fails,
      // a guaranteed-to-fail turn. Nothing can be gathered from a deleted
      // file, so "unavailable" is the complete and only honest gap.
      // 元のバイト列が消えている（D5）: その喪失を報告して「打ち切る」。チャネルの走査を続けると兄弟の
      // `not_processed` ギャップが出力され、advisor — `artifact_unavailable` しか除外しない — が、もう存在しない
      // ファイルを指すハンドルで根拠収集の呼び出しを提案してしまう: ゲートはそれを解決し、
      // `assertMediaPolicyIo` が失敗する、必ず失敗するターンになる。削除されたファイルからは何も集められない
      // ので、「利用不可」が完全かつ唯一の正直なギャップである。
      return [
        {
          scope: {},
          channels: expectedChannels(version.mediaType),
          reason: 'artifact_unavailable',
          forResourceId,
          mediaType: version.mediaType,
        },
      ];
    }

    const complete = new Set<MediaChannel>();
    const partial = new Set<MediaChannel>();
    for (const node of derivedSubgraph(
      snapshot,
      indexes,
      version,
      rootFileId,
    )) {
      for (const entry of indexes.entriesByParent.get(node.fileVersionId) ??
        []) {
        const full =
          entry.coverage.mode === 'complete' ||
          entry.coverage.mode === 'continuous';
        for (const channel of entry.channels) {
          (full ? complete : partial).add(channel);
        }
      }
    }

    const notProcessed: MediaChannel[] = [];
    const partialOnly: MediaChannel[] = [];
    for (const channel of expectedChannels(version.mediaType)) {
      if (complete.has(channel)) continue;
      (partial.has(channel) ? partialOnly : notProcessed).push(channel);
    }
    if (notProcessed.length > 0) {
      gaps.push({
        scope: {},
        channels: notProcessed,
        reason: 'not_processed',
        forResourceId,
        mediaType: version.mediaType,
      });
    }
    if (partialOnly.length > 0) {
      gaps.push({
        scope: {},
        channels: partialOnly,
        reason: 'partial_coverage',
        forResourceId,
        mediaType: version.mediaType,
      });
    }
    return gaps;
  }
}

// 【補足】ファイルの存在確認。fs.access は存在しなければ例外を投げるので、try/catch で真偽値に変換する。
async function pathExists(fileRef: string): Promise<boolean> {
  if (!fileRef) return false;
  try {
    await fs.access(fileRef);
    return true;
  } catch {
    return false;
  }
}

/** Order candidates by naive query-term overlap, then recency, then id
 * (full determinism), and apply the entry budget. Ranking never filters:
 * a zero-score entry still returns when the budget allows.
 * （候補を、素朴なクエリ語の重なり → 新しさ → id（完全な決定性のため）の順で並べ、エントリ予算を適用する。
 * 並べ替えは絞り込みをしない: 予算が許せば 0 点のエントリも返る。）
 * 【補足】スコアは「ロール・内容・ツール名を連結した文字列に含まれるトークンの数」。 */
function rankAndSlice(
  candidates: CandidateEntry[],
  query: string,
  limit: number,
): CandidateEntry[] {
  const tokens = tokenize(query);
  const scored = candidates.map((candidate) => {
    const haystack = [
      candidate.entry.role ?? '',
      candidate.entry.content ?? '',
      candidate.entry.provenance.toolName ?? '',
    ]
      .join(' ')
      .toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) score += 1;
    }
    return { candidate, score };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.candidate.createdAt.localeCompare(a.candidate.createdAt) ||
      a.candidate.entry.entryId.localeCompare(b.candidate.entry.entryId),
  );
  return scored.slice(0, Math.max(0, limit)).map((s) => s.candidate);
}

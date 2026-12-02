/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Multimodal media memory — persistent record types (upstream design M
 * §5–§8). Everything here is data shape only: collection semantics live
 * in the collector, persistence in the store, and read access in the
 * recall service. Two invariants shape every type in this file:
 *
 * - Persistent identity is separate from filesystem reality. These
 *   persistent IDs are never model-USABLE references: recall and the media
 *   policy gate accept only a session handle (`resourceId`) or a displayed
 *   local path, never a `fileId` / `fileVersionId`. They do ride along as
 *   provenance metadata inside a recall payload (which the recall tool
 *   serializes whole to the model), and locators are sanitized before they
 *   enter a record. (Separately, the SESSION registry may surface a
 *   model-visible local file's own absolute path in its 【媒体路径】
 *   annotation — see `formatResourcePathText` — but that is the live path
 *   the model already read, never one of these persistent identifiers.)
 * - Only two collection triggers exist — FileRecognized and
 *   OmniPolicySucceeded — so every record traces back to a completed
 *   recognition or a fully-committed policy execution.
 *
 * 日本語
 * マルチモーダル（画像・音声・動画など）のメディアメモリ — 永続化されるレコード型
 * （上流設計 M §5〜§8）。ここにあるのはデータの形だけで、収集の意味論はコレクター、
 * 永続化はストア、読み出しはリコール（recall）サービスが担う。このファイルのすべての型は
 * 次の 2 つの不変条件に従う:
 *
 * - 永続的な識別子はファイルシステム上の実体とは分離されている。これらの永続 ID は
 *   モデルが「使える」参照には決してならない。リコールとメディアポリシーのゲートが受け付けるのは
 *   セッションハンドル（`resourceId`）か表示済みのローカルパスだけで、`fileId` / `fileVersionId`
 *   は受け付けない。ただしリコール結果のペイロード（リコールツールがそのまま全体をモデルへ
 *   シリアライズする）の中には来歴（provenance）メタデータとして含まれ、ロケーターはレコードに
 *   入る前にサニタイズされる。（別件として、セッションレジストリはモデルから見えるローカルファイル
 *   自身の絶対パスを【媒体路径】注記に出すことがある — `formatResourcePathText` を参照 —
 *   が、それはモデルがすでに読んだ実パスであり、これらの永続 ID ではない。）
 * - 収集トリガーは FileRecognized と OmniPolicySucceeded の 2 つしかない。したがって
 *   すべてのレコードは、完了した認識処理か、完全にコミットされたポリシー実行に遡れる。
 *
 * 【補足】このファイルの役割: media-memory モジュール全体で共有する型定義のみを置く。
 * データモデルは「ファイル（MediaFileRecord）→ バージョン（MediaFileVersionRecord）→
 * ポリシー実行（MediaPolicyExecutionRecord）→ 出力エントリ（NormalizedPolicyOutput）」という
 * グラフ構造で、store.ts が JSON 1 ファイル（MediaMemorySnapshot）として保存し、
 * service.ts が書き込み、recall.ts が読み出す。
 */

import type { MediaProbeResult } from '../../omni/ffmpeg.js';
import type { OmniModality } from '../../omni/recognition.js';

// ─── Persistent IDs (M §5.1) ────────────────────────────────────────────
// String aliases, not branded types: records cross a JSON boundary where
// brands cannot survive, and the alias names keep signatures readable.
//
// 日本語
// ─── 永続 ID（M §5.1）───
// ブランド型ではなく単なる文字列エイリアス。レコードはブランドが保持されない JSON の境界を越えるため。
// エイリアス名を付けておくことで関数シグネチャを読みやすく保つ。
// 【補足】ブランド型（branded type）とは `string & { __brand: 'X' }` のように擬似的な区別を付ける
// TypeScript のテクニック。ここではあえて使わず、型としてはすべて同じ string である点に注意。

/** Stable identity of one logical media file (a fileRef the user or a
 * tool introduced). Survives content changes — versions hang off it.
 * （論理的なメディアファイル 1 つ（ユーザーやツールが持ち込んだ fileRef）の安定した識別子。
 * 内容が変わっても維持され、バージョンはこれにぶら下がる。） */
export type MediaFileId = string;

/** Immutable identity of one content state (full SHA-256) of a file. （ファイルのある内容状態（完全な SHA-256）を表す不変の識別子。） */
export type MediaFileVersionId = string;

/** Identity of one memory entry (a normalized policy output or metadata
 * record surfaced by recall).
 * （メモリエントリ 1 件の識別子。正規化されたポリシー出力、またはリコールで提示されるメタデータレコード。） */
export type MediaMemoryEntryId = string;

/** Identity of one committed policy execution. （コミット済みのポリシー実行 1 回の識別子。） */
export type PolicyExecutionId = string;

// ─── Scope / channel / coverage (M §5.4) ────────────────────────────────
// （スコープ・チャネル・カバレッジ）

/** Region of a media version an entry or execution covers. An empty
 * object means the whole version.
 * （エントリや実行が対象とするメディアバージョン内の範囲。空オブジェクトはバージョン全体を意味する。）
 * 【補足】temporal は時間範囲（ミリ秒）、spatial は正規化座標（unit: 'normalized'）の矩形、frameRange はフレーム範囲、
 * streamIndexes / audioChannels はストリーム・音声チャネルの指定。 */
export interface MediaScope {
  temporal?: { startMs: number; endMs: number };
  spatial?: {
    x: number;
    y: number;
    width: number;
    height: number;
    unit: 'normalized';
  };
  frameRange?: { start: number; end: number };
  streamIndexes?: number[];
  audioChannels?: number[];
}

/** Information channel an entry speaks for. （エントリが表す情報チャネル。技術メタデータ・映像・音響・発話テキスト・画面内テキスト。） */
export type MediaChannel =
  | 'technical_metadata'
  | 'visual'
  | 'acoustic'
  | 'speech_text'
  | 'onscreen_text';

/** How completely an entry covers its scope. （エントリがスコープをどの程度網羅しているか。完全・連続・サンプリング・部分・要約。） */
export interface MediaCoverage {
  mode: 'complete' | 'continuous' | 'sampled' | 'partial' | 'summary';
  scope: MediaScope;
}

// ─── File / version records (M §5.2) ────────────────────────────────────
// （ファイル / バージョンのレコード）

/** Where a media file entered the system. （メディアファイルがシステムに入ってきた経路。ユーザー・ツール・ポリシー（派生物）。） */
export type MediaFileOrigin = 'user' | 'tool' | 'policy';

// 【補足】論理ファイル 1 つのレコード。内容が変わると currentVersionId が新しいバージョンを指す。
export interface MediaFileRecord {
  fileId: MediaFileId;
  /** Harness-internal locator: absolute path for local user/tool files
   * (identity = localPath + sha256, storage design S §4 — the bytes stay
   * in place), managed object path for derivatives. Keys the idempotent
   * FileRecognized upsert and lets recall detect deleted local files
   * (artifact_unavailable gap). This PERSISTENT locator is never surfaced
   * through recall payloads. (The live SESSION registry separately shows a
   * model-visible local file its own absolute path in the annotation — the
   * path it already read — but that is not this record field.)
   *
   * 日本語
   * ハーネス内部用のロケーター。ローカルのユーザー/ツールファイルなら絶対パス
   * （識別 = localPath + sha256、ストレージ設計 S §4 — バイト列はその場に置いたまま）、派生物なら
   * 管理オブジェクトのパス。冪等な FileRecognized アップサートのキーとなり、リコール時にローカル
   * ファイルの削除を検出する（artifact_unavailable ギャップ）ためにも使う。この「永続」ロケーターは
   * リコールのペイロードには決して出さない。（ライブのセッションレジストリは別途、モデルから見える
   * ローカルファイルにその絶対パス（モデルが既に読んだパス）を注記で示すが、それはこのフィールドではない。） */
  fileRef: string;
  /** Root of the derivation tree this file belongs to. A user/tool file
   * is its own root; a policy derivative inherits its source's root.
   * Bounds every graph traversal (M §7).
   * （このファイルが属する派生ツリーのルート。ユーザー/ツールのファイルは自身がルート、
   * ポリシーの派生物は元ファイルのルートを引き継ぐ。すべてのグラフ探索の範囲を限定する。） */
  rootFileId: MediaFileId;
  origin: MediaFileOrigin;
  currentVersionId: MediaFileVersionId;
  createdAt: string;
}

/** Sanitized description of where a version's bytes came from. Never a
 * raw filesystem path for user files — recall consumers must not learn
 * real paths (M §5.2/§15).
 * （バージョンのバイト列の出所をサニタイズして記述したもの。ユーザーファイルの生のファイルパスは
 * 決して入れない — リコールの利用者に実パスを知られてはならない。） */
export interface MediaVersionSource {
  /** 'local' user/tool file, 'managed' promoted object, 'url' download. （'local' はユーザー/ツールのファイル、'managed' は昇格された管理オブジェクト、'url' はダウンロード。） */
  protocol: 'local' | 'managed' | 'url';
  /** Sanitized locator: basename for local files, sha256-addressed
   * object key for managed content, origin host for URLs.
   * （サニタイズ済みロケーター。ローカルならファイル名のみ、管理コンテンツなら sha256 で
   * アドレスされたオブジェクトキー、URL なら取得元ホスト。） */
  locator: string;
}

/** Recognition summary persisted with a version (M §5.2): enough to
 * decide whether a past recognition is still trustworthy under today's
 * configuration without re-probing.
 * （バージョンと一緒に保存される認識結果の要約。再プローブせずに、過去の認識が現在の設定下でも
 * 信頼できるかを判断するのに十分な情報。）
 * 【補足】ingestionConfigHash（取り込み設定のハッシュ）や detectorVersion が変われば再認識が必要と判断できる。 */
export interface MediaVersionRecognition {
  ingestionConfigHash: string;
  detectorVersion: string;
  probeStatus: 'complete' | 'partial' | 'unavailable';
}

// 【補足】ファイルのある内容状態（バージョン）1 つのレコード。parentVersionId / producedByExecutionId により
// 派生関係（どのバージョンからどの実行で作られたか）のグラフ辺を表す。
export interface MediaFileVersionRecord {
  fileVersionId: MediaFileVersionId;
  fileId: MediaFileId;
  /** Full content SHA-256 — the sole version-identity criterion (M §11). （内容全体の SHA-256。バージョンの同一性を判定する唯一の基準。） */
  sha256: string;
  mediaType: OmniModality;
  metadata: MediaProbeResult;
  sizeBytes: number;
  mimeType: string;
  source: MediaVersionSource;
  recognition: MediaVersionRecognition;
  /** DERIVED_FROM edge: the source version a policy derived this from. （DERIVED_FROM 辺: ポリシーがこれを派生させた元のバージョン。） */
  parentVersionId?: MediaFileVersionId;
  /** PRODUCED_BY edge: the execution that produced this version. （PRODUCED_BY 辺: このバージョンを生成した実行。） */
  producedByExecutionId?: PolicyExecutionId;
  createdAt: string;
}

// ─── Policy execution records (M §5.3) ──────────────────────────────────
// （ポリシー実行のレコード）

/** Who initiated the execution. Mirrors core's ToolExecutionOrigin but
 * persists independently — wire types must stay free to evolve.
 * （実行を開始した主体。core の ToolExecutionOrigin と同じ構造だが独立して永続化する —
 * 通信用の型は自由に進化できなければならないため。）
 * 【補足】kind を判別子とする判別可能ユニオン（discriminated union）。固定ポリシー（前処理 / 転送ガード段階）、
 * モデル、クライアントの 3 種。 */
export type MediaExecutionOrigin =
  | {
      kind: 'fixed_policy';
      policyId: string;
      stage: 'preprocessing' | 'transport_guard';
    }
  | { kind: 'model' }
  | { kind: 'client' };

// 【補足】ポリシー（メディア処理ツール。文字起こし・OCR・キーフレーム抽出など）の実行 1 回の記録。
export interface MediaPolicyExecutionRecord {
  executionId: PolicyExecutionId;
  /** Orchestrator staging invocation id (= scheduler callId). （オーケストレーターのステージング呼び出し ID（= スケジューラーの callId）。） */
  invocationId: string;
  /** EXECUTED_ON edge: the version the tool ran against. （EXECUTED_ON 辺: ツールが処理したバージョン。） */
  sourceVersionId: MediaFileVersionId;
  rootFileId: MediaFileId;
  executionOrigin: MediaExecutionOrigin;
  toolName: string;
  /** Media-policy descriptor version of the tool implementation; absent
   * when the tool declares none (the descriptor field is optional).
   * （ツール実装のメディアポリシー記述子のバージョン。ツールが宣言していなければ無い（記述子のフィールドは任意）。） */
  toolVersion?: string;
  /** Arguments after defaults/locked/runtime resolution — the values the
   * tool actually ran with (reserved runtime keys like inputPath are
   * excluded: they are per-invocation filesystem details, not
   * reproducible tool configuration).
   * （既定値・固定値・実行時解決を適用した後の引数 — ツールが実際に使った値。inputPath のような
   * 予約済みの実行時キーは除外する。呼び出しごとのファイルシステム上の詳細であって、
   * 再現可能なツール設定ではないため。） */
  finalArguments: Record<string, unknown>;
  /** Region of the source version the execution consumed. （実行が消費した元バージョン内の範囲。） */
  inputScope: MediaScope;
  /** Hash of the resolved omni configuration relevant to this run. （この実行に関係する、解決済み omni 設定のハッシュ。） */
  omniConfigHash: string;
  /** HAS_OUTPUT edges. （HAS_OUTPUT 辺。実行が生んだ出力エントリの ID 一覧。） */
  outputRefs: MediaMemoryEntryId[];
  /** Set when this record is a reuse of an earlier execution (same
   * content-identity cache key, M §11): points at the execution whose
   * outputs were reused instead of duplicating nodes.
   * （このレコードが以前の実行の再利用（同じ内容同一性キャッシュキー）である場合に設定される。
   * ノードを複製する代わりに出力を再利用した元の実行を指す。） */
  reusedExecutionId?: PolicyExecutionId;
  startedAt: string;
  completedAt: string;
}

// ─── Memory entries (M §5.5 / §6.3) ─────────────────────────────────────
// （メモリエントリ）

/** Media-typed roles a v1 policy output may carry. Free-form strings are
 * accepted from tools; these are the ones recall understands natively.
 * （v1 のポリシー出力が持ちうるメディア種別のロール。ツールからは自由な文字列も受け付けるが、
 * リコールがネイティブに理解するのはこれら: 文字起こし・OCR・キャプション・要約・キーフレーム・
 * クリップ・抽出音声。） */
export type KnownMediaMemoryRole =
  | 'transcript'
  | 'ocr'
  | 'caption'
  | 'summary'
  | 'keyframe'
  | 'clip'
  | 'extracted_audio';

/** Reference to a stored artifact backing a derived_media entry. （derived_media エントリの実体となる保存済み成果物への参照。） */
export interface MediaArtifactRef {
  storage: 'managed' | 'workspace';
  /** Content-addressed object key when managed, as `sha256/<hex>` — the
   * form the object store resolves and the only field an entry's bytes can
   * be re-found by after the producing run is gone.
   * （管理ストレージの場合の、内容アドレス方式のオブジェクトキー（`sha256/<hex>` 形式）。
   * オブジェクトストアが解決できる形であり、生成した実行が終わった後にエントリのバイト列を
   * 再発見できる唯一のフィールド。） */
  managedId?: string;
  workspacePath?: string;
  mimeType: string;
  sizeBytes: number;
}

/** One normalized policy output as committed to memory. Sourced ONLY
 * from a PolicyArtifactBatch (M §6.3) — never llmContent/returnDisplay
 * or hook-injected artifacts.
 * （メモリにコミットされた、正規化済みのポリシー出力 1 件。出所は PolicyArtifactBatch だけであり、
 * llmContent / returnDisplay やフックが注入した成果物からは決して作らない。）
 * 【補足】kind が 'derived_media' なら派生メディア（キーフレーム画像・抽出音声など）で artifactRef を持ち、
 * 'policy_result' ならテキスト結果（文字起こし・OCR など）で inlineText を持つ。 */
export interface NormalizedPolicyOutput {
  outputId: MediaMemoryEntryId;
  kind: 'derived_media' | 'policy_result';
  role?: string;
  artifactRef?: MediaArtifactRef;
  /** Bounded inline text (transcripts, OCR). Never larger than
   * `collection.maxInlineTextBytes`.
   * （サイズ上限付きのインラインテキスト（文字起こし・OCR）。`collection.maxInlineTextBytes` を超えない。） */
  inlineText?: string;
  disclosure?: string;
  scope: MediaScope;
  channels: MediaChannel[];
  coverage: MediaCoverage;
  /** Version of the SOURCE media this output describes. （この出力が説明している「元」メディアのバージョン。） */
  parentVersionId: MediaFileVersionId;
  producedByExecutionId: PolicyExecutionId;
  /** For derived_media outputs: the fileVersionId of the derivative's
   * own version record (the DERIVED_FROM child).
   * （derived_media 出力の場合: 派生物自身のバージョンレコードの fileVersionId（DERIVED_FROM の子側）。） */
  derivedVersionId?: MediaFileVersionId;
  createdAt: string;
}

// ─── Store snapshot shape (v1 JSON backend) ─────────────────────────────
// （ストアのスナップショット形式。v1 の JSON バックエンド）

/** Whole-store snapshot persisted as one JSON document. v1 keeps the
 * entire graph in one file (`.qwen/omni/memory.json`) — swapping the
 * backend later changes only the store internals (S4 precedent D2).
 * （ストア全体を 1 つの JSON ドキュメントとして保存したスナップショット。v1 はグラフ全体を 1 ファイル
 * （`.qwen/omni/memory.json`）に保持する。後でバックエンドを差し替えても変わるのはストア内部だけ。）
 * 【補足】Record<K, V> は Java の Map<K, V> に近いが、実体はプレーンな JS オブジェクト（JSON 化しやすい）。 */
export interface MediaMemorySnapshot {
  schemaVersion: 1;
  files: Record<MediaFileId, MediaFileRecord>;
  versions: Record<MediaFileVersionId, MediaFileVersionRecord>;
  executions: Record<PolicyExecutionId, MediaPolicyExecutionRecord>;
  entries: Record<MediaMemoryEntryId, NormalizedPolicyOutput>;
}

// ─── Collection inputs (collector-facing) ───────────────────────────────
// （収集処理への入力。コレクター向け）

/** Everything the FileRecognized trigger point knows about a file at the
 * moment recognition completes (M §6.1 preconditions: mediaType decided,
 * full SHA-256 available, metadata + definite probeStatus).
 * （認識が完了した時点で FileRecognized トリガーがファイルについて知っているすべての情報。
 * 前提条件: mediaType が確定、完全な SHA-256 が得られている、メタデータと確定した probeStatus がある。） */
export interface FileRecognizedEvent {
  /** Identity key for the logical file. For user/tool local files this
   * is the absolute path (identity = localPath + sha256, storage design
   * S §4 — the bytes are NOT copied into the object store); for managed
   * derivatives it is the object path. Used only to derive/lookup the
   * fileId — persisted records carry the sanitized `source` instead.
   * （論理ファイルの識別キー。ローカルのユーザー/ツールファイルなら絶対パス（識別 = localPath + sha256。
   * バイト列はオブジェクトストアにコピーしない）、管理された派生物ならオブジェクトパス。
   * fileId の導出・検索にのみ使い、永続レコードには代わりにサニタイズ済みの `source` を保存する。） */
  fileRef: string;
  sha256: string;
  mediaType: OmniModality;
  metadata: MediaProbeResult;
  sizeBytes: number;
  mimeType: string;
  origin: MediaFileOrigin;
  source: MediaVersionSource;
  recognition: MediaVersionRecognition;
  /** For policy derivatives: lineage edges known at recognition time. （ポリシー派生物の場合: 認識時点で分かっている系譜の辺。） */
  parentVersionId?: MediaFileVersionId;
  /** For policy derivatives: root inherited from the source file. （ポリシー派生物の場合: 元ファイルから引き継いだルート。） */
  rootFileId?: MediaFileId;
}

/** Result of committing (or staging) a FileRecognized event. （FileRecognized イベントをコミット（またはステージング）した結果。） */
export interface FileRecognizedCommit {
  fileId: MediaFileId;
  fileVersionId: MediaFileVersionId;
  rootFileId: MediaFileId;
  /** False when the version already existed (idempotent re-recognition). （バージョンが既に存在していた場合は false（冪等な再認識）。） */
  created: boolean;
}

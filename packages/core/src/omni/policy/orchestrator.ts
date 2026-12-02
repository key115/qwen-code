/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import type { ToolCallRequestInfo } from '../../core/turn.js';
import type {
  MediaPolicyToolDescriptor,
  ToolArtifact,
} from '../../tools/tools.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { estimateRawResourceTokens } from '../estimation.js';
import {
  extensionForMime,
  hashFileSha256,
  recognizeMediaFile,
  type RecognizedMedia,
} from '../recognition.js';
import type { OmniObjectStore } from '../storage.js';
import {
  conditionUsesNamespace,
  evaluateFixedPolicyCondition,
  type FixedPolicyConditionContext,
  type MemoryConditionField,
  type RequestConditionField,
  type ResourceConditionField,
} from './conditions.js';
import {
  computePolicyFingerprint,
  OmniDegradationCache,
} from './degradation-cache.js';
import { isOmniDerivationSuspended, settleOmniGc } from '../gc.js';
import { DEFAULT_OMNI_PROCESSING_LIMITS } from './config.js';
import { resolvePolicyToolSettings } from './tools/media-policy-tool.js';
import type {
  MediaMemoryBinding,
  MediaMemoryService,
  PolicyOutputInput,
  ReusableExecutionOutputs,
} from '../../services/media-memory/index.js';
import type {
  FixedPolicyOrigin,
  NormalizedFixedPolicy,
  NormalizedOmniProcessingLimits,
} from './types.js';

const debugLogger = createDebugLogger('omni:policy');
// 【補足】このファイルの役割: Omni の「固定ポリシー（fixed policy）オーケストレーター」。
// 認識済みのメディア 1 件（ルート）に対し、設定された固定ポリシー（例: 大きすぎる画像の縮小、
// 動画の解像度ダウン、音声の文字起こし）を優先度順に照合し、該当するメディアポリシーツールを
// 通常のツール実行経路（nonInteractiveToolExecutor の executeToolCall）でステージングディレクトリ内に
// 実行させ、出力成果物を検証してオブジェクトストア（内容アドレス）へ昇格し、最終的にモデルへ送る
// メディア集合（deliveries）とテキスト（fileDeliveries）を返す。
// 主な呼び出し元: ../index.ts（ユーザー入力・ツール結果メディアの前処理と転送ガード）、
// ../reactive-degrade.ts（プロバイダーが拒否した後の段階的な縮退）。
// 関連: ./conditions.ts（when 条件評価）、./degradation-cache.ts（変換結果の再利用）、
// ./config.ts（正規化済みポリシー）、../../services/media-memory/（実行記録の保存）。
// 重要な性質: 実行回数・成果物数・バイト数・深さの予算で必ず停止し、失敗時は staging を
// quarantine へ移して部分状態を残さない。

/** One resource in the final delivery set produced by the orchestrator. */
/** 日本語: オーケストレーターが作る最終的な送信セット中のリソース 1 件。 */
export interface PolicyDeliveryResource {
  /** Absolute path of the deliverable file (the original input, or a
   * promoted derivative inside `objects/`). */
  /** 日本語: 送信対象ファイルの絶対パス（元の入力、または `objects/` 内に昇格された派生物）。 */
  filePath: string;
  recognized: RecognizedMedia;
  /** Content hash when already known (always set for derivatives; set on
   * the source only if a policy run had to hash it). */
  /** 日本語: 既知の場合の内容ハッシュ（派生物では常に設定。元ファイルではポリシー実行で
   * ハッシュ計算が必要だった場合のみ設定）。 */
  sha256?: string;
  /** Disclosure that must accompany the resource (lossy derivatives). */
  /** 日本語: リソースに必ず添える開示文（非可逆な派生物の場合）。 */
  disclosure?: string;
  /** True when the resource is a lossy derivative of the user's input. */
  /** 日本語: リソースがユーザー入力の非可逆な派生物であれば true。 */
  degraded?: boolean;
  /** Media-memory identity of this resource, when memory collection is
   * active (S5): threaded so downstream policy passes (transport guard,
   * reactive ladder) commit onto the same lineage graph. */
  /** 日本語: メモリー収集が有効なときの、このリソースのメディアメモリー上の識別情報（S5）:
   * 下流のポリシー処理（転送ガード、反応的な縮退の段階）が同じ系譜グラフにコミットできるよう引き継ぐ。 */
  memoryBinding?: MediaMemoryBinding;
}

/** Size ceiling for non-media (`kind: 'file'`) policy artifacts — the
 * "bounded" in upstream P's transcript protocol. Text this size is far
 * beyond any real transcript; anything bigger is a runaway tool. */
/** 日本語: メディアでない（`kind: 'file'`）ポリシー成果物のサイズ上限 — 上流 P の文字起こし
 * プロトコルでいう「上限付き」。このサイズのテキストは実際の文字起こしをはるかに超え、
 * それより大きいものは暴走したツールである。 */
export const MAX_FILE_ARTIFACT_BYTES = 256 * 1024;

/**
 * One included non-media file artifact (upstream P §6.2 transcript
 * protocol): NOT a media resource — it skipped media recognition, was
 * validated as bounded UTF-8 text instead, and is delivered as a text
 * Part rather than uploaded. `text` carries the full content, read within
 * {@link MAX_FILE_ARTIFACT_BYTES} at validation time, so delivery never
 * re-reads the file.
 *
 * 日本語
 * 含められた（include）メディアでないファイル成果物 1 件（上流 P §6.2 の文字起こしプロトコル）:
 * メディアリソース「ではない」— メディア認識を経ず、代わりに上限付きの UTF-8 テキストとして検証され、
 * アップロードではなくテキストの Part として送られる。`text` は全内容を持ち、検証時に
 * {@link MAX_FILE_ARTIFACT_BYTES} 以内で読み込まれるので、送信時にファイルを再読み込みしない。
 */
export interface PolicyFileDelivery {
  /** Promoted object path (registration/record; content is in `text`). */
  /** 日本語: 昇格済みオブジェクトのパス（登録/記録用。内容は `text` にある）。 */
  filePath: string;
  /** `metadata.omniRole` of the artifact (e.g. 'transcript'). */
  /** 日本語: 成果物の `metadata.omniRole`（例: 'transcript'）。 */
  role?: string;
  mimeType: string;
  text: string;
  sha256: string;
  sizeBytes: number;
  /** Disclosure that must accompany the text (lossy derivations). */
  /** 日本語: テキストに必ず添える開示文（非可逆な派生の場合）。 */
  disclosure?: string;
}

/** Debug/telemetry record of one policy decision that did real work (or
 * failed to). Pure matching misses are deliberately unrecorded — with the
 * system defaults active on every delivery, zero-policy runs must stay
 * zero-noise. */
/** 日本語: 実際に作業をした（または失敗した）ポリシー判断 1 件のデバッグ/テレメトリ記録。
 * 単なる照合の不一致は意図的に記録しない — システム既定がすべての送信で有効なので、
 * ポリシーがゼロ件の実行はノイズもゼロでなければならない。 */
export interface PolicyRunRecord {
  policyId: string;
  toolName: string;
  outcome:
    | 'succeeded'
    | 'cache_hit'
    | 'no_op'
    | 'failed'
    | 'condition_unavailable'
    | 'budget_exhausted';
  /** Display label of the resource the policy ran against. */
  /** 日本語: ポリシーが対象としたリソースの表示ラベル。 */
  resource: string;
  /** Fields that made a `when` condition undecidable. */
  /** 日本語: `when` 条件を決定不能にしたフィールド。 */
  missingFields?: string[];
  error?: string;
}

// 【補足】runFixedPolicies のオプション。呼び出し元（../index.ts 等）が段階（前処理/転送ガード）ごとに
// policies を切り替えて渡す。
export interface RunFixedPoliciesOptions {
  store: OmniObjectStore;
  policies: NormalizedFixedPolicy[];
  signal?: AbortSignal;
  /** Returns true when the tool that owns this media accepted the turn stop. */
  /** 日本語: このメディアを所有するツールがターン停止を受け入れたら true を返す
   * （./fixed-policy-hook-stop.ts の captureFixedPolicyHookStopReporter で得たもの）。 */
  onHookStop?: (reason: string) => boolean;
  /** Request/session condition namespaces from the caller. The resource
   * namespace is always derived from each item's recognition, and
   * `request.totalEstimatedMediaTokens` is computed internally from the
   * pending delivery set unless the caller supplies its own `request`
   * (a future multi-root caller that knows the full request set). */
  /** 日本語: 呼び出し元から渡される request/session 条件名前空間。resource 名前空間は常に各項目の
   * 認識結果から導出され、`request.totalEstimatedMediaTokens` は、呼び出し元が独自の `request` を
   * 渡さない限り（リクエスト全体を知る将来のマルチルート呼び出し元）、保留中の送信セットから内部で計算される。
   * 【補足】Pick<T, K> は T から K のプロパティだけを取り出した型。 */
  conditionContext?: Pick<FixedPolicyConditionContext, 'request' | 'session'>;
  /** Injectable for tests; defaults to the store-rooted cache. */
  /** 日本語: テスト用に注入可能。既定はストアを起点とするキャッシュ。 */
  degradationCache?: OmniDegradationCache;
  /** Per-root derivation budgets (decision D11); the system defaults
   * apply when the caller has no normalized processing config. */
  /** 日本語: ルートごとの派生予算（決定 D11）。呼び出し元が正規化済みの処理設定を持たない場合は
   * システム既定が適用される。 */
  limits?: NormalizedOmniProcessingLimits;
  /** Media-memory collection (S5). When present, successful executions
   * commit onto the memory graph; `sourceBinding` is the root resource's
   * identity when the caller already recorded it. Collection failures
   * never block delivery (design M §6.4). */
  /** 日本語: メディアメモリーの収集（S5）。指定されていれば、成功した実行はメモリーグラフにコミットされる。
   * `sourceBinding` は、呼び出し元がすでに記録済みの場合のルートリソースの識別情報。収集の失敗が
   * 送信を妨げることは決してない（設計 M §6.4）。 */
  memory?: {
    service: MediaMemoryService;
    sourceBinding?: MediaMemoryBinding;
  };
}

/** Root resource entering the orchestrator. */
/** 日本語: オーケストレーターに入るルートリソース。 */
export interface PolicySourceResource {
  filePath: string;
  recognized: RecognizedMedia;
  /** User-recognizable name for records and error messages. */
  /** 日本語: 記録やエラーメッセージ用の、ユーザーが認識できる名前。 */
  displayName: string;
  // 【補足】Extract<U, 'user' | 'tool'> はユニオン型 U から指定メンバーだけを取り出す。ルートの起点は
  // ユーザー入力かツール出力のどちらかで、'policy' にはならない。
  origin: Extract<FixedPolicyOrigin, 'user' | 'tool'>;
  /** Content hash when the caller already computed it (memory
   * collection records it at recognition time); avoids re-hashing. */
  /** 日本語: 呼び出し元が計算済みの場合の内容ハッシュ（メモリー収集は認識時に記録する）。
   * 再ハッシュを避ける。 */
  sha256?: string;
}

/** Thrown when a policy invocation fails and the failure must abort the
 * delivery (`onFailure: 'abort'`, or any transport-guard policy). */
/** 日本語: ポリシー呼び出しが失敗し、その失敗で送信を中止しなければならない場合
 * （`onFailure: 'abort'`、または任意の転送ガードポリシー）に投げられる。
 * 【補足】コンストラクタ引数の `readonly policyId` はパラメータープロパティ（宣言と代入を兼ねる TS 構文）。 */
export class OmniPolicyExecutionError extends Error {
  constructor(
    message: string,
    readonly policyId: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'OmniPolicyExecutionError';
  }
}

/** Work-queue item: a resource that may still be matched by policies. */
/** 日本語: 作業キューの項目: まだポリシーに照合される可能性のあるリソース。 */
interface WorkItem {
  filePath: string;
  recognized: RecognizedMedia;
  label: string;
  origin: FixedPolicyOrigin;
  sha256?: string;
  disclosure?: string;
  degraded?: boolean;
  /** Media-memory identity of this item (S5). Set on the root from
   * `options.memory.sourceBinding` and on derived items from the commit
   * of the execution that produced them; absent when memory is off or
   * the identity is unknown (commit failed). */
  /** 日本語: この項目のメディアメモリー上の識別情報（S5）。ルートでは `options.memory.sourceBinding`
   * から、派生項目ではそれを生成した実行のコミットから設定される。メモリーが無効、または識別情報が
   * 不明（コミット失敗）の場合は存在しない。 */
  memoryBinding?: MediaMemoryBinding;
  /** Per-derivation-chain run counts (policy id → runs). Copied — never
   * shared — on derivation, so sibling branches cap independently. */
  /** 日本語: 派生チェーンごとの実行回数（ポリシー id → 回数）。派生時には共有せず「コピー」するので、
   * 兄弟の枝はそれぞれ独立に上限に達する。 */
  lineageRuns: Map<string, number>;
  /** Derivation-chain length from the root (root = 0). */
  /** 日本語: ルートからの派生チェーンの長さ（ルート = 0）。 */
  depth: number;
  // 【補足】deliver: 最終的にモデルへ送るか（置き換えられた元メディアは false になる）。
  deliver: boolean;
  /** Whether the item enters policy matching (`output.reprocessMedia`). */
  /** 日本語: 項目がポリシー照合に入るか（`output.reprocessMedia`）。 */
  process: boolean;
}

/** Result of one actual policy execution. */
/** 日本語: 実際のポリシー実行 1 回分の結果。 */
interface PolicyExecution {
  outcome: 'succeeded' | 'cache_hit' | 'no_op';
  derived: Array<{
    filePath: string;
    recognized: RecognizedMedia;
    sha256: string;
    disclosure?: string;
    degraded: boolean;
    /** `metadata.omniRole`, when the tool labeled the artifact. */
    /** 日本語: ツールが成果物にラベル付けした場合の `metadata.omniRole`。 */
    role?: string;
    /** Media-memory identity, when collection committed this artifact. */
    /** 日本語: 収集がこの成果物をコミットした場合のメディアメモリー上の識別情報。 */
    memoryBinding?: MediaMemoryBinding;
  }>;
  /** Non-media file artifacts (transcripts). Never re-enter matching. */
  /** 日本語: メディアでないファイル成果物（文字起こし）。照合に再投入されることはない。 */
  derivedFiles: PolicyFileDelivery[];
}

/**
 * Delivery decision for one artifact under the policy's
 * `output.artifacts` selector map: most-specific selector wins
 * (`role:` > `kind:` > `*`); an artifact nothing matches is retained
 * (upstream P default).
 *
 * 日本語
 * ポリシーの `output.artifacts` セレクターマップに基づく成果物 1 件の送信判断: 最も具体的な
 * セレクターが勝つ（`role:` > `kind:` > `*`）。どれにも一致しない成果物は保持（retain）される
 * （上流 P の既定）。
 */
function resolveArtifactSelector(
  artifacts: Record<string, 'include' | 'retain'>,
  kind: string,
  role: string | undefined,
): 'include' | 'retain' {
  if (role !== undefined) {
    const byRole = artifacts[`role:${role}`];
    if (byRole) return byRole;
  }
  const byKind = artifacts[`kind:${kind}`];
  if (byKind) return byKind;
  return artifacts['*'] ?? 'retain';
}

// 【補足】認識済みメディアのメタデータから `resource.*` 条件名前空間を作り、共通の
// request/session/memory 名前空間と合わせた条件コンテキストを返す。数値でない値は設定しない（→ unavailable）。
function resourceConditionContext(
  recognized: RecognizedMedia,
  shared?: Pick<FixedPolicyConditionContext, 'request' | 'session' | 'memory'>,
): FixedPolicyConditionContext {
  const resource: Partial<Record<ResourceConditionField, number>> = {};
  const set = (
    field: ResourceConditionField,
    value: number | undefined,
  ): void => {
    if (typeof value === 'number' && !Number.isNaN(value)) {
      resource[field] = value;
    }
  };
  const m = recognized.metadata;
  set('sizeBytes', recognized.sizeBytes);
  set('durationMs', m.durationMs);
  set('width', m.width);
  set('height', m.height);
  // The probe reports the (single) primary stream's dimensions, so the
  // max* aliases resolve to the same values.
  // 日本語: プローブは（単一の）主ストリームの寸法を報告するので、max* の別名は同じ値に解決される。
  set('maxWidth', m.width);
  set('maxHeight', m.height);
  set('frameRate', m.frameRate);
  set('frameCount', m.frameCount);
  set('bitRate', m.bitRate);
  set('sampleRateHz', m.sampleRateHz);
  set('channels', m.channels);
  const estimate = estimateRawResourceTokens(recognized);
  if (estimate.status === 'ok') {
    set('estimatedTokenCount', estimate.estimatedTokenCount);
  }
  return { resource, ...shared };
}

/** Memory-role name → the `memory.*` condition field it feeds. Free-form
 * roles from tools simply have no condition field. */
/** 日本語: メモリーの役割名 → それが供給する `memory.*` 条件フィールド。ツール由来の自由形式の
 * 役割には、対応する条件フィールドが無いだけである。 */
const MEMORY_ROLE_FIELDS: Record<string, MemoryConditionField> = {
  transcript: 'hasTranscript',
  ocr: 'hasOcr',
  caption: 'hasCaption',
  summary: 'hasSummary',
  keyframe: 'hasKeyframes',
  clip: 'hasClip',
};

/**
 * The `memory.*` condition namespace for one work item (policy design
 * §4.1/4.4): 0/1 presence flags derived from the roles recorded anywhere
 * in the item's version subgraph. Returns undefined — every memory
 * condition then evaluates `unavailable`, never silently false — when
 * memory is off, the item has no binding, or the store is unreadable.
 *
 * 日本語
 * 作業項目 1 件の `memory.*` 条件名前空間（ポリシー設計 §4.1/4.4）: 項目のバージョン・サブグラフの
 * どこかに記録された役割から導出した 0/1 の有無フラグ。メモリーが無効、項目にバインディングが無い、
 * またはストアが読めない場合は undefined を返す — その場合すべての memory 条件は `unavailable` と
 * 評価され、黙って false にはならない。
 */
async function memoryConditionNamespace(
  memory: { service: MediaMemoryService } | undefined,
  binding: MediaMemoryBinding | undefined,
): Promise<Partial<Record<MemoryConditionField, number>> | undefined> {
  if (!memory || !binding) return undefined;
  const roles = await memory.service.collectVersionOutputRoles(binding);
  if (!roles) return undefined;
  const namespace: Partial<Record<MemoryConditionField, number>> = {};
  for (const field of Object.values(MEMORY_ROLE_FIELDS)) {
    namespace[field] = 0;
  }
  for (const role of roles) {
    const field = MEMORY_ROLE_FIELDS[role];
    if (field) namespace[field] = 1;
  }
  return namespace;
}

/**
 * `request.totalEstimatedMediaTokens` (policy design §8.3): the estimated
 * token sum over ALL media currently pending delivery for this root.
 * Computed when an item enters matching (pass start) — and therefore
 * recomputed as derivatives join or replace the delivery set. Undefined
 * (→ `unavailable`) when any pending resource cannot be estimated: a
 * partial sum silently reading as a smaller total would flip threshold
 * conditions the permissive way.
 *
 * 日本語
 * `request.totalEstimatedMediaTokens`（ポリシー設計 §8.3）: このルートで現在送信待ちのすべての
 * メディアの推定トークン合計。項目が照合に入るとき（パス開始時）に計算される — したがって派生物が
 * 送信セットに加わったり置き換えたりするたびに再計算される。送信待ちのリソースのどれか 1 つでも
 * 推定できなければ undefined（→ `unavailable`）: 部分的な合計が黙って小さい合計として読まれると、
 * しきい値条件が寛容な側に反転してしまう。
 */
function requestConditionNamespace(
  items: WorkItem[],
): Partial<Record<RequestConditionField, number>> | undefined {
  let total = 0;
  for (const item of items) {
    if (!item.deliver) continue;
    const estimate = estimateRawResourceTokens(item.recognized);
    if (estimate.status !== 'ok') return undefined;
    total += estimate.estimatedTokenCount;
  }
  return { totalEstimatedMediaTokens: total };
}

/** Deterministic execution order: priority descending, id ascending. */
/** 日本語: 決定的な実行順序: priority の降順、同順位なら id の昇順。 */
function sortPolicies(
  policies: NormalizedFixedPolicy[],
): NormalizedFixedPolicy[] {
  return [...policies].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  );
}

/** Per-omni-root counting semaphore bounding how many resources are
 * inside fixed-policy processing at once (`maxConcurrentResources`,
 * decision D11). Keyed by omni root so distinct stores in one process
 * (multi-project setups, tests) never throttle each other. Callers of
 * one root share a config, so the per-call limit is stable per key. */
/** 日本語: omni ルートごとのカウンティング・セマフォ。同時に固定ポリシー処理の中にいられる
 * リソース数を制限する（`maxConcurrentResources`、決定 D11）。omni ルートをキーにしているので、
 * 1 プロセス内の別々のストア（マルチプロジェクト構成、テスト）が互いを絞ることはない。1 つのルートの
 * 呼び出し元は設定を共有するので、呼び出しごとの上限はキーごとに安定している。
 * 【補足】モジュールレベルの Map なのでプロセス全体で共有される（Java の static フィールド相当）。 */
const resourceGates = new Map<
  string,
  { active: number; waiters: Array<() => void> }
>();

/**
 * Take one processing slot for `rootDir`, waiting FIFO when `limit` are
 * already taken. Returns an idempotent release function. On release the
 * slot transfers directly to the next waiter (no decrement/re-increment
 * gap another caller could slip through), so at most `limit` holders
 * ever run concurrently.
 *
 * 日本語
 * `rootDir` の処理枠（スロット）を 1 つ取得する。すでに `limit` 個使われていれば FIFO で待つ。
 * 冪等な解放関数を返す。解放時、スロットは次の待機者へ直接引き渡される（別の呼び出し元が割り込める
 * 減算→再加算の隙間が無い）ので、同時に実行される保持者は最大でも `limit` 個になる。
 *
 * 【補足】待機は `new Promise(resolve => waiters.push(resolve))` で実装している。解放側が
 * `next()`（=resolve）を呼ぶと待機中の await が再開する。Node.js はシングルスレッドなので
 * active の増減に排他制御（synchronized 等）は不要。
 */
async function acquireResourceSlot(
  rootDir: string,
  limit: number,
): Promise<() => void> {
  const effectiveLimit = Math.max(1, Math.floor(limit));
  let gate = resourceGates.get(rootDir);
  if (!gate) {
    gate = { active: 0, waiters: [] };
    resourceGates.set(rootDir, gate);
  }
  const heldGate = gate;
  if (heldGate.active >= effectiveLimit) {
    await new Promise<void>((resolve) => heldGate.waiters.push(resolve));
    // Slot transferred by the releaser — `active` already counts us.
    // 日本語: スロットは解放者から引き渡された — `active` はすでに自分を数えている。
  } else {
    heldGate.active++;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = heldGate.waiters.shift();
    if (next) {
      next();
      return;
    }
    heldGate.active--;
    if (heldGate.active === 0 && heldGate.waiters.length === 0) {
      resourceGates.delete(rootDir);
    }
  };
}

/**
 * Run the fixed-policy pipeline over one recognized media resource
 * (decisions D1/D3/D5): match each policy in priority order, execute the
 * matched media-policy tool through the ordinary scheduler path inside an
 * exclusive staging directory, validate the artifacts against the tool's
 * descriptor, promote them into the content-addressed store, and return
 * the final delivery set plus records of the work performed.
 *
 * Termination is structural AND budgeted: each policy runs at most
 * `maxRunsPerLineage` times per derivation chain and the policy set is
 * finite, so the derived tree is finite; on top of that the per-root
 * budgets (decision D11 — `maxPolicyRunsPerRoot`, `maxArtifactsPerRoot`,
 * `maxDerivedBytesPerRoot`, `maxLineageDepth`) stop further derivation
 * when exceeded. A budget stop is not a failure: already-committed
 * delivery decisions stand (no rollback), the stop is recorded with the
 * exhausted budget as its reason, and the transport guard still judges
 * the final set.
 *
 * Failure semantics (decision D10): a failed invocation never leaves
 * partial state in staging/ — its staging directory is moved to
 * quarantine/ with a `reason.json` for postmortem (Stage B; sweeps apply
 * retention). `onFailure: 'continue'` keeps the source in the delivery
 * set (the transport guard remains the backstop), while `'abort'` — and
 * any transport-guard-stage failure — throws
 * {@link OmniPolicyExecutionError}.
 *
 * 日本語
 * 認識済みのメディアリソース 1 件に固定ポリシーのパイプラインを実行する（決定 D1/D3/D5）:
 * 各ポリシーを優先度順に照合し、一致したメディアポリシーツールを専用のステージングディレクトリ内で
 * 通常のスケジューラー経路により実行し、成果物をツールの記述子に対して検証し、内容アドレス方式の
 * ストアへ昇格させ、最終的な送信セットと行った作業の記録を返す。
 *
 * 停止性は構造的「かつ」予算的に保証される: 各ポリシーは派生チェーンごとに最大 `maxRunsPerLineage`
 * 回しか実行されず、ポリシーの集合は有限なので、派生の木は有限である。それに加えて、ルートごとの予算
 * （決定 D11 — `maxPolicyRunsPerRoot`、`maxArtifactsPerRoot`、`maxDerivedBytesPerRoot`、
 * `maxLineageDepth`）を超えるとそれ以上の派生を止める。予算による停止は失敗ではない: すでに
 * 確定した送信判断はそのまま（ロールバックなし）、停止は使い切った予算を理由として記録され、
 * 転送ガードが引き続き最終セットを判定する。
 *
 * 失敗時の意味（決定 D10）: 失敗した呼び出しが staging/ に部分的な状態を残すことは決してない —
 * そのステージングディレクトリは事後分析用の `reason.json` 付きで quarantine/ に移される
 * （Stage B。スイープが保持期間を適用する）。`onFailure: 'continue'` は元を送信セットに残す
 * （転送ガードが最後の砦であり続ける）。一方 `'abort'` — および転送ガード段階のあらゆる失敗 — は
 * {@link OmniPolicyExecutionError} を投げる。
 *
 * 【補足】この関数自体は同時実行枠の取得/解放だけを行い、本体は runFixedPoliciesUnbounded。
 * try/finally で例外時も必ず枠を解放する。
 */
export async function runFixedPolicies(
  config: Config,
  source: PolicySourceResource,
  options: RunFixedPoliciesOptions,
): Promise<{
  deliveries: PolicyDeliveryResource[];
  /** Included non-media file artifacts (transcripts), delivered as text
   * Parts by the caller — never uploaded. */
  /** 日本語: 含められたメディアでないファイル成果物（文字起こし）。呼び出し元がテキストの Part として
   * 送る — アップロードは決してしない。 */
  fileDeliveries: PolicyFileDelivery[];
  records: PolicyRunRecord[];
}> {
  const policies = sortPolicies(options.policies);
  const limits = options.limits ?? DEFAULT_OMNI_PROCESSING_LIMITS;
  // `maxConcurrentResources` (decision D11): each call processes one
  // root, so bounding concurrent calls per omni root bounds simultaneous
  // transcode work (ffmpeg/sharp processes, staging disk churn).
  // 日本語: `maxConcurrentResources`（決定 D11）: 各呼び出しは 1 つのルートを処理するので、
  // omni ルートごとの同時呼び出し数を制限すれば、同時に行われる変換作業（ffmpeg/sharp のプロセス、
  // ステージング用ディスクの入れ替わり）も制限される。
  const releaseSlot = await acquireResourceSlot(
    options.store.getOmniRootDir(),
    limits.maxConcurrentResources,
  );
  try {
    return await runFixedPoliciesUnbounded(config, source, options, {
      policies,
      limits,
    });
  } finally {
    releaseSlot();
  }
}

/** Body of {@link runFixedPolicies}, after the per-root concurrency slot
 * has been taken. */
/** 日本語: {@link runFixedPolicies} の本体。ルートごとの同時実行スロットを取得した後に実行される。 */
async function runFixedPoliciesUnbounded(
  config: Config,
  source: PolicySourceResource,
  options: RunFixedPoliciesOptions,
  normalized: {
    policies: NormalizedFixedPolicy[];
    limits: NormalizedOmniProcessingLimits;
  },
): Promise<{
  deliveries: PolicyDeliveryResource[];
  fileDeliveries: PolicyFileDelivery[];
  records: PolicyRunRecord[];
}> {
  const { policies, limits } = normalized;
  const cache =
    options.degradationCache ??
    new OmniDegradationCache(options.store.getOmniRootDir());
  const records: PolicyRunRecord[] = [];
  const fileDeliveries: PolicyFileDelivery[] = [];
  const items: WorkItem[] = [
    {
      filePath: source.filePath,
      recognized: source.recognized,
      label: source.displayName,
      origin: source.origin,
      sha256: source.sha256,
      memoryBinding: options.memory?.sourceBinding,
      lineageRuns: new Map(),
      depth: 0,
      deliver: true,
      process: true,
    },
  ];

  // Per-root budget counters (decision D11). One runFixedPolicies call
  // processes exactly one root, so the counters live here.
  // 日本語: ルートごとの予算カウンター（決定 D11）。runFixedPolicies の 1 回の呼び出しは
  // ちょうど 1 つのルートを処理するので、カウンターはここに置く。
  let runsUsed = 0;
  let artifactsProduced = 0;
  let derivedBytesProduced = 0;
  let budgetExhausted = false;
  // 【補足】予算超過時の共通処理。budgetExhausted を立てて外側のループを止め、
  // 'budget_exhausted' の実行記録を残す（失敗扱いではない）。
  const stopOnBudget = (
    policy: NormalizedFixedPolicy,
    item: WorkItem,
    reason: string,
  ): void => {
    budgetExhausted = true;
    records.push({
      policyId: policy.id,
      toolName: policy.toolName,
      outcome: 'budget_exhausted',
      resource: item.label,
      error: reason,
    });
    debugLogger.debug(
      `per-root policy budget exhausted on ${item.label}: ${reason}; ` +
        `no further derivation for this root (committed deliveries stand)`,
    );
  };

  // Index-based: executions append derived items behind the cursor.
  // 日本語: インデックスベースのループ: 実行が派生項目をカーソルの後ろに追加していく。
  // 【補足】items 配列はループ中に push で伸びる作業キュー（幅優先に近い順で派生物を処理する）。
  // for...of ではなく添字ループにしているのは、反復中の追加を確実に拾うため。
  for (let i = 0; i < items.length && !budgetExhausted; i++) {
    const item = items[i];
    if (!item.process) continue;
    // D9: animated images (frameCount > 1) never enter image-policy
    // matching — sharp multi-frame re-encoding is out of scope, and a
    // silent single-frame flattening must be impossible. An over-limit
    // animated image is handled by the transport guard's explicit
    // fail-closed omission instead. Still images are unaffected: probes
    // report no frameCount for them, which reads as a single frame.
    //
    // 日本語
    // D9: アニメーション画像（frameCount > 1）は画像ポリシーの照合に決して入らない — sharp による
    // 複数フレームの再エンコードは対象外であり、気付かれない単一フレームへの平坦化はあってはならない。
    // 上限を超えたアニメーション画像は、代わりに転送ガードの明示的な fail-closed な除外で扱われる。
    // 静止画は影響を受けない: プローブは静止画に frameCount を報告しないので、単一フレームとして読まれる。
    if (
      item.recognized.modality === 'image' &&
      (item.recognized.metadata.frameCount ?? 1) > 1
    ) {
      debugLogger.debug(
        `animated image ${item.label} ` +
          `(${item.recognized.metadata.frameCount} frames) excluded from ` +
          `policy matching (D9)`,
      );
      continue;
    }
    // Pass-start condition snapshot (policy design §8.3): the request
    // namespace is recomputed as each item enters matching so it reflects
    // derivatives added by earlier passes; the session namespace is the
    // caller's per-delivery snapshot and never changes mid-run. The
    // memory namespace is per-ITEM (each version's subgraph has its own
    // recorded roles) and is only consulted when some policy's `when`
    // actually references `memory.*` — the subgraph query costs a store
    // read.
    //
    // 日本語
    // パス開始時の条件スナップショット（ポリシー設計 §8.3）: request 名前空間は各項目が照合に入るたびに
    // 再計算され、前のパスで追加された派生物を反映する。session 名前空間は呼び出し元の送信ごとの
    // スナップショットで、実行途中では変わらない。memory 名前空間は「項目ごと」（各バージョンの
    // サブグラフがそれぞれ記録済みの役割を持つ）で、あるポリシーの `when` が実際に `memory.*` を
    // 参照するときだけ問い合わせる — サブグラフの問い合わせにはストアの読み取りコストがかかる。
    const needsMemoryNamespace = policies.some(
      (policy) => policy.when && conditionUsesNamespace(policy.when, 'memory'),
    );
    const sharedConditionContext: Pick<
      FixedPolicyConditionContext,
      'request' | 'session' | 'memory'
    > = {
      request:
        options.conditionContext?.request ?? requestConditionNamespace(items),
      session: options.conditionContext?.session,
      memory: needsMemoryNamespace
        ? await memoryConditionNamespace(options.memory, item.memoryBinding)
        : undefined,
    };
    // 【補足】各ポリシーについて: モダリティ・起点・系譜ごとの実行回数・when 条件で絞り込み、
    // ルート予算を確認してから executePolicy を実行する。
    for (const policy of policies) {
      if (!policy.mediaTypes.includes(item.recognized.modality)) continue;
      if (!policy.origins.includes(item.origin)) continue;
      const runs = item.lineageRuns.get(policy.id) ?? 0;
      if (runs >= policy.maxRunsPerLineage) continue;
      if (policy.when) {
        const evaluation = evaluateFixedPolicyCondition(
          policy.when,
          resourceConditionContext(item.recognized, sharedConditionContext),
        );
        if (evaluation.outcome === 'no_match') continue;
        if (
          evaluation.outcome === 'unavailable' &&
          policy.onConditionUnavailable === 'skip'
        ) {
          records.push({
            policyId: policy.id,
            toolName: policy.toolName,
            outcome: 'condition_unavailable',
            resource: item.label,
            missingFields: evaluation.missingFields,
          });
          continue;
        }
        // 'unavailable' + onConditionUnavailable 'run' falls through.
        // 日本語: 'unavailable' かつ onConditionUnavailable が 'run' の場合はそのまま下へ進む（実行する）。
      }
      if (runsUsed >= limits.maxPolicyRunsPerRoot) {
        stopOnBudget(
          policy,
          item,
          `maxPolicyRunsPerRoot (${limits.maxPolicyRunsPerRoot}) reached`,
        );
        break;
      }
      runsUsed++;
      item.lineageRuns.set(policy.id, runs + 1);
      try {
        const execution = await executePolicy(
          config,
          item,
          policy,
          options.store,
          cache,
          options.signal,
          options.memory && item.memoryBinding
            ? { service: options.memory.service, source: item.memoryBinding }
            : undefined,
          options.onHookStop,
        );
        records.push({
          policyId: policy.id,
          toolName: policy.toolName,
          outcome: execution.outcome,
          resource: item.label,
        });
        if (execution.outcome === 'no_op') continue;
        // 【補足】source: 'omit' なら元の項目は送信しない（派生物で置き換える）。
        if (policy.output.source === 'omit') item.deliver = false;
        const childDepth = item.depth + 1;
        const depthAllowsReprocess = childDepth < limits.maxLineageDepth;
        if (policy.output.reprocessMedia && !depthAllowsReprocess) {
          debugLogger.debug(
            `maxLineageDepth (${limits.maxLineageDepth}) reached under ${item.label}; ` +
              `derivatives deliver but do not re-enter policy matching`,
          );
        }
        for (const derived of execution.derived) {
          artifactsProduced++;
          derivedBytesProduced += derived.recognized.sizeBytes;
          items.push({
            ...derived,
            label: `${item.label} → ${policy.id}`,
            origin: 'policy',
            lineageRuns: new Map(item.lineageRuns),
            depth: childDepth,
            // `output.artifacts` selector decides delivery (upstream P):
            // an included derivative enters the delivery set, a retained
            // one is only registered in objects/.
            //
            // 日本語
            // `output.artifacts` セレクターが送信を決める（上流 P）: include された派生物は送信セットに入り、
            // retain されたものは objects/ に登録されるだけ。
            deliver:
              resolveArtifactSelector(
                policy.output.artifacts,
                derived.recognized.modality,
                derived.role,
              ) === 'include',
            process: policy.output.reprocessMedia && depthAllowsReprocess,
          });
        }
        for (const file of execution.derivedFiles) {
          // File artifacts (transcripts) count against the same budgets
          // but never re-enter policy matching — they are not media.
          // 日本語: ファイル成果物（文字起こし）も同じ予算に数えるが、ポリシー照合には決して
          // 再投入されない — メディアではないため。
          artifactsProduced++;
          derivedBytesProduced += file.sizeBytes;
          if (
            resolveArtifactSelector(
              policy.output.artifacts,
              'file',
              file.role,
            ) === 'include'
          ) {
            fileDeliveries.push(file);
          }
        }
        if (artifactsProduced > limits.maxArtifactsPerRoot) {
          stopOnBudget(
            policy,
            item,
            `maxArtifactsPerRoot (${limits.maxArtifactsPerRoot}) exceeded`,
          );
          break;
        }
        if (derivedBytesProduced > limits.maxDerivedBytesPerRoot) {
          stopOnBudget(
            policy,
            item,
            `maxDerivedBytesPerRoot (${limits.maxDerivedBytesPerRoot}) exceeded`,
          );
          break;
        }
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        records.push({
          policyId: policy.id,
          toolName: policy.toolName,
          outcome: 'failed',
          resource: item.label,
          error: message,
        });
        debugLogger.debug(
          `fixed policy ${policy.id} (${policy.toolName}) failed on ${item.label}: ${message}`,
        );
        if (
          policy.onFailure === 'abort' ||
          policy.stage === 'transport_guard'
        ) {
          throw new OmniPolicyExecutionError(
            `Fixed policy ${policy.id} failed: ${message}`,
            policy.id,
            { cause: err },
          );
        }
        // 'continue': the source stays in the delivery set; the transport
        // guard remains the backstop for oversized content.
        // 日本語: 'continue': 元は送信セットに残る。サイズ超過のコンテンツに対しては、
        // 転送ガードが最後の砦であり続ける。
      }
    }
  }
  // 【補足】deliver が true の項目だけを最終的な送信セットとして返す。

  return {
    deliveries: items
      .filter((item) => item.deliver)
      .map((item) => ({
        filePath: item.filePath,
        recognized: item.recognized,
        sha256: item.sha256,
        disclosure: item.disclosure,
        degraded: item.degraded,
        memoryBinding: item.memoryBinding,
      })),
    fileDeliveries,
    records,
  };
}

/** Validated view of one media artifact after descriptor/staging checks. */
/** 日本語: 記述子/ステージングのチェックを通過した後の、メディア成果物 1 件の検証済みビュー。 */
export interface ValidatedMediaArtifact {
  kind: 'media';
  absolutePath: string;
  recognized: RecognizedMedia;
  sha256: string;
  disclosure?: string;
  lossy: boolean;
  /** `metadata.omniRole`, when the tool labeled the artifact. */
  /** 日本語: ツールが成果物にラベル付けした場合の `metadata.omniRole`。 */
  role?: string;
}

/** Validated view of one non-media file artifact (transcript protocol,
 * upstream P §6.2): bounded UTF-8 text, never probed as media. */
/** 日本語: メディアでないファイル成果物 1 件の検証済みビュー（文字起こしプロトコル、上流 P §6.2）:
 * 上限付きの UTF-8 テキストで、メディアとしてプローブされることはない。 */
export interface ValidatedFileArtifact {
  kind: 'file';
  absolutePath: string;
  mimeType: string;
  text: string;
  sizeBytes: number;
  sha256: string;
  disclosure?: string;
  lossy: boolean;
  role?: string;
}

export type ValidatedArtifact = ValidatedMediaArtifact | ValidatedFileArtifact;

/**
 * Execute one policy against one work item: degradation-cache lookup,
 * otherwise a real tool invocation in a fresh staging directory followed
 * by artifact validation and promotion (staging lifecycle §5, order D12:
 * promote first, then substitute, then delete staging).
 *
 * 日本語
 * 1 つのポリシーを 1 つの作業項目に対して実行する: 劣化キャッシュを参照し、無ければ新しい
 * ステージングディレクトリで実際にツールを呼び出し、続いて成果物の検証と昇格を行う
 * （ステージングのライフサイクル §5、順序 D12: まず昇格し、次に置き換え、最後にステージングを削除）。
 *
 * 【補足】実際の処理順:
 *  1. 元ファイルのハッシュ（遅延計算）と、settings 既定値 + ポリシー引数から指紋を計算
 *  2. メディアメモリーに再利用可能な実行記録があれば、ツールを実行せず再構築して返す
 *  3. 劣化キャッシュにヒットし、内容ハッシュと宣言済み MIME が一致すれば cache_hit を返す
 *  4. GC が派生を停止中（容量超過）なら失敗させる
 *  5. ステージングディレクトリを作り executeToolCall でツールを実行 → 成果物を検証
 *  6. 出力が入力と同一なら no_op、そうでなければ objects/ へ昇格 → メモリーにコミット → キャッシュ保存
 *  7. finally: 成功/中断ならステージング削除、失敗なら quarantine/ へ移動
 */
async function executePolicy(
  config: Config,
  item: WorkItem,
  policy: NormalizedFixedPolicy,
  store: OmniObjectStore,
  cache: OmniDegradationCache,
  signal: AbortSignal | undefined,
  memory:
    | { service: MediaMemoryService; source: MediaMemoryBinding }
    | undefined,
  onHookStop: RunFixedPoliciesOptions['onHookStop'],
): Promise<PolicyExecution> {
  const tool = config.getToolRegistry().getTool(policy.toolName);
  const descriptor = tool?.mediaPolicyDescriptor;
  if (!descriptor) {
    throw new Error(
      `tool ${policy.toolName} is not a registered media-policy tool`,
    );
  }

  // The source hash keys the degradation cache; computed lazily so runs
  // without matching policies never pay it.
  // 日本語: 元ファイルのハッシュは劣化キャッシュのキーになる。遅延計算にしているので、一致する
  // ポリシーが無い実行ではそのコストを払わない。
  // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子（Null 合体代入）。
  item.sha256 ??= await hashFileSha256(item.filePath, signal);
  // Effective tunables: tool-level defaults from
  // `omni.processing.policyTools.<tool>.settings` (validated against the
  // descriptor's settingsSchema at startup) underneath the policy's own
  // arguments. Merged HERE — the single point feeding both the tool call
  // and the cache fingerprint — so a settings change also invalidates
  // cached derivatives produced under the old values.
  //
  // 日本語
  // 実効的な調整値: `omni.processing.policyTools.<tool>.settings` のツールレベル既定値（起動時に
  // 記述子の settingsSchema で検証済み）の上に、ポリシー自身の arguments を重ねる。ツール呼び出しと
  // キャッシュ指紋の「両方」に供給する唯一の地点であるここでマージするので、settings を変更すると
  // 古い値で生成されたキャッシュ済み派生物も無効化される。
  const settingsDefaults = resolvePolicyToolSettings(config, policy.toolName);
  const effectiveArguments = { ...settingsDefaults, ...policy.arguments };
  const fingerprint = computePolicyFingerprint(
    policy.toolName,
    effectiveArguments,
    descriptor.version,
  );
  // Memory collection needs wall-clock execution bounds; captured here so
  // the cache-hit path (which re-materializes the same execution node)
  // records honest, if near-zero, durations.
  // 日本語: メモリー収集には実行の実時間の範囲が必要。ここで取得するので、キャッシュヒットの経路
  // （同じ実行ノードを再実体化する）も、ほぼゼロではあっても正直な所要時間を記録する。
  const startedAt = new Date().toISOString();
  // Execution-free reuse (#8189 «同文件同 settings 二次触发同一 policy：
  // 直接复用，无重复执行»). Consulted BEFORE the degradation cache because
  // memory covers every output shape — multi-output tools and text
  // products (an 81-minute transcript!) that the cache deliberately never
  // stores, and therefore used to re-transcode on every delivery.
  //
  // 日本語
  // 実行なしの再利用（#8189「同じファイル・同じ settings で同じポリシーが再度発火したら、
  // そのまま再利用し重複実行しない」）。劣化キャッシュより「前に」参照する。メモリーはあらゆる出力の形を
  // カバーするため — 複数出力のツールやテキスト成果物（81 分の文字起こし！）はキャッシュが意図的に
  // 保存しないので、以前は送信のたびに再トランスコードされていた。
  if (memory) {
    const reusable = await memory.service.findReusableOutputs(
      item.sha256,
      fingerprint,
    );
    const rebuilt = reusable
      ? await rebuildReusedOutputs(reusable, descriptor, store, signal)
      : undefined;
    if (rebuilt) {
      debugLogger.debug(
        `memory reuse hit: policy=${policy.id} sha256=${item.sha256.slice(0, 12)}… ` +
          `outputs=${rebuilt.outputs.length} (tool not executed)`,
      );
      // The reusing file records its OWN execution, stamped with
      // `reusedExecutionId` by the service (M §11.3) — provenance stays
      // per-file while the computation is shared.
      // 日本語: 再利用する側のファイルは「自分自身の」実行を記録し、サービスが `reusedExecutionId` を
      // 付与する（M §11.3）— 計算は共有しつつ、来歴（provenance）はファイルごとに保たれる。
      const commit = await memory.service.commitPolicySucceeded({
        invocationId: 'memory-reuse',
        source: memory.source,
        executionOrigin: {
          kind: 'fixed_policy',
          policyId: policy.id,
          stage: policy.stage,
        },
        toolName: policy.toolName,
        toolVersion: descriptor.version,
        finalArguments: effectiveArguments,
        omniConfigHash: fingerprint,
        startedAt,
        completedAt: new Date().toISOString(),
        outputs: rebuilt.outputs,
      });
      return {
        outcome: 'succeeded',
        derived: rebuilt.derived.map((d) => ({
          ...d,
          memoryBinding: commit?.mediaBindings.get(d.sha256),
        })),
        derivedFiles: rebuilt.derivedFiles,
      };
    }
  }
  const hit = await cache.get(item.sha256, fingerprint);
  if (hit) {
    try {
      const objectPath = store.objectPathFor(hit.degradedSha256, hit.extension);
      const stat = await fs.lstat(objectPath).catch(() => undefined);
      if (stat?.isFile() && !stat.isSymbolicLink()) {
        // Content verification before reuse: the cache file lives in the
        // workspace and is only shape-validated on load, so the bytes at
        // the addressed path must actually hash to the entry's identity —
        // otherwise a poisoned cache (or a corrupted store) would silently
        // substitute foreign media as "the degraded derivative".
        //
        // 日本語
        // 再利用前の内容検証: キャッシュファイルはワークスペースにあり、読み込み時には形の検証しか
        // されないので、指し示すパスのバイト列が実際にエントリの識別情報のハッシュになっていなければ
        // ならない — さもないと、汚染されたキャッシュ（または破損したストア）が無関係なメディアを
        // 「劣化した派生物」として黙って差し替えてしまう。
        const actualSha256 = await hashFileSha256(objectPath, signal);
        if (actualSha256 === hit.degradedSha256) {
          const recognized = await recognizeMediaFile(objectPath, { signal });
          // Same cross-check a fresh derivation gets in validateArtifact:
          // the recognized bytes must be a media type this tool DECLARES
          // producing. The cache file is workspace-shippable, so without
          // this a crafted entry could route an arbitrary store object —
          // wrong modality included — through a policy that never made
          // it, skipping every per-derivation validation gate.
          //
          // 日本語
          // 新規の派生が validateArtifact で受けるのと同じ照合: 認識したバイト列は、このツールが生成すると
          // 「宣言した」メディアタイプでなければならない。キャッシュファイルはワークスペースに含めて配布
          // できるので、これが無いと細工したエントリが任意のストアオブジェクト — 誤ったモダリティも含む —
          // を、それを作っていないポリシーに通し、派生ごとの検証ゲートをすべて飛ばせてしまう。
          const declared = descriptor.outputs.some(
            (o) =>
              o.kind === 'media' &&
              o.mimeTypes?.includes(recognized.detectedMimeType),
          );
          if (declared) {
            debugLogger.debug(
              `degradation cache hit: policy=${policy.id} sha256=${item.sha256.slice(0, 12)}…`,
            );
            // A cache hit converges on the same content-keyed execution node
            // as the original run (design M §11: no duplicate nodes) — the
            // commit is a no-op when memory already has it, and only writes
            // when the memory store was wiped while the degradation cache
            // survived. Never blocks delivery.
            //
            // 日本語
            // キャッシュヒットは、元の実行と同じ内容キーの実行ノードに収束する（設計 M §11: ノードの重複なし）—
            // メモリーがすでに持っていればコミットは何もせず、劣化キャッシュが残ったままメモリーストアが
            // 消去された場合にだけ書き込む。送信を妨げることは決してない。
            const commit = memory
              ? await memory.service.commitPolicySucceeded({
                  invocationId: 'cache-hit',
                  source: memory.source,
                  executionOrigin: {
                    kind: 'fixed_policy',
                    policyId: policy.id,
                    stage: policy.stage,
                  },
                  toolName: policy.toolName,
                  toolVersion: descriptor.version,
                  finalArguments: effectiveArguments,
                  omniConfigHash: fingerprint,
                  startedAt,
                  completedAt: new Date().toISOString(),
                  outputs: [
                    {
                      kind: 'media',
                      objectPath,
                      sha256: hit.degradedSha256,
                      mediaType: recognized.modality,
                      metadata: recognized.metadata,
                      sizeBytes: recognized.sizeBytes,
                      mimeType: recognized.detectedMimeType,
                      role: hit.role,
                      disclosure: hit.disclosure,
                    },
                  ],
                })
              : undefined;
            return {
              outcome: 'cache_hit',
              derived: [
                {
                  filePath: objectPath,
                  recognized,
                  sha256: hit.degradedSha256,
                  disclosure: hit.disclosure,
                  degraded: true,
                  role: hit.role,
                  memoryBinding: commit?.mediaBindings.get(hit.degradedSha256),
                },
              ],
              derivedFiles: [],
            };
          }
          debugLogger.debug(
            `degradation cache hit for policy=${policy.id} recognized as ` +
              `undeclared media type ${recognized.detectedMimeType}; ` +
              `dropping the entry and re-transcoding`,
          );
        }
      }
    } catch (err) {
      // Verification errors (hash/probe I/O races, a hostile entry whose
      // components objectPathFor rejects) must not abort the run: the
      // entry is dropped below and the policy re-transcodes from source.
      // A caller abort is not a verification failure — propagate it.
      //
      // 日本語
      // 検証時のエラー（ハッシュ/プローブの I/O 競合、objectPathFor が拒否する要素を持つ悪意あるエントリ）
      // で実行を中止してはならない: エントリは下で削除され、ポリシーは元から再トランスコードする。
      // 呼び出し元による中断は検証失敗ではない — そのまま伝播させる。
      if (signal?.aborted) throw err;
      debugLogger.debug(
        `degradation cache hit could not be verified for policy=${policy.id}: ` +
          `${err instanceof Error ? err.message : String(err)}; ` +
          `dropping the entry and re-transcoding`,
      );
    }
    // Stale, mismatching, or unverifiable: the derivative left the store
    // (GC, manual deletion) or its bytes no longer match the entry. Drop
    // every entry pointing at it and re-transcode.
    // 日本語: 古い、不一致、または検証不能: 派生物がストアから消えた（GC、手動削除）か、そのバイト列が
    // もうエントリと一致しない。それを指すすべてのエントリを削除して再トランスコードする。
    await cache.removeByDegradedSha256(hit.degradedSha256);
  }

  // Budget-stop (storage design §6.2 / policy design §8.4): when the GC
  // found the store over budget with only referenced objects left, no NEW
  // bytes may be derived. Reuse and cache hits stay allowed — both paths
  // above return before this point and produce nothing new. Fail the
  // policy rather than silently skip: a policy that was configured to run
  // and didn't must say why (its failure routes through the existing
  // required/optional semantics). The startup GC is fire-and-forget, so
  // settle it first — otherwise the first derivation of a fresh process
  // races past the flag before the sweep can raise it.
  //
  // 日本語
  // 予算による停止（ストレージ設計 §6.2 / ポリシー設計 §8.4）: GC がストアの容量超過を検出し、
  // 残っているのが参照中のオブジェクトだけの場合、「新しい」バイト列を派生させてはならない。再利用と
  // キャッシュヒットは引き続き許可される — どちらの経路もこの地点より前に return し、新しいものを
  // 生成しない。黙ってスキップせずポリシーを失敗させる: 実行するよう設定されたのに実行されなかった
  // ポリシーは理由を示さなければならない（その失敗は既存の required/optional の意味に従って扱われる）。
  // 起動時の GC は投げっぱなし（fire-and-forget）なので先に完了を待つ — さもないと、新しいプロセスの
  // 最初の派生がスイープによるフラグ設定より先に通り抜けてしまう。
  await settleOmniGc(store.getOmniRootDir());
  if (isOmniDerivationSuspended(store.getOmniRootDir())) {
    throw new Error(
      `omni object store is over its byte budget with only ` +
        `memory-referenced objects left; new policy derivations are ` +
        `suspended. Raise omni.storage.maxTotalBytes or delete memory ` +
        `records you no longer need, then start a new session — the ` +
        `budget is re-evaluated once per process.`,
    );
  }

  // 【補足】ここから実際のツール実行。invocationId はランダムな 16 桁の 16 進で、ステージング
  // ディレクトリ名と prompt_id に使う。failure は finally 節で成功/失敗を判別するための変数。
  const invocationId = randomBytes(8).toString('hex');
  const stagingDir = await store.createStagingDir(invocationId);
  let failure: unknown;
  try {
    const request: ToolCallRequestInfo = {
      callId: invocationId,
      name: policy.toolName,
      args: {
        ...effectiveArguments,
        inputPath: item.filePath,
        outputDir: stagingDir,
      },
      isClientInitiated: true,
      prompt_id: `omni-fixed-policy-${invocationId}`,
      executionOrigin: {
        kind: 'fixed_policy',
        policyId: policy.id,
        stage: policy.stage,
      },
    };
    // 【補足】io 引数（inputPath/outputDir）はここでハーネスが注入する（./config.ts で設定からの指定は禁止）。
    // executionOrigin が 'fixed_policy' なので、./model-access.ts のゲートは modelAccess を適用せず通す。
    // Dynamic import: the executor pulls in the scheduler, whose module
    // graph reaches back into omni surfaces — the runtime dependency is
    // resolved at call time (same pattern as the scheduler's tool-result
    // funnel import) to keep module evaluation cycle-free.
    //
    // 日本語
    // 動的 import: 実行器はスケジューラーを読み込み、そのモジュールグラフは omni の各部へ戻ってくる —
    // 実行時の依存は呼び出し時に解決する（スケジューラーのツール結果ファネルの import と同じパターン）
    // ことで、モジュール評価を循環のないものに保つ。
    const { executeToolCall } = await import(
      '../../core/nonInteractiveToolExecutor.js'
    );
    const response = await executeToolCall(
      config,
      request,
      signal ?? new AbortController().signal,
      { recordToolResult: false },
    );
    // 【補足】フックがターン停止を要求した場合: 所有するツールが停止を引き受けた（onHookStop が true）
    // ならそのまま成果物処理へ進み、引き受け手がいなければ失敗として扱う。
    if (
      response.hookStopReason !== undefined &&
      !signal?.aborted &&
      !onHookStop?.(response.hookStopReason) &&
      !response.error
    ) {
      // Outside a tool batch, retain the policy's original failure handling.
      // 日本語: ツールのバッチの外では、ポリシー本来の失敗処理を維持する。
      throw new Error(response.hookStopReason);
    }
    if (response.error) {
      throw new Error(response.error.message, { cause: response.error });
    }
    const batch = response.policyArtifacts;
    if (!batch || batch.artifacts.length === 0) {
      throw new Error(
        `tool ${policy.toolName} succeeded but produced no policy artifacts`,
      );
    }

    // Artifacts are independent files in the same staging dir — validate
    // them concurrently; map keeps the batch order.
    // 日本語: 成果物は同じステージングディレクトリ内の独立したファイルなので並行に検証する。
    // map はバッチの順序を保つ。
    const validated = await Promise.all(
      batch.artifacts.map((artifact) =>
        validateArtifact(artifact, descriptor, stagingDir, signal),
      ),
    );
    assertRequiredOutputsPresent(descriptor, validated, policy.toolName);

    // Fixed-point: identical output means this iteration changed nothing —
    // deliver the source and stop deriving (no cache entry either; a no-op
    // is a property of this input, re-derivable cheaply).
    // 日本語: 不動点（fixed-point）: 出力が同一ならこの反復は何も変えていない — 元を送信し、
    // 派生を止める（キャッシュエントリも作らない。no-op はこの入力の性質であり、安価に再導出できる）。
    if (validated.every((a) => a.sha256 === item.sha256)) {
      return { outcome: 'no_op', derived: [], derivedFiles: [] };
    }

    // Promotion first (D12): once an artifact is in objects/ it is
    // content-addressed and immutable; only then substitute + cache.
    // Independent files promote concurrently (the store is
    // content-addressed: tmp + atomic rename); map keeps the batch order.
    //
    // 日本語
    // まず昇格（D12）: 成果物がいったん objects/ に入れば、内容アドレス方式で不変となる。その後に
    // 置き換えとキャッシュを行う。独立したファイルは並行に昇格する（ストアは内容アドレス方式:
    // 一時ファイル + アトミックな rename）。map はバッチの順序を保つ。
    const promoted = await Promise.all(
      validated.map(async (artifact) => {
        const mimeType =
          artifact.kind === 'media'
            ? artifact.recognized.detectedMimeType
            : artifact.mimeType;
        const put = await store.putFile(
          artifact.absolutePath,
          artifact.sha256,
          extensionForMime(mimeType),
          signal,
        );
        return { artifact, objectPath: put.objectPath };
      }),
    );
    // 【補足】昇格済みの成果物を、メディア（derived: 再照合の対象になりうる）とファイル
    // （derivedFiles: テキストとして送るだけ）に振り分ける。
    const derived: PolicyExecution['derived'] = [];
    const derivedFiles: PolicyExecution['derivedFiles'] = [];
    for (const { artifact, objectPath } of promoted) {
      if (artifact.kind === 'media') {
        derived.push({
          filePath: objectPath,
          recognized: artifact.recognized,
          sha256: artifact.sha256,
          disclosure: artifact.disclosure,
          degraded: artifact.lossy,
          role: artifact.role,
        });
      } else {
        derivedFiles.push({
          filePath: objectPath,
          role: artifact.role,
          mimeType: artifact.mimeType,
          text: artifact.text,
          sha256: artifact.sha256,
          sizeBytes: artifact.sizeBytes,
          disclosure: artifact.disclosure,
        });
      }
    }
    // Memory collection (S5, design M §6.4): commit AFTER promotion — the
    // objects/ bytes the records reference already exist — and in one shot
    // at the point where every commit input coexists. A collection failure
    // logs inside the service and returns undefined; delivery proceeds.
    //
    // 日本語
    // メモリー収集（S5、設計 M §6.4）: 昇格の「後で」コミットする — 記録が参照する objects/ の
    // バイト列はすでに存在する — そして、コミットに必要な入力がすべて揃うこの地点で一度に行う。
    // 収集の失敗はサービス内でログに出して undefined を返し、送信は続行する。
    if (memory) {
      const outputs: PolicyOutputInput[] = promoted.map(
        ({ artifact, objectPath }) =>
          artifact.kind === 'media'
            ? {
                kind: 'media' as const,
                objectPath,
                sha256: artifact.sha256,
                mediaType: artifact.recognized.modality,
                metadata: artifact.recognized.metadata,
                sizeBytes: artifact.recognized.sizeBytes,
                mimeType: artifact.recognized.detectedMimeType,
                role: artifact.role,
                disclosure: artifact.disclosure,
              }
            : {
                kind: 'text' as const,
                objectPath,
                sha256: artifact.sha256,
                mimeType: artifact.mimeType,
                text: artifact.text,
                sizeBytes: artifact.sizeBytes,
                role: artifact.role,
                disclosure: artifact.disclosure,
              },
      );
      const commit = await memory.service.commitPolicySucceeded({
        invocationId,
        source: memory.source,
        executionOrigin: {
          kind: 'fixed_policy',
          policyId: policy.id,
          stage: policy.stage,
        },
        toolName: policy.toolName,
        toolVersion: descriptor.version,
        finalArguments: effectiveArguments,
        omniConfigHash: fingerprint,
        startedAt,
        completedAt: new Date().toISOString(),
        outputs,
      });
      if (commit) {
        for (const entry of derived) {
          entry.memoryBinding = commit.mediaBindings.get(entry.sha256);
        }
      }
    }
    // The cache maps one input to ONE media derivative; multi-output tools
    // and file artifacts (whose cache-hit path depends on media
    // re-recognition) are simply not cached — re-run instead of guessing.
    //
    // 日本語
    // キャッシュは 1 つの入力を「1 つの」メディア派生物に対応付ける。複数出力のツールやファイル成果物
    // （キャッシュヒットの経路がメディアの再認識に依存する）は単にキャッシュしない — 推測せず再実行する。
    if (
      validated.length === 1 &&
      validated[0].kind === 'media' &&
      validated[0].disclosure
    ) {
      await cache.put(item.sha256, fingerprint, {
        degradedSha256: validated[0].sha256,
        extension: extensionForMime(validated[0].recognized.detectedMimeType),
        disclosure: validated[0].disclosure,
        mimeType: validated[0].recognized.detectedMimeType,
        // Persist the artifact's role so a cache hit reconstructs the SAME
        // derived shape as the fresh derivation above.
        // 日本語: 成果物の役割を保存し、キャッシュヒットが上の新規派生と「同じ」派生形を再構築できるようにする。
        ...(validated[0].role !== undefined ? { role: validated[0].role } : {}),
      });
    }
    return { outcome: 'succeeded', derived, derivedFiles };
  } catch (err) {
    // 【補足】失敗を記録してから再スローする（finally 節で quarantine するかの判定に使う）。
    failure = err;
    throw err;
  } finally {
    if (failure === undefined || signal?.aborted) {
      // Success, no_op, and user aborts end without a staging dir — there
      // is nothing to diagnose.
      // 日本語: 成功、no_op、ユーザーによる中断は、ステージングディレクトリを残さずに終わる —
      // 診断すべきものが無いため。
      await store.removeStagingDir(invocationId).catch(() => {});
    } else {
      // Failure (decision D10 Stage B): move the staging dir — partial
      // outputs included — into quarantine/ with a reason.json for
      // postmortem; the startup sweeps apply retention/size budgets. If
      // quarantining itself fails, fall back to plain removal so a failed
      // invocation still never leaves live staging state behind.
      //
      // 日本語
      // 失敗（決定 D10 Stage B）: ステージングディレクトリ — 部分的な出力も含む — を、事後分析用の
      // reason.json 付きで quarantine/ に移す。起動時のスイープが保持期間/サイズ予算を適用する。
      // 隔離自体が失敗した場合は単純な削除にフォールバックし、失敗した呼び出しが稼働中のステージング状態を
      // 残すことが決してないようにする。
      try {
        await store.quarantineInvocation(invocationId, {
          policyId: policy.id,
          toolName: policy.toolName,
          reason: failure instanceof Error ? failure.message : String(failure),
        });
      } catch {
        await store.removeStagingDir(invocationId).catch(() => {});
      }
    }
  }
}

/**
 * Validate one artifact against the staging contract (§5) and the tool's
 * descriptor (D8): workspace-storage with a path strictly inside the
 * staging dir, a regular non-symlink file, recognized content matching a
 * declared media output — or, for `kind: 'file'` artifacts (transcript
 * protocol), bounded strict-UTF-8 text matching a declared file output —
 * and, for lossy outputs, a non-empty `metadata.omniDisclosure`.
 *
 * 日本語
 * 成果物 1 件をステージングの約束事（§5）とツールの記述子（D8）に対して検証する: ワークスペース
 * ストレージで、パスがステージングディレクトリの厳密に内側にあること、シンボリックリンクでない通常
 * ファイルであること、認識した内容が宣言済みのメディア出力に一致すること — または `kind: 'file'` の
 * 成果物（文字起こしプロトコル）では、上限付きの厳密な UTF-8 テキストが宣言済みのファイル出力に
 * 一致すること — そして非可逆な出力では、空でない `metadata.omniDisclosure` があること。
 *
 * 【注意: 実装との差異】この JSDoc は validateArtifact の説明だが、直後に rebuildReusedOutputs の
 * JSDoc と関数が続いており、実際の validateArtifact（下方の export async function validateArtifact）
 * とは離れた位置にある（コメントの配置ずれ。IDE のホバーには表示されない）。
 */
/**
 * Rebuild the deliverables of a recorded execution without running the
 * tool. Every reuse is verified exactly like a degradation-cache hit: the
 * object must still be a regular file, its bytes must still hash to the
 * recorded identity (memory.json is project-local and hand-editable), and
 * a media object must re-recognize as a type this tool DECLARES producing
 * — otherwise a crafted record could route arbitrary store content
 * through a policy that never made it. Any doubt returns undefined and the
 * caller re-derives from source.
 *
 * 日本語
 * 記録済みの実行の成果物を、ツールを実行せずに再構築する。再利用はすべて劣化キャッシュのヒットと
 * 全く同じように検証される: オブジェクトはまだ通常ファイルでなければならず、そのバイト列は記録された
 * 識別情報のハッシュと一致しなければならず（memory.json はプロジェクトローカルで手編集できる）、
 * メディアオブジェクトは、このツールが生成すると「宣言した」タイプとして再認識されなければならない —
 * さもないと、細工した記録が任意のストア内容を、それを作っていないポリシーに通せてしまう。
 * 少しでも疑わしければ undefined を返し、呼び出し元は元から再派生する。
 */
async function rebuildReusedOutputs(
  reusable: ReusableExecutionOutputs,
  descriptor: MediaPolicyToolDescriptor,
  store: OmniObjectStore,
  signal: AbortSignal | undefined,
): Promise<
  | {
      outputs: PolicyOutputInput[];
      derived: PolicyExecution['derived'];
      derivedFiles: PolicyExecution['derivedFiles'];
    }
  | undefined
> {
  const outputs: PolicyOutputInput[] = [];
  const derived: PolicyExecution['derived'] = [];
  const derivedFiles: PolicyExecution['derivedFiles'] = [];
  try {
    for (const record of reusable.outputs) {
      // A media output carries its object path (its derived version's file
      // record). A TEXT output has no version node, so its location is
      // reconstructed from the content hash — the object store is
      // content-addressed, which is what makes that sound. Without this,
      // text products (transcripts — the most expensive thing to re-derive
      // and the whole point of #8189) could never be reused.
      //
      // 日本語
      // メディア出力はオブジェクトのパス（派生バージョンのファイル記録）を持つ。テキスト出力には
      // バージョンノードが無いので、その場所は内容ハッシュから再構築する — オブジェクトストアが
      // 内容アドレス方式であることが、それを正しくしている。これが無いと、テキスト成果物（文字起こし —
      // 再派生が最も高コストで、#8189 の主眼そのもの）は決して再利用できなかった。
      const objectPath =
        record.objectPath ??
        store.objectPathFor(record.sha256, extensionForMime(record.mimeType));
      const stat = await fs.lstat(objectPath).catch(() => undefined);
      if (!stat?.isFile() || stat.isSymbolicLink()) return undefined;
      if ((await hashFileSha256(objectPath, signal)) !== record.sha256) {
        return undefined;
      }
      if (record.kind === 'media') {
        const recognized = await recognizeMediaFile(objectPath, { signal });
        const declared = descriptor.outputs.some(
          (o) =>
            o.kind === 'media' &&
            o.mimeTypes?.includes(recognized.detectedMimeType),
        );
        if (!declared) return undefined;
        outputs.push({
          kind: 'media',
          objectPath,
          sha256: record.sha256,
          mediaType: recognized.modality,
          metadata: recognized.metadata,
          sizeBytes: recognized.sizeBytes,
          mimeType: recognized.detectedMimeType,
          role: record.role,
          disclosure: record.disclosure,
        });
        derived.push({
          filePath: objectPath,
          recognized,
          sha256: record.sha256,
          disclosure: record.disclosure,
          degraded: record.disclosure !== undefined,
          role: record.role,
        });
      } else {
        // Read the FULL text back from the promoted object: the entry's
        // inlineText is bounded by `collection.maxInlineTextBytes`, and a
        // truncated transcript must never be delivered as the whole one.
        // 日本語: 昇格済みオブジェクトから「全文」を読み戻す: エントリの inlineText は
        // `collection.maxInlineTextBytes` で上限があり、切り詰められた文字起こしを全文として送ってはならない。
        const text = await fs.readFile(objectPath, 'utf8');
        outputs.push({
          kind: 'text',
          objectPath,
          sha256: record.sha256,
          mimeType: record.mimeType,
          text,
          sizeBytes: record.sizeBytes,
          role: record.role,
          disclosure: record.disclosure,
        });
        derivedFiles.push({
          filePath: objectPath,
          role: record.role,
          mimeType: record.mimeType,
          text,
          sha256: record.sha256,
          sizeBytes: record.sizeBytes,
          disclosure: record.disclosure,
        });
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    debugLogger.debug(
      `memory reuse could not be verified, re-deriving: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  return { outputs, derived, derivedFiles };
}

// 【補足】validateArtifact: ツールが返した成果物 1 件を検証する（説明の JSDoc は上方の executePolicy の後に
// 離れて置かれている）。export されており ./model-call-collection.ts からも使われる。
// 手順: workspace 保存か → パスがステージング内か（パストラバーサル対策）→ 通常ファイルか →
// kind: 'file' ならサイズ上限・厳密 UTF-8・宣言済み file 出力との一致を確認、
// メディアなら実バイト列を認識して宣言済み MIME・kind との一致を確認 → 非可逆なら開示文が必須。
export async function validateArtifact(
  artifact: ToolArtifact,
  descriptor: MediaPolicyToolDescriptor,
  stagingDir: string,
  signal: AbortSignal | undefined,
): Promise<ValidatedArtifact> {
  if (artifact.storage !== 'workspace' || !artifact.workspacePath) {
    throw new Error(
      `policy artifact "${artifact.title}" is not a workspace file`,
    );
  }
  const absolutePath = path.resolve(stagingDir, artifact.workspacePath);
  if (!absolutePath.startsWith(stagingDir + path.sep)) {
    throw new Error(
      `policy artifact "${artifact.title}" escapes the staging directory`,
    );
  }
  const stat = await fs.lstat(absolutePath).catch(() => undefined);
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error(
      `policy artifact "${artifact.title}" is missing or not a regular file`,
    );
  }
  const rawRole = artifact.metadata?.['omniRole'];
  const role = typeof rawRole === 'string' && rawRole ? rawRole : undefined;
  const rawDisclosure = artifact.metadata?.['omniDisclosure'];
  const disclosure =
    typeof rawDisclosure === 'string' && rawDisclosure
      ? rawDisclosure
      : undefined;

  if (artifact.kind === 'file') {
    // Non-media artifact (upstream P §6.2): validated as bounded strict
    // UTF-8 text against a declared `kind: 'file'` output — no media
    // probe. Only tools whose descriptor declares a file output can pass
    // here, and the declared mimeType must be one the spec allows.
    //
    // 日本語
    // メディアでない成果物（上流 P §6.2）: 宣言済みの `kind: 'file'` 出力に対して、上限付きの厳密な
    // UTF-8 テキストとして検証する — メディアのプローブはしない。記述子がファイル出力を宣言している
    // ツールだけがここを通れ、宣言された mimeType は仕様が許すものでなければならない。
    const spec = descriptor.outputs.find(
      (o) =>
        o.kind === 'file' &&
        (o.role === undefined || o.role === role) &&
        artifact.mimeType !== undefined &&
        o.mimeTypes?.includes(artifact.mimeType),
    );
    if (!spec) {
      throw new Error(
        `policy artifact "${artifact.title}" (file, role ${role ?? 'none'}, ` +
          `${artifact.mimeType ?? 'no mimeType'}) matches no declared file output`,
      );
    }
    if (stat.size > MAX_FILE_ARTIFACT_BYTES) {
      throw new Error(
        `policy artifact "${artifact.title}" exceeds the file-artifact ` +
          `size budget (${stat.size} > ${MAX_FILE_ARTIFACT_BYTES} bytes)`,
      );
    }
    const bytes = await fs.readFile(absolutePath);
    let text: string;
    try {
      // 【補足】fatal: true の TextDecoder は不正な UTF-8 で例外を投げる（既定では置換文字に変換して黙って通す）。
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(
        `policy artifact "${artifact.title}" is not valid UTF-8 text`,
      );
    }
    if (spec.lossy && !disclosure) {
      throw new Error(
        `policy artifact "${artifact.title}" is lossy but carries no omniDisclosure`,
      );
    }
    return {
      kind: 'file',
      absolutePath,
      mimeType: artifact.mimeType as string,
      text,
      sizeBytes: bytes.byteLength,
      // The bytes are already in memory for the UTF-8 check — hash them
      // directly instead of streaming the file a second time.
      // 日本語: バイト列は UTF-8 チェックのためにすでにメモリー上にある — ファイルを再度ストリーム
      // 読み込みする代わりに直接ハッシュする。
      sha256: createHash('sha256').update(bytes).digest('hex'),
      disclosure,
      lossy: spec.lossy === true,
      role,
    };
  }

  // Authoritative recognition of the actual bytes — the tool's declared
  // mimeType/kind are cross-checked, never trusted.
  // 日本語: 実際のバイト列に対する権威ある認識 — ツールが宣言した mimeType/kind は照合されるだけで、
  // 決して信頼されない。
  const recognized = await recognizeMediaFile(absolutePath, { signal });
  const spec = descriptor.outputs.find(
    (o) =>
      o.kind === 'media' && o.mimeTypes?.includes(recognized.detectedMimeType),
  );
  if (!spec) {
    throw new Error(
      `policy artifact "${artifact.title}" has undeclared media type ${recognized.detectedMimeType}`,
    );
  }
  if (artifact.kind !== recognized.modality) {
    throw new Error(
      `policy artifact "${artifact.title}" declares kind ${String(artifact.kind)} but contains ${recognized.modality} content`,
    );
  }
  if (spec.lossy && !disclosure) {
    throw new Error(
      `policy artifact "${artifact.title}" is lossy but carries no omniDisclosure`,
    );
  }
  return {
    kind: 'media',
    absolutePath,
    recognized,
    sha256: await hashFileSha256(absolutePath, signal),
    disclosure,
    lossy: spec.lossy === true,
    role,
  };
}

/** Every required media/file output declared by the descriptor must have
 * been produced (§5 completeness check). */
/** 日本語: 記述子が宣言した必須のメディア/ファイル出力は、すべて生成されていなければならない
 * （§5 の完全性チェック）。不足があれば例外を投げる。 */
export function assertRequiredOutputsPresent(
  descriptor: MediaPolicyToolDescriptor,
  validated: ValidatedArtifact[],
  toolName: string,
): void {
  for (const spec of descriptor.outputs) {
    if (!spec.required) continue;
    let produced: boolean;
    if (spec.kind === 'media') {
      produced = validated.some(
        (a) =>
          a.kind === 'media' &&
          spec.mimeTypes?.includes(a.recognized.detectedMimeType),
      );
    } else if (spec.kind === 'file') {
      produced = validated.some(
        (a) =>
          a.kind === 'file' &&
          (spec.role === undefined || a.role === spec.role) &&
          spec.mimeTypes?.includes(a.mimeType),
      );
    } else {
      // Text outputs (disclosures) travel as artifact metadata, not as
      // artifacts of their own — validated per lossy artifact above.
      // 日本語: テキスト出力（開示文）は独立した成果物ではなく成果物のメタデータとして運ばれる —
      // 上で非可逆な成果物ごとに検証済み。
      continue;
    }
    if (!produced) {
      throw new Error(
        `tool ${toolName} did not produce its required ${spec.kind} ` +
          `${spec.mimeTypes?.join('/') ?? spec.role ?? ''} output`,
      );
    }
  }
}

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メディアメモリへの「唯一の書き込み窓口」MediaMemoryService と、
// グラフ更新の純粋関数群（upsertRecognizedFile / commitExecution など）を定義する。
// 2 つの収集トリガー:
//   1. recordFileRecognized() — メディアファイルの認識完了時（ファイル + バージョンを登録）
//   2. commitPolicySucceeded() — メディア処理ポリシー成功時（実行 + 派生物 + 出力エントリを一括登録）
// あわせて、再利用判定・条件判定・GC ルート収集などの読み出し系ヘルパーも提供する。
// 主な呼び出し元: packages/core/src/omni/index.ts（recordFileRecognized）、
// omni/policy/orchestrator.ts、omni/policy/model-call-collection.ts、
// omni/gc.ts（collectManagedRefs）、omni/reactive-degrade.ts（findBindingBySha256）、omni/memory-recall.ts。
// 失敗方針: メモリはあくまで「補助」なので、永続化エラーはログに出して undefined を返し、例外は投げない。
import { createHash } from 'node:crypto';
import { createDebugLogger } from '../../utils/debugLogger.js';
import type { MediaProbeResult } from '../../omni/ffmpeg.js';
import type { OmniModality } from '../../omni/recognition.js';
import { MediaMemoryStore } from './store.js';
import type {
  FileRecognizedCommit,
  FileRecognizedEvent,
  MediaChannel,
  MediaCoverage,
  MediaExecutionOrigin,
  MediaFileId,
  MediaFileRecord,
  MediaFileVersionId,
  MediaFileVersionRecord,
  MediaMemoryEntryId,
  MediaMemorySnapshot,
  MediaPolicyExecutionRecord,
  MediaVersionRecognition,
  NormalizedPolicyOutput,
  PolicyExecutionId,
} from './types.js';

const debugLogger = createDebugLogger('omni:memory');

/** Default bound for inline text persisted on an entry (M §9,
 * `omni.memory.collection.maxInlineTextBytes`). Oversized text is
 * truncated on the entry — the full content stays reachable through the
 * artifactRef (transcripts are promoted objects).
 * （エントリに保存するインラインテキストの既定上限（M §9、`omni.memory.collection.maxInlineTextBytes`）。
 * 大きすぎるテキストはエントリ上で切り詰める — 全文は artifactRef 経由で引き続き参照できる
 * （文字起こしは昇格されたオブジェクトであるため）。） */
export const DEFAULT_MAX_INLINE_TEXT_BYTES = 65536;

/** Recognition provenance constants for the S4 detector (content sniff +
 * ffprobe). Bump when the recognition pipeline changes meaningfully.
 * （S4 検出器（内容の先頭バイト判定 + ffprobe）の認識来歴を示す定数。認識パイプラインが
 * 意味のある変更を受けたら値を上げる。） */
export const MEDIA_DETECTOR_VERSION = 'omni-sniff-ffprobe/1';

// 【補足】ID 生成の共通関数。接頭辞（f=ファイル, v=バージョン, x=実行, e=エントリ）＋
// 素材文字列の SHA-256 先頭 24 桁。入力が同じなら必ず同じ ID になる決定的（deterministic）な ID で、
// これにより同じ情報の再登録が自然に「上書き（upsert）」や「何もしない」になる。
function hashId(prefix: string, material: string): string {
  return (
    prefix + createHash('sha256').update(material).digest('hex').slice(0, 24)
  );
}

/** fileId is deterministic in the fileRef: the same logical file always
 * resolves to the same identity, which makes FileRecognized an upsert.
 * （fileId は fileRef から決定的に決まる。同じ論理ファイルは常に同じ識別子になるため、
 * FileRecognized はアップサート（あれば更新、なければ挿入）になる。） */
function fileIdFor(fileRef: string): MediaFileId {
  return hashId('f', fileRef);
}

/**
 * fileId of a POLICY DERIVATIVE, keyed by (root, object path).
 *
 * Derivatives live in the content-addressed object store, so two roots
 * that derive byte-identical output land on the same object path. Keying
 * the graph node on the path alone would make them ONE File node whose
 * `rootFileId` belongs to whichever root created it first — leaking one
 * file's lineage into another's (M §11.2: 不能把一个文件的权限或
 * provenance 泄漏给另一个文件) and putting the node outside the second
 * root's bounded traversal (M §8).
 *
 * Folding the root in gives each root its own cheap metadata rows while
 * the BYTES stay deduplicated by the object store — the reuse M §11.2
 * actually sanctions ("受管文件的物理存储块").
 *
 * 日本語
 * ポリシー派生物の fileId。（ルート, オブジェクトパス）の組をキーにする。
 *
 * 派生物は内容アドレス方式のオブジェクトストアに置かれるため、バイト単位で同一の出力を派生させた
 * 2 つのルートは同じオブジェクトパスに行き着く。グラフのノードをパスだけでキーにすると、それらは
 * 1 つの File ノードになり、その `rootFileId` は先に作ったルートのものになる — あるファイルの系譜が
 * 別のファイルに漏れ（M §11.2:「あるファイルの権限や来歴を別のファイルに漏らしてはならない」）、
 * さらにそのノードが 2 つ目のルートの範囲限定探索（M §8）から外れてしまう。
 *
 * ルートを組み込むことで、各ルートは安価な自分専用のメタデータ行を持ち、バイト列自体は
 * オブジェクトストアで重複排除されたまま保たれる — これが M §11.2 が実際に認めている再利用
 * （「管理ファイルの物理ストレージブロック」）である。
 */
function derivedFileIdFor(
  objectPath: string,
  rootFileId: MediaFileId,
): MediaFileId {
  return hashId('f', `${rootFileId}|${objectPath}`);
}

/** versionId is deterministic in (fileId, sha256): re-recognizing the
 * same content is a no-op, and two files sharing bytes keep two distinct
 * version records (M §11 — same hash never merges Files).
 * （versionId は (fileId, sha256) から決定的に決まる。同じ内容を再認識しても何も起きず、
 * バイト列を共有する 2 つのファイルは別々の 2 つのバージョンレコードを持つ（M §11 — 同じハッシュでも
 * File を統合しない）。） */
function versionIdFor(fileId: MediaFileId, sha256: string): MediaFileVersionId {
  return hashId('v', `${fileId}|${sha256}`);
}

/** One media deliverable of a successful policy execution, as known at
 * the orchestrator's success point (validated + promoted to objects/).
 * （成功したポリシー実行のメディア成果物 1 つ。オーケストレーターの成功時点（検証済み + objects/ へ
 * 昇格済み）で分かっている情報。） */
export interface PolicyMediaOutputInput {
  kind: 'media';
  /** Promoted object path (fileRef of the derivative). （昇格されたオブジェクトのパス（派生物の fileRef）。） */
  objectPath: string;
  sha256: string;
  mediaType: OmniModality;
  metadata: MediaProbeResult;
  sizeBytes: number;
  mimeType: string;
  role?: string;
  disclosure?: string;
}

/** One non-media text artifact (transcript protocol) of a successful
 * policy execution. `text` was validated as bounded UTF-8 by the
 * orchestrator; the promoted object retains the full content.
 * （成功したポリシー実行の、メディアではないテキスト成果物 1 つ（transcript プロトコル）。`text` は
 * オーケストレーターがサイズ上限付きの UTF-8 として検証済みで、昇格されたオブジェクトが全文を保持する。） */
export interface PolicyTextOutputInput {
  kind: 'text';
  objectPath: string;
  sha256: string;
  mimeType: string;
  text: string;
  sizeBytes: number;
  role?: string;
  disclosure?: string;
}

// 【補足】kind: 'media' | 'text' で区別する判別可能ユニオン。`if (output.kind === 'media')` の分岐内では
// TypeScript が自動的に PolicyMediaOutputInput 型として扱う（Java の instanceof パターンマッチに近い）。
export type PolicyOutputInput = PolicyMediaOutputInput | PolicyTextOutputInput;

/** Memory-side identity of a resource flowing through the policy
 * pipeline; returned by every commit and threaded on work items.
 * （ポリシーパイプラインを流れるリソースの、メモリ側での識別情報。すべてのコミットが返し、
 * 作業アイテムに引き回される。） */
export interface MediaMemoryBinding {
  fileId: MediaFileId;
  fileVersionId: MediaFileVersionId;
  rootFileId: MediaFileId;
}

/** Complete payload of one OmniPolicySucceeded commit (M §6.4): the
 * execution plus every validated output, committed atomically.
 * （OmniPolicySucceeded コミット 1 回分の完全なペイロード（M §6.4）。実行と、検証済みのすべての出力を
 * アトミックにコミットする。） */
export interface PolicySucceededInput {
  invocationId: string;
  source: MediaMemoryBinding;
  executionOrigin: MediaExecutionOrigin;
  toolName: string;
  toolVersion?: string;
  /** Effective arguments the tool ran with, reserved runtime keys
   * (inputPath/outputDir/resourceId) excluded by the caller.
   * （ツールが実際に使った引数。予約済みの実行時キー（inputPath/outputDir/resourceId）は呼び出し側で除外済み。） */
  finalArguments: Record<string, unknown>;
  /** Content-identity hash of the resolved policy/tool configuration
   * (the degradation-cache fingerprint at the S4 boundary).
   * （解決済みのポリシー/ツール設定の内容同一性ハッシュ（S4 境界での劣化キャッシュのフィンガープリント）。） */
  omniConfigHash: string;
  startedAt: string;
  completedAt: string;
  outputs: PolicyOutputInput[];
}

/** One recorded output of a reusable execution: where its bytes live and
 * the provenance the reusing caller must reproduce.
 * （再利用可能な実行の、記録された出力 1 つ。バイト列の所在と、再利用する呼び出し側が再現すべき来歴。） */
export interface ReusableOutputRecord {
  kind: 'media' | 'text';
  sha256: string;
  /** Object-store path recorded for the derivative. Absent for text
   * outputs (no version node); reconstruct it from `sha256`.
   * （派生物について記録されたオブジェクトストアのパス。テキスト出力には無い（バージョンノードが無いため）。
   * その場合は `sha256` から組み立て直す。） */
  objectPath?: string;
  mimeType: string;
  sizeBytes: number;
  role?: string;
  disclosure?: string;
}

/** Outputs of a prior execution eligible for reuse (M §11.3). （再利用の対象となる、以前の実行の出力。） */
export interface ReusableExecutionOutputs {
  /** The original execution — recorded as `reusedExecutionId` when the
   * reusing file commits its own execution.
   * （元の実行。再利用する側のファイルが自分の実行をコミットするとき `reusedExecutionId` として記録される。） */
  executionId: PolicyExecutionId;
  outputs: ReusableOutputRecord[];
}

// 【補足】commitPolicySucceeded() の戻り値。
export interface PolicySucceededCommit {
  executionId: PolicyExecutionId;
  /** Bindings for derived media outputs, keyed by output sha256, so the
   * orchestrator can thread memory identity onto derived work items.
   * （派生メディア出力のバインド。出力の sha256 をキーとし、オーケストレーターが派生した作業アイテムに
   * メモリ上の識別情報を引き継げるようにする。） */
  mediaBindings: Map<string, MediaMemoryBinding>;
  /** False when the execution was already recorded (content-identity
   * replay: degradation cache hit, same-invocation retry).
   * （実行が既に記録済みだった場合は false（内容同一性によるリプレイ: 劣化キャッシュのヒット、同一呼び出しの再試行）。） */
  created: boolean;
}

/** Conservative v1 channel derivation by output or source modality/role. （出力または元メディアのモダリティ/ロールから、v1 では保守的にチャネルを導出する。） */
function channelsFor(
  mediaType: OmniModality | undefined,
  role: string | undefined,
): MediaChannel[] {
  if (role === 'transcript') return ['speech_text'];
  if (role === 'ocr') return ['onscreen_text'];
  switch (mediaType) {
    case 'image':
      return ['visual'];
    case 'audio':
      return ['acoustic'];
    case 'video':
      return ['visual', 'acoustic'];
    default:
      return [];
  }
}

/** Conservative v1 coverage: sampled for keyframes, partial for clips,
 * complete (whole-version, degraded fidelity disclosed separately) for
 * everything else. Honesty over precision — never overclaim.
 * （v1 の保守的なカバレッジ: キーフレームは sampled、クリップは partial、それ以外は complete
 * （バージョン全体。忠実度の低下は別途 disclosure で開示）。精度より誠実さ — 過大に主張しない。） */
function coverageFor(role: string | undefined): MediaCoverage {
  if (role === 'keyframe') return { mode: 'sampled', scope: {} };
  if (role === 'clip') return { mode: 'partial', scope: {} };
  return { mode: 'complete', scope: {} };
}

/** Truncate UTF-8 text to a byte budget without splitting a code point. （コードポイントを途中で分断せずに、UTF-8 テキストをバイト予算内に切り詰める。） */
// 【補足】JS の文字列は UTF-16 なので、バイト数は TextEncoder で UTF-8 に変換して数える。
// `for (const ch of text)` はコードポイント単位で反復する（サロゲートペアの絵文字なども 1 文字として扱う）。
export function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  let result = '';
  let bytes = 0;
  for (const ch of text) {
    const chBytes = encoder.encode(ch).byteLength;
    if (bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

/**
 * The single write facade of multimodal media memory (M §14): the omni
 * harness calls the two collection triggers below; nothing else in the
 * system writes memory. The Agent side is read-only (recall — Stage B).
 *
 * Failure stance: memory is an enhancement, not the delivery path. Every
 * public method catches its own persistence errors, logs, and reports
 * `undefined` — a failed commit must never break a delivery. Within one
 * commit, the store's transact gives all-or-nothing semantics.
 *
 * 日本語
 * マルチモーダルのメディアメモリへの唯一の書き込みファサード（M §14）。omni ハーネスが下の 2 つの
 * 収集トリガーを呼び、システム内でほかにメモリへ書き込むものはない。エージェント側は読み取り専用
 * （リコール — Stage B）。
 *
 * 失敗時の方針: メモリは機能強化であって配信経路ではない。すべての公開メソッドは自身の永続化エラーを
 * 捕捉してログに残し、`undefined` を返す — コミットの失敗で配信を壊してはならない。1 回のコミット内では、
 * ストアの transact が「全部か無しか」の意味論を与える。
 */
export class MediaMemoryService {
  private readonly store: MediaMemoryStore;
  private readonly maxInlineTextBytes: number;

  constructor(omniRootDir: string, options?: { maxInlineTextBytes?: number }) {
    this.store = new MediaMemoryStore(omniRootDir);
    this.maxInlineTextBytes =
      options?.maxInlineTextBytes ?? DEFAULT_MAX_INLINE_TEXT_BYTES;
  }

  /**
   * Collection trigger 1 — FileRecognized (M §6.1). Preconditions are the
   * caller's contract: mediaType decided, FULL sha256 computed, metadata
   * and a definite probeStatus in hand. Idempotent upsert: same fileRef +
   * same content is a no-op; new content at a known fileRef creates a new
   * immutable version and moves CURRENT_VERSION.
   *
   * Returns undefined when persistence failed (logged, never thrown).
   *
   * 日本語
   * 収集トリガー 1 — FileRecognized（M §6.1）。前提条件は呼び出し側の責任: mediaType が確定し、
   * 完全な sha256 が計算済みで、メタデータと確定した probeStatus を持っていること。冪等なアップサート:
   * 同じ fileRef + 同じ内容なら何もしない。既知の fileRef に新しい内容が来たら新しい不変バージョンを作り、
   * CURRENT_VERSION（現在バージョンへのポインター）を移す。
   *
   * 永続化に失敗した場合は undefined を返す（ログに記録し、例外は投げない）。
   */
  async recordFileRecognized(
    event: FileRecognizedEvent,
  ): Promise<FileRecognizedCommit | undefined> {
    try {
      return await this.store.transact(undefined, (snapshot) => {
        const commit = upsertRecognizedFile(snapshot, event, this.now());
        return { result: commit, changed: commit.changed };
      });
    } catch (err) {
      debugLogger.debug(
        `recordFileRecognized failed for ${event.source.locator}: ` +
          `${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * Collection trigger 2 — OmniPolicySucceeded (M §6.4). One atomic
   * transaction commits the execution record, a file+version per derived
   * media output (DERIVED_FROM / PRODUCED_BY edges), and one entry per
   * output (HAS_OUTPUT edges). The executionId is deterministic in the
   * content-identity reuse key (source sha256 ⊕ omniConfigHash, M §11),
   * so degradation-cache hits and invocation replays converge on the
   * same execution node instead of duplicating it.
   *
   * Returns undefined when persistence failed (logged, never thrown) —
   * the delivery proceeds regardless.
   *
   * 日本語
   * 収集トリガー 2 — OmniPolicySucceeded（M §6.4）。1 つのアトミックなトランザクションで、実行レコード、
   * 派生メディア出力ごとの file + version（DERIVED_FROM / PRODUCED_BY 辺）、出力ごとのエントリ 1 件
   * （HAS_OUTPUT 辺）をコミットする。executionId は内容同一性の再利用キー（元の sha256 ⊕ omniConfigHash、
   * M §11）から決定的に決まるので、劣化キャッシュのヒットや呼び出しのリプレイは、実行ノードを複製せずに
   * 同じノードへ収束する。
   *
   * 永続化に失敗した場合は undefined を返す（ログに記録し、例外は投げない）— 配信はそれに関係なく進む。
   * 【注意: 実装との差異】実際の executionId は commitExecution() 内で
   * `${input.source.fileVersionId}|${omniConfigHash}`（元バージョン ID ベース）から作られ、
   * sha256 ベースの値は再利用キー（reuseKey）として別に使われている。commitExecution 内の英語コメントの説明
   * （File ごとの実行識別）が最新の実装に合っている。
   */
  async commitPolicySucceeded(
    input: PolicySucceededInput,
  ): Promise<PolicySucceededCommit | undefined> {
    try {
      return await this.store.transact(undefined, (snapshot) => {
        const result = commitExecution(
          snapshot,
          input,
          this.maxInlineTextBytes,
          this.now(),
        );
        return { result: result.commit, changed: result.changed };
      });
    } catch (err) {
      debugLogger.debug(
        `commitPolicySucceeded failed for ${input.toolName} ` +
          `(invocation ${input.invocationId}): ` +
          `${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * Recorded outputs of a prior execution that already performed THIS
   * computation on THESE bytes (content-identity reuse key, M §11.3) —
   * the read side of «同文件同 settings 二次触发同一 policy：直接复用，
   * 无重复执行». Covers every output shape, so multi-output tools and text
   * products (transcripts) are reusable too, unlike the S4 degradation
   * cache which maps one input to a single media derivative.
   *
   * Returns locators and recorded provenance only: the caller must verify
   * the bytes still exist and still hash to `sha256` before reusing them
   * (memory.json is project-local and hand-editable — the same stance the
   * degradation-cache hit path takes). Undefined when nothing matches or
   * the store is unreadable (logged, never thrown).
   *
   * 日本語
   * これと同じバイト列に対して、これと同じ計算を既に実行した以前の実行の、記録済み出力
   * （内容同一性の再利用キー、M §11.3）— 「同じファイル・同じ設定で同じポリシーが二度呼ばれたら、
   * 再実行せず直接再利用する」の読み出し側。あらゆる出力形式を扱うので、出力が複数のツールや
   * テキスト成果物（文字起こし）も再利用できる。これは 1 つの入力を 1 つのメディア派生物に対応付ける
   * S4 の劣化キャッシュとは異なる点である。
   *
   * 返すのはロケーターと記録済みの来歴だけ。呼び出し側は再利用する前に、バイト列がまだ存在し、まだ
   * `sha256` にハッシュが一致することを検証しなければならない（memory.json はプロジェクトローカルで
   * 手で編集できる — 劣化キャッシュのヒット経路と同じ方針）。一致するものが無い、またはストアが読めない
   * 場合は undefined（ログに記録し、例外は投げない）。
   */
  async findReusableOutputs(
    sourceSha256: string,
    omniConfigHash: string,
  ): Promise<ReusableExecutionOutputs | undefined> {
    try {
      return await this.store.read(undefined, (snapshot) => {
        // No self to exclude: this is a pre-execution lookup.
        // 除外すべき自分自身は無い。これは実行前の検索だから（そのため selfExecutionId に '' を渡す）。
        const match = findReusableExecution(
          snapshot,
          `${sourceSha256}|${omniConfigHash}`,
          '',
        );
        if (!match) return undefined;
        const outputs: ReusableOutputRecord[] = [];
        for (const entryId of match.outputRefs) {
          const entry = snapshot.entries[entryId];
          if (!entry?.artifactRef) return undefined; // incomplete — no reuse （不完全なので再利用しない）
          const managedId = entry.artifactRef.managedId;
          const sha256 = managedId?.startsWith('sha256/')
            ? managedId.slice('sha256/'.length)
            : undefined;
          if (sha256 === undefined) return undefined;
          const version = entry.derivedVersionId
            ? snapshot.versions[entry.derivedVersionId]
            : undefined;
          // Media outputs resolve their object through the derived
          // version's file record; a text output has no version node, so
          // the caller re-derives its path from the content hash.
          // メディア出力は派生バージョンのファイルレコード経由でオブジェクトを解決する。テキスト出力は
          // バージョンノードを持たないので、呼び出し側が内容ハッシュからパスを導出し直す。
          const objectPath = version
            ? snapshot.files[version.fileId]?.fileRef
            : undefined;
          outputs.push({
            kind: entry.kind === 'derived_media' ? 'media' : 'text',
            sha256,
            ...(objectPath !== undefined ? { objectPath } : {}),
            mimeType: entry.artifactRef.mimeType,
            sizeBytes: entry.artifactRef.sizeBytes,
            ...(entry.role !== undefined ? { role: entry.role } : {}),
            ...(entry.disclosure !== undefined
              ? { disclosure: entry.disclosure }
              : {}),
          });
        }
        if (outputs.length === 0) return undefined;
        return { executionId: match.executionId, outputs };
      });
    } catch (err) {
      debugLogger.debug(
        `findReusableOutputs failed: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * The `memory.*` fixed-policy condition namespace (policy design
   * §4.1/4.4): the set of output ROLES recorded anywhere in the
   * subgraph rooted at the binding's version — the version itself plus
   * every version derived from it (DERIVED_FROM child edges), bounded to
   * the binding's root graph. This is what lets a `when` condition ask
   * "does memory already hold a transcript/OCR/caption for this file"
   * before deciding to run a policy — e.g. the §4.1 chain parents the
   * transcript entry to the EXTRACTED-AUDIO version, a child of the
   * video version being matched, so a same-version-only lookup would
   * never see it.
   *
   * Returns an EMPTY set when the version is unknown (nothing recorded
   * yet — a determinate "no roles"), and undefined only when the store
   * itself is unreadable (the caller maps that to condition
   * `unavailable`, never silently false). Persistence errors are logged,
   * never thrown (same failure stance as the rest of the facade).
   *
   * 日本語
   * 固定ポリシーの条件で使う `memory.*` 名前空間（ポリシー設計 §4.1/4.4）: バインドのバージョンを根とする
   * 部分グラフ — そのバージョン自身と、そこから派生したすべてのバージョン（DERIVED_FROM の子辺）。
   * バインドのルートのグラフ内に限定 — のどこかに記録されている出力ロールの集合。これにより `when` 条件は
   * ポリシーを実行するか決める前に「このファイルの文字起こし/OCR/キャプションはもうメモリにあるか」を
   * 問える。たとえば §4.1 のチェーンでは文字起こしエントリの親は「抽出音声」のバージョンで、それは照合中の
   * 動画バージョンの子なので、同一バージョンだけを見る検索ではそれが決して見つからない。
   *
   * バージョンが未知（まだ何も記録されていない — 確定的な「ロールなし」）なら空の集合を返し、
   * undefined を返すのはストア自体が読めないときだけ（呼び出し側はそれを条件 `unavailable` に対応付け、
   * 黙って false にはしない）。永続化エラーはログに記録し、例外は投げない（ファサードの他の部分と同じ方針）。
   * 【補足】幅優先探索（BFS）で派生ツリーを辿る。visited で循環を防ぎ、rootFileId が異なるものは辿らない。
   */
  async collectVersionOutputRoles(
    binding: MediaMemoryBinding,
  ): Promise<Set<string> | undefined> {
    try {
      return await this.store.read(undefined, (snapshot) => {
        const start = snapshot.versions[binding.fileVersionId];
        if (!start) return new Set<string>();
        // Iterative DERIVED_FROM walk, root-bounded (M §8: a version
        // filed under another root is never followed).
        // DERIVED_FROM を反復的に辿る。ルートで範囲を限定する（M §8: 別のルートに属するバージョンは決して辿らない）。
        const roles = new Set<string>();
        const visited = new Set<string>();
        const queue: string[] = [start.fileVersionId];
        while (queue.length > 0) {
          const versionId = queue.shift() as string;
          if (visited.has(versionId)) continue;
          visited.add(versionId);
          const version = snapshot.versions[versionId];
          if (!version) continue;
          const file = snapshot.files[version.fileId];
          if (!file || file.rootFileId !== binding.rootFileId) continue;
          for (const entry of Object.values(snapshot.entries)) {
            if (entry.parentVersionId === versionId && entry.role) {
              roles.add(entry.role);
            }
          }
          for (const child of Object.values(snapshot.versions)) {
            if (child.parentVersionId === versionId) {
              queue.push(child.fileVersionId);
            }
          }
        }
        return roles;
      });
    } catch (err) {
      debugLogger.debug(
        `collectVersionOutputRoles failed: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * Read-side lookup by LOCATOR, for the harness only (design M §9.2.1:
   * path/hash lookup is a harness capability; the model is confined to
   * session handles). Returns the CURRENT version of the File recorded at
   * this locator, whether or not the bytes are still on disk — which is
   * the point: it lets a remembered-but-missing file be re-anchored into a
   * session so its memory stays reachable.
   *
   * 日本語
   * ロケーターによる読み出し側の検索。ハーネス専用（設計 M §9.2.1: パス/ハッシュによる検索はハーネスの
   * 機能であり、モデルはセッションハンドルに限定される）。このロケーターに記録された File の現在バージョンを、
   * バイト列がまだディスク上にあるかどうかに関係なく返す — それこそが目的で、記憶はあるが実体が無い
   * ファイルをセッションに再び結び付け、その記憶に到達可能なままにできる。
   */
  async findBindingByFileRef(fileRef: string): Promise<
    | {
        binding: MediaMemoryBinding;
        mediaType: OmniModality;
        sha256: string;
      }
    | undefined
  > {
    try {
      return await this.store.read(undefined, (snapshot) => {
        for (const file of Object.values(snapshot.files)) {
          if (file.fileRef !== fileRef) continue;
          const version = snapshot.versions[file.currentVersionId];
          if (!version) return undefined;
          return {
            binding: {
              fileId: file.fileId,
              fileVersionId: version.fileVersionId,
              rootFileId: file.rootFileId,
            },
            mediaType: version.mediaType,
            sha256: version.sha256,
          };
        }
        return undefined;
      });
    } catch (err) {
      debugLogger.debug(
        `findBindingByFileRef failed: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * The GC root set (storage design §6.2): every object hash any memory
   * record still references. Three distinct reference kinds exist and ALL
   * count — `entries[].artifactRef.managedId` (policy outputs),
   * managed-protocol `versions[].source.locator` (tool media anchor
   * their file identity in the object store), and versions of files
   * whose `fileRef` points INTO the object store while their source
   * keeps a different protocol (URL media: `source.locator` is the
   * original URL, but the staging download is deleted the turn it
   * lands, so the store copy named by the file's `fileRef` is the only
   * persistent bytes). The last kind is rooted by content hash: each
   * such version's bytes live in the store under its own sha256.
   *
   * Returns null when the store exists but cannot be read — the caller
   * must treat that as "roots unknown" and delete NOTHING (fail-closed:
   * an unreadable ledger must never read as an empty one). A store that
   * has never been written returns an empty set: nothing was ever
   * recorded, so nothing is referenced.
   *
   * 日本語
   * GC のルート集合（ストレージ設計 §6.2）: いずれかのメモリレコードがまだ参照しているすべてのオブジェクト
   * ハッシュ。参照には 3 種類あり、すべてを数える — `entries[].artifactRef.managedId`（ポリシー出力）、
   * managed プロトコルの `versions[].source.locator`（ツールのメディアはファイル識別をオブジェクトストアに
   * 固定する）、そして `fileRef` がオブジェクトストアの中を指しつつ source が別プロトコルのままのファイルの
   * バージョン（URL メディア: `source.locator` は元の URL だが、ステージング用のダウンロードは着地した
   * ターンで削除されるので、ファイルの `fileRef` が指すストア内コピーが唯一の永続バイト列となる）。
   * 最後の種類は内容ハッシュでルート化する: そのようなバージョンのバイト列は、それ自身の sha256 で
   * ストアに置かれている。
   *
   * ストアは存在するが読めない場合は null を返す — 呼び出し側はそれを「ルート不明」と扱い、何も削除しては
   * ならない（フェイルクローズ: 読めない台帳を空の台帳として読んではならない）。一度も書かれていない
   * ストアは空の集合を返す: 何も記録されていないので、何も参照されていない。
   */
  async collectManagedRefs(): Promise<Set<string> | null> {
    const UNREADABLE = null;
    // The store copy lives under `<omniRoot>/objects/` — matching on the
    // objects prefix (not exact equality with objectPathFor) keeps this
    // robust to extension differences.
    // ストア内のコピーは `<omniRoot>/objects/` 配下にある — objectPathFor との完全一致ではなく
    // objects の接頭辞で照合することで、拡張子の違いがあっても頑健に動く。
    const objectsPrefix = this.store.omniObjectsPrefix();
    try {
      return await this.store.read<Set<string> | null>(
        UNREADABLE,
        (snapshot) => {
          const refs = new Set<string>();
          const add = (locator: string | undefined) => {
            if (locator?.startsWith('sha256/')) {
              refs.add(locator.slice('sha256/'.length));
            }
          };
          for (const entry of Object.values(snapshot.entries)) {
            if (entry.artifactRef?.storage === 'managed') {
              add(entry.artifactRef.managedId);
            }
          }
          for (const version of Object.values(snapshot.versions)) {
            if (version.source.protocol === 'managed') {
              add(version.source.locator);
            }
            // A file anchored in the object store (URL/tool media whose
            // staging copy is gone) roots every ledger-vouched version's
            // bytes by content hash.
            // オブジェクトストアに固定されたファイル（ステージング用コピーが消えた URL/ツールのメディア）は、
            // 台帳が保証するすべてのバージョンのバイト列を内容ハッシュでルート化する。
            const file = snapshot.files[version.fileId];
            if (file?.fileRef.startsWith(objectsPrefix)) {
              refs.add(version.sha256);
            }
          }
          return refs;
        },
      );
    } catch (err) {
      debugLogger.debug(
        `collectManagedRefs failed: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  /**
   * Read-side lookup for callers that hold bytes but no identity (the
   * reactive degradation ladder re-recognizes a stored object without
   * knowing which memory version it is). Returns the binding of the
   * newest version whose content hash matches, or undefined when memory
   * has never seen the content (or the store is unreadable — logged,
   * never thrown).
   *
   * 日本語
   * バイト列は持つが識別情報を持たない呼び出し側のための読み出し検索（リアクティブな劣化ラダーは、
   * 保存済みオブジェクトがどのメモリバージョンかを知らずに再認識する）。内容ハッシュが一致する最新の
   * バージョンのバインドを返す。メモリがその内容を見たことがなければ（あるいはストアが読めなければ —
   * ログに記録し、例外は投げない）undefined。
   */
  async findBindingBySha256(
    sha256: string,
  ): Promise<MediaMemoryBinding | undefined> {
    try {
      return await this.store.read(undefined, (snapshot) => {
        let found: { binding: MediaMemoryBinding; createdAt: string } | null =
          null;
        for (const version of Object.values(snapshot.versions)) {
          if (version.sha256 !== sha256) continue;
          const file = snapshot.files[version.fileId];
          if (!file) continue;
          if (found && found.createdAt >= version.createdAt) continue;
          found = {
            binding: {
              fileId: version.fileId,
              fileVersionId: version.fileVersionId,
              rootFileId: file.rootFileId,
            },
            createdAt: version.createdAt,
          };
        }
        return found?.binding;
      });
    } catch (err) {
      debugLogger.debug(
        `findBindingBySha256 failed: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /** Injectable for tests via subclassing; records are stamped once per
   * commit so all records of a transaction share one timestamp.
   * （テストではサブクラス化で差し替え可能。コミットごとに 1 回だけ時刻を取得するので、
   * 1 つのトランザクションのレコードはすべて同じタイムスタンプを共有する。） */
  protected now(): string {
    return new Date().toISOString();
  }
}

/** Shared by both triggers: upsert the (file, version) pair for one
 * recognized content state and move CURRENT_VERSION onto it.
 * （両トリガーで共有: 認識された内容状態 1 つについて (file, version) の組をアップサートし、
 * CURRENT_VERSION をそこへ移す。）
 * 【補足】戻り値型 `A & { changed: boolean }` は交差型（intersection type）で、A のすべてのフィールドに
 * changed を加えた型。snapshot は引数として渡されたオブジェクトを直接書き換える（呼び出し元の transact が保存する）。 */
function upsertRecognizedFile(
  snapshot: MediaMemorySnapshot,
  event: FileRecognizedEvent,
  now: string,
): FileRecognizedCommit & { changed: boolean } {
  // Policy derivatives are identified per root (see derivedFileIdFor);
  // user/tool files by their locator alone.
  // ポリシー派生物はルートごとに識別し（derivedFileIdFor を参照）、ユーザー/ツールのファイルは
  // ロケーターだけで識別する。
  const fileId =
    event.origin === 'policy' && event.rootFileId !== undefined
      ? derivedFileIdFor(event.fileRef, event.rootFileId)
      : fileIdFor(event.fileRef);
  const fileVersionId = versionIdFor(fileId, event.sha256);
  let changed = false;

  let file: MediaFileRecord | undefined = snapshot.files[fileId];
  if (!file) {
    file = {
      fileId,
      rootFileId: event.rootFileId ?? fileId,
      fileRef: event.fileRef,
      origin: event.origin,
      currentVersionId: fileVersionId,
      createdAt: now,
    };
    snapshot.files[fileId] = file;
    changed = true;
  }

  let version: MediaFileVersionRecord | undefined =
    snapshot.versions[fileVersionId];
  const created = !version;
  if (!version) {
    version = {
      fileVersionId,
      fileId,
      sha256: event.sha256,
      mediaType: event.mediaType,
      metadata: event.metadata,
      sizeBytes: event.sizeBytes,
      mimeType: event.mimeType,
      source: event.source,
      recognition: event.recognition,
      ...(event.parentVersionId !== undefined
        ? { parentVersionId: event.parentVersionId }
        : {}),
      createdAt: now,
    };
    snapshot.versions[fileVersionId] = version;
    changed = true;
  }

  // CURRENT_VERSION follows what is on disk NOW — a re-recognition of an
  // older content state (user reverted the file) moves the pointer back.
  // CURRENT_VERSION は「今」ディスク上にあるものに従う — 古い内容状態を再認識した場合
  // （ユーザーがファイルを元に戻した）には、ポインターを戻す。
  if (file.currentVersionId !== fileVersionId) {
    file.currentVersionId = fileVersionId;
    changed = true;
  }

  return {
    fileId,
    fileVersionId,
    rootFileId: file.rootFileId,
    created,
    changed,
  };
}

/**
 * Content-identity reuse key of a recorded execution, or undefined when
 * its source version is no longer in the graph. Recomputed from the
 * record rather than persisted, so executions written before this key
 * existed participate too.
 *
 * 日本語
 * 記録済み実行の内容同一性の再利用キー。元バージョンがもうグラフに無ければ undefined。
 * 永続化せずレコードから再計算するので、このキーが導入される前に書かれた実行も対象になる。
 */
function reuseKeyOf(
  snapshot: MediaMemorySnapshot,
  execution: MediaPolicyExecutionRecord,
): string | undefined {
  const sha = snapshot.versions[execution.sourceVersionId]?.sha256;
  return sha === undefined ? undefined : `${sha}|${execution.omniConfigHash}`;
}

/**
 * The earliest execution whose content-identity key matches — one that
 * already performed this exact computation on identical bytes, through
 * another File. Deterministic (completion time, then id) so the same
 * graph always attributes reuse to the same original. Reuse records are
 * skipped as candidates: a chain always points at the ORIGINAL.
 *
 * 日本語
 * 内容同一性キーが一致する最も早い実行 — 別の File を通じて、同一のバイト列に対してまったく同じ計算を
 * 既に行ったもの。決定的（完了時刻、次に id の順）なので、同じグラフなら再利用の帰属先は常に同じ元実行になる。
 * 再利用レコード自体は候補から外す: 連鎖は常に「元の」実行を指す。
 * 【補足】completedAt は ISO 8601 文字列なので、文字列の大小比較がそのまま時刻の前後比較になる。
 */
function findReusableExecution(
  snapshot: MediaMemorySnapshot,
  reuseKey: string,
  selfExecutionId: PolicyExecutionId,
): MediaPolicyExecutionRecord | undefined {
  let best: MediaPolicyExecutionRecord | undefined;
  for (const candidate of Object.values(snapshot.executions)) {
    if (candidate.executionId === selfExecutionId) continue;
    if (candidate.reusedExecutionId !== undefined) continue;
    if (reuseKeyOf(snapshot, candidate) !== reuseKey) continue;
    if (
      !best ||
      candidate.completedAt < best.completedAt ||
      (candidate.completedAt === best.completedAt &&
        candidate.executionId < best.executionId)
    ) {
      best = candidate;
    }
  }
  return best;
}

// 【補足】OmniPolicySucceeded の本体（純粋なグラフ更新）。手順:
//   1. 元バージョン ID + 設定ハッシュから executionId を決定的に作る
//   2. 既に同じ実行があれば（リプレイ）、記録済みの派生物からバインドを組み立て直して変更なしで返す
//   3. 別 File で同一計算の実行があれば reusedExecutionId として参照（来歴は分けたまま）
//   4. 出力ごとに: メディアなら派生ファイル/バージョンをアップサート、エントリを作成
//   5. 実行レコードを登録し、changed: true を返す（transact が保存する）
function commitExecution(
  snapshot: MediaMemorySnapshot,
  input: PolicySucceededInput,
  maxInlineTextBytes: number,
  now: string,
): { commit: PolicySucceededCommit; changed: boolean } {
  // Per-File execution identity (M §11.2/§11.3 «每个 File 仍写入自己的
  // PolicyExecution 与 provenance … 不共享图节点»): keyed on the SOURCE
  // VERSION, so two Files that happen to share bytes each record their
  // own execution instead of the second one silently adopting the first's
  // node (which left it with zero records of its own and rebound the
  // first's derivatives under the second's root).
  //
  // 日本語
  // File ごとの実行識別（M §11.2/§11.3「各 File はそれぞれ自分の PolicyExecution と来歴を書き込む …
  // グラフノードは共有しない」）: 「元バージョン」をキーにするので、たまたまバイト列を共有する 2 つの File は
  // それぞれ自分の実行を記録する。2 つ目が 1 つ目のノードを黙って流用することはない（流用すると、
  // 2 つ目には自分のレコードが 1 件も残らず、1 つ目の派生物が 2 つ目のルートの下に再バインドされていた）。
  const sourceVersion = snapshot.versions[input.source.fileVersionId];
  const sourceSha = sourceVersion?.sha256 ?? input.source.fileVersionId;
  const executionId = hashId(
    'x',
    `${input.source.fileVersionId}|${input.omniConfigHash}`,
  );
  // Content-identity reuse key (M §11.3): the same bytes under the same
  // resolved tool configuration produce byte-identical output no matter
  // which File they were derived through. Deliberately NOT the execution
  // id — it spans Files, which is exactly what makes cross-File reuse
  // possible while provenance stays separate.
  // 内容同一性の再利用キー（M §11.3）: 同じ解決済みツール設定の下の同じバイト列は、どの File を
  // 通じて派生させてもバイト単位で同一の出力を生む。意図的に実行 ID とは別物にしている — File をまたぐ
  // キーであることが、来歴を分けたまま File 間の再利用を可能にしている。
  const reuseKey = `${sourceSha}|${input.omniConfigHash}`;

  const mediaBindings = new Map<string, MediaMemoryBinding>();
  const existing = snapshot.executions[executionId];
  if (existing) {
    // Idempotent replay: THIS File already has this execution (same
    // source version, same configuration) — rebuild the bindings from its
    // own recorded derivatives instead of duplicating nodes.
    // 冪等なリプレイ: この File は既にこの実行を持っている（同じ元バージョン、同じ設定）—
    // ノードを複製せず、自分の記録済み派生物からバインドを組み立て直す。
    for (const entryId of existing.outputRefs) {
      const entry = snapshot.entries[entryId];
      if (!entry?.derivedVersionId) continue;
      const version = snapshot.versions[entry.derivedVersionId];
      if (!version) continue;
      mediaBindings.set(version.sha256, {
        fileId: version.fileId,
        fileVersionId: version.fileVersionId,
        rootFileId:
          snapshot.files[version.fileId]?.rootFileId ?? input.source.rootFileId,
      });
    }
    return {
      commit: { executionId, mediaBindings, created: false },
      changed: false,
    };
  }

  // Cross-File reuse (M §11.3): another File already ran this exact
  // computation on identical bytes. Record OUR own execution pointing at
  // it via `reusedExecutionId` and materialize our own entry/version rows
  // over the same content-addressed objects — no re-derivation, no shared
  // graph nodes, no borrowed lineage.
  // File 間の再利用（M §11.3）: 別の File が同一のバイト列に対してまったく同じ計算を既に実行している。
  // 「自分自身の」実行を記録して `reusedExecutionId` でそれを指し、同じ内容アドレスのオブジェクトの上に
  // 自分用のエントリ/バージョン行を具体化する — 再導出なし、グラフノードの共有なし、系譜の借用なし。
  const reused = findReusableExecution(snapshot, reuseKey, executionId);

  const outputRefs: MediaMemoryEntryId[] = [];
  for (const [index, output] of input.outputs.entries()) {
    const entryId = hashId('e', `${executionId}|${index}|${output.sha256}`);
    outputRefs.push(entryId);

    let derivedVersionId: MediaFileVersionId | undefined;
    if (output.kind === 'media') {
      // Every derived media output becomes a policy-origin file with its
      // own version, rooted at the source's root (M §7 lineage graph).
      // 派生メディア出力はすべて、自分のバージョンを持つ policy 由来のファイルになり、ルートは元ファイルの
      // ルートになる（M §7 の系譜グラフ）。
      // 【補足】下の `satisfies` は「この値が型に適合するか検査するが、値の型推論は変えない」TypeScript 4.9 の構文。
      const commit = upsertRecognizedFile(
        snapshot,
        {
          fileRef: output.objectPath,
          sha256: output.sha256,
          mediaType: output.mediaType,
          metadata: output.metadata,
          sizeBytes: output.sizeBytes,
          mimeType: output.mimeType,
          origin: 'policy',
          rootFileId: input.source.rootFileId,
          parentVersionId: input.source.fileVersionId,
          source: {
            protocol: 'managed',
            locator: `sha256/${output.sha256}`,
          },
          recognition: {
            ingestionConfigHash: input.omniConfigHash,
            detectorVersion: MEDIA_DETECTOR_VERSION,
            probeStatus: 'complete',
          } satisfies MediaVersionRecognition,
        },
        now,
      );
      derivedVersionId = commit.fileVersionId;
      // Only the execution that FIRST materialized this content owns the
      // provenance pointer. A later execution landing on the same version
      // (identical bytes from a differently-configured run) would otherwise
      // rewrite history, and the version would name an execution whose
      // outputs it is not.
      // この内容を最初に具体化した実行だけが来歴ポインターを所有する。同じバージョンに後から着地した
      // 実行（別設定の実行から生まれた同一バイト列）が書き換えると履歴が改変され、バージョンが
      // 自分を出力していない実行を指してしまう。
      if (commit.created) {
        snapshot.versions[commit.fileVersionId].producedByExecutionId =
          executionId;
      }
      mediaBindings.set(output.sha256, {
        fileId: commit.fileId,
        fileVersionId: commit.fileVersionId,
        rootFileId: commit.rootFileId,
      });
    }

    // 【補足】出力エントリを作る。`...(cond ? { key: v } : {})` は条件付きでプロパティを追加する
    // イディオム（undefined のキーを作らないため）。テキスト出力は inlineText を上限内に切り詰めて保持する。
    // channels は、メディアなら出力自身のモダリティ、caption/summary なら元メディアのモダリティから導出する。
    const entry: NormalizedPolicyOutput = {
      outputId: entryId,
      kind: output.kind === 'media' ? 'derived_media' : 'policy_result',
      ...(output.role !== undefined ? { role: output.role } : {}),
      artifactRef: {
        storage: 'managed',
        managedId: `sha256/${output.sha256}`,
        mimeType: output.mimeType,
        sizeBytes: output.sizeBytes,
      },
      ...(output.kind === 'text'
        ? { inlineText: truncateUtf8(output.text, maxInlineTextBytes) }
        : {}),
      ...(output.disclosure !== undefined
        ? { disclosure: output.disclosure }
        : {}),
      scope: {},
      channels: channelsFor(
        output.kind === 'media'
          ? output.mediaType
          : output.role === 'caption' || output.role === 'summary'
            ? sourceVersion?.mediaType
            : undefined,
        output.role,
      ),
      coverage: coverageFor(output.role),
      parentVersionId: input.source.fileVersionId,
      producedByExecutionId: executionId,
      ...(derivedVersionId !== undefined ? { derivedVersionId } : {}),
      createdAt: now,
    };
    snapshot.entries[entryId] = entry;
  }

  const execution: MediaPolicyExecutionRecord = {
    executionId,
    invocationId: input.invocationId,
    sourceVersionId: input.source.fileVersionId,
    rootFileId: input.source.rootFileId,
    executionOrigin: input.executionOrigin,
    toolName: input.toolName,
    toolVersion: input.toolVersion,
    finalArguments: input.finalArguments,
    inputScope: {},
    omniConfigHash: input.omniConfigHash,
    outputRefs,
    ...(reused !== undefined ? { reusedExecutionId: reused.executionId } : {}),
    startedAt: input.startedAt,
    completedAt: input.completedAt,
  };
  snapshot.executions[executionId] = execution;

  return {
    commit: { executionId, mediaBindings, created: true },
    changed: true,
  };
}

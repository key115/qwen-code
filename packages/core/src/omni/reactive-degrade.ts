/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reactive server-limit fallback (issue: server-feedback-driven transport
 * guard): when the provider rejects a request as over its REAL input
 * limit (e.g. DashScope `Range of input length should be [1, 196608]`),
 * the session must not abort — the delivered omni media is degraded
 * further and the request retried.
 *
 * Why this exists: the local token estimator cannot predict server-side
 * media billing (measured: qwen3.5-omni-plus bills video per SAMPLED
 * FRAME, resolution-normalized, ~4fps sampling cap — so the default
 * guard downscale of 480p/10fps does NOT reduce billed tokens, while
 * sub-1fps rates do). The server's own 400 is therefore the only
 * reliable over-limit signal, and this module turns it into another
 * transport-guard pass with an escalating argument ladder instead of a
 * session-fatal error.
 *
 * Flow per rejected oss:// media part:
 *   oss URL → upload-cache reverse lookup (sha256) → objects/ file →
 *   transport-guard policy with ladder-escalated arguments →
 *   promoted derivative → re-upload → fileUri swap in the chat history
 *   (with a fresh disclosure Part, decision D8).
 *
 * Everything here is best-effort: any failure returns "no progress" and
 * the original server error propagates through the existing fail paths.
 *
 * 日本語
 * サーバー側上限に対する事後対応型フォールバック（issue: サーバーからのフィードバック駆動の
 * transport guard）: プロバイダーがリクエストを「実際の」入力上限超過として拒否したとき
 * （例: DashScope の `Range of input length should be [1, 196608]`）、セッションを
 * 中断してはならない — 配信済みの omni メディアをさらに劣化（degrade）させてリクエストを
 * 再試行する。
 *
 * これが存在する理由: ローカルのトークン推定器ではサーバー側のメディア課金を予測できない
 * （実測: qwen3.5-omni-plus は動画を「サンプリングしたフレーム」単位で、解像度を正規化した
 * うえで課金し、サンプリング上限は約 4fps — そのため既定の guard による 480p/10fps への
 * 縮小は課金トークンを減らさず、1fps 未満のレートにして初めて減る）。したがってサーバー自身の
 * 400 エラーだけが信頼できる上限超過シグナルであり、このモジュールはそれをセッション致命的な
 * エラーにする代わりに、引数を段階的に強めていくラダー（escalating argument ladder）による
 * 追加の transport-guard パスへ変換する。
 *
 * 拒否された oss:// メディアパートごとの流れ:
 *   oss URL → upload-cache の逆引き（sha256）→ objects/ 内のファイル →
 *   ラダーで強めた引数による transport-guard ポリシー →
 *   昇格した派生物 → 再アップロード → チャット履歴内の fileUri を差し替え
 *   （新しい開示 Part 付き、設計判断 D8）。
 *
 * ここにある処理はすべてベストエフォート: どんな失敗も「進展なし」を返し、元のサーバー
 * エラーは既存の失敗経路をそのまま伝播する。
 */

// 【補足】このファイルの役割: 上記の事後対応型メディア劣化フォールバックを実装する。
// 呼び出し元: packages/core/src/core/llm-chat.ts の送信リトライ処理。コンテキスト超過
// （サーバーの入力上限超過）エラーを受けたとき、maxTransportPasses 回まで
// degradeOmniMediaAfterServerReject() を動的 import で呼び、replacedParts > 0 なら
// 書き換わった履歴でリクエストを再送する。
// 関連: storage.ts（オブジェクトストア）、upload-cache.ts（URL→sha256 逆引き）、
// upload.ts（DashScope への再アップロード）、policy/orchestrator.ts（ポリシー実行）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { ToolNames } from '../tools/tool-names.js';
import { OmniObjectStore } from './storage.js';
import {
  OmniUploadCache,
  DEFAULT_UPLOAD_CACHE_TTL_HOURS,
} from './upload-cache.js';
import { DashScopeUploader, OSS_URL_PREFIX } from './upload.js';
import {
  recognizeMediaFile,
  hashFileSha256,
  extensionForMime,
  type OmniModality,
} from './recognition.js';
import { runFixedPolicies } from './policy/orchestrator.js';
import type { NormalizedFixedPolicy } from './policy/types.js';
import { MediaMemoryService } from '../services/media-memory/index.js';
import { formatDisclosureText } from './disclosure.js';
import { isOmniDeliveryActive } from './delivery-gate.js';
import { requireEffectiveOmniUploadConfig } from './upload-config.js';

const debugLogger = createDebugLogger('omni:reactive-degrade');

/**
 * Escalation ladders per modality: argument overrides merged over the
 * configured transport-guard policy's arguments, one rung per retry
 * attempt. Grounded in measured server billing (see module doc):
 *
 * - video: fps is the only effective lever below the ~4fps sampling cap
 *   (~148 tokens per sampled frame, resolution-normalized), so the
 *   ladder drives fps down aggressively; maxHeight mainly bounds upload
 *   size.
 * - image: billed per normalized resolution — shrink the longest edge.
 * - audio: billed per second (duration is fixed), so the ladder only
 *   shrinks transfer size; it cannot shrink billed tokens.
 *
 * Attempts beyond the last rung reuse the last rung (the no-progress
 * check upstream then stops the loop).
 *
 * 日本語
 * モダリティごとのエスカレーション・ラダー: 設定済みの transport-guard ポリシーの引数に
 * 上書きマージする引数で、再試行 1 回ごとに 1 段（rung）進む。実測したサーバー課金に
 * 基づいている（モジュール冒頭の説明を参照）:
 *
 * - video: 約 4fps のサンプリング上限より下では fps が唯一効果のあるレバー（サンプリングした
 *   1 フレームあたり約 148 トークン、解像度正規化済み）なので、ラダーは fps を積極的に
 *   下げる。maxHeight は主にアップロードサイズを抑えるためのもの。
 * - image: 正規化された解像度で課金される — 最長辺を縮める。
 * - audio: 秒単位で課金される（再生時間は固定）ので、ラダーは転送サイズを縮めるだけで、
 *   課金トークンは減らせない。
 *
 * 最後の段を超えた試行は最後の段を再利用する（その場合、上流の「進展なし」チェックが
 * ループを止める）。
 */
const REACTIVE_LADDERS: Record<
  OmniModality,
  { toolName: string; steps: ReadonlyArray<Record<string, unknown>> }
> = {
  video: {
    toolName: ToolNames.OMNI_DOWNSCALE_VIDEO,
    steps: [
      { maxHeight: 480, fps: 2 },
      { maxHeight: 360, fps: 0.5 },
      { maxHeight: 360, fps: 0.25 },
    ],
  },
  image: {
    toolName: ToolNames.OMNI_DOWNSAMPLE_IMAGE,
    steps: [
      { maxDimension: 1024, quality: 70 },
      { maxDimension: 640, quality: 60 },
      { maxDimension: 448, quality: 50 },
    ],
  },
  audio: {
    toolName: ToolNames.OMNI_DOWNSAMPLE_AUDIO,
    steps: [
      { bitrateKbps: 32, sampleRateHz: 16000, channels: 1 },
      { bitrateKbps: 16, sampleRateHz: 16000, channels: 1 },
      { bitrateKbps: 12, sampleRateHz: 8000, channels: 1 },
    ],
  },
};

/** Per-model server input limits observed from real rejections this
 * session. Currently informational (logs/telemetry); a future guard can
 * consume it as a calibrated ceiling.
 * （このセッション中に実際の拒否から観測した、モデルごとのサーバー入力上限。現在は参考情報
 * （ログ/テレメトリ）のみ。将来の guard が較正済みの上限として利用できる。）
 * 【補足】モジュールスコープの Map なのでプロセス内で共有される（Java の static フィールド相当）。 */
const observedServerInputLimits = new Map<string, number>();

// 【補足】観測した上限を記録する。より小さい（厳しい）値が来たときだけ更新する。
export function recordObservedServerInputLimit(
  model: string,
  limitTokens: number,
): void {
  if (!Number.isFinite(limitTokens) || limitTokens <= 0) return;
  const prior = observedServerInputLimits.get(model);
  if (prior === undefined || limitTokens < prior) {
    observedServerInputLimits.set(model, limitTokens);
    debugLogger.info(
      `observed server input limit for ${model}: ${limitTokens} tokens`,
    );
  }
}

export function getObservedServerInputLimit(model: string): number | undefined {
  return observedServerInputLimits.get(model);
}

export function resetObservedServerInputLimitsForTests(): void {
  observedServerInputLimits.clear();
}

/** Outcome of one reactive degradation pass. （事後対応型の劣化パス 1 回分の結果） */
export interface OmniReactiveDegradeOutcome {
  /** fileData parts whose fileUri was swapped to a degraded derivative. （fileUri を劣化した派生物に差し替えた fileData パートの数） */
  replacedParts: number;
  /** Distinct source objects degraded and re-uploaded. （劣化させて再アップロードした、重複のない元オブジェクトの数） */
  degradedResources: number;
}

interface OssMediaRef {
  fileUri: string;
  mimeType: string;
  displayName: string;
}

/** Omni media can sit at the top level of a content's parts OR nested
 * inside a tool result's `functionResponse.parts` (the tool-result
 * funnel converts media in place there — see processToolResultOmniMedia).
 * Every helper below must see both levels, or nested deliveries would be
 * invisible to the reactive fallback and the retry loop would stall on
 * an unchanged request.
 * （omni メディアは content の parts のトップレベルにある場合と、ツール結果の
 * `functionResponse.parts` の中にネストしている場合がある（ツール結果の取り込み処理が
 * そこでメディアをその場で変換する — processToolResultOmniMedia を参照）。下のすべての
 * ヘルパーは両方の階層を見なければならない。さもないとネストした配信が事後フォールバックから
 * 見えず、リトライループが変化のないリクエストで行き詰まってしまう。）
 * 【補足】`function*` はジェネレータ関数。`yield` で 1 要素ずつ返し、`yield*` は別の
 * 反復可能オブジェクトの要素をそのまま委譲する。Java の Iterator を簡潔に書ける構文。 */
function* iterateParts(content: Content): Generator<Part> {
  for (const part of content.parts ?? []) {
    yield part;
    const nested = part.functionResponse?.parts;
    if (Array.isArray(nested)) {
      yield* nested as Part[];
    }
  }
}

/** Collect the distinct oss:// media deliveries present in `contents`. （`contents` 内にある oss:// メディア配信を重複なく集める。fileUri をキーに重複排除する） */
export function collectOssMediaRefs(contents: Content[]): OssMediaRef[] {
  const byUri = new Map<string, OssMediaRef>();
  for (const content of contents) {
    for (const part of iterateParts(content)) {
      const fileData = part.fileData;
      if (!fileData?.fileUri?.startsWith(OSS_URL_PREFIX)) continue;
      if (byUri.has(fileData.fileUri)) continue;
      byUri.set(fileData.fileUri, {
        fileUri: fileData.fileUri,
        mimeType: fileData.mimeType ?? '',
        displayName: fileData.displayName ?? path.basename(fileData.fileUri),
      });
    }
  }
  return [...byUri.values()];
}

/** Whether a retry-with-degradation is even applicable to this request. （このリクエストに「劣化させて再試行」がそもそも適用可能か） */
export function contentsHaveOssMedia(contents: Content[]): boolean {
  return contents.some((content) => {
    for (const part of iterateParts(content)) {
      if (part.fileData?.fileUri?.startsWith(OSS_URL_PREFIX)) return true;
    }
    return false;
  });
}

/** Locate the content-addressed object file for a hash (extension is not
 * recorded in the upload cache, so scan the two-level fanout dir).
 * （ハッシュに対応するコンテンツアドレス方式のオブジェクトファイルを探す（拡張子は
 * アップロードキャッシュに記録されていないので、2 階層のファンアウトディレクトリを走査する）。）
 * 【補足】.qwen/omni/objects/sha256/<ハッシュ先頭 2 文字>/<sha256><拡張子> という配置（storage.ts 参照）。 */
async function findObjectPath(
  store: OmniObjectStore,
  sha256: string,
): Promise<string | null> {
  const dir = path.join(store.getObjectsDir(), sha256.slice(0, 2));
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  const match = names.find((name) => name.startsWith(sha256));
  return match ? path.join(dir, match) : null;
}

/** Transport-guard policy for the modality with the ladder rung merged
 * in. Overrides only apply when the configured policy actually uses the
 * modality's default degradation tool — a custom guard tool keeps its own
 * arguments (re-running it unchanged is then caught as no-progress).
 * Exported for direct unit testing.
 * （ラダーの段をマージしたモダリティ用の transport-guard ポリシー。上書きは、設定された
 * ポリシーがそのモダリティの既定の劣化ツールを実際に使っている場合だけ適用される —
 * 独自の guard ツールは自分の引数を保持する（それを変更なしで再実行した場合は
 * 「進展なし」として検出される）。直接ユニットテストするためにエクスポートしている。）
 * 【補足】返すポリシーは when 条件なし・必ず実行・元メディアは omit（派生物で置換）・
 * 再処理なし・全成果物を配信、という「1 回だけ強制的に劣化させる」設定に固定される。
 * `{ ...base, ... }` はオブジェクトのスプレッドで、base を浅くコピーしつつ一部を上書きする。 */
export function buildLadderPolicy(
  base: NormalizedFixedPolicy,
  modality: OmniModality,
  attempt: number,
): NormalizedFixedPolicy {
  const ladder = REACTIVE_LADDERS[modality];
  const rung = ladder.steps[Math.min(attempt, ladder.steps.length - 1)];
  const args =
    base.toolName === ladder.toolName
      ? { ...base.arguments, ...rung }
      : base.arguments;
  return {
    ...base,
    id: `${base.id}.reactive-${attempt}`,
    when: undefined,
    onConditionUnavailable: 'run',
    arguments: args,
    maxRunsPerLineage: 1,
    output: {
      reprocessMedia: false,
      source: 'omit',
      artifacts: { '*': 'include' },
    },
    stage: 'transport_guard',
  };
}

/** One replacement produced by the degradation loop. （劣化ループが生成した置換 1 件） */
export interface OssMediaReplacement {
  fileUri: string;
  mimeType: string;
  disclosureText: string;
}

/**
 * In-place history swap: replace each fileData part whose fileUri is in
 * `replacements` with [disclosure text Part, degraded fileData Part].
 * Disclosure precedes the media Part — the ordering the provider
 * converters key on. Returns the number of parts swapped. Exported for
 * direct unit testing.
 *
 * 日本語
 * 履歴をその場で書き換える: fileUri が `replacements` に含まれる各 fileData パートを
 * [開示テキスト Part, 劣化した fileData Part] に置き換える。開示文はメディア Part の
 * 「前」に置く — プロバイダー変換器はこの順序を前提にしている。差し替えたパート数を返す。
 * 直接ユニットテストするためにエクスポートしている。
 */
export function applyOssMediaReplacements(
  contents: Content[],
  replacements: Map<string, OssMediaReplacement>,
): number {
  let replacedParts = 0;
  /** Swap matching fileData parts in one part list, returning the rebuilt
   * list or null when nothing matched.
   * （1 つのパートリスト内で一致する fileData パートを差し替え、再構築したリストを返す。
   * 何も一致しなければ null を返す。ネストした parts に対しては再帰的に呼ばれる。） */
  const swapInParts = (parts: Part[]): Part[] | null => {
    const nextParts: Part[] = [];
    let changed = false;
    for (const part of parts) {
      const uri = part.fileData?.fileUri;
      const replacement = uri ? replacements.get(uri) : undefined;
      if (replacement && part.fileData) {
        nextParts.push({ text: replacement.disclosureText });
        nextParts.push({
          fileData: {
            ...part.fileData,
            fileUri: replacement.fileUri,
            mimeType: replacement.mimeType,
          },
        });
        replacedParts++;
        changed = true;
        continue;
      }
      // Media nested in a tool result's functionResponse.parts (see
      // iterateParts) is swapped inside the SAME nested array — the
      // disclosure must land immediately before its media part (D8),
      // which hoisting to the top level would break.
      // ツール結果の functionResponse.parts 内にネストしたメディア（iterateParts を参照）は
      // 「同じ」ネスト配列の中で差し替える — 開示文はそのメディアパートの直前に置かれる
      // 必要があり（D8）、トップレベルへ引き上げるとそれが崩れるため。
      const nested = part.functionResponse?.parts;
      if (Array.isArray(nested)) {
        const swappedNested = swapInParts(nested as Part[]);
        if (swappedNested) {
          nextParts.push({
            ...part,
            functionResponse: {
              ...part.functionResponse,
              parts: swappedNested,
            },
          } as Part);
          changed = true;
          continue;
        }
      }
      nextParts.push(part);
    }
    return changed ? nextParts : null;
  };
  for (const content of contents) {
    if (!content.parts?.length) continue;
    const swapped = swapInParts(content.parts);
    if (swapped) content.parts = swapped;
  }
  return replacedParts;
}

/**
 * Degrade every oss:// media delivery found in `contents` one ladder rung
 * further and swap the parts in place (fileUri + mimeType + a fresh
 * disclosure Part inserted before the media, decision D8). `contents`
 * must be the live chat history: the swap must persist so follow-up
 * turns keep fitting under the server limit.
 *
 * Best-effort by contract: returns the outcome of whatever progressed;
 * a resource that cannot be reverse-mapped, re-derived, or re-uploaded
 * is skipped. `replacedParts === 0` tells the caller to stop retrying
 * and let the original server error propagate. Only abort errors throw.
 *
 * 日本語
 * `contents` 内で見つかったすべての oss:// メディア配信をラダー 1 段分さらに劣化させ、
 * パートをその場で差し替える（fileUri + mimeType + メディアの前に挿入する新しい開示 Part、
 * 設計判断 D8）。`contents` は生きているチャット履歴でなければならない: 後続のターンも
 * サーバー上限内に収まり続けるよう、差し替えを永続させる必要があるため。
 *
 * 契約上ベストエフォート: 進展した分の結果を返す。逆引き・再派生・再アップロードの
 * いずれかができないリソースはスキップする。`replacedParts === 0` は呼び出し元に
 * 「再試行をやめて元のサーバーエラーを伝播させよ」と伝える。例外を投げるのは中断エラーだけ。
 *
 * 【補足】処理の流れ（oss:// 参照ごと）:
 * 1. upload-cache で URL → sha256 を逆引き、objects/ から元ファイルを探す。
 * 2. 中身を判定してモダリティに合う transport-guard ポリシーを選び、ラダーの段を適用。
 * 3. runFixedPolicies() で劣化版を生成（変化が無ければスキップ）。
 * 4. 派生物の sha256 でキャッシュを引き、無ければストアに格納して DashScope に再アップロード。
 * 5. 旧 URL → 新 URL の置換表を作り、最後に applyOssMediaReplacements() で履歴を書き換える。
 */
export async function degradeOmniMediaAfterServerReject(
  config: Config,
  contents: Content[],
  attempt: number,
  options?: {
    signal?: AbortSignal;
    /** Server-reported input ceiling parsed from the rejection. （拒否エラーから解析した、サーバー申告の入力上限） */
    observedLimitTokens?: number;
  },
): Promise<OmniReactiveDegradeOutcome> {
  const none: OmniReactiveDegradeOutcome = {
    replacedParts: 0,
    degradedResources: 0,
  };
  const signal = options?.signal;
  if (!isOmniDeliveryActive(config)) return none;
  const processingConfig = config.getOmniProcessingConfig?.();
  if (!processingConfig) return none;
  const refs = collectOssMediaRefs(contents);
  if (refs.length === 0) return none;

  const inferenceModel = config.getModel();
  if (options?.observedLimitTokens !== undefined) {
    recordObservedServerInputLimit(inferenceModel, options.observedLimitTokens);
  }

  const uploadConfig = requireEffectiveOmniUploadConfig(config);
  const uploadModel = uploadConfig.model;
  const store = new OmniObjectStore(config.storage.getQwenDir());
  // Same scope fingerprint as the delivery pipeline: entries minted for
  // one (origin, apiKey) pair never serve another.
  // 配信パイプラインと同じスコープ指紋（fingerprint）: ある (オリジン, apiKey) の組で
  // 発行されたエントリを、別の組に対して使うことは決してない。
  // 【補足】API キーそのものを保存しないよう、ハッシュの先頭 16 文字だけをスコープ名に使う。
  const cacheScope = createHash('sha256')
    .update(`${uploadConfig.baseUrl}|${uploadConfig.apiKey}`)
    .digest('hex')
    .slice(0, 16);
  const uploadCache = new OmniUploadCache(
    store.getOmniRootDir(),
    config.getOmniUploadUrlTtlHours?.() ?? DEFAULT_UPLOAD_CACHE_TTL_HOURS,
    cacheScope,
  );
  // Media-memory collection (S5): the ladder re-derives from a stored
  // object whose memory identity — if any — is only reachable through
  // its content hash. Best-effort like everything else here: an absent
  // config, a missing binding, or a failed lookup simply skips memory.
  // メディアメモリの収集（S5）: ラダーは保存済みオブジェクトから再派生するが、その
  // メモリ上の識別情報（あれば）はコンテンツハッシュ経由でしか辿れない。ここでも他と同様
  // ベストエフォート: 設定が無い、バインディングが無い、検索失敗のいずれでも単にメモリを飛ばす。
  const memoryConfig = config.getOmniMemoryConfig?.();
  const memoryService = memoryConfig
    ? new MediaMemoryService(store.getOmniRootDir(), {
        maxInlineTextBytes: memoryConfig.collection.maxInlineTextBytes,
      })
    : undefined;

  // old fileUri → replacement delivery.
  // 旧 fileUri → 置換後の配信。
  const replacements = new Map<string, OssMediaReplacement>();

  for (const ref of refs) {
    if (signal?.aborted) break;
    try {
      const sha256 = await uploadCache.findSha256ByUrl(ref.fileUri);
      if (!sha256) {
        debugLogger.debug(
          `no upload-cache mapping for ${ref.fileUri}; skipping`,
        );
        continue;
      }
      const objectPath = await findObjectPath(store, sha256);
      if (!objectPath) {
        debugLogger.debug(
          `object ${sha256.slice(0, 12)}… not in store; skipping`,
        );
        continue;
      }
      const recognized = await recognizeMediaFile(objectPath, { signal });
      const basePolicy = processingConfig.transportGuardPolicies.find((p) =>
        p.mediaTypes.includes(recognized.modality),
      );
      if (!basePolicy) continue;
      const policy = buildLadderPolicy(
        basePolicy,
        recognized.modality,
        attempt,
      );
      const sourceBinding = memoryService
        ? await memoryService.findBindingBySha256(sha256)
        : undefined;
      const { deliveries } = await runFixedPolicies(
        config,
        {
          filePath: objectPath,
          recognized,
          displayName: ref.displayName,
          origin: 'user',
          sha256,
        },
        {
          store,
          policies: [policy],
          signal,
          limits: processingConfig.limits,
          memory:
            memoryService && sourceBinding
              ? { service: memoryService, sourceBinding }
              : undefined,
        },
      );
      const delivery = deliveries[0];
      // 【補足】派生物が無い、または元ファイルのまま（ツールが何も変えなかった）なら進展なし。
      if (!delivery || delivery.filePath === objectPath) {
        debugLogger.debug(
          `reactive rung ${attempt} made no progress on ${ref.displayName}`,
        );
        continue;
      }

      const derivedSha =
        delivery.sha256 ?? (await hashFileSha256(delivery.filePath, signal));
      let fileUri = await uploadCache.get(derivedSha, uploadModel);
      if (!fileUri) {
        const { objectPath: derivedPath } = await store.putFile(
          delivery.filePath,
          derivedSha,
          extensionForMime(delivery.recognized.detectedMimeType),
          signal,
        );
        const uploader = new DashScopeUploader({
          apiKey: uploadConfig.apiKey,
          baseUrl: uploadConfig.baseUrl,
        });
        fileUri = await uploader.uploadFile({
          filePath: derivedPath,
          model: uploadModel,
          mimeType: delivery.recognized.detectedMimeType,
          signal,
        });
        await uploadCache.put(derivedSha, uploadModel, fileUri);
      }
      if (fileUri === ref.fileUri) continue; // no progress （進展なし）

      // 【補足】開示文の中国語: 已进一步降质＝さらに品質を落とした、
      // 服务端输入超限，第 N 次降质重试＝サーバー入力上限超過、N 回目の劣化再試行。
      const disclosureText = formatDisclosureText(
        ref.displayName,
        `${delivery.disclosure ?? '已进一步降质'}（服务端输入超限，第 ${attempt + 1} 次降质重试）`,
      );
      replacements.set(ref.fileUri, {
        fileUri,
        mimeType: delivery.recognized.detectedMimeType,
        disclosureText,
      });
      debugLogger.info(
        `reactive degrade rung ${attempt}: ${ref.displayName} ` +
          `${sha256.slice(0, 12)}… → ${derivedSha.slice(0, 12)}… (${recognized.modality})`,
      );
    } catch (err) {
      // 【補足】中断だけは呼び出し元へ再スローし、それ以外の失敗はこのリソースをスキップする。
      if (signal?.aborted) throw err;
      debugLogger.warn(
        `reactive degrade failed for ${ref.displayName}; skipping`,
        err,
      );
    }
  }

  if (replacements.size === 0) return none;

  const replacedParts = applyOssMediaReplacements(contents, replacements);

  return { replacedParts, degradedResources: replacements.size };
}

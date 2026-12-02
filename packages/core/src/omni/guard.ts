/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni 配信の「転送ガード（transport guard）」。
// バイト数・再生時間・推定トークン数の 3 つの観点で、アップロード前に入力が上限を超えていないか検査し、
// 超えていれば OmniTransportGuardError を投げる（fail-closed: 黙って劣化させず失敗させる）。
// 主な呼び出し元: packages/core/src/omni/index.ts の認識直後のガード処理（assertWithin*）。
// effectiveMaxUploadFileBytes() は packages/core/src/omni/gc.ts（ストレージ GC の下限計算）でも使われる。
// 上限値は設定 omni.processing.transportGuard.* から Config 経由で読む。

import type { Config } from '../config/config.js';
import {
  estimateRawResourceTokens,
  type OmniTokenEstimate,
} from './estimation.js';
import type { RecognizedMedia } from './recognition.js';

/** Default per-file upload ceiling: 1 GiB (DashScope instant-upload cap). （ファイルあたりのアップロード上限の既定値: 1 GiB。DashScope の即時アップロード上限） */
export const DEFAULT_OMNI_MAX_UPLOAD_FILE_BYTES = 1024 * 1024 * 1024;

/** Thrown when a transport guard rejects an input. Fail closed: callers
 * surface the message; there is no silent degradation. Messages must stay
 * free of absolute paths (they can reach model-visible content). */
// 転送ガードが入力を拒否したときに投げられる。fail-closed であり、呼び出し側はメッセージを
// 表に出す。黙って劣化処理することはない。メッセージには絶対パスを含めてはならない
// （モデルから見える内容に到達しうるため）。
// 【補足】Error を継承した独自例外。Java の `extends RuntimeException` に相当し、
// 呼び出し側は `err instanceof OmniTransportGuardError` で判別する（index.ts / tool-result-media.ts）。
export class OmniTransportGuardError extends Error {
  /**
   * Session handle for the SOURCE, when delivery had already bound one
   * before the guard's verdict (memory design M §5.2). A rejection is the
   * case where recall matters most — the model never sees the media, so
   * this handle is its only remaining route to the content — and every
   * throw site sits downstream of the bind, so dropping it would strand
   * the resource for the rest of the session.
   *
   * 日本語
   * ガードの判定より前に配信処理がすでにセッションハンドルを紐付けていた場合の、
   * 元リソース（SOURCE）のセッションハンドル（メモリ設計 M §5.2）。拒否されたケースこそ
   * 想起（recall）が最も重要になる。モデルはメディアを一切見られないので、このハンドルが
   * 内容にたどり着く唯一の経路になるからだ。そして throw する箇所はすべて紐付けの下流にあるため、
   * これを捨てるとセッションの残りの間そのリソースが宙に浮いてしまう。
   */
  sessionResourceId?: string;

  // 【補足】options.cause は ES2022 の Error cause（原因となった例外の連鎖）。Java の
  // `new Exception(msg, cause)` に相当する。name を設定しておくとスタックトレース等で識別しやすい。
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OmniTransportGuardError';
  }
}

/** Resolve the effective byte ceiling (undefined/<=0 config → default). （実効的なバイト上限を求める。設定が未定義または 0 以下なら既定値） */
export function effectiveMaxUploadFileBytes(config: Config): number {
  const configured = config.getOmniMaxUploadFileBytes?.();
  return configured !== undefined && configured > 0
    ? configured
    : DEFAULT_OMNI_MAX_UPLOAD_FILE_BYTES;
}

/**
 * Byte-dimension guard. Runs on a cheap stat BEFORE any hashing/probing.
 *
 * 日本語
 * バイト数の観点のガード。ハッシュ計算やプローブ（ffprobe 等）より前に、安価な stat の結果で実行する。
 * 【補足】displayName はエラーメッセージ用の表示名（絶対パスを含めない）。
 */
export function assertWithinByteLimit(
  config: Config,
  sizeBytes: number,
  displayName: string,
): void {
  const maxBytes = effectiveMaxUploadFileBytes(config);
  if (sizeBytes > maxBytes) {
    throw new OmniTransportGuardError(
      `${displayName} exceeds the omni upload limit: ${sizeBytes} bytes > ` +
        `${maxBytes} bytes (omni.processing.transportGuard.maxUploadFileBytes). ` +
        `Reduce the file size before retrying.`,
    );
  }
}

/**
 * Duration-dimension guard. Runs alongside the token check (both need
 * probe metadata) and BEFORE store/upload.
 *
 * Byte and token limits alone cannot express the provider's duration cap,
 * and that gap is not theoretical: a 98-minute film downscaled to 474 MB
 * clears a 1 GB byte limit, gets uploaded, and is then rejected by the API
 * for being too long. The guard reported success, the creator got an
 * opaque 400, and a full transcode was paid for nothing. Duration is a
 * transport limit like any other, so it belongs here — where exceeding it
 * turns into an honest omission that names duration as the reason.
 *
 * Threshold semantics mirror the token guard
 * (`omni.processing.transportGuard.maxDurationSeconds`): unset / 0 /
 * negative disables it; a missing duration never rejects (metadata is
 * never guessed).
 *
 * 日本語
 * 再生時間の観点のガード。トークンチェックと並んで実行され（どちらもプローブのメタデータが必要）、
 * 保存・アップロードより前に実行される。
 *
 * バイト数とトークン数の上限だけでは、プロバイダーの再生時間上限を表現できない。そしてこの穴は
 * 理論上のものではない。98 分の映画を 474 MB に縮小すると 1 GB のバイト上限を通過してアップロード
 * されるが、その後 API に「長すぎる」として拒否される。ガードは成功を報告し、利用者は意味の
 * 分からない 400 を受け取り、フルのトランスコード費用が無駄になった。再生時間も他と同じ転送上限
 * なのでここに置く。ここで超過すれば、理由として再生時間を明示した正直な「省略」になる。
 *
 * しきい値の意味はトークンガードと同じ
 * （`omni.processing.transportGuard.maxDurationSeconds`）: 未設定 / 0 / 負数なら無効。
 * 再生時間が不明な場合は決して拒否しない（メタデータは推測しない）。
 */
export function assertWithinDurationLimit(
  config: Config,
  media: RecognizedMedia,
  displayName: string,
): void {
  const maxSeconds = config.getOmniMaxDurationSeconds?.();
  if (maxSeconds === undefined || maxSeconds <= 0) return;
  const durationMs = media.metadata.durationMs;
  if (durationMs === undefined || !Number.isFinite(durationMs)) return;
  const seconds = durationMs / 1000;
  if (seconds > maxSeconds) {
    throw new OmniTransportGuardError(
      `${displayName} exceeds the omni duration limit: ` +
        `${Math.round(seconds)}s > ${maxSeconds}s ` +
        `(omni.processing.transportGuard.maxDurationSeconds). ` +
        `Clip a shorter span — downscaling cannot bring a long file ` +
        `within a duration limit.`,
    );
  }
}

/**
 * Token-dimension guard. Runs AFTER recognition (needs probe metadata) and
 * BEFORE store/upload, so an oversized input costs one probe — not a copy
 * and a multi-minute upload.
 *
 * Threshold semantics (`omni.processing.transportGuard.maxEstimatedTokens`):
 * - unset / 0 / negative → guard disabled (the estimation formula is still
 *   pending confirmation with the model provider; estimates are attached
 *   for observability but must not reject until a threshold is set);
 * - positive → hard fail-closed limit against the versioned estimator.
 *
 * An `unavailable` estimate never rejects — per design, missing metadata
 * must not be guessed, and the transport guard only acts on real numbers.
 *
 * 日本語
 * トークン数の観点のガード。認識（プローブのメタデータが必要）の後、保存・アップロードの前に実行する。
 * そのため上限超過の入力でかかるコストはプローブ 1 回だけで済み、コピーや数分かかるアップロードは発生しない。
 *
 * しきい値の意味（`omni.processing.transportGuard.maxEstimatedTokens`）:
 * - 未設定 / 0 / 負数 → ガード無効（見積もり式はまだモデル提供元との確認待ちのため、
 *   見積もり値は観測目的で添付するが、しきい値が設定されるまでは拒否に使ってはならない）。
 * - 正の値 → バージョン付き見積もり器に対する、fail-closed のハードな上限。
 *
 * `unavailable` の見積もりは決して拒否しない。設計上、欠けたメタデータを推測してはならず、
 * 転送ガードは実際の数値に対してのみ動作する。
 * 【補足】戻り値の見積もりは index.ts で認識結果に添付され、後続の観測・ポリシー判断に使われる。
 */
export function assertWithinTokenLimit(
  config: Config,
  media: RecognizedMedia,
  displayName: string,
): OmniTokenEstimate {
  const estimate = estimateRawResourceTokens(media);
  const maxTokens = config.getOmniMaxEstimatedTokens?.();
  if (maxTokens === undefined || maxTokens <= 0) return estimate;
  if (estimate.status !== 'ok') return estimate;
  if (estimate.estimatedTokenCount > maxTokens) {
    throw new OmniTransportGuardError(
      `${displayName} exceeds the omni estimated-token limit: ` +
        `~${estimate.estimatedTokenCount} tokens (${estimate.method}) > ` +
        `${maxTokens} (omni.processing.transportGuard.maxEstimatedTokens). ` +
        `Reduce duration/resolution or raise the limit.`,
    );
  }
  return estimate;
}

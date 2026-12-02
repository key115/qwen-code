/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni（マルチモーダル）配信パイプラインの中核であり、omni サブパッケージの
// 公開エントリー（バレル）でもある。中心となる processMediaForOmniDelivery() は、ローカルのメディア
// ファイルを「認識 → 固定ポリシー（劣化）→ 転送ガード → ハッシュ → オブジェクトストアへ昇格 →
// DashScope へアップロード」と処理し、モデルに渡す oss:// URL と開示テキスト等を返す。
// 主な呼び出し元:
//   - packages/core/src/utils/fileUtils.ts（read_file 等のファイル読み込み。readMediaViaOmniDelivery 経由）
//   - packages/core/src/omni/tool-result-media.ts（ツール結果に含まれるメディアの配信）
//   - packages/cli/src/ui/hooks/atCommandProcessor.ts（@ファイル / @URL 参照の配信）
// その他、開示 Part の組み立てヘルパー（buildAdditionalMediaParts / buildTranscriptParts）、
// パス除去（sanitizeErrorMessage）、メディアメモリへの記録、セッション初期化（起動時回復・GC）を含む。

import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { Config } from '../config/config.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { captureFixedPolicyHookStopReporter } from './policy/fixed-policy-hook-stop.js';
import { isAbortError } from '../utils/errors.js';
import { isFfmpegAvailable, isFfprobeAvailable } from './ffmpeg.js';
import {
  estimateRawResourceTokens,
  type OmniTokenEstimate,
} from './estimation.js';
import {
  assertWithinByteLimit,
  assertWithinDurationLimit,
  assertWithinTokenLimit,
  effectiveMaxUploadFileBytes,
  OmniTransportGuardError,
} from './guard.js';
import {
  extensionForMime,
  hashFileSha256,
  recognizeMediaFile,
  type OmniModality,
  type RecognizedMedia,
} from './recognition.js';
import { OmniObjectStore } from './storage.js';
import { DashScopeUploader } from './upload.js';
import { requireEffectiveOmniUploadConfig } from './upload-config.js';
import {
  OmniUploadCache,
  DEFAULT_UPLOAD_CACHE_TTL_HOURS,
} from './upload-cache.js';
import { runStartupRecoveryOnce } from './recovery.js';
import { effectiveOmniStorageMaxTotalBytes, runOmniGcOnce } from './gc.js';
import { OmniDegradationCache } from './policy/degradation-cache.js';
import {
  formatDisclosureText,
  formatOmissionText,
  formatResourceHandleText,
  formatTranscriptText,
  harnessPathAnnotationPart,
} from './disclosure.js';
import {
  runFixedPolicies,
  type PolicyDeliveryResource,
  type PolicyFileDelivery,
} from './policy/orchestrator.js';
import { buildSessionConditionNamespace } from './policy/session-context.js';
import type { OmniProcessingConfigView } from './policy/types.js';
import {
  MediaMemoryService,
  MEDIA_DETECTOR_VERSION,
  type MediaMemoryBinding,
  type MediaResourceRegistry,
  type OmniMediaRegistryView,
  type OmniMemoryConfigView,
} from '../services/media-memory/index.js';

export {
  assertOmniRuntimeDependencies,
  isFfmpegAvailable,
  isFfprobeAvailable,
  resetFfmpegCachesForTests,
} from './ffmpeg.js';
export { OmniObjectStore } from './storage.js';
export { DashScopeUploader, OSS_URL_PREFIX } from './upload.js';
export {
  recognizeMediaFile,
  sniffMediaType,
  sniffFileModality,
  sniffVideoMimeType,
  hashFileSha256,
  type OmniModality,
  type RecognizedMedia,
} from './recognition.js';
export {
  estimateRawResourceTokens,
  type OmniTokenEstimate,
} from './estimation.js';
export {
  OmniTransportGuardError,
  DEFAULT_OMNI_MAX_UPLOAD_FILE_BYTES,
  assertWithinDurationLimit,
} from './guard.js';
export {
  downloadMediaUrl,
  parseHttpUrlRef,
  OmniDownloadError,
  type DownloadedMedia,
} from './download.js';
// Circular-safe (both modules only bind functions): lets the ./omni
// subpath entry serve the tool-result funnel without the big barrel.
// 循環 import しても安全（どちらのモジュールも関数を束縛するだけ）: ./omni サブパスのエントリーが、
// 大きなバレルを経由せずにツール結果の取り込み口（funnel）を提供できるようにする。
export { processToolResultOmniMedia } from './tool-result-media.js';
export {
  OmniUploadCache,
  DEFAULT_UPLOAD_CACHE_TTL_HOURS,
} from './upload-cache.js';
export {
  runStartupRecoveryOnce,
  resetRecoveryLatchForTests,
} from './recovery.js';
export { resetCredentialCacheForTests } from './upload.js';
export {
  OMNI_DISCLOSURE_TEXT_PREFIX,
  OMNI_OMISSION_TEXT_PREFIX,
  OMNI_TRANSCRIPT_TEXT_PREFIX,
  formatDisclosureText,
  formatOmissionText,
  formatResourceHandleText,
  formatTranscriptText,
  isDisclosureText,
} from './disclosure.js';
export {
  runFixedPolicies,
  OmniPolicyExecutionError,
  type PolicyDeliveryResource,
  type PolicyFileDelivery,
  type PolicyRunRecord,
} from './policy/orchestrator.js';
export type {
  FixedPolicyOrigin,
  NormalizedFixedPolicy,
  NormalizedOmniProcessingConfig,
} from './policy/types.js';

const debugLogger = createDebugLogger('omni');

/**
 * Scrub absolute path segments out of an error message, keeping the
 * basename — fs errors embed full paths (`ENOENT: … stat '/Users/x/…'`)
 * and several wraps below flow into model-visible llmContent, which must
 * never carry real paths.
 *
 * `knownPaths` are replaced before the pattern pass, twice: verbatim
 * (split/join) first, which is immune to path shapes a regex cannot
 * enumerate (CJK segments, `~`-prefixed or special-character basenames),
 * then with `/` and `\` interchangeable, because the filesystem reports a
 * path the way it resolved it, not the way the caller spelled it — on
 * Windows `/Users/a/…` comes back `C:\Users\a\…`. The pattern pass then
 * catches other embedded paths (e.g. the object-store destination) with
 * separator-based — not ASCII-word-based — segment classes, so non-ASCII
 * segments still match.
 *
 * 日本語
 * エラーメッセージから絶対パスの部分を取り除き、ベース名だけを残す — fs のエラーには完全なパスが
 * 埋め込まれ（`ENOENT: … stat '/Users/x/…'`）、下のいくつかのラップはモデルに見える llmContent へ
 * 流れるが、そこに本物のパスを含めてはならない。
 *
 * `knownPaths` はパターン処理の前に 2 回置換する: まずそのまま（split/join）置換する。これは正規表現では
 * 列挙しきれないパスの形（CJK のセグメント、`~` で始まる名前や特殊文字を含むベース名）にも強い。
 * 次に `/` と `\` を相互に置き換え可能として置換する。ファイルシステムは呼び出し側の綴りではなく、
 * 自分が解決したとおりにパスを報告するからだ — Windows では `/Users/a/…` が `C:\Users\a\…` として返る。
 * 最後にパターン処理が、他に埋め込まれたパス（例: オブジェクトストアの保存先）を、ASCII の単語ではなく
 * 区切り文字に基づくセグメントのクラスで捕まえるので、非 ASCII のセグメントもマッチする。
 */
// Exported for direct unit testing of the path shapes (visible only via the
// module namespace; not re-exported from any barrel).
// パスの形を直接単体テストするために export している（モジュール名前空間経由でのみ見え、
// どのバレルからも再 export していない）。
export function sanitizeErrorMessage(
  err: unknown,
  knownPaths: string[] = [],
): string {
  let msg = err instanceof Error ? err.message : String(err);
  for (const known of knownPaths) {
    if (!known) continue;
    msg = msg.split(known).join(path.basename(known));
    // Replace the whole known path again with `/` and `\` interchangeable,
    // keeping its basename: a parent segment holding a space or a quote
    // defeats the pattern pass below, and the verbatim pass above holds the
    // spelling the caller passed, not the one the filesystem reported.
    // Anchored to the whole path rather than to its directories: a sibling of
    // the known file shares those directories, so stripping them would take
    // the separator the pattern pass anchors on and leave its leading
    // directory in the message. The pattern pass collapses that sibling.
    // 既知パス全体を、`/` と `\` を相互に置き換え可能としてもう一度置換し、ベース名を残す: 空白や引用符を
    // 含む親セグメントは下のパターン処理をすり抜け、上のそのままの置換は、ファイルシステムが報告した
    // 綴りではなく呼び出し側が渡した綴りを保持しているからだ。ディレクトリ単位ではなくパス全体に
    // アンカーする: 既知ファイルの兄弟も同じディレクトリを共有するので、ディレクトリを取り除くと
    // パターン処理がアンカーにする区切り文字まで消えて、先頭のディレクトリがメッセージに残ってしまう。
    // その兄弟はパターン処理がまとめて縮める。
    const segments = known.split(/[\\/]+/).filter(Boolean);
    // A leading drive is covered by the pattern's own optional prefix, and
    // `[\\/]*` absorbs the separator run of the echo (`C:\…`, `\…`, or a
    // drive-less form) without requiring one.
    // 先頭のドライブはパターン自身の省略可能な接頭辞でカバーされ、`[\\/]*` がエコーされた区切り文字の
    // 連続（`C:\…`、`\…`、またはドライブなしの形）を、必須にすることなく吸収する。
    if (/^[A-Za-z]:$/.test(segments[0] ?? '')) segments.shift();
    // Without a directory to anchor on (a bare basename, or a root) there is
    // nothing the verbatim pass has not already replaced.
    // アンカーにするディレクトリが無い場合（ベース名だけ、またはルート）は、そのままの置換で
    // まだ置換していないものは何も無い。
    // 【補足】各セグメントを正規表現用にエスケープし、区切り文字部分を `[\\/]+` で連結して動的に
    // RegExp を組み立てている。
    if (segments.length >= 2) {
      const spelled = segments
        .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[\\\\/]+');
      msg = msg.replace(
        new RegExp(`(?:[A-Za-z]:)?[\\\\/]*${spelled}`, 'g'),
        () => path.basename(known),
      );
    }
  }
  return (
    msg
      // POSIX: two or more segments then a basename → keep the basename.
      // POSIX: 2 つ以上のセグメントの後にベース名 → ベース名だけを残す。
      .replace(/(?:\/[^/\s'"]+)+\/([^/\s'"]+)/g, '$1')
      // Windows: optional drive letter, backslash segments.
      // Windows: 省略可能なドライブ文字と、バックスラッシュ区切りのセグメント。
      .replace(/(?:[A-Za-z]:)?(?:\\[^\\\s'"]+)+\\([^\\\s'"]+)/g, '$1')
  );
}

/** Result of the omni media delivery pipeline. （omni メディア配信パイプラインの結果） */
// 【補足】呼び出し側（fileUtils 等）はこれを元に、[開示テキスト?, fileData(oss URL), 追加メディア…,
// 書き起こし…] の Part 列を組み立ててモデルに渡す。
export interface OmniMediaDelivery {
  /** `oss://…` URL to place in fileData.fileUri. （fileData.fileUri に入れる `oss://…` の URL） */
  fileUri: string;
  /** Authoritative (sniffed) MIME type for the Part. （Part 用の信頼できる（中身から判定した）MIME タイプ） */
  mimeType: string;
  /** Content hash — identity of the stored object. （内容のハッシュ — 保存オブジェクトの識別子） */
  sha256: string;
  /** Recognition output, for logs/display. （認識結果。ログ・表示用） */
  recognized: RecognizedMedia;
  /** Raw-resource token estimate (attached even when the guard is off). （生リソースのトークン見積もり。ガードが無効でも添付される） */
  tokenEstimate: OmniTokenEstimate;
  /** Whether the content was already known to the system — object-store
   * dedup on the miss path, always true on an upload-cache hit. */
  // 内容がシステムにとって既知だったかどうか — キャッシュミス経路ではオブジェクトストアの重複排除の
  // 結果、アップロードキャッシュのヒット時は常に true。
  deduped: boolean;
  /** True when the oss URL came from the persistent upload cache (no
   * network transfer happened for this delivery). */
  // oss の URL が永続アップロードキャッシュから来た場合に true（この配信ではネットワーク転送は発生していない）。
  uploadCacheHit: boolean;
  /** Disclosure text that must accompany the media Part (present iff the
   * delivered content is a lossy policy derivative). */
  // メディア Part に必ず添えなければならない開示テキスト（配信内容が情報の失われるポリシー派生物の
  // ときに限り存在する）。
  disclosure?: string;
  /** True when a fixed policy replaced the source with a lossy
   * derivative. */
  // 固定ポリシーがソースを情報の失われる派生物に置き換えた場合に true。
  degraded?: boolean;
  /** Present when the transport guard could not bring the resource within
   * limits even after the transport-guard policies ran: the media was NOT
   * uploaded (`fileUri` is empty) and callers must materialize an
   * explicit-omission text Part in its place (policy design §10.2). */
  // 転送ガードのポリシーを実行した後でも、転送ガードがリソースを上限内に収められなかった場合に存在する:
  // メディアはアップロードされておらず（`fileUri` は空）、呼び出し側はその代わりに明示的な省略通知の
  // テキスト Part を作らなければならない（ポリシー設計 §10.2）。
  omission?: { reason: string };
  /** Transcript-protocol text deliverables (upstream P §6.2): file
   * artifacts (`kind:'file'`, `metadata.omniRole:'transcript'`) produced
   * by fixed policies and selected for delivery. They travel as text Parts
   * after the media Part — or stand alone when the policies omitted the
   * media entirely (`fileUri` is empty and `omission` is absent). */
  // 書き起こしプロトコルのテキスト成果物（上流 P §6.2）: 固定ポリシーが生成し、配信用に選ばれた
  // ファイル成果物（`kind:'file'`、`metadata.omniRole:'transcript'`）。メディア Part の後にテキスト Part
  // として続く — またはポリシーがメディアを完全に省いた場合（`fileUri` が空で `omission` も無い）は単独で配信される。
  transcripts?: Array<{ text: string; disclosure?: string }>;
  /** Media deliverables beyond the primary one — present when a
   * multi-output fixed policy (e.g. `omni_extract_keyframes`) produced
   * more than one media derivative for this source (#8187 多产物投递).
   * Each entry was uploaded through the same store/upload pipeline as
   * the primary; an entry that violated the transport limits carries
   * `omission` instead of a usable `fileUri` (policy design §10.2 —
   * additional derivatives are already policy products, so a violating
   * one is withheld rather than re-derived). Callers materialize each
   * entry as [disclosure?, fileData] (or the omission notice) after the
   * primary media Part and before any transcripts. */
  // 主たるもの以外のメディア成果物 — 複数出力の固定ポリシー（例: `omni_extract_keyframes`）がこの
  // ソースに対して 2 つ以上のメディア派生物を生成した場合に存在する（#8187 多产物投递 = 複数成果物の配信）。
  // 各エントリは主たるものと同じ保存／アップロードのパイプラインでアップロードされている。転送上限に
  // 違反したエントリは、使える `fileUri` の代わりに `omission` を持つ（ポリシー設計 §10.2 — 追加の派生物は
  // すでにポリシーの産物なので、違反したものは作り直さずに送らない）。呼び出し側は各エントリを、主たる
  // メディア Part の後かつ書き起こしの前に、[開示?, fileData]（または省略通知）として具体化する。
  additionalMedia?: OmniAdditionalMediaDelivery[];
  /** Opaque session handle for the SOURCE media (M §5.2), present iff
   * media memory recorded it. Consumers disclose a reference next to the
   * delivered content so the model can name the resource in recall requests:
   * the handle for path-less media (which stands in for a path the model
   * cannot see), or — for a model-visible local file — its absolute path,
   * which recall reverses back to this handle (see `formatResourcePathText`). */
  // ソースメディアの不透明なセッションハンドル（M §5.2）。メディアメモリが記録した場合に限り存在する。
  // 利用側は配信内容の隣に参照を開示し、モデルが想起の要求でリソースを指名できるようにする: パスを
  // 持たないメディアにはハンドル（モデルが見られないパスの代わり）を、モデルから見えるローカルファイル
  // にはその絶対パスを示す。想起はそのパスをこのハンドルへ逆引きする（`formatResourcePathText` を参照）。
  resourceId?: string;
}

/** One extra media deliverable of a multi-output fixed policy. （複数出力の固定ポリシーによる追加メディア成果物 1 件） */
export interface OmniAdditionalMediaDelivery {
  /** `oss://…` URL; empty iff `omission` is present. （`oss://…` の URL。`omission` があるときに限り空） */
  fileUri: string;
  mimeType: string;
  sha256: string;
  /** Disclosure text that must immediately precede this media Part. （このメディア Part の直前に置かなければならない開示テキスト） */
  disclosure?: string;
  /** Present when the transport limits rejected this deliverable: it was
   * NOT uploaded and an explicit-omission text Part stands in its place. */
  // 転送上限がこの成果物を拒否した場合に存在する: アップロードされておらず、明示的な省略通知の
  // テキスト Part がその代わりになる。
  omission?: { reason: string };
}

/** A Part materialized from an additional media deliverable. （追加メディア成果物から具体化した Part） */
export type OmniAdditionalMediaPart =
  | { text: string }
  | { fileData: { fileUri: string; mimeType: string; displayName: string } };

/**
 * Materialize `additionalMedia` as Parts — shared by every delivery
 * consumer (fileUtils read results, tool-result funnels, the @url funnel)
 * so the multi-output contract has a single shape: per extra
 * [disclosure?, fileData] (or [disclosure?, omission text]), placed after
 * the primary media Part (or its omission/transcript stand-in) and before
 * any transcript Parts. D8 adjacency applies to each pair independently.
 *
 * 日本語
 * `additionalMedia` を Part として具体化する — すべての配信の利用側（fileUtils の読み込み結果、ツール
 * 結果の取り込み口、@url の取り込み口）で共有するので、複数出力の契約は 1 つの形になる: 追加分ごとに
 * [開示?, fileData]（または [開示?, 省略テキスト]）を、主たるメディア Part（またはその省略／書き起こしの
 * 代替）の後かつ書き起こし Part の前に置く。D8 の隣接ルールは各ペアに独立に適用される。
 */
export function buildAdditionalMediaParts(
  displayName: string,
  additionalMedia: OmniAdditionalMediaDelivery[] | undefined,
): OmniAdditionalMediaPart[] {
  const parts: OmniAdditionalMediaPart[] = [];
  for (const extra of additionalMedia ?? []) {
    if (extra.disclosure) {
      parts.push({ text: formatDisclosureText(displayName, extra.disclosure) });
    }
    if (extra.omission) {
      parts.push({
        text: formatOmissionText(displayName, extra.omission.reason),
      });
    } else {
      parts.push({
        fileData: {
          fileUri: extra.fileUri,
          mimeType: extra.mimeType,
          displayName,
        },
      });
    }
  }
  return parts;
}

/**
 * Materialize transcript deliverables (§6.2) as text Parts — shared by
 * every delivery consumer: each transcript follows its media Part (or the
 * omission notice), preceded by its own disclosure (same D8 adjacency
 * contract as media disclosures).
 *
 * 日本語
 * 書き起こし成果物（§6.2）をテキスト Part として具体化する — すべての配信の利用側で共有する: 各書き起こしは
 * そのメディア Part（または省略通知）の後に続き、その前に自身の開示を置く（メディアの開示と同じ D8 の
 * 隣接の契約）。
 */
export function buildTranscriptParts(
  displayName: string,
  transcripts: Array<{ text: string; disclosure?: string }> | undefined,
): Array<{ text: string }> {
  const parts: Array<{ text: string }> = [];
  for (const t of transcripts ?? []) {
    if (t.disclosure) {
      parts.push({ text: formatDisclosureText(displayName, t.disclosure) });
    }
    parts.push({ text: formatTranscriptText(displayName, t.text) });
  }
  return parts;
}

/** Thrown for omni pipeline failures. The pipeline fails closed: callers
 * surface the message instead of silently falling back to inline base64.
 * Messages must not contain absolute paths or raw upstream response
 * bodies — they can reach model-visible content. */
// omni パイプラインの失敗時に投げられる。パイプラインは fail closed: 呼び出し側は黙ってインライン base64 に
// フォールバックするのではなく、メッセージを表に出す。メッセージには絶対パスや上流の生のレスポンス本文を
// 含めてはならない — モデルに見える内容に到達しうるため。
export class OmniDeliveryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OmniDeliveryError';
  }
}

export { isOmniDeliveryActive } from './delivery-gate.js';

/** Non-throwing transport-limit check: runs both guard dimensions and
 * reports the first violation as a message instead of an exception, so
 * the Stage B guard loop can react (run guard policies / omit) while
 * configs without a processing config keep the fail-closed throw. */
// 例外を投げない転送上限チェック: ガードの各観点を実行し、最初の違反を例外ではなくメッセージとして
// 報告する。これにより Stage B のガードループが反応でき（ガードポリシーを実行する／省略する）、
// 処理設定を持たない構成では fail closed の throw が維持される。
// 【補足】OmniTransportGuardError だけを catch して violation に変換し、それ以外の例外は再 throw する。
function evaluateTransportLimits(
  config: Config,
  recognized: RecognizedMedia,
  displayName: string,
): { estimate: OmniTokenEstimate; violation?: string } {
  try {
    assertWithinByteLimit(config, recognized.sizeBytes, displayName);
    // Duration is a transport limit too: downscaling can bring a long
    // file under the byte ceiling but never under a duration cap, so the
    // guard must reject it here instead of letting the provider do it.
    // 再生時間も転送上限の 1 つ: 縮小すれば長いファイルをバイト上限以下にできても、再生時間の上限以下には
    // 決してできないので、プロバイダーに拒否させるのではなくガードがここで拒否しなければならない。
    assertWithinDurationLimit(config, recognized, displayName);
    return {
      estimate: assertWithinTokenLimit(config, recognized, displayName),
    };
  } catch (err) {
    if (err instanceof OmniTransportGuardError) {
      return {
        estimate: estimateRawResourceTokens(recognized),
        violation: err.message,
      };
    }
    throw err;
  }
}

/**
 * Omni pipeline: recognize → fixed policies (degradation) → transport
 * guard → hash → promote into the content-addressed store → upload via the
 * DashScope temporary channel → return the oss:// URL plus the token
 * estimate.
 *
 * The default pipeline never SILENTLY alters content: any degradation is
 * performed by configured fixed policies through real media-policy tools,
 * and every lossy derivative carries a mandatory disclosure (decision D8)
 * that reaches the model next to the media Part. The transport guard runs
 * AFTER the policies (decision D1) so it judges what is actually delivered
 * — an oversized original that a policy shrank must pass, and a policy
 * failure leaves the guard as the backstop. Successful uploads are
 * remembered in the persistent upload cache
 * (`.qwen/omni/upload-cache.json`, keyed by sha256 + model + endpoint
 * scope) for the oss URL validity window, so a re-read of unchanged
 * content skips both the store copy and the network transfer. Throws
 * OmniDeliveryError / OmniTransportGuardError on failure; user aborts
 * propagate untouched.
 *
 * 日本語
 * omni パイプライン: 認識 → 固定ポリシー（劣化）→ 転送ガード → ハッシュ → コンテンツアドレス型ストアへ
 * 昇格 → DashScope の一時チャネル経由でアップロード → oss:// の URL とトークン見積もりを返す。
 *
 * 既定のパイプラインは決して「黙って」内容を変えない: 劣化はすべて、設定された固定ポリシーが本物の
 * メディアポリシーツールを通じて行い、情報の失われる派生物にはすべて必須の開示（決定 D8）が付き、
 * メディア Part の隣でモデルに届く。転送ガードはポリシーの「後で」実行される（決定 D1）ので、実際に
 * 配信されるものを判定する — ポリシーが縮小した大きすぎる元ファイルは通過しなければならず、ポリシーが
 * 失敗した場合はガードが最後の防波堤として残る。成功したアップロードは、oss の URL の有効期間中、
 * 永続アップロードキャッシュ（`.qwen/omni/upload-cache.json`、キーは sha256 + モデル + エンドポイント範囲）に
 * 記憶されるので、変わっていない内容を読み直すときはストアへのコピーもネットワーク転送も省略される。
 * 失敗時は OmniDeliveryError / OmniTransportGuardError を投げる。ユーザーによる中断はそのまま伝播する。
 */
export async function processMediaForOmniDelivery(
  filePath: string,
  config: Config,
  options?: {
    expectedModality?: OmniModality;
    signal?: AbortSignal;
    /**
     * Name used for the file in guard/error messages. Defaults to the
     * file's basename — callers whose input is not a user-visible path
     * (the URL funnel stages downloads under opaque temp names) pass the
     * user-recognizable name instead.
     *
     * 日本語
     * ガード／エラーメッセージで使うファイル名。既定はファイルのベース名 — 入力がユーザーに見える
     * パスではない呼び出し側（URL の取り込み口は、ダウンロードを不透明な一時名で一時保存する）は、
     * 代わりにユーザーが認識できる名前を渡す。
     */
    displayName?: string;
    /** Provenance for fixed-policy origin matching. Defaults to 'user';
     * the tool-result funnel passes 'tool'. */
    // 固定ポリシーの origin（出自）マッチング用の来歴。既定は 'user'。ツール結果の取り込み口は 'tool' を渡す。
    origin?: 'user' | 'tool';
    /** Only tool reads and tool results can end an owning tool batch. （所属するツールバッチを終了させられるのは、ツールによる読み込みとツール結果だけ） */
    onHookStop?: (reason: string) => boolean;
    /**
     * The URL this media was downloaded from. Set by the URL funnel, whose
     * `filePath` is a staging download it deletes in its `finally` THIS
     * turn — so, exactly like tool-result media, its memory identity must
     * anchor to the content-addressed object store, never to the staging
     * path. The URL itself is recorded as the version's source locator.
     *
     * 日本語
     * このメディアのダウンロード元の URL。URL の取り込み口が設定する。その `filePath` は「このターンの」
     * `finally` で削除される一時ダウンロードなので、ツール結果のメディアとまったく同様に、メモリ上の
     * 識別情報は一時パスではなくコンテンツアドレス型のオブジェクトストアに固定しなければならない。
     * URL そのものは版のソースロケーターとして記録される。
     */
    sourceUrl?: string;
  },
): Promise<OmniMediaDelivery> {
  const { expectedModality, signal } = options ?? {};
  const displayName = options?.displayName ?? path.basename(filePath);

  // Defense in depth: startup validation already asserted this, but the
  // pipeline can also be reached in embedders that skip Config.initialize.
  // 多層防御: 起動時の検証ですでに確認済みだが、Config.initialize を省略する埋め込み利用者からも
  // このパイプラインに到達しうる。
  const [ffmpeg, ffprobe] = await Promise.all([
    isFfmpegAvailable(),
    isFfprobeAvailable(),
  ]);
  if (!ffmpeg || !ffprobe) {
    throw new OmniDeliveryError(
      'ffmpeg/ffprobe not available; omni media delivery requires both on PATH.',
    );
  }

  // Existence pre-check with a clean caller-facing error (recognition
  // failures on a missing file read worse). The byte guard is NOT applied
  // here anymore — it judges the post-policy delivery set below.
  // 呼び出し側向けの分かりやすいエラーで、存在を事前チェックする（存在しないファイルに対する認識失敗は
  // 読みにくい）。バイト数のガードはもうここでは適用しない — 下でポリシー適用後の配信集合を判定する。
  await fs.stat(filePath).catch((err) => {
    throw new OmniDeliveryError(
      `Cannot stat media file ${displayName}: ${sanitizeErrorMessage(err, [filePath])}`,
      { cause: err },
    );
  });

  // 【補足】ステップ 1: 認識（ffprobe でモダリティ・MIME・メタデータを取得）。失敗は OmniDeliveryError に包む。
  let recognized: RecognizedMedia;
  try {
    recognized = await recognizeMediaFile(filePath, {
      expectedModality,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new OmniDeliveryError(
      `Media recognition failed for ${displayName}: ${sanitizeErrorMessage(err, [filePath])}`,
      { cause: err },
    );
  }

  const store = new OmniObjectStore(config.storage.getQwenDir());
  const uploadConfig = requireEffectiveOmniUploadConfig(config);
  // Scope the cache to the endpoint credential: an oss:// URL minted for one
  // (origin, apiKey) pair must never be served for another — switching
  // accounts or endpoints yields URLs the new credential may not own. The
  // fingerprint keeps raw key material out of the cache file.
  // キャッシュはエンドポイントの認証情報ごとに分ける: ある（origin, apiKey）の組に対して発行された
  // oss:// の URL を、別の組に対して返してはならない — アカウントやエンドポイントを切り替えると、新しい
  // 認証情報が所有していない URL になりうるため。指紋（ハッシュの先頭 16 桁）にすることで、生の鍵の
  // 情報をキャッシュファイルに残さない。
  const cacheScope = createHash('sha256')
    .update(`${uploadConfig.baseUrl}|${uploadConfig.apiKey}`)
    .digest('hex')
    .slice(0, 16);
  const configuredTtl = config.getOmniUploadUrlTtlHours?.();
  const uploadCache = new OmniUploadCache(
    store.getOmniRootDir(),
    configuredTtl === undefined
      ? DEFAULT_UPLOAD_CACHE_TTL_HOURS
      : configuredTtl,
    cacheScope,
  );
  // Lazy one-time hygiene scan (expired .part files, promotion orphans,
  // quarantine retention/size sweeps, sampled object verification). MUST
  // run before the orchestrator: the scan deletes stale staging entries,
  // which would race this process's own live invocations. (Other
  // processes' live entries are protected by the staging grace window.)
  // 遅延実行される 1 回限りの後片付けスキャン（期限切れの .part ファイル、昇格の孤児、隔離領域の保持期間／
  // サイズのスイープ、サンプリングによるオブジェクト検証）。オーケストレーターより「前に」実行しなければ
  // ならない: スキャンは古い一時領域のエントリを削除するので、このプロセス自身の実行中の呼び出しと
  // 競合してしまうため。（他プロセスの実行中のエントリは、一時領域の猶予期間で守られる。）
  await runStartupRecoveryOnce(store, uploadCache, {
    quarantineRetentionDays: config.getOmniQuarantineRetentionDays?.(),
    quarantineMaxBytes: config.getOmniQuarantineMaxBytes?.(),
    // Corrupt-object deletion must also invalidate degradation-cache
    // entries (as source or derivative) — otherwise policy-cache.json
    // accumulates orphans that can never be served again.
    // 破損オブジェクトの削除は、劣化キャッシュのエントリ（ソースとしても派生物としても）も無効化
    // しなければならない — さもないと policy-cache.json に二度と提供されない孤児が溜まっていく。
    degradationCache: new OmniDegradationCache(store.getOmniRootDir()),
  });

  // Fixed-policy preprocessing (decision D5: this single site covers
  // @-commands, tool results, the URL funnel and ACP). Structural view —
  // a config without the accessor (stub configs, embedders skipping
  // initialize) or with no policies changes nothing.
  // 固定ポリシーによる前処理（決定 D5: この 1 か所で @ コマンド、ツール結果、URL の取り込み口、ACP を
  // すべてカバーする）。構造的なビュー — アクセサを持たない Config（スタブ Config、initialize を省略する
  // 埋め込み利用者）やポリシーが無い場合は何も変わらない。
  // 【補足】`config as OmniProcessingConfigView` は型アサーション。Config をオプショナルなアクセサを持つ
  // 最小限のインターフェースとして見ることで、未実装でも `?.()` で安全に呼べる。
  const processingConfig = (
    config as OmniProcessingConfigView
  ).getOmniProcessingConfig?.();
  // Session-namespace snapshot for `when` conditions (policy design §8.3):
  // taken ONCE before any policy executes and reused across the
  // preprocessing run and every transport-guard pass of this delivery.
  // The request namespace is computed inside the orchestrator from the
  // pending delivery set.
  // `when` 条件用のセッション名前空間のスナップショット（ポリシー設計 §8.3）: どのポリシーの実行よりも
  // 前に 1 回だけ取得し、この配信の前処理と、すべての転送ガードのパスで再利用する。リクエスト名前空間は
  // 保留中の配信集合からオーケストレーター内で計算される。
  const conditionContext = processingConfig
    ? {
        session: buildSessionConditionNamespace(
          config,
          processingConfig.limits.reservedOutputTokens,
        ),
      }
    : undefined;
  // Media-memory collection (S5, design M §6). Same structural-view
  // pattern as the processing config; absent accessor or config = off.
  // Recording FileRecognized needs the source's content hash NOW, so the
  // hash is paid upfront and seeded through the pipeline (source →
  // WorkItem → final) — uploadResource's lazy hash never re-pays it. A
  // memory failure (hash or store) never blocks delivery: collection is
  // skipped and the pipeline continues exactly as without memory.
  // メディアメモリの収集（S5、設計 M §6）。処理設定と同じ構造的ビューのパターンで、アクセサや設定が
  // 無ければ無効。FileRecognized の記録にはソースの内容ハッシュが「今」必要なので、ハッシュは前払いで
  // 計算し、パイプライン（ソース → WorkItem → 最終）へ種として渡す — uploadResource の遅延ハッシュが
  // 再計算することはない。メモリの失敗（ハッシュやストア）は決して配信をブロックしない: 収集を
  // スキップし、パイプラインはメモリが無い場合とまったく同じに続行する。
  const memoryConfig = (config as OmniMemoryConfigView).getOmniMemoryConfig?.();
  const memoryService = memoryConfig
    ? new MediaMemoryService(store.getOmniRootDir(), {
        maxInlineTextBytes: memoryConfig.collection.maxInlineTextBytes,
      })
    : undefined;
  // GC (storage design §6.2), asynchronously after recovery so the first
  // delivery is never blocked on a sweep. Memory IS the root set, so the
  // GC only exists where memory does — without it every object would read
  // as unreferenced and the sweep would empty the store on age alone.
  // GC（ストレージ設計 §6.2）は回復の後に非同期で実行するので、最初の配信がスイープでブロックされる
  // ことはない。メモリこそがルート集合なので、GC はメモリがある場合にだけ存在する — それが無いと、
  // すべてのオブジェクトが参照なしと読まれ、年齢だけでスイープがストアを空にしてしまう。
  // 【補足】`void` は戻り値の Promise を意図的に待たない（fire-and-forget）ことを示す。
  if (memoryService) {
    void runOmniGcOnce({
      store,
      memoryService,
      registry: (
        config as OmniMediaRegistryView
      ).getOmniMediaResourceRegistry?.(),
      uploadCache,
      degradationCache: new OmniDegradationCache(store.getOmniRootDir()),
      retentionDays: config.getOmniStorageRetentionDays?.() ?? 14,
      // Floor-clamped: a budget below 10× the single-media limit cannot
      // hold normal artifacts and would read as permanent suspension.
      // 下限で切り上げる: 単一メディア上限の 10 倍未満の予算では通常の成果物を保持できず、
      // 恒久的な停止に見えてしまう。
      maxTotalBytes:
        typeof config.getOmniStorageMaxTotalBytes === 'function'
          ? effectiveOmniStorageMaxTotalBytes(config)
          : 20 * 1024 * 1024 * 1024,
    });
  }
  // Session resource registry (M §5.2): every memory-known resource this
  // delivery puts in front of the model gets a session binding, making it
  // addressable by recall. Its annotation shows the opaque handle for
  // path-less sources; for a model-visible local file it shows the
  // absolute path instead (recall reverses either form).
  // セッションのリソースレジストリ（M §5.2）: この配信がモデルの前に置く、メモリが把握しているすべての
  // リソースにセッションのバインディングを与え、想起で指定できるようにする。その注釈は、パスを持たない
  // ソースには不透明なハンドルを示し、モデルから見えるローカルファイルには代わりに絶対パスを示す
  // （想起はどちらの形式も逆引きする）。
  const registry = memoryService
    ? (config as OmniMediaRegistryView).getOmniMediaResourceRegistry?.()
    : undefined;
  const bindSessionResource = (
    item: PolicyDeliveryResource,
    /** Overrides the locator the handle resolves to — used for the source
     * of tool-result media, whose `filePath` is an ephemeral staging file
     * while its persistent bytes live in the object store. */
    // ハンドルが解決するロケーターを上書きする — ツール結果のメディアのソースに使う。その `filePath` は
    // 短命な一時ファイルで、永続的なバイト列はオブジェクトストアにあるため。
    fileRefOverride?: string,
  ): ReturnType<MediaResourceRegistry['bind']> | undefined =>
    registry && item.memoryBinding
      ? registry.bind({
          ...item.memoryBinding,
          fileRef: fileRefOverride ?? item.filePath,
          mediaType: item.recognized.modality,
        })
      : undefined;
  // 【補足】ステップ 2: メディアメモリが有効なら、ソースのハッシュを計算し「ファイルを認識した」ことを記録する。
  let sourceSha256: string | undefined;
  let sourceBinding: MediaMemoryBinding | undefined;
  let sourceFileRef = filePath;
  if (memoryService) {
    try {
      sourceSha256 = await hashFileSha256(filePath, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      debugLogger.debug(
        `omni memory: hashing ${displayName} failed, skipping collection: ` +
          `${sanitizeErrorMessage(err, [filePath])}`,
      );
    }
    if (sourceSha256) {
      // Persistent identity of the SOURCE. A user file's bytes stay in
      // place, so its own path is the identity (S §4). A tool-result
      // file's path is a staging `.part` the funnel deletes in its
      // `finally` THIS turn — recording it would hand out a handle that
      // resolves to a deleted path (ENOENT for any policy tool the model
      // points at it) and make recall report `artifact_unavailable` for
      // an artifact that actually persists. Its bytes are promoted into
      // the content-addressed object store by this same delivery, and
      // that location is derivable from the hash — so name it directly.
      // If promotion never happens (the transport guard omitted the
      // media), the ref dangles and recall says `artifact_unavailable`:
      // honest, because the bytes were genuinely not retained.
      // ソースの永続的な識別情報。ユーザーファイルのバイト列はその場に残るので、そのパス自体が識別情報に
      // なる（S §4）。ツール結果のファイルのパスは、取り込み口が「このターンの」`finally` で削除する一時的な
      // `.part` なので — それを記録すると削除済みのパスに解決されるハンドルを渡すことになり（モデルが
      // それを指すポリシーツールはすべて ENOENT になる）、実際には永続している成果物について想起が
      // `artifact_unavailable` と報告してしまう。そのバイト列はこの同じ配信でコンテンツアドレス型の
      // オブジェクトストアに昇格され、その場所はハッシュから導出できる — だから直接それを指名する。
      // 昇格が起きなかった場合（転送ガードがメディアを省略した）、参照は宙に浮き、想起は
      // `artifact_unavailable` と言う: バイト列は本当に保持されなかったのだから、それは正直な答え。
      const origin = options?.origin ?? 'user';
      // URL media shares the tool-result lifetime: its local file is a
      // staging download deleted this turn, so it anchors the same way.
      // URL のメディアはツール結果と同じ寿命: そのローカルファイルはこのターンに削除される一時
      // ダウンロードなので、同じ方法で固定する。
      const ephemeralSource =
        origin === 'tool' || options?.sourceUrl !== undefined;
      sourceFileRef = ephemeralSource
        ? store.objectPathFor(
            sourceSha256,
            extensionForMime(recognized.detectedMimeType),
          )
        : filePath;
      sourceBinding = await memoryService.recordFileRecognized({
        fileRef: sourceFileRef,
        sha256: sourceSha256,
        mediaType: recognized.modality,
        metadata: recognized.metadata,
        sizeBytes: recognized.sizeBytes,
        mimeType: recognized.detectedMimeType,
        origin,
        source:
          options?.sourceUrl !== undefined
            ? { protocol: 'url', locator: options.sourceUrl }
            : origin === 'tool'
              ? { protocol: 'managed', locator: `sha256/${sourceSha256}` }
              : { protocol: 'local', locator: displayName },
        recognition: {
          ingestionConfigHash: '',
          detectorVersion: MEDIA_DETECTOR_VERSION,
          probeStatus: 'complete',
        },
      });
    }
  }
  let final: PolicyDeliveryResource = {
    filePath,
    recognized,
    sha256: sourceSha256,
    memoryBinding: sourceBinding,
  };
  // The source is always addressable by recall, even when preprocessing
  // later replaces the delivered bytes with a derivative. Its binding is
  // the one disclosed to the model (M §5.2): recall requests and future
  // evidence-gathering tool calls reference the SOURCE — by its handle, or
  // by the absolute path shown for a model-visible local file.
  // 前処理が後で配信するバイト列を派生物に置き換えても、ソースは常に想起で指定できる。モデルに開示
  // されるのはソースのバインディング（M §5.2）: 想起の要求や将来の証拠収集のツール呼び出しは、ソースを
  // — そのハンドルで、またはモデルから見えるローカルファイルなら示された絶対パスで — 参照する。
  const sessionResourceId = bindSessionResource(
    final,
    sourceFileRef,
  )?.resourceId;
  /** A guard verdict that carries the source handle with it, so a caller
   * withholding the bytes can still tell the model what to recall. */
  // ソースのハンドルを携えたガードの判定。バイト列を送らない呼び出し側でも、何を想起すべきかを
  // モデルに伝えられるようにする。
  const guardRejection = (
    message: string,
    options?: { cause?: unknown },
  ): OmniTransportGuardError => {
    const err = new OmniTransportGuardError(message, options);
    if (sessionResourceId !== undefined) {
      err.sessionResourceId = sessionResourceId;
    }
    return err;
  };
  /** Media deliverables beyond the primary (multi-output fixed policies). （主たるもの以外のメディア成果物。複数出力の固定ポリシー） */
  let extraDeliveries: PolicyDeliveryResource[] = [];
  // Transcript-protocol text deliverables (upstream P §6.2) accumulated
  // across preprocessing and guard passes; threaded into every return.
  // 書き起こしプロトコルのテキスト成果物（上流 P §6.2）。前処理とガードのパスを通じて蓄積し、
  // すべての return に渡す。
  const transcripts: Array<{ text: string; disclosure?: string }> = [];
  const collectTranscripts = (files: PolicyFileDelivery[]) => {
    for (const file of files) {
      transcripts.push({ text: file.text, disclosure: file.disclosure });
    }
  };
  // Pure-transcript delivery result (§6.2): the policies replaced the
  // media with text-only deliverables — no media Part is emitted
  // (`fileUri: ''`), nothing to guard or upload for the primary, and the
  // collected transcripts ride along. Shared by the preprocessing and
  // transport-guard resolutions of this shape.
  // 書き起こしだけの配信結果（§6.2）: ポリシーがメディアをテキストだけの成果物に置き換えた — メディア
  // Part は出力されず（`fileUri: ''`）、主たるものについてガードもアップロードも不要で、集めた書き起こしが
  // 同梱される。この形になる前処理と転送ガードの両方の決着で共有する。
  const textOnlyDelivery = (
    recognizedFinal: RecognizedMedia,
    tokenEstimate: OmniTokenEstimate,
    extras?: {
      disclosure?: string;
      additionalMedia?: OmniAdditionalMediaDelivery[];
    },
  ): OmniMediaDelivery => ({
    fileUri: '',
    mimeType: recognizedFinal.detectedMimeType,
    sha256: '',
    recognized: recognizedFinal,
    tokenEstimate,
    deduped: false,
    uploadCacheHit: false,
    degraded: true,
    transcripts,
    resourceId: sessionResourceId,
    ...extras,
  });
  // 【補足】ステップ 3: 固定ポリシー（設定で定義された自動前処理）を実行し、配信する成果物を決める。
  const policies = processingConfig?.fixedPolicies ?? [];
  if (policies.length > 0) {
    let deliveries: PolicyDeliveryResource[];
    let fileDeliveries: PolicyFileDelivery[];
    try {
      ({ deliveries, fileDeliveries } = await runFixedPolicies(
        config,
        {
          filePath,
          recognized,
          displayName,
          origin: options?.origin ?? 'user',
          sha256: sourceSha256,
        },
        {
          store,
          policies,
          signal,
          onHookStop: options?.onHookStop,
          limits: processingConfig?.limits,
          conditionContext,
          memory: memoryService
            ? { service: memoryService, sourceBinding }
            : undefined,
        },
      ));
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new OmniDeliveryError(
        `Fixed-policy processing failed for ${displayName}: ` +
          `${sanitizeErrorMessage(err, [filePath, store.getOmniRootDir()])}`,
        { cause: err },
      );
    }
    collectTranscripts(fileDeliveries);
    // Pure-transcript delivery (§6.2): the token estimate reports the RAW
    // resource for logs/telemetry; no media Part is emitted, so the guard
    // verdict is irrelevant.
    // 書き起こしだけの配信（§6.2）: トークン見積もりはログ／テレメトリ用に「生の」リソースを報告する。
    // メディア Part は出力されないので、ガードの判定は関係ない。
    if (deliveries.length === 0 && transcripts.length > 0) {
      return textOnlyDelivery(
        recognized,
        evaluateTransportLimits(config, recognized, displayName).estimate,
      );
    }
    // The S4 delivery contract keeps ONE primary media Part per source
    // (plus any transcript text Parts); a multi-output fixed policy
    // (e.g. omni_extract_keyframes) additionally yields extra media
    // deliverables, carried in `additionalMedia` and materialized by the
    // callers as [disclosure?, fileData] pairs after the primary Part
    // (#8187 多产物投递). Zero media deliverables without transcripts
    // remains a configuration error.
    // S4 の配信契約では、ソースごとに主たるメディア Part を 1 つ（と任意の書き起こしテキスト Part）とする。
    // 複数出力の固定ポリシー（例: omni_extract_keyframes）は加えて追加のメディア成果物を生み、それは
    // `additionalMedia` で運ばれ、呼び出し側が主たる Part の後に [開示?, fileData] のペアとして具体化する
    // （#8187 多产物投递 = 複数成果物の配信）。書き起こしも無くメディア成果物が 0 個なのは、依然として設定エラー。
    if (deliveries.length === 0) {
      throw new OmniDeliveryError(
        `Fixed policies produced 0 media deliverables for ${displayName}; exactly one is supported.`,
      );
    }
    final = deliveries[0];
    extraDeliveries = deliveries.slice(1);
    // Every delivered derivative becomes session-addressable (bind is
    // idempotent — the source keeps its already-issued handle if a no_op
    // policy passed it through unchanged).
    // 配信されるすべての派生物を、セッションで指定可能にする（bind は冪等 — no_op ポリシーがソースを
    // 変えずに通した場合、ソースはすでに発行済みのハンドルを保つ）。
    for (const delivery of deliveries) bindSessionResource(delivery);
  }

  // Hash → upload-cache lookup → store promotion → upload. Shared by the
  // primary deliverable and every additional media deliverable of a
  // multi-output policy. Derivatives arrive with their promotion hash;
  // sources are hashed at call time, after all guards.
  // ハッシュ → アップロードキャッシュの検索 → ストアへの昇格 → アップロード。主たる成果物と、複数出力
  // ポリシーのすべての追加メディア成果物で共有する。派生物は昇格時のハッシュを持って来る。ソースは
  // すべてのガードの後、呼び出し時にハッシュを計算する。
  const uploadModel = uploadConfig.model;
  const uploadResource = async (
    item: PolicyDeliveryResource,
    estimate: OmniTokenEstimate,
  ): Promise<{
    fileUri: string;
    sha256: string;
    deduped: boolean;
    uploadCacheHit: boolean;
  }> => {
    let sha256: string;
    try {
      sha256 = item.sha256 ?? (await hashFileSha256(item.filePath, signal));
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new OmniDeliveryError(
        `Failed to hash media file ${displayName}: ${sanitizeErrorMessage(err, [item.filePath])}`,
        { cause: err },
      );
    }

    // Cache lookup BEFORE store promotion: a hit means the server already
    // holds these bytes for this model+endpoint, so neither the local copy
    // nor the upload is needed (zoom_image reads the original path, not the
    // store). Checking after putFile would pay a full-file copy per hit.
    // ストアへの昇格より「前に」キャッシュを検索する: ヒットしたということは、サーバーがこのモデル＋
    // エンドポイント向けにこのバイト列をすでに持っているので、ローカルのコピーもアップロードも不要
    // （zoom_image はストアではなく元のパスを読む）。putFile の後でチェックすると、ヒットのたびに
    // ファイル全体のコピーを払うことになる。
    const cachedUrl = await uploadCache.get(sha256, uploadModel);
    if (cachedUrl) {
      debugLogger.debug(
        `omni upload cache hit: sha256=${sha256.slice(0, 12)}… model=${uploadModel}`,
      );
      // No new copy was made: the content is already known to the system
      // (a prior delivery both stored and uploaded it).
      // 新しいコピーは作られていない: 内容はすでにシステムにとって既知
      // （以前の配信が保存もアップロードもした）。
      return {
        fileUri: cachedUrl,
        sha256,
        deduped: true,
        uploadCacheHit: true,
      };
    }

    // 【補足】キャッシュミス: コンテンツアドレス型ストアへ昇格（既にあれば deduped=true）し、
    // そのオブジェクトを DashScope へアップロードして oss:// URL を得る。成功したらキャッシュに記録する。
    const extension = extensionForMime(item.recognized.detectedMimeType);
    let objectPath: string;
    let deduped: boolean;
    try {
      const put = await store.putFile(item.filePath, sha256, extension, signal);
      objectPath = put.objectPath;
      deduped = put.deduped;
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new OmniDeliveryError(
        `Failed to store media in the omni object store: ` +
          `${sanitizeErrorMessage(err, [item.filePath, store.getOmniRootDir()])}`,
        { cause: err },
      );
    }

    const uploader = new DashScopeUploader({
      apiKey: uploadConfig.apiKey,
      baseUrl: uploadConfig.baseUrl,
    });
    let fileUri: string;
    try {
      fileUri = await uploader.uploadFile({
        filePath: objectPath,
        model: uploadModel,
        mimeType: item.recognized.detectedMimeType,
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      // Upload errors can embed the object-store path (spawn/fs failures) —
      // sanitize with the concrete path AND the store root, since a path with
      // a space in a segment defeats the pattern pass (segment classes break
      // at whitespace) and only exact replacement is immune.
      // アップロードのエラーにはオブジェクトストアのパスが埋め込まれうる（spawn/fs の失敗）— 具体的な
      // パスとストアのルートの両方で除去する。セグメントに空白を含むパスはパターン処理をすり抜ける
      // （セグメントのクラスは空白で切れる）ので、完全一致の置換だけがそれに強い。
      throw new OmniDeliveryError(
        sanitizeErrorMessage(err, [objectPath, store.getOmniRootDir()]),
        { cause: err },
      );
    }

    debugLogger.debug(
      `omni ${item.recognized.modality} delivered: sha256=${sha256.slice(0, 12)}… ` +
        `size=${item.recognized.sizeBytes} est=${estimate.estimatedTokenCount}(${estimate.status}) ` +
        `deduped=${deduped} degraded=${item.degraded === true} uri=${fileUri}`,
    );
    await uploadCache.put(sha256, uploadModel, fileUri);
    return { fileUri, sha256, deduped, uploadCacheHit: false };
  };

  // Additional media deliverables (multi-output fixed policies, #8187
  // 多产物投递): each is judged against the transport limits and uploaded
  // through the same pipeline as the primary. A violating extra is
  // explicitly omitted (policy design §10.2) rather than re-derived — it
  // is already a policy product, and a second derivation pass over
  // derivatives is out of scope for this stage. Deferred until the
  // primary's own fate is decided (each return site below calls this
  // exactly once): the primary uploads first, and a fail-closed throw on
  // the primary never wastes extra uploads.
  // 追加のメディア成果物（複数出力の固定ポリシー、#8187 多产物投递 = 複数成果物の配信）: それぞれを
  // 転送上限に照らして判定し、主たるものと同じパイプラインでアップロードする。違反した追加分は
  // 作り直すのではなく明示的に省略する（ポリシー設計 §10.2）— すでにポリシーの産物であり、派生物に
  // 対する 2 度目の派生処理はこの段階の範囲外。主たるものの結果が決まるまで遅延させる（下の各 return
  // 箇所はこれをちょうど 1 回呼ぶ）: 主たるものが先にアップロードされ、主たるものが fail closed で
  // throw したときに追加分のアップロードが無駄になることはない。
  const processAdditionalMedia = async (): Promise<
    OmniAdditionalMediaDelivery[] | undefined
  > => {
    if (extraDeliveries.length === 0) return undefined;
    // Extras are independent (content-addressed store + per-file serialized
    // upload cache), so they upload concurrently; map keeps output order
    // aligned with the policy's deliverable order.
    // 追加分は互いに独立（コンテンツアドレス型ストア＋ファイル単位で直列化されたアップロードキャッシュ）
    // なので並行してアップロードする。map を使うことで、出力の順序がポリシーの成果物の順序と揃う。
    return Promise.all(
      extraDeliveries.map(
        async (extra): Promise<OmniAdditionalMediaDelivery> => {
          const extraGuard = evaluateTransportLimits(
            config,
            extra.recognized,
            displayName,
          );
          if (extraGuard.violation) {
            debugLogger.debug(
              `omni additional ${extra.recognized.modality} explicitly omitted (transport guard): ${extraGuard.violation}`,
            );
            return {
              fileUri: '',
              mimeType: extra.recognized.detectedMimeType,
              sha256: extra.sha256 ?? '',
              disclosure: extra.disclosure,
              omission: { reason: extraGuard.violation },
            };
          }
          const uploaded = await uploadResource(extra, extraGuard.estimate);
          return {
            fileUri: uploaded.fileUri,
            mimeType: extra.recognized.detectedMimeType,
            sha256: uploaded.sha256,
            disclosure: extra.disclosure,
          };
        },
      ),
    );
  };

  // Transport guard on the FINAL delivery set (decision D1): the bytes
  // and token estimate judged are the ones actually delivered. Stage B:
  // a violation first runs the transport-guard policies (matched by
  // modality only — no `when`, coverage of all three modalities is
  // enforced at config normalization) for up to
  // `limits.maxTransportPasses` passes; a still-over-limit resource is
  // explicitly OMITTED (policy design §10.2) rather than delivered
  // oversized. Without a normalized processing config (stub configs,
  // embedders skipping initialize) the guard keeps its fail-closed throw.
  // 最終的な配信集合に対する転送ガード（決定 D1）: 判定するバイト数とトークン見積もりは、実際に
  // 配信されるもの。Stage B: 違反があれば、まず転送ガード用ポリシー（モダリティだけでマッチ — `when` は
  // 無く、3 つのモダリティすべてを網羅していることは設定の正規化時に強制される）を最大
  // `limits.maxTransportPasses` パスまで実行する。それでも上限を超えるリソースは、大きすぎるまま配信する
  // のではなく明示的に省略する（ポリシー設計 §10.2）。正規化された処理設定が無い場合（スタブ Config、
  // initialize を省略する埋め込み利用者）、ガードは fail closed の throw を維持する。
  // 【補足】ループの終了条件: 違反が解消した／パス数の上限／適用できるガードポリシーが無い／進展が無い
  // （no_op）のいずれか。各パスで final（配信対象）が置き換わり、再評価される。
  let guard = evaluateTransportLimits(config, final.recognized, displayName);
  if (guard.violation && processingConfig) {
    const maxPasses = processingConfig.limits.maxTransportPasses;
    for (let pass = 0; guard.violation && pass < maxPasses; pass++) {
      // Re-filter per pass: a guard policy may transform the resource into
      // another modality (e.g. video → extracted audio), and the NEXT pass
      // must run that modality's guard policies — the pre-loop set would
      // silently no-op and omit a resource the right policy could still
      // bring under the limit. Coverage of all three modalities is
      // enforced at config normalization, so the filter never strands a
      // modality without a policy.
      // パスごとに再フィルターする: ガードポリシーはリソースを別のモダリティに変換しうる（例: 動画 →
      // 抽出した音声）ので、「次の」パスではそのモダリティのガードポリシーを実行しなければならない —
      // ループ前の集合のままだと黙って何もせず、正しいポリシーなら上限内に収められたはずのリソースを
      // 省略してしまう。3 つのモダリティすべての網羅は設定の正規化時に強制されるので、このフィルターが
      // ポリシーの無いモダリティを取り残すことはない。
      const guardPolicies = processingConfig.transportGuardPolicies.filter(
        (p) => p.mediaTypes.includes(final.recognized.modality),
      );
      if (guardPolicies.length === 0) break;
      let deliveries: PolicyDeliveryResource[];
      let fileDeliveries: PolicyFileDelivery[];
      try {
        ({ deliveries, fileDeliveries } = await runFixedPolicies(
          config,
          {
            filePath: final.filePath,
            recognized: final.recognized,
            displayName,
            origin: options?.origin ?? 'user',
            sha256: final.sha256,
          },
          {
            store,
            policies: guardPolicies,
            signal,
            onHookStop: options?.onHookStop,
            limits: processingConfig.limits,
            conditionContext,
            // The guard pass derives FROM the current final resource, so
            // its memory lineage hangs off that resource's own binding
            // (a derivative's version when preprocessing degraded it).
            // ガードのパスは「現在の」最終リソースから派生させるので、そのメモリ上の系譜はそのリソース
            // 自身のバインディング（前処理が劣化させていた場合は派生物の版）にぶら下がる。
            memory: memoryService
              ? { service: memoryService, sourceBinding: final.memoryBinding }
              : undefined,
          },
        ));
      } catch (err) {
        if (signal?.aborted) throw err;
        // Guard-policy failure with no compliant alternative: fail closed
        // — a guard configuration error must never degrade into sending
        // over-limit media (policy design §10.2). Thrown as a GUARD error
        // (not a generic delivery error): the verdict "this resource is
        // over the limit" already stands, so consumers with an inline
        // fallback (the tool-result funnel) must withhold the bytes, not
        // fall back to delivering exactly what the guard rejected.
        // 準拠する代替手段の無いガードポリシーの失敗: fail closed — ガードの設定ミスが、上限超過のメディアを
        // 送ることに劣化してはならない（ポリシー設計 §10.2）。（汎用の配信エラーではなく）ガードのエラーとして
        // 投げる: 「このリソースは上限を超えている」という判定はすでに確定しているので、インラインの
        // フォールバックを持つ利用側（ツール結果の取り込み口）は、ガードが拒否したものをそのまま配信する
        // フォールバックをせず、バイト列を送らないようにしなければならない。
        throw guardRejection(
          `Transport-guard processing failed for ${displayName}: ` +
            `${sanitizeErrorMessage(err, [final.filePath, store.getOmniRootDir()])}`,
          { cause: err },
        );
      }
      collectTranscripts(fileDeliveries);
      // Pure-transcript guard resolution (§6.2): the guard policy
      // replaced the over-limit media with text-only deliverables — the
      // violation is resolved by not sending media at all. Keyed on THIS
      // pass's fileDeliveries, not the cumulative transcripts: a guard
      // pass that omitted the source without producing any deliverable
      // must fall through to the zero-deliverable throw below, even when
      // an earlier pass already collected a transcript.
      // 書き起こしだけによるガードの決着（§6.2）: ガードポリシーが上限超過のメディアをテキストだけの
      // 成果物に置き換えた — メディアを一切送らないことで違反が解消する。累積の書き起こしではなく
      // 「このパスの」fileDeliveries をキーにする: ソースを省略したのに何の成果物も生まなかったガードの
      // パスは、前のパスがすでに書き起こしを集めていても、下の「成果物 0 個」の throw に落ちなければならない。
      if (deliveries.length === 0 && fileDeliveries.length > 0) {
        return textOnlyDelivery(final.recognized, guard.estimate, {
          disclosure: final.disclosure,
          additionalMedia: await processAdditionalMedia(),
        });
      }
      if (deliveries.length !== 1) {
        // Same guard-error class as the pass failure above: the violation
        // verdict stands, so inline fallbacks must withhold.
        // 上のパス失敗と同じガードのエラー種別: 違反の判定は確定しているので、インラインの
        // フォールバックはバイト列を送ってはならない。
        throw guardRejection(
          `Transport-guard policies produced ${deliveries.length} media deliverables for ${displayName}; exactly one is supported.`,
        );
      }
      if (deliveries[0].filePath === final.filePath) {
        // No progress (every guard policy was a no_op for this input) —
        // further passes would repeat the same work.
        // 進展なし（どのガードポリシーもこの入力には no_op だった）— これ以上パスを重ねても同じ作業の繰り返しになる。
        break;
      }
      // Chain the disclosures instead of replacing: when preprocessing
      // already degraded the resource and the guard degrades it AGAIN,
      // the model must be told about both steps (decision D8 — every
      // lossy step is disclosed, not just the last one).
      // 開示は置き換えずに連結する: 前処理がすでにリソースを劣化させていて、ガードがそれを「さらに」
      // 劣化させた場合、モデルには両方のステップを伝えなければならない（決定 D8 — 最後の 1 つだけでなく、
      // 情報の失われるすべてのステップを開示する）。
      // 【補足】連結の区切りは全角セミコロン `；`。
      const priorDisclosure = final.disclosure;
      final = deliveries[0];
      if (priorDisclosure && final.disclosure) {
        final = {
          ...final,
          disclosure: `${priorDisclosure}；${final.disclosure}`,
        };
      } else if (priorDisclosure) {
        final = { ...final, disclosure: priorDisclosure };
      }
      bindSessionResource(final);
      guard = evaluateTransportLimits(config, final.recognized, displayName);
    }
  }
  // 【補足】ここまでで違反が残っていれば: 処理設定が無ければ throw（fail closed）、あれば omission 付きで返す。
  if (guard.violation) {
    if (!processingConfig) {
      throw guardRejection(guard.violation);
    }
    debugLogger.debug(
      `omni ${final.recognized.modality} explicitly omitted (transport guard): ${guard.violation}`,
    );
    return {
      fileUri: '',
      mimeType: final.recognized.detectedMimeType,
      sha256: final.sha256 ?? '',
      recognized: final.recognized,
      tokenEstimate: guard.estimate,
      deduped: false,
      uploadCacheHit: false,
      disclosure: final.disclosure,
      degraded: final.degraded,
      omission: { reason: guard.violation },
      transcripts: transcripts.length > 0 ? transcripts : undefined,
      additionalMedia: await processAdditionalMedia(),
      resourceId: sessionResourceId,
    };
  }
  // 【補足】ステップ 4（通常経路）: ガードを通過した final をアップロードし、配信結果を返す。
  const tokenEstimate = guard.estimate;
  const uploaded = await uploadResource(final, tokenEstimate);
  return {
    fileUri: uploaded.fileUri,
    mimeType: final.recognized.detectedMimeType,
    sha256: uploaded.sha256,
    recognized: final.recognized,
    tokenEstimate,
    deduped: uploaded.deduped,
    uploadCacheHit: uploaded.uploadCacheHit,
    disclosure: final.disclosure,
    degraded: final.degraded,
    transcripts: transcripts.length > 0 ? transcripts : undefined,
    additionalMedia: await processAdditionalMedia(),
    resourceId: sessionResourceId,
  };
}

/** Read-result shape consumed by fileUtils.processSingleFileContent for
 * media Parts (structurally mirrors ProcessedFileReadResult's media case
 * without importing fileUtils, which would create a cycle). */
// fileUtils.processSingleFileContent がメディア Part 用に消費する読み込み結果の形（fileUtils を import
// すると循環になるので、import せずに ProcessedFileReadResult のメディアの場合を構造的に写している）。
export interface OmniMediaReadResult {
  llmContent:
    | string
    | Array<
        | { text: string }
        | {
            fileData: {
              fileUri: string;
              mimeType: string;
              displayName: string;
            };
          }
      >
    | { fileData: { fileUri: string; mimeType: string; displayName: string } };
  returnDisplay: string;
  error?: string;
  errorType?: ToolErrorType;
  tokenEstimate?: OmniTokenEstimate;
}

/**
 * fileUtils-facing wrapper: run the delivery pipeline and shape the
 * outcome as a file-read result. Fails closed on delivery errors (no
 * inline fallback); rethrows user aborts so the caller's abort handling
 * applies. For images, a text part with dimensions and a zoom hint is
 * emitted alongside the fileData part (zoom_image reads the original from
 * disk and stays functional under upload delivery).
 *
 * 日本語
 * fileUtils 向けのラッパー: 配信パイプラインを実行し、結果をファイル読み込みの結果の形に整える。配信
 * エラーでは fail closed（インラインへのフォールバックなし）。ユーザーによる中断は再 throw し、呼び出し側の
 * 中断処理が適用されるようにする。画像の場合は、寸法と zoom のヒントを含むテキスト Part を fileData Part と
 * 一緒に出力する（zoom_image はディスクから元ファイルを読むので、アップロード配信でも機能し続ける）。
 * 【補足】呼び出し元: packages/core/src/utils/fileUtils.ts（omni 配信が有効なときのメディア読み込み）。
 * 出力の Part 順: [ハンドル/パス注釈?, (画像寸法テキスト?), 開示?, fileData, 追加メディア…, 書き起こし…]。
 */
export async function readMediaViaOmniDelivery(params: {
  filePath: string;
  config: Config;
  displayName: string;
  relativePathForDisplay: string;
  expectedModality: OmniModality;
  signal?: AbortSignal;
}): Promise<OmniMediaReadResult> {
  const {
    filePath,
    config,
    displayName,
    relativePathForDisplay,
    expectedModality,
    signal,
  } = params;
  try {
    const delivery = await processMediaForOmniDelivery(filePath, config, {
      expectedModality,
      signal,
      onHookStop: captureFixedPolicyHookStopReporter(),
    });
    // §6.2/D8 ordering contract documented on buildTranscriptParts.
    // §6.2/D8 の順序の契約は buildTranscriptParts に記載されている。
    const transcriptParts = buildTranscriptParts(
      displayName,
      delivery.transcripts,
    );
    // Additional media Parts (multi-output fixed policies): materialized
    // right after the primary media slot in every branch below.
    // 追加メディアの Part（複数出力の固定ポリシー）: 下のどの分岐でも、主たるメディアの位置の直後に具体化する。
    const additionalParts = buildAdditionalMediaParts(
      displayName,
      delivery.additionalMedia,
    );
    // Session resource handle (M §5.2): leads the part group in every
    // branch — even an omitted/transcript-only delivery leaves the model
    // a handle to recall or reprocess the source. Placed FIRST so the
    // disclosure keeps its D8 adjacency to the media part.
    // A model-visible local source — its registry binding's fileRef is the
    // very path the model read (non-ephemeral user input) — is referenced by
    // that ABSOLUTE PATH rather than an opaque handle: the model already
    // holds the path and can re-read it or point tools at it, so the handle
    // is redundant noise. Recall (active tool and passive selector alike)
    // still recovers the handle from the path (resolveByFileRef). Path-less
    // sources (tool/URL media, whose fileRef is an internal object-store
    // locator) keep the handle form — no usable path exists to show.
    // セッションのリソースハンドル（M §5.2）: どの分岐でも Part 群の先頭に置く — 省略された配信や
    // 書き起こしだけの配信でも、モデルにはソースを想起・再処理するためのハンドルが残る。開示がメディア
    // Part との D8 の隣接を保てるよう「先頭」に置く。
    // モデルから見えるローカルのソース — そのレジストリのバインディングの fileRef が、モデルが読んだ
    // まさにそのパス（短命ではないユーザー入力）— は、不透明なハンドルではなくその絶対パスで参照する:
    // モデルはすでにパスを持っていて再読み込みやツールへの指定ができるので、ハンドルは冗長なノイズになる。
    // 想起（能動ツールも受動セレクターも）は、それでもパスからハンドルを復元する（resolveByFileRef）。
    // パスを持たないソース（ツール／URL のメディア。その fileRef は内部オブジェクトストアのロケーター）は
    // ハンドル形式のまま — 見せられる有用なパスが存在しない。
    // 【補足】`(() => { ... })()` は即時実行関数式（IIFE）。条件分岐の結果を const に一度で代入するために使っている。
    const handleParts: Array<{ text: string }> = (() => {
      if (!delivery.resourceId) return [];
      const binding = config
        .getOmniMediaResourceRegistry?.()
        ?.resolve(delivery.resourceId);
      if (binding && binding.fileRef === filePath && !/[\r\n]/.test(filePath)) {
        // A path with a literal newline (POSIX-legal) would emit a multi-line
        // annotation whose continuation line escapes the selector's line-based
        // strip and leaks the path fragment, so fall back to the single-line
        // handle form. The tag marks this Part harness-written so the exporter
        // can tell it from a byte-identical user paste.
        // 改行文字をそのまま含むパス（POSIX では正当）は複数行の注釈を出力してしまい、その継続行が
        // セレクターの行単位の除去をすり抜けてパスの断片を漏らすので、1 行のハンドル形式にフォールバックする。
        // タグはこの Part がハーネスの書いたものであることを示し、エクスポーターがバイト単位で同一の
        // ユーザーの貼り付けと区別できるようにする。
        return [harnessPathAnnotationPart(filePath)];
      }
      return [
        { text: formatResourceHandleText(displayName, delivery.resourceId) },
      ];
    })();
    if (delivery.omission) {
      // Explicit omission (policy design §10.2): the media is withheld and
      // the omission notice text stands in its place. Not an error — the
      // read succeeded; the transport guard's verdict is the content.
      // 明示的な省略（ポリシー設計 §10.2）: メディアは送られず、省略通知のテキストがその代わりになる。
      // エラーではない — 読み込みは成功しており、転送ガードの判定そのものが内容になる。
      const omissionPart = {
        text: formatOmissionText(displayName, delivery.omission.reason),
      };
      return {
        llmContent:
          transcriptParts.length > 0 ||
          additionalParts.length > 0 ||
          handleParts.length > 0
            ? [
                ...handleParts,
                omissionPart,
                ...additionalParts,
                ...transcriptParts,
              ]
            : omissionPart.text,
        returnDisplay: `Media omitted by the omni transport guard: ${relativePathForDisplay}`,
        tokenEstimate: delivery.tokenEstimate,
      };
    }
    if (!delivery.fileUri && transcriptParts.length > 0) {
      // Pure-transcript delivery (§6.2): the policies replaced the media
      // with text-only deliverables — no media Part is emitted for the
      // primary (additional media deliverables, if any, still are). The
      // primary disclosure (chained prior lossy steps, decision D8) still
      // renders: the transcript was derived through those steps.
      // 書き起こしだけの配信（§6.2）: ポリシーがメディアをテキストだけの成果物に置き換えた — 主たるものに
      // ついてはメディア Part を出力しない（追加のメディア成果物があれば、それは出力する）。主たるものの
      // 開示（連結された過去の情報損失ステップ、決定 D8）は引き続き表示する: 書き起こしはそれらの
      // ステップを経て導出されたものだから。
      const disclosureParts = delivery.disclosure
        ? [{ text: formatDisclosureText(displayName, delivery.disclosure) }]
        : [];
      return {
        llmContent: [
          ...handleParts,
          ...disclosureParts,
          ...additionalParts,
          ...transcriptParts,
        ],
        returnDisplay: `Read ${delivery.recognized.modality} as transcript (omni policy): ${relativePathForDisplay}`,
        tokenEstimate: delivery.tokenEstimate,
      };
    }
    const fileDataPart = {
      fileData: {
        fileUri: delivery.fileUri,
        mimeType: delivery.mimeType,
        displayName,
      },
    };
    const parts: Array<{ text: string } | typeof fileDataPart> = [
      ...handleParts,
    ];
    const { width, height } = delivery.recognized.metadata;
    if (
      delivery.recognized.modality === 'image' &&
      width !== undefined &&
      height !== undefined
    ) {
      // On the degradation path `delivery.recognized` re-recognizes the
      // DERIVATIVE, so width/height are the downsampled dimensions —
      // calling them "full resolution" would contradict the disclosure
      // pushed right below and steer the model away from zoom_image, the
      // exact remedy for degradation-stripped detail (it reads the
      // original from disk).
      // 劣化の経路では `delivery.recognized` は「派生物」を認識し直したものなので、width/height は縮小後の
      // 寸法 — それを「フル解像度」と呼ぶと直下に置く開示と矛盾し、劣化で失われた細部への正しい対処である
      // zoom_image（ディスクから元ファイルを読む）からモデルを遠ざけてしまう。
      parts.push({
        text: delivery.disclosure
          ? `Image ${displayName}: delivered at ${width}x${height} px ` +
            `after degradation. Use zoom_image to inspect details — it ` +
            `reads the original file.`
          : `Image ${displayName}: full resolution ${width}x${height} px. ` +
            `Use zoom_image for a closer look at details.`,
      });
    }
    // Disclosure IMMEDIATELY before its media part (decision D8): provider
    // converters that relocate media move the adjacent pair together.
    // 開示はそのメディア Part の「直前」に置く（決定 D8）: メディアを移動させるプロバイダー変換器は、
    // 隣接するペアをまとめて移動させる。
    if (delivery.disclosure) {
      parts.push({
        text: formatDisclosureText(displayName, delivery.disclosure),
      });
    }
    parts.push(fileDataPart);
    parts.push(...additionalParts);
    parts.push(...transcriptParts);
    // 【補足】Part が fileData 1 つだけなら配列ではなく単体で返す（従来の読み込み結果の形に合わせる）。
    const llmContent = parts.length === 1 ? fileDataPart : parts;
    return {
      llmContent,
      returnDisplay: `Read ${delivery.recognized.modality} file (omni upload): ${relativePathForDisplay}`,
      tokenEstimate: delivery.tokenEstimate,
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw err;
    // Fail closed: no silent fallback to inline base64 — a fallback would
    // resurrect the 10MB cap surprise and mislead the user into thinking
    // the model saw the original media.
    //
    // Both llmContent AND error are model-visible: on READ_CONTENT_FAILURE
    // the scheduler puts `error` (not the sanitized llmContent) into the
    // functionResponse, so an unsanitized message here would leak the
    // absolute path on every failed read_file. Sanitize once, use twice,
    // and name the file by displayName rather than its real path.
    // fail closed: インライン base64 への黙ったフォールバックはしない — フォールバックすると 10MB 上限の
    // 驚きが復活し、モデルが元のメディアを見たとユーザーに誤解させてしまう。
    //
    // llmContent と error の「両方」がモデルに見える: READ_CONTENT_FAILURE の場合、スケジューラーは
    // （除去済みの llmContent ではなく）`error` を functionResponse に入れるので、ここで除去していない
    // メッセージを使うと、read_file が失敗するたびに絶対パスが漏れてしまう。1 回除去して 2 回使い、
    // ファイルは実パスではなく displayName で呼ぶ。
    const message = sanitizeErrorMessage(err, [filePath]);
    return {
      llmContent: `[Omni media delivery failed for ${displayName}: ${message}]`,
      returnDisplay: `Failed to deliver media via omni upload: ${relativePathForDisplay}`,
      error: `Omni media delivery failed: ${displayName}: ${message}`,
      errorType: ToolErrorType.READ_CONTENT_FAILURE,
    };
  }
}

/** Effective download byte ceiling — never above the upload channel cap
 * (downloading more than can be delivered is pointless), including when
 * `omni.ingestion.localization.url.maxFileBytes` is explicitly configured
 * higher. */
// 実効的なダウンロードのバイト上限 — アップロードチャネルの上限を決して超えない（配信できる以上に
// ダウンロードしても無意味）。`omni.ingestion.localization.url.maxFileBytes` が明示的により大きく
// 設定されている場合も同様。
// 【補足】呼び出し元: packages/cli/src/ui/hooks/atCommandProcessor.ts（downloadMediaUrl の maxBytes）。
export function effectiveMaxDownloadFileBytes(config: Config): number {
  const uploadCap = effectiveMaxUploadFileBytes(config);
  const configured = config.getOmniUrlDownloadMaxFileBytes?.();
  if (configured !== undefined && configured > 0) {
    return Math.min(configured, uploadCap);
  }
  return uploadCap;
}

// Re-anchoring is reached from the CLI's `@`-reference funnel, which already
// loads this module dynamically for every other omni call it makes. Kept off
// the ROOT barrel deliberately: that barrel is statically imported across the
// CLI, and every module added to its graph regroups esbuild's chunks — which
// is how the ACP agent's static closure acquired iconv-lite's 550 KB of
// encoding tables (scripts/check-serve-fast-path-bundle.js caught it).
// 再アンカーは CLI の `@` 参照の取り込み口から到達する。そこは他のすべての omni 呼び出しのために
// このモジュールをすでに動的に読み込んでいる。意図的にルートのバレルには載せない: そのバレルは CLI 全体で
// 静的に import されており、そのグラフにモジュールを追加するたびに esbuild のチャンク分割が組み変わる —
// それが原因で ACP エージェントの静的な閉包が iconv-lite の 550 KB のエンコーディング表を抱え込んだ
// （scripts/check-serve-fast-path-bundle.js が検出した）。
export { reanchorRememberedMedia } from './memory-recall.js';

// Trajectory export (S6): a pure reader over transcript + memory.json,
// exposed through the omni door for the wrapper script and E2E tests.
// 軌跡のエクスポート（S6）: 会話記録＋memory.json を読むだけの純粋な読み手で、ラッパースクリプトと
// E2E テストのために omni の入口から公開している。
export {
  exportOmniTrajectory,
  serializeOmniTrajectory,
  writeOmniTrajectoryJsonl,
  type OmniTrajectoryRecord,
  type OmniTrajectoryTurnRecord,
  type OmniTrajectoryExecutionRecord,
  type OmniTrajectoryFileRecord,
} from './export.js';

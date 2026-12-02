/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール結果（tool result）に含まれる画像/音声/動画の
// インライン base64 Part を、omni 配信パイプライン（判定 → guard → ストア → アップロード）に
// 通して oss:// の fileData Part に変換する processToolResultOmniMedia() を提供する。
// 呼び出し元（2 つの物理的な取り込み口）:
// - packages/core/src/core/coreToolScheduler.ts（ツール実行完了時、動的 import）
// - packages/cli/src/acp-integration/session/Session.ts の runTool（ACP 経由）
// 1 件の失敗で全体を失敗させず、その Part はインラインのまま（サイズ制限して）残すのが基本方針。

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  clampInlineMediaPart,
  getMaxInlineMediaBytes,
  TOOL_RESULT_MEDIA_REMEDY,
} from '../core/inlineMediaLimit.js';
import {
  boundImageBuffer,
  ImageViewError,
  sniffBoundableImageMime,
} from '../utils/image-view.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  buildAdditionalMediaParts,
  buildTranscriptParts,
  isOmniDeliveryActive,
  processMediaForOmniDelivery,
} from './index.js';
import {
  formatDisclosureText,
  formatOmissionText,
  formatResourceHandleText,
} from './disclosure.js';
import { OmniTransportGuardError } from './guard.js';
import { OmniObjectStore, prepareOmniDownloadsDir } from './storage.js';
import { sniffMediaType } from './recognition.js';
import { captureFixedPolicyHookStopReporter } from './policy/fixed-policy-hook-stop.js';

const debugLogger = createDebugLogger('omni:tool-result');

/** Upload-count budget per tool result (excess parts stay inline). （ツール結果 1 件あたりのアップロード件数予算。超過分はインラインのまま） */
const MAX_UPLOADS_PER_TOOL_RESULT = 8;
/** Aggregate upload-byte budget per tool result. （ツール結果 1 件あたりのアップロード合計バイト予算） */
const MAX_UPLOAD_BYTES_PER_TOOL_RESULT = 128 * 1024 * 1024;

/**
 * Bound a part the funnel keeps inline. Producers skip their inline clamp
 * under omni delivery because this funnel takes the bytes over, which only
 * holds on the upload branches; every decline exit bounds here instead. An
 * image the renderer can output is first brought to the shared visual budget,
 * then any part is held to the inline limit. Uploaded parts never get here.
 *
 * 日本語
 * この取り込み経路がインラインのまま残す Part のサイズを制限する。生成側（ツール）は omni
 * 配信中はこの経路がバイト列を引き受けるという前提でインラインの切り詰めを省略するが、
 * その前提が成り立つのはアップロードする分岐だけである。そこで、アップロードを見送る
 * すべての出口でここで制限をかける。レンダラーが出力できる画像はまず共通の視覚予算まで
 * 縮小し、その後どの Part もインライン上限内に収める。アップロードされた Part はここに来ない。
 */
async function boundDeclinedInlinePart(
  part: Part,
  bytes: Buffer,
  signal: AbortSignal,
): Promise<Part> {
  const inline = part.inlineData;
  if (!inline?.data) return part;
  const inlineByteCeiling = getMaxInlineMediaBytes();
  let boundedPart = part;
  if (sniffBoundableImageMime(bytes.subarray(0, 12))) {
    try {
      const view = await boundImageBuffer(
        bytes,
        `tool-result media (${inline.mimeType ?? 'unknown'})`,
        signal,
        inlineByteCeiling,
      );
      if (view) {
        boundedPart = {
          inlineData: {
            ...inline,
            data: view.bytes.toString('base64'),
            mimeType: view.mimeType,
          },
        };
      }
    } catch (error) {
      if (!(error instanceof ImageViewError)) {
        throw error;
      }
      debugLogger.debug(
        `tool-result media kept inline could not be bounded: ${error.message}`,
      );
    }
  }
  return clampInlineMediaPart(
    boundedPart,
    inlineByteCeiling,
    TOOL_RESULT_MEDIA_REMEDY,
  );
}

/**
 * Second normalization trigger point (design §5.2/§8.2): tool-result media
 * flows through the same recognize → guard → store → upload pipeline as
 * user input, converting inline base64 Parts into oss:// fileData Parts.
 *
 * Invoked from BOTH physical funnels — CoreToolScheduler's terminal sites
 * and ACP Session.runTool — as a sibling of the vision-bridge processing
 * (never mixed into it: converted fileData parts are invisible to
 * isImagePart, so the bridge correctly skips them).
 *
 * Contract mirrors processToolResultImages:
 * - returns the ORIGINAL array identity when nothing changed (callers use
 *   `response !== convertedResponse` to decide whether to recompute
 *   content-length accounting);
 * - failure of any single part leaves that part inline (tool results were
 *   produced locally and already fit in memory — degrading to the S1-era
 *   inline behavior is safe here, unlike user-input delivery where inline
 *   silently violates the size contract; the failure is logged) — EXCEPT
 *   transport-guard rejections, which are policy verdicts rather than
 *   transfer failures: those parts are withheld with a text placeholder,
 *   never delivered inline (that would bypass the enabled guard);
 * - a part kept inline by any decline exit is bounded first
 *   (`boundDeclinedInlinePart`);
 * - user aborts propagate.
 *
 * 日本語
 * 2 つ目の正規化トリガーポイント（設計 §5.2/§8.2）: ツール結果のメディアは、ユーザー入力と
 * 同じ 判定 → guard → ストア → アップロード のパイプラインを通り、インラインの base64 Part を
 * oss:// の fileData Part に変換する。
 *
 * 「両方の」物理的な取り込み口 — CoreToolScheduler の終端箇所と ACP の Session.runTool —
 * から、vision-bridge 処理の兄弟として呼ばれる（それに混ぜることはない: 変換後の fileData
 * Part は isImagePart から見えないので、ブリッジは正しくそれらをスキップする）。
 *
 * 契約は processToolResultImages と同じ:
 * - 何も変わらなければ「元の配列と同一の参照」を返す（呼び出し元は
 *   `response !== convertedResponse` でコンテンツ長の再計算が必要かを判断する）;
 * - 個々の Part の失敗はその Part をインラインのまま残す（ツール結果はローカルで生成され、
 *   すでにメモリに収まっている — S1 時代のインライン動作に劣化させても安全である。
 *   ユーザー入力の配信ではインラインにすると黙ってサイズ契約を破ってしまうのとは異なる。
 *   失敗はログに残す）— ただし transport-guard による拒否は「例外」で、これは転送の失敗では
 *   なくポリシーの判定なので、その Part はテキストのプレースホルダーに置き換えて差し控え、
 *   決してインラインで配信しない（それでは有効な guard を迂回してしまう）;
 * - 見送りのどの出口でインラインに残す Part も、先にサイズ制限をかける
 *   （`boundDeclinedInlinePart`）;
 * - ユーザーの中断は伝播させる。
 */
export async function processToolResultOmniMedia(
  responseParts: Part[],
  config: Config,
  signal: AbortSignal,
): Promise<Part[]> {
  if (!isOmniDeliveryActive(config)) return responseParts;

  const modalities = config.getContentGeneratorConfig?.()?.modalities ?? {};
  let changed = false;
  // Per-tool-result upload budget: a malicious/compromised tool must not
  // be able to fan out an unbounded number of uploads (cost/quota burn,
  // multi-minute stalls) from a single result. Parts over budget stay
  // inline (safe: they were produced locally and already fit in memory).
  // ツール結果ごとのアップロード予算: 悪意のある/侵害されたツールが、1 つの結果から無制限の
  // アップロード（コスト/クォータの浪費、数分に及ぶ停止）を発生させられてはならない。
  // 予算を超えた Part はインラインのまま残す（安全: ローカルで生成され、すでにメモリに収まっている）。
  // 【補足】changed / uploadsRemaining などは下のクロージャ（keepInline, convertPart）から
  // 書き換えられる共有状態。Part は順次（for + await）処理されるので競合はしない。
  let uploadsRemaining = MAX_UPLOADS_PER_TOOL_RESULT;
  let uploadBytesRemaining = MAX_UPLOAD_BYTES_PER_TOOL_RESULT;

  /** Keep-inline exit for a part the funnel declines to upload. （取り込み経路がアップロードを見送る Part のための「インラインのまま残す」出口） */
  const keepInline = async (part: Part, bytes: Buffer): Promise<Part[]> => {
    const kept = await boundDeclinedInlinePart(part, bytes, signal);
    if (kept !== part) changed = true;
    return [kept];
  };

  /** Returns the replacement Parts for one Part: `[part]` (unchanged),
   * `[fileData]`, or `[disclosureText, fileData]` when a fixed policy
   * degraded the media — the disclosure must sit IMMEDIATELY before its
   * media part (decision D8) so converters can move the pair together.
   * （1 つの Part に対する置換後の Part 群を返す: `[part]`（変更なし）、`[fileData]`、または
   * 固定ポリシーがメディアを劣化させた場合は `[開示テキスト, fileData]` — 開示文はそのメディア
   * Part の「直前」に置かなければならない（設計判断 D8）。変換器がペアをまとめて移動できるように。）
   * 【補足】実際には、セッションのリソースハンドル、追加メディア、文字起こし Part も加わり、
   * 順序は [ハンドル, 開示文, fileData, 追加メディア..., 文字起こし...] になる。 */
  const convertPart = async (part: Part): Promise<Part[]> => {
    const inline = part.inlineData;
    if (!inline?.data || !inline.mimeType) return [part];
    const top = inline.mimeType.split('/')[0];
    if (top !== 'image' && top !== 'audio' && top !== 'video') return [part];

    // Sniff the decoded bytes before touching disk — non-media or
    // unsupported containers stay inline untouched. The SNIFFED modality
    // is the authoritative gate: a part declared audio/* whose bytes are
    // actually a video container must not slip past a video-disabled
    // config on the strength of its declared MIME type.
    // ディスクに触れる前にデコード済みバイト列をスニッフィングする — メディアでないもの、
    // 非対応コンテナはそのままインラインに残す。スニッフィングで得たモダリティが正とする
    // ゲート: audio/* と宣言されていてもバイト列が実際は動画コンテナである Part を、宣言された
    // MIME タイプを根拠に、動画が無効な設定をすり抜けさせてはならない。
    const bytes = Buffer.from(inline.data, 'base64');
    const sniffed = sniffMediaType(bytes.subarray(0, 4096));
    if (!sniffed) return keepInline(part, bytes);
    if (!modalities[sniffed.modality]) {
      return keepInline(part, bytes);
    }
    if (uploadsRemaining <= 0 || bytes.length > uploadBytesRemaining) {
      debugLogger.debug(
        `tool-result media budget exhausted; keeping part inline (${bytes.length} bytes)`,
      );
      return keepInline(part, bytes);
    }

    // Everything from staging-dir setup onward sits inside the try: mkdir
    // itself can fail (ENOSPC, EACCES on ~/.qwen, ~/.qwen/omni existing as a
    // regular file → ENOTDIR), and the contract is that failure of any single
    // part leaves THAT part inline — not that the whole tool result rejects,
    // which would report a tool that succeeded as failed.
    // ステージングディレクトリの用意以降はすべて try の中: mkdir 自体が失敗しうる（ENOSPC、
    // ~/.qwen での EACCES、~/.qwen/omni が通常ファイルとして存在 → ENOTDIR）し、契約は
    // 「個々の Part の失敗はその Part をインラインに残す」ことであって、ツール結果全体を
    // reject することではない — それでは成功したツールを失敗と報告してしまう。
    const store = new OmniObjectStore(config.storage.getQwenDir());
    let tempPath: string | undefined;
    // Hoisted out of the try: the guard-rejection path below names the part
    // in the handle annotation it emits.
    // try の外へ巻き上げている: 下の guard 拒否の経路が、出力するハンドル注記でこの Part の名前を使うため。
    const displayName = inline.displayName ?? `tool-media.${top}`;
    try {
      // Symlink-guarded (fail closed → this part stays inline): a link
      // planted at downloads/ would redirect the write outside the store.
      // シンボリックリンク対策済み（フェイルクローズ → この Part はインラインに残る）:
      // downloads/ に仕込まれたリンクは、書き込みをストアの外へ向けてしまうため。
      const stagingDir = await prepareOmniDownloadsDir(
        path.join(store.getOmniRootDir(), 'downloads'),
      );
      tempPath = path.join(
        stagingDir,
        `${randomBytes(8).toString('hex')}.part`,
      );
      await fs.writeFile(tempPath, bytes, { mode: 0o600 });
      const delivery = await processMediaForOmniDelivery(tempPath, config, {
        expectedModality: sniffed.modality,
        signal,
        displayName,
        origin: 'tool',
        onHookStop: captureFixedPolicyHookStopReporter(),
      });
      // §6.2/D8 ordering contract documented on buildTranscriptParts.
      // §6.2/D8 の順序契約は buildTranscriptParts に記載されている。
      const transcriptParts: Part[] = buildTranscriptParts(
        displayName,
        delivery.transcripts,
      );
      // Additional media Parts (multi-output fixed policies): follow the
      // primary media slot in every branch below. Each non-omitted extra
      // is a real upload the pipeline already performed — charge it
      // against the per-result upload-count budget so a multi-output
      // policy cannot multiply a tool result's fan-out past the cap
      // (extras carry no byte size, so only the count budget applies).
      // 追加のメディア Part（複数出力の固定ポリシー）: 下のどの分岐でも主メディアの枠の後に続く。
      // 除外されていない追加分はそれぞれ、パイプラインが既に実行した実際のアップロードである —
      // 結果ごとのアップロード件数予算から差し引き、複数出力ポリシーがツール結果の広がりを
      // 上限以上に増やせないようにする（追加分はバイトサイズを持たないので件数予算だけを適用）。
      const additionalParts: Part[] = buildAdditionalMediaParts(
        displayName,
        delivery.additionalMedia,
      );
      uploadsRemaining -=
        delivery.additionalMedia?.filter((e) => !e.omission).length ?? 0;
      // Session resource handle (M §5.2): leads the replacement group in
      // every branch, keeping the disclosure's D8 adjacency to the media
      // part intact.
      // セッションのリソースハンドル（M §5.2）: どの分岐でも置換グループの先頭に置き、
      // 開示文とメディア Part の D8 の隣接関係を崩さない。
      const handleParts: Part[] = delivery.resourceId
        ? [
            {
              text: formatResourceHandleText(displayName, delivery.resourceId),
            },
          ]
        : [];
      if (delivery.omission) {
        // Explicit omission (policy design §10.2): the transport guard
        // could not bring the part within limits even after the guard
        // policies ran — the media is withheld, the notice stands in for
        // it, and nothing was uploaded FOR THE PRIMARY (uploaded extras
        // were already charged above).
        // 明示的な除外（ポリシー設計 §10.2）: guard ポリシーを実行した後でも transport guard が
        // Part を上限内に収められなかった — メディアは差し控えられ、通知がその代わりになり、
        // 「主メディアについては」何もアップロードされていない（アップロード済みの追加分は
        // 上で既に差し引いた）。
        changed = true;
        return [
          ...handleParts,
          { text: formatOmissionText(displayName, delivery.omission.reason) },
          ...additionalParts,
          ...transcriptParts,
        ];
      }
      if (!delivery.fileUri && transcriptParts.length > 0) {
        // Pure-transcript delivery (§6.2): the policies replaced the media
        // with text-only deliverables — nothing was uploaded for the
        // primary (uploaded extras were already charged above). The
        // primary disclosure (chained prior lossy steps, decision D8)
        // still renders: the transcript was derived through those steps.
        // 文字起こしのみの配信（§6.2）: ポリシーがメディアをテキストだけの成果物に置き換えた —
        // 主メディアについては何もアップロードされていない（アップロード済みの追加分は上で
        // 差し引いた）。主メディアの開示文（連鎖した過去の非可逆ステップ、設計判断 D8）は
        // それでも出力する: 文字起こしはそれらのステップを経て得られたものだから。
        changed = true;
        return delivery.disclosure
          ? [
              ...handleParts,
              { text: formatDisclosureText(displayName, delivery.disclosure) },
              ...additionalParts,
              ...transcriptParts,
            ]
          : [...handleParts, ...additionalParts, ...transcriptParts];
      }
      changed = true;
      uploadsRemaining--;
      uploadBytesRemaining -= bytes.length;
      const fileDataPart: Part = {
        fileData: {
          fileUri: delivery.fileUri,
          mimeType: delivery.mimeType,
          displayName,
        },
      };
      return delivery.disclosure
        ? [
            ...handleParts,
            { text: formatDisclosureText(displayName, delivery.disclosure) },
            fileDataPart,
            ...additionalParts,
            ...transcriptParts,
          ]
        : [
            ...handleParts,
            fileDataPart,
            ...additionalParts,
            ...transcriptParts,
          ];
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof OmniTransportGuardError) {
        // A guard rejection is a policy verdict, not a transfer failure —
        // keeping the part inline would deliver the exact bytes the guard
        // was configured to reject (at greater request cost than the
        // upload). Withhold the media and say so; the inline-degradation
        // rationale ("produced locally, already in memory") covers only
        // failures of the *transfer*.
        // guard による拒否はポリシーの判定であって転送の失敗ではない — Part をインラインに
        // 残すと、guard が拒否するよう設定されたまさにそのバイト列を（アップロードより高い
        // リクエストコストで）配信してしまう。メディアを差し控え、その旨を伝える。インライン
        // 劣化の根拠（「ローカルで生成され、すでにメモリにある」）は「転送」の失敗にしか当てはまらない。
        changed = true;
        // The source was bound before the guard ruled, and the omission
        // branch with the identical "over-limit, withheld" verdict does
        // disclose its handle — so withholding it here would be the one
        // path that strands a resource the session already recorded.
        // ソースは guard が判定する前にバインド済みであり、同じ「上限超過、差し控え」の判定を
        // 下す除外分岐はハンドルを開示している — ここでそれを伏せると、セッションが既に記録した
        // リソースを置き去りにする唯一の経路になってしまう。
        return [
          ...(err.sessionResourceId
            ? [
                {
                  text: formatResourceHandleText(
                    displayName,
                    err.sessionResourceId,
                  ),
                },
              ]
            : []),
          {
            text: `[Tool media part withheld by the omni transport guard: ${err.message}]`,
          },
        ];
      }
      debugLogger.debug(
        `tool-result media upload failed, keeping inline: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return keepInline(part, bytes);
    } finally {
      if (tempPath !== undefined) {
        await fs.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  };

  // 【補足】トップレベルの Part と、functionResponse.parts にネストした Part の両方を変換する。
  // ネスト側は同じ配列内で置き換え（開示文の隣接関係を保つため）、変化があったときだけ
  // 新しいオブジェクトを作る（イミュータブルな更新）。
  const result: Part[] = [];
  for (const part of responseParts) {
    const nested = part.functionResponse?.parts;
    if (Array.isArray(nested) && nested.length > 0) {
      const convertedNested: Part[] = [];
      let nestedChanged = false;
      for (const nestedPart of nested as Part[]) {
        const converted = await convertPart(nestedPart);
        if (converted.length !== 1 || converted[0] !== nestedPart) {
          nestedChanged = true;
        }
        convertedNested.push(...converted);
      }
      if (nestedChanged) {
        result.push({
          ...part,
          functionResponse: {
            ...part.functionResponse,
            parts: convertedNested,
          },
        } as Part);
        changed = true;
      } else {
        result.push(part);
      }
      continue;
    }
    result.push(...(await convertPart(part)));
  }

  return changed ? result : responseParts;
}

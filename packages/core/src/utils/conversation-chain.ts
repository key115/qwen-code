/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from '../services/chatRecordingService.js';
import {
  isTranscriptConversationRecord,
  selectTranscriptLeaf,
  walkTranscriptUuidChain,
  type TranscriptRecordInput,
} from './transcript-records.js';

// 【補足】このファイルの役割: セッションログ（JSONL のチャット記録）は各レコードが parentUuid で
// 親を指すツリー構造になっている（/rewind や分岐でツリーになる）。ここではそれを
// 「ルート→最新の葉（leaf）」の一直線の uuid 列に変換する。実際の走査は
// ./transcript-records.ts の selectTranscriptLeaf / walkTranscriptUuidChain に委譲している。
// 主な呼び出し元: packages/core/src/agents/background-agent-resume.ts（バックグラウンドエージェントの再開時）。

/**
 * A break in the persisted parentUuid chain: a record whose `parentUuid` is
 * non-null but points at a uuid that does not exist anywhere in the file.
 *
 * This happens when a middle segment of the session log is physically lost
 * (storage rollback, relocation, or a dropped write) while later turns keep
 * referencing the now-missing tail. Walking from the newest leaf stops at the
 * break, so everything before it is unreachable.
 *
 * The chain walk records the break here (with `detectGaps`) so the surface can
 * render a visible "history incomplete" marker instead of silently truncating.
 * It deliberately does NOT reconstruct the earlier records: read-side, a
 * missing parent is indistinguishable from a lost `/rewind` marker (where the
 * "earlier" turns are ones the user deliberately discarded), so stitching them
 * back could resurrect deleted content. Safe recovery requires durable
 * write-side metadata and is tracked separately.
 *
 * 日本語
 * 永続化された parentUuid チェーンの切れ目。`parentUuid` が null ではないのに、
 * ファイル内のどこにも存在しない uuid を指しているレコードを表す。
 *
 * セッションログの途中部分が物理的に失われた（ストレージのロールバック、移動、書き込みの欠落）
 * にもかかわらず、後続のターンが失われた末尾を参照し続けている場合に発生する。最新の葉から
 * たどると切れ目で止まるので、それより前はすべて到達不能になる。
 *
 * チェーン走査は（`detectGaps` 指定時に）ここに切れ目を記録し、画面側が黙って切り詰める代わりに
 * 「履歴が不完全」という目に見えるマーカーを表示できるようにする。それより前のレコードを
 * 再構築することは意図的に行わない。読み取り側からは、親の欠落と `/rewind` マーカーの喪失
 * （その場合の「前の」ターンはユーザーが意図的に破棄したもの）を区別できないため、
 * つなぎ直すと削除済みの内容を復活させてしまうおそれがある。安全な復旧には書き込み側の
 * 永続的なメタデータが必要で、別途対応予定となっている。
 */
export interface HistoryGap {
  /** The record whose parent was missing (the UI anchors the marker here). （親が見つからなかったレコード。UI はここにマーカーを付ける。） */
  childUuid: string;
  /** The parentUuid value that could not be found in the file. （ファイル内で見つからなかった parentUuid の値。） */
  missingParentUuid: string;
}

// 【補足】buildOrderedUuidChain の戻り値。
export interface OrderedChainResult {
  /** Uuids in root→leaf order (the reachable tail island only). （ルート→葉の順の uuid 列。到達可能な末尾側の「島」のみ。） */
  uuids: string[];
  /** Detected chain breaks. Empty for healthy sessions. （検出されたチェーンの切れ目。正常なセッションでは空。） */
  gaps: HistoryGap[];
}

export interface BuildOrderedChainOptions {
  /** Start the walk from this uuid instead of the last physical record. （物理的に最後のレコードではなく、この uuid から走査を開始する。） */
  leafUuid?: string;
  /**
   * When true, a walk that stops on a physically-missing parent records a
   * {@link HistoryGap} so the surface can surface a marker. It does NOT stitch
   * an earlier island back on — see the HistoryGap docstring for why that is
   * unsafe read-side. Off by default so callers that want the raw active branch
   * (e.g. fork) keep today's behavior exactly.
   *
   * 日本語
   * true の場合、物理的に存在しない親で走査が止まったときに {@link HistoryGap} を記録し、
   * 画面側でマーカーを表示できるようにする。前の島をつなぎ直すことはしない（読み取り側でそれが
   * 危険な理由は HistoryGap の説明を参照）。既定は off で、生のアクティブな分岐だけが欲しい
   * 呼び出し元（例: fork）の現在の挙動をそのまま保つ。
   */
  detectGaps?: boolean;
}

/**
 * Linearizes tree-structured session records into an ordered uuid chain by
 * walking `parentUuid` back from the newest leaf to a null root.
 *
 * On a genuinely missing parent the walk stops (as it always has). With
 * `detectGaps` it additionally records the break so the caller can mark it;
 * it never guesses an earlier island to reconnect.
 *
 * 日本語
 * ツリー構造のセッションレコードを、最新の葉から `parentUuid` を null のルートまで
 * さかのぼることで、順序付きの uuid チェーンに一直線化する。
 *
 * 親が本当に存在しない場合は（従来どおり）走査を止める。`detectGaps` 指定時は加えて切れ目を
 * 記録し、呼び出し元が印を付けられるようにする。前の島を推測してつなぎ直すことは決してしない。
 *
 * 【補足】処理の流れ:
 * 1. 会話レコード（メタ情報用の system レコード等を除く）を uuid → 最初に出現したレコードの Map にする
 *    （同じ uuid が重複して書かれた場合は最初のものを採用）。
 * 2. selectTranscriptLeaf で開始する葉を決める（leafUuid 指定がなければ最後の会話レコード）。
 * 3. walkTranscriptUuidChain で親をたどり、ルート→葉順の uuids と切れ目 gaps を得る。
 * `opts?.detectGaps ?? false` は「opts が undefined、または detectGaps が null/undefined なら false」の意味。
 */
export function buildOrderedUuidChain(
  records: ChatRecord[],
  opts?: BuildOrderedChainOptions,
): OrderedChainResult {
  if (records.length === 0) return { uuids: [], gaps: [] };

  const detectGaps = opts?.detectGaps ?? false;

  const transcriptRecords: TranscriptRecordInput[] = records;
  const firstByUuid = new Map<string, TranscriptRecordInput>();
  for (const r of records) {
    if (isTranscriptConversationRecord(r) && !firstByUuid.has(r.uuid)) {
      firstByUuid.set(r.uuid, r);
    }
  }
  const startUuid = selectTranscriptLeaf(transcriptRecords, opts?.leafUuid);
  if (!startUuid) return { uuids: [], gaps: [] };
  const chain = walkTranscriptUuidChain(startUuid, (uuid) =>
    firstByUuid.get(uuid),
  );
  return {
    uuids: [...chain.uuids],
    gaps: detectGaps ? [...chain.gaps] : [],
  };
}

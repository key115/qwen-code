/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  prepareTranscriptRecords,
  TranscriptRecordPreparationError,
} from '@qwen-code/qwen-code-core/transcriptRecords';
import { createTranscriptReplayMachine } from '@qwen-code/acp-bridge/transcriptReplay';
import type { DaemonEvent } from '../types.js';
import { normalizeDaemonEvent } from './normalizer.js';
import {
  createDaemonTranscriptState,
  finalizeOfflineDaemonTranscriptState,
  reduceDaemonTranscriptEvents,
} from './transcript.js';
import type { DaemonTranscriptBlock } from './types.js';

// 【補足】このファイルの役割:
// ディスクに保存されたチャット記録（ChatRecord の配列、JSONL の各行）を、デーモン UI と同じ
// 「トランスクリプトブロック（DaemonTranscriptBlock = 画面に表示する 1 単位）」の配列へ変換（射影 projection）する。
// ライブのセッションではイベントが SSE で流れてくるが、ここでは保存記録から同じイベント列を
// 再生成し、ライブ表示と同じリデューサー（reduceDaemonTranscriptEvents）に通すことで、
// オフライン表示・エクスポートでもライブと同じ見た目を得る。
// 主な呼び出し元: packages/cli/src/ui/utils/export/export-transcript-document.ts（会話のエクスポート）、
// packages/cli/src/acp-integration/session/acp-display-translation-rows.ts。
// SDK 公開窓口は daemon/transcript.ts（`@qwen-code/sdk/daemon/transcript`）。

// 【補足】変換オプション。leafUuid は会話が分岐している場合にどの末端（葉）までの経路を
// 表示するかの指定、maxBlocks は出力するブロック数の上限。

export interface ChatRecordTranscriptOptions {
  readonly leafUuid?: string;
  readonly maxBlocks?: number;
}

// 【補足】変換中に見つかった問題の診断情報。affectsCompleteness が true なら
// 「出力が元の記録を完全には表していない」ことを意味する（complete=false の原因になる）。
export interface TranscriptProjectionDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly affectsCompleteness: boolean;
  readonly recordIndex?: number;
  readonly recordId?: string;
  readonly path?: string;
}

// 【補足】変換結果。blocks が表示用ブロック、complete は欠落なしで変換できたか、
// truncated は上限により切り詰めたか。
export interface ChatRecordTranscriptProjection {
  readonly blocks: readonly DaemonTranscriptBlock[];
  readonly diagnostics: readonly TranscriptProjectionDiagnostic[];
  readonly complete: boolean;
  readonly truncated: boolean;
}

// 【補足】入力自体が不正なときのエラーコード（配列でない / maxBlocks 不正 / 指定の葉が無い /
// 複数セッションの記録が混在）。
export type TranscriptProjectionInputErrorCode =
  | 'invalid_records'
  | 'invalid_max_blocks'
  | 'leaf_not_found'
  | 'mixed_session_ids';

export class TranscriptProjectionInputError extends TypeError {
  constructor(
    readonly code: TranscriptProjectionInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscriptProjectionInputError';
  }
}

// 【補足】変換の本体。手順:
//   1. 入力チェック（records が配列か、maxBlocks が正の整数か）
//   2. core の prepareTranscriptRecords() で記録を整理（分岐から leafUuid までの経路を選ぶ、欠落（gap）を検出）。
//      core のエラーは SDK 側の TranscriptProjectionInputError に包み直す
//   3. 空のトランスクリプト状態を作る（切り詰めが起きたら診断を追加するコールバック付き）
//   4. acp-bridge の再生マシン（createTranscriptReplayMachine）で各記録を ACP の session_update に変換
//   5. それを DaemonEvent の形に包み → normalizeDaemonEvent で UI イベント化 → リデューサーで状態に反映
//   6. 最後に finalize で未完了の要素（実行中のままのツールなど）をオフライン用に確定させる
// now: 0 を渡しているのは、オフライン変換では現在時刻に依存しない決定的な結果にするため【推測】。
export function projectChatRecordsToDaemonTranscript(
  records: readonly unknown[],
  options: ChatRecordTranscriptOptions = {},
): ChatRecordTranscriptProjection {
  if (!Array.isArray(records)) {
    throw new TranscriptProjectionInputError(
      'invalid_records',
      'Transcript records must be an array.',
    );
  }
  if (
    options.maxBlocks !== undefined &&
    (!Number.isSafeInteger(options.maxBlocks) || options.maxBlocks <= 0)
  ) {
    throw new TranscriptProjectionInputError(
      'invalid_max_blocks',
      'maxBlocks must be a positive safe integer.',
    );
  }

  let prepared: ReturnType<typeof prepareTranscriptRecords>;
  try {
    prepared = prepareTranscriptRecords(records, {
      ...(options.leafUuid !== undefined ? { leafUuid: options.leafUuid } : {}),
    });
  } catch (error) {
    if (error instanceof TranscriptRecordPreparationError) {
      throw new TranscriptProjectionInputError(error.code, error.message);
    }
    throw error;
  }

  // 【補足】同じ診断を重複して追加しないよう、キー（code・記録位置・ID・パス）を Set で管理する。
  const diagnostics: TranscriptProjectionDiagnostic[] = [
    ...prepared.diagnostics,
  ];
  const diagnosticKeys = new Set(
    diagnostics.map((item) => diagnosticKey(item)),
  );
  const addDiagnostic = (diagnostic: TranscriptProjectionDiagnostic): void => {
    const key = diagnosticKey(diagnostic);
    if (diagnosticKeys.has(key)) return;
    diagnosticKeys.add(key);
    diagnostics.push(diagnostic);
  };

  const maxBlocks = options.maxBlocks ?? Number.MAX_SAFE_INTEGER;
  let truncated = false;
  let state = createDaemonTranscriptState({
    maxBlocks,
    // Trim-free by bytes: this offline/export projection's only documented
    // truncation knob is `maxBlocks`. The retention byte budget exists for
    // the LIVE session window; applying it here would silently evict older
    // blocks from rendered/exported transcripts whose `maxBlocks` never
    // limited them, and the truncation diagnostic would misname maxBlocks as
    // the cause.
    //
    // 日本語
    // バイト数による削減はしない: このオフライン/エクスポート用の変換で文書化された切り詰めの
    // つまみは `maxBlocks` だけである。保持バイト数の予算はライブセッションの表示範囲のためのもので、
    // ここで適用すると、`maxBlocks` では制限されていなかった古いブロックが表示/エクスポート結果から
    // 黙って消え、しかも切り詰めの診断が原因を誤って maxBlocks だと報告してしまう。
    maxRetainedBytes: Number.POSITIVE_INFINITY,
    now: 0,
    onTruncation: (detail) => {
      truncated = true;
      addDiagnostic({
        code:
          detail.kind === 'blocks'
            ? 'transcript_blocks_truncated'
            : 'transcript_text_truncated',
        severity: 'warning',
        message:
          detail.kind === 'blocks'
            ? 'Older transcript blocks were removed by maxBlocks.'
            : 'A transcript text block exceeded the safe character limit.',
        affectsCompleteness: true,
        ...(detail.sourceRecordIds?.[0]
          ? { recordId: detail.sourceRecordIds[0] }
          : {}),
        ...(detail.blockId ? { path: `blocks.${detail.blockId}` } : {}),
      });
    },
  });
  const machine = createTranscriptReplayMachine({
    gaps: prepared.gaps,
    onDiagnostic: addDiagnostic,
  });

  // 【補足】再生マシンが出力した ACP の更新（update）を 1 件ずつ、ライブと同じ経路で状態に反映する関数。
  const consume = (
    emissions: Iterable<{
      readonly update: unknown;
    }>,
  ): void => {
    for (const emission of emissions) {
      const event: DaemonEvent = {
        v: 1,
        type: 'session_update',
        data: { update: emission.update },
      };
      const uiEvents = normalizeDaemonEvent(event);
      state = reduceDaemonTranscriptEvents(state, uiEvents, {
        maxBlocks,
        now: 0,
      });
    }
  };

  for (const record of prepared.records) consume(machine.project(record));
  consume(machine.finalize());
  state = finalizeOfflineDaemonTranscriptState(state);

  const complete =
    !truncated &&
    !diagnostics.some((diagnostic) => diagnostic.affectsCompleteness);
  return {
    blocks: state.blocks,
    diagnostics,
    complete,
    truncated,
  };
}

// 【補足】診断の重複判定用キー。配列を JSON 文字列化して 1 つの文字列にまとめる。
function diagnosticKey(diagnostic: TranscriptProjectionDiagnostic): string {
  return JSON.stringify([
    diagnostic.code,
    diagnostic.recordIndex,
    diagnostic.recordId,
    diagnostic.path,
  ]);
}

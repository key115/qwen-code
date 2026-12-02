/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import type { FileHistorySnapshot } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import type {
  HistoryItem,
  HistoryItemUser,
  HistoryItemWithoutId,
} from '../types.js';
import type { RestoreOption } from '../components/RewindSelector.js';
import { t } from '../../i18n/index.js';
import {
  computeApiTruncationIndex,
  isRetainedUserTurn,
} from './historyMapping.js';
import { expandCollapsedHistory } from './resumeHistoryUtils.js';
import { recoalesceFindingsHistoryItems } from './findings-coalescing.js';

// 【補足】このファイルの役割: `/rewind`（巻き戻し）で選んだユーザーターンの時点へ、
// 会話履歴（conversation）とワークスペースのファイル（code）の一方または両方を戻す処理の本体。
// 主な呼び出し元は packages/cli/src/ui/AppContainer.tsx と
// packages/cli/src/ui/opentui/opentui-app-shell.tsx（RewindSelector で選ばれた RestoreOption を渡す）。
// 関連: historyMapping.ts（UI 履歴と API 履歴の位置対応）、core の FileHistoryService（ファイル
// チェックポイント）、ChatRecordingService（ディスク上の記録の巻き戻し）。

// 【補足】セッションを巻き戻す。
// 引数:
// - history / userItem: 現在の UI 履歴と、巻き戻し先として選ばれたユーザー項目
// - option: 'conversation'（会話のみ）/ 'code'（ファイルのみ）/ 'both'（両方）
// - onConversationRewound: 切り詰めた UI 履歴と、入力欄に戻す下書き（選んだターンの本文）を
//   受け取るコールバック。削除した件数を返してもよい
// - isCurrent: await 中にユーザーが別操作をしていないかを確認する関数
// 戻り値: stale=true なら途中で状況が変わったため結果を捨てる。messages は表示するメッセージ。
// 処理手順:
// 1. ツールサンドボックス中はファイル復元不可
// 2. 会話を巻き戻す場合は、ファイルに触る前に API 履歴・記録・チェックポイントの切り詰め位置を検証
// 3. ファイルを復元（FileHistoryService.rewind）
// 4. 会話を切り詰め（LLM 履歴 → UI 履歴 → ディスク記録の順）
// 5. ファイル復元結果のメッセージを最後に追加
export async function rewindSession(
  config: Config,
  history: HistoryItem[],
  userItem: HistoryItem,
  option: RestoreOption,
  onConversationRewound: (
    history: HistoryItem[],
    draft: string,
  ) => number | void,
  isCurrent: () => boolean,
): Promise<{ stale: boolean; messages: HistoryItemWithoutId[] }> {
  const messages: HistoryItemWithoutId[] = [];
  if (
    config.getShellExecutionSandbox?.() &&
    (option === 'code' || option === 'both')
  ) {
    messages.push({
      type: 'error',
      text: 'File restore is unavailable in tool sandbox.',
    });
    return { stale: false, messages };
  }

  // For 'both', validate that conversation can be truncated BEFORE
  // touching files — otherwise we'd roll back the workspace while
  // the conversation stays at the newer state.
  //
  // 日本語
  // 'both' の場合は、ファイルに触る前に会話を切り詰められるか検証する。そうしないと
  // ワークスペースだけ巻き戻り、会話は新しい状態のまま残ってしまう。
  const needsConversation = option === 'conversation' || option === 'both';
  const llmClient = needsConversation ? config.getLlmClient() : null;
  const recordingService = config.getChatRecordingService();
  let apiTruncateIndex = -1;
  let recordingTurnIndex = -1;
  let survivingFileHistorySnapshots: FileHistorySnapshot[] | undefined;
  let conversationSkippedNoClient = false;
  if (needsConversation) {
    if (!llmClient) {
      if (option === 'conversation') {
        messages.push({
          type: 'error',
          text: t('Cannot rewind conversation: no active model client.'),
        });
        return { stale: false, messages };
      }
      // 'both' with no client: skip conversation, still try files,
      // and surface a warning after the restore output.
      // クライアントが無い 'both': 会話はスキップし、ファイル復元だけ試みて、
      // 復元結果の後に警告を表示する。
      conversationSkippedNoClient = true;
    } else {
      // 【補足】UI 履歴の userItem に対応する LLM API 履歴上の切り詰め位置を求める。
      // 負なら対応が取れない（圧縮済み、またはリトライ等で履歴がずれた）ので中止する。
      apiTruncateIndex = computeApiTruncationIndex(
        history,
        userItem.id,
        llmClient.getHistoryShallow(),
      );
      if (apiTruncateIndex < 0) {
        messages.push({
          type: 'error',
          text: isRetainedUserTurn(history, userItem.id)
            ? t(
                'Cannot rewind the conversation to this turn: it no longer matches the model history (for example, after a retry). Try a more recent turn.',
              )
            : t(
                'Cannot rewind to a turn that was compressed. Try a more recent turn.',
              ),
        });
        if (option === 'both') {
          // Abort file restore too — don't create inconsistent state
          // ファイル復元も中止する（不整合な状態を作らないため）。
          return { stale: false, messages };
        }
        return { stale: false, messages };
      }
      // 【補足】記録サービスがある場合は、ディスク上の記録（JSONL）で巻き戻すターン位置と、
      // 巻き戻し後も残すファイルチェックポイント（スナップショット）を事前に確定する。
      // - 巻き戻しターンが一意に特定できなければエラー
      // - 対象ターンの promptId を持つスナップショットが複数ある、または各スナップショットの
      //   ターン位置が特定できなければエラー
      // - 残すスナップショット: 対象ターンのものがあればそこまで、無ければターン位置が
      //   巻き戻し位置以下のもの
      if (recordingService) {
        const rewindId =
          userItem.type === 'user'
            ? (userItem.promptId ?? userItem.rewindId)
            : undefined;
        recordingTurnIndex = rewindId
          ? recordingService.getRewindTurnIndex(rewindId)
          : -1;
        if (recordingTurnIndex < 0) {
          messages.push({
            type: 'error',
            text: t('Rewind failed: {{error}}', {
              error: 'This turn has no unique recorded boundary.',
            }),
          });
          return { stale: false, messages };
        }
        const snapshots = config.getFileHistoryService().getSnapshots();
        const checkpointPromptId =
          userItem.type === 'user' ? userItem.promptId : undefined;
        const targetCheckpointIndex = checkpointPromptId
          ? snapshots.findIndex((s) => s.promptId === checkpointPromptId)
          : -1;
        const snapshotTurnIndices =
          targetCheckpointIndex < 0
            ? snapshots.map((s) =>
                recordingService.getRewindTurnIndex(s.promptId),
              )
            : [];
        if (
          (targetCheckpointIndex >= 0 &&
            snapshots.findLastIndex(
              (s) => s.promptId === checkpointPromptId,
            ) !== targetCheckpointIndex) ||
          snapshotTurnIndices.some((index) => index < 0)
        ) {
          messages.push({
            type: 'error',
            text: t('Rewind failed: {{error}}', {
              error: 'This turn has no unique checkpoint association.',
            }),
          });
          return { stale: false, messages };
        }
        survivingFileHistorySnapshots =
          targetCheckpointIndex >= 0
            ? snapshots.slice(0, targetCheckpointIndex + 1)
            : snapshots.filter(
                (_, index) => snapshotTurnIndices[index]! <= recordingTurnIndex,
              );
      }
    }
  }

  // Restore code (files on disk). For 'code'-only, don't truncate
  // the snapshot timeline — the conversation turns remain visible
  // and their snapshots must stay available for future rewinds.
  //
  // 日本語
  // コード（ディスク上のファイル）を復元する。'code' のみの場合はスナップショットの
  // タイムラインを切り詰めない。会話のターンは表示されたまま残るので、それらのスナップショットも
  // 将来の巻き戻しのために使える状態でなければならない。
  // 【補足】promptId が無いターンは、ファイルチェックポイント機能が有効になる前に作られたもの。
  let fileRestoreMessage: string | undefined;
  let fileRestoreError: string | undefined;
  let hasRestoreFailure = false;
  if (option === 'code' || option === 'both') {
    const promptId = (userItem as HistoryItemUser).promptId;
    if (promptId) {
      try {
        const truncateHistory =
          option === 'both' && !!llmClient && apiTruncateIndex >= 0;
        const result = await config
          .getFileHistoryService()
          .rewind(promptId, truncateHistory);
        if (result.filesChanged.length > 0) {
          fileRestoreMessage = t('Restored {{count}} file(s).', {
            count: String(result.filesChanged.length),
          });
        } else if (result.filesFailed.length === 0) {
          fileRestoreMessage = t('No files needed to be restored.');
        }
        if (result.filesFailed.length > 0) {
          hasRestoreFailure = true;
          fileRestoreError = t(
            'Failed to restore {{count}} file(s): {{files}}',
            {
              count: String(result.filesFailed.length),
              files: result.filesFailed
                .map((f) => f.split('/').pop())
                .join(', '),
            },
          );
        }
      } catch (error) {
        hasRestoreFailure = true;
        fileRestoreError = t('Failed to restore files: {{error}}', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      hasRestoreFailure = true;
      fileRestoreError = t(
        'Cannot restore files: this turn was created before file checkpointing was enabled.',
      );
    }
  }

  // 【補足】ファイル復元の await 中にセッションが切り替わる等していたら、結果を捨てる。
  if (!isCurrent()) return { stale: true, messages: [] };

  // Truncate conversation (already validated above).
  // Skip if file restore had failures in "both" mode to avoid inconsistent state.
  // 会話を切り詰める（検証は上で済んでいる）。
  // "both" モードでファイル復元に失敗があった場合は、不整合を避けるためスキップする。
  // 【補足】effectiveLength は折りたたみ要約項目（collapse-summary）を除いた UI 履歴の長さで、
  // コールバックが削除件数を返さないときの切り詰め件数の算出に使う。
  if (
    needsConversation &&
    llmClient &&
    apiTruncateIndex >= 0 &&
    !(option === 'both' && hasRestoreFailure)
  ) {
    const originalHistory = history;
    const hasSummary = originalHistory.some(
      (h) => h.display?.kind === 'collapse-summary',
    );
    const effectiveLength = hasSummary
      ? originalHistory.length - 1
      : originalHistory.length;

    llmClient.truncateHistory(apiTruncateIndex);

    // Strip suppressOnRestore flags and filter out collapse-summary items
    // so rewound items remain visible without stale summary text
    // suppressOnRestore フラグを外し、collapse-summary 項目を除外する。
    // これにより巻き戻した項目が古い要約文なしで表示されたままになる。
    // 【補足】userItem.id より前（id は単調増加）の項目だけを残す。
    const truncatedUi = recoalesceFindingsHistoryItems(
      expandCollapsedHistory(originalHistory.filter((h) => h.id < userItem.id)),
    );
    const removedCount = onConversationRewound(
      truncatedUi,
      userItem.type === 'user' ? userItem.text : '',
    );

    // 【補足】ディスク上の記録も巻き戻す。ファイル復元に失敗した場合は残すスナップショット一覧を
    // 渡さない（undefined）。【推測】失敗時に不正確なチェックポイント一覧を記録しないため。`?.` はオプショナルチェーンで、null/undefined なら呼ばない。
    recordingService?.rewindRecording(
      recordingTurnIndex,
      { truncatedCount: removedCount ?? effectiveLength - truncatedUi.length },
      !hasRestoreFailure ? survivingFileHistorySnapshots : undefined,
    );
  }

  // Show file restore result after conversation truncation so the
  // message isn't immediately removed by loadHistory.
  // ファイル復元の結果は会話の切り詰めの後に表示する。そうしないとメッセージが
  // loadHistory によってすぐ消されてしまう。
  if (fileRestoreMessage) {
    messages.push({ type: 'info', text: fileRestoreMessage });
  }
  if (fileRestoreError) {
    messages.push({ type: 'error', text: fileRestoreError });
  }
  if (conversationSkippedNoClient) {
    messages.push({
      type: 'info',
      text: t(
        'Code restored, but conversation could not be rewound (no active client).',
      ),
    });
  }
  return { stale: false, messages };
}

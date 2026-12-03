/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leaf module for projecting transcript blocks into localized messages.
 *
 * This lives outside `hooks/useMessages.ts` on purpose. That module is a daemon
 * consumer — it value-imports `useConnection` / `useTranscriptBlocks` /
 * `useWorkspace` from the `daemon-react-sdk` barrel — so importing this one
 * function from it dragged the daemon provider stack into the read-only
 * transcript entry, which advertises the opposite. Same treatment as
 * `utils/composerTag.ts`: the pure projection lives in a module with no daemon
 * or editor imports, and `useMessages.ts` re-exports it for existing callers.
 *
 * Keep this module free of React hooks and of anything reaching
 * `@qwen-code/web-shell/daemon-react-sdk`. `client/build-artifact.test.ts`
 * asserts that `dist/transcript.js` carries no daemon provider code.
 *
 * 日本語
 * トランスクリプト（会話履歴）のブロックを、ローカライズ済み（翻訳済み）メッセージへ
 * 投影（projection）するための末端（leaf）モジュール。
 *
 * これは意図的に `hooks/useMessages.ts` の外に置いている。useMessages.ts は daemon を使う側の
 * モジュールで、`daemon-react-sdk` のバレル（barrel: まとめ再エクスポート用の index）から
 * `useConnection` / `useTranscriptBlocks` / `useWorkspace` を値として import している。そのため
 * この関数 1 つをそこから import するだけで、daemon の Provider 群まで読み取り専用トランスクリプト用の
 * エントリに引きずり込まれてしまい、「daemon 不要」をうたうエントリの性質と矛盾していた。
 * `utils/composerTag.ts` と同じ扱いで、純粋な変換処理は daemon やエディタを import しないモジュールに置き、
 * 既存の呼び出し元のために `useMessages.ts` から再エクスポートしている。
 *
 * このモジュールには React hooks や `@qwen-code/web-shell/daemon-react-sdk` に届くものを入れないこと。
 * `client/build-artifact.test.ts` が `dist/transcript.js` に daemon Provider のコードが含まれないことを検証している。
 *
 * 【補足】主な呼び出し元: components/WebShellTranscript.tsx、components/ConversationSearch.tsx、
 * hooks/useTranscriptViewport.ts、hooks/useMessages.ts（再エクスポート）。
 */

import type {
  DaemonLoopStop,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from './transcriptToMessages';
import type { Message } from './types';

// 【補足】翻訳関数の型。i18n のキー（例: 'request.cancelled'）と埋め込み変数を受け取り、表示文字列を返す。
export type Translator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

// 【補足】transcriptToMessages.ts の transcriptBlocksToDaemonMessages() に、
// 画面表示用の翻訳済みラベル（キャンセル・ブランチ成功・ストリーム中断・ループ検出）を渡すだけの薄いラッパー。
// safeToolProjection: true にするとツール呼び出しの入出力を安全側（詳細を省く）で投影する【推測】。
// WebShellTranscript.tsx では documentMode（読み取り専用表示）のとき true が渡される。
export function transcriptBlocksToLocalizedMessages(
  blocks: readonly DaemonTranscriptBlock[],
  t: Translator,
  safeToolProjection = false,
): Message[] {
  return transcriptBlocksToDaemonMessages(blocks, {
    safeToolProjection,
    includeSourceIdentity: true,
    labels: {
      promptCancelled: t('request.cancelled'),
      branchSuccess: (name) => t('branch.success', { name }),
      modelStreamInterrupted: t('error.modelStreamInterrupted'),
      loopDetected: t('error.loopDetected'),
      loopDetectedFor: (loop) => localizeLoopStop(loop, t),
    },
  });
}

// Causes the daemon can stop a turn for. Other or incomplete details, such as
// the causes an older session recorded, fall back to the generic loop text.
// daemon がターンを停止させうる原因ごとの文言を返す。それ以外や情報不足のもの
// （古いセッションが記録した原因など）は undefined を返し、呼び出し側で汎用の「ループ検出」文言に落とす。
// 【補足】判定している 2 パターン:
//   - turn_tool_call_cap + explicit_cap: 1 ターン内のツール呼び出し回数が上限（limit）に達した
//   - global_tool_call_duplicate + provider_duplicate_id: モデルプロバイダーが重複したツール呼び出し ID を返した
function localizeLoopStop(
  loop: DaemonLoopStop,
  t: Translator,
): string | undefined {
  const limit = loop.toolCallLimit;
  if (
    loop.loopType === 'turn_tool_call_cap' &&
    loop.loopReason === 'explicit_cap' &&
    limit !== undefined
  ) {
    return t('error.loopDetected.explicitCap', { limit });
  }
  if (
    loop.loopType === 'global_tool_call_duplicate' &&
    loop.loopReason === 'provider_duplicate_id'
  ) {
    return t('error.loopDetected.providerDuplicateId');
  }
  return undefined;
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getBtwSession } from '@qwen-code/qwen-code-core/agents/btw-session.js';
import { formatBtwToolCallNotice } from '../ui/utils/btw-view.js';
import { t } from '../i18n/index.js';
import type { GenerationEvent, GenerationResult } from './generation.js';

// 【補足】このファイルの役割: ACP の生成リクエスト（purpose === 'btw'）を処理し、/btw（by the way:
// 本筋の会話を中断せずに横から質問する機能）の回答をストリーミングでクライアントへ送る。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts の生成リクエスト処理
// （SERVE_CONTROL_EXT_METHODS の生成メソッド）。通常の生成は generation.ts の executeGeneration() が担当する。
// 実際のモデル呼び出しは packages/core/src/agents/btw-session.ts の getBtwSession().ask() に委ねる。

// 【補足】/btw ストリームのタイムアウト（305 秒）。acpAgent.ts で AbortSignal.timeout() に渡される。
// 【推測】ブリッジ側（packages/acp-bridge/src/session-control-plane.ts の SESSION_BTW_STREAM_TIMEOUT_MS = 310 秒）
// より少し短くして、子プロセス側が先にタイムアウトして整った結果を返せるようにしている。
export const BTW_STREAM_TIMEOUT_MS = 305_000;

// 【補足】/btw の質問を実行し、イベントを emit で逐次送る。流れ:
// 1. 'started' イベントを送る。
// 2. getBtwSession(config).ask() に質問を渡し、onText で差分（delta）、onReset でリセットを送る。
//    signal.throwIfAborted() は中断（AbortSignal）済みなら例外を投げて処理を打ち切る。
// 3. 完了後、失敗なら原因を throw。表示テキストが空なら状況に応じた通知文を delta として送る。
// 4. モデル名とトークン使用量を GenerationResult として返す。
export async function executeBtwGeneration(
  config: Config,
  question: string,
  signal: AbortSignal,
  emit: (event: GenerationEvent) => Promise<void>,
): Promise<GenerationResult> {
  const model = config.getModel() ?? '';
  await emit({ type: 'started', model, modelSource: 'main' });
  let seq = 0;
  let emitted = '';
  const { done } = getBtwSession(config).ask(question.trim(), {
    signal,
    onText: async (text) => {
      signal.throwIfAborted();
      emitted += text;
      await emit({ type: 'delta', seq: seq++, text });
    },
    onReset: async () => {
      signal.throwIfAborted();
      emitted = '';
      await emit({ type: 'reset' });
    },
  });
  const result = await done;
  signal.throwIfAborted();
  if (result.kind === 'failed') throw result.cause;
  // `seq` never rewinds on reset, so decide on text the client can still see.
  // `seq` はリセットしても巻き戻らないので、クライアントがまだ見えているテキスト（emitted）で判断する。
  // 【補足】ツール呼び出しで終わった・空応答・会話コンテキスト無しの場合に、何も表示されない状態を避けるため
  // 説明文を 1 つ delta として送る。'answered' / 'cancelled' のときは notice が null で何も送らない。
  if (emitted.trim() === '') {
    const notice =
      result.kind === 'tool-call'
        ? formatBtwToolCallNotice(result.toolName)
        : result.kind === 'empty'
          ? t('No response received.')
          : result.kind === 'unavailable'
            ? t('No conversation context available for /btw')
            : null;
    if (notice !== null) {
      await emit({ type: 'delta', seq: seq++, text: notice });
    }
  }
  return {
    model: result.usage?.model ?? model,
    modelSource: 'main',
    ...(result.usage
      ? {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
        }
      : {}),
  };
}

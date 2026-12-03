/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Config } from '../../../config/config.js';
import { mergeModelConfig } from '../../../provider/model/modelConfig.js';
import type { ClassifierInvokeFn } from './classifier.js';
import {
  invokeClassifierJson,
  CLASSIFIER_MAX_OUTPUT_TOKENS,
} from './classifier-invoke.js';

// 【補足】このファイルの役割: Config からモデルプロバイダーを取り出し、auto モード分類器用の
// LLM 呼び出し関数（ClassifierInvokeFn）を作るファクトリ。auto-classifier.ts で
// `new LlmAutoJudge(createClassifierInvoke(config))` として使われる。

// 【補足】処理の流れ:
// 1. 用途 'auto_permission' でモデルを選択する（設定で権限判定専用モデルを指定できる）。
// 2. 同じモデルで、推論の深さ（reasoning effort）と最大出力トークン数だけを上書きして選び直す。
//    stage が 'thinking'（考えてから答える段階）なら effort=low、それ以外は none（即答）にする。
// 3. 中断済みなら throwIfAborted() で即座に例外を投げる。
// 4. invokeClassifierJson に「メッセージを送って応答テキストを返す関数」を渡し、JSON 解釈と再試行は任せる。
//    応答のうち text ブロックだけを連結して返す。onRequestMetadata は送信前と完了後の 2 回呼ばれ、
//    完了後には messageId も渡す（診断ログ用）。
export function createClassifierInvoke(config: Config): ClassifierInvokeFn {
  return async (options) => {
    const { abortSignal, stage, onRequestMetadata } = options;
    const manager = config.getModelProviderManager();
    const base = await manager.select({ purpose: 'auto_permission' });
    const resolution = await manager.select({
      purpose: 'auto_permission',
      overrideSelection: {
        model: base.model,
        config: mergeModelConfig(base.config, {
          reasoning: { effort: stage === 'thinking' ? 'low' : 'none' },
          context: { maxOutputTokens: CLASSIFIER_MAX_OUTPUT_TOKENS },
        }),
      },
    });
    abortSignal.throwIfAborted();
    return invokeClassifierJson(options, async (messages) => {
      const requestId = randomUUID();
      onRequestMetadata?.({ model: resolution.model.key, requestId });
      const response = await manager.inference({
        resolution,
        prompt: { messages },
        control: { signal: abortSignal },
      });
      const message = await response.completed;
      onRequestMetadata?.({
        model: resolution.model.key,
        requestId,
        messageId: message.messageId,
      });
      return message.blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
    });
  };
}

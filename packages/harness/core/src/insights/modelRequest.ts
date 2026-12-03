/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import { resolveBusinessIdentity } from '../core/agent-lifecycle-state.js';
import { MaxOutputTokensError } from '../core/max-output-tokens.js';
import type { SystemPrompt } from '../prompts/types.js';
import { systemPromptToText } from '../prompts/system-prompt.js';
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';
import { synchronizeSessionModelProvider } from '../provider/session-model.js';
import {
  applyBusinessSubTask,
  resolveBusinessSubTask,
} from '../qoder/business-info.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { extractJsonFromText } from '../utils/extractJson.js';
import { DEFAULT_MAX_ATTEMPTS, retryWithBackoff } from '../utils/retry.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import {
  getBusinessInfoFromContext,
  getCustomContextFromContext,
  getRequestSetIdFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import { SessionIdInvariantError } from '../utils/sessionIdInvariantError.js';
import { getVersion } from '../utils/version.js';
import { getConfiguredBusinessVersion } from '../config/brand.js';

// 【補足】このファイルの役割: /insights 機能が LLM を呼ぶ共通処理 generateInsight() を提供する。
// facetExtractor.ts（セッションごとのファセット抽出）と insightGenerator.ts（レポート各セクションの生成）から使われる。
// 主な処理:
//   1. セッションのモデルプロバイダー（ModelProvider）を同期し、用途 'insights' のモデルを選ぶ
//   2. schema があれば「この JSON Schema に従う JSON だけ返せ」という指示をシステムプロンプトに追記
//   3. 課金・追跡用のビジネス情報（business）やリクエスト ID を付けて推論（inference）を実行
//   4. 応答が空・JSON として不正・スキーマ違反なら retryWithBackoff で再試行
//   5. schema ありならパース済みオブジェクト、なしならテキストを返す
// 中断シグナル（AbortSignal）は各段階で確認し、ユーザーのキャンセルを即座に反映する。

// 【補足】generateInsight() に渡すリクエスト内容。promptId はエラーメッセージ等で
// どのプロンプトかを識別するための名前（例: 'insights-extract-facets'）。
interface InsightRequest {
  sessionId: string;
  messages: readonly ModelStreamMessage[];
  systemPrompt: SystemPrompt;
  abortSignal: AbortSignal;
  promptId: string;
  schema?: Record<string, unknown>;
}

// 【補足】関数オーバーロード宣言。TypeScript では Java と違い実装は 1 つだけで、
// 呼び出し側から見える「シグネチャ」を複数並べる。schema を渡した場合は戻り値が
// オブジェクト（Record）、渡さない場合は文字列、と型の上で区別できるようにしている。
// `A & B` は交差型（intersection type）で、両方のプロパティを持つ型を表す。
export function generateInsight(
  config: Config,
  options: InsightRequest & { schema: Record<string, unknown> },
): Promise<Record<string, unknown>>;
export function generateInsight(
  config: Config,
  options: InsightRequest,
): Promise<string>;
/** Shared request handling for session facets and report sections. （セッションのファセット抽出とレポート各セクション生成で共有するリクエスト処理） */
export async function generateInsight(
  config: Config,
  options: InsightRequest,
): Promise<string | Record<string, unknown>> {
  const { sessionId, abortSignal, schema } = options;
  if (!sessionId.trim()) {
    throw new SessionIdInvariantError(
      'Insights model requests require a non-empty sessionId.',
    );
  }
  abortSignal.throwIfAborted();
  await synchronizeSessionModelProvider(config, abortSignal);
  const manager = config.getModelProviderManager();
  const resolution = await raceWithAbortSignal(
    manager.select({ purpose: 'insights' }),
    abortSignal,
  );
  abortSignal.throwIfAborted();
  const systemPrompt =
    systemPromptToText(options.systemPrompt) +
    (schema
      ? `\n\nReturn only a JSON object that conforms to this JSON Schema.\nDo not wrap the JSON in Markdown.\n${JSON.stringify(schema, null, 2)}`
      : '');
  // 【補足】business は課金・利用状況の追跡用のメタ情報。非同期コンテキスト（AsyncLocalStorage 相当）に
  // 親の business があればそれを引き継ぎ、無ければ 'insights' 用の情報を新規に作る。
  // customContext は非同期境界をまたいでも変わらないよう、ここでスナップショット（コピー＋凍結）しておく。
  const parent = getBusinessInfoFromContext();
  const businessVersion =
    parent?.version ?? getConfiguredBusinessVersion() ?? (await getVersion());
  const subTask = resolveBusinessSubTask();
  const business = parent
    ? applyBusinessSubTask({ ...parent })
    : {
        ...resolveBusinessIdentity(),
        version: businessVersion,
        id: randomUUID(),
        model_key: config.getModel(),
        name: subTask ?? 'insights',
        ...(subTask ? { sub_task: subTask } : { type: 'insights' }),
        begin_at: Date.now(),
        stage: 'init',
      };
  const customContext = snapshotCustomContext(getCustomContextFromContext());
  const requestSetId = getRequestSetIdFromContext();
  // 【補足】最後の応答が出力トークン上限（max_tokens）で打ち切られたかどうか。
  // 再試行を使い切ったときに、原因が「出力が長すぎた」ことなら MaxOutputTokensError に変換するために使う。
  let truncated = false;
  try {
    const text = await retryWithBackoff(
      async () => {
        abortSignal.throwIfAborted();
        truncated = false;
        const request = {
          resolution,
          prompt: { messages: [{ role: 'system' as const, content: systemPrompt }, ...options.messages] },
          control: { signal: abortSignal },
          qoder: {
            identity: { sessionId, requestSetId, requestId: randomUUID() },
            business,
            customContext,
          },
        };
        const response = await manager.inference(request);
        const message = await response.completed;
        abortSignal.throwIfAborted();
        if (!message.stopReason)
          throw new Error(`Incomplete insights response: ${options.promptId}.`);
        truncated = message.stopReason === 'max_tokens';
        return message.blocks
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('');
      },
      {
        maxAttempts: DEFAULT_MAX_ATTEMPTS,
        signal: abortSignal,
        // Client RetryValve owns transport errors; only retry invalid output.
        // 通信エラーの再試行はクライアント側の RetryValve が担当するので、ここでは不正な出力だけを再試行する。
        // 【補足】shouldRetryOnContent が true を返すと再試行: 空応答、または schema 指定時に
        // JSON として読めない／オブジェクトでない／スキーマ検証に失敗した場合。
        shouldRetryOnError: () => false,
        shouldRetryOnContent: (text) => {
          if (!text.trim()) return true;
          if (!schema) return false;
          try {
            const parsed: unknown = JSON.parse(extractJsonFromText(text));
            return (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              SchemaValidator.validate(schema, parsed) !== null
            );
          } catch {
            return true;
          }
        },
      },
    );
    return schema
      ? (JSON.parse(extractJsonFromText(text)) as Record<string, unknown>)
      : text;
  } catch (error) {
    if (
      truncated &&
      error instanceof Error &&
      error.message === 'Retry attempts exhausted'
    ) {
      throw new MaxOutputTokensError({ cause: error });
    }
    throw error;
  }
}

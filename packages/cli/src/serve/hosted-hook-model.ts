/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve のホスト型（hosted）ハーネスで「プロンプト型フック
// （Prompt Hook: LLM に判定させるフック）」を実行するためのモデル呼び出し配線を提供する。
// - createHostedPromptHookRunner(): core の PromptHookRunner を、管理ランタイムのモデルスロット
//   （ManagedHookModelScope.evaluate）の内側で動かし、使用量記録と応答検証を差し込む。
//   呼び出し元: packages/cli/src/serve/hosted-harness-model.ts（ターン中のフック）。
// - runHostedHookOperation(): ターン外（セッションのライフサイクルフック等）用に、一時的な
//   Config を安全モードで組み立て、認証・予算をバインドしてからランナーを渡し、最後に必ず破棄する。
//   呼び出し元: packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts。
// 関連: packages/core/src/managed-runtime/managed-hook-activation.ts（スコープ本体）、
//       packages/cli/src/serve/hosted-hook-session.ts（HostedPromptHookRunner 型）。
import type { GenerateContentResponse } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ContentGenerator } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { PromptHookRunner } from '@qwen-code/qwen-code-core/hooks/promptHookRunner.js';
import type { ManagedHookModelScope } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { loadCliConfig, type CliArgs } from '../config/config.js';
import type { HostedModelConfigReader } from './hosted-model-config.js';
import { loadSettings } from '../config/settings.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import type { HostedPromptHookRunner } from './hosted-hook-session.js';

// 【補足】モデル応答が Prompt Hook の決定（decision）JSON として妥当かを検証する。
// 1. 思考パート（thought）を除いたテキストを連結する。
// 2. ```json ... ``` のコードフェンスがあれば中身だけ取り出す（無ければ全文）。
// 3. JSON.parse し、`ok: boolean` 必須、`reason` / `additionalContext` は存在するなら string であること。
// 不正なら例外を投げる（JSON.parse 自体の SyntaxError もそのまま伝播する）。
// これにより、壊れた判定が使用量記録後に「成功」として扱われるのを防ぐ。
// `unknown` 型の値に対し `'ok' in result` や typeof で絞り込むのは TypeScript の型ガード（narrowing）。
function validateResponse(response: GenerateContentResponse): void {
  const text = response.candidates?.[0]?.content?.parts
    ?.filter((part) => !part.thought)
    .map((part) => part.text ?? '')
    .join('')
    .trim();
  const json = text?.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? text;
  const result: unknown = JSON.parse(json ?? '');
  if (
    !result ||
    typeof result !== 'object' ||
    !('ok' in result) ||
    typeof result.ok !== 'boolean' ||
    ('reason' in result && typeof result.reason !== 'string') ||
    ('additionalContext' in result &&
      typeof result.additionalContext !== 'string')
  ) {
    throw new Error('Hosted prompt Hook returned an invalid decision.');
  }
}

// 【補足】Config をラップした PromptHookRunner を返すファクトリ。返り値は
// (hookConfig, eventName, input, signal) => Promise<HookExecutionResult> 形式の関数。
// 1. input から管理ランタイムが付与した識別子（実行 ID / 発生 ID / 起点ターン ID）を取り出す。
//    これらが欠けていれば、ジャーナルに確定（commit）された呼び出しではないので拒否する。
// 2. scope.evaluate() でモデルスロットを確保・直列化し、試行（model.attempt）を記録させる。
// 3. ContentGenerator をラップして各呼び出しの使用量（usage）を recordUsage で報告し、応答を検証する。
// 4. Config を Proxy で包み、PromptHookRunner が取得するジェネレーターをすべてラップ版に差し替える。
export function createHostedPromptHookRunner(
  config: Config,
  scope: ManagedHookModelScope,
): HostedPromptHookRunner {
  return async (hookConfig, eventName, input, signal) => {
    // 【補足】`'key' in obj` で存在確認しつつ取り出す。originTurnId は null（ターン外のフック）も許容する。
    const operationId =
      'managed_hook_execution_id' in input
        ? input.managed_hook_execution_id
        : undefined;
    const occurrenceId =
      'managed_hook_occurrence_id' in input
        ? input.managed_hook_occurrence_id
        : undefined;
    const originTurnId =
      'managed_hook_origin_turn_id' in input
        ? input.managed_hook_origin_turn_id
        : undefined;
    if (
      typeof operationId !== 'string' ||
      typeof occurrenceId !== 'string' ||
      (originTurnId !== null && typeof originTurnId !== 'string')
    ) {
      throw new Error('Hosted prompt Hook is missing its committed identity.');
    }
    return scope.evaluate(
      {
        operationId,
        occurrenceId,
        originTurnId,
        eventName,
        model: hookConfig.model ?? config.getModel(),
      },
      async (recordUsage) => {
        // 【補足】発行したモデル呼び出しの Promise をすべて保持し、finally で完了を待つために使う。
        const pending: Array<Promise<GenerateContentResponse>> = [];
        // 【補足】generateContent だけを横取りし、operationId をプロンプト ID として渡す。
        // ストリーム版と埋め込みは元の実装に bind して素通しする（Prompt Hook は非ストリームのみ使う想定【推測】）。
        const wrap = (generator: ContentGenerator): ContentGenerator => ({
          generateContent(request) {
            const response = generator.generateContent(request, operationId);
            pending.push(response);
            return response.then((result) => {
              recordUsage({
                model: request.model,
                usage: result.usageMetadata ?? null,
              });
              validateResponse(result);
              return result;
            });
          },
          generateContentStream:
            generator.generateContentStream.bind(generator),
          embedContent: generator.embedContent.bind(generator),
        });
        // 【補足】JavaScript の Proxy で Config へのプロパティアクセスを横取りする（Java の動的プロキシに近い）。
        // getContentGenerator / getBaseLlmClient().resolveForModel() の戻り値だけをラップ版にし、
        // それ以外は元のメソッドを target に bind して返す（this が Proxy にならないようにするため）。
        const hooked = new Proxy(config, {
          get(target, property) {
            if (property === 'getContentGenerator') {
              return () => wrap(target.getContentGenerator());
            }
            if (property === 'getBaseLlmClient') {
              return () => ({
                async resolveForModel(
                  ...args: Parameters<
                    ReturnType<Config['getBaseLlmClient']>['resolveForModel']
                  >
                ) {
                  const resolved = await target
                    .getBaseLlmClient()
                    .resolveForModel(...args);
                  return {
                    ...resolved,
                    contentGenerator: wrap(resolved.contentGenerator),
                  };
                },
              });
            }
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        try {
          return await new PromptHookRunner(hooked).execute(
            hookConfig,
            eventName,
            input,
            signal,
          );
        } finally {
          // A timeout requests cancellation; the slot stays held until the
          // provider promise settles, including providers that ignore abort.
          //
          // 日本語
          // タイムアウトはキャンセルを要求するだけなので、プロバイダーの Promise が確定（settle）するまで
          // スロットは保持したままにする。中断（abort）を無視するプロバイダーでも同様。
          await Promise.allSettled(pending);
        }
      },
    );
  };
}

// 【補足】ターン外で Prompt Hook を実行するための一時 Config を組み立てて run に渡す。
// 1. ユーザー設定のみ読み込む（ワークスペース設定・.env は読まず、未信頼扱い）。
// 2. セッション固有のモデル設定があれば上書きし、ツール実行は常に拒否、LSP も無効化。
// 3. initialize() ではフック・MCP 探索・スキル・チェックポイントをスキップし最小構成で起動。
// 4. 現在の認証種別で refreshAuth し、ターン予算をスコープにバインドする。
// 5. ランナーを渡して run を実行し、finally で Config を厳格にシャットダウンする
//    （失敗しても標準エラーに書くだけで、元の結果/例外は優先される）。
// ジェネリクス <T> は run の戻り値型をそのまま返すためのもの（Java のジェネリックメソッドと同様）。
export async function runHostedHookOperation<T>(
  input: {
    sessionId: string;
    cwd: string;
    signal: AbortSignal;
    scope: ManagedHookModelScope;
    modelConfig?: HostedModelConfigReader;
  },
  run: (runner: HostedPromptHookRunner) => Promise<T>,
): Promise<T> {
  const settings = loadSettings(input.cwd, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  const sessionModelConfig = await input.modelConfig?.();
  // 【補足】loadCliConfig の位置引数のうち未使用のものは undefined で埋めている。
  // `as CliArgs` は必要最小限のフィールドだけでの型アサーション（実行時チェックはない）。
  const config = await loadCliConfig(
    settings.merged,
    {
      acp: true,
      safeMode: true,
      chatRecording: false,
      sessionIdGenerated: true,
      sessionId: input.sessionId,
    } as CliArgs,
    input.cwd,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    {
      toolInvocationGuard: () => ({ allowed: false }),
      lspDisabled: true,
      ...(sessionModelConfig ? { modelConfiguration: sessionModelConfig } : {}),
    },
  );
  try {
    await config.initialize({
      signal: input.signal,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      lenientToolWarmup: true,
    });
    const authType = config.getModelsConfig().getCurrentAuthType();
    if (!authType)
      throw new Error('Hosted Hook model authentication is unavailable.');
    await config.refreshAuth(authType, true);
    await input.scope.bindBudget(config.getTurnBudget());
    return await run(createHostedPromptHookRunner(config, input.scope));
  } finally {
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Hook model cleanup failed: ${String(cause)}`,
      );
    }
  }
}

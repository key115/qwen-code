/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 「プロンプト候補（prompt suggestion）」＝ユーザーが次に入力しそうな文を
// 予測する機能のうち、「フォーク（fork）方式」の生成を担当する。
// フォーク方式とは、直前に完了したメインの会話リクエストのスナップショット（CacheSafeQuerySnapshot）を
// そのまま再利用し、末尾に「次のユーザー入力を予測して」というプロンプトを足して 1 回だけ LLM に問い合わせる方法。
// 会話の先頭部分が前回と完全に同じなのでプロンプトキャッシュ（prompt cache）が効き、安く・速く生成できる。
// 処理の流れ:
// 1. ターン完了時に capturePromptSuggestionForkSource() でスナップショットを確保する
//    （呼び出し元: packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts、
//     packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts）。
// 2. promptSuggestionService.ts がバックグラウンドで generateForkSuggestion() を呼び、候補文を得る。
import type { Config } from '../config/config.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import type { Terminal } from '../core/query-event.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import type { GetModelPolicyResult } from '../core/model-policy.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import {
  getPromptSuggestionFeatureConfig,
  type PromptSuggestionMode,
} from '../config-service/features/promptSuggestion.js';

import { mergeModelConfig } from '../provider/model/modelConfig.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】フォーク生成に必要な材料一式。config: 実行設定、snapshot: 完了したターンのリクエスト状態、
// customContext: リクエストに付ける任意のキー/値（ターン側に無い場合の補完用）。
export interface PromptSuggestionForkSource {
  config: Config;
  snapshot: CacheSafeQuerySnapshot;
  customContext?: Readonly<Record<string, string>>;
}

// 【補足】正常終了（end_turn）で、かつフックによる停止でない場合のみ true。Pick<T, K> は型 T から
// 指定プロパティだけを取り出した型を作るユーティリティ型（呼び出し側が全フィールドを用意しなくてよい）。
/** Hook-requested stops must not launch another prediction from the completed snapshot. （フック（hook）が要求して停止したターンでは、その完了済みスナップショットから新たな予測を起動してはならない。） */
export function canGeneratePromptSuggestionFork(
  terminal: Pick<Terminal, 'reason' | 'terminalDetail'>,
): boolean {
  return (
    terminal.reason === 'end_turn' && terminal.terminalDetail !== 'hook_stopped'
  );
}

/**
 * Capture at turn completion, before hydration or yielding the SDK result.
 * Background tool and prompt refreshes may replace the live snapshot afterwards.
 *
 * 日本語
 * ターン完了時、ハイドレーション（hydration、表示用データへの復元）や SDK 結果の yield より前に確保すること。
 * その後はバックグラウンドのツール更新やプロンプト更新によって、生きているスナップショットが差し替わる可能性がある。
 * 【補足】戻り値が undefined のケース: 機能が無効、スナップショットが無い/別セッション・別プロンプトのもの、
 * 最後のメッセージが assistant でない（＝予測の前提となる応答が完結していない）など。
 */
export function capturePromptSuggestionForkSource(
  config: Config,
  promptId: string,
  requestSetId: string,
  customContext?: Readonly<Record<string, string>>,
): PromptSuggestionForkSource | undefined {
  // The SDK captures before yielding its success frame. An optional suggestion
  // must never turn a completed foreground task into an error.
    //
    // 日本語
    // SDK は成功フレームを yield する前にこの確保を行う。あくまでオプションの候補機能なので、
    // 完了したフォアグラウンドのタスクを決してエラーにしてはならない（だから例外はすべて握りつぶす）。
  try {
    const gate = getPromptSuggestionFeatureConfig();
    if (!gate.enabled || !gate.forkEnabled) return undefined;
    const snapshot = config.getCacheSafeQuerySnapshot?.();
    const sessionId = config.getSessionId();
    if (
      !snapshot?.lastAssistantUsage ||
      snapshot.completedTurn?.sessionId !== sessionId ||
      snapshot.completedTurn.promptId !== promptId ||
      snapshot.completedTurn.requestSetId !== requestSetId ||
      snapshot.forkContextMessages.at(-1)?.role !== 'assistant'
    )
      return undefined;
    const requestContext =
      snapshot.completedTurn.customContext ?? customContext;
    return {
      config,
      snapshot,
      // 【補足】`requestContext && {...}` は requestContext が undefined ならそのまま undefined、
      // あればシャローコピーを作る書き方（元オブジェクトが後で変更されても影響を受けないように）。
      customContext: requestContext && { ...requestContext },
    };
  } catch (error) {
    runLogger.debug('[PromptSuggestion] Fork snapshot unavailable', { error });
    return undefined;
  }
}

// Validate once in the background, after the main result is available and
// before the request projection can repair gaps with synthetic tool results.
//
// 日本語
// メインの結果が得られた後、かつリクエストの射影（projection）処理が合成のツール結果で
// 欠落を補修してしまう前に、バックグラウンドで 1 回だけ検証する。
// 【補足】会話履歴で「assistant のツール呼び出し（toolCalls）」と「それに対応する tool 結果メッセージ」が
// 過不足なく対になっているかを調べる。対応が崩れた履歴をそのまま送ると API エラーになったり、
// 補修のせいでキャッシュの先頭部分が変わったりするため、その場合はフォーク生成自体をやめる。
// 例: assistant(call A, B) → tool(A) → tool(B) は OK、assistant(call A) → user は NG。
function hasCompleteToolHistory(snapshot: CacheSafeQuerySnapshot): boolean {
  const pending = new Set<string>();
  for (const message of snapshot.forkContextMessages) {
    if (message.role === 'tool') {
      if (!pending.delete(message.toolCallId)) return false;
      continue;
    }
    if (pending.size) return false;
    if (message.role === 'assistant') {
      for (const call of message.toolCalls ?? []) {
        if (pending.has(call.id)) return false;
        pending.add(call.id);
      }
    }
  }
  return pending.size === 0;
}

// 【補足】フォーク方式で候補文を 1 つ生成する。戻り値は候補テキスト、生成できない/中断時は null。
// 手順:
// 1. 完了ターン情報があり、ツール履歴が完全であることを確認する。
// 2. ポリシーが別モデルを指定していたら中止（履歴の形式が変わりキャッシュも効かないため）。
// 3. ModelProviderManager で用途 'suggestion' のモデル選択を行い、親と同じモデルで出力トークン上限だけを
//    outputTokens に絞った設定にする。結果が親と違うモデルになった・上限が守られない場合は中止。
// 4. runForkedAgent（core/forkedAgent.ts）を singleRequest モードで実行し、親スナップショットに
//    予測用プロンプトを足した 1 回のリクエストを送る。businessInfo.type を 'prompt_suggestion' にして
//    課金・計測上メインのリクエストと区別する。
// raceWithAbortSignal は、Promise と中断シグナル（AbortSignal）のどちらか早い方で決着させるヘルパー。
export async function generateForkSuggestion(
  source: PromptSuggestionForkSource,
  prompt: string,
  parentBusinessInfo: Readonly<BusinessInfo>,
  policy: GetModelPolicyResult | undefined,
  signal: AbortSignal,
  outputTokens: number,
  _promptMode: PromptSuggestionMode,
): Promise<string | null> {
  const { config, snapshot } = source;
  const parent = snapshot.modelResolution;
  const turn = snapshot.completedTurn;
  if (!turn || !hasCompleteToolHistory(snapshot)) return null;
  // A different model can require different history projection (e.g. thinking
  // signatures or inline connection credentials). Never silently switch routes.
  //
  // 日本語
  // 別のモデルでは履歴の射影方法が異なる場合がある（例: thinking の署名や、インラインの接続資格情報）。
  // 黙ってルート（モデル）を切り替えることは決してしない。
  if (policy?.model && policy.model !== parent.model.key) {
    runLogger.debug(
      '[PromptSuggestion] Skipped incompatible fork model policy',
    );
    return null;
  }
  const resolution = await raceWithAbortSignal(
    config.getModelProviderManager().select({
      purpose: 'suggestion',
      ...(turn.workdirs ? { workdirs: turn.workdirs } : {}),
      parentSelection: parent,
      overrideSelection: {
        model: parent.model,
        config: mergeModelConfig(parent.config, {
          context: { maxOutputTokens: outputTokens },
        }),
      },
    }),
    signal,
  );
  if (
    resolution.model.source !== parent.model.source ||
    resolution.model.key !== parent.model.key ||
    !resolution.config.context?.maxOutputTokens ||
    resolution.config.context.maxOutputTokens > outputTokens
  )
    return null;
  const result = await runForkedAgent({
    mode: 'singleRequest',
    querySource: 'prompt_suggestion',
    config,
    selection: resolution,
    parent: {
      ...snapshot,
      completedTurn: {
        ...turn,
        businessInfo: {
          ...(turn.businessInfo ?? parentBusinessInfo),
          type: 'prompt_suggestion',
        },
        customContext: turn.customContext ?? source.customContext,
      },
    },
    prompt,
    policyLabels: policy?.labels,
    signal,
  });
  return !signal.aborted ? result.textContent : null;
}

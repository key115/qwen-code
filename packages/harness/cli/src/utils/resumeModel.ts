/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Config,
  type LlmGenerationConfig,
  type SessionResumeData,
  normalizeLlmGenerationConfig,
  parseReasoningEffortLevel,
  runLogger,
} from '@qwen-code/core';
import {
  getPreferredContextWindow,
  getPreferredGeneration,
  getPreferredReasoningEffort,
  setModelPreference,
  setPreferredGeneration,
} from './modelPreference.js';

// 【補足】このファイルの役割: セッション再開（--resume / /resume）時に、保存済みトランスクリプトに
// 記録されていた実行時設定（モデル、生成パラメータ generation、推論強度 reasoningEffort、
// コンテキストウィンドウ contextWindow）を現在の Config に復元する。
// 主な呼び出し元: startup/rootCommandHandler.ts、headless/headlessSession.ts、
// ui/hooks/useSessionResume.ts、thread-manager/thread-session/threadSession.ts。
// 共通方針:
//   1. CLI 引数（--model、--reasoning-effort など）で明示された値はトランスクリプトより優先し、復元しない。
//   2. 復元値が不正・未対応なら runLogger にスキップ理由を記録して何もしない（例外にしない）。
//   3. await の前後でモデル・リクエスト識別子・セッション ID が変わっていないかを毎回確認し、
//      途中でユーザーが別モデルへ切り替えた等の競合（race condition）があれば復元を中断する。
// 値の意味: undefined = 「復元しなかった/記録なし」、null = 「明示的に未設定だった」（Java の Optional と違い
// TypeScript では undefined と null を別の状態として使い分けている）。

// 【補足】restoreRuntimeConfigFromResumeData() の戻り値。実際に復元できた項目だけが入る。
export interface ResumeRuntimeConfigRestoreResult {
  model?: string;
  reasoningEffort?: string | null;
  contextWindow?: number | null;
  generation?: LlmGenerationConfig | null;
}

// 【補足】実行時設定の一括復元の入口。モデル → generation → 推論強度 → コンテキストウィンドウの順に
// 復元する。モデルを先に戻すのは、後続の設定がモデル単位の preference として保存されるため。
// 各ステップの間で stillCurrent() を確認し、状態が変わっていたらその時点までの結果を返して打ち切る。
export async function restoreRuntimeConfigFromResumeData(
  config: Config,
  resumedData: SessionResumeData,
): Promise<ResumeRuntimeConfigRestoreResult> {
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const initialModel = config.getModel();
  const model = await restoreModelFromResumeData(config, resumedData);
  const resumeModel = resumedData.model?.trim();
  // 【補足】トランスクリプトのモデルに切り替えられなかった（無効化・未登録など）のに、現在のモデルが
  // それと異なる場合、別モデル向けの generation 等を当ててしまわないよう残りの復元をスキップする。
  if (resumeModel && model === undefined && config.getModel() !== resumeModel) {
    runLogger.log(
      '[session.resume] runtime_config.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_model=${resumeModel}`,
      `current_model=${config.getModel()}`,
      'reason=resume_model_not_active',
    );
    return { model };
  }
  const cliModel = config.getCliModel?.()?.trim();
  // 【補足】トランスクリプトにモデル記録がなく、CLI で --model が指定されている場合も、
  // どのモデル用の設定か分からないため復元しない。
  // `getCliModel?.()` はメソッド自体が存在しない場合（古い Config 実装やモック）に undefined を返すオプショナル呼び出し。
  if (cliModel && !resumeModel) {
    runLogger.log(
      '[session.resume] runtime_config.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_model=${resumeModel ?? 'unknown'}`,
      `cli_model=${cliModel}`,
      'reason=cli_model_override',
    );
    return { model };
  }

  const targetModel = config.getModel();
  // 【補足】非同期処理の合間に状態が変わっていないかを確認するクロージャ。
  // モデル・リクエスト識別子・セッション ID のどれかが変わっていれば false。
  // また、モデル復元をしていない（model === undefined）なら、開始時のモデルのままであることも要求する。
  const stillCurrent = () =>
    config.getModel() === targetModel &&
    (model !== undefined || targetModel === initialModel) &&
    config.getModelRequestIdentity() === identity &&
    config.getSessionId() === sessionId;
  if (!stillCurrent()) return { model };
  const generation = await restoreGenerationFromResumeData(config, resumedData);
  if (!stillCurrent()) return { model, generation };
  const reasoningEffort = await restoreReasoningEffortFromResumeData(
    config,
    resumedData,
  );
  if (!stillCurrent()) return { model, generation, reasoningEffort };
  const contextWindow = await restoreContextWindowFromResumeData(
    config,
    resumedData,
  );
  return { model, reasoningEffort, contextWindow, generation };
}

// 【補足】生成パラメータ（temperature 等のサンプリング設定や reasoning ブロック）を復元する。
// resumedData.generation が undefined なら記録なし、null なら「未設定だった」ことを表し設定を消す。
async function restoreGenerationFromResumeData(
  config: Config,
  resumedData: SessionResumeData,
): Promise<LlmGenerationConfig | null | undefined> {
  if (resumedData.generation === undefined) {
    return undefined;
  }

  let next =
    resumedData.generation === null
      ? undefined
      : normalizeLlmGenerationConfig(resumedData.generation);
  if (resumedData.generation !== null && next === undefined) {
    runLogger.log(
      '[session.resume] generation.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      'reason=invalid_generation',
    );
    return undefined;
  }

  const modelKey = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const listed = await config.getModelProviderManager().getModel(modelKey);
  // 【補足】await の間にモデルやセッションが切り替わっていたら、古い前提で書き込まないよう中断する。
  if (
    modelKey !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId()
  )
    return undefined;

  // A CLI effort override is more specific than transcript state. Preserve its
  // currently composed reasoning block while restoring sampling fields.
  // An absent block (`--reasoning-effort auto`) also replaces transcript
  // reasoning, otherwise an old explicit effort would override the CLI default.
  // CLI で指定した推論の強度はトランスクリプトの状態より優先する。
  // サンプリングのフィールドを戻す間も、現在の推論設定ブロックを維持する。
  // ブロックがない場合（`--reasoning-effort auto`）もトランスクリプトの
  // 推論設定を置き換える。さもないと過去に明示した強度が CLI の既定値を上書きしてしまう。
  if (config.getCliReasoningEffort?.() !== undefined) {
    const currentReasoning = getPreferredGeneration(config, listed)?.reasoning;
    next = normalizeLlmGenerationConfig({
      ...(next ?? {}),
      reasoning: currentReasoning,
    });
  }

  // 【補足】現在値と復元値を JSON 文字列化して比較し、差分があるときだけ保存する（不要な書き込みとログを避ける）。
  if (
    JSON.stringify(getPreferredGeneration(config, listed) ?? null) !==
    JSON.stringify(next ?? null)
  ) {
    await setPreferredGeneration(config, next, { model: listed ?? modelKey });
    runLogger.log(
      '[session.resume] generation.restored',
      `target_session=${resumedData.sessionId}`,
      `generation=${next ? 'configured' : 'none'}`,
    );
  }

  return resumedData.generation === null ? null : next;
}

// 【補足】トランスクリプトに記録されたモデルへ切り替える。切り替えた（または既に同じだった）場合は
// そのモデル名を、復元しなかった場合は undefined を返す。
// 手順:
//   1. CLI で --model が指定されていれば復元しない。
//   2. モデル一覧が取得できる場合、そのモデルが存在し有効（enabled）かを確認する。
//   3. CLI の推論強度指定があれば、切り替え前の推論設定を退避する。
//   4. config.setModel() で切り替え、退避した推論設定を新モデルに再適用する。
// 各 await の後で状態変化（競合）を確認し、変わっていれば undefined を返す。
export async function restoreModelFromResumeData(
  config: Config,
  resumedData: SessionResumeData,
): Promise<string | undefined> {
  const model = resumedData.model?.trim();
  if (!model) {
    return undefined;
  }

  if (config.getCliModel?.()) {
    runLogger.log(
      '[session.resume] model.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_model=${model}`,
      'reason=cli_model_override',
    );
    return undefined;
  }

  const manager = config.getModelProviderManager();
  const currentModel = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const models = await manager.listModels();
  // 【補足】一覧が空（プロバイダーが一覧を提供しない等）の場合は存在確認ができないので、そのまま切り替えを試みる。
  const hasListedModels = models.length > 0;
  const modelEntry = hasListedModels
    ? await manager.getModel(model)
    : undefined;
  if (
    config.getModel() !== currentModel ||
    config.getModelRequestIdentity() !== identity ||
    config.getSessionId() !== sessionId ||
    config.getCliModel?.()
  )
    return undefined;
  if (hasListedModels && (!modelEntry || modelEntry.enabled === false)) {
    runLogger.log(
      '[session.resume] model.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_model=${model}`,
      `reason=${modelEntry ? 'model_disabled' : 'model_not_found'}`,
    );
    return undefined;
  }

  if (config.getModel() === model) {
    return model;
  }

  // setModel restores per-model preferences, including clearing effort for an
  // unconfigured model. Snapshot the resolved CLI reasoning before the switch
  // so session overrides (including `auto`, `none`, and `ultracode`) survive.
  // setModel はモデルごとの設定を復元し、未設定モデルの推論強度は消去する。
  // 切り替え前に CLI で確定した推論設定を保存し、`auto`、
  // `none`、`ultracode` を含むセッションの上書きを維持する。
  const hasCliEffort = config.getCliReasoningEffort?.() !== undefined;
  const previousModel = hasCliEffort
    ? await manager.getModel(currentModel)
    : undefined;
  if (
    currentModel !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId()
  )
    return undefined;
  const cliReasoning = hasCliEffort
    ? getPreferredGeneration(config, previousModel)?.reasoning
    : undefined;
  const applied = await config.setModel(model, true);
  if (
    !applied ||
    config.getModel() !== model ||
    config.getModelRequestIdentity() !== identity ||
    config.getSessionId() !== sessionId
  )
    return undefined;
  if (hasCliEffort) {
    try {
      await setPreferredGeneration(config, {
        ...getPreferredGeneration(config, modelEntry),
        reasoning: cliReasoning,
      });
    } catch (error) {
      runLogger.log(
        '[session.resume] model.cli_reasoning_skipped',
        `target_session=${resumedData.sessionId}`,
        `model=${model}`,
        `reason=${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (
    config.getModel() !== model ||
    config.getModelRequestIdentity() !== identity ||
    config.getSessionId() !== sessionId
  )
    return undefined;
  runLogger.log(
    '[session.resume] model.restored',
    `target_session=${resumedData.sessionId}`,
    `model=${model}`,
  );

  return model;
}

// 【補足】推論強度（reasoning effort、例: low/medium/high）を復元する。
// CLI の --reasoning-effort が指定されていれば復元しない。null は「推論強度なし」に戻すことを意味する。
async function restoreReasoningEffortFromResumeData(
  config: Config,
  resumedData: SessionResumeData,
): Promise<string | null | undefined> {
  if (resumedData.reasoningEffort === undefined) {
    return undefined;
  }

  if (config.getCliReasoningEffort?.() !== undefined) {
    runLogger.log(
      '[session.resume] reasoning_effort.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_reasoning_effort=${resumedData.reasoningEffort ?? 'none'}`,
      'reason=cli_reasoning_effort_override',
    );
    return undefined;
  }

  const next =
    resumedData.reasoningEffort === null
      ? undefined
      : parseReasoningEffortLevel(resumedData.reasoningEffort);
  if (resumedData.reasoningEffort !== null && next === undefined) {
    runLogger.log(
      '[session.resume] reasoning_effort.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_reasoning_effort=${resumedData.reasoningEffort}`,
      'reason=invalid_reasoning_effort',
    );
    return undefined;
  }
  const modelKey = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const listed = await config.getModelProviderManager().getModel(modelKey);
  if (
    modelKey !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId()
  )
    return undefined;
  if (getPreferredReasoningEffort(config, listed) === next) {
    return resumedData.reasoningEffort;
  }

  try {
    await setModelPreference(
      config,
      { reasoning: { effort: next } },
      { model: listed ?? modelKey },
    );
  } catch (error) {
    runLogger.log(
      '[session.resume] reasoning_effort.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_reasoning_effort=${resumedData.reasoningEffort ?? 'none'}`,
      `reason=${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  runLogger.log(
    '[session.resume] reasoning_effort.restored',
    `target_session=${resumedData.sessionId}`,
    `reasoning_effort=${resumedData.reasoningEffort ?? 'none'}`,
  );

  return resumedData.reasoningEffort;
}

// 【補足】コンテキストウィンドウ（モデルに渡せる最大トークン数）の選択を復元する。
// CLI 指定があれば復元しない。値は正の整数で、かつモデルが対応する候補
// （getAvailableContextWindows）に含まれる場合のみ適用する。null なら設定を消して既定値に戻す。
async function restoreContextWindowFromResumeData(
  config: Config,
  resumedData: SessionResumeData,
): Promise<number | null | undefined> {
  if (resumedData.contextWindow === undefined) {
    return undefined;
  }

  if (config.getCliContextWindow?.() !== undefined) {
    runLogger.log(
      '[session.resume] context_window.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_context_window=${resumedData.contextWindow ?? 'none'}`,
      'reason=cli_context_window_override',
    );
    return undefined;
  }

  const modelKey = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const model = await config.getModelProviderManager().getModel(modelKey);
  if (
    modelKey !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId()
  )
    return undefined;

  if (resumedData.contextWindow === null) {
    if (getPreferredContextWindow(config, model) !== undefined) {
      await setModelPreference(config, {
        context: { contextWindow: undefined },
      });
      runLogger.log(
        '[session.resume] context_window.restored',
        `target_session=${resumedData.sessionId}`,
        'context_window=none',
      );
    }
    return null;
  }

  const contextWindow = resumedData.contextWindow;
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    runLogger.log(
      '[session.resume] context_window.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_context_window=${contextWindow}`,
      'reason=invalid_context_window',
    );
    return undefined;
  }

  const availableContextWindows = config.getAvailableContextWindows(model);
  if (
    availableContextWindows.length > 0 &&
    !availableContextWindows.includes(contextWindow)
  ) {
    runLogger.log(
      '[session.resume] context_window.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_context_window=${contextWindow}`,
      `model=${config.getModel()}`,
      `available_context_windows=${availableContextWindows.join(',')}`,
      'reason=unsupported_context_window',
    );
    return undefined;
  }

  if (getPreferredContextWindow(config, model) === contextWindow) {
    return contextWindow;
  }

  try {
    await setModelPreference(config, { context: { contextWindow } });
  } catch (error) {
    runLogger.log(
      '[session.resume] context_window.restore_skipped',
      `target_session=${resumedData.sessionId}`,
      `resume_context_window=${contextWindow}`,
      `reason=${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  runLogger.log(
    '[session.resume] context_window.restored',
    `target_session=${resumedData.sessionId}`,
    `context_window=${contextWindow}`,
  );

  return contextWindow;
}

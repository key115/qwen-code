/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, SetStateAction } from 'react';
import {
  getSessionUpdatePayload,
  parseDaemonBackgroundTurn,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonAvailableCommand,
  DaemonEvent,
  DaemonSessionContextStatus,
  DaemonSessionSupportedCommandsStatus,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSkillsStatus,
  GoalSnapshotV2,
  ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonCommandInfo,
  DaemonConnectionState,
  DaemonModelInfo,
  DaemonReasoningControls,
  DaemonTokenUsage,
} from './types.js';

// 【補足】このファイルの役割: デーモン（qwen serve）から届くステータス応答やイベント（ACP の
// session_update など、形が緩い JSON）を、Web Shell の接続状態 DaemonConnectionState（types.ts）の
// 各フィールド（モデル一覧、推論設定、ワークフローモード、スラッシュコマンド、ゴール状態、トークン使用量、
// Git ブランチ等）に変換・反映するマッパー群。
// 主な呼び出し元: DaemonSessionProvider.tsx（接続時の初期状態構築、イベント受信ごとの
// updateConnectionFromDaemonEvent）と actions.ts（設定変更後の再読み込み、goal() 読み込み）。
// 【補足】入力の多くは unknown 型で受け、getRecord/getString/getNumber で 1 段ずつ安全に読み出す。
// デーモンのバージョン差でキー名が揺れる（currentModelId / currentModel など）ため、複数候補を ?? で順に試す箇所が多い。

// 【補足】推論（reasoning / thinking）の強さとして有効な選択肢の一覧。
const REASONING_SELECTIONS: readonly ReasoningSelection[] = [
  'none',
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

// 【補足】文字列が有効な ReasoningSelection ならその値を、そうでなければ undefined を返す（型の絞り込み用）。
function parseReasoningSelection(
  value: string | undefined,
): ReasoningSelection | undefined {
  return REASONING_SELECTIONS.find((selection) => selection === value);
}

// 【補足】ワークスペースのプロバイダー状態（認証方式ごとのモデル一覧）を UI 用のモデル一覧に変換する。
// - currentModel: 引数の優先値 → status.current.modelId → isCurrent が立ったモデル の順で決める
// - contextWindow: 現在のモデルの contextLimit（コンテキストウィンドウのトークン上限）
// - 同じ (authType, modelId, baseUrl, envKey) の組は重複として 1 つにまとめる（'\0' 区切りでキー化）
// - モデルごとの推論設定のプレビュー（reasoningPreview）も configOptions から作る
// 【補足】`Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを抜き出した型。
export function mapProviderStatus(
  status:
    | Pick<
        DaemonWorkspaceProvidersStatus,
        'current' | 'approvalMode' | 'providers'
      >
    | undefined,
  preferredCurrentModel?: string,
): {
  models: DaemonModelInfo[];
  currentModel?: string;
  currentMode?: string;
  contextWindow?: number;
} {
  if (!status) return { models: [] };
  const seen = new Set<string>();
  const models: DaemonModelInfo[] = [];
  let currentModel = preferredCurrentModel ?? status.current?.modelId;
  const currentMode = status.approvalMode;
  let contextWindow: number | undefined;

  for (const provider of status.providers) {
    for (const model of provider.models) {
      if (!currentModel && model.isCurrent) currentModel = model.modelId;
      if (
        contextWindow === undefined &&
        (currentModel ? model.modelId === currentModel : model.isCurrent)
      ) {
        contextWindow = model.contextLimit;
      }
      const modelKey = [
        provider.authType,
        model.modelId,
        model.baseUrl ?? '',
        model.envKey ?? '',
      ].join('\0');
      if (seen.has(modelKey)) continue;
      seen.add(modelKey);
      const reasoningPreview = mapReasoningControls(model.configOptions);
      models.push({
        id: model.modelId,
        baseModelId: model.baseModelId,
        label: model.name || model.modelId,
        authType: provider.authType,
        ...(model.contextLimit !== undefined
          ? { contextWindow: model.contextLimit }
          : {}),
        ...(model.modalities !== undefined
          ? { modalities: model.modalities }
          : {}),
        ...(model.baseUrl !== undefined ? { baseUrl: model.baseUrl } : {}),
        ...(model.envKey !== undefined ? { envKey: model.envKey } : {}),
        ...(model.isRuntime ? { isRuntime: true } : {}),
        ...(reasoningPreview ? { reasoningPreview } : {}),
      });
    }
  }

  return { models, currentModel, currentMode, contextWindow };
}

// 【補足】セッションコンテキスト（session.context() の結果）の state.models から、
// 現在のモデル・利用可能モデル一覧・コンテキストウィンドウを取り出す。
// ACP の形式は揺れがあるため、id は modelId → id → value、ラベルは name → label → id の順で探す。
// 対応モダリティ（画像/PDF/音声/動画の入力可否）は _meta.modalities から boolean のものだけ拾う。
// models 情報が全く無ければ undefined（呼び出し側は既存値を維持する）。
export function mapSessionContextModels(
  status: DaemonSessionContextStatus | undefined,
):
  | {
      models: DaemonModelInfo[];
      currentModel?: string;
      contextWindow?: number;
    }
  | undefined {
  const modelState = getRecord(status?.state?.models);
  if (!modelState) return undefined;

  const currentModel =
    getString(modelState, 'currentModelId') ??
    getString(modelState, 'currentModel');
  const availableModels = modelState['availableModels'];
  const models: DaemonModelInfo[] = [];
  let contextWindow: number | undefined;

  if (Array.isArray(availableModels)) {
    for (const rawModel of availableModels) {
      const model = getRecord(rawModel);
      const modelId =
        getString(model, 'modelId') ??
        getString(model, 'id') ??
        getString(model, 'value');
      if (!modelId) continue;
      const meta = getRecord(model?.['_meta']);
      const rawModalities = getRecord(meta?.['modalities']);
      const modalities: DaemonModelInfo['modalities'] = rawModalities
        ? {}
        : undefined;
      if (rawModalities && modalities) {
        for (const key of ['image', 'pdf', 'audio', 'video'] as const) {
          if (typeof rawModalities[key] === 'boolean') {
            modalities[key] = rawModalities[key];
          }
        }
      }
      const modelContextWindow =
        getNumber(meta, 'contextLimit') ??
        getNumber(meta, 'contextWindow') ??
        getNumber(model, 'contextLimit') ??
        getNumber(model, 'contextWindow');
      if (
        contextWindow === undefined &&
        currentModel !== undefined &&
        modelId === currentModel
      ) {
        contextWindow = modelContextWindow;
      }
      models.push({
        id: modelId,
        baseModelId:
          getString(meta, 'baseModelId') ??
          getString(model, 'baseModelId') ??
          stripAcpAuthSuffix(modelId),
        label: getString(model, 'name') ?? getString(model, 'label') ?? modelId,
        ...(getString(meta, 'authType') !== undefined
          ? { authType: getString(meta, 'authType') }
          : {}),
        ...(modelContextWindow !== undefined
          ? { contextWindow: modelContextWindow }
          : {}),
        ...(modalities !== undefined ? { modalities } : {}),
        ...(getString(meta, 'baseUrl') !== undefined
          ? { baseUrl: getString(meta, 'baseUrl') }
          : {}),
        ...(getString(meta, 'envKey') !== undefined
          ? { envKey: getString(meta, 'envKey') }
          : {}),
        ...(typeof meta?.['isRuntime'] === 'boolean'
          ? { isRuntime: meta['isRuntime'] }
          : {}),
      });
    }
  }

  if (!currentModel && models.length === 0 && !Array.isArray(availableModels))
    return undefined;
  return { models, currentModel, contextWindow };
}

// 【補足】ACP の configOptions（設定項目の配列）から id='reasoning_effort' の項目を探し、
// UI の推論コントロール（ON/OFF トグルと強さの選択肢）を組み立てる。扱えない形なら undefined（UI 非表示）。
// 判定の流れ:
//   1. 選択肢に 'none'（推論 OFF）が無く、思考必須（thinkingMandatory）でもなければ対象外
//   2. 現在値が選択肢に含まれない、または思考必須なのに 'none' なら不整合として対象外
//   3. toggleOnly（ON/OFF のみで強さを選べないモデル）なら 'default' を必須として ON/OFF だけ返す
//   4. それ以外は 'none'/'default' を除いた強さ一覧（efforts）と、現在の強さ・既定の強さを返す
// canEnable=false（有効化不可）、canDisable=false（無効化不可）、enableValue（有効化時に送る値）は
// 該当するときだけプロパティを付ける。
export function mapReasoningControls(
  configOptions: unknown,
): DaemonReasoningControls | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const option = configOptions
    .map(getRecord)
    .find((item) => getString(item, 'id') === 'reasoning_effort');
  const rawOptions = option?.['options'];
  if (!option || !Array.isArray(rawOptions)) return undefined;
  const values = rawOptions.flatMap((item) => {
    const value = parseReasoningSelection(getString(getRecord(item), 'value'));
    return value ? [value] : [];
  });
  const meta = getRecord(option['_meta']);
  const reasoningMeta = getRecord(meta?.['qwenCode/reasoning']);
  const thinkingMandatory = reasoningMeta?.['thinkingMandatory'] === true;
  if (!thinkingMandatory && !values.includes('none')) return undefined;
  const currentValue = parseReasoningSelection(
    getString(option, 'currentValue'),
  );
  if (!currentValue || !values.includes(currentValue)) return undefined;
  if (thinkingMandatory && currentValue === 'none') return undefined;
  const effortValues = values.filter(
    (value) => value !== 'none' && value !== 'default',
  );
  if (reasoningMeta?.['toggleOnly'] === true) {
    if (!values.includes('default')) return undefined;
    return {
      enabled: currentValue !== 'none',
      effort: 'default',
      efforts: [],
      ...(reasoningMeta?.['canEnable'] === false ? { canEnable: false } : {}),
      ...(thinkingMandatory ? { canDisable: false } : {}),
    };
  }
  if (effortValues.length === 0) return undefined;
  const defaultEffort = effortValues.find(
    (value) => value === getString(reasoningMeta, 'defaultEffort'),
  );
  const effort =
    effortValues.find((value) => value === currentValue) ??
    defaultEffort ??
    'default';
  return {
    enabled: currentValue !== 'none',
    effort,
    efforts: effortValues,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(reasoningMeta?.['canEnable'] === false ? { canEnable: false } : {}),
    ...(reasoningMeta?.['enableValue'] === 'default'
      ? { enableValue: 'default' as const }
      : {}),
    ...(thinkingMandatory ? { canDisable: false } : {}),
  };
}

// 【補足】configOptions から id='workflow_mode' の項目を検証してワークフローモードの状態に変換する。
// - 該当項目が無い → 'unsupported'（このデーモン/モデルはワークフローモード非対応）
// - 複数ある、型が select でない、値が on/off でない、選択肢に on/off が揃っていない、
//   _meta['qwen.workflowMode'] の available/effective が boolean でない、
//   effective が (requested && available) と矛盾する、reason が文字列でない → 'unknown'
// - すべて正しければ 'ready' と requested/available/effective/reason を返す
// 不正なデータを UI に反映しないよう厳しめに検証している。
export function mapWorkflowMode(
  configOptions: unknown,
): Pick<DaemonConnectionState, 'workflowMode' | 'workflowModeStatus'> {
  const unknown = {
    workflowMode: undefined,
    workflowModeStatus: 'unknown' as const,
  };
  if (!Array.isArray(configOptions)) return unknown;
  const matches = configOptions
    .map(getRecord)
    .filter((item) => item?.['id'] === 'workflow_mode');
  if (matches.length === 0) {
    return { workflowMode: undefined, workflowModeStatus: 'unsupported' };
  }
  if (matches.length !== 1) return unknown;
  const option = matches[0];
  const value = option?.['currentValue'];
  const choices = option?.['options'];
  const meta = getRecord(getRecord(option?.['_meta'])?.['qwen.workflowMode']);
  if (
    option?.['type'] !== 'select' ||
    (value !== 'on' && value !== 'off') ||
    !Array.isArray(choices) ||
    !['on', 'off'].every((choice) =>
      choices.some((item) => getRecord(item)?.['value'] === choice),
    ) ||
    typeof meta?.['available'] !== 'boolean' ||
    typeof meta['effective'] !== 'boolean' ||
    meta['effective'] !== (value === 'on' && meta['available']) ||
    (meta['reason'] !== undefined && typeof meta['reason'] !== 'string')
  )
    return unknown;
  return {
    workflowModeStatus: 'ready',
    workflowMode: {
      requested: value === 'on',
      available: meta['available'],
      effective: meta['effective'],
      ...(typeof meta['reason'] === 'string' ? { reason: meta['reason'] } : {}),
    },
  };
}

// 【補足】イベントが ACP の config_option_update（設定項目の変更通知）なら configOptions を取り出す。
export function getConfigOptionsUpdate(
  event: DaemonEvent,
): { configOptions: unknown } | undefined {
  if (event.type !== 'session_update') return undefined;
  const update = getSessionUpdatePayload(event.data);
  return update?.sessionUpdate === 'config_option_update'
    ? { configOptions: update.configOptions }
    : undefined;
}

// 【補足】新しい configOptions を接続状態に反映した新しい状態オブジェクトを返す（イミュータブル更新）。
// ワークフローモードが 'unknown' と判定された場合は、既存の workflowMode 値を残す（状態だけ unknown にする）。
// 推論コントロールは毎回作り直し、context.state.configOptions も差し替える。
export function applyConfigOptions(
  current: DaemonConnectionState,
  configOptions: unknown,
): DaemonConnectionState {
  const mode = mapWorkflowMode(configOptions);
  return {
    ...current,
    ...mode,
    ...(mode.workflowModeStatus === 'unknown'
      ? { workflowMode: current.workflowMode }
      : {}),
    reasoning: mapReasoningControls(configOptions),
    context:
      current.context && Array.isArray(configOptions)
        ? {
            ...current.context,
            state: { ...current.context.state, configOptions },
          }
        : current.context,
  };
}

// 【補足】session.context() で取得したセッション設定全体（モデル・モード・configOptions）を接続状態に反映する。
// actions.ts の refreshSessionRecovery() / reconcileSessionConfig() から呼ばれる。
// - モデル一覧は、1 件以上あるか availableModels が配列として明示されたときだけ置き換える
// - モードが取れたときだけ planExecutionMode（プランモードの実行方式）も更新する
// - context.recovery は既存の値（復旧中の情報）を優先して維持する
export function applySessionConfigContext(
  current: DaemonConnectionState,
  context: DaemonSessionContextStatus,
): DaemonConnectionState {
  const models = mapSessionContextModels(context);
  const mode = getCurrentMode(context);
  return applyConfigOptions(
    {
      ...current,
      ...(models &&
      (models.models.length > 0 ||
        Array.isArray(getRecord(context.state.models)?.['availableModels']))
        ? { models: models.models }
        : {}),
      currentModel: models?.currentModel ?? current.currentModel,
      currentMode: mode ?? current.currentMode,
      planExecutionMode:
        mode !== undefined
          ? getPlanExecutionMode(context)
          : current.planExecutionMode,
      contextWindow: models?.contextWindow ?? current.contextWindow,
      context: {
        ...context,
        recovery: current.context?.recovery ?? context.recovery,
      },
    },
    context.state.configOptions ?? [],
  );
}

// 【補足】セッションコンテキストの configOptions から推論コントロールを作る薄いラッパー。
export function mapSessionContextReasoning(
  status: DaemonSessionContextStatus | undefined,
): DaemonReasoningControls | undefined {
  return mapReasoningControls(status?.state?.configOptions);
}

// 【補足】セッションがサポートするスラッシュコマンド一覧とスキル一覧を、UI のコマンド補完用に変換する。
// input === null のコマンドは引数を取らないので autoSubmit（選択即送信）にする。
// スキルも `_meta.source = 'skill'` のコマンドとして追加し、mergeCommands で同名をまとめる。
// 【補足】`satisfies T` は「値が型 T を満たすか検査するが、推論された型自体は変えない」TypeScript 4.9+ の構文。
export function mapSupportedCommands(
  status: DaemonSessionSupportedCommandsStatus | undefined,
): {
  commands: DaemonCommandInfo[];
  skills: string[];
} {
  if (!status) return { commands: [], skills: [] };

  const commands = status.availableCommands.map((command) => ({
    name: command.name,
    description: command.description || '',
    ...(command.input?.hint ? { argumentHint: command.input.hint } : {}),
    ...(command.input === null ? { autoSubmit: true } : {}),
    ...mapCommandMeta(command._meta),
    raw: command,
  }));
  const skillCommands = status.availableSkills.map((skill) => ({
    name: skill,
    description: '',
    raw: {
      name: skill,
      description: '',
      input: null,
      _meta: { source: 'skill' },
    } satisfies DaemonAvailableCommand,
  }));

  return {
    commands: mergeCommands(commands, skillCommands),
    skills: status.availableSkills,
  };
}

/**
 * Maps the session-less `/workspace/skills` status into slash-command entries.
 *
 * Session creation is deferred until the first prompt, so before any session
 * exists the only way to populate skill-backed slash commands (e.g. `/review`)
 * is this workspace-level status, which the daemon answers from `Config`'s
 * SkillManager without a live session. The shape mirrors the skills portion of
 * {@link mapSupportedCommands} so the deferred bootstrap and the post-attach
 * snapshot stay consistent — except workspace status carries real descriptions
 * and argument hints, which we surface here.
 *
 * 日本語
 * セッションを持たない `/workspace/skills` のステータスを、スラッシュコマンドのエントリへ変換する。
 *
 * セッションの作成は最初のプロンプトまで遅延されるため、セッションがまだ存在しない段階で
 * スキル由来のスラッシュコマンド（例: `/review`）を埋める唯一の方法が、このワークスペース単位の
 * ステータスである。デーモンはライブセッション無しで `Config` の SkillManager から応答する。
 * 形は {@link mapSupportedCommands} のスキル部分と揃えてあり、遅延ブートストラップ時と
 * アタッチ後のスナップショットで一貫性が保たれる。ただしワークスペースのステータスは実際の説明文と
 * 引数ヒントを持っているので、ここではそれらも表示に使う。
 *
 * 【補足】status が 'ok' のスキルだけを対象にする（読み込みエラーのスキルは除外）。
 * DaemonSessionProvider.tsx の接続初期化処理から呼ばれる。
 */
export function mapWorkspaceSkills(
  status: DaemonWorkspaceSkillsStatus | undefined,
): {
  commands: DaemonCommandInfo[];
  skills: string[];
} {
  if (!status) return { commands: [], skills: [] };

  const availableSkills = status.skills.filter(
    (skill) => skill.status === 'ok',
  );

  const commands = availableSkills.map((skill) => ({
    name: skill.name,
    description: skill.description || '',
    ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
    raw: {
      name: skill.name,
      description: skill.description || '',
      input: skill.argumentHint ? { hint: skill.argumentHint } : null,
      _meta: { source: 'skill' },
    } satisfies DaemonAvailableCommand,
  }));

  return {
    commands,
    skills: availableSkills.map((skill) => skill.name),
  };
}

// 【補足】複数のコマンド配列を名前で統合する。後のグループが優先だが、説明文と引数ヒントは
// 後のものが空なら前のものを残す。Map は挿入順を保持するので、最初に現れた順序で並ぶ。
export function mergeCommands(
  ...groups: DaemonCommandInfo[][]
): DaemonCommandInfo[] {
  const byName = new Map<string, DaemonCommandInfo>();
  for (const group of groups) {
    for (const command of group) {
      const existing = byName.get(command.name);
      if (existing) {
        byName.set(command.name, {
          ...existing,
          ...command,
          description: command.description || existing.description,
          argumentHint: command.argumentHint ?? existing.argumentHint,
          raw: command.raw,
        });
      } else {
        byName.set(command.name, command);
      }
    }
  }
  return [...byName.values()];
}

// 【補足】デーモンからのイベント 1 件を見て、接続状態（React の state）を更新する中心関数。
// DaemonSessionProvider.tsx のイベント購読ループから、受信したイベントごとに呼ばれる。
// setConnection は React の useState のセッター。`(current) => next` 形式の関数を渡すことで、
// 非同期に複数回呼ばれても最新の状態を基に更新できる（関数型アップデート）。
// 処理内容:
//   - session_update: バックグラウンドターン開始、トークン使用量、ゴール状態、コマンド一覧更新を反映
//   - turn_complete / turn_error: 実行中のバックグラウンドターンが終わったら解除
//   - git_branch_changed / git_status_changed: 同じワークスペースのときだけ Git 情報を更新
//   - session_metadata_updated: セッションの表示名とタイトルの由来（手動/自動）を更新
//   - model_switched / session_snapshot / approval_mode_changed: モデル・承認モードを更新
export function updateConnectionFromDaemonEvent(
  event: DaemonEvent,
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
): void {
  if (event.type === 'session_update') {
    const update = getRecord(getRecord(event.data)?.['update']);
    const meta = getRecord(update?.['_meta']);
    const backgroundTurn = parseDaemonBackgroundTurn(meta?.['backgroundTurn']);
    // 【補足】バックグラウンド通知（ユーザーの入力ではなく、バックグラウンドタスク完了などを契機に
    // デーモンが自動で開始したターン）の開始。既に終了済みとして記録されたターンなら無視する
    // （終了イベントの後に開始イベントが遅れて届いた場合に、終わったターンを復活させないため）。
    if (
      backgroundTurn &&
      meta?.['source'] === 'background_notification_turn_started'
    ) {
      setConnection((current) =>
        current.finishedBackgroundTurnId === backgroundTurn.turnId
          ? current
          : {
              ...current,
              backgroundTurn,
              backgroundTurnObservedAt: performance.now(),
            },
      );
    }
    const tokenUsage = getUsageTokenUsage(update);
    if (tokenUsage) {
      setConnection((current) => ({
        ...current,
        tokenUsage,
        tokenCount: getTokenCountFromUsage(tokenUsage),
      }));
    }
    const goalState = getGoalState(update);
    if (goalState) {
      setConnection((current) => ({
        ...current,
        goalState: selectGoalState(current.goalState, goalState),
      }));
    }
    if (getString(update, 'sessionUpdate') === 'available_commands_update') {
      const { commands, skills } = mapAvailableCommandsUpdate(update);
      // An available_commands_update is the daemon's authoritative snapshot of
      // the current slash commands, so assign it directly (matching `skills`)
      // rather than keeping the previous list when it is empty — otherwise a
      // command list that shrank to empty would leave stale entries
      // autocompleting.
      // available_commands_update は、現在のスラッシュコマンドに関するデーモンの正式なスナップショットなので、
      // 空のときに前のリストを残すのではなく（`skills` と同様に）そのまま代入する。そうしないと、
      // コマンド一覧が空に縮んだ場合に古いエントリが補完候補に残り続けてしまう。
      setConnection((current) => ({
        ...current,
        commands,
        skills,
      }));
    }
    return;
  }

  switch (event.type) {
    case 'turn_complete':
    case 'turn_error': {
      const promptId =
        getString(getRecord(event.data), 'promptId') ?? event.promptId;
      setConnection((current) =>
        current.backgroundTurn?.turnId === promptId
          ? {
              ...current,
              backgroundTurn: undefined,
              finishedBackgroundTurnId: promptId,
              backgroundTurnObservedAt: performance.now(),
            }
          : current,
      );
      break;
    }
    // 【補足】workspace 以外（standalone/live）のセッション、または別ワークスペース宛ての通知は無視する。
    case 'git_branch_changed': {
      const data = getRecord(event.data);
      const workspaceCwd = getString(data, 'workspaceCwd');
      const branch = getString(data, 'branch');
      setConnection((current) =>
        (current.sessionContext !== undefined &&
          current.sessionContext.kind !== 'workspace') ||
        (workspaceCwd && workspaceCwd !== current.workspaceCwd)
          ? current
          : { ...current, gitBranch: branch },
      );
      break;
    }
    case 'git_status_changed': {
      const data = getRecord(event.data);
      const workspaceCwd = getString(data, 'workspaceCwd');
      setConnection((current) =>
        (current.sessionContext !== undefined &&
          current.sessionContext.kind !== 'workspace') ||
        (workspaceCwd && workspaceCwd !== current.workspaceCwd)
          ? current
          : {
              ...current,
              gitStatus: data as unknown as DaemonWorkspaceGitStatus,
            },
      );
      break;
    }
    case 'session_metadata_updated': {
      const data = getRecord(event.data);
      if (Object.prototype.hasOwnProperty.call(data ?? {}, 'displayName')) {
        const displayName = getString(data, 'displayName');
        const titleSource = getString(data, 'titleSource');
        setConnection((current) => ({
          ...current,
          displayName,
          titleSource:
            displayName && (titleSource === 'manual' || titleSource === 'auto')
              ? titleSource
              : // A metadata event that echoes the unchanged name without an
                // explicit provenance (the bridge's pr-only publish) does not
                // change the title, so it must not strip the provenance the
                // `/clear` carry reads. Only a changed name of unknown
                // provenance resets it.
                // 日本語: 変更されていない名前を明示的な由来（provenance）なしで送り返すだけの
                // メタデータイベント（ブリッジの pr-only な発行）はタイトルを変えないので、
                // `/clear` の引き継ぎが参照する由来情報を消してはならない。
                // 由来が不明で、かつ名前が変わった場合にだけ由来をリセットする。
                displayName && displayName === current.displayName
                ? current.titleSource
                : undefined,
        }));
      }
      break;
    }
    // 【補足】モデル切替。空文字なら「モデル未選択」として contextWindow も消す。
    // 別モデルに変わった場合、推論コントロールはモデル依存なので一旦クリアする（後で configOptions から再設定）。
    case 'model_switched': {
      const modelId = getRecord(event.data)?.['modelId'];
      if (typeof modelId === 'string') {
        setConnection((current) => ({
          ...current,
          currentModel: modelId || undefined,
          ...(modelId ? {} : { contextWindow: undefined }),
          reasoning:
            current.currentModel === modelId ? current.reasoning : undefined,
        }));
      }
      break;
    }
    // 【補足】承認モード（default / plan / auto-edit / yolo 等）の更新。plan モードのときだけ
    // planExecutionMode（プラン承認後の実行方式）を保持する。
    case 'session_snapshot': {
      const data = getRecord(event.data);
      const mode = getString(data, 'currentApprovalMode');
      if (mode)
        setConnection((current) => ({
          ...current,
          currentMode: mode,
          planExecutionMode:
            mode === 'plan' ? getString(data, 'planExecutionMode') : undefined,
        }));
      break;
    }
    case 'approval_mode_changed': {
      const data = getRecord(event.data);
      const mode = getString(data, 'next') ?? getString(data, 'mode');
      if (mode) {
        setConnection((current) => ({
          ...current,
          currentMode: mode,
          planExecutionMode:
            mode === 'plan' ? getString(data, 'planExecutionMode') : undefined,
        }));
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Reconcile a `goal()` READ against whatever landed while it was in flight.
 *
 * A read the daemon answered while goal-less carries no `clearedGoal`
 * tombstone, so `selectGoalState` derives the clear target from the goal a
 * concurrent create installed meanwhile — accepting the clear AND tombstoning
 * that goal's identity, after which its own later frames at the same revision
 * are rejected as superseded. Stamp the read with the goal observed when it was
 * ISSUED: a bare-null response may only clear the goal it actually observed.
 *
 * Returns `current` unchanged when the read is stale, so callers can compare
 * identity to skip the state write entirely.
 *
 * 日本語
 * `goal()` の読み込み（READ）結果を、その読み込みが実行中（in flight）だった間に届いた更新と突き合わせる。
 *
 * ゴールが無い状態でデーモンが応答した読み込み結果には `clearedGoal`（削除の墓標 / tombstone）が付かない。
 * そのため `selectGoalState` は、同時並行の作成処理がその間に設定したゴールから削除対象を導き出してしまい、
 * 削除を受け入れたうえでそのゴールの識別情報を墓標として記録してしまう。その結果、同じリビジョンで
 * 後から届くそのゴール自身のフレームが「置き換え済み」として拒否されてしまう。
 * これを防ぐため、読み込みを「発行した時点」で観測していたゴールで結果に印を付ける:
 * 単なる null 応答が削除してよいのは、実際に観測していたゴールだけである。
 *
 * 読み込み結果が古い（stale）場合は `current` をそのまま返すので、呼び出し側は参照の同一性を比較して
 * 状態の書き込み自体を省略できる。
 *
 * 【補足】呼び出し元: actions.ts のゴール読み込み処理、DaemonSessionProvider.tsx の接続初期化。
 */
export function selectGoalStateFromRead(
  current: GoalSnapshotV2 | undefined,
  incoming: GoalSnapshotV2,
  observedGoalId: string | undefined,
): GoalSnapshotV2 {
  if (
    incoming.goal === null &&
    !incoming.clearedGoal &&
    current?.goal &&
    current.goal.goalId !== observedGoalId
  ) {
    return current;
  }
  return selectGoalState(current, incoming);
}

// 【補足】ゴール（/goal で設定する長期目標）のスナップショットを、現在値と新着値のどちらを採用するか決める。
// ネットワーク経由のフレームは順序が入れ替わって届くことがあるため、goalId / revision（改訂番号）/
// updatedAt（更新時刻）で新旧を判定し、古いフレームで新しい状態を上書きしないようにする。
// 判定の流れ:
//   1. 新着が「ゴール削除（goal=null）」の場合: 削除対象（clearedGoal、無ければ現在のゴール等）を特定し、
//      現在のゴールがそれより新しい／別物なら削除を無視する。受け入れるなら削除対象を clearedGoalOrder に記録
//   2. 現在が削除済みで新着がゴールありの場合: 削除したゴールの古いフレームなら無視（復活させない）
//   3. 置き換え済み（superseded）台帳にある古いゴールのフレームなら無視
//   4. 同じゴールで revision/updatedAt が古いフレームなら無視
//   5. 別ゴールへの置き換えなら、旧ゴールを台帳に記録して新着を採用
// 台帳は WeakMap でスナップショットオブジェクトに紐づけ、採用されたスナップショットへ引き継いでいく。
export function selectGoalState(
  current: GoalSnapshotV2 | undefined,
  incoming: GoalSnapshotV2,
): GoalSnapshotV2 {
  const supersededByCurrent = current
    ? supersededGoals.get(current)
    : undefined;
  let displacedGoal: GoalOrderIdentity | undefined;
  if (incoming.goal === null) {
    const clearedGoal =
      incoming.clearedGoal ??
      current?.goal ??
      (current ? clearedGoalOrder.get(current) : undefined);
    if (clearedGoal) {
      if (
        current?.goal &&
        (current.goal.goalId !== clearedGoal.goalId ||
          current.goal.revision > clearedGoal.revision ||
          (current.goal.revision === clearedGoal.revision &&
            current.goal.updatedAt > clearedGoal.updatedAt))
      ) {
        return current;
      }
      displacedGoal = {
        goalId: clearedGoal.goalId,
        revision: clearedGoal.revision,
        updatedAt: clearedGoal.updatedAt,
      };
      clearedGoalOrder.set(incoming, displacedGoal);
    }
  }
  if (current?.goal === null && incoming.goal) {
    const clearedGoal = clearedGoalOrder.get(current);
    if (
      clearedGoal?.goalId === incoming.goal.goalId &&
      isSupersededGoalFrame(clearedGoal, incoming.goal)
    ) {
      return current;
    }
  }
  if (current && incoming.goal) {
    // A goal this session already cleared or replaced must not come back over
    // its successor. `goal-runtime` attaches `clearedGoal` only to a clear, so
    // for a replacement this ledger is the sole ordering identity a
    // different-goalId frame can be judged against.
    // このセッションで既に削除または置き換えたゴールが、後継のゴールの上に復活してはならない。
    // `goal-runtime` は `clearedGoal` を削除時にしか付けないので、置き換えの場合は、
    // goalId の異なるフレームを判定できる順序情報はこの台帳（ledger）だけである。
    const superseded = supersededByCurrent?.get(incoming.goal.goalId);
    if (superseded && isSupersededGoalFrame(superseded, incoming.goal)) {
      return current;
    }
  }
  if (
    current?.goal &&
    incoming.goal &&
    current.goal.goalId === incoming.goal.goalId &&
    (incoming.goal.revision < current.goal.revision ||
      (incoming.goal.revision === current.goal.revision &&
        incoming.goal.updatedAt < current.goal.updatedAt))
  ) {
    return current;
  }
  if (
    current?.goal &&
    incoming.goal &&
    current.goal.goalId !== incoming.goal.goalId
  ) {
    displacedGoal = {
      goalId: current.goal.goalId,
      revision: current.goal.revision,
      updatedAt: current.goal.updatedAt,
    };
  }
  rememberSupersededGoals(incoming, supersededByCurrent, displacedGoal);
  // Null and different-goal snapshots have no shared revision domain, so keep
  // their existing transport arrival-order semantics.
  // null のスナップショットや別ゴールのスナップショットは共通のリビジョン空間を持たないので、
  // 従来どおりトランスポートの到着順で扱う（後から届いたものを採用する）。
  return incoming;
}

// 【補足】ゴールの新旧判定に使う識別情報（ID・改訂番号・更新時刻）。
interface GoalOrderIdentity {
  goalId: string;
  revision: number;
  updatedAt: number;
}

/** True when `goal` is at or behind an identity the session already superseded. （`goal` が、セッションで既に置き換え済みの識別情報と同じか、それより古い場合に true。） */
function isSupersededGoalFrame(
  superseded: GoalOrderIdentity,
  goal: { revision: number; updatedAt: number },
): boolean {
  return (
    goal.revision < superseded.revision ||
    (goal.revision === superseded.revision &&
      goal.updatedAt <= superseded.updatedAt)
  );
}

/**
 * Carry the superseded-goal ledger forward onto the accepted snapshot, adding
 * the goal this snapshot displaces. The ledger is bounded: a session replaces
 * goals a handful of times, and only the most recent identities can still have
 * frames in flight.
 *
 * 日本語
 * 置き換え済みゴールの台帳を、採用されたスナップショットへ引き継ぎ、このスナップショットが押しのけた
 * ゴールを追加する。台帳のサイズには上限がある: 1 セッションでゴールが置き換えられる回数は数回程度であり、
 * まだ転送中のフレームを持ちうるのは直近の識別情報だけだからである。
 * 【補足】Map は挿入順を保持するので、delete→set で末尾（最新）に移し、上限超過分は先頭（最古）から捨てる（LRU 的な挙動）。
 */
function rememberSupersededGoals(
  snapshot: GoalSnapshotV2,
  inherited: ReadonlyMap<string, GoalOrderIdentity> | undefined,
  displaced: GoalOrderIdentity | undefined,
): void {
  if (!inherited && !displaced) return;
  const next = new Map(inherited ?? []);
  // An accepted goal is live again (a newer revision cleared the guard above),
  // so its stale identity no longer applies.
  // 採用されたゴールは再び有効になった（より新しいリビジョンが上のガードを通過した）ので、
  // その古い識別情報はもう当てはまらない。
  if (snapshot.goal) next.delete(snapshot.goal.goalId);
  if (displaced) {
    next.delete(displaced.goalId);
    next.set(displaced.goalId, displaced);
  }
  while (next.size > MAX_SUPERSEDED_GOALS) {
    const oldest = next.keys().next();
    if (oldest.done) break;
    next.delete(oldest.value);
  }
  if (next.size === 0) return;
  supersededGoals.set(snapshot, next);
}

// 【補足】置き換え済み台帳に保持する最大件数。
const MAX_SUPERSEDED_GOALS = 8;

// 【補足】「削除（goal=null）スナップショット」→「そのとき削除されたゴールの識別情報」の対応表。
// WeakMap なのでスナップショットが不要になれば自動的に GC される。
const clearedGoalOrder = new WeakMap<GoalSnapshotV2, GoalOrderIdentity>();

/**
 * Identities of goals a snapshot has superseded (cleared or replaced),
 * inherited forward so a late frame from any of them cannot resurrect over the
 * goal that displaced it.
 *
 * 日本語
 * あるスナップショットが置き換えた（削除または差し替えた）ゴールの識別情報群。
 * 後続のスナップショットへ引き継ぐことで、どのゴールの遅れたフレームも、それを押しのけたゴールの上に
 * 復活できないようにする。
 */
const supersededGoals = new WeakMap<
  GoalSnapshotV2,
  ReadonlyMap<string, GoalOrderIdentity>
>();

// 【補足】session_update の _meta.goalState を検証して GoalSnapshotV2（バージョン 2 の形式）に変換する。
// v !== 2、activity が idle/running/verifying 以外、必須フィールド欠落や型不正の場合は undefined（無視）。
// goal=null（ゴール削除）なら clearedGoal（削除したゴールの識別情報）も検証して付ける。
function getGoalState(
  update: Record<string, unknown> | undefined,
): GoalSnapshotV2 | undefined {
  const raw = getRecord(getRecord(update?.['_meta'])?.['goalState']);
  if (getNumber(raw, 'v') !== 2) return undefined;
  const activity = getString(raw, 'activity');
  if (
    activity !== 'idle' &&
    activity !== 'running' &&
    activity !== 'verifying'
  ) {
    return undefined;
  }
  if (raw?.['goal'] === null) {
    const clearedGoal = getRecord(raw['clearedGoal']);
    const clearedGoalId = getString(clearedGoal, 'goalId');
    const clearedRevision = getNumber(clearedGoal, 'revision');
    const clearedUpdatedAt = getNumber(clearedGoal, 'updatedAt');
    if (
      raw['clearedGoal'] !== undefined &&
      (!clearedGoalId ||
        clearedRevision === undefined ||
        clearedRevision <= 0 ||
        clearedUpdatedAt === undefined)
    ) {
      return undefined;
    }
    return {
      v: 2,
      goal: null,
      activity,
      ...(clearedGoalId &&
      clearedRevision !== undefined &&
      clearedUpdatedAt !== undefined
        ? {
            clearedGoal: {
              goalId: clearedGoalId,
              revision: clearedRevision,
              updatedAt: clearedUpdatedAt,
            },
          }
        : {}),
    };
  }
  const source = getRecord(raw?.['goal']);
  const goalId = getString(source, 'goalId');
  const revision = getNumber(source, 'revision');
  const objective = getString(source, 'objective');
  const status = getString(source, 'status');
  const evidenceCursor = getRecord(source?.['evidenceCursor']);
  const recordId = evidenceCursor?.['recordId'];
  const turnCount = getNumber(source, 'turnCount');
  const activeTimeMs = getNumber(source, 'activeTimeMs');
  const tokensUsed = getNumber(source, 'tokensUsed');
  const tokenBudget = getNumber(source, 'tokenBudget');
  const turnBudget = getNumber(source, 'turnBudget');
  const activeTimeBudgetMs = getNumber(source, 'activeTimeBudgetMs');
  const createdAt = getNumber(source, 'createdAt');
  const updatedAt = getNumber(source, 'updatedAt');
  if (
    !goalId ||
    revision === undefined ||
    !objective ||
    (status !== 'active' &&
      status !== 'paused' &&
      status !== 'blocked' &&
      status !== 'usage_limited' &&
      status !== 'complete') ||
    (recordId !== null && typeof recordId !== 'string') ||
    turnCount === undefined ||
    activeTimeMs === undefined ||
    createdAt === undefined ||
    updatedAt === undefined
  ) {
    return undefined;
  }
  const lastReason = getString(source, 'lastReason');
  const limitKindRaw = getString(source, 'limitKind');
  const limitKind =
    limitKindRaw === 'evidence_catalog' ||
    limitKindRaw === 'checkpoint_request' ||
    limitKindRaw === 'token_budget' ||
    limitKindRaw === 'turn_budget' ||
    limitKindRaw === 'time_budget'
      ? limitKindRaw
      : undefined;
  return {
    v: 2,
    activity,
    goal: {
      goalId,
      revision,
      objective,
      status,
      evidenceCursor: { recordId },
      turnCount,
      activeTimeMs,
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      ...(turnBudget !== undefined ? { turnBudget } : {}),
      ...(activeTimeBudgetMs !== undefined ? { activeTimeBudgetMs } : {}),
      createdAt,
      updatedAt,
      ...(lastReason ? { lastReason } : {}),
      ...(limitKind ? { limitKind } : {}),
    },
  };
}

// 【補足】セッション状態の displayName（空白のみなら無し扱い）。
export function getSessionDisplayName(
  state: Record<string, unknown> | undefined,
): string | undefined {
  const displayName = getString(state, 'displayName');
  return displayName?.trim() ? displayName : undefined;
}

// 【補足】以下 3 つはセッションコンテキストから現在の承認モード・プラン実行方式・モデルを読むヘルパー。
export function getCurrentMode(
  status: DaemonSessionContextStatus | undefined,
): string | undefined {
  const modes = getRecord(status?.state?.modes);
  return getString(modes, 'currentModeId') ?? getString(modes, 'currentMode');
}

export function getPlanExecutionMode(
  status: DaemonSessionContextStatus | undefined,
): string | undefined {
  if (getCurrentMode(status) !== 'plan') return undefined;
  const modes = getRecord(status?.state?.modes);
  return getString(getRecord(modes?.['_meta']), 'planExecutionMode');
}

export function getCurrentModel(
  status: DaemonSessionContextStatus | undefined,
): string | undefined {
  const models = getRecord(status?.state?.models);
  return (
    getString(models, 'currentModelId') ?? getString(models, 'currentModel')
  );
}

/**
 * Latest usage token count carried in a replay snapshot, or undefined if
 * no replayed event has one. Token usage is not part of the attach-time
 * status fetches — it only arrives on streaming `session_update` events —
 * so on session load the last usage-bearing replay event is the freshest
 * count available.
 *
 * 日本語
 * 再生（replay）スナップショットに含まれる最新のトークン使用量。使用量を持つイベントが無ければ undefined。
 * トークン使用量はアタッチ時のステータス取得には含まれず、ストリーミングの `session_update` イベントでのみ
 * 届く。そのため、セッションのロード時には、使用量を持つ最後の replay イベントが入手できる最新の値となる。
 */
export function getReplayTokenCount(
  events: readonly DaemonEvent[],
): number | undefined {
  return getTokenCountFromUsage(getReplayTokenUsage(events));
}

// 【補足】ステータスバーに表示する「現在のコンテキスト使用トークン数」を決める。
// inputTokens（入力 = 現在のコンテキスト長に近い）を優先、無ければ totalTokens。
// どちらも 0 以下／無しなら、全数値の合計を使う。合計も 0 なら undefined。
export function getTokenCountFromUsage(
  usage: DaemonTokenUsage | undefined,
): number | undefined {
  const preferred = usage?.inputTokens ?? usage?.totalTokens;
  if (preferred !== undefined && preferred > 0) return preferred;
  if (!usage) return undefined;
  const total = Object.values(usage).reduce(
    (sum, value) => sum + (typeof value === 'number' ? value : 0),
    0,
  );
  return total > 0 ? total : undefined;
}

// 【補足】replay イベントを末尾（新しい方）から走査し、最初に見つかった有効なトークン使用量を返す。
export function getReplayTokenUsage(
  events: readonly DaemonEvent[],
): DaemonTokenUsage | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    try {
      const event = events[i];
      if (event.type !== 'session_update') continue;
      const update = getSessionUpdatePayload(event.data);
      const tokenUsage = getUsageTokenUsage(update);
      if (tokenUsage) return tokenUsage;
    } catch {
      // Malformed replay events are skipped, mirroring the replay
      // injection loop — a usage scan must not fail the whole attach.
      // 不正な replay イベントは、replay 注入ループと同様にスキップする。
      // 使用量の走査が原因でアタッチ全体が失敗してはならない。
    }
  }
  return undefined;
}

// Sub-agent usage events carry `parentToolCallId` in `_meta`; skip them
// so the status bar only reflects the main conversation's context usage.
// サブエージェントの使用量イベントは `_meta` に `parentToolCallId` を持つので、それらはスキップする。
// これによりステータスバーはメイン会話のコンテキスト使用量だけを反映する。
function getUsageTokenUsage(
  update: Record<string, unknown> | undefined,
): DaemonTokenUsage | undefined {
  const meta = getRecord(update?.['_meta']);
  if (meta?.['parentToolCallId'] !== undefined) return undefined;
  const usage = getRecord(meta?.['usage']);
  const tokenUsage: DaemonTokenUsage = {
    ...mapTokenUsageNumber(usage, 'inputTokens'),
    ...mapTokenUsageNumber(usage, 'outputTokens'),
    ...mapTokenUsageNumber(usage, 'totalTokens'),
    ...mapTokenUsageNumber(usage, 'thoughtTokens'),
    ...mapTokenUsageNumber(usage, 'cachedReadTokens'),
  };
  return getTokenCountFromUsage(tokenUsage) !== undefined
    ? tokenUsage
    : undefined;
}

// 【補足】usage[key] が 0 以上の有限数なら `{ [key]: 値 }` を返す（計算プロパティ名でキーを動的に指定）。
// 呼び出し側でスプレッドして、有効なキーだけを持つオブジェクトを組み立てる。
function mapTokenUsageNumber(
  usage: Record<string, unknown> | undefined,
  key: keyof DaemonTokenUsage,
): Partial<DaemonTokenUsage> {
  const value = getNumber(usage, key);
  return value !== undefined && value >= 0 ? { [key]: value } : {};
}

// 【補足】ACP の available_commands_update（コマンド一覧の更新通知）を UI 用コマンド一覧に変換する。
// スキル一覧は update.availableSkills、無ければ update._meta.availableSkills から取る（形式の揺れに対応）。
function mapAvailableCommandsUpdate(
  update: Record<string, unknown> | undefined,
): {
  commands: DaemonCommandInfo[];
  skills: string[];
} {
  if (!update) return { commands: [], skills: [] };

  const commandRecords = Array.isArray(update['availableCommands'])
    ? update['availableCommands']
    : [];
  const commands = commandRecords.flatMap((raw): DaemonCommandInfo[] => {
    const command = getRecord(raw);
    const name = getString(command, 'name');
    if (!name) return [];
    const input = getRecord(command?.['input']);
    const daemonCommand: DaemonAvailableCommand = {
      name,
      description: getString(command, 'description') ?? '',
      input: input ? { hint: getString(input, 'hint') ?? '' } : null,
      _meta: getRecord(command?.['_meta']) ?? null,
    };
    return [
      {
        name,
        description: daemonCommand.description ?? '',
        ...(daemonCommand.input?.hint
          ? { argumentHint: daemonCommand.input.hint }
          : {}),
        ...(daemonCommand.input === null ? { autoSubmit: true } : {}),
        ...mapCommandMeta(daemonCommand._meta),
        raw: daemonCommand,
      },
    ];
  });
  const nestedSkills = getRecord(update['_meta'])?.['availableSkills'];
  const rawSkills = Array.isArray(update['availableSkills'])
    ? update['availableSkills']
    : Array.isArray(nestedSkills)
      ? nestedSkills
      : [];
  const skills = rawSkills.filter(
    (skill): skill is string => typeof skill === 'string',
  );
  const skillCommands = skills.map((skill) => ({
    name: skill,
    description: '',
    raw: {
      name: skill,
      description: '',
      input: null,
      _meta: { source: 'skill' },
    } satisfies DaemonAvailableCommand,
  }));

  return {
    commands: mergeCommands(commands, skillCommands),
    skills,
  };
}

// 【補足】コマンドの _meta から、由来（source: builtin / skill / mcp 等）と別名（altNames）を取り出す。
function mapCommandMeta(
  meta: Record<string, unknown> | null | undefined,
): Pick<DaemonCommandInfo, 'source' | 'altNames'> {
  const record = meta ?? undefined;
  const source = getString(record, 'source');
  const altNames = Array.isArray(record?.['altNames'])
    ? record['altNames'].filter(
        (name): name is string => typeof name === 'string',
      )
    : [];
  return {
    ...(source ? { source } : {}),
    ...(altNames.length > 0 ? { altNames } : {}),
  };
}

// 【補足】以下は unknown な JSON 値を安全に読むためのヘルパー（オブジェクト / 非空文字列 / 有限数）。
function getRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

// 【補足】ACP のモデル ID 末尾の `(認証方式)` を取り除いてベースのモデル ID を得る。
// 例: 'qwen3.8-max(USE_OPENAI)' → 'qwen3.8-max'。末尾が `)` でなければそのまま返す。
function stripAcpAuthSuffix(modelId: string): string {
  const closeIdx = modelId.lastIndexOf(')');
  const openIdx = modelId.lastIndexOf('(');
  if (openIdx >= 0 && closeIdx === modelId.length - 1 && openIdx < closeIdx) {
    return modelId.slice(0, openIdx);
  }
  return modelId;
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「モデルごとの個別設定（model preferences）」API を登録する。
// 設定キー `model.preferences` に、モデルキー（"<authType>/<モデル ID>[#<endpoint の SHA-256>]"、
// core の getModelPreferenceKey() が生成）ごとに
// コンテキストウィンドウ上限（contextWindow）と推論（thinking/reasoning）の有効化・強度（effort）を保存する。
// - GET  /workspace/model-preferences, /workspaces/:workspace/model-preferences … 一覧と各スコープの値・由来を返す
// - PATCH 同パス … body: { scope: 'user'|'workspace', changes: [...] } で更新し、影響ランタイムを再読み込みさせる
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceModelPreferencesRoutes(app, {...})。
// モデル一覧（カタログ）は workspace-providers-status.ts の listWorkspacePreferenceModels() が作る。
// 値の解釈は packages/core/src/models/model-preferences.ts（readModelPreference）。
import type { Application, RequestHandler } from 'express';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { normalizeReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import {
  readModelPreference,
  type ModelPreference,
} from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { realpathNearestExisting } from '@qwen-code/qwen-code-core/utils/paths.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import {
  readSettingsSnapshot,
  SettingScope,
  type LoadedSettings,
} from '../../config/settings.js';
import { getGlobalQwenDirLite } from '../../config/storage-paths-lite.js';
import {
  sanitizeDaemonLogLine,
  writeStderrLine,
} from '../../utils/stdioHelpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { WorkspaceSettingsWrites } from '../workspace-service/types.js';
import {
  listWorkspacePreferenceModels,
  type WorkspacePreferenceModel,
} from '../workspace-providers-status.js';

const SETTING_KEY = 'model.preferences';
// 【補足】Scope=書き込み可能なスコープ、Source=値の由来（システム設定・モデル既定値を含む）、
// Field=ポリシーでロックされ得る個々の項目。いずれも文字列リテラルのユニオン型。
type Scope = 'user' | 'workspace';
type Source = Scope | 'system' | 'model';
type Field = 'contextWindow' | 'enabled' | 'effort';

// 【補足】PATCH の changes 配列 1 要素の形。各フィールドは
// undefined=変更しない / null=設定を削除して継承値に戻す / 値=上書き、の 3 通りの意味を持つ。
// `NonNullable<ModelPreference['reasoning']>['effort']` はインデックスアクセス型で、
// ModelPreference.reasoning（null/undefined を除いた型）の effort プロパティの型を取り出している。
interface PreferencesPatch {
  key: string;
  contextWindow?: number | null;
  reasoning?: {
    enabled?: boolean | null;
    effort?: NonNullable<ModelPreference['reasoning']>['effort'] | null;
  };
}

// 【補足】クライアント起因の更新エラー。status に HTTP ステータス（既定 400）を持ち、
// ハンドラーの catch でそのまま応答コードに使われる。
// `readonly status = 400` はコンストラクタ引数プロパティ（引数宣言と同時にフィールド定義する TS 構文）。
class PreferenceUpdateError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

// 【補足】`value is ...` は型ガード（type predicate）。true を返した分岐では value の型が絞り込まれる。
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】PATCH の changes を厳密に検証して PreferencesPatch[] に変換する。
// - 空配列・同じ key の重複・未知のプロパティは拒否。
// - contextWindow は正の安全な整数か null のみ。
// - reasoning は enabled（boolean|null）と effort（正規化済みの文字列|null）のみ許可。
// 不正なら PreferenceUpdateError（400）を投げる。
function parseChanges(value: unknown): PreferencesPatch[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PreferenceUpdateError('changes must contain at least one model');
  }
  const keys = new Set<string>();
  return value.map((entry: unknown) => {
    if (
      !isObject(entry) ||
      typeof entry['key'] !== 'string' ||
      keys.has(entry['key']) ||
      Object.keys(entry).some(
        (key) => !['key', 'contextWindow', 'reasoning'].includes(key),
      )
    ) {
      throw new PreferenceUpdateError('Expected one change per model key');
    }
    const { contextWindow, reasoning } = entry;
    if (
      (contextWindow === undefined && reasoning === undefined) ||
      (contextWindow !== undefined &&
        contextWindow !== null &&
        (typeof contextWindow !== 'number' ||
          !Number.isSafeInteger(contextWindow) ||
          contextWindow < 1))
    ) {
      throw new PreferenceUpdateError(
        'contextWindow must be a positive integer or null',
      );
    }
    if (
      reasoning !== undefined &&
      (!isObject(reasoning) ||
        Object.keys(reasoning).length === 0 ||
        Object.keys(reasoning).some(
          (field) => field !== 'enabled' && field !== 'effort',
        ) ||
        (reasoning['enabled'] !== undefined &&
          reasoning['enabled'] !== null &&
          typeof reasoning['enabled'] !== 'boolean') ||
        (reasoning['effort'] !== undefined &&
          reasoning['effort'] !== null &&
          (typeof reasoning['effort'] !== 'string' ||
            normalizeReasoningEffort(reasoning['effort']) !==
              reasoning['effort'])))
    ) {
      throw new PreferenceUpdateError('Invalid reasoning preference');
    }
    keys.add(entry['key']);
    return entry as unknown as PreferencesPatch;
  });
}

// 【補足】複数の ModelPreference を左から順に浅くマージする（後ろが優先）。
// reasoning だけは入れ子オブジェクトなので、別途中身同士をマージして上書き消失を防ぐ。
// `...values` は可変長引数（Java の varargs に相当）。
function mergePreferences(
  ...values: Array<ModelPreference | undefined>
): ModelPreference {
  return values.reduce<ModelPreference>(
    (merged, value) => ({
      ...merged,
      ...value,
      ...(value?.reasoning
        ? { reasoning: { ...merged.reasoning, ...value.reasoning } }
        : {}),
    }),
    {},
  );
}

// 【補足】マージ済みの設定値から「実際に適用される値」を計算する。
// contextWindow はモデルの上限（contextLimit）以下の正の整数ならその値、そうでなければ上限値。
// reasoning はモデルごとの解決関数（resolveReasoning）に、全体設定の reasoningEffort を fallback として渡して決める。
function effectivePreference(
  model: WorkspacePreferenceModel,
  value: ModelPreference,
  fallback: string | undefined,
): ModelPreference {
  const window = value.contextWindow;
  const reasoning = model.resolveReasoning(value.reasoning, fallback);
  return {
    contextWindow:
      window &&
      Number.isSafeInteger(window) &&
      window > 0 &&
      window <= model.contextLimit
        ? window
        : model.contextLimit,
    ...(reasoning ? { reasoning } : {}),
  };
}

// 【補足】指定スコープの settings.json に書かれた、指定モデルキーの設定を正規化して読む。
function configuredValue(
  settings: LoadedSettings,
  scope: SettingScope,
  key: string,
) {
  return readModelPreference(
    settings.forScope(scope).settings.model?.preferences?.[key],
  );
}

// 【補足】System スコープ（管理者ポリシー）で設定済みの項目は、ユーザー/ワークスペースから
// 変更できない「ロック項目」として返す。patchPreference() で 403 判定に使われる。
function lockedFields(settings: LoadedSettings, key: string): Field[] {
  const system = configuredValue(settings, SettingScope.System, key);
  return [
    ...(system?.contextWindow !== undefined ? ['contextWindow' as const] : []),
    ...(system?.reasoning?.enabled !== undefined ? ['enabled' as const] : []),
    ...(system?.reasoning?.effort !== undefined ? ['effort' as const] : []),
  ];
}

// 【補足】GET 応答の 1 モデル分を組み立てる。
// - descriptor: モデル情報（関数 resolveReasoning は JSON 化できないので分割代入で除外）
// - values.user / workspace: 各スコープに保存された生の値
// - values.userEffective / effective: ユーザースコープ視点・ワークスペース視点の実効値
// - values.inherited: そのスコープの値を消したときに継承される値（UI の「既定に戻す」表示用）
// - sources / inheritedSources: 各項目の値がどこ由来か（system / workspace / user / model）
// 優先順位は System > Workspace > User > SystemDefaults > モデル既定値。
function serializeModel(
  settings: LoadedSettings,
  model: WorkspacePreferenceModel,
) {
  const { resolveReasoning: _resolveReasoning, ...descriptor } = model;
  const { key } = model;
  const user = configuredValue(settings, SettingScope.User, key) ?? {};
  const workspace = settings.workspaceSettingsActive
    ? (configuredValue(settings, SettingScope.Workspace, key) ?? {})
    : {};
  const system = configuredValue(settings, SettingScope.System, key);
  const systemDefaults = configuredValue(
    settings,
    SettingScope.SystemDefaults,
    key,
  );
  const userEffort =
    settings.system.settings.model?.reasoningEffort ??
    settings.user.settings.model?.reasoningEffort ??
    settings.systemDefaults.settings.model?.reasoningEffort;
  const workspaceEffort = settings.merged.model?.reasoningEffort;
  const locked = lockedFields(settings, key);
  // 【補足】項目ごとの由来を判定するローカル関数。includeUser / includeWorkspace で
  // 「どのスコープまでを考慮するか」を切り替え、実効値と継承値の両方の由来計算に再利用する。
  const sources = (
    includeUser: boolean,
    includeWorkspace = false,
  ): Record<Field, Source> => {
    const source = (field: Field): Source => {
      const has = (value: ModelPreference | undefined) =>
        field === 'contextWindow'
          ? value?.contextWindow !== undefined
          : value?.reasoning?.[field] !== undefined;
      if (has(system)) return 'system';
      if (includeWorkspace && has(workspace)) return 'workspace';
      if (includeUser && has(user)) return 'user';
      return has(systemDefaults) ? 'system' : 'model';
    };
    return {
      contextWindow: source('contextWindow'),
      enabled: source('enabled'),
      effort: source('effort'),
    };
  };
  return {
    ...descriptor,
    locked,
    values: {
      user,
      workspace,
      userEffective: effectivePreference(
        model,
        mergePreferences(systemDefaults, user, system),
        userEffort,
      ),
      effective: effectivePreference(
        model,
        settings.merged.model?.preferences?.[key] ?? {},
        workspaceEffort,
      ),
      inherited: {
        user: effectivePreference(
          model,
          mergePreferences(systemDefaults, system),
          userEffort,
        ),
        workspace: effectivePreference(
          model,
          mergePreferences(systemDefaults, user, system),
          workspaceEffort,
        ),
      },
    },
    sources: sources(true, true),
    inheritedSources: { user: sources(false), workspace: sources(true) },
  };
}

// 【補足】既存の設定値（previous）に 1 件の変更（patch）を適用した新しい値を返す。
// 1. ロック項目を変更しようとしたら 403。
// 2. contextWindow がモデル上限超過、thinking の有効/無効がモデル非対応、effort が非対応なら 400。
// 3. null は削除、undefined は据え置き、値は上書き。
// 4. reasoning が空になったらキーごと取り除く（空オブジェクトを保存しない）。
// `!= null` は null と undefined の両方を弾く緩い比較（意図的に使用）。
function patchPreference(
  model: WorkspacePreferenceModel,
  previous: ModelPreference | undefined,
  patch: PreferencesPatch,
  locked: Field[],
): ModelPreference {
  const { contextWindow, reasoning } = patch;
  const enabled = reasoning?.enabled;
  const effort = reasoning?.effort;
  const edited = { contextWindow, enabled, effort };
  if (locked.some((field) => edited[field] !== undefined)) {
    throw new PreferenceUpdateError(
      'This model preference is managed by policy',
      403,
    );
  }
  if (contextWindow != null && contextWindow > model.contextLimit) {
    throw new PreferenceUpdateError('Context window exceeds the model limit');
  }
  if (
    enabled != null &&
    !(enabled ? model.reasoning?.canEnable : model.reasoning?.canDisable)
  ) {
    throw new PreferenceUpdateError(
      'The model does not support this thinking setting',
    );
  }
  if (effort != null && !model.reasoning?.efforts.includes(effort)) {
    throw new PreferenceUpdateError('The model does not support this effort');
  }
  const next = { ...previous, reasoning: { ...previous?.reasoning } };
  if (contextWindow === null) delete next.contextWindow;
  else if (contextWindow !== undefined) next.contextWindow = contextWindow;
  if (enabled === null) delete next.reasoning.enabled;
  else if (enabled !== undefined) next.reasoning.enabled = enabled;
  if (effort === null) delete next.reasoning.effort;
  else if (effort !== undefined) next.reasoning.effort = effort;
  const { reasoning: nextReasoning, ...other } = next;
  return Object.keys(nextReasoning).length ? next : other;
}

// 【補足】内部用ランタイム（Conversations 用など）と SSH リモートワークスペースではこの機能を提供しない。
function supportsWorkspacePreferences(runtime: WorkspaceRuntime): boolean {
  return (
    !isInternalWorkspaceRuntime(runtime) &&
    !runtime.routeFileSystemFactory.sshWorkspace
  );
}

// 【補足】設定保存後、ランタイムに反映させる処理。
// 1. ACP 拡張メソッド workspaceReload（modelPreferencesOnly: true）で子プロセス側の設定を再読み込みさせる。
//    セッション未作成（SessionNotFoundError）や世代クローズは「反映不要」とみなし失敗扱いにしない。
// 2. settings_changed イベントをクライアントへ配信する（originatorClientId で発信元を識別）。
// 戻り値 false は再読み込み失敗を意味し、呼び出し側で 500（要デーモン再起動）を返す。
async function notifyPreferencesChanged(
  runtime: WorkspaceRuntime,
  scope: Scope,
  clientId?: string,
): Promise<boolean> {
  let refreshed = true;
  try {
    runtime.generationGuard?.assertOpen();
    await runtime.bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: runtime.workspaceCwd, modelPreferencesOnly: true },
    );
  } catch (error) {
    if (
      !(error instanceof SessionNotFoundError) &&
      !isGenerationClosedError(error)
    ) {
      refreshed = false;
      logPreferenceError('Model preferences refresh failed', error);
    }
  }
  try {
    runtime.generationGuard?.assertOpen();
    runtime.bridge.publishWorkspaceEvent({
      type: 'settings_changed',
      data: { key: SETTING_KEY, value: undefined, scope },
      ...(clientId ? { originatorClientId: clientId } : {}),
    });
  } catch (error) {
    logPreferenceError('Model preferences event failed', error);
  }
  return refreshed;
}

// 【補足】エラーを stderr に記録する。ANSI/制御文字除去 → 資格情報のマスク → ログ行の無害化 → 500 文字に
// 切り詰め、の順で処理し、ログ注入や秘密情報漏洩を防ぐ。
function logPreferenceError(message: string, error: unknown): void {
  const detail = sanitizeDaemonLogLine(
    redactLogCredentials(
      stripAnsiAndControl(
        error instanceof Error ? error.message : String(error),
      ),
    ),
  ).slice(0, 500);
  writeStderrLine(`qwen serve: ${message}: ${detail}`);
}

export function registerWorkspaceModelPreferencesRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    getEnv: (
      runtime: WorkspaceRuntime,
    ) => Readonly<Record<string, string | undefined>>;
    persistSettings: (
      workspace: string,
      writes: WorkspaceSettingsWrites,
      assertOpen?: () => void,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ) => Promise<void>;
  },
): void {
  // 【補足】qualified=false で単数形（プライマリワークスペース）、true で複数形（:workspace 指定）の
  // 両ルートを同じハンドラー実装で登録する。
  for (const qualified of [false, true]) {
    const route = qualified
      ? '/workspaces/:workspace/model-preferences'
      : '/workspace/model-preferences';
    // 【補足】handle はメソッド名を受け取って Express ハンドラーを返す高階関数（カリー化）。
    // 処理の流れ: ランタイム解決 → 信頼確認 → 機能対応確認 → (PATCH なら検証・保存・通知) → 最新値を返す。
    const handle =
      (method: 'GET' | 'PATCH'): RequestHandler =>
      async (req, res) => {
        const primary = deps.workspaceRegistry.primaryEntry;
        const runtime = qualified
          ? resolveWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res)
          : primary.state === 'active'
            ? primary.current?.runtime
            : undefined;
        if (!runtime) {
          if (!qualified) sendWorkspaceRuntimeUnavailable(res, primary);
          return;
        }
        if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
        if (!supportsWorkspacePreferences(runtime)) {
          res.status(404).json({ code: 'model_preferences_unavailable' });
          return;
        }

        const requireOpen = () => runtime.generationGuard?.assertOpen();
        const { workspaceCwd } = runtime;
        try {
          requireOpen();
          const env = deps.getEnv(runtime);
          const catalog = (settings: LoadedSettings) =>
            listWorkspacePreferenceModels(workspaceCwd, settings, env);
          if (method === 'PATCH') {
            const clientId = parseAndValidateWorkspaceClientId(
              req,
              res,
              runtime.bridge,
            );
            if (clientId === null) return;
            const scope: unknown = req.body?.scope;
            if (scope !== 'workspace' && scope !== 'user') {
              throw new PreferenceUpdateError(
                'scope must be user or workspace',
              );
            }
            const changes = parseChanges(req.body?.changes);
            // 【補足】persistSettings には「現在の設定を受け取って書き込み内容を返す関数」を渡す。
            // 実装（run-qwen-serve.ts の persistSettingsFn）は withSettingsLock のロック内で最新の settings を
            // 読み、この関数でパッチを適用してから書き込むため、並行更新があっても読み込み〜書き込みの間に
            // 値がずれない（read-modify-write をロックで直列化する競合回避）。
            // カタログに無いモデルキーは 409（クライアントに再読み込みを促す）。
            await deps.persistSettings(
              workspaceCwd,
              (settings) => {
                if (
                  scope === 'workspace' &&
                  (!settings.isTrusted || !settings.workspaceSettingsActive)
                ) {
                  throw new PreferenceUpdateError(
                    'Workspace settings cannot be edited',
                    403,
                  );
                }
                const target =
                  scope === 'user' ? SettingScope.User : SettingScope.Workspace;
                const models = new Map(
                  catalog(settings).map((model) => [model.key, model]),
                );
                const next: Record<string, ModelPreference | undefined> = {
                  ...settings.forScope(target).originalSettings.model
                    ?.preferences,
                };
                for (const patch of changes) {
                  const model = models.get(patch.key);
                  if (!model)
                    throw new PreferenceUpdateError(
                      'Model catalog changed. Reload settings and retry.',
                      409,
                    );
                  const value = patchPreference(
                    model,
                    next[patch.key],
                    patch,
                    lockedFields(settings, patch.key),
                  );
                  if (Object.keys(value).length) next[patch.key] = value;
                  else delete next[patch.key];
                }
                return [
                  {
                    scope: target,
                    key: SETTING_KEY,
                    value: next,
                  },
                ];
              },
              requireOpen,
              env,
            );
            requireOpen();
            // 【補足】ユーザースコープの変更は、同じユーザー設定ディレクトリ（~/.qwen）を共有する
            // すべての信頼済みランタイムに影響するため、実パスを比較して通知対象を決める。
            // ワークスペーススコープなら対象ランタイムのみ。
            const userHome = realpathNearestExisting(getGlobalQwenDirLite(env));
            const affected =
              scope === 'workspace'
                ? [runtime]
                : deps.workspaceRegistry
                    .list()
                    .filter(
                      (candidate) =>
                        candidate.trusted &&
                        supportsWorkspacePreferences(candidate) &&
                        realpathNearestExisting(
                          getGlobalQwenDirLite(deps.getEnv(candidate)),
                        ) === userHome,
                    );
            const refreshResults = await Promise.all(
              affected.map((candidate) =>
                notifyPreferencesChanged(
                  candidate,
                  scope,
                  candidate === runtime ? clientId : undefined,
                ),
              ),
            );
            requireOpen();
            if (refreshResults.includes(false)) {
              res.status(500).json({
                error:
                  'Model preferences were saved. Restart the daemon to finish applying them.',
                code: 'runtime_update_error',
                requiresRestart: true,
              });
              return;
            }
          }

          const settings = readSettingsSnapshot(workspaceCwd, {
            environment: env,
            workspaceTrusted: true,
          });
          res.json({
            workspaceWritable: settings.workspaceSettingsActive,
            models: catalog(settings).map((model) =>
              serializeModel(settings, model),
            ),
          });
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          if (error instanceof PreferenceUpdateError) {
            res.status(error.status).json({
              error: error.message,
              code: 'invalid_model_preferences',
            });
            return;
          }
          logPreferenceError(`${method} ${route} failed`, error);
          res.status(500).json({
            error:
              method === 'GET'
                ? 'Unable to load model preferences'
                : 'Unable to update model preferences',
          });
        }
      };
    // 【補足】GET は書き込み用ゲート（mutate）を通さず、PATCH は mutate({ strict: true }) で厳格な認可を要求する。
    app.get(route, handle('GET'));
    app.patch(route, deps.mutate({ strict: true }), handle('PATCH'));
  }
}

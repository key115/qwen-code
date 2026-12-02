/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「設定済みモデル（modelProviders）の管理」API を登録する（primary ワークスペースのみ）。
// - GET    /workspace/models … settings の modelProviders に登録されたモデルの一覧（各モデルに sha256 の key 付き）
// - PATCH  /workspace/models … body: { key, contextWindowSize } でモデルのコンテキストウィンドウ上限を更新（null で解除）
// - DELETE /workspace/models … body: { key?, authType, modelId, baseUrl? } でモデル定義を削除し、
//   そのモデルを参照していた選択（model.name / imageModel / fastModel / modelFallbacks など）も整理する
// 書き込みは persistSettings()（設定ファイルへの書き込み、ロック付き）で行い、変更をクライアントへ
// broadcastSettingsChanged() で通知、syncModelProvidersRuntime() で稼働中ランタイムにモデル定義を再読み込みさせる。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceModelsRoutes(app, {...})（persistSettings 注入時のみ）。
// 関連: serve/model-configuration.ts（一覧化・key 計算）、serve/model-providers-edit.ts、
// routes/workspace-model-preferences.ts（モデルごとの個別設定）。

import * as os from 'node:os';
import {
  findModelConfiguration,
  findModelConfigurationForDeletion,
  isConversationModelConfiguration,
  isImageModelConfiguration,
  listModelConfigurations,
} from '../model-configuration.js';
import type { Application, Request, Response } from 'express';
import {
  AuthType,
  resolveModelId,
  tryResolveModelProtocol,
} from '@qwen-code/qwen-code-core';
import {
  LoadedSettings,
  loadSettings,
  SettingScope,
} from '../../config/settings.js';
import { buildRuntimeEnvironment } from '../../config/environment.js';
import {
  getOwnKeyScope,
  getWritableScopes,
} from '../../config/modelProvidersScope.js';
import { getSettingDefinition } from '../../config/settingsUtils.js';
import {
  getAuthTypeFromEnv,
  resolveCliGenerationConfig,
} from '../../utils/modelConfigUtils.js';
import { sanitizeProviderBaseUrl } from '../../utils/acpModelUtils.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  isActiveModelSelection,
  type RemoveModelTarget,
} from '../model-providers-edit.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
} from '../workspace-service/types.js';
import type { ServeModelProviderRuntimeSyncResult } from '../types.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';

// 【補足】設定の書き込み関数の型。writes（スコープ・キー・値の組の配列）をまとめて保存する。
// assertGenerationOpen は書き込みロック内・コミット前に呼ばれ、例外を投げると書き込みを中止できる
// （下の DELETE では「読み込み後に設定ファイルが他から変更されていないか」の検査に使う）。
type PersistSettings = (
  workspace: string,
  writes: WorkspaceSettingsWrite[],
  assertGenerationOpen?: () => void,
) => Promise<void>;

const MAX_MODEL_FIELD_LENGTH = 1024;

// 【補足】内部の SettingScope 列挙値を、クライアントへ送る文字列（'workspace' | 'user'）に変換する。
function scopeToWire(scope: SettingScope): string {
  // Writes are only ever Workspace/User (the scope helpers never return others),
  // so reject anything else loudly rather than silently reporting it as 'user'.
  // 書き込み先は Workspace か User のどちらかしかない（スコープ判定ヘルパーはそれ以外を返さない）ので、
  // それ以外を黙って 'user' と報告するのではなく、明示的に例外にする。
  if (scope === SettingScope.Workspace) return 'workspace';
  if (scope === SettingScope.User) return 'user';
  throw new Error(`unexpected settings scope for wire mapping: ${scope}`);
}

// 【補足】server.ts から注入される依存。
// - env: primary ランタイムの実効環境変数（Workspace スコープでの認証方式判定に使う）
// - baseEnv: ワークスペース設定を含まない基準の環境変数（User スコープの選択判定に使う）
// - updateModelContextWindow: PATCH の実処理。成功したスコープを返し、競合・曖昧なら undefined
// - broadcastSettingsChanged: 設定変更イベントを SSE 等で接続中クライアントに通知する
// - syncModelProvidersRuntime: 稼働中ランタイムへモデル定義の再読み込みを依頼し、
//   applied / deferred / failed のいずれかを返す（User スコープなら全ワークスペースが対象）
// `?:` の付いたものは任意（未注入なら機能を無効化または省略する）。
export interface WorkspaceModelsRouteDeps {
  boundWorkspace: string;
  env?: Readonly<Record<string, string | undefined>>;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSettings: PersistSettings;
  updateModelContextWindow?: (
    workspace: string,
    key: string,
    size: number | null,
    assertGenerationOpen: () => void,
  ) => Promise<'user' | 'workspace' | undefined>;
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  syncModelProvidersRuntime?: (
    writeScope: SettingScope,
    method: 'PATCH' | 'DELETE',
  ) => Promise<ServeModelProviderRuntimeSyncResult>;
}

// 【補足】DELETE の本文から削除対象を取り出して検証する。
// 戻り値はユニオン型で、成功時は削除対象（RemoveModelTarget + 任意の key）、失敗時は { error, code }。
// 呼び出し側は `'error' in parsed` で判別する（in 演算子による型の絞り込み。Java なら結果型の
// サブクラス判定に相当）。key は sha256 の 16 進 64 文字のみ許可。
function parseTarget(
  body: Record<string, unknown>,
): (RemoveModelTarget & { key?: string }) | { error: string; code: string } {
  const key = body['key'];
  if (
    key !== undefined &&
    (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))
  ) {
    return {
      error: 'Invalid model configuration key',
      code: 'invalid_model_key',
    };
  }
  const authType = body['authType'];
  const modelId = body['modelId'];
  const baseUrl = body['baseUrl'];
  if (typeof authType !== 'string' || !authType.trim()) {
    return { error: '`authType` is required', code: 'invalid_auth_type' };
  }
  if (typeof modelId !== 'string' || !modelId.trim()) {
    return { error: '`modelId` is required', code: 'invalid_model_id' };
  }
  if (baseUrl !== undefined && typeof baseUrl !== 'string') {
    return { error: '`baseUrl` must be a string', code: 'invalid_base_url' };
  }
  if (typeof baseUrl === 'string' && baseUrl.length > MAX_MODEL_FIELD_LENGTH) {
    return {
      error: '`baseUrl` exceeds length limit',
      code: 'invalid_base_url',
    };
  }
  if (
    authType.length > MAX_MODEL_FIELD_LENGTH ||
    modelId.length > MAX_MODEL_FIELD_LENGTH
  ) {
    return { error: 'field exceeds length limit', code: 'invalid_field' };
  }
  // Return trimmed values — validation trims, so raw padding would otherwise
  // fail the exact string match in removeModelFromProviders (misleading 404).
  // 前後の空白を除いた値を返す。検証側は trim して比較するため、生の値のままだと
  // removeModelFromProviders の完全一致比較に失敗し、紛らわしい 404 になってしまう。
  const trimmedBaseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  return {
    ...(key ? { key } : {}),
    authType: authType.trim(),
    modelId: modelId.trim(),
    ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
  };
}

/**
 * Removes a configured model from `modelProviders` in the scope that owns the
 * effective model-provider config. When the removed model was the active
 * selection, `model.name`/`model.baseUrl` are cleared in the same write so the
 * runtime doesn't keep pointing at a model that no longer exists.
 *
 * 日本語
 * 実効的なモデルプロバイダー設定を持っているスコープの `modelProviders` から、設定済みモデルを削除する。
 * 削除したモデルが現在選択中のモデルだった場合は、同じ書き込みで `model.name` / `model.baseUrl` もクリアし、
 * ランタイムが存在しないモデルを指し続けないようにする。
 * 【注意: 実装との差異】この JSDoc は DELETE の挙動だけを説明しているが、この関数は
 * GET（一覧）と PATCH（コンテキストウィンドウ更新）のルートも登録する。
 */
export function registerWorkspaceModelsRoutes(
  app: Application,
  deps: WorkspaceModelsRouteDeps,
): void {
  const {
    boundWorkspace,
    mutate,
    safeBody,
    persistSettings,
    broadcastSettingsChanged,
    parseAndValidateClientId,
  } = deps;

  // 【補足】一覧取得。`deps.captureGenerationAssertion?.()?.()` は「関数があれば呼び、返ってきた関数が
  // あればそれも呼ぶ」というオプショナルチェーンの連続で、世代が閉じていれば例外になる。
  // 未信頼ワークスペースではワークスペース設定を読まない（他の設定系ルートと同じ方針）。
  app.get('/workspace/models', (_req, res) => {
    try {
      deps.captureGenerationAssertion?.()?.();
      const trusted = deps.isWorkspaceTrusted?.();
      const loaded = loadSettings(boundWorkspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: trusted === false,
        workspaceTrusted: trusted,
      });
      res.json({ models: listModelConfigurations(loaded) });
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      writeStderrLine('qwen serve: GET /workspace/models failed');
      res.status(500).json({ error: 'Unable to load model configurations' });
    }
  });

  // 【補足】コンテキストウィンドウ上限の更新。
  // 1. key（64 桁 16 進）と contextWindowSize（1〜10,000,000 の整数、または null で解除）を検証
  // 2. updateModelContextWindow() で設定を書き換え（未注入なら 501、競合・曖昧なら 409）
  // 3. 'modelProviders' の変更を通知し、稼働中ランタイムへ同期（失敗しても応答は成功扱いで status: failed を添える）
  // requiresRestart: true を常に返すのは、既存セッションには再起動まで反映されないため【推測】。
  app.patch('/workspace/models', mutate({ strict: true }), async (req, res) => {
    const assertGenerationOpen =
      deps.captureGenerationAssertion?.() ?? (() => {});
    try {
      assertGenerationOpen();
      const body = safeBody(req);
      const key = body['key'];
      const size = body['contextWindowSize'];
      if (
        typeof key !== 'string' ||
        !/^[a-f0-9]{64}$/.test(key) ||
        (size !== null &&
          (typeof size !== 'number' ||
            !Number.isInteger(size) ||
            size < 1 ||
            size > 10_000_000))
      ) {
        res
          .status(400)
          .json({ error: 'Invalid model key or context window size' });
        return;
      }
      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;
      if (!deps.updateModelContextWindow) {
        res
          .status(501)
          .json({ error: 'Model configuration editing is unavailable' });
        return;
      }
      const scope = await deps.updateModelContextWindow(
        boundWorkspace,
        key,
        size,
        assertGenerationOpen,
      );
      assertGenerationOpen();
      if (!scope) {
        res.status(409).json({
          error:
            'Model configuration changed or is ambiguous. Reload and try again.',
        });
        return;
      }
      try {
        broadcastSettingsChanged('modelProviders', undefined, scope, clientId);
      } catch {
        writeStderrLine('qwen serve: model configuration broadcast failed');
      }
      let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
      try {
        runtimeSync = await deps.syncModelProvidersRuntime?.(
          scope === 'user' ? SettingScope.User : SettingScope.Workspace,
          'PATCH',
        );
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        runtimeSync = { status: 'failed' };
      }
      assertGenerationOpen();
      res.json({
        updated: true,
        requiresRestart: true,
        ...(runtimeSync ? { runtimeSync } : {}),
      });
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return;
      writeStderrLine('qwen serve: PATCH /workspace/models failed');
      res.status(500).json({ error: 'Unable to update model configuration' });
    }
  });

  app.delete(
    '/workspace/models',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      try {
        assertGenerationOpen();
      } catch {
        res.set('Retry-After', '1');
        res.status(503).json({
          error: 'Workspace runtime is not active.',
          code: 'workspace_runtime_unavailable',
        });
        return;
      }
      const parsed = parseTarget(safeBody(req));
      if ('error' in parsed) {
        res.status(400).json({ error: parsed.error, code: parsed.code });
        return;
      }

      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;

      // 【補足】書き込んだ 1 キー分の変更をクライアントへ通知する。通知の失敗はログだけ出して握りつぶす
      // （設定の保存自体は成功しているので、応答を失敗にしない）。
      const broadcastWrite = (write: WorkspaceSettingsWrite) => {
        try {
          broadcastSettingsChanged(
            write.key,
            write.value,
            scopeToWire(write.scope),
            clientId,
          );
        } catch (err) {
          writeStderrLine(
            `qwen serve: DELETE /workspace/models broadcast error (key=${write.key}): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      };

      // 【補足】楽観的ロックの競合を表す番兵（sentinel）エラー。catch 側で `err === conflict` と
      // 同一インスタンス比較して 409 に変換する。
      const conflict = new Error(
        'Model settings changed. Reload and try again.',
      );
      let writes: WorkspaceSettingsWrite[];
      let clearedActiveModel = false;
      try {
        const workspaceTrusted = deps.isWorkspaceTrusted?.();
        const loaded = loadSettings(boundWorkspace, {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: workspaceTrusted === false,
          workspaceTrusted,
        });
        // 【補足】削除対象のモデル定義を特定する。key があれば key で、無ければ authType/modelId/baseUrl で探す。
        // 複数該当（'ambiguous'）・key 指定なのに見つからない・authType 不一致は、クライアントの表示が古い
        // 可能性があるので 409（再読み込みを促す）。key なしで見つからなければ 404。
        const configuration = parsed.key
          ? findModelConfiguration(loaded, parsed.key)
          : findModelConfigurationForDeletion(loaded, parsed);
        if (
          configuration === 'ambiguous' ||
          (parsed.key && !configuration) ||
          (configuration && configuration.authType !== parsed.authType)
        ) {
          res.status(409).json({
            error:
              'Model configuration changed or is ambiguous. Reload and try again.',
          });
          return;
        }
        if (!configuration) {
          res.status(404).json({
            error: 'Model not found in configured providers',
            code: 'model_not_found',
          });
          return;
        }
        // 【補足】削除後の modelProviders を 2 種類作る。
        // - next: 所有スコープの「元の設定値」（originalSettings: 環境変数展開前）から該当エントリを除いたもの。
        //   これを実際にファイルへ書き込む
        // - remainingProviders: マージ後の設定から該当エントリを除いたもの。削除後も同じ modelId を
        //   別の経路（authType + baseUrl）で提供するモデルが残るかの判定（remaining）に使う。
        //   qwen-oauth は対象外、経路が同じものは seenRoutes で重複排除する
        // `!` は非 null アサーション（TypeScript に「ここは undefined ではない」と伝える。実行時検査は無い）。
        const scope = configuration.scope;
        const modelProviders =
          loaded.forScope(scope).originalSettings.modelProviders ?? {};
        const resolvedProviders =
          loaded.forScope(scope).settings.modelProviders ?? {};
        const removedBaseUrl = configuration.model.baseUrl;
        const next = { ...modelProviders };
        const remainingProviders = { ...loaded.merged.modelProviders };
        next[configuration.provider] = modelProviders[
          configuration.provider
        ]!.filter((_, index) => index !== configuration.index);
        remainingProviders[configuration.provider] = resolvedProviders[
          configuration.provider
        ]!.filter((_, index) => index !== configuration.index);
        const removedModelId = configuration.model.id;
        const seenRoutes = new Set<string>();
        const remaining = Object.entries(remainingProviders).flatMap(
          ([provider, models]) => {
            if (!Array.isArray(models)) return [];
            return models.flatMap((model) => {
              if (model?.id !== removedModelId) return [];
              const authType = tryResolveModelProtocol(
                provider,
                model,
                loaded.merged.providerProtocol,
              );
              if (!authType || authType === 'qwen-oauth') return [];
              const route = JSON.stringify([authType, model.baseUrl ?? '']);
              if (seenRoutes.has(route)) return [];
              seenRoutes.add(route);
              return [{ model, authType }];
            });
          },
        );

        writes = [{ scope, key: 'modelProviders', value: next }];

        // 【補足】ここから「現在選択中のモデル（model.name / model.baseUrl）が削除で無効になるか」を
        // 書き込み可能な各スコープ（User / Workspace）ごとに判定し、無効になるならそのスコープの
        // model.name / model.baseUrl を空文字で上書き（tombstone: 墓標として空値を書き、下位スコープの値を打ち消す）する。
        // 各スコープでの判定手順:
        // 1. そのスコープから見た設定（User なら Workspace 上書きを除いたもの）と環境変数で、
        //    実際に選択される認証方式とモデル（activeSelection）を解決する
        // 2. 削除後のプロバイダー一覧で、選択中モデルに一致する生き残り（survivor）を探す
        // 3. 生き残りが無い、または会話用モデルでなければ selectionAffected = true
        // 4. 影響を受け（selectionAffected）、かつ「そのスコープ自身に書かれた」model.name / model.baseUrl
        //    （scopeModel）が削除対象と一致するなら、そのスコープに空値を書き込む
        //    （マージ後の値で判定する selectionMatches は、応答の clearedActiveModel の決定に使う）

        const activeTarget: RemoveModelTarget = {
          authType: parsed.authType,
          modelId: removedModelId,
          ...(removedBaseUrl ? { baseUrl: removedBaseUrl } : {}),
        };
        const isOpenAiFamily = (authType: string | undefined): boolean =>
          authType === AuthType.USE_OPENAI ||
          authType === AuthType.USE_OPENAI_RESPONSES;
        // A User selection must also work outside this workspace. Resolve it
        // without Workspace overrides, using the same settings merge policies.
        // User スコープの選択は、このワークスペースの外でも機能しなければならない。
        // そこで Workspace の上書きを除き、同じ設定マージ方針のまま解決する。
        // 【補足】workspace 部分を空にした LoadedSettings を作り直し、その merged を「User から見た設定」とする。
        const userSettings = new LoadedSettings(
          loaded.system,
          loaded.systemDefaults,
          loaded.user,
          { ...loaded.workspace, settings: {}, originalSettings: {} },
          false,
          new Set(),
        ).merged;
        let workspaceSelectionSurvives = false;
        for (const activeScope of getWritableScopes(loaded)) {
          // 【補足】validProviders: プロトコル（認証方式）を解決できないモデルを除いたプロバイダー一覧。
          // selectionEnv: User スコープなら基準環境変数 + ユーザー設定から組み立てた実効環境変数、
          // Workspace スコープならランタイムの実効環境変数。認証方式の判定（getAuthTypeFromEnv）に使う。
          const settings =
            activeScope === SettingScope.User ? userSettings : loaded.merged;
          const scopeModel = loaded.forScope(activeScope).settings.model;
          const validProviders = Object.fromEntries(
            Object.entries(settings.modelProviders ?? {}).map(
              ([providerId, models]) => [
                providerId,
                Array.isArray(models)
                  ? models.filter(
                      (model) =>
                        tryResolveModelProtocol(
                          providerId,
                          model,
                          settings.providerProtocol,
                        ) !== undefined,
                    )
                  : models,
              ],
            ),
          );
          const selectionEnv =
            activeScope === SettingScope.User
              ? buildRuntimeEnvironment(
                  userSettings,
                  os.homedir(),
                  deps.baseEnv ?? {},
                  false,
                ).effectiveEnv
              : (deps.env ?? {});
          const selectedAuthType =
            settings.security?.auth?.selectedType ??
            getAuthTypeFromEnv(selectionEnv);
          const activeSelection = selectedAuthType
            ? resolveCliGenerationConfig({
                argv: {},
                settings: { ...settings, modelProviders: validProviders },
                selectedAuthType,
                env: selectionEnv,
              })
            : undefined;
          const activeAuthType = activeSelection?.authType;
          const providersAfterRemoval = { ...settings.modelProviders };
          if (scope === SettingScope.User || activeScope === scope) {
            providersAfterRemoval[configuration.provider] =
              remainingProviders[configuration.provider];
          }
          // Match the registry's first-wins route before checking its purpose.
          // A later conversation alias cannot override an earlier service model.
          // 用途（会話用かどうか）を確認する前に、レジストリの「先勝ち（first-wins）」の経路と一致させる。
          // 後ろにある会話用の別名が、先にあるサービス用モデルを上書きすることはできない。
          const survivor = Object.entries(providersAfterRemoval)
            .flatMap(([providerId, models]) =>
              Array.isArray(models)
                ? models.map((model) => ({ providerId, model }))
                : [],
            )
            .find(
              ({ providerId, model }) =>
                model?.id === settings.model?.name &&
                tryResolveModelProtocol(
                  providerId,
                  model,
                  settings.providerProtocol,
                ) === (activeAuthType ?? parsed.authType) &&
                (model.baseUrl ?? null) ===
                  (activeSelection
                    ? activeSelection.registryBaseUrl
                    : (removedBaseUrl ?? null)),
            )?.model;
          const selectionAffected =
            !survivor || !isConversationModelConfiguration(survivor);
          const selectionMatches = isActiveModelSelection(
            settings.model?.name,
            settings.model?.baseUrl,
            activeTarget,
            isOpenAiFamily(activeAuthType) ? undefined : activeAuthType,
          );
          // 【補足】clearedActiveModel（応答で「選択中モデルを解除したか」を伝えるフラグ）の決定。
          // 信頼済みなら Workspace スコープの判定結果を採用、未信頼（Workspace 設定を読まない）なら User の結果を採用する。
          if (activeScope === SettingScope.Workspace) {
            workspaceSelectionSurvives =
              !selectionAffected || !selectionMatches;
            clearedActiveModel = !workspaceSelectionSurvives;
          } else if (!loaded.isTrusted) {
            clearedActiveModel = selectionAffected && selectionMatches;
          }
          if (
            selectionAffected &&
            isActiveModelSelection(
              scopeModel?.name,
              scopeModel?.baseUrl,
              activeTarget,
              isOpenAiFamily(activeAuthType) ? undefined : activeAuthType,
            )
          ) {
            writes.push({ scope: activeScope, key: 'model.name', value: '' });
            writes.push({
              scope: activeScope,
              key: 'model.baseUrl',
              value: '',
            });
          }
        }

        // Decide the Workspace `model` pair once, after both scope views are
        // known. `model` deep-merges field-wise, so a per-field decision could
        // pair a copied field with one the workspace already owns; only touch
        // the pair when the workspace owns neither half, and always write both
        // keys together (an omitted key cannot override a lower scope on merge).
        //
        // 日本語
        // Workspace の `model` の組（name と baseUrl）をどう扱うかは、両スコープの見え方が分かってから
        // 一度だけ決める。`model` はフィールド単位でディープマージされるため、フィールドごとに判断すると、
        // コピーしたフィールドとワークスペースが既に持っているフィールドを組み合わせてしまう恐れがある。
        // そのため、ワークスペースがどちらのフィールドも持っていないときだけ組に手を加え、
        // 必ず両方のキーを一緒に書く（省略したキーはマージ時に下位スコープの値を上書きできない）。
        const workspaceModel = loaded.workspace.settings.model;
        if (
          loaded.isTrusted &&
          workspaceModel?.name === undefined &&
          workspaceModel?.baseUrl === undefined
        ) {
          const nameCleared = writes.some(
            (write) => write.key === 'model.name',
          );
          const userCleared = writes.some(
            (write) =>
              write.scope === SettingScope.User && write.key === 'model.name',
          );
          if (!workspaceSelectionSurvives && !nameCleared) {
            // The workspace's inherited selection lost its route here (e.g. the
            // workspace-owned provider list replaced the User's on merge) while
            // the User view still resolves, so no scope tombstoned it above.
            // Tombstone it in Workspace scope; an ordinary User-only delete
            // never reaches this branch because its User tombstone counts.
            //
            // 日本語
            // ワークスペースが継承していた選択は、ここで経路を失った（例: ワークスペース側のプロバイダー一覧が
            // マージ時に User の一覧を置き換えた）一方で、User 側の見え方ではまだ解決できるため、
            // 上のループではどのスコープも墓標（tombstone）を書いていない。
            // そこで Workspace スコープに墓標を書く。通常の User のみの削除では User の墓標が数えられるので、
            // この分岐には来ない。
            writes.push({
              scope: SettingScope.Workspace,
              key: 'model.name',
              value: '',
            });
            writes.push({
              scope: SettingScope.Workspace,
              key: 'model.baseUrl',
              value: '',
            });
          } else if (workspaceSelectionSurvives && userCleared) {
            // Pin inherited fields before clearing their User source; the
            // Workspace auth override may still have a valid route for them.
            // Never copy a credential-bearing URL out of the user's private
            // settings into the shareable workspace file — a '' tombstone only
            // costs the endpoint disambiguator. A public URL must stay
            // byte-identical: the runtime disambiguates by exact compare.
            //
            // 日本語
            // User 側の元の値をクリアする前に、継承していたフィールドを Workspace に固定（pin）する。
            // Workspace の認証方式の上書きによって、それらにはまだ有効な経路があるかもしれないため。
            // 認証情報を含む URL を、ユーザーの非公開設定から共有されうるワークスペースファイルへコピーしてはならない
            // — 空文字の墓標にしても、失うのはエンドポイントを区別する情報だけで済む。
            // 公開 URL はバイト単位で同一でなければならない: ランタイムは完全一致比較で区別するため。
            // 【補足】sanitizeProviderBaseUrl() で URL を無害化して変化しなければ（＝認証情報を含まなければ）そのまま、
            // 変化したら（ユーザー情報やトークン入り）空文字にする。
            const inheritedBaseUrl = loaded.merged.model?.baseUrl ?? '';
            writes.push({
              scope: SettingScope.Workspace,
              key: 'model.name',
              value: loaded.merged.model?.name ?? '',
            });
            writes.push({
              scope: SettingScope.Workspace,
              key: 'model.baseUrl',
              value:
                sanitizeProviderBaseUrl(inheritedBaseUrl) === inheritedBaseUrl
                  ? inheritedBaseUrl
                  : '',
            });
          }
        }

        // Drop the deleted model from modelFallbacks so it doesn't linger as a
        // dangling fallback reference the runtime/UI would show as unavailable.
        // Fallbacks store bare model ids, so only scrub when no other provider
        // still configures a model with the same id (else the fallback may have
        // been intended for that other provider's variant). `modelFallbacks` is
        // scoped independently of `modelProviders`, so resolve and rewrite it in
        // its own owning scope.
        //
        // 日本語
        // 削除したモデルを modelFallbacks から取り除き、ランタイムや UI で「利用不可」と表示される
        // 宙に浮いたフォールバック参照として残らないようにする。
        // フォールバックはモデル ID だけを保存しているので、同じ ID のモデルを設定している他のプロバイダーが
        // 残っていない場合にだけ消す（残っていれば、そのフォールバックは他プロバイダーの同名モデルを
        // 意図していたかもしれない）。`modelFallbacks` は `modelProviders` とは独立にスコープが決まるので、
        // それを所有するスコープで解決し、書き換える。
        // 【補足】実際にはここでフォールバック以外の用途別モデル選択も整理している:
        // voiceModel（モデル ID 一致で同 ID が残っていなければクリア）と、imageModel / advisorModel /
        // visionModel / fastModel / compactionModel（"セレクター\0エンドポイント" 形式の値を解析し、
        // 削除対象に一致し、かつ用途に合う代替モデルが残っていなければクリア）。
        const stillConfigured = remaining.length > 0;
        for (const selectionScope of getWritableScopes(loaded)) {
          const settings = loaded.forScope(selectionScope).settings;
          if (
            typeof settings.voiceModel === 'string' &&
            settings.voiceModel.trim() === removedModelId &&
            !stillConfigured
          ) {
            writes.push({
              scope: selectionScope,
              key: 'voiceModel',
              value: '',
            });
          }
          for (const key of [
            'imageModel',
            'advisorModel',
            'visionModel',
            'fastModel',
            'compactionModel',
          ] as const) {
            const value = settings[key];
            if (typeof value !== 'string' || !value) continue;
            const separator = value.indexOf('\0');
            let selector: ReturnType<typeof resolveModelId>;
            try {
              selector = resolveModelId(
                separator < 0 ? value : value.slice(0, separator),
              );
            } catch {
              continue;
            }
            const endpoint =
              separator < 0 ? undefined : value.slice(separator + 1);
            if (
              selector?.modelId === removedModelId &&
              (!selector.authType || selector.authType === parsed.authType) &&
              (endpoint === undefined || endpoint === (removedBaseUrl ?? '')) &&
              !remaining.some(
                ({ model, authType }) =>
                  (!selector.authType || authType === selector.authType) &&
                  (endpoint === undefined ||
                    endpoint === (model.baseUrl ?? '')) &&
                  (key === 'imageModel'
                    ? isImageModelConfiguration(model)
                    : key === 'fastModel'
                      ? !model.imageOnly &&
                        !model.voiceOnly &&
                        !model.realtimeOnly &&
                        !model.visionOnly
                      : key === 'visionModel'
                        ? !model.imageOnly &&
                          !model.voiceOnly &&
                          !model.realtimeOnly &&
                          !model.fastOnly
                        : isConversationModelConfiguration(model)),
              )
            ) {
              writes.push({ scope: selectionScope, key, value: '' });
            }
          }
        }
        const fallbacksScope = getOwnKeyScope(loaded, 'modelFallbacks');
        const fallbacks = fallbacksScope
          ? loaded.forScope(fallbacksScope).settings.modelFallbacks
          : undefined;
        if (
          !stillConfigured &&
          fallbacksScope &&
          typeof fallbacks === 'string' &&
          fallbacks.length > 0
        ) {
          const original = fallbacks
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean);
          const kept = original.filter((id) => id !== removedModelId);
          if (kept.length !== original.length) {
            writes.push({
              scope: fallbacksScope,
              key: 'modelFallbacks',
              value: kept.join(','),
            });
          }
        }

        // 【補足】楽観的ロック: 読み込み時点の各スコープの設定内容を JSON 文字列で保存しておき、
        // persistSettings() のロック内で読み直して比較する。差があれば conflict を投げて書き込みを中止する
        // （読み込みから書き込みまでの間に他のクライアントが設定を変えていた場合に上書きしないため）。
        // checked フラグで、比較は最初の 1 回だけ行う（世代チェックは毎回行う）。
        const snapshots = getWritableScopes(loaded).map((scope) => ({
          scope,
          value: JSON.stringify(loaded.forScope(scope).originalSettings),
        }));
        let checked = false;
        const assertCanPersist = () => {
          assertGenerationOpen();
          if (checked) return;
          // The writer calls this inside its settings lock, before any scope commits.
          // 書き込み側は、設定ロックの内側で、どのスコープもコミットする前にこれを呼ぶ。
          const fresh = loadSettings(boundWorkspace, {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: workspaceTrusted === false,
            workspaceTrusted,
          });
          if (
            snapshots.some(
              ({ scope, value }) =>
                JSON.stringify(fresh.forScope(scope).originalSettings) !==
                value,
            )
          )
            throw conflict;
          checked = true;
        };
        try {
          await persistSettings(boundWorkspace, writes, assertCanPersist);
        } catch (err) {
          // A multi-key write can fail after committing some keys — surface the
          // committed ones to live clients before reporting the failure.
          // 複数キーの書き込みは、一部のキーをコミットした後で失敗することがある —
          // 失敗を報告する前に、コミット済みのキーを接続中のクライアントへ通知する。
          if (err instanceof WorkspaceSettingsPartialPersistError) {
            assertGenerationOpen();
            for (const write of err.committedWrites) broadcastWrite(write);
          }
          throw err;
        }
      } catch (err) {
        if (
          err === conflict ||
          (err instanceof WorkspaceSettingsPartialPersistError &&
            err.committedWrites.length === 0 &&
            err.cause === conflict)
        ) {
          res.status(409).json({ error: conflict.message });
          return;
        }
        if (sendGenerationClosedError(res, err)) return;
        writeStderrLine(
          `qwen serve: DELETE /workspace/models error (authType=${parsed.authType}, modelId=${parsed.modelId}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        // On a partial persist, tell the caller which keys committed so it can
        // reconcile (e.g. modelProviders removed but model.name not cleared).
        // 部分的に保存された場合は、どのキーがコミットされたかを呼び出し側に伝え、
        // 整合を取れるようにする（例: modelProviders は削除されたが model.name はクリアされていない）。
        // 【補足】modelProviders が書けていればランタイム同期も試み、そのうえで 500 + committedKeys を返す。
        if (err instanceof WorkspaceSettingsPartialPersistError) {
          const providerWrite = err.committedWrites.find(
            (write) => write.key === 'modelProviders',
          );
          if (providerWrite && deps.syncModelProvidersRuntime) {
            try {
              await deps.syncModelProvidersRuntime(
                err.committedWrites.some(
                  (write) => write.scope === SettingScope.User,
                )
                  ? SettingScope.User
                  : providerWrite.scope,
                'DELETE',
              );
            } catch (syncError) {
              if (sendGenerationClosedError(res, syncError)) return;
              writeStderrLine(
                'qwen serve: DELETE /workspace/models runtime sync failed after partial persistence',
              );
            }
            try {
              assertGenerationOpen();
            } catch (generationError) {
              if (sendGenerationClosedError(res, generationError)) return;
              throw generationError;
            }
          }
          res.status(500).json({
            error: 'Model removal only partially persisted',
            code: 'partial_persist_error',
            committedKeys: err.committedWrites.map((write) => write.key),
          });
          return;
        }
        res.status(500).json({
          error: 'Failed to remove model',
          code: 'internal_error',
        });
        return;
      }

      try {
        assertGenerationOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        throw err;
      }
      for (const write of writes) broadcastWrite(write);
      let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
      if (deps.syncModelProvidersRuntime) {
        try {
          runtimeSync = await deps.syncModelProvidersRuntime(
            writes.some((write) => write.scope === SettingScope.User)
              ? SettingScope.User
              : writes[0]!.scope,
            'DELETE',
          );
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return;
          writeStderrLine(
            'qwen serve: DELETE /workspace/models runtime sync failed after persistence',
          );
          runtimeSync = { status: 'failed' };
        }
        try {
          assertGenerationOpen();
        } catch (err) {
          if (sendGenerationClosedError(res, err)) return;
          throw err;
        }
      }

      // 【補足】成功時: 全書き込みを通知 → ランタイム同期（User スコープを含めば全ワークスペース対象）→ 応答。
      // Surface restart-required so the UI can prompt (e.g. modelFallbacks).
      // 再起動が必要なことを応答に含め、UI が再起動を促せるようにする（例: modelFallbacks）。
      const requiresRestart = writes.some(
        (w) => getSettingDefinition(w.key)?.requiresRestart === true,
      );
      res.status(200).json({
        removed: true,
        clearedActiveModel,
        requiresRestart,
        ...(runtimeSync ? { runtimeSync } : {}),
      });
    },
  );
}

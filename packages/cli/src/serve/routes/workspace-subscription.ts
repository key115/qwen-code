/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen Subscription（Qwen の有料サブスクリプション、plus/pro 会員）を
// 認証方式として「有効化」する HTTP ルートを登録する。
//   - POST /auth/subscription/model: ワークスペース非依存にサブスクリプション用モデルを選んで返す。
//     body.settingsScope='provider' のときだけ primary ワークスペースの設定へ保存する（それ以外は保存しない）。
//   - POST /workspaces/:workspace/auth/subscription: 指定ワークスペースのランタイムで有効化する。
// 処理の流れ: 会員種別の確認（getUserInfo）→ 利用可能モデル取得（getModels）→ モデル選択 →
// 設定ファイルへ認証方式・モデル名・baseUrl を保存 → ランタイムのモデルプロバイダーを再読込。
// サブスクリプションのログイン（OAuth）自体は別ルート（registerSubscriptionAuthRoutes）が担当する。
// 登録元: packages/cli/src/serve/server.ts の createServeApp()。

import { homedir } from 'node:os';
import type { Application, RequestHandler } from 'express';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import {
  selectSubscriptionModel,
  SubscriptionModelSelectionError,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  SettingScope,
  loadSettings,
  type LoadedSettings,
} from '../../config/settings.js';
import { getPersistScopeForModelSelection } from '../../config/modelProvidersScope.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { SendBridgeError } from '../server/error-response.js';
import {
  createBuildWorkspaceCtx,
  parseAndValidateWorkspaceClientId,
} from '../server/request-helpers.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
} from '../workspace-route-runtime.js';
import type { ServeModelProviderRuntimeSyncResult } from '../types.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import type { WorkspaceSettingsWrites } from '../workspace-service/types.js';

// 【補足】ポリシー違反（管理者が別の認証方式を強制している）を表す内部専用の例外クラス。
// 下の catch で instanceof により識別し、403 auth_type_enforced に変換する。
class SubscriptionActivationPolicyError extends Error {}

// 【補足】設定の `security.auth.enforcedType`（認証方式の強制）が Qwen Subscription 以外を
// 指定していれば例外を投げる。組織ポリシーで認証方式が固定されている環境での有効化を拒否するため。
function assertSubscriptionPolicy(settings: LoadedSettings): void {
  const enforced = settings.merged.security?.auth?.enforcedType;
  if (enforced && enforced !== AuthType.QWEN_SUBSCRIPTION) {
    throw new SubscriptionActivationPolicyError(
      'Authentication is restricted by policy.',
    );
  }
}

// Account credentials are global; model selection belongs to the resolved runtime.
// アカウントの認証情報はグローバル（ユーザー単位）だが、モデル選択は解決されたランタイムに属する。
// 【補足】deps の主な項目:
//   - persistSettings: 設定ファイルへの書き込み関数（省略可能。無い場合に保存が必要なら 501 を返す）。
//     writes に関数を渡すと、ロック下で読み直した最新設定（fresh）を受け取って書き込み内容を決められる。
//   - syncModelProvidersRuntime: primary ランタイムのモデルプロバイダー設定を保存内容に同期させる関数。
export function registerWorkspaceSubscriptionRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    qwenCodeVersion?: string;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
    persistSettings?: (
      workspace: string,
      writes: WorkspaceSettingsWrites,
      assertGenerationOpen?: () => void,
    ) => Promise<void>;
    syncModelProvidersRuntime: (
      route: string,
      scope: SettingScope,
    ) => Promise<ServeModelProviderRuntimeSyncResult>;
    sendBridgeError: SendBridgeError;
  },
): void {
  // 【補足】2 つのルートで共有するハンドラー生成関数（カリー化: 引数を受けて RequestHandler を返す）。
  //   route: ログやエラー用のルート名、workspace: true なら `:workspace` からランタイムを解決する。
  // 保存先の決まり方（4 パターン）:
  //   1. body.settingsScope='provider'（どちらのルートでも）: primary ワークスペースの設定に保存し、
  //      スコープは getPersistScopeForModelSelection() で決める。
  //   2. workspace ルート + body.settingsScope='user': そのランタイムのパス基準で User スコープへ保存。
  //   3. workspace ルートでそれ以外: そのランタイムの Workspace スコープへ保存。
  //   4. 非 workspace ルートで 'provider' 以外: 保存せず、選ばれた modelId を返すだけ。
  const activate =
    (route: string, workspace: boolean): RequestHandler =>
    async (req, res) => {
      const runtime = workspace
        ? resolveWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res)
        : undefined;
      if (
        workspace &&
        (!runtime || !requireTrustedWorkspaceRuntime(runtime, res))
      )
        return;
      // 【補足】`req.body?.settingsScope` のオプショナルチェーンは body が無い場合でも例外にならず undefined を返す。
      const requestedScope = req.body?.settingsScope;
      const useUserScope = runtime && requestedScope === 'user';
      const primary =
        requestedScope === 'provider'
          ? deps.workspaceRegistry.primaryEntry
          : undefined;
      const primaryGuard =
        primary?.state === 'active' ? primary.current?.guard : undefined;
      const { persistSettings } = deps;
      const shouldPersist = Boolean(runtime || primary);
      if (shouldPersist && !persistSettings) {
        res.status(501).json({ code: 'not_implemented' });
        return;
      }
      const clientId = runtime
        ? parseAndValidateWorkspaceClientId(req, res, runtime.bridge)
        : undefined;
      // 【補足】clientId 検証に失敗した場合（null）は既に 400 が送信済み。
      if (clientId === null) return;
      // 【補足】クライアントが途中で接続を切ったら（レスポンス完了前の 'close'）AbortController で
      // 外部 API 呼び出し（getUserInfo/getModels）を中断する。finally で listener を外す。
      const controller = new AbortController();
      const disconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', disconnect);
      // 【補足】各 await の後で呼ぶ「まだ続行してよいか」の検査。
      // 中断済み / ランタイムの世代が閉じた / primary が非アクティブ化した場合は例外で処理を打ち切り、
      // 古い状態に対して設定を書き込んだり結果を返したりしないようにする。
      const assertActive = () => {
        controller.signal.throwIfAborted();
        runtime?.generationGuard?.assertOpen();
        if (primary && !primaryGuard)
          throw new WorkspaceGenerationClosedError();
        primaryGuard?.assertOpen();
      };
      // 【補足】ランタイムが無ければホームディレクトリ基準（ユーザー設定のみ）で扱う。
      // `??` は null/undefined のときだけ右辺を使う（Null 合体演算子）。
      const activationCwd = runtime?.workspaceCwd ?? homedir();
      const saveCwd = primary?.workspaceCwd ?? activationCwd;
      // 【補足】ポリシー判定用に設定を読み込む。workspaceCwd 未指定ならワークスペース設定を読まず
      // ユーザー（+システム）設定だけを見る。.env の読み込み（skipLoadEnvironment）はスキップする
      // （プロセス環境変数を書き換える副作用を避けるため【推測】）。
      const loadPolicySettings = (workspaceCwd?: string) =>
        loadSettings(workspaceCwd ?? homedir(), {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: workspaceCwd === undefined,
          workspaceTrusted: true,
        });
      try {
        assertActive();
        const settings = loadPolicySettings(runtime?.workspaceCwd);
        // 【補足】ワークスペース設定が使えない（プロジェクトフォルダーでない等）のに Workspace スコープへ
        // 保存しようとしている場合は 409 で「プロジェクトフォルダーを開いて」と案内する。
        if (
          runtime &&
          !settings.workspaceSettingsActive &&
          !useUserScope &&
          !primary
        ) {
          res.status(409).json({
            code: 'workspace_settings_unavailable',
            message: 'Open a project folder to activate Qwen Subscription.',
          });
          return;
        }
        assertSubscriptionPolicy(settings);
        // 【補足】保存済みの OAuth 認証情報を使ってサブスクリプション API に問い合わせる。
        // 会員種別が plus/pro でなければ 403 subscription_required。
        const session = new QwenSubscriptionSession();
        const info = await session.getUserInfo(controller.signal);
        assertActive();
        if (
          !info ||
          !['plus', 'pro'].includes(info.member_type.toLowerCase())
        ) {
          res.status(403).json({ code: 'subscription_required' });
          return;
        }
        const { models } = await session.getModels(
          controller.signal,
          deps.qwenCodeVersion,
        );
        assertActive();
        // 【補足】選択指定なしなのでカタログ先頭のモデルが既定として選ばれる（空なら例外）。
        const modelId = selectSubscriptionModel(models);
        let savedScope: SettingScope | undefined;
        // 【補足】設定保存。writes にコールバックを渡しているので、persistSettings 側が書き込み直前に
        // 最新の設定（fresh）を読み直して渡してくれる。コールバック内で保存先スコープを確定させ、
        // 書き込み対象のスコープ・ワークスペースすべてについてポリシーを再検査する（
        // リクエスト受付後に設定が変わっていても強制ポリシーをすり抜けないため）。
        // 書き込む 3 項目: 認証方式 = Qwen Subscription、モデル名、サブスクリプション API の baseUrl。
        if (shouldPersist && persistSettings) {
          await persistSettings(
            saveCwd,
            (fresh) => {
              const scope = useUserScope
                ? SettingScope.User
                : primary
                  ? getPersistScopeForModelSelection(fresh)
                  : SettingScope.Workspace;
              if (scope === SettingScope.User || !runtime) {
                assertSubscriptionPolicy(loadPolicySettings());
              }
              if (
                scope === SettingScope.Workspace ||
                runtime?.workspaceCwd === saveCwd
              ) {
                assertSubscriptionPolicy(fresh);
              }
              if (runtime && runtime.workspaceCwd !== saveCwd) {
                assertSubscriptionPolicy(
                  loadPolicySettings(runtime.workspaceCwd),
                );
              }
              savedScope = scope;
              return [
                {
                  scope,
                  key: 'security.auth.selectedType',
                  value: AuthType.QWEN_SUBSCRIPTION,
                },
                { scope, key: 'model.name', value: modelId },
                {
                  scope,
                  key: 'model.baseUrl',
                  value: QWEN_SUBSCRIPTION_BASE_URL,
                },
              ];
            },
            assertActive,
          );
          assertActive();
        }
        // 【補足】保存後、実行中ランタイムへ反映する。
        //   - primary に保存した場合: syncModelProvidersRuntime で同期。失敗しても保存自体は済んでいるので
        //     世代クローズ以外のエラーは stderr に記録して runtimeSync.status='failed' として 200 を返す。
        //   - workspace ルートの場合: そのランタイムの workspaceService でモデルプロバイダーを再読込。
        let runtimeSync: ServeModelProviderRuntimeSyncResult | undefined;
        if (primary && savedScope !== undefined) {
          try {
            runtimeSync = await deps.syncModelProvidersRuntime(
              route,
              savedScope,
            );
          } catch (error) {
            assertActive();
            if (isGenerationClosedError(error)) throw error;
            writeStderrLine(
              `qwen serve: ${route} runtime sync failed after persistence`,
            );
            runtimeSync = { status: 'failed' };
          }
        } else if (runtime) {
          const { workspaceCwd, workspaceService } = runtime;
          runtimeSync = await workspaceService.reloadModelProviders(
            createBuildWorkspaceCtx(workspaceCwd)(route, clientId),
          );
        }
        assertActive();
        res.status(200).json({
          ...(runtime ? { authType: AuthType.QWEN_SUBSCRIPTION } : {}),
          modelId,
          ...(runtimeSync ? { runtimeSync } : {}),
        });
      } catch (error) {
        // 【補足】エラーの種類ごとに HTTP ステータスへ変換する（接続が既に破棄されていれば何もしない）:
        //   - ポリシー違反 → 403 auth_type_enforced
        //   - OAuth/サブスクリプション API のエラー → 上流のステータス（4xx 以上）か 502。
        //     retryAfterMs があれば Retry-After ヘッダー（秒）を付ける。
        //   - 指定モデルがカタログに無い → 409 subscription_model_unavailable
        //     （本ルートは selectSubscriptionModel に選択モデルを渡さないため、通常は発生しない防御的分岐）
        //   - モデルカタログが空 → 502 subscription_models_unavailable
        //   - それ以外 → 共通の sendBridgeError
        if (
          !res.destroyed &&
          error instanceof SubscriptionActivationPolicyError
        ) {
          res
            .status(403)
            .json({ code: 'auth_type_enforced', message: error.message });
          return;
        }
        if (!res.destroyed && error instanceof SubscriptionOAuthError) {
          if (error.retryAfterMs)
            res.setHeader('Retry-After', Math.ceil(error.retryAfterMs / 1000));
          res
            .status(error.status && error.status >= 400 ? error.status : 502)
            .json({
              code: error.code,
              message:
                error.status && error.status >= 400
                  ? error.description
                  : undefined,
              errorStage: error.stage ?? 'models',
              errorStatus: error.status,
              retryAfterMs: error.retryAfterMs,
            });
          return;
        }
        if (
          !res.destroyed &&
          error instanceof SubscriptionModelSelectionError
        ) {
          res.status(409).json({
            code: 'subscription_model_unavailable',
          });
          return;
        }
        if (
          !res.destroyed &&
          error instanceof Error &&
          error.message.includes(SUBSCRIPTION_MODELS_UNAVAILABLE)
        ) {
          res.status(502).json({ code: 'subscription_models_unavailable' });
          return;
        }
        if (!res.destroyed) deps.sendBridgeError(res, error, { route });
      } finally {
        res.off('close', disconnect);
      }
    };
  // 【補足】どちらも認証方式・モデルを書き換える影響の大きい操作なので strict な mutate を通す。
  app.post(
    '/auth/subscription/model',
    deps.mutate({ strict: true }),
    activate('POST /auth/subscription/model', false),
  );
  app.post(
    '/workspaces/:workspace/auth/subscription',
    deps.mutate({ strict: true }),
    activate('POST /workspaces/:workspace/auth/subscription', true),
  );
}

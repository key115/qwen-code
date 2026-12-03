/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: オープンソース版 TUI の「セッションゲート（SessionGate）」を作る。
// セッションゲートは、通常の入力欄より前に表示される関門で、使えるモデル提供元（プロバイダー）が
// 1 つもない場合に接続（認証）ダイアログ AuthDialog を表示し、接続が済むまで会話を始めさせない。
// framework/tuiAppFramework.ts の createAuthGate() 呼び出しで生成され、AppContainer に SessionGate として渡される。
// /auth・/logout コマンドからは authFlow.ts の requestAuthGate() 経由で再表示・再確認を依頼される。
import type React from 'react';
import { Box, Text } from 'ink';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {
  AuthType,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  QwenSubscriptionSession,
  runLogger,
} from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { theme } from '../semantic-colors.js';
import type { SessionGate, SessionGateProps } from '../sessionGate.js';
import { AuthDialog } from './AuthDialog.js';
import {
  getAuthGateRequest,
  subscribeAuthGate,
} from './authFlow.js';

// 【補足】ゲートの状態（フェーズ）:
// - checking: 使えるモデルがあるか確認中
// - applying: ダイアログで選ばれたプロバイダーを設定に反映中
// - required: 接続が必要（AuthDialog を表示）
// - ready: 準備完了（ゲートは何も表示しない）
type GatePhase = 'checking' | 'applying' | 'required' | 'ready';

/**
 * A stored membership login only counts as usable when its token can still be
 * produced. A rejected refresh removes the credentials here, so the settings
 * provider entry stops counting and the gate falls back to sign-in.
 */
// 保存済みの会員ログインは、引き続きトークンを取得できる場合だけ有効とみなす。
// 更新が拒否されたらここで認証情報を削除し、設定にあるプロバイダーを有効と数えず、サインイン画面に戻す。
async function subscriptionSessionUsable(
  settings: LoadedSettings,
): Promise<boolean> {
  // 【補足】サブスクリプション（会員ログイン）を選んでいなければ確認不要なので true。
  // 選んでいる場合は、ログイン済みか、アクセストークンを実際に取得（必要なら更新）できるかを確かめる。
  if (
    settings.merged.security?.auth?.selectedType !== AuthType.QWEN_SUBSCRIPTION
  ) {
    return true;
  }
  const session = new QwenSubscriptionSession();
  if (!session.isSignedIn()) return false;
  try {
    await session.getAccessToken();
    return true;
  } catch (error) {
    runLogger.debug(
      `[auth-gate] subscription session unusable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/**
 * Open-source session gate: when the session has no usable model source, the
 * connect-provider flow takes over until a provider or the Qoder account is
 * connected. It never reads the commercial Qoder auth manager.
 */
// オープンソース版のセッション開始条件。
// 利用できるモデル提供元がない場合は、プロバイダーまたは Qoder アカウントを接続するまで接続画面を表示する。
// 商用版の Qoder 認証マネージャーは参照しない。
export function createAuthGate(): SessionGate {
  function AuthGate({ onStateChange }: SessionGateProps): React.JSX.Element | null {
    const config = useConfig();
    const settings = useSettings();
    const [phase, setPhase] = useState<GatePhase>('checking');
    const [hadModels, setHadModels] = useState(false);
    // 【補足】handledRequest: 処理済みの再表示依頼 ID を覚えておく（useRef は再描画をまたいで値を保持する変数）。
    // useSyncExternalStore: React 外のストア（authFlow.ts のモジュール変数）を購読し、
    // requestAuthGate() が呼ばれるたびに最新の依頼をこのコンポーネントへ反映する。
    const handledRequest = useRef(0);
    const request = useSyncExternalStore(
      subscribeAuthGate,
      getAuthGateRequest,
    );

    // 【補足】使えるモデルの有無を確認してフェーズを更新する。戻り値は準備完了かどうか。
    // 「モデル一覧が 1 件以上」かつ「サブスクリプションを選んでいるならそれが有効」で ready。
    // hadModels は AuthDialog を Esc で閉じてよいか（canClose）の判定に使う。
    // useCallback は関数の同一性を保ち、下の useEffect の不要な再実行を防ぐ。
    const check = useCallback(async (): Promise<boolean> => {
      const subscriptionUsable = await subscriptionSessionUsable(settings);
      try {
        const models = await config.getModelProviderManager().listModels();
        const ready = models.length > 0 && subscriptionUsable;
        // Keep Esc available when another provider can still serve the
        // session; a broken subscription alone keeps the gate mandatory.
        // 他のプロバイダーでセッションを続けられる場合は Esc を使えるようにする。
        // 利用できないサブスクリプションしかない場合は確認画面を必須にする。
        const foreignModels = models.filter(
          (model) => model.source !== QWEN_SUBSCRIPTION_PROVIDER_ID,
        );
        runLogger.debug(
          `[auth-gate] provider models=${models.length} subscription=${subscriptionUsable} ready=${ready}`,
        );
        setHadModels(ready || foreignModels.length > 0);
        setPhase(ready ? 'ready' : 'required');
        return ready;
      } catch (error) {
        runLogger.warn('[auth-gate] model listing failed', error);
        setPhase('required');
        return false;
      }
    }, [config, settings]);

    // /auth reopens the flow; /logout only asks for a re-check.
    // /auth は接続画面を開き直し、/logout は再確認だけを依頼する。
    useEffect(() => {
      if (!request || request.id === handledRequest.current) return;
      handledRequest.current = request.id;
      if (request.kind === 'login') {
        setPhase('required');
      } else {
        void check();
      }
    }, [request, check]);

    // 【補足】マウント時（および check が作り直されたとき）に初回の確認を行う。
    useEffect(() => {
      void check();
    }, [check]);

    // 【補足】フェーズが変わるたびに、親（AppContainer 側）へゲートの状態を通知する。
    // status は起動処理を待たせるか（checking）/ 進めてよいか（ready）/ ユーザー操作待ち（awaiting）、
    // visible はゲート表示中として入力欄（composer）を隠すかどうか。
    useEffect(() => {
      onStateChange({
        status:
          phase === 'checking' || phase === 'applying'
            ? 'checking'
            : phase === 'ready'
              ? 'ready'
              : 'awaiting',
        // Keep the composer unmounted while the new provider is being
        // applied; a settings reload must not race a live input.
        // 設定の再読み込みと入力が競合しないよう、新しいプロバイダーの適用中は入力欄をアンマウントしておく。
        visible: phase === 'applying' || phase === 'required',
      });
    }, [onStateChange, phase]);

    if (phase === 'applying') {
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.text.secondary}>Connecting provider…</Text>
        </Box>
      );
    }
    if (phase !== 'required') return null;
    // 【補足】接続ダイアログの表示。onDone の処理手順:
    //   1. 選択があれば 'applying'（なければ 'checking'）にしてダイアログを閉じる
    //   2. ディスクからモデル設定を読み直し、選ばれたモデルへ切り替える（失敗はログのみ）
    //   3. 'ready' にして入力欄を戻し、最後に check() で改めて利用可否を確認する
    // canClose は、他に使えるモデルがある場合だけ Esc で閉じられるようにするフラグ。
    return (
      <AuthDialog
        config={config}
        settings={settings}
        canClose={hadModels}
        onClose={() => setPhase('ready')}
        onDone={(selection) => {
          // Unmount the dialog first; the registry reload and the persisted
          // model switch run before the composer comes back.
          // 先にダイアログを閉じ、レジストリーの再読み込みと保存済みモデルの切り替えを行ってから入力欄を戻す。
          setPhase(selection ? 'applying' : 'checking');
          void (async () => {
            if (selection) {
              await config.reloadModelConfigFromDisk().catch((error) => {
                runLogger.warn(
                  '[auth-gate] provider registry refresh failed',
                  error,
                );
              });
              const saved = await config
                .setModel(selection.modelKey, false)
                .catch((error) => {
                  runLogger.warn('[auth-gate] model switch failed', error);
                  return false;
                });
              if (!saved) {
                runLogger.warn(
                  `[auth-gate] model selection was not persisted: ${selection.modelKey}`,
                );
              }
              // The local switch is complete; mount the composer before the
              // catalog check (which may hit the network) settles.
              // ローカル側の切り替えは完了したので、ネットワークにアクセスする可能性のあるカタログの確認を待たずに入力欄をマウントする。
              setPhase('ready');
            }
            await check();
          })();
        }}
      />
    );
  }
  return AuthGate;
}

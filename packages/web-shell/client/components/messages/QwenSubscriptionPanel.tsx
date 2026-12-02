/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { I18nProvider, useI18n, type WebShellLanguage } from '../../i18n';
import type { WebShellTheme } from '../../themeContext';
import appStyles from '../../App.module.css';
import { Button } from '../ui/button';
import type { ReactNode } from 'react';
import { DialogShell } from '../dialogs/DialogShell';
import {
  QwenSubscriptionStatus,
  type QwenSubscriptionStatusProps,
} from './QwenSubscriptionStatus';
import { QwenSubscriptionSidebarStatus } from './QwenSubscriptionSidebarStatus';
import styles from './AuthMessage.module.css';
import sidebarStyles from './QwenSubscriptionSidebarStatus.module.css';
import {
  useSubscription,
  type SubscriptionTransport,
} from './use-subscription';

// 【補足】このファイルの役割: Qwen サブスクリプション（Plus / Pro 契約）でのログインと、ログイン後の
// 「有効化（activate = 設定保存とモデル切り替え）」までを進める UI フロー。
// - 状態機械（認可待ち・購入が必要・準備完了・エラー等）の本体は ./use-subscription.ts の useSubscription()。
//   このファイルはその状態を表示し、「準備完了」後の有効化処理（onActivate）の呼び出し・再試行・中断を管理する。
// - 公開コンポーネント:
//   - QwenSubscriptionFlow: packages/web-shell/client/components/messages/AuthMessage.tsx の /auth ウィザード内で使う。
//   - QwenSubscriptionPanel: I18nProvider とテーマ用のルート要素で包んだ単体版。client/index.tsx から公開され、
//     packages/vscode-ide-companion/src/webview/EmbeddedApp.tsx（VS Code 拡張の Webview）が使う。
// - 表示形式は 2 種類: dialog=true ならダイアログ（QwenSubscriptionStatus）、false ならサイドバー向けの
//   コンパクト表示（QwenSubscriptionSidebarStatus）。

// 【補足】状態表示の外枠。dialog の場合はステップ表示（1: グループ選択 / 2: 認可）付きの DialogShell で包む。
// hideReadyStatus=true なら「準備完了」状態の表示を隠す（自動で有効化を進めている間など、
// 「接続中」の表示だけを見せたい場合）。
// 【補足】`...props` は残余引数（rest）で、ここで分割代入しなかった props をまとめて受け取り、
// 下の <Status {...props} /> でそのまま渡す。
function QwenSubscriptionView({
  dialog = false,
  hideReadyStatus = false,
  children,
  ...props
}: QwenSubscriptionStatusProps & {
  dialog?: boolean;
  hideReadyStatus?: boolean;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const purchase = props.state.status === 'purchase-required';
  const Status = dialog
    ? QwenSubscriptionStatus
    : QwenSubscriptionSidebarStatus;
  const content = (
    <div className={dialog ? styles.panel : sidebarStyles.content}>
      {dialog && !purchase && (
        <nav className={styles.steps} aria-label={t('auth.title')}>
          <button
            type="button"
            className={`${styles.stepPill} ${styles.stepPillDone}`}
            onClick={props.onCancel}
          >
            <span className={styles.stepNumber}>1</span>
            {t('auth.step.group')} · Qwen
          </button>
          <span
            className={`${styles.stepPill} ${styles.stepPillActive}`}
            aria-current="step"
          >
            <span className={styles.stepNumber}>2</span>
            {t('auth.step.authorization')}
          </span>
        </nav>
      )}
      {!(hideReadyStatus && props.state.status === 'ready') && (
        <Status {...props} />
      )}
      {children}
    </div>
  );
  // 【補足】key を「購入」「認可」で切り替えることで、状態が変わったときに DialogShell を作り直す
  // （タイトルが変わる別ダイアログとして扱い、フォーカス等の内部状態をリセットする【推測】）。
  return dialog ? (
    <DialogShell
      key={purchase ? 'membership' : 'authorization'}
      title={t(purchase ? 'subscription.title' : 'auth.title')}
      size="lg"
      onClose={props.onCancel}
    >
      {content}
    </DialogShell>
  ) : (
    content
  );
}

// 【補足】フローの props:
// - transport: デーモンのサブスクリプション API（ログイン開始・状態取得・サインアウト等）の部分集合
// - onOpenExternal: 認可ページや購入ページを外部ブラウザで開く関数（ホスト環境ごとに実装が異なる）
// - onActivate: 「準備完了」後に呼ばれる有効化処理。中断シグナル（AbortSignal）と「設定保存済み」通知用の
//   コールバックを受け取り、使用するモデル名（または void）を返す。未指定なら自動有効化しない。
// - onActivated / onModelsUnavailable / onAuthError: 結果をホストへ通知するコールバック
// - desktopSuccess: デスクトップ版のダイアログで、成功後も画面を残し「閉じる」で完了を通知するモード
type FlowProps = {
  dialog?: boolean;
  desktopSuccess?: boolean;
  transport: SubscriptionTransport;
  onOpenExternal: (url: string) => void | Promise<void>;
  onClose: () => void;
  onSignedOut?: () => void;
  onOtherProviders: () => void;
  onActivate?: (
    signal: AbortSignal,
    onSettingsSaved: () => void,
  ) => Promise<string | void>;
  onActivated?: (message?: string) => void;
  onModelsUnavailable?: () => void;
  onAuthError?: (message: string) => void;
};

export function QwenSubscriptionFlow(props: FlowProps) {
  const { t } = useI18n();
  const flow = useSubscription(props.transport, props.onOpenExternal);
  const expire = flow.expire;
  // 【補足】mounted: アンマウント後に setState しないためのフラグ。
  // activation: 進行中の有効化処理の AbortController（同時に 2 つ走らせない・閉じたら中断する）。
  // automaticAttempt: 自動有効化を試みた「準備完了シグナル」。同じログインに対して自動試行を 1 回に限る。
  // callbacks: 最新の props を ref に保持し、useCallback/useEffect の依存に props を入れずに最新のコールバックを呼ぶ。
  const mounted = useRef(true);
  const activation = useRef<AbortController | null>(null);
  const automaticAttempt = useRef<AbortSignal | undefined>(undefined);
  const callbacks = useRef(props);
  callbacks.current = props;
  // 【補足】フローがエラー状態になったらホストに通知する。
  useEffect(() => {
    if (flow.state.status === 'error')
      callbacks.current.onAuthError?.(flow.state.message);
  }, [flow.state]);
  // 【補足】connecting: 有効化処理中。connectionError: 有効化の失敗メッセージ（undefined = 失敗していない）。
  // connectionRetryAt: サーバーが retryAfterMs を返した場合の再試行可能時刻（ミリ秒）。0 なら制限なし。
  // completed: 有効化が成功したときのアカウント情報。owner はそのときの準備完了シグナルで、
  //   ログインし直すと別のシグナルになるため「今のログインに対する完了か」を判定できる。
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState<string>();
  const [connectionRetryAt, setConnectionRetryAt] = useState(0);
  const [completed, setCompleted] = useState<{
    email: string;
    plan: string;
    model?: string;
    owner: AbortSignal;
  }>();
  const completionDelivered = useRef(false);
  // 【補足】再試行可能時刻になったら connectionRetryAt を 0 に戻し、再描画で「再試行」ボタンを有効化する。
  useEffect(() => {
    if (!connectionRetryAt) return;
    const timer = setTimeout(
      () => setConnectionRetryAt(0),
      Math.max(0, connectionRetryAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [connectionRetryAt]);
  // 【補足】transport（接続先）が変わったら有効化関連の状態をすべて初期化する。
  // クリーンアップ（アンマウント時・transport 変更時）では mounted を false にし、進行中の有効化を中断する。
  useEffect(() => {
    mounted.current = true;
    activation.current = null;
    setConnecting(false);
    setConnectionError(undefined);
    setConnectionRetryAt(0);
    setCompleted(undefined);
    completionDelivered.current = false;
    return () => {
      mounted.current = false;
      activation.current?.abort();
    };
  }, [props.transport]);
  // 【補足】有効化処理（connect）の流れ:
  // 1. 前提チェック: onActivate があり、状態が ready で、準備完了シグナルが生きていて、他の有効化が
  //    進行中でなく、再試行待ちでもなく、フロー側の処理中（working）でもないこと。満たさなければ何もしない。
  // 2. 新しい AbortController を作り、ログインの寿命（owner）と合成した AbortSignal.any で onActivate を呼ぶ。
  //    どちらかが中断されれば有効化も中断される。
  // 3. 成功: completed を記録し、desktopSuccess でなければ「接続しました」メッセージで onActivated を呼ぶ。
  // 4. 失敗: エラー本文（body）の code / status / errorStage で分岐する。
  //    - 認証切れ系（session_changed / invalid_token / 401 / リフレッシュ時の invalid_grant）→ expire() でログインからやり直し
  //    - desktopSuccess で設定保存済み → 「ランタイム同期失敗」として完了扱い（ユーザーによる中断なら何もしない）
  //    - モデル利用不可 → onModelsUnavailable があればホストに任せる
  //    - それ以外 → 原因別のメッセージを connectionError に設定（429 / 認証情報 / ネットワーク / リフレッシュ等）
  // 5. finally: 自分が最新の有効化なら activation を解放し、まだ有効なら connecting を戻す。
  // 中断済み・アンマウント済みの場合は、古い処理の結果で状態を上書きしないよう何も反映しない。
  const connect = useCallback(async () => {
    const onActivate = callbacks.current.onActivate;
    const owner = flow.readySignal;
    const account = flow.state;
    if (
      !onActivate ||
      account.status !== 'ready' ||
      !owner ||
      owner.aborted ||
      activation.current ||
      connectionRetryAt > Date.now() ||
      flow.working
    )
      return;
    const controller = new AbortController();
    activation.current = controller;
    setConnecting(true);
    setConnectionError(undefined);
    let settingsSaved = false;
    try {
      const signal = AbortSignal.any([owner, controller.signal]);
      const model = await onActivate(signal, () => {
        settingsSaved = true;
      });
      if (!owner.aborted && !controller.signal.aborted && mounted.current) {
        const result = {
          email: account.email,
          plan: account.plan,
        };
        setCompleted({ ...result, model: model ?? undefined, owner });
        if (!callbacks.current.desktopSuccess)
          callbacks.current.onActivated?.(
            t('subscription.connected', {
              ...result,
              model: model ?? '',
              url: flow.authorizationUrl,
            }),
          );
      }
    } catch (error) {
      if (!owner.aborted && !controller.signal.aborted && mounted.current) {
        // 【補足】例外は DaemonHttpError など様々な形で届くため、`as` で必要なフィールドだけを持つ型と
        // みなし、オプショナルチェーン（?.）で安全に body を取り出している（実行時の型検査はしていない）。
        const body = (
          error as {
            status?: number;
            body?: {
              code?: string;
              message?: string;
              errorStatus?: number;
              errorStage?: string;
              retryAfterMs?: number;
            };
          } | null
        )?.body;
        const message =
          typeof body?.message === 'string' ? body.message : undefined;
        const status =
          body?.errorStatus ?? (error as { status?: number } | null)?.status;
        if (body?.retryAfterMs)
          setConnectionRetryAt(Date.now() + body.retryAfterMs);
        if (
          body?.code === 'session_changed' ||
          body?.code === 'invalid_token' ||
          status === 401 ||
          (body?.code === 'invalid_grant' && body.errorStage === 'refresh')
        ) {
          expire(message);
          return;
        }
        if (callbacks.current.desktopSuccess && settingsSaved) {
          if (error instanceof DOMException && error.name === 'AbortError') {
            return;
          }
          callbacks.current.onActivated?.(
            t('settings.models.runtimeSyncFailed'),
          );
          return;
        }
        if (
          (body?.code === 'subscription_models_unavailable' ||
            body?.code === 'subscription_model_unavailable') &&
          callbacks.current.onModelsUnavailable
        ) {
          callbacks.current.onModelsUnavailable();
          return;
        }
        setConnectionError(
          message ??
            (status === 429
              ? t('subscription.rateLimited')
              : body?.errorStage === 'credentials'
                ? t('subscription.credentialsFailed')
                : body?.code === 'network_error' ||
                    body?.code === 'request_timeout'
                  ? t('subscription.networkFailed')
                  : body?.errorStage === 'refresh'
                    ? t('subscription.refreshFailed')
                    : body?.code === 'subscription_models_unavailable'
                      ? t('subscription.modelsUnavailable')
                      : error instanceof Error
                        ? error.message
                        : ''),
        );
      }
    } finally {
      if (activation.current === controller) activation.current = null;
      if (!owner.aborted && !controller.signal.aborted && mounted.current)
        setConnecting(false);
    }
  }, [
    flow.readySignal,
    flow.state,
    flow.working,
    flow.authorizationUrl,
    expire,
    connectionRetryAt,
    t,
  ]);
  const canActivate = props.onActivate !== undefined;
  // 【補足】ログインが「準備完了」になったら自動で 1 回だけ有効化を試みる。
  // 同じ準備完了シグナルに対しては automaticAttempt で再試行を防ぎ、失敗時はユーザーの「再試行」操作に任せる。
  useEffect(() => {
    const owner = flow.readySignal;
    if (
      !canActivate ||
      !owner ||
      owner.aborted ||
      flow.working ||
      automaticAttempt.current === owner
    )
      return;
    automaticAttempt.current = owner;
    void connect();
  }, [canActivate, flow.readySignal, flow.working, connect]);
  // 【補足】閉じる操作。進行中の有効化は中断する。desktopSuccess で今回のログインに対する有効化が
  // 完了済みなら、ログインを取り消さずに完了通知（onActivated）を 1 回だけ送る。
  // それ以外はフローを取り消して onClose を呼ぶ。
  const close = () => {
    activation.current?.abort();
    if (
      props.desktopSuccess &&
      completed &&
      completed.owner === flow.readySignal &&
      !completed.owner.aborted
    ) {
      if (!completionDelivered.current) {
        completionDelivered.current = true;
        props.onActivated?.();
      }
      return;
    }
    flow.cancel();
    props.onClose();
  };
  // 【補足】サインアウトに成功し、まだマウントされていればホストに通知して閉じる。
  const signOut = async () => {
    if ((await flow.signOut()) && mounted.current) {
      props.onSignedOut?.();
      props.onClose();
    }
  };
  const activeCompletion =
    completed?.owner === flow.readySignal && !completed?.owner.aborted
      ? completed
      : undefined;
  // 【補足】autoCompleting: 自動有効化中（失敗していない）なので「準備完了」表示を隠し「接続中」を見せる状態。
  // 有効化が完了済みなら、state に使用モデル・認可 URL・よく使うコマンド表示フラグを付け足して表示する。
  // 下部のボタン: 失敗時は「再試行」（retryAfter 中は無効）、自動有効化でない場合は「サインアウト」「キャンセル」。
  const autoCompleting =
    canActivate && !props.desktopSuccess && connectionError === undefined;
  return (
    <QwenSubscriptionView
      dialog={props.dialog}
      hideReadyStatus={
        autoCompleting || (props.desktopSuccess && !activeCompletion)
      }
      state={
        flow.state.status === 'ready' && activeCompletion
          ? {
              ...flow.state,
              model: activeCompletion.model,
              authorizationUrl: flow.authorizationUrl,
              showCommonCommands: true,
            }
          : flow.state
      }
      onOpenAuthorization={flow.openAuthorization}
      onOpenPurchase={flow.openPlans}
      onRetry={flow.retry}
      onUseAnotherAccount={() => {
        void flow.switchAccount();
      }}
      onSwitchProvider={() => {
        activation.current?.abort();
        flow.cancel();
        props.onOtherProviders();
      }}
      onCancel={close}
    >
      {flow.state.status === 'ready' && (
        <>
          {connectionError && <p role="alert">{connectionError}</p>}
          {(connecting ||
            autoCompleting ||
            (props.desktopSuccess &&
              !activeCompletion &&
              connectionError === undefined)) && (
            <p role="status">{t('subscription.connecting')}</p>
          )}
          {connectionError !== undefined && props.onActivate && (
            <div className={props.desktopSuccess ? styles.actions : 'contents'}>
              <Button
                variant={props.desktopSuccess ? 'ghost' : 'default'}
                className={
                  props.desktopSuccess ? styles.actionButton : undefined
                }
                disabled={
                  connecting || flow.working || connectionRetryAt > Date.now()
                }
                onClick={() => {
                  void connect();
                }}
              >
                {t('common.retry')}
              </Button>
            </div>
          )}
          {!props.desktopSuccess && !autoCompleting && (
            <>
              <Button
                variant="outline"
                disabled={flow.working || connecting}
                onClick={() => {
                  void signOut();
                }}
              >
                {t('subscription.signOut')}
              </Button>
              <Button variant="outline" onClick={close}>
                {t('subscription.cancel')}
              </Button>
            </>
          )}
        </>
      )}
    </QwenSubscriptionView>
  );
}

// 【補足】Web Shell 本体の外（VS Code 拡張の Webview など）に単体で埋め込むための版。
// 言語プロバイダー（I18nProvider）と、テーマ・スコープ付き CSS を適用するためのルート要素
// （data-web-shell-root / data-web-shell-shadcn）で QwenSubscriptionFlow を包む。
export function QwenSubscriptionPanel({
  language,
  theme = 'dark',
  style,
  ...props
}: FlowProps & {
  language: WebShellLanguage;
  theme?: WebShellTheme;
  style?: CSSProperties;
}) {
  return (
    <I18nProvider language={language}>
      <div
        data-web-shell-root
        data-web-shell-shadcn
        className={`${appStyles.app} ${theme === 'light' ? appStyles.themeLight : `${appStyles.themeDark} dark`}`}
        style={{ padding: 16, overflow: 'auto', ...style }}
      >
        <QwenSubscriptionFlow {...props} />
      </div>
    </I18nProvider>
  );
}

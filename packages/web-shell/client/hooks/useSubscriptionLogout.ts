// 【補足】このファイルの役割: Qwen サブスクリプション（qwen-subscription 認証）向けの組み込みスラッシュコマンド
// `/logout`（サインアウト）と `/upgrade`（料金プランページを開く）を Web Shell 側で処理するフック。
// 主な呼び出し元: client/App.tsx と client/components/ChatPane.tsx（入力欄の送信時に handleCommand を先に呼ぶ）。
// 戻り値:
// - available: サブスクリプションが有効・サインイン済み・現在の認証方式が qwen-subscription なら true（UI 表示の切り替えに使う）
// - handleCommand(text): コマンドを処理したら true、処理不能で止めたなら false、対象外なら undefined を返す
//   （undefined のときは呼び出し側が通常の送信処理を続ける）
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useConnection,
  useDaemonSessionOwnerGuard,
  useWorkspaceActions,
  useActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { useI18n } from '../i18n';
import { isDesktopShell, openExternalUrl } from '../utils/externalOpen';

// 【補足】呼び出し側から渡すコールバック群。
// t=翻訳関数（`ReturnType<typeof useI18n>['t']` は「useI18n の戻り値型の t プロパティの型」を取り出す型演算）、
// isBlocked/onBlocked=今コマンドを実行できない状態（応答生成中など【推測】）かの判定とその通知、
// onNotice/onError=通知表示、onCommand=ホスト側でコマンドを横取りしたい場合のフック（true で処理済み）。
interface Options {
  t: ReturnType<typeof useI18n>['t'];
  workspaceCwd?: string;
  isBlocked: () => boolean;
  onBlocked: () => boolean;
  onNotice: (kind: 'info' | 'success' | 'warning', message: string) => void;
  onError: (error: unknown, message: string) => void;
  onCommand?: (text: string) => boolean;
}

export function useSubscriptionLogout(options: Options) {
  const connection = useConnection();
  // 【補足】connection と options は毎レンダー ref に入れ直し、非同期処理の途中でも最新値を読めるようにする
  // （useCallback の依存配列に入れずに済むので、コールバックの再生成も減る）。
  // pending は /logout・/upgrade の二重実行防止フラグ。
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const actions = useWorkspaceActions();
  const sessionActions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const callbacks = useRef(options);
  callbacks.current = options;
  const pending = useRef(false);
  const [available, setAvailable] = useState(false);
  const { workspaceCwd, t } = options;
  // 【補足】セッション接続中なら、セッションのコンテキスト（_meta.authType）から現在の認証方式を読む。
  // セッションがまだ無いときは接続状態を問わず確認できるが、セッションがあるなら接続済みのときだけ確認する。
  const sessionAuthType = connection.sessionId
    ? connection.context?.state._meta?.['authType']
    : undefined;
  const canCheckAvailability =
    !connection.sessionId || connection.status === 'connected';
  // 【補足】現在の認証方式を daemon から読み直す。セッションがあればセッションのコンテキストから、
  // 無ければワークスペースのプロバイダー設定（current.authType）から取得する。
  const loadAuthType = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (connectionRef.current.sessionId) {
        const context = await sessionActions.getContext(opts);
        return context.state._meta?.['authType'];
      }
      if (!workspaceCwd) return undefined;
      return (await actions.loadProviders(workspaceCwd)).current?.authType;
    },
    [actions, sessionActions, workspaceCwd],
  );

  // 【補足】available の判定。モデル・プロバイダー・認証方式などが変わるたびに次の手順で判定し直す:
  // 1. いったん false にする
  // 2. サブスクリプション設定を取得し、有効かつサインイン済みでなければ終了
  // 3. 認証方式を取得し、設定をもう一度取得して（途中でサインアウトされた場合に備える）最終判定
  // AbortController は effect の再実行・アンマウント時に通信を中断するためのもの（Java の Future.cancel に近い）。
  // owner.isCurrent() でセッションが切り替わっていないことも確認する。
  useEffect(() => {
    const abort = new AbortController();
    const owner = ownerGuard.capture();
    setAvailable(false);
    if (workspaceCwd && connection.providers && canCheckAvailability) {
      void actions
        .getSubscriptionConfig({ signal: abort.signal })
        .then(async (config) => {
          if (
            abort.signal.aborted ||
            !owner.isCurrent() ||
            !config.enabled ||
            !config.signedIn
          )
            return;
          const authType = await loadAuthType({ silent: true });
          const latest = await actions.getSubscriptionConfig({
            signal: abort.signal,
          });
          if (!abort.signal.aborted && owner.isCurrent())
            setAvailable(
              latest.enabled &&
                latest.signedIn === true &&
                authType === 'qwen-subscription',
            );
        })
        .catch(() => undefined);
    }
    return () => abort.abort();
  }, [
    actions,
    ownerGuard,
    workspaceCwd,
    connection.sessionId,
    connection.currentModel,
    connection.providers,
    canCheckAvailability,
    sessionAuthType,
    loadAuthType,
  ]);

  // 【補足】入力テキストが `/logout` または `/upgrade` なら処理する。流れ:
  // 1. 正規表現で先頭のコマンド名を取り出す（大文字小文字は無視）。該当しない、または同名のコマンドが
  //    組み込み以外（ユーザー定義やスキルなど）で登録されているなら undefined を返し、通常送信に任せる
  // 2. ワークスペース未選択なら false、ブロック中なら onBlocked() の結果、実行中なら true を返す
  // 3. 実行開始時のセッション所有者・モデル・認証方式を記録し、途中でどれかが変わったら処理を打ち切る（isCurrent）
  // 4. 設定と認証方式を確認し、サブスクリプション利用中でなければ案内を通知して終了
  // 5. /upgrade: プラン URL を開く（デスクトップアプリなら外部ブラウザ、Web なら新しいタブ）
  //    /logout: サインアウトし、モデル一覧を再読み込みする
  // 6. エラー時: サーバー側のトークン失効（errorStage: 'revoke'）だけが失敗した場合は、ローカルのサインアウトは
  //    済んでいるので「ローカルではサインアウト済み」と警告する。それ以外はエラーとして通知する
  // 戻り値 true は「非同期処理を開始した（入力は消費済み）」の意味で、結果を待たずに返す。
  const handleCommand = useCallback(
    (text: string): boolean | undefined => {
      const command = /^\/(logout|upgrade)(?:\s|$)/i
        .exec(text.trim())?.[1]
        ?.toLowerCase();
      if (
        !command ||
        connection.commands?.some(
          (entry) =>
            entry.name === command &&
            entry.source &&
            entry.source !== 'builtin-command',
        )
      )
        return undefined;
      if (!workspaceCwd) return false;
      if (callbacks.current.isBlocked()) return callbacks.current.onBlocked();
      if (pending.current) return true;
      const owner = ownerGuard.capture();
      const model = connectionRef.current.currentModel;
      const authType = connectionRef.current.context?.state._meta?.['authType'];
      const isCurrent = () =>
        owner.isCurrent() &&
        connectionRef.current.currentModel === model &&
        connectionRef.current.context?.state._meta?.['authType'] === authType;
      pending.current = true;
      void actions
        .getSubscriptionConfig()
        .then(async (config) => {
          if (!isCurrent()) return;
          if (!config.enabled) {
            callbacks.current.onNotice('info', t('subscription.unavailable'));
            return;
          }
          const authType = await loadAuthType();
          if (!isCurrent()) return;
          const latest = await actions.getSubscriptionConfig();
          if (!isCurrent()) return;
          if (
            !latest.enabled ||
            !latest.signedIn ||
            authType !== 'qwen-subscription'
          ) {
            setAvailable(false);
            callbacks.current.onNotice(
              'info',
              t(
                command === 'logout'
                  ? 'subscription.logoutNotRequired'
                  : 'subscription.commandUnavailable',
              ),
            );
            return;
          }
          if (callbacks.current.isBlocked()) {
            callbacks.current.onBlocked();
            return;
          }
          if (callbacks.current.onCommand?.(text)) return;
          if (command === 'upgrade') {
            if (latest.plansUrl) {
              if (isDesktopShell()) await openExternalUrl(latest.plansUrl);
              // 【補足】noopener,noreferrer は開いたページから window.opener 経由で元のページを操作されないための指定。
              else
                window.open(latest.plansUrl, '_blank', 'noopener,noreferrer');
            }
            return;
          }
          await actions.signOutSubscription();
          setAvailable(false);
          if (!owner.isCurrent()) return;
          await sessionActions.refreshModels(undefined, {
            reloadProviders: false,
          });
          if (owner.isCurrent()) setAvailable(false);
        })
        .catch((error: unknown) => {
          if (!owner.isCurrent()) return;
          const failure = error as { body?: { errorStage?: string } };
          if (failure?.body?.errorStage === 'revoke') {
            setAvailable(false);
            void sessionActions
              .refreshModels(undefined, { reloadProviders: false })
              .catch((refreshError: unknown) => {
                if (owner.isCurrent())
                  callbacks.current.onError(
                    refreshError,
                    t('subscription.signOutFailed'),
                  );
              });
            callbacks.current.onNotice(
              'warning',
              t('subscription.signedOutLocally'),
            );
          } else {
            callbacks.current.onError(
              error,
              t(
                command === 'logout'
                  ? 'subscription.signOutFailed'
                  : 'subscription.upgradeFailed',
              ),
            );
          }
        })
        .finally(() => {
          pending.current = false;
        });
      return true;
    },
    [
      actions,
      sessionActions,
      connection.commands,
      ownerGuard,
      t,
      workspaceCwd,
      loadAuthType,
    ],
  );

  return { available, handleCommand };
}

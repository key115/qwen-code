/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSubscriptionFlow,
  DaemonSubscriptionUserInfo,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import type { QwenSubscriptionState } from './QwenSubscriptionStatus';

// 【補足】このファイルの役割: Qwen サブスクリプション（Plus / Pro 契約）でのサインイン〜契約確認の
// 状態機械を持つ React フック useSubscription() を提供する。
// - 呼び出し元: messages/QwenSubscriptionPanel.tsx（UI 側）。表示は QwenSubscriptionStatus.tsx。
// - 通信はすべて daemon（ローカルのバックエンドプロセス）経由。実際の OAuth 認可・トークン保存・
//   ユーザー情報取得は daemon 側が行い、ここでは開始・ポーリング・キャンセル・サインアウトを呼ぶだけ。
// - 大まかな流れ:
//   1. getSubscriptionConfig で機能が有効か・プラン購入ページ URL を取得
//   2. startSubscriptionLogin でログインフローを開始し、1 秒ごとに getSubscriptionLogin でポーリング
//      （認可 URL が届いたらブラウザで開く。ユーザーがブラウザで認可を完了するまで status='waiting'）
//   3. ready になったらユーザー情報の member_type が plus / pro かを確認
//   4. 未契約なら最大 120 秒間 5 秒ごとに契約状態を再確認（購入完了待ち）
// - エラー種別（errorStage: device / exchange / credentials / userinfo / refresh / revoke / cleanup）
//   ごとに下の COPY のメッセージを出し分ける。

// 【補足】DaemonClient のうちサブスクリプション関連のメソッドだけを抜き出した型（Pick）。
// テストではこの形のモックを渡せるため、DaemonClient 全体を用意しなくてよい。
export type SubscriptionTransport = Pick<
  DaemonClient,
  | 'getSubscriptionConfig'
  | 'startSubscriptionLogin'
  | 'getSubscriptionLogin'
  | 'cancelSubscriptionLogin'
  | 'getSubscriptionUserInfo'
  | 'signOutSubscription'
>;

// 【補足】ユーザー向けエラーメッセージの文言表（言語ごと）。キーの多くは errorStage と同名で、
// showError() が `copy.current[stage]` のように段階名で直接引く。日本語の文言は無く、
// 対応言語は en / zh-TW / zh-CN / ru（useI18n の language がこのいずれかである前提）。
const COPY = {
  en: {
    device:
      'Could not request an authorization link. Please try signing in again.',
    exchange: 'Could not complete authorization. Please try signing in again.',
    credentials:
      'Could not read or save Qwen credentials. Check local file permissions and disk space.',
    refresh: 'Could not refresh your Qwen session. Please try again.',
    revoke:
      'You are signed out locally, but the remote session could not be revoked.',
    cleanup:
      'Could not remove local Qwen credentials. Check local file permissions.',
    denied: 'Authorization or access was denied.',
    rateLimited: 'Too many requests. Please try again later.',
    network: 'The network request failed or timed out.',
    invalidResponse: 'The service returned an invalid response.',
    expired:
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    timeout:
      'Authentication timed out. Please try again or select a different authentication method.',
    queryFailed: "Couldn't check your subscription status. Please try again.",
    purchaseTimeout:
      "Your subscription isn't active yet. If you've completed payment, please wait a moment and retry.",
    notActive:
      "No active Plus or Pro subscription was found for this account. If you've already subscribed, make sure you used the same Qwen account.",
  },
  'zh-TW': {
    device: '無法申請授權連結，請重新登入。',
    exchange: '無法完成授權，請重新登入。',
    credentials: '無法讀取或儲存 Qwen 憑證，請檢查本地檔案權限和磁碟空間。',
    refresh: '無法重新整理 Qwen 登入憑證，請重試。',
    revoke: '本地已退出登入，但未能撤銷遠端會話。',
    cleanup: '無法清除本地 Qwen 憑證，請檢查本地檔案權限。',
    denied: '授權或訪問被拒絕。',
    rateLimited: '請求過多，請稍後重試。',
    network: '網路請求失敗或超時。',
    invalidResponse: '服務返回的資料格式無效。',
    expired: '登入憑證已失效，請執行 /auth 重新登入。',
    timeout: '身份驗證超時，請重試或選擇其他身份驗證方式。',
    queryFailed: '無法查詢你的訂閱狀態，請重試。',
    purchaseTimeout: '你的訂閱尚未生效。如果已完成付款，請稍等片刻後重試。',
    notActive:
      '此帳號未找到有效的 Plus 或 Pro 訂閱。如果已經訂閱，請確認使用的是同一個 Qwen 帳號。',
  },
  'zh-CN': {
    device: '无法申请授权链接，请重新登录。',
    exchange: '无法完成授权，请重新登录。',
    credentials: '无法读取或保存 Qwen 凭证，请检查本地文件权限和磁盘空间。',
    refresh: '无法刷新 Qwen 登录凭证，请重试。',
    revoke: '本地已退出登录，但未能撤销远端会话。',
    cleanup: '无法清除本地 Qwen 凭证，请检查本地文件权限。',
    denied: '授权或访问被拒绝。',
    rateLimited: '请求过多，请稍后重试。',
    network: '网络请求失败或超时。',
    invalidResponse: '服务返回的数据格式无效。',
    expired: '登录凭证已失效，请运行 /auth 重新登录。',
    timeout: '身份验证超时，请重试或选择其他身份验证方式。',
    queryFailed: '无法查询你的订阅状态，请重试。',
    purchaseTimeout: '你的订阅尚未生效。如果已完成付款，请稍等片刻后重试。',
    notActive:
      '此账号未找到有效的 Plus 或 Pro 订阅。如果已经订阅，请确认使用的是同一个 Qwen 账号。',
  },
  ru: {
    device: 'Не удалось запросить ссылку авторизации. Попробуйте войти снова.',
    exchange: 'Не удалось завершить авторизацию. Попробуйте войти снова.',
    credentials:
      'Не удалось прочитать или сохранить учётные данные Qwen. Проверьте права доступа к локальным файлам и свободное место на диске.',
    refresh: 'Не удалось обновить сессию Qwen. Попробуйте ещё раз.',
    revoke: 'Вы вышли локально, но удалённую сессию отозвать не удалось.',
    cleanup:
      'Не удалось удалить локальные учётные данные Qwen. Проверьте права доступа к локальным файлам.',
    denied: 'Авторизация или доступ отклонены.',
    rateLimited: 'Слишком много запросов. Попробуйте позже.',
    network: 'Сетевой запрос не удался или истёк по времени.',
    invalidResponse: 'Сервис вернул недействительный ответ.',
    expired:
      'Ваши учётные данные для входа больше недействительны. Выполните /auth, чтобы войти снова.',
    timeout:
      'Время аутентификации истекло. Попробуйте снова или выберите другой способ аутентификации.',
    queryFailed: 'Не удалось проверить статус подписки. Попробуйте ещё раз.',
    purchaseTimeout:
      'Подписка ещё не активна. Если оплата уже прошла, подождите немного и повторите попытку.',
    notActive:
      'Для этой учётной записи не найдена активная подписка Plus или Pro. Если вы уже подписались, убедитесь, что использовали тот же аккаунт Qwen.',
  },
};

// 【補足】ユーザー情報から契約状態を判定する。member_type が plus / pro なら 'ready'、
// それ以外（無料会員など）は 'purchase-required'。plan は先頭を大文字にした表示名（例: 'pro' → 'Pro'）。
function membership(info: DaemonSubscriptionUserInfo): QwenSubscriptionState {
  const memberType = info.member_type.toLowerCase();
  return {
    status:
      memberType === 'plus' || memberType === 'pro'
        ? 'ready'
        : 'purchase-required',
    email: info.email,
    plan: memberType.charAt(0).toUpperCase() + memberType.slice(1),
  };
}

// 【補足】DaemonClient が投げるエラーの body（daemon が返したエラー JSON）から、エラーコード・
// 失敗段階・HTTP ステータス・再試行までの待ち時間を取り出す。形式が違えば空オブジェクト。
// 【注意】body の各フィールドの型は実行時に検証しておらず、戻り値型は宣言上の扱い。
function errorDetails(error: unknown): {
  code?: string;
  errorStage?: DaemonSubscriptionFlow['errorStage'];
  errorStatus?: number;
  retryAfterMs?: number;
} {
  if (typeof error !== 'object' || error === null) return {};
  const body = (error as { body?: unknown }).body;
  return typeof body === 'object' && body !== null ? body : {};
}

// 【補足】中断可能な sleep。ms 後に resolve し、途中で signal が abort されたらタイマーを止めて
// signal.reason で reject する。既に abort 済みなら throwIfAborted() で即座に例外を投げる。
// { once: true } はリスナーを 1 回呼んだら自動で外すオプション。
function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

// 【補足】サブスクリプションのサインインフローを管理するフック。
// 引数: transport（daemon 通信）、onOpenExternal（URL を外部ブラウザで開く関数。ホスト環境ごとに異なる）。
// 戻り値: state（表示用状態）、authorizationUrl、readySignal（契約確認済みの間だけ有効な AbortSignal）、
// working（サインアウト処理中）と、retry / signOut / switchAccount / cancel / expire などの操作関数。
export function useSubscription(
  transport: SubscriptionTransport,
  onOpenExternal: (url: string) => void | Promise<void>,
) {
  const { language } = useI18n();
  // 【補足】`(typeof COPY)['en']` は「COPY の en プロパティの型」という型クエリ（Java には無い書き方）。
  const messages: (typeof COPY)['en'] = COPY[language];
  // 【補足】非同期処理の途中で言語やコールバックが変わっても最新値を使えるよう、ref に入れておく。
  const copy = useRef(messages);
  copy.current = messages;
  const open = useRef(onOpenExternal);
  open.current = onOpenExternal;
  const [state, setState] = useState<QwenSubscriptionState>({
    status: 'waiting',
    authorizationUrl: '',
  });
  // 【補足】attempt はフロー実行の世代番号。+1 するとメインの useEffect が再実行され、フローを最初からやり直す。
  // null はユーザーがキャンセルした状態で、以後フローを開始しない。
  const [attempt, setAttempt] = useState<number | null>(0);
  const [authorizationUrl, setAuthorizationUrl] = useState('');
  const stateRef = useRef(state);
  stateRef.current = state;
  // 【補足】現在のフロー世代の AbortController。effect の cleanup・サインアウト・キャンセル・expire で
  // abort され、その世代の非同期処理（ポーリング等）をまとめて止める。
  const lifetime = useRef<AbortController | null>(null);
  // 【補足】契約確認済み（ready）になった時点の transport と signal を記録する。
  // 戻り値の readySignal は、これが現在の transport と一致し未 abort のときだけ返される
  // （transport の切り替えやフロー再開始の後に、古い確認結果で ready 扱いしないため）。
  const confirmedMembership = useRef<
    | {
        transport: SubscriptionTransport;
        signal: AbortSignal;
      }
    | undefined
  >(undefined);
  const confirmMembership = useCallback(
    (info: DaemonSubscriptionUserInfo, signal: AbortSignal) => {
      const next = membership(info);
      confirmedMembership.current =
        next.status === 'ready' ? { transport, signal } : undefined;
      return next;
    },
    [transport],
  );
  // 【補足】その他の ref:
  // - plansUrl: プラン購入ページの URL（config から取得）
  // - busy: retry() による再確認の実行中フラグ（多重実行防止）
  // - signingOut: サインアウト処理中フラグ
  // - mounted: フロー（effect）が有効な間 true
  // - retryAt: この時刻（ms）まで再試行を受け付けない（サーバーの retryAfterMs によるレート制限対応）
  // - retryOwner: retryAt を設定した transport。transport が変わったら retryAt をリセットする
  // - startPurchase: 購入完了待ちポーリングを開始する関数。effect 内で毎回差し替えられる
  const plansUrl = useRef('');
  const busy = useRef(false);
  const signingOut = useRef(false);
  const mounted = useRef(false);
  const [working, setWorking] = useState(false);
  const retryAt = useRef(0);
  const retryOwner = useRef(transport);
  const startPurchase = useRef<() => Promise<void>>(async () => {});
  // 【補足】エラーコード・失敗段階・HTTP ステータスからユーザー向けメッセージを組み立てて state に設定する。
  // 1. セッション失効（session_changed、refresh 時の invalid_grant、userinfo 時の 401 / invalid_token）
  //    なら「再ログインが必要」メッセージ
  // 2. exchange 段階の expired_token は認可のタイムアウト
  // 3. それ以外は段階名に対応する基本メッセージに、原因別の追記（拒否・429・OAuth エラーコード・
  //    ネットワーク・不正応答）を足す
  // userinfo / refresh 段階（契約照会）の失敗は 'query-error'（再確認可能）、それ以外は 'error'。
  // credentials / cleanup / revoke の失敗はローカル環境の問題なので、認可のやり直し（retry）を提示しない。
  const showError = useCallback(
    (
      code?: string,
      stage: DaemonSubscriptionFlow['errorStage'] = 'exchange',
      status?: number,
      retryAfterMs?: number,
    ) => {
      if (retryAfterMs) retryAt.current = Date.now() + retryAfterMs;
      const sessionExpired =
        code === 'session_changed' ||
        (stage === 'refresh' && code === 'invalid_grant') ||
        (stage === 'userinfo' && (status === 401 || code === 'invalid_token'));
      const querying = stage === 'userinfo' || stage === 'refresh';
      let message = sessionExpired
        ? copy.current.expired
        : code === 'expired_token' && stage === 'exchange'
          ? copy.current.timeout
          : stage === 'userinfo'
            ? copy.current.queryFailed
            : copy.current[stage];
      if (!sessionExpired) {
        if (code === 'access_denied') message += ' ' + copy.current.denied;
        else if (status === 429) message += ' ' + copy.current.rateLimited;
        else if (
          code &&
          [
            'invalid_grant',
            'invalid_client',
            'invalid_scope',
            'invalid_request',
            'unsupported_grant_type',
          ].includes(code)
        )
          message += ` (${code})`;
        else if (code === 'network_error' || code === 'request_timeout')
          message += ' ' + copy.current.network;
        else if (code === 'invalid_response')
          message += ' ' + copy.current.invalidResponse;
      }
      setState(
        querying && !sessionExpired
          ? { status: 'query-error', message }
          : {
              status: 'error',
              message,
              retry:
                stage === 'credentials' ||
                stage === 'cleanup' ||
                stage === 'revoke'
                  ? undefined
                  : 'authorization',
            },
      );
    },
    [],
  );
  // 【補足】例外オブジェクトから詳細を取り出して showError に渡す。例外側に errorStage が無ければ引数の stage を使う。
  const showFailure = useCallback(
    (error: unknown, stage?: DaemonSubscriptionFlow['errorStage']) => {
      const details = errorDetails(error);
      showError(
        details.code,
        details.errorStage ?? stage,
        details.errorStatus,
        details.retryAfterMs,
      );
    },
    [showError],
  );
  // 【補足】URL を外部ブラウザで開く。onOpenExternal は同期関数でも Promise を返す関数でもよいので、
  // Promise.resolve で包んで非同期の失敗も握りつぶし、同期例外は try/catch で握りつぶす。
  const openUrl = (url: string) => {
    if (!url) return;
    try {
      void Promise.resolve(open.current(url)).catch(() => undefined);
    } catch {
      /* The authorization URL remains available for manual opening. （認可 URL は手動で開けるよう引き続き表示されている。） */
    }
  };

  // 【補足】メインのフロー。transport か attempt が変わるたびに、前の世代を cleanup で中断して最初から実行する。
  // 開始時に各フラグと表示状態を初期化し、run() でログイン〜契約確認を行う。
  useEffect(() => {
    if (attempt === null) return;
    if (retryOwner.current !== transport) {
      retryAt.current = 0;
      retryOwner.current = transport;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    lifetime.current = controller;
    confirmedMembership.current = undefined;
    mounted.current = true;
    busy.current = false;
    signingOut.current = false;
    setWorking(false);
    setState({ status: 'waiting', authorizationUrl: '' });
    setAuthorizationUrl('');
    // 【補足】daemon 側で開始したログインフローの ID。cleanup 時に daemon 側のフローもキャンセルする。
    let flowId: string | undefined;
    const cancelFlow = (id: string) => {
      void transport.cancelSubscriptionLogin(id).catch(() => undefined);
    };
    // 【補足】既にブラウザで開いた認可 URL（同じ URL を何度も開かないため）。
    let openedUrl = '';
    // 【補足】購入完了待ちのポーリング。5 秒待って契約状態を取得 → ready になれば終了、を繰り返す。
    // 120 秒で打ち切り（purchase を abort）。AbortSignal.any で「フロー世代の中断」と「タイムアウト」の
    // どちらでも止まる合成シグナルを作っている。
    // 失敗時: credentials 段階なら照会エラー、セッション失効なら再ログイン要求、
    // それ以外（タイムアウト含む）は purchase-required のまま「再確認」ボタンとメッセージを出す。
    startPurchase.current = async () => {
      const purchase = new AbortController();
      const deadline = setTimeout(() => purchase.abort(), 120_000);
      const purchaseSignal = AbortSignal.any([signal, purchase.signal]);
      try {
        while (true) {
          await delay(5000, purchaseSignal);
          const info = await transport.getSubscriptionUserInfo({
            signal: purchaseSignal,
          });
          purchaseSignal.throwIfAborted();
          if (!info) {
            showError('session_changed');
            return;
          }
          const updated = confirmMembership(info, signal);
          setState(updated);
          if (updated.status === 'ready') return;
        }
      } catch (error) {
        if (signal.aborted) return;
        const details = errorDetails(error);
        if (details.retryAfterMs)
          retryAt.current = Date.now() + details.retryAfterMs;
        if (details.errorStage === 'credentials') {
          showFailure(error, 'userinfo');
          return;
        }
        if (
          details.code === 'session_changed' ||
          (details.code === 'invalid_grant' &&
            details.errorStage === 'refresh') ||
          details.errorStatus === 401
        ) {
          showError('session_changed');
          return;
        }
        setState((current) =>
          current.status === 'purchase-required'
            ? {
                ...current,
                canCheckAgain: true,
                message: purchase.signal.aborted
                  ? copy.current.purchaseTimeout
                  : (details.errorStage === 'refresh'
                      ? copy.current.refresh
                      : copy.current.queryFailed) +
                    (details.errorStatus === 429
                      ? ' ' + copy.current.rateLimited
                      : ''),
              }
            : current,
        );
      } finally {
        clearTimeout(deadline);
      }
    };
    // 【補足】ログインフロー本体。機能無効なら 'disabled' 例外 → catch で showFailure（exchange 段階扱い）。
    // startSubscriptionLogin には signal を渡していないため、応答後に中断済みなら daemon 側フローを
    // キャンセルして終わる。その後 1 秒間隔で状態をポーリングし、waiting を抜けたら結果を判定する。
    const run = async () => {
      const config = await transport.getSubscriptionConfig({ signal });
      signal.throwIfAborted();
      if (!config.enabled || !config.plansUrl) throw new Error('disabled');
      plansUrl.current = config.plansUrl;
      let flow = await transport.startSubscriptionLogin();
      if (signal.aborted) {
        cancelFlow(flow.id);
        return;
      }
      flowId = flow.id;
      while (flow.status === 'waiting') {
        if (flow.authorizationUrl) {
          setAuthorizationUrl(flow.authorizationUrl);
          setState({
            status: 'waiting',
            authorizationUrl: flow.authorizationUrl,
          });
          if (openedUrl !== flow.authorizationUrl) {
            openedUrl = flow.authorizationUrl;
            openUrl(openedUrl);
          }
        }
        await delay(1000, signal);
        flow = await transport.getSubscriptionLogin(flowId, { signal });
        signal.throwIfAborted();
      }
      if (flow.status !== 'ready' || !flow.userInfo) {
        showError(
          flow.errorCode,
          flow.errorStage,
          flow.errorStatus,
          flow.retryAfterMs,
        );
        return;
      }
      const next = confirmMembership(flow.userInfo, signal);
      if (flow.authorizationUrl && openedUrl !== flow.authorizationUrl) {
        setAuthorizationUrl(flow.authorizationUrl);
        openUrl(flow.authorizationUrl);
      }
      setState(next);
      if (next.status !== 'purchase-required') return;
      await startPurchase.current();
    };
    // 【補足】中断による例外（AbortError 等）はエラー表示しない。
    void run().catch((error: unknown) => {
      if (!signal.aborted) showFailure(error);
    });
    // 【補足】cleanup: 世代を終了し、進行中の待機・通信を中断し、daemon 側のログインフローもキャンセルする。
    return () => {
      mounted.current = false;
      controller.abort();
      if (flowId) cancelFlow(flowId);
    };
  }, [transport, attempt, showError, showFailure, confirmMembership]);

  // 【補足】「再試行」ボタンの処理。
  // - 実行中・サインアウト中・レート制限の待ち時間中は何もしない
  // - 認可エラー（retry='authorization'）なら attempt を +1 してフロー全体をやり直す
  // - 照会エラー、または購入待ちで「再確認」可能なら、契約状態を 1 回だけ取得し直す
  //   （照会エラーから purchase-required になった場合は購入完了待ちポーリングを開始する）
  const retry = () => {
    if (busy.current || signingOut.current || Date.now() < retryAt.current)
      return;
    const current = stateRef.current;
    if (current.status === 'error' && current.retry === 'authorization') {
      setAttempt((value) => (value === null ? null : value + 1));
      return;
    }
    const signal = lifetime.current?.signal;
    if (
      !(
        current.status === 'query-error' ||
        (current.status === 'purchase-required' && current.canCheckAgain)
      ) ||
      !signal ||
      signal.aborted
    )
      return;
    busy.current = true;
    setState({ ...current, checking: true });
    void transport
      .getSubscriptionUserInfo({ signal })
      .then((info) => {
        signal.throwIfAborted();
        if (!info) {
          showError('session_changed');
          return;
        }
        const next = confirmMembership(info, signal);
        if (current.status === 'query-error') {
          setState(next);
          if (next.status === 'purchase-required') void startPurchase.current();
          return;
        }
        setState(
          next.status === 'purchase-required'
            ? { ...next, canCheckAgain: true, message: copy.current.notActive }
            : next,
        );
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        const details = errorDetails(error);
        if (details.retryAfterMs)
          retryAt.current = Date.now() + details.retryAfterMs;
        if (
          current.status === 'query-error' ||
          details.errorStage === 'credentials' ||
          details.code === 'session_changed' ||
          (details.code === 'invalid_grant' &&
            details.errorStage === 'refresh') ||
          details.errorStatus === 401
        )
          showFailure(error, 'userinfo');
        else
          setState({
            ...current,
            checking: false,
            message:
              (details.errorStage === 'refresh'
                ? copy.current.refresh
                : copy.current.queryFailed) +
              (details.errorStatus === 429
                ? ' ' + copy.current.rateLimited
                : ''),
          });
      })
      .finally(() => {
        // 【補足】同じ世代のままの場合だけ busy を解除する（新しい世代は effect 開始時に自分で初期化済み）。
        if (lifetime.current?.signal === signal) busy.current = false;
      });
  };

  // 【補足】サインアウト。現在の世代を中断してから daemon にサインアウトを依頼する。
  // 戻り値 true は「成功し、かつ待っている間にアンマウントや世代交代が起きていない」ことを表し、
  // switchAccount() はこれが true のときだけフローを再開始する。
  const signOut = async (): Promise<boolean> => {
    if (signingOut.current) return false;
    const owner = lifetime.current;
    signingOut.current = true;
    owner?.abort();
    setWorking(true);
    try {
      await transport.signOutSubscription();
      return mounted.current && lifetime.current === owner;
    } catch (error) {
      if (mounted.current && lifetime.current === owner)
        showFailure(error, 'cleanup');
      return false;
    } finally {
      if (lifetime.current === owner) {
        signingOut.current = false;
        if (mounted.current) setWorking(false);
      }
    }
  };

  // 【補足】未契約のアカウントでログインした場合に、サインアウトして別アカウントで再ログインする。
  const switchAccount = async () => {
    if (signingOut.current || stateRef.current.status !== 'purchase-required')
      return;
    setState({ status: 'waiting', authorizationUrl: '' });
    if (await signOut())
      setAttempt((value) => (value === null ? null : value + 1));
  };

  // 【補足】外部（呼び出し側）から認証の失効を通知されたときに使う。世代を中断し、確認済み状態を破棄して
  // 「再ログインが必要」エラーにする（message 指定があればその文言を使う）。
  const expire = useCallback((message?: string) => {
    lifetime.current?.abort();
    confirmedMembership.current = undefined;
    setState({
      status: 'error',
      message: message ?? copy.current.expired,
      retry: 'authorization',
    });
  }, []);

  // 【補足】cancel はユーザーがフローを取りやめたとき: 世代を中断し、attempt を null にして以後再開しない。
  return {
    state,
    authorizationUrl,
    readySignal:
      state.status === 'ready' &&
      confirmedMembership.current?.transport === transport &&
      !confirmedMembership.current.signal.aborted
        ? confirmedMembership.current.signal
        : undefined,
    working,
    expire,
    retry,
    signOut,
    switchAccount,
    cancel: () => {
      lifetime.current?.abort();
      lifetime.current = null;
      setAttempt(null);
    },
    openAuthorization: openUrl,
    openPlans: () => openUrl(plansUrl.current),
  };
}

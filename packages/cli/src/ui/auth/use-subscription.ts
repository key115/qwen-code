/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 購読（Qwen Plus / Pro）のサインインから有効化までの状態機械を管理する
// React カスタムフック useSubscription() を提供する。UI 非依存で、Ink 版（./SubscriptionDialog.tsx）と
// OpenTUI 版（packages/cli/src/ui/opentui/dialogs-auth.tsx）の両方から使われる。
// 全体の流れ:
// 1. OAuth デバイス認可フロー（device authorization grant）でサインインを開始し、認可 URL をブラウザで開く。
// 2. ユーザーがブラウザで承認すると QwenSubscriptionSession.signIn() がトークンとユーザー情報を返す。
// 3. 会員種別が plus / pro なら 'ready'、それ以外なら 'purchase-required'（購入待ちで 5 秒ごとに再確認）。
// 4. 'ready' になったら onActivate（activate-subscription.ts の activateSubscription() を呼ぶ関数）を自動実行する。
// 非同期処理の取り消しは AbortController / AbortSignal で行い、「どの試行（signal）の結果か」を
// useRef に保持して、古い試行の結果が新しい状態を上書きしないようにしている。
import { useCallback, useEffect, useRef, useState } from 'react';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import {
  SubscriptionOAuthError,
  subscriptionError,
  type SubscriptionDeviceAuthorization,
  type SubscriptionUserInfo,
} from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import {
  getQwenSubscriptionAuthorizationUrl,
  getQwenSubscriptionPlansUrl,
} from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import {
  SUBSCRIPTION_MODELS_UNAVAILABLE,
  SubscriptionModelSelectionError,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { openBrowserSecurely } from '@qwen-code/qwen-code-core/utils/secure-browser-launcher.js';
import { t } from '../../i18n/index.js';

// 【補足】デバイス認可で得たユーザーコードから、ブラウザで開く認可ページの URL を組み立てる。
// 'cli' は流入元（クライアント種別）を示す識別子として URL に含められる。
export function subscriptionAuthorizationUrl(
  device: SubscriptionDeviceAuthorization,
): string {
  return getQwenSubscriptionAuthorizationUrl(device.user_code, 'cli');
}

// 【補足】画面状態を表す判別可能なユニオン型（discriminated union）。status の値で他のフィールドの有無が決まり、
// `if (state.status === 'ready')` のように判定すると TypeScript が型を自動で絞り込む（Java の sealed interface +
// パターンマッチに近い）。
// - waiting: サインイン待ち（認可 URL 表示中）
// - error / timeout: サインインや認可の失敗・期限切れ。/auth からやり直しが必要
// - query-error: 会員状態の照会（userinfo / refresh）失敗。再試行可能
// - ready: 有料会員を確認済み
// - purchase-required: 有料プラン未購入。canCheckAgain が true なら手動での再確認が可能
export type SubscriptionState =
  | { status: 'waiting' }
  | { status: 'error' | 'timeout' | 'query-error'; message: string }
  | { status: 'ready'; plan: string }
  | {
      status: 'purchase-required';
      plan: string;
      message?: string;
      canCheckAgain?: boolean;
    };

// 【補足】ユーザー情報の会員種別から状態を決める。plan は表示用に先頭だけ大文字化（'pro' → 'Pro'）。
function membershipState(info: SubscriptionUserInfo): SubscriptionState {
  const memberType = info.member_type.toLowerCase();
  const plan = memberType.charAt(0).toUpperCase() + memberType.slice(1);
  return {
    status:
      memberType === 'plus' || memberType === 'pro'
        ? 'ready'
        : 'purchase-required',
    plan,
  };
}

// 【補足】任意の例外を、ユーザーに見せるエラー状態（message 付きの SubscriptionState）に変換する。
// 戻り値型の Extract<SubscriptionState, { message: string }> は「ユニオン型のうち message を持つ型だけ」を
// 取り出すユーティリティ型。
// 判定の順序:
// 1. トークン交換段階で expired_token → 'timeout'（ユーザーが期限内に承認しなかった）
// 2. 別プロセスによるセッション変更、リフレッシュトークン無効、userinfo の 401 / invalid_token → 'error'（再ログインが必要）
// 3. それ以外は失敗した段階（stage）ごとの基本メッセージに、エラーコード別の補足文を連結する。
//    userinfo / refresh 段階の失敗は再試行可能な 'query-error'、それ以外は 'error'。
function authenticationError(
  error: unknown,
): Extract<SubscriptionState, { message: string }> {
  const failure = subscriptionError(error, 'exchange');
  if (failure.code === 'expired_token' && failure.stage === 'exchange') {
    return {
      status: 'timeout',
      message: t(
        'Authentication timed out. Please try again or select a different authentication method.',
      ),
    };
  }
  if (
    failure.code === 'session_changed' ||
    (failure.stage === 'refresh' && failure.code === 'invalid_grant') ||
    (failure.stage === 'userinfo' &&
      (failure.status === 401 || failure.code === 'invalid_token'))
  ) {
    return {
      status: 'error',
      message: t(
        'Your login credentials are no longer valid. Run /auth to sign in again.',
      ),
    };
  }
  const messages = {
    device: t(
      'Could not request an authorization link. Please try signing in again.',
    ),
    exchange: t(
      'Could not complete authorization. Please try signing in again.',
    ),
    credentials: t(
      'Could not read or save Qwen credentials. Check local file permissions and disk space.',
    ),
    userinfo: t("Couldn't check your subscription status. Please try again."),
    refresh: t('Could not refresh your Qwen session. Please try again.'),
    revoke: t(
      'You are signed out locally, but the remote session could not be revoked.',
    ),
    cleanup: t(
      'Could not remove local Qwen credentials. Check local file permissions.',
    ),
  };
  // 【補足】stage が無い場合は 'exchange'（トークン交換）段階の失敗として扱う。
  let message = messages[failure.stage ?? 'exchange'];
  if (failure.code === 'access_denied')
    message += ' ' + t('Authorization or access was denied.');
  else if (failure.status === 429)
    message += ' ' + t('Too many requests. Please try again later.');
  else if (
    [
      'invalid_grant',
      'invalid_client',
      'invalid_scope',
      'invalid_request',
      'unsupported_grant_type',
    ].includes(failure.code)
  )
    message += ` (${failure.code})`;
  else if (
    failure.code === 'network_error' ||
    failure.code === 'request_timeout'
  )
    message += ' ' + t('The network request failed or timed out.');
  else if (failure.code === 'invalid_response')
    message += ' ' + t('The service returned an invalid response.');
  return {
    status:
      failure.stage === 'userinfo' || failure.stage === 'refresh'
        ? 'query-error'
        : 'error',
    message,
  };
}

// 【補足】5 秒待つ Promise。signal が中断されたら待機中でも即座に reject する（中断可能な sleep）。
// 1. 呼び出し時点で中断済みなら throwIfAborted() で即例外。
// 2. タイマー満了時は abort リスナーを外して resolve。
// 3. 中断時はタイマーを解除して signal.reason で reject。{ once: true } でリスナーは 1 回で自動解除。
// 購入待ちのポーリング間隔として startPurchase から使われる。
function waitForCheck(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 5000);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】引数:
// - suppressBrowserLaunch: true ならブラウザを自動で開かない。
// - onActivate: 有料会員確認後に呼ぶ有効化処理。渡されない場合は自動有効化しない（canActivate=false）。
// 戻り値: 状態（state など）と、UI から呼ぶ操作関数（connect / checkAgain / switchAccount / openPlans / cancel）。
export function useSubscription({
  suppressBrowserLaunch = false,
  onActivate,
}: {
  suppressBrowserLaunch?: boolean;
  onActivate?: (signal: AbortSignal, authorizationUrl: string) => Promise<void>;
} = {}) {
  // 【補足】attempt はサインイン試行の番号。値が変わると下の useEffect が再実行され、新しいサインインが始まる
  // （switchAccount で +1）。null は「キャンセル済み、もう試行しない」を意味する（cancel() で設定）。
  const [state, setState] = useState<SubscriptionState>({ status: 'waiting' });
  const [attempt, setAttempt] = useState<number | null>(0);
  const [email, setEmail] = useState('');
  const [deviceAuth, setDeviceAuth] =
    useState<SubscriptionDeviceAuthorization>();
  const [checking, setChecking] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState<string>();
  const [modelSelectionRequired, setModelSelectionRequired] = useState(false);
  // 【補足】useRef はレンダー間で値を保持するが、変更しても再レンダーを起こさない「ミュータブルな箱」。
  // 非同期処理のコールバック内から常に最新値を参照するために多用している。
  // - activate: 最新の onActivate（毎レンダー更新。connect を useCallback で固定しても最新を呼べる）
  // - confirmedPaidOwner: 有料会員を確認した試行の signal。connect() はこれが現在の試行と一致するときだけ動く
  // - automaticAttempt: 自動 connect() を実行済みの試行の signal（同じ試行で二重に自動実行しない）
  // - activationOwner: 有効化処理を実行中の試行の signal（多重実行防止）
  // - session: 現在のサインインセッション
  // - lifetime: 現在の試行全体の AbortController。中断すると関連する非同期処理がすべて止まる
  // - busy: checkAgain / connect 実行中フラグ（多重実行防止。openPlans もこれを見て抑止する）
  // - plansUrl / authorizationUrl: プラン購入ページ・認可ページの URL
  // - retryAt: サーバーから Retry-After（429 等）を受けた場合、この時刻（ミリ秒）までは再試行しない
  // - startPurchase: 購入待ちポーリングを開始する関数（useEffect 内で現在の試行に束縛して差し替える）
  const activate = useRef(onActivate);
  activate.current = onActivate;
  const confirmedPaidOwner = useRef<AbortSignal | null>(null);
  const automaticAttempt = useRef<AbortSignal | null>(null);
  const activationOwner = useRef<AbortSignal | null>(null);
  const session = useRef<QwenSubscriptionSession | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const plansUrl = useRef('');
  const authorizationUrl = useRef('');
  const retryAt = useRef(0);
  const startPurchase = useRef<() => Promise<void>>(async () => {});
  const rememberRetry = (error: unknown) => {
    if (error instanceof SubscriptionOAuthError && error.retryAfterMs)
      retryAt.current = Date.now() + error.retryAfterMs;
  };
  // 【補足】非同期コールバックから最新の state を読むための参照（クロージャが古い state を捕まえる問題の回避）。
  const stateRef = useRef(state);
  stateRef.current = state;

  // 【補足】サインイン試行のメイン処理。attempt か suppressBrowserLaunch が変わるたびに実行され、
  // 1. 新しい AbortController を作り、すべての状態を初期化する。
  // 2. run() でサインイン → 会員状態を反映 → 未購入なら購入待ちポーリングを開始する。
  // 3. クリーンアップ（再実行・アンマウント時）で controller.abort() し、進行中の処理をすべて止める。
  useEffect(() => {
    if (attempt === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    lifetime.current = controller;
    activationOwner.current = null;
    confirmedPaidOwner.current = null;
    busy.current = false;
    setState({ status: 'waiting' });
    setDeviceAuth(undefined);
    authorizationUrl.current = '';
    setEmail('');
    setChecking(false);
    setConnecting(false);
    setConnectionError(undefined);
    setModelSelectionRequired(false);
    // 【補足】ユーザー情報を状態に反映する共通処理。中断済みの試行なら例外を投げて反映しない。
    // ready のときだけ confirmedPaidOwner に現在の signal を記録し、connect() を許可する。
    const applyInfo = (info: SubscriptionUserInfo) => {
      signal.throwIfAborted();
      const next = membershipState(info);
      confirmedPaidOwner.current = next.status === 'ready' ? signal : null;
      setEmail(info.email);
      setState(next);
      return next;
    };
    // 【補足】購入待ちのポーリング。ユーザーがブラウザでプランを購入するのを待つ。
    // - 最大 120 秒（120_000 の _ は数値の桁区切り）。期限で purchase を中断する。
    // - AbortSignal.any() で「試行全体の中断」と「期限切れ」のどちらでも止まる合成シグナルを作る。
    // - 5 秒ごとにユーザー情報を再取得し、ready になったら終了。
    // - 失敗時: 試行自体が中断されていれば何もしない。再ログインが必要なエラーなら error 状態へ。
    //   それ以外（期限切れ・一時的エラー）は purchase-required のまま canCheckAgain を立て、手動再確認を促す。
    startPurchase.current = async () => {
      const purchase = new AbortController();
      const deadline = setTimeout(() => purchase.abort(), 120_000);
      const purchaseSignal = AbortSignal.any([signal, purchase.signal]);
      try {
        while (true) {
          await waitForCheck(purchaseSignal);
          const updated = await session.current!.getUserInfo(purchaseSignal);
          purchaseSignal.throwIfAborted();
          if (!updated) throw new SubscriptionOAuthError('session_changed');
          if (applyInfo(updated).status === 'ready') return;
        }
      } catch (error) {
        if (signal.aborted) return;
        rememberRetry(error);
        const failure = authenticationError(
          subscriptionError(error, 'userinfo'),
        );
        if (failure.status === 'error') {
          setState(failure);
          return;
        }
        setState((current) =>
          current.status === 'purchase-required'
            ? {
                ...current,
                canCheckAgain: true,
                message: purchase.signal.aborted
                  ? t(
                      "Your subscription isn't active yet. If you've completed payment, please wait a moment and check again.",
                    )
                  : failure.message,
              }
            : current,
        );
      } finally {
        clearTimeout(deadline);
      }
    };
    // 【補足】サインイン本体。signIn() の第 1 引数のコールバックは、デバイスコード取得直後に呼ばれ、
    // 認可 URL を UI に渡して（setDeviceAuth）ブラウザを開く。ブラウザ起動失敗は無視する（URL は画面に表示済み）。
    // signIn() はユーザーが承認するまで内部でポーリングし、完了するとユーザー情報を返す。
    const run = async () => {
      plansUrl.current = getQwenSubscriptionPlansUrl('cli');
      const activeSession = new QwenSubscriptionSession();
      session.current = activeSession;
      const info = await activeSession.signIn((device) => {
        signal.throwIfAborted();
        const url = subscriptionAuthorizationUrl(device);
        authorizationUrl.current = url;
        setDeviceAuth({ ...device, verification_uri_complete: url });
        if (!suppressBrowserLaunch) {
          void openBrowserSecurely(url).catch(() => undefined);
        }
      }, signal);
      const next = applyInfo(info);
      if (next.status !== 'purchase-required') return;
      await startPurchase.current();
    };
    // 【補足】`void` は Promise を意図的に待たないことを示す（lint の floating promise 警告対策）。
    // 中断による例外は無視し、それ以外は authenticationError() で画面用のエラー状態にする。
    void run().catch((error: unknown) => {
      rememberRetry(error);
      if (!signal.aborted) setState(authenticationError(error));
    });
    return () => {
      controller.abort();
      if (lifetime.current === controller) lifetime.current = null;
    };
  }, [suppressBrowserLaunch, attempt]);

  // 【補足】「別のアカウントを使う」。purchase-required 状態でのみ有効。
  // 1. 現在の試行を中断して画面を waiting に戻す。
  // 2. ローカルの認証情報をサインアウト（削除・トークン失効）する。
  // 3. 待機中に別の試行が始まっていなければ（lifetime.current !== owner で判定）、attempt を +1 して
  //    useEffect に新しいサインインを開始させる。サインアウト失敗時は cleanup 段階のエラーを表示する。
  const switchAccount = async () => {
    const owner = lifetime.current;
    const activeSession = session.current;
    if (
      stateRef.current.status !== 'purchase-required' ||
      !owner ||
      owner.signal.aborted ||
      !activeSession
    )
      return;
    owner.abort();
    setDeviceAuth(undefined);
    setEmail('');
    setChecking(false);
    setState({ status: 'waiting' });
    try {
      await activeSession.signOut();
      if (lifetime.current !== owner) return;
      retryAt.current = 0;
      setAttempt((value) => (value === null ? null : value + 1));
    } catch (error) {
      if (lifetime.current === owner)
        setState(authenticationError(subscriptionError(error, 'cleanup')));
    }
  };

  // 【補足】「再確認」ボタン。会員状態をもう一度照会する。
  // 実行条件: 多重実行中でない、Retry-After の待機時間外、セッションと有効な signal があり、
  // 状態が query-error か、canCheckAgain 付きの purchase-required であること。
  // 結果:
  // - query-error からの再確認: 結果をそのまま反映し、未購入なら購入待ちポーリングを再開する。
  // - purchase-required からの再確認: まだ未購入なら「有料プランが見つからない」旨のメッセージを付けて表示。
  // - 失敗時: 再ログインが必要なエラーか query-error 中ならエラー状態に、それ以外は現状態にメッセージだけ付ける。
  // finally では、試行が変わっていない場合のみ busy / checking を戻す（新しい試行の状態を壊さないため）。
  const checkAgain = () => {
    const current = stateRef.current;
    const signal = lifetime.current?.signal;
    if (
      busy.current ||
      Date.now() < retryAt.current ||
      !session.current ||
      !signal ||
      signal.aborted ||
      !(
        current.status === 'query-error' ||
        (current.status === 'purchase-required' && current.canCheckAgain)
      )
    )
      return;
    busy.current = true;
    setChecking(true);
    void session.current
      .getUserInfo(signal)
      .then((info) => {
        signal.throwIfAborted();
        if (!info) throw new SubscriptionOAuthError('session_changed');
        const next = membershipState(info);
        confirmedPaidOwner.current = next.status === 'ready' ? signal : null;
        setEmail(info.email);
        if (current.status === 'query-error') {
          setState(next);
          if (next.status === 'purchase-required') void startPurchase.current();
          return;
        }
        setState(
          next.status === 'purchase-required'
            ? {
                ...next,
                canCheckAgain: true,
                message: t(
                  "No active Plus or Pro subscription was found for this account. If you've already subscribed, make sure you used the same Qwen account.",
                ),
              }
            : next,
        );
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        rememberRetry(error);
        const failure = authenticationError(error);
        setState(
          failure.status === 'error' || current.status === 'query-error'
            ? failure
            : { ...current, message: failure.message },
        );
      })
      .finally(() => {
        if (lifetime.current?.signal !== signal) return;
        busy.current = false;
        if (!signal.aborted) setChecking(false);
      });
  };

  // 【補足】有効化（onActivate の呼び出し）。ready 状態から自動で 1 回、エラー時は Retry ボタンから呼ばれる。
  // ガード条件: onActivate があり、現在の試行が生きていて、同じ試行で実行中でなく、Retry-After 待機外で、
  // 状態が ready かつ有料会員を確認した試行と一致すること。
  // 失敗時の分類:
  // - セッション無効系（session_changed / invalid_token / 401 / リフレッシュ失敗）→ error 状態（再ログインが必要）
  // - モデル選択エラー（SubscriptionModelSelectionError）→ modelSelectionRequired を立てる（SubscriptionDialog.tsx は
  //   Retry の代わりに「Esc で戻る」を表示し、戻ると onModelSelectionRequired が呼ばれる）
  // - それ以外 → connectionError にメッセージを入れ、Retry を表示
  // useCallback の依存配列が [] なので関数は不変。可変な値はすべて ref 経由で参照している。
  const connect = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (
      !activate.current ||
      !signal ||
      signal.aborted ||
      activationOwner.current === signal ||
      Date.now() < retryAt.current ||
      stateRef.current.status !== 'ready' ||
      confirmedPaidOwner.current !== signal
    )
      return;
    activationOwner.current = signal;
    busy.current = true;
    setConnecting(true);
    setConnectionError(undefined);
    try {
      await activate.current(signal, authorizationUrl.current);
    } catch (error) {
      if (!signal.aborted && lifetime.current?.signal === signal) {
        rememberRetry(error);
        if (
          error instanceof SubscriptionOAuthError &&
          (error.code === 'session_changed' ||
            error.code === 'invalid_token' ||
            error.status === 401 ||
            (error.stage === 'refresh' && error.code === 'invalid_grant'))
        ) {
          confirmedPaidOwner.current = null;
          setState({
            status: 'error',
            message: subscriptionErrorMessage(error),
          });
          return;
        }
        setModelSelectionRequired(
          error instanceof SubscriptionModelSelectionError,
        );
        setConnectionError(
          error instanceof SubscriptionModelSelectionError
            ? error.message
            : error instanceof SubscriptionOAuthError
              ? subscriptionErrorMessage(error)
              : error instanceof Error &&
                  error.message.includes(SUBSCRIPTION_MODELS_UNAVAILABLE)
                ? SUBSCRIPTION_MODELS_UNAVAILABLE
                : error instanceof Error
                  ? error.message
                  : '',
        );
      }
    } finally {
      if (activationOwner.current === signal) {
        activationOwner.current = null;
        busy.current = false;
      }
      if (!signal.aborted && lifetime.current?.signal === signal)
        setConnecting(false);
    }
  }, []);

  // 【補足】ready 状態になったら自動で connect() を呼ぶ。automaticAttempt で同一試行につき 1 回に限定する
  // （失敗後に state が変わっても自動で再実行しない。再試行はユーザーの Retry 操作に任せる）。
  const canActivate = Boolean(onActivate);
  useEffect(() => {
    const signal = lifetime.current?.signal;
    if (
      state.status !== 'ready' ||
      !canActivate ||
      !signal ||
      signal.aborted ||
      confirmedPaidOwner.current !== signal ||
      automaticAttempt.current === signal
    )
      return;
    automaticAttempt.current = signal;
    void connect();
  }, [state, canActivate, connect]);

  // 【補足】UI 向けの公開 API。
  // - openPlans: プラン購入ページをブラウザで開く（処理中・中断後は何もしない）。
  // - cancel: 試行全体を中断し、attempt を null にして以後サインインを再開しないようにする。
  return {
    state,
    email,
    deviceAuth,
    checking,
    connecting,
    connectionError,
    modelSelectionRequired,
    connect,
    canCheckAgain:
      state.status === 'purchase-required' && !!state.canCheckAgain,
    openPlans: () => {
      if (
        plansUrl.current &&
        !busy.current &&
        !lifetime.current?.signal.aborted
      ) {
        void openBrowserSecurely(plansUrl.current).catch(() => undefined);
      }
    },
    checkAgain,
    switchAccount,
    cancel: () => {
      lifetime.current?.abort();
      lifetime.current = null;
      setAttempt(null);
    },
  };
}

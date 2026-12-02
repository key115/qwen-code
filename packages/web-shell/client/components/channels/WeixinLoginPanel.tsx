/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル編集ダイアログ（./ChannelEditorDialog.tsx）内に表示される
// WeChat（微信）QR ログインパネル。デーモン上の WeChat 資格情報（プロセス全体で 1 つ）の状態表示・
// ログイン（QR 表示 → スキャン待ちのポーリング）・再ログイン・ログアウトを行う。
// - API 呼び出しは props の api（WeixinLoginApi）経由。実体は ./weixin-auth-api.ts の関数群を
//   ./ChannelsManagerPage.tsx が束ねて渡す。テストではモックを注入する（WeixinLoginPanel.test.tsx）。
// - 非同期処理の要点: アンマウント後の setState 防止（mountedRef）、古い読み取りの上書き防止（世代番号）、
//   放棄されたフローのキャンセル（デーモン側のフロー数上限を食い潰さないため）。
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonWeixinAccountStatus,
  DaemonWeixinLoginFlow,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { extractErrorDetail } from '../../utils/errorDetail';
import { formatDateTime } from '../../utils/formatDateTime';
import { isSafeHref } from '../messages/Markdown';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import styles from './ChannelEditorDialog.module.css';

/** Injected so the editor stays testable without a workspace provider. （ワークスペースプロバイダー無しでもエディターをテストできるよう、外から注入する） */
// 【補足】status: アカウント状態取得 / start: フロー開始（QR 発行）/ poll: フロー状態取得 /
// cancel: フロー破棄 / revoke: ログアウト。undefined は「デーモンが未対応（404）」を意味する。
export interface WeixinLoginApi {
  status: () => Promise<DaemonWeixinAccountStatus | undefined>;
  start: () => Promise<DaemonWeixinLoginFlow | undefined>;
  poll: (id: string) => Promise<DaemonWeixinLoginFlow | undefined>;
  cancel: (id: string) => Promise<void>;
  revoke: () => Promise<void>;
}

/** Pinned against the daemon's abandonment bound by `weixin-auth.test.ts`. （`weixin-auth.test.ts` でデーモンの放棄判定の上限に対して固定されている） */
const POLL_INTERVAL_MS = 1500;

// 【補足】フローの終端状態（ready=ログイン完了 / expired=期限切れ / error=失敗）か。終端ならポーリングを止める。
// waiting（スキャン待ち）と scanned（スキャン済み・確認待ち）は非終端。
function isTerminal(status: DaemonWeixinLoginFlow['status']): boolean {
  return status === 'ready' || status === 'expired' || status === 'error';
}

// 【補足】フロー状態 → i18n キーの対応表。`DaemonWeixinLoginFlow['status']` はインデックスアクセス型で、
// status プロパティの型（文字列リテラルのユニオン）を取り出す。Record にすることで全状態の網羅をコンパイラが保証する。
const STATUS_KEYS: Record<DaemonWeixinLoginFlow['status'], string> = {
  waiting: 'channels.weixin.waiting',
  scanned: 'channels.weixin.scanned',
  ready: 'channels.weixin.ready',
  expired: 'channels.weixin.expired',
  error: 'channels.weixin.error',
};

// 【補足】React の関数コンポーネント。useState は再描画を伴う状態、useRef は再描画を伴わない可変の箱
// （Java のフィールドに近い）。useEffect は描画後の副作用で、返した関数がクリーンアップ（アンマウント時等）になる。
export function WeixinLoginPanel({ api }: { api: WeixinLoginApi }) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const [account, setAccount] = useState<DaemonWeixinAccountStatus>();
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [flow, setFlow] = useState<DaemonWeixinLoginFlow>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The panel unmounts when the editor closes; a poll in flight must not set
  // state on a dead component, and must not keep the interval alive.
  // エディターを閉じるとパネルはアンマウントされる。実行中のポーリングが破棄済みコンポーネントの状態を
  // 更新してはならず、タイマーを生かし続けてもいけない。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // The poll timer must not depend on the api object's identity: the host
  // rebuilds it on re-render, and an effect keyed on it would clear and
  // restart the timer every time, so the poll could never fire.
  // ポーリングのタイマーは api オブジェクトの同一性（参照）に依存してはならない: ホスト側は再描画のたびに
  // api を作り直すため、それをキーにした effect は毎回タイマーを消して張り直し、ポーリングが一度も発火しなくなる。
  // 【補足】そこで最新の api を ref に保持し、effect 内では apiRef.current を参照する（React の定番パターン）。
  const apiRef = useRef(api);
  apiRef.current = api;
  // The daemon keeps a flow alive on its own: it holds a slot and polls the
  // upstream whether or not this panel is on screen. Closing the editor must
  // therefore drop the flow explicitly, or four abandoned attempts exhaust the
  // cap and real logins get 429 until those flows time out.
  // デーモンはフローを独自に生かし続ける: このパネルが表示されているかに関係なく、枠（slot）を 1 つ占有して
  // 上流をポーリングする。したがってエディターを閉じるときはフローを明示的に破棄しなければならない。さもないと
  // 放棄された試行 4 回で上限に達し、それらがタイムアウトするまで本物のログインが 429 を受ける。
  // 【補足】liveFlowRef には「現在進行中（非終端）のフロー ID」を毎描画で入れ直し、下のアンマウント時
  // クリーンアップ（依存配列 [] の effect が返す関数）でそれをキャンセルする。
  const liveFlowRef = useRef<string | undefined>(undefined);
  liveFlowRef.current = flow && !isTerminal(flow.status) ? flow.id : undefined;
  useEffect(
    () => () => {
      const id = liveFlowRef.current;
      // Nobody is left to show a failure to; the flow expires on its own.
      // 失敗を見せる相手はもういない。フローはいずれ自然に期限切れになるので、エラーは握りつぶす。
      if (id) void apiRef.current.cancel(id).catch(() => undefined);
    },
    [],
  );

  // Account reads race each other: the `ready` poll fires one without awaiting
  // it, so a GET that read the credential before a logout can resolve after
  // the logout's own refresh and paint "Logged in" over a revoked account.
  // Only the newest read may write.
  // アカウント状態の読み取り同士は競合する: `ready` を受けたポーリングは読み取りを await せずに発火するので、
  // ログアウト前に資格情報を読んだ GET が、ログアウト側の再読込より後に完了し、取り消し済みアカウントの上に
  // 「ログイン済み」を描いてしまうことがある。最新の読み取りだけが書き込んでよい。
  // 【補足】世代番号（generation）方式: 呼び出しごとに accountReadRef を 1 増やし、応答時に自分の番号が
  // まだ最新かを確認する。古い応答は結果を捨てる。
  const accountReadRef = useRef(0);
  const reloadAccount = useCallback(async () => {
    const generation = ++accountReadRef.current;
    try {
      const status = await apiRef.current.status();
      if (!mountedRef.current || generation !== accountReadRef.current) return;
      // A daemon that has disposed these routes still answers the status read
      // (it has no `allowed` guard) but reports `enabled: false`. Offering a
      // login there could only 404, so it reads the same as no support at all.
      // これらのルートを破棄したデーモンでも状態取得には応答する（`allowed` ガードが無いため）が、
      // `enabled: false` を返す。そこでログインを提示しても 404 になるだけなので、未対応と同じ扱いにする。
      setUnsupported(status === undefined || status.enabled === false);
      setAccount(status);
    } catch (failure) {
      if (mountedRef.current && generation === accountReadRef.current) {
        setError(extractErrorDetail(failure));
      }
    } finally {
      if (mountedRef.current && generation === accountReadRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // 【補足】初回マウント時にアカウント状態を読み込む。`void` は Promise を意図的に待たないことを示す
  // （floating promise の lint 対策）。
  useEffect(() => {
    void reloadAccount();
  }, [reloadAccount]);

  // 【補足】ポーリングの本体。flow.id が変わったとき（新しいフロー開始時）だけ effect が張り直される。
  // 1. POLL_INTERVAL_MS 後に poll() → 結果に応じて状態更新
  // 2. 非終端なら tick() で次の 1 回を予約（setInterval ではなく自己再スケジュール。応答が遅くても重ならない）
  // 3. 終端（ready/expired/error）か 404（フロー消滅）で停止
  // クリーンアップでは ignore フラグを立てて遅れて届いた応答を無視し、予約済みタイマーを解除する。
  const flowId = flow?.id;
  useEffect(() => {
    if (!flowId) return;
    let ignore = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Self-rescheduling, and keyed on the flow id only. A one-shot timer keyed
    // on the status would stop after the first poll whenever the daemon
    // reports the same status twice — which is the normal case while the
    // operator has not scanned yet.
    // 自己再スケジュール方式で、キーはフロー ID のみ。状態をキーにした一回限りのタイマーだと、デーモンが同じ状態を
    // 2 回続けて返したとき（操作者がまだスキャンしていない間はそれが普通）に最初のポーリングで止まってしまう。
    const tick = () => {
      timer = setTimeout(() => {
        void apiRef.current
          .poll(flowId)
          .then((next) => {
            if (ignore || !mountedRef.current) return;
            // A 404 means the daemon dropped the flow (cancel, revoke, restart).
            // 404 はデーモンがフローを破棄したことを意味する（キャンセル・取り消し・再起動）。
            if (!next) {
              setFlow(undefined);
              // The alert names a flow that no longer exists; leaving it up
              // would contradict the healthy account view underneath it.
              // そのアラートはもう存在しないフローについてのもので、残すとその下の正常なアカウント表示と矛盾する。
              setError(undefined);
              void reloadAccount();
              return;
            }
            setFlow(next);
            setError(undefined);
            if (isTerminal(next.status)) {
              if (next.status === 'ready') void reloadAccount();
              return;
            }
            tick();
          })
          .catch((failure: unknown) => {
            if (ignore || !mountedRef.current) return;
            setError(extractErrorDetail(failure));
            // Keep trying: a transient failure must not strand the panel. The
            // flow is still non-terminal, so no refresh button is rendered,
            // and stopping here would leave the operator no way to retry.
            // The daemon drops finished flows, so this ends in a 404 above.
            // 試行を続ける: 一時的な失敗でパネルを立ち往生させてはならない。フローはまだ非終端なので再読込ボタンは
            // 描画されておらず、ここで止めると操作者に再試行の手段が無くなる。デーモンは終了したフローを破棄するので、
            // いずれ上の 404 分岐で終わる。
            tick();
          });
      }, POLL_INTERVAL_MS);
    };
    tick();
    return () => {
      ignore = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [flowId, reloadAccount]);

  const startLogin = useCallback(async () => {
    // Retrying from the re-mint window replaces a flow that is still live. The
    // daemon keeps polling the one it replaces, so drop it explicitly.
    // 再発行（re-mint）中の画面から再試行すると、まだ生きているフローを置き換えることになる。デーモンは
    // 置き換えられた側もポーリングし続けるので、明示的に破棄する。
    // 【補足】新しいフローの開始に成功してから古いフローをキャンセルする順序になっている。
    const previous = liveFlowRef.current;
    setBusy(true);
    setError(undefined);
    try {
      const next = await apiRef.current.start();
      if (!mountedRef.current) {
        // The flow was created after the panel went away, so the unmount
        // cleanup never saw its id and it would poll the upstream for its whole
        // deadline with nobody watching — the same leak, in the window a user
        // hits by clicking login and immediately closing the dialog.
        // パネルが消えた後にフローが作られたので、アンマウント時のクリーンアップはその ID を知らず、誰も見ていないのに
        // 期限いっぱい上流をポーリングし続けてしまう — ログインを押してすぐダイアログを閉じた場合に起きる、同じリーク。
        if (next && !isTerminal(next.status)) {
          void apiRef.current.cancel(next.id).catch(() => undefined);
        }
        return;
      }
      // 【補足】start が 404（undefined）ならデーモンが未対応とみなす。
      if (!next) {
        setUnsupported(true);
        return;
      }
      setFlow(next);
      if (previous) {
        void apiRef.current.cancel(previous).catch(() => undefined);
      }
    } catch (failure) {
      if (mountedRef.current) setError(extractErrorDetail(failure));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  // 【補足】ログアウト: revoke でデーモン上の資格情報を削除し、表示を「未ログイン」にしてから再読込する。
  const logout = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    try {
      await apiRef.current.revoke();
      if (!mountedRef.current) return;
      setFlow(undefined);
      // The credential is gone as of the 204. Paint that known state before
      // re-reading, so a failed refresh cannot leave "Logged in" on screen
      // over an account that no longer exists.
      // 204 が返った時点で資格情報は消えている。再読込の前にその既知の状態を描いておくことで、再読込が失敗しても
      // 存在しないアカウントの上に「ログイン済み」が残らないようにする。
      setAccount({ enabled: true, configured: false });
      await reloadAccount();
    } catch (failure) {
      if (mountedRef.current) setError(extractErrorDetail(failure));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [reloadAccount]);

  // 【補足】描画の分岐: 読み込み中 → スピナー、未対応 → 案内、それ以外 → 本体パネル。
  if (loading) {
    return (
      <div role="status" aria-label={t('channels.weixin.title')}>
        <Spinner />
      </div>
    );
  }

  if (unsupported) {
    return (
      <Alert>
        <AlertDescription>{t('channels.weixin.unsupported')}</AlertDescription>
      </Alert>
    );
  }

  // 【補足】デーモンから来た URL は isSafeHref（../messages/Markdown.tsx）で検証し、javascript: 等の
  // 危険なスキームを弾いてからリンクに使う（XSS 対策）。
  const safeQrUrl =
    flow?.qrcodeUrl && isSafeHref(flow.qrcodeUrl) ? flow.qrcodeUrl : undefined;
  const live = flow !== undefined && !isTerminal(flow.status);
  // "Non-terminal" is not "scannable": after an expiry the daemon publishes a
  // QR-less view while it mints the replacement. Showing the scan prompt there
  // would ask the operator to scan nothing, with no control to act on.
  // 「非終端」は「スキャン可能」とは限らない: 期限切れの後、デーモンは代わりの QR を発行する間 QR 無しの状態を
  // 公開する。そこでスキャン案内を出すと、何も無いものをスキャンさせることになり、操作できるボタンも無い。
  const showQr = live && Boolean(flow?.qrText || safeQrUrl);
  const preparing = live && !showQr;
  // A credential the daemon could not write is a local fault, so it gets its
  // own copy rather than the generic upstream-failure wording. It still offers
  // the primary action: the flow is terminal and occupies no slot, so a retry
  // after the operator fixes the directory costs nothing.
  // デーモンが資格情報を書き込めなかったのはローカル側の障害なので、汎用的な「上流の失敗」文言ではなく専用の文言を出す。
  // それでも主ボタンは出す: フローは終端で枠を占有しないため、操作者がディレクトリを直した後の再試行にコストは無い。
  // 【補足】needsRetry は「期限切れ／エラーで再試行ボタンを出すべきか」（資格情報書き込み失敗は除く）。
  const credentialsFailure = flow?.errorCode === 'credentials_error';
  const needsRetry =
    flow !== undefined &&
    !credentialsFailure &&
    (flow.status === 'expired' || flow.status === 'error');

  // 【補足】以下の JSX の構成: 状態行（ログイン済みかとユーザー ID・保存日時）→ 説明 → エラー → フロー状態 →
  // QR（テキスト版を優先し、無ければ URL リンク）→ 再起動の案内 → 操作ボタン。
  // 操作ボタンの主ボタンは「QR 表示中は無し / 再試行が必要 or 準備中なら更新 / ログイン済みなら再ログイン /
  // それ以外はログイン」。
  // （下の JSX コメントの訳）ログアウトボタンは意図的に再試行用の三項演算子の外に置いている: 再ログインが期限切れや
  // エラーで終わっても、まだインストールされている資格情報を取り消せる唯一のボタンを消してはならないため。
  return (
    <div className={styles.weixinPanel} data-testid="weixin-login-panel">
      <div className={styles.weixinStatusRow}>
        <span className={styles.weixinStatusLabel}>
          {t(
            account?.configured
              ? 'channels.weixin.loggedIn'
              : 'channels.weixin.loggedOut',
          )}
        </span>
        {account?.configured && account.userId ? (
          <span className={styles.weixinStatusMeta}>
            {t('channels.weixin.userId', { id: account.userId })}
          </span>
        ) : null}
        {account?.configured && account.savedAt ? (
          <span className={styles.weixinStatusMeta}>
            {t('channels.weixin.savedAt', {
              time: formatDateTime(account.savedAt),
            })}
          </span>
        ) : null}
      </div>

      <p className={styles.weixinHint}>{t('channels.weixin.description')}</p>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {flow ? (
        <p role="status" className={styles.weixinHint}>
          {t(
            credentialsFailure
              ? 'channels.weixin.credentialsError'
              : preparing
                ? 'channels.weixin.preparing'
                : STATUS_KEYS[flow.status],
          )}
        </p>
      ) : null}

      {showQr && flow?.qrText ? (
        <pre
          // CJK font fallback gives block glyphs a different width than spaces.
          // CJK フォントへのフォールバックではブロック文字の幅が空白と異なってしまう（QR が崩れる）ため lang="en" を指定する。
          lang="en"
          // A bare <pre> maps to the generic role, whose accessible name is
          // prohibited — without role="img" the label is dropped and a screen
          // reader reads out every block glyph instead.
          // 素の <pre> は generic ロールに対応し、アクセシブルネームが禁止されている — role="img" が無いと
          // ラベルが捨てられ、スクリーンリーダーがブロック文字を 1 つずつ読み上げてしまう。
          role="img"
          aria-label={t('channels.weixin.qrAlt')}
          className="w-fit overflow-hidden rounded-lg bg-white p-3 font-mono text-[7px] leading-[7px] tracking-normal text-black select-none"
        >
          {flow.qrText}
        </pre>
      ) : null}

      {showQr && !flow?.qrText && safeQrUrl ? (
        // The encoder can fail on an over-capacity URL; the raw link still
        // completes the login. This is exactly the branch a pathological
        // upstream value lands in, so it is gated like every other
        // daemon-supplied URL in this client.
        // 容量超過の URL ではエンコーダー（QR テキスト生成）が失敗しうるが、生のリンクでもログインは完了できる。
        // 異常な上流の値が流れ着くのはまさにこの分岐なので、このクライアントの他のデーモン由来 URL と同様に検証を通す。
        <a
          href={safeQrUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.weixinLink}
          onClick={(click) => openExternalLink(click, safeQrUrl)}
        >
          {t('channels.weixin.openUrl')}
        </a>
      ) : null}

      {account?.configured ? (
        <p className={styles.weixinHint}>{t('channels.weixin.restartHint')}</p>
      ) : null}

      <div className={styles.weixinActions}>
        {showQr ? null : needsRetry || preparing ? (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void startLogin()}
          >
            {busy ? <Spinner /> : null}
            {t('channels.weixin.refresh')}
          </Button>
        ) : account?.configured ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void startLogin()}
          >
            {busy ? <Spinner /> : null}
            {t('channels.weixin.relogin')}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void startLogin()}
          >
            {busy ? <Spinner /> : null}
            {t('channels.weixin.login')}
          </Button>
        )}
        {/* Outside the retry ternary on purpose: a relogin that ends in
            expiry or error must not take away the only control that can
            revoke a credential that is still installed. */}
        {account?.configured ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void logout()}
          >
            {t('channels.weixin.logout')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

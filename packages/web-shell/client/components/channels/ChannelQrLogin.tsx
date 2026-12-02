/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（外部チャットサービス連携）の QR コードログイン（バインド）パネル。
// - 「Scan」押下でデーモンに QR ログインセッションを作らせ、表示した QR をユーザーがスマホで読み取ると
//   チャネルが外部アカウントに紐付く（コメントにある Tencent から、WeChat 系チャネル向けと思われる【推測】）。
// - 親: ChannelEditorDialog.tsx（descriptor.supportsQrLogin のチャネルで表示）。
// - actions（start/state/cancel/release）は daemon/workspace/hooks/useDaemonChannels.ts の qrLogin で作られ、
//   デーモンの QR ログイン API を呼ぶ。
// - 状態遷移: pending（QR 表示・2 秒ごとにポーリング）→ succeeded / failed / expired / cancelled。
// - 重要: デーモン側のログインセッションはワークスペースあたり 4 枠しかないため、放棄されたログインを
//   アンマウント時・pagehide 時に確実に解放する仕組みが中心的な設計になっている。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  QrCodeIcon,
  RefreshCwIcon,
} from 'lucide-react';
import type { DaemonChannelQrLoginView } from '@qwen-code/sdk/daemon';
import type { DaemonChannelQrLoginHandlers } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import styles from './ChannelQrLogin.module.css';

/** How often the panel asks the daemon for the session state. （パネルがデーモンにセッション状態を問い合わせる間隔） */
const POLL_INTERVAL_MS = 2_000;

export interface ChannelQrLoginProps {
  channelName: string;
  actions: DaemonChannelQrLoginHandlers;
  /** Called once a bind succeeds so the editor can reload the channel. （バインド成功時に 1 回呼ばれ、エディタがチャネルを再読み込みできるようにする） */
  onBound: () => void;
}

// 【補足】デーモン API のエラーオブジェクトから `body.code`（機械可読なエラーコード）を安全に取り出す。
// `unknown` 型は Java の Object に近いが、型を絞り込む（typeof チェック等）まで中身に触れない。
function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const body = (error as { body?: unknown }).body;
  if (!body || typeof body !== 'object') return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function ChannelQrLogin({
  channelName,
  actions,
  onBound,
}: ChannelQrLoginProps) {
  const { t } = useI18n();
  const [view, setView] = useState<DaemonChannelQrLoginView | undefined>(
    undefined,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  // 【補足】useRef は再描画をまたいで値を保持する可変の箱（変更しても再描画されない）。
  // - mounted: マウント中か（非同期完了後の state 更新可否の判定）
  // - boundFor: onBound を既に呼んだ loginId（同じ成功で二重に呼ばないため）
  // - ownedLoginRef: このパネル自身が作成したログインの id（解放してよいのはこれだけ）
  const mounted = useRef(true);
  const boundFor = useRef<string | undefined>(undefined);
  const ownedLoginRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A different channel must not inherit the previous session's code.
  // 別のチャネルに切り替わったとき、前のセッションの QR コードを引き継いではならない。
  useEffect(() => {
    setView(undefined);
    setError(undefined);
    boundFor.current = undefined;
    ownedLoginRef.current = undefined;
  }, [channelName]);

  const loginId = view?.status === 'pending' ? view.loginId : undefined;

  // The daemon keeps a login alive on its own: it holds one of the workspace's
  // four slots and polls Tencent whether or not this panel is on screen.
  // Closing the editor must therefore drop the session explicitly, or four
  // abandoned attempts reject every real bind until those sessions time out.
  //
  // Only a login this panel CREATED is ours to drop. Without a client id on
  // these routes the daemon reattaches across tabs and browsers
  // (`undefined === undefined`) and hands back a peer's `loginId` with
  // `attached: true`; cancelling that would pull the code out from under
  // another operator. Ownership is recorded where the id is learned, not
  // derived from what is on screen.
  //
  // 日本語
  // デーモンはログインを自力で生かし続ける: ワークスペースの 4 枠のうち 1 つを占有し、このパネルが
  // 画面に出ているかどうかに関係なく Tencent をポーリングする。したがってエディタを閉じるときは
  // セッションを明示的に破棄しなければならない。さもないと放棄された 4 つの試行が、それらのセッションが
  // タイムアウトするまで、本当のバインドをすべて拒否してしまう。
  //
  // 破棄してよいのは、このパネルが「作成した」ログインだけ。これらのルートにクライアント id が無いと、
  // デーモンはタブやブラウザをまたいで再接続し（`undefined === undefined` が一致するため）、他者の
  // `loginId` を `attached: true` 付きで返してくる。それをキャンセルすると、別のオペレーターが使っている
  // QR コードを奪ってしまう。所有権は画面の表示内容から推測するのではなく、id を知った場所で記録する。
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const pendingLoginRef = useRef<string | undefined>(undefined);
  pendingLoginRef.current = loginId;
  // The refs keep the unmount-only cleanup off the render-time identities: an
  // effect keyed on `actions` or the id would also fire on every change and
  // cancel a login the operator is still waiting on. Both conditions matter —
  // still pending, so a finished bind is left alone, and created here, so a
  // peer's reattached login is left alone.
  //
  // 日本語
  // ref を使うことで、アンマウント時だけのクリーンアップを描画ごとの値の同一性から切り離している。
  // `actions` や id をキーにした effect だと、それらが変わるたびにも発火し、オペレーターがまだ待っている
  // ログインをキャンセルしてしまう。条件は両方とも必要: 「まだ pending」（完了したバインドには触れない）、
  // かつ「ここで作成した」（他者の再接続ログインには触れない）。
  // 【補足】依存配列 `[]` の useEffect の戻り値（クリーンアップ関数）はアンマウント時に 1 回だけ実行される。
  useEffect(
    () => () => {
      const id = pendingLoginRef.current;
      // Nobody is left to show a failure to; the session expires on its own.
      // 失敗を表示する相手はもういない。セッションはいずれ自然に期限切れになるので、エラーは無視する。
      if (id && id === ownedLoginRef.current) {
        void actionsRef.current.cancel(id).catch(() => undefined);
      }
    },
    [],
  );

  // A reload or tab close runs no React cleanup, so the unmount release above
  // never fires for the abandonment path operators use most. `pagehide` is the
  // last hook that does run, and the release is sent with `keepalive` so it
  // outlives the document. Same ownership condition as the unmount path.
  //
  // 日本語
  // リロードやタブを閉じる操作では React のクリーンアップが走らないため、上のアンマウント時の解放は、
  // オペレーターが最もよく使う「放棄」経路では発火しない。`pagehide` は最後に確実に走るフックであり、
  // 解放リクエストは `keepalive` 付きで送られるのでドキュメント破棄後も生き残る。所有権の条件は
  // アンマウント経路と同じ。
  // 【補足】keepalive の指定は actions.release 側（useDaemonChannels.ts → actions.channelQrLogin.release）にある。
  useEffect(() => {
    const release = (event: PageTransitionEvent) => {
      // A back/forward-cache freeze restores this panel with the code still on
      // screen, so releasing there would cancel a login the operator never
      // abandoned. Only a terminal departure releases it. Truthy, not
      // `!== false`: a plain `Event('pagehide')` carries no `persisted`.
      //
      // 日本語
      // バック/フォワードキャッシュ（bfcache）による凍結では、このパネルは QR コードを表示したまま
      // 復元されるので、そこで解放するとオペレーターが放棄していないログインをキャンセルしてしまう。
      // 解放するのは本当にページを離れる場合だけ。`!== false` ではなく真偽値判定にしているのは、
      // 素の `Event('pagehide')` には `persisted` が無い（undefined）ため。
      if (event.persisted) return;
      const id = pendingLoginRef.current;
      if (id && id === ownedLoginRef.current) {
        void actionsRef.current.release(id).catch(() => undefined);
      }
    };
    window.addEventListener('pagehide', release);
    return () => window.removeEventListener('pagehide', release);
  }, []);

  // 【補足】pending の間だけ 2 秒間隔でデーモンにログイン状態を問い合わせる（ポーリング）。
  // active フラグは、loginId 変更やアンマウント後に遅れて返ってきた応答を無視するためのもの。
  useEffect(() => {
    if (!loginId) return;
    let active = true;
    const timer = setInterval(() => {
      void actions.state(loginId).then(
        (next) => {
          if (active && mounted.current) setView(next);
        },
        (pollError: unknown) => {
          if (!active || !mounted.current) return;
          // Only a genuinely missing session is terminal. A transient failure
          // must not report 'expired' for a login the daemon still holds, or
          // one network blip would kill a live binding.
          //
          // 日本語
          // 終了状態として扱うのは、セッションが本当に存在しない場合だけ。一時的な失敗でデーモンがまだ
          // 保持しているログインを 'expired' と報告してはならない。さもないと一度のネットワーク瞬断で
          // 進行中のバインドが台無しになる。
          if (errorCode(pollError) === 'channel_qr_login_not_found') {
            setView((current) =>
              current ? { ...current, status: 'expired' } : current,
            );
            return;
          }
          setError(t('channels.qrLogin.error'));
        },
      );
    }, POLL_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [actions, loginId, t]);

  // 【補足】成功（succeeded）を検知したら、loginId ごとに 1 回だけ onBound を呼ぶ。
  useEffect(() => {
    if (view?.status !== 'succeeded') return;
    if (boundFor.current === view.loginId) return;
    boundFor.current = view.loginId;
    onBound();
  }, [onBound, view]);

  // 【補足】QR ログインの開始（または再生成）。手順: (1) 既存 pending があればキャンセル、
  // (2) start でログイン作成、(3) 自分が新規作成したもの（attached でない）なら所有権を記録、
  // (4) 既にアンマウント済みなら作成直後のログインを即キャンセル（リーク防止）。
  const start = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      // The daemon reattaches a pending login for the same channel and returns
      // the identical view, so asking again without cancelling would leave the
      // stale code and its original deadline on screen. Cancel first so a retry
      // really produces a new code, and so it does not consume a second slot.
      //
      // 日本語
      // デーモンは同じチャネルの pending ログインに再接続して同一のビューを返すので、キャンセルせずに
      // もう一度要求すると、古いコードと元の期限が画面に残ってしまう。先にキャンセルすることで、
      // 再試行で本当に新しいコードが発行され、2 つ目の枠を消費しないようにする。
      if (loginId) await actions.cancel(loginId);
      const result = await actions.start(channelName);
      // Ownership is learned here, where the daemon says whether it minted a
      // login or reattached a peer's — never inferred from what is on screen.
      // 所有権はここで判明する。デーモンが新規にログインを発行したのか、他者のものに再接続したのかを
      // 応答が教えてくれる場所であり、画面の表示内容から推測することは決してしない。
      const owned = !result.attached && result.status === 'pending';
      ownedLoginRef.current = owned ? result.loginId : undefined;
      if (mounted.current) {
        setView(result);
      } else if (owned) {
        // The login was created after the panel went away, so the unmount
        // cleanup never saw its id and it would hold a slot and poll Tencent
        // for its whole deadline with nobody watching — the same leak, in the
        // window a user hits by pressing Scan and immediately closing the
        // editor. Cancel is a no-op for a terminal entry, so this cannot undo
        // a bind the daemon already committed.
        //
        // 日本語
        // ログインはパネルが消えた後に作成されたため、アンマウント時のクリーンアップはその id を知らず、
        // 誰も見ていないのに期限まで枠を占有して Tencent をポーリングし続けてしまう。これは同じリークで、
        // ユーザーが Scan を押してすぐエディタを閉じたときの隙間で起きる。終了済みエントリに対する
        // キャンセルは何もしない（no-op）ので、デーモンが既に確定したバインドを取り消すことはない。
        void actions.cancel(result.loginId).catch(() => undefined);
      }
    } catch (startError) {
      if (mounted.current) {
        setError(
          startError instanceof Error
            ? startError.message
            : t('channels.qrLogin.error'),
        );
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [actions, busy, channelName, loginId, t]);

  // 【補足】ユーザーの Cancel ボタンによる明示的なキャンセル。結果のビュー（cancelled）をそのまま表示する。
  const cancel = useCallback(async () => {
    if (!loginId || busy) return;
    setBusy(true);
    try {
      const next = await actions.cancel(loginId);
      if (mounted.current) setView(next);
    } catch {
      if (mounted.current) setError(t('channels.qrLogin.error'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [actions, busy, loginId, t]);

  const status = view?.status;

  // 【補足】描画: ヘッダー（開始/再生成ボタン）、エラー、status ごとの表示（pending なら QR 画像
  // （data URL）とキャンセル、succeeded なら完了表示、failed / expired / cancelled なら通知）。

  return (
    <section className={styles.panel} aria-label={t('channels.qrLogin.title')}>
      <div className={styles.header}>
        <div>
          <h4 className={styles.title}>{t('channels.qrLogin.title')}</h4>
          <p className={styles.description}>
            {t('channels.qrLogin.description')}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant={status === 'pending' ? 'outline' : 'default'}
          disabled={busy}
          onClick={() => void start()}
        >
          {busy ? <Spinner /> : <QrCodeIcon />}
          {status === 'pending'
            ? t('channels.qrLogin.refresh')
            : t('channels.qrLogin.start')}
        </Button>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>{t('channels.qrLogin.error')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {status === 'pending' ? (
        <div className={styles.codeArea}>
          {view?.qrCodeDataUrl ? (
            <img
              className={styles.code}
              src={view.qrCodeDataUrl}
              alt={t('channels.qrLogin.imageAlt')}
              width={240}
              height={240}
            />
          ) : (
            <div className={styles.waiting}>
              <Spinner />
              {t('channels.qrLogin.waiting')}
            </div>
          )}
          <p className={styles.hint}>{t('channels.qrLogin.scanHint')}</p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void cancel()}
          >
            {t('channels.editor.cancel')}
          </Button>
        </div>
      ) : null}

      {status === 'succeeded' ? (
        <div role="status" className={styles.success}>
          <CheckIcon />
          {t('channels.qrLogin.bound')}
        </div>
      ) : null}

      {status === 'failed' ? (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>{t('channels.qrLogin.failed')}</AlertTitle>
          <AlertDescription>
            {view?.error ?? t('channels.qrLogin.error')}
          </AlertDescription>
        </Alert>
      ) : null}

      {status === 'expired' || status === 'cancelled' ? (
        <div className={styles.notice}>
          <RefreshCwIcon />
          {status === 'expired'
            ? t('channels.qrLogin.expired')
            : t('channels.qrLogin.cancelled')}
        </div>
      ) : null}
    </section>
  );
}

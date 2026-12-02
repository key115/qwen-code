// 【補足】このファイルの役割: Web Shell サイドバー下部の「アップデート」ボタン。
// - デーモン（daemon）の更新状態を定期ポーリング（通常 60 秒、処理中は 2 秒間隔）し、
//   新版が available かつ自動インストール可能なら prepareDaemonUpdate() で事前準備（ステージング）させる。
// - 準備完了（ready）でボタンを表示し、クリックで restartDaemonForUpdate() を呼んでデーモンを再起動、
//   バージョンが変わったのを確認したらページを再読み込みする。
// - 自動インストール不可の場合は手動手順（instructions）をポップオーバーで表示する。
// - 呼び出し元: packages/web-shell/client/components/sidebar/WebShellSidebar.tsx
//   （通常レイアウトでは直接描画、レール表示ではフッターのポップオーバー外にマウントし portalContainer へ描画）。
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DaemonClient, DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import { ArrowUpCircleIcon, LoaderCircleIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '../ui/popover';

// 【補足】Props:
// - client: DaemonClient から必要な 3 メソッドだけを取り出した型（Pick<T, K> は T から
//   指定キーのみを抜き出すユーティリティ型。テストで最小限のモックを渡しやすくなる）。
// - collapsed: サイドバーが折りたたまれているか（アイコンのみ表示）。
// - currentVersion: Web Shell 側が知っている現在のバージョン（状態未取得時の比較基準）。
// - onRestarted: 再起動完了時の処理。既定はページ再読み込み（reloadPage）。
interface UpdateControlProps {
  client: Pick<
    DaemonClient,
    'daemonUpdateStatus' | 'prepareDaemonUpdate' | 'restartDaemonForUpdate'
  >;
  collapsed: boolean;
  currentVersion: string;
  onError: (error: unknown, fallback: string) => void;
  onRestarted?: (url: string) => void;
  /** Keep background update/restart polling alive when the menu closes. （メニューが閉じても、裏での更新/再起動ポーリングを継続させるための描画先） */
  // 【補足】undefined ならその場に描画、要素ならそこへポータル描画、null（描画先がまだ無い）なら
  // 何も描画しないがコンポーネント自体はマウントされたままなのでポーリングは続く。
  portalContainer?: HTMLElement | null;
}

// 【補足】再起動前の URL に戻してからページを再読み込みし、新しいバージョンの Web Shell を取得する。
function reloadPage(url: string) {
  window.history.replaceState(window.history.state, '', url);
  window.location.reload();
}

// Backstop above the daemon's own staging ceilings. Those are larger than a
// single timeout constant suggests: a standalone archive download tries OSS
// and then GitHub sequentially with a five-minute budget *each*, and the
// checksum and signature fetches add up to two more minutes, so one restage
// can spend about twelve minutes downloading and verifying before activation;
// the managed npm child is capped at ten. A daemon that stays reachable but
// wedged in `restarting` — a hung activation or process replacement — must not
// leave the control disabled forever with no error, and the cap must stay far
// enough above that real chain that a slow but progressing update never
// reaches it.
//
// 日本語
// デーモン自身のステージング上限よりも上に置く最終防衛線（backstop）。デーモン側の上限は
// 単一のタイムアウト定数から想像されるより大きい: スタンドアロンのアーカイブダウンロードは
// OSS と GitHub を順に試し、それぞれに 5 分の予算がある。さらにチェックサムと署名の取得で
// 最大 2 分加わるため、1 回の再ステージングで有効化（activation）前にダウンロードと検証に
// 約 12 分かかり得る。npm で管理される子プロセスの場合は 10 分が上限。
// デーモンが応答はするが `restarting` で固まった場合（有効化やプロセス置き換えのハング）でも、
// エラーも出さずにボタンが永久に無効のままになってはならない。一方でこの上限は実際の処理連鎖より
// 十分大きく保ち、遅いが進行中の更新が誤ってこの上限に達しないようにする。
// 【補足】RESTART_ABSOLUTE_CAP_MS: 再起動クリックからの絶対上限（20 分）。
// RESTART_UNREACHABLE_CAP_MS: デーモンに連続して到達できない時間の上限（60 秒）。
// `60_000` の `_` は数値リテラルの桁区切り（Java の 60_000 と同じ）。
const RESTART_ABSOLUTE_CAP_MS = 20 * 60_000;
const RESTART_UNREACHABLE_CAP_MS = 60_000;

export function UpdateControl({
  client,
  collapsed,
  currentVersion,
  onError,
  onRestarted = reloadPage,
  portalContainer,
}: UpdateControlProps) {
  const { t } = useI18n();
  // 【補足】status: デーモンから取得した最新の更新状態（state: available/installing/ready/
  // restarting/error など）。restarting: 再起動要求中の情報（開始時刻・要求時点のバージョン・
  // 戻り先 URL）。null 以外の間は 2 秒間隔でポーリングし、完了/失敗/タイムアウトを判定する。
  const [status, setStatus] = useState<DaemonUpdateStatus | null>(null);
  const [restarting, setRestarting] = useState<{
    startedAt: number;
    version: string;
    url: string;
  } | null>(null);
  // Giving up must not take the entry with it. A wedged daemon keeps reporting
  // `restarting`, which the render gate below does not display, so without this
  // the user would get one error notification and then no update affordance at
  // all. The flag keeps a retryable entry on screen until the daemon offers a
  // displayable state again or the user clicks.
  //
  // 日本語
  // 諦めた（タイムアウト等）ときにボタンごと消してはならない。固まったデーモンは
  // `restarting` を報告し続けるが、下の描画条件ではその状態を表示しないため、このフラグが
  // 無いとユーザーにはエラー通知が 1 回出るだけで、以後アップデート操作の手段が無くなる。
  // このフラグにより、デーモンが表示可能な状態を再び返すかユーザーがクリックするまで、
  // 再試行できるボタンを画面に残す。
  const [gaveUp, setGaveUp] = useState(false);
  // 【補足】再起動の二重要求を防ぐ同期フラグ（state ではなく ref なので即時に反映される）。
  const restartRequested = useRef(false);
  // Polling starts when the click sets `restarting`, before the restart POST
  // resolves, so the first poll can still observe the pre-click state. Only
  // an acknowledged restart makes a settled state meaningful.
  // ポーリングはクリックで `restarting` がセットされた時点（再起動 POST の応答前）に
  // 始まるため、最初のポーリングはクリック前の状態を観測し得る。デーモンが再起動要求を
  // 受理（acknowledge）した後でなければ、「落ち着いた（settled）状態」に意味は無い。
  const restartAcknowledged = useRef(false);
  // 【補足】client が差し替わるたびに増える世代番号。古い client への restart() の結果を無視する。
  const clientGeneration = useRef(0);
  // 【補足】ポーリング effect の依存配列に onError 等を入れずに最新のコールバックを呼ぶため、
  // 毎レンダーで ref に最新値を保存する（依存が変わるたびにポーリングが再始動するのを避ける）。
  const callbacks = useRef({ onError, onRestarted, t });
  callbacks.current = { onError, onRestarted, t };

  // 【補足】接続先デーモン（client）が変わったら状態をすべて初期化する。
  // クリーンアップ関数で世代番号を進め、実行中の restart() の結果を無効化する。
  useEffect(() => {
    setStatus(null);
    setRestarting(null);
    setGaveUp(false);
    restartRequested.current = false;
    restartAcknowledged.current = false;
    return () => {
      clientGeneration.current += 1;
    };
  }, [client]);

  // 【補足】ポーリング本体。client または restarting が変わるたびに作り直される。
  // setInterval ではなく、1 回の check() が終わってから次の setTimeout を予約する方式なので、
  // 応答が遅くてもリクエストが重ならない。クリーンアップで cancelled を立て、タイマーを止める。
  // check() の判定順:
  //   1) 再起動中で、デーモンのバージョンが要求時と変わった → 完了として onRestarted
  //   2) 再起動中で state==='error' → 諦めてエラー通知（gaveUp=true）
  //   3) 再起動が受理済みで state が restarting 以外に落ち着いた → 新版に置き換わらなかったと判断し失敗
  //   4) 通常時に available かつ canInstall → prepareDaemonUpdate() で事前準備を依頼
  //   5) 例外時（デーモン到達不可）は到達不能の開始時刻を記録し、上限超過で諦める
  useEffect(() => {
    let cancelled = false;
    // 【補足】ReturnType<typeof setTimeout> はブラウザ（number）と Node（Timeout）の差を吸収する型指定。
    let timer: ReturnType<typeof setTimeout>;
    // The daemon answers while it re-resolves and stages the current latest,
    // which can outlast any fixed deadline measured from the click. Time how
    // long it has been unreachable instead — a daemon that died and never came
    // back is the failure this timeout exists to detect.
    // デーモンは最新版を再解決・ステージングしている間も応答するが、その処理はクリック時点
    // からの固定期限を超えることがある。そこで代わりに「到達できない状態が続いている時間」を
    // 計る。このタイムアウトが検出したいのは、落ちたまま戻ってこないデーモンである。
    let unreachableSince: number | undefined;
    const check = async () => {
      let delay = restarting !== null ? 2000 : 60_000;
      let failure: unknown;
      // Sample before the request, not after: this poll may have been started
      // while the restart was still unacknowledged and deliver its pre-restart
      // snapshot afterwards. Reading the ref after the await would treat that
      // stale snapshot as a daemon that settled after restarting.
      // リクエストの後ではなく前に値を読み取る。このポーリングは再起動が未受理の間に
      // 開始され、受理後に再起動前のスナップショットを返すことがある。await の後で ref を
      // 読むと、その古いスナップショットを「再起動後に落ち着いたデーモン」と誤認してしまう。
      const acknowledged = restartAcknowledged.current;
      try {
        let next = await client.daemonUpdateStatus();
        if (cancelled) return;
        unreachableSince = undefined;
        if (restarting !== null) {
          if (
            next.currentVersion &&
            next.currentVersion !== restarting.version
          ) {
            callbacks.current.onRestarted(restarting.url);
            return;
          }
          if (next.state === 'error') {
            restartRequested.current = false;
            setRestarting(null);
            setGaveUp(true);
            callbacks.current.onError(
              new Error(next.message),
              callbacks.current.t('update.failed'),
            );
            return;
          }
          if (acknowledged && next.state !== 'restarting') {
            // The daemon settled without changing version, so the process
            // replacement did not land on the new build. Nothing further will
            // arrive; waiting for a version change would hang the control.
            // デーモンがバージョンを変えないまま落ち着いた＝プロセス置き換えが新ビルドに
            // 至らなかった。これ以上何も届かないので、バージョン変化を待つとボタンが固まる。
            restartRequested.current = false;
            restartAcknowledged.current = false;
            // Publish the settled state: leaving the last `restarting` status
            // in place would hide the control entirely instead of handing the
            // user back whatever the daemon now offers.
            // 落ち着いた状態を反映する。最後の `restarting` 状態を残すと、デーモンが今
            // 提供している状態をユーザーに戻す代わりにボタン自体が消えてしまう。
            setStatus(next);
            setGaveUp(false);
            setRestarting(null);
            callbacks.current.onError(
              new Error(callbacks.current.t('update.failed')),
              callbacks.current.t('update.failed'),
            );
            return;
          }
        } else if (next.state === 'available' && next.canInstall) {
          next = await client.prepareDaemonUpdate();
          if (cancelled) return;
        }
        setStatus(next);
        if (next.state === 'installing' || restarting !== null) delay = 2000;
      } catch (error) {
        failure = error;
        // 【補足】`??=` は左辺が null/undefined のときだけ代入する（最初の失敗時刻を保持する）。
        unreachableSince ??= Date.now();
      }
      if (cancelled) return;
      if (
        restarting !== null &&
        ((unreachableSince !== undefined &&
          Date.now() - unreachableSince >= RESTART_UNREACHABLE_CAP_MS) ||
          Date.now() - restarting.startedAt >= RESTART_ABSOLUTE_CAP_MS)
      ) {
        restartRequested.current = false;
        setRestarting(null);
        // Keep a retryable entry: the daemon may still be reporting
        // `restarting`, which the render gate does not display on its own.
        // 再試行できるボタンを残す。デーモンはまだ `restarting` を報告しているかもしれず、
        // 描画条件はその状態だけではボタンを表示しないため。
        setGaveUp(true);
        callbacks.current.onError(
          failure ?? new Error(callbacks.current.t('update.failed')),
          callbacks.current.t('update.failed'),
        );
        return;
      }
      timer = setTimeout(() => void check(), delay);
    };
    void check();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, restarting]);

  // 【補足】ボタンクリック時の再起動要求。先に restarting をセットして 2 秒ポーリングを始め、
  // POST が成功したら restartAcknowledged を立てる。POST 自体が失敗したら即座にエラー通知。
  // await 後に client が差し替わっていれば（世代番号不一致）結果を無視する。
  const restart = async () => {
    if (restartRequested.current) return;
    restartRequested.current = true;
    restartAcknowledged.current = false;
    setGaveUp(false);
    const generation = clientGeneration.current;
    setRestarting({
      startedAt: Date.now(),
      version: status?.currentVersion || currentVersion,
      url: window.location.href,
    });
    try {
      await client.restartDaemonForUpdate();
      if (generation !== clientGeneration.current) return;
      restartAcknowledged.current = true;
    } catch (error) {
      if (generation !== clientGeneration.current) return;
      restartRequested.current = false;
      setRestarting(null);
      onError(error, t('update.failed'));
    }
  };

  // 【補足】新版はあるが自動インストールできない（canInstall=false）場合の手動手順。
  // 表示条件: ready / 再起動中 / 手動手順あり / 諦め後（gaveUp）のいずれか。どれでもなければ非表示。
  const manualInstructions =
    restarting === null &&
    status?.state === 'available' &&
    !status.canInstall &&
    status.instructions?.length
      ? status.instructions
      : undefined;
  if (
    status?.state !== 'ready' &&
    restarting === null &&
    !manualInstructions &&
    !gaveUp
  )
    return null;
  const label = t(restarting !== null ? 'update.restarting' : 'update.button');
  const Icon = restarting !== null ? LoaderCircleIcon : ArrowUpCircleIcon;
  const title =
    restarting !== null
      ? label
      : t(manualInstructions ? 'update.manualTitle' : 'update.readyTitle', {
          version: status?.latestVersion || '',
        });
  const button = (
    <Button
      type="button"
      variant="secondary"
      className={collapsed ? 'size-8 p-0' : 'h-6 gap-1 px-2 text-xs'}
      title={title}
      aria-label={label}
      disabled={restarting !== null}
      data-web-shell-update
      onClick={manualInstructions ? undefined : () => void restart()}
    >
      <Icon
        size={14}
        strokeWidth={1.5}
        className={restarting !== null ? 'animate-spin' : undefined}
        aria-hidden="true"
      />
      {!collapsed && label}
    </Button>
  );
  // 【補足】手動手順がある場合はボタンをポップオーバーのトリガーにし（クリックで再起動はしない）、
  // 手順をコードブロックで見せる。最後に portalContainer の有無で描画先を切り替える。
  const control = manualInstructions ? (
    <Popover>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="w-80"
        data-web-shell-update-manual
      >
        <PopoverTitle>{title}</PopoverTitle>
        <PopoverDescription>{t('update.manualHint')}</PopoverDescription>
        <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
          {manualInstructions.join('\n')}
        </pre>
      </PopoverContent>
    </Popover>
  ) : (
    button
  );
  return portalContainer === undefined
    ? control
    : portalContainer
      ? createPortal(control, portalContainer)
      : null;
}

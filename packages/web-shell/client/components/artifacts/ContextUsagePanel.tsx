import { useEffect, useRef, useState } from 'react';
import { RefreshCwIcon } from 'lucide-react';
import type {
  DaemonContextMemoryDetail,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { isTransientSessionReadError } from '../../utils/sessionErrors';
import { ContextUsageMessage } from '../messages/ContextUsageMessage';
import { Button } from '../ui/button';
import { ContextCompressionFeedback } from '../ContextCompressionFeedback';
import type { ContextUsageControls } from '../../hooks/useContextUsageControls';
import styles from './ContextUsagePanel.module.css';

// 【補足】このファイルの役割: 右パネルの「コンテキスト使用量（context usage）」タブを描画する。
// セッションのコンテキストウィンドウ（LLM に渡せるトークン上限）のうち、システムプロンプト・メモリファイル・
// 会話履歴などがどれだけ使っているかをデーモンから取得して表示し、手動の「圧縮（compress）」も実行できる。
// 表示本体は ../messages/ContextUsageMessage.tsx、圧縮の進捗表示は ../ContextCompressionFeedback.tsx。
// 主な呼び出し元: ./ArtifactPanel.tsx（activeTab.kind === 'context_usage'）。
// タブを開く処理は packages/web-shell/client/App.tsx の openContextUsagePanel()。

// 【補足】実行中の取得要求の記録。同じ取得関数・同じセッションなら Promise を使い回して重複要求を防ぐ。
// `DaemonSessionActions['getContextUsage']` はインデックスアクセス型で、そのプロパティ（関数）の型を取り出す。

interface InFlightRead {
  getContextUsage: DaemonSessionActions['getContextUsage'];
  sessionId: string;
  promise: Promise<DaemonSessionContextUsageStatus>;
}

// 【補足】props:
// - sessionActions: デーモンのセッション操作群（getContextUsage などを含む）。
// - controls: メイン/ペインのセッションに登録された圧縮操作（hooks/useContextUsageControls.ts）。
//   `Omit<T, 'captureOwner'>` は T から captureOwner プロパティを除いた型。
// - onOpenMemoryFile: メモリファイル（QWEN.md など）をクリックしたときに開くコールバック。
export function ContextUsagePanel({
  sessionActions,
  sessionId,
  controls,
  onOpenMemoryFile,
}: {
  sessionActions?: DaemonSessionActions;
  sessionId: string;
  controls?: Omit<ContextUsageControls, 'captureOwner'>;
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<DaemonSessionContextUsageStatus | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  // 【補足】error は false（エラーなし）/ 'transient'（切断・通信断など一時的。前回値を残して表示）/
  // 'hard'（その他。再試行ボタンを表示）の 3 値のユニオン型。
  const [error, setError] = useState<false | 'transient' | 'hard'>(false);
  // 【補足】compressionRevision: 圧縮完了のたびに増やす世代番号。取得開始時の番号と応答到着時の番号が
  // 違えば、その応答は圧縮前の古い値なので捨てる。refreshRef: effect 内で作った refresh 関数を
  // 外（更新ボタン）から呼ぶための参照。
  const compressionRevision = useRef(0);
  const refreshRef = useRef<() => void>(() => {});
  // Outlives the effect closure so a StrictMode-replayed mount reuses the
  // in-flight request instead of issuing a second identical collection.
  // 日本語
  // effect のクロージャより長生きさせることで、StrictMode（開発時に mount を 2 回再実行する React の
  // 検査モード）で再実行されたマウントでも、同一の収集要求を二重に発行せず実行中の要求を再利用する。
  const inFlightRef = useRef<InFlightRead | null>(null);
  // 【補足】controls が別セッションのもの（タブ切替直後など）なら使わない。取得関数は controls 側を優先し、
  // 無ければ sessionActions の getContextUsage を使う。controlsRef は effect 内から最新の controls を
  // 依存配列に入れずに参照するためのもの（入れると圧縮結果の変化ごとに再取得が走ってしまう）。
  const liveControls = controls?.sessionId === sessionId ? controls : undefined;
  const getContextUsage =
    liveControls?.getContextUsage ?? sessionActions?.getContextUsage;
  const controlsRef = useRef(liveControls);
  controlsRef.current = liveControls;
  const compressionResult = liveControls?.result;
  // 【補足】圧縮結果の表示は、ユーザーが更新ボタンを押すと「閉じた」扱い（dismissedResult）になる。
  // 完了結果は、その後の取得でエラーになっている間は表示しない。
  const [dismissedResult, setDismissedResult] = useState(compressionResult);
  const showCompressionResult = Boolean(
    compressionResult &&
      compressionResult !== dismissedResult &&
      (compressionResult.kind !== 'completed' || !error),
  );

  // 【補足】圧縮が完了したら、その結果に含まれる最新の使用量で表示を即座に置き換え、
  // 世代番号を進めて実行中の（圧縮前の値を返す）取得結果を無効化する。
  useEffect(() => {
    if (compressionResult?.kind === 'completed') {
      compressionRevision.current++;
      setStatus(compressionResult.usage);
      setError(false);
    }
  }, [compressionResult]);

  // 【補足】セッションまたは取得関数が変わるたびに使用量を取得する effect。
  // 1. 同じセッションの表示値は残し、別セッションなら直前の圧縮結果か null で初期化する。
  // 2. refresh(): 多重実行を pending で防ぎ、実行中の同一要求があれば Promise を再利用、
  //    無ければ getContextUsage({ detail: true, silent: true }) を呼ぶ（圧縮結果があれば syncCounters も付ける）。
  // 3. 応答時、アンマウント済み（!active）か圧縮で世代が変わっていれば破棄。
  //    セッション不一致やウィンドウサイズ 0 の応答は「利用不可」（null）として扱う。
  // 4. 失敗は一時的（transient）か致命的（hard）かに分類する。
  useEffect(() => {
    let active = true;
    let pending = false;
    const previousResult = controlsRef.current?.result;
    setStatus((current) =>
      current?.sessionId === sessionId
        ? current
        : previousResult?.kind === 'completed'
          ? previousResult.usage
          : null,
    );
    setError(false);
    setLoading(Boolean(getContextUsage));

    const refresh = async () => {
      if (!active || pending || !getContextUsage) return;
      pending = true;
      setLoading(true);
      setError(false);
      const revision = compressionRevision.current;
      const inFlight = inFlightRef.current;
      const entry =
        inFlight &&
        inFlight.getContextUsage === getContextUsage &&
        inFlight.sessionId === sessionId
          ? inFlight
          : {
              getContextUsage,
              sessionId,
              promise: getContextUsage({
                detail: true,
                silent: true,
                ...(controlsRef.current?.result ? { syncCounters: true } : {}),
              }),
            };
      inFlightRef.current = entry;
      try {
        const snapshot = await entry.promise;
        if (!active || revision !== compressionRevision.current) return;
        setStatus(
          snapshot.sessionId === sessionId &&
            snapshot.usage.contextWindowSize > 0
            ? snapshot
            : null,
        );
      } catch (err) {
        if (!active || revision !== compressionRevision.current) return;
        setError(isTransientSessionReadError(err) ? 'transient' : 'hard');
      } finally {
        pending = false;
        if (inFlightRef.current === entry) inFlightRef.current = null;
        if (active) setLoading(false);
      }
    };
    refreshRef.current = () => void refresh();
    void refresh();
    return () => {
      active = false;
    };
  }, [getContextUsage, sessionId]);

  // 【補足】更新ボタンは取得不可・取得中・圧縮中は無効。押すと現在の圧縮結果表示を閉じてから再取得する。
  const refreshDisabled =
    !getContextUsage || loading || liveControls?.compressing;
  const handleRefresh = () => {
    setDismissedResult(compressionResult);
    refreshRef.current();
  };

  return (
    <div className={styles.panel} aria-busy={loading}>
      <div className={styles.toolbar}>
        <span>{t('contextUsage.title')}</span>
        <div className={styles.actions}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('contextUsage.refresh')}
            title={t('contextUsage.refresh')}
            disabled={refreshDisabled}
            onClick={handleRefresh}
          >
            <RefreshCwIcon aria-hidden="true" />
          </Button>
          <span
            title={
              liveControls?.compressing
                ? undefined
                : !liveControls?.canCompress
                  ? t('contextUsage.compressUnavailable')
                  : loading
                    ? t('common.loading')
                    : undefined
            }
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!liveControls?.canCompress || loading}
              onClick={() => void liveControls?.compress()}
            >
              {t(
                liveControls?.compressing
                  ? 'contextUsage.compressing'
                  : 'contextUsage.compress',
              )}
            </Button>
          </span>
        </div>
      </div>
      {(liveControls?.compressing || showCompressionResult) && (
        <ContextCompressionFeedback
          controls={liveControls}
          className={styles.feedback}
        />
      )}
      {error === 'transient' && status && (
        <div className={styles.feedback} role="status">
          {t('contextUsage.previousReading')}
        </div>
      )}
      {error === 'hard' ? (
        <div className={styles.state} role="alert">
          <span>{t('contextUsage.loadError')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={refreshDisabled}
            onClick={handleRefresh}
          >
            {t('contextUsage.retry')}
          </Button>
        </div>
      ) : !getContextUsage ? (
        <div className={styles.state}>{t('contextUsage.unavailable')}</div>
      ) : loading && !status ? (
        <div className={styles.state} role="status">
          {t('common.loading')}
        </div>
      ) : status ? (
        <ContextUsageMessage
          status={status}
          compact
          onOpenMemoryFile={
            onOpenMemoryFile
              ? (file) =>
                  // Resolve the owner from the stable admission root, not the
                  // live cwd: a worktree/relocated session's cwd is under the
                  // registered root and would not match it exactly.
                  // 日本語: 所有者（どのワークスペースか）は、変動する cwd ではなく安定した登録時のルート
                  // （admission root）から解決する。worktree や移動したセッションの cwd は登録ルートの
                  // 配下にあり、完全一致しないため。
                  onOpenMemoryFile(
                    file,
                    status.workspaceRoot ?? status.workspaceCwd,
                  )
              : undefined
          }
        />
      ) : (
        <div className={styles.state}>{t('contextUsage.unavailable')}</div>
      )}
    </div>
  );
}

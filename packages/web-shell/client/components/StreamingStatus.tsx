import { useState, useEffect, useRef, type ReactNode } from 'react';
import { useStreamingState } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import { useStreamingLoadingMetrics } from '../hooks/useStreamingLoadingMetrics';
import { formatTokenCount } from '../utils/formatTokenCount';
import styles from './StreamingStatus.module.css';

// 【補足】このファイルの役割: エージェントの応答生成中に入力欄付近へ出す「処理中」インジケーター。
// 例: `⠹ 12s · ↓ 1.2k tokens · 42 t/s · esc to cancel` のように、スピナー・経過時間・
// 推定出力トークン数・トークン速度・キャンセル案内を 1 行で表示する。
// 呼び出し元: App.tsx のメインチャット入力部と components/ChatPane.tsx（分割ペイン）。
// ストリーミング状態は daemon-react-sdk の useStreamingState()、トークン推定は
// hooks/useStreamingLoadingMetrics.ts（CLI の LoadingIndicator と同じ算出方法）から得る。

// 【補足】props の意味:
// - startedAt: ターン開始時刻（epoch ミリ秒）。指定があれば経過時間の起点にする。
// - backgroundLabel: バックグラウンドターン（サブエージェント・monitor・shell・workflow・他セッション
//   からのメッセージ等。SDK の DaemonBackgroundTurn）のラベル。あれば「…を処理中」と表示する。
// - showResponseTokensPerSecond: 応答中のトークン/秒表示を出すかどうか（設定値）。
interface StreamingStatusProps {
  startedAt?: number;
  backgroundLabel?: string;
  /**
   * When true, the daemon reports the session has an in-flight prompt. The
   * indicator stays visible even while streamingState is idle, so long tool
   * calls that produce >3s silent gaps do not hide the loading state mid-turn
   * (#9487). The daemon's session live state is the authoritative source.
   *
   * 日本語
   * true のとき、デーモンはこのセッションに実行中（in-flight）のプロンプトがあると報告している。
   * streamingState が idle の間でもインジケーターを表示し続けるので、3 秒超の無出力区間を生む
   * 長いツール呼び出しの最中にターン途中で読み込み表示が消えることはない（#9487）。
   * デーモン側のセッションのライブ状態が信頼できる唯一の情報源（authoritative source）である。
   */
  hasActivePrompt?: boolean;
  showResponseTokensPerSecond?: boolean;
  /** Optional control rendered after the status metadata, e.g. the minigame. （ステータス情報の後ろに描画する任意のコントロール。例: 待ち時間用ミニゲームのボタン） */
  trailing?: ReactNode;
}

// 【補足】点字（Braille）文字を順に切り替えて回転アニメーションに見せるスピナーのフレーム。
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function StreamingStatus({
  startedAt,
  backgroundLabel,
  hasActivePrompt,
  showResponseTokensPerSecond = false,
  trailing,
}: StreamingStatusProps) {
  const streamingState = useStreamingState();
  const { estimatedOutputTokens, isReceivingContent } =
    useStreamingLoadingMetrics();
  const { t } = useI18n();
  const [elapsed, setElapsed] = useState(0);
  const startTime = useRef(Date.now());
  const [dotFrame, setDotFrame] = useState(0);
  // 【補足】表示する条件: クライアント側のストリーミング状態が idle 以外、またはデーモンが
  // 実行中プロンプトありと報告している場合。後者により無出力の長いツール実行中も表示が残る。
  const isActive = streamingState !== 'idle' || hasActivePrompt === true;
  // Tracks whether the previous effect run was active, so a silent gap (active
  // via hasActivePrompt while the host's startedAt goes undefined) keeps the
  // turn's original anchor instead of restarting the elapsed clock at zero.
  //
  // 日本語
  // 直前のエフェクト実行時にアクティブだったかを記録する。これにより無出力区間
  // （hasActivePrompt によってアクティブだが、ホスト側の startedAt が undefined になる状態）でも、
  // 経過時間の時計を 0 から再スタートせず、ターン本来の起点を維持できる。
  // 【補足】useRef は再レンダーをまたいで値を保持し、変更しても再レンダーを起こさない入れ物
  // （Java のインスタンスフィールドに近い）。
  const wasActiveRef = useRef(false);

  // 【補足】経過時間タイマー。非アクティブになったらリセットし、アクティブ中は 1 秒ごとに
  // 経過秒を再計算する。起点の更新は「startedAt が明示された」か「非アクティブ→アクティブに
  // 変わった直後」だけに限定する（上の wasActiveRef のコメント参照）。
  // 戻り値の関数はクリーンアップで、依存値の変化やアンマウント時に setInterval を止める。
  useEffect(() => {
    if (!isActive) {
      wasActiveRef.current = false;
      setElapsed(0);
      return;
    }

    if (startedAt !== undefined || !wasActiveRef.current) {
      startTime.current = startedAt ?? Date.now();
    }
    wasActiveRef.current = true;
    setElapsed(elapsedSeconds(startTime.current));
    const interval = setInterval(() => {
      setElapsed(elapsedSeconds(startTime.current));
    }, 1000);
    return () => clearInterval(interval);
  }, [isActive, startedAt]);

  // 【補足】スピナーのコマ送り（250ms ごと）。経過時間タイマーとは独立して動かす。
  useEffect(() => {
    if (!isActive) return;
    const interval = setInterval(() => {
      setDotFrame((f) => (f + 1) % SPINNER_FRAMES.length);
    }, 250);
    return () => clearInterval(interval);
  }, [isActive]);

  if (!isActive) return null;

  const spinnerChar = SPINNER_FRAMES[dotFrame % SPINNER_FRAMES.length];
  // 【補足】矢印はモデルからの受信中なら ↓、まだ送信（リクエスト）段階なら ↑。
  const arrow = isReceivingContent ? '↓' : '↑';
  const timeStr = elapsed < 60 ? `${elapsed}s` : formatDuration(elapsed * 1000);
  const tokenStr =
    estimatedOutputTokens > 0
      ? ` · ${arrow} ${t('stream.tokens', { count: formatTokenCount(estimatedOutputTokens) })}`
      : '';
  // 【補足】トークン速度は「設定で有効」「応答中（responding）」「受信開始済み」「経過 1 秒以上」の
  // すべてを満たすときのみ表示する（0 除算や、ツール実行中の意味のない速度表示を避けるため）。
  const tokenRateStr =
    showResponseTokensPerSecond &&
    streamingState === 'responding' &&
    isReceivingContent &&
    elapsed > 0
      ? ` · ${formatTokensPerSecond(estimatedOutputTokens / elapsed)}`
      : '';

  return (
    <div className={styles.status}>
      <span className={styles.spinner}>{spinnerChar}</span>
      {backgroundLabel && (
        <span className={styles.label}>
          {t('background.processing', { label: backgroundLabel })}
        </span>
      )}
      <span className={`${styles.meta} ${styles.streamingMeta}`}>
        {timeStr}
        {tokenStr}
        {tokenRateStr} · {t('stream.cancel')}
      </span>
      {trailing}
    </div>
  );
}

// 【補足】トークン速度の整形。10 t/s 以上は整数、未満は小数 1 桁。NaN/Infinity/0 以下は '0 t/s'。
function formatTokensPerSecond(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0 t/s';
  return `${rate >= 10 ? Math.round(rate) : rate.toFixed(1)} t/s`;
}

// 【補足】ミリ秒を「1h 2m 3s」形式に整形する。0 の単位は省略する（例: 3600000 → '1h'）。
function formatDuration(milliseconds: number): string {
  if (milliseconds <= 0) return '0s';

  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];

  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);

  return parts.length > 0 ? parts.join(' ') : '0s';
}

// 【補足】起点からの経過秒（切り上げ）。時計のずれで負になっても 0 に丸める。
function elapsedSeconds(startedAt: number): number {
  return Math.max(0, Math.ceil((Date.now() - startedAt) / 1000));
}

// 【補足】このファイルの役割: コンテキスト圧縮（会話履歴を要約してトークン使用量を減らす処理）の
// 進行状況・結果を 1 行のメッセージとして表示する小さなコンポーネント。
// 呼び出し元: ContextUsagePopover.tsx（入力欄横のコンテキスト使用量ポップオーバー）と
// artifacts/ContextUsagePanel.tsx（サイドパネル）。状態は hooks/useContextUsageControls の
// ContextCompressionControls（compressing / result）から受け取る。
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';

export function ContextCompressionFeedback({
  controls,
  className,
}: {
  // 【補足】Pick<T, K> は型 T からプロパティ K だけを抜き出した型を作る。ここでは圧縮中フラグと
  // 結果だけを要求し、呼び出し側が操作関数などを渡さなくてもよいようにしている。
  controls?: Pick<ContextCompressionControls, 'compressing' | 'result'>;
  className?: string;
}) {
  const { t } = useI18n();
  const result = controls?.result;
  // 【補足】圧縮中でもなく結果もない（まだ一度も圧縮していない）場合は何も描画しない。
  if (!controls?.compressing && !result) return null;
  // 【補足】失敗系（failed / refreshFailed）はスクリーンリーダーに即時通知される role="alert"、
  // それ以外は控えめに読み上げられる role="status" にする（アクセシビリティ対応）。
  // 表示文言は ネストした三項演算子で決める: 圧縮中 → 「圧縮中」、それ以外は result.kind
  // （completed / compressed / noop / cancelled / interrupted / refreshFailed / その他=failed）に応じた i18n キー。
  return (
    <div
      className={className}
      role={
        result?.kind === 'failed' || result?.kind === 'refreshFailed'
          ? 'alert'
          : 'status'
      }
    >
      {t(
        controls?.compressing
          ? 'contextUsage.compressing'
          : result?.kind === 'completed'
            ? 'contextUsage.compressed'
            : result?.kind === 'compressed'
              ? 'contextUsage.compressedUnknown'
              : result?.kind === 'noop'
                ? 'contextCompression.noop'
                : result?.kind === 'cancelled'
                  ? 'contextUsage.compressCancelled'
                  : result?.kind === 'interrupted'
                    ? 'contextUsage.compressInterrupted'
                    : result?.kind === 'refreshFailed'
                      ? 'contextUsage.compressRefreshFailed'
                      : 'contextUsage.compressFailed',
      )}
    </div>
  );
}

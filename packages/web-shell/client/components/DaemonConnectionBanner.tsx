// 【補足】このファイルの役割: ローカルのデーモン（qwen serve などのバックエンドサーバー）へ接続できない時に、
// 画面上部に帯状の警告バナーと「再試行」ボタンを表示するコンポーネント。
// 接続状態は daemon/availability-context.tsx の useDaemonAvailability()（'available' /
// 'unavailable' / 'auth-required'）から購読する。
// 呼び出し元: packages/web-shell/client/App.tsx、components/artifacts/ArtifactPanel.tsx（全画面/ドロワー表示時）。
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { useI18n } from '../i18n';
import { Alert, AlertDescription } from './ui/alert';
import { Button } from './ui/button';

export function DaemonConnectionBanner() {
  const state = useDaemonAvailability();
  const controller = useDaemonAvailabilityController();
  const { t } = useI18n();
  // 【補足】接続できている時はバナーを出さない。
  if (state === 'available') return null;
  // 【補足】再試行ボタンは controller.check(true) を呼ぶ。引数 true は daemon/availability.ts の
  // check(immediate) で、待機（バックオフ）せず即座にヘルスチェックを行う指定。
  // void は戻り値の Promise を意図的に無視することを示す（未処理 Promise の lint 警告回避）。
  // controller?.check はコンテキストが未提供（controller が undefined）の場合は何もしない。
  return (
    <Alert
      className="rounded-none border-x-0 border-t-0"
      data-testid="daemon-connection-banner"
    >
      <AlertDescription className="flex items-center justify-between gap-3">
        <span>
          {t(
            state === 'auth-required'
              ? 'daemon.connection.authRequired'
              : 'daemon.connection.paused',
          )}
        </span>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void controller?.check(true)}
        >
          {t('daemon.connection.retry')}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

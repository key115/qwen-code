// 【補足】このファイルの役割: デーモンへの接続方法（起動コマンド、HTTPS、許可オリジンの設定など）を
// 折りたたみ式（<details>）で説明するヘルプ表示。
// 現在ページのオリジン（window.location.origin）を表示し、デーモン側の許可オリジン設定に
// 何を登録すべきかをユーザーが確認できるようにする。
// 呼び出し元: components/StandaloneAuth.tsx（認証画面）と components/dialogs/DaemonStatusDialog.tsx。
import { useTranslator, type WebShellLanguage } from '../i18n';

export function DaemonConnectionHelp({
  language,
  expanded = false,
}: {
  language: WebShellLanguage;
  expanded?: boolean;
}) {
  // 【補足】useI18n() ではなく useTranslator(language) を使うのは、i18n コンテキストの外
  // （認証画面など）でも言語を明示して翻訳関数を得られるようにするため【推測】。
  const t = useTranslator(language);
  const pageOrigin = window.location.origin;

  // 【補足】open={expanded || undefined} は、expanded が false の時に属性自体を出力しない
  // （open={false} だと React の扱いが紛らわしいため undefined にする）。
  return (
    <details
      open={expanded || undefined}
      className="text-sm text-muted-foreground"
    >
      <summary className="cursor-pointer">
        {t('daemon.connection.setup')}
      </summary>
      <div className="mt-2 flex min-w-0 flex-col gap-2">
        <p>
          {t('daemon.connection.pageOrigin')}:{' '}
          <code className="break-all">{pageOrigin}</code>
        </p>
        <p>{t('daemon.connection.setupCommand')}</p>
        <p>{t('daemon.connection.setupHttps')}</p>
        <p>{t('daemon.connection.setupOrigins')}</p>
        <p>{t('daemon.connection.existingService')}</p>
      </div>
    </details>
  );
}

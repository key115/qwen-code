// 【補足】このファイルの役割: セッションの表示名（displayName）を変更する小さなダイアログ。
// 呼び出し元は packages/web-shell/client/components/managed/ManagedSessionsPage.tsx
// （rename.editor が存在する間だけ表示）。入力値・送信中フラグ・エラーはすべて親が状態として
// 保持し、このコンポーネントは表示とバリデーション（空文字・256 文字超の拒否）だけを担う
// 「制御コンポーネント（controlled component）」になっている。
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

// 【補足】props の意味:
// - value / onChange: 入力欄の現在値と変更通知（状態は親が持つ）。
// - busy: 名前変更 API の実行中。true の間は入力・送信を無効化して二重送信を防ぐ。
// - error: 直前の送信が失敗したときのメッセージ（あれば role="alert" で表示）。
// - onSubmit: trim 済みで 1〜256 文字の表示名だけが渡される。
// - onClose: キャンセルボタンやダイアログ外操作で閉じるとき。
interface SessionRenameDialogProps {
  value: string;
  busy: boolean;
  error?: string;
  onChange: (value: string) => void;
  onSubmit: (displayName: string) => void;
  onClose: () => void;
}

export function SessionRenameDialog({
  value,
  busy,
  error,
  onChange,
  onSubmit,
  onClose,
}: SessionRenameDialogProps) {
  const { t } = useI18n();
  // 【補足】送信時（Enter またはボタン）は form の onSubmit で処理する。preventDefault() で
  // ブラウザ標準のページ遷移（フォーム送信）を止め、前後の空白を除いた名前が空でなく
  // 256 文字以内、かつ送信中でないときだけ親の onSubmit を呼ぶ。
  // 入力欄の onKeyDown は IME（日本語入力など）の変換確定の Enter を送信と誤認しないための処理。
  // isComposing が true、または keyCode 229（一部ブラウザで IME 変換中に報告される値）の
  // Enter は preventDefault() してフォーム送信を抑止する。
  // 送信ボタンの disabled 条件も onSubmit と同じ検証を行い、無効な状態を見た目でも示す。
  return (
    <DialogShell title={t('sidebar.rename')} size="sm" onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const displayName = value.trim();
          if (!busy && displayName && displayName.length <= 256) {
            onSubmit(displayName);
          }
        }}
      >
        <Input
          autoFocus
          aria-label={t('sidebar.rename')}
          maxLength={256}
          value={value}
          disabled={busy}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault();
            }
          }}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            disabled={busy || !value.trim() || value.trim().length > 256}
          >
            {t('common.save')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}

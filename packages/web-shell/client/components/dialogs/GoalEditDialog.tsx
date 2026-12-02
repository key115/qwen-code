import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { DialogShell } from './DialogShell';
import styles from './GoalsDialog.module.css';

// 【補足】このファイルの役割: 現在の Goal（ゴール。エージェントが達成を目指す目標条件）の
// 目的文（objective）を編集するための小さなダイアログ。
// App.tsx（メインセッション）と components/ChatPane.tsx（分割ペインごと）の 2 か所から描画される。
// 保存処理そのもの（デーモンへの送信）は呼び出し側の handleGoalEditSave が担い、このコンポーネントは
// 入力値の保持・空文字チェック・保存中のロック表示だけを行う。スタイルは GoalsDialog.module.css を共用する。

// 【補足】props の意味: objective = 現在の目的文（ライブ状態）、saving = 保存リクエスト送信中か、
// error = 呼び出し側（保存失敗）からのエラーメッセージ、onSave = 確定時にトリム済みの文を渡す、
// onClose = ダイアログを閉じる。`error?:` の `?` は省略可能プロパティ（Java の Optional 引数に近い）。
interface GoalEditDialogProps {
  objective: string;
  saving: boolean;
  error?: string | null;
  onSave: (objective: string) => void;
  onClose: () => void;
}

export function GoalEditDialog({
  objective,
  saving,
  error,
  onSave,
  onClose,
}: GoalEditDialogProps) {
  const { t } = useI18n();
  const [value, setValue] = useState(objective);
  const [edited, setEdited] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // Both mount sites pass live Goal state, so the objective changes under an
  // open dialog whenever another client edits the Goal or a failed save
  // refreshes the snapshot. Adopt those refreshes only while the field is
  // still pristine: once the user has typed, the textarea holds the only copy
  // of that draft.
  //
  // 日本語
  // 2 つの描画元はどちらもライブの Goal 状態を渡すため、ダイアログを開いている間にも、別クライアントが
  // Goal を編集したり保存失敗でスナップショットが更新されたりすると objective が変わる。そうした更新を
  // 取り込むのは入力欄がまだ未編集（pristine）の間だけにする。ユーザーが一度でも入力したら、
  // その下書きの唯一のコピーは textarea の中にしかないため、上書きすると失われてしまう。
  useEffect(() => {
    if (edited) return;
    setValue(objective);
  }, [objective, edited]);

  // 【補足】保存ボタン押下時の処理。保存中なら二重送信を防ぐため何もしない。前後空白を除いて空なら
  // ローカルエラーを表示して中断し、そうでなければトリム済みの文字列を onSave に渡す。
  const submit = () => {
    if (saving) return;
    const trimmed = value.trim();
    if (!trimmed) {
      setLocalError(t('goals.error.emptyCondition'));
      return;
    }
    setLocalError(null);
    onSave(trimmed);
  };

  // 【補足】保存中は dismissible={false} にして Esc や外側クリックで閉じられないようにする
  // （送信途中でダイアログが消えて結果を表示できなくなるのを防ぐ）。エラー表示はローカル検証エラーを
  // 優先し、なければ呼び出し側から渡された error を出す。
  return (
    <DialogShell
      title={t('goals.edit')}
      size="md"
      dismissible={!saving}
      onClose={() => !saving && onClose()}
    >
      <div className={styles.formFields}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('goals.objective')}</span>
          <textarea
            className={styles.textarea}
            value={value}
            rows={4}
            disabled={saving}
            onChange={(event) => {
              setEdited(true);
              setValue(event.target.value);
            }}
          />
        </label>
        {(localError || error) && (
          <div className={styles.formError} role="alert">
            {localError || error}
          </div>
        )}
        <div className={styles.formActions}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => !saving && onClose()}
            disabled={saving}
          >
            {t('goals.cancel')}
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={submit}
            disabled={saving}
          >
            {saving ? t('goals.saving') : t('goals.save')}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

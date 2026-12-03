import { useId } from 'react';
import { useI18n } from '../../i18n';
import { Field, FieldDescription, FieldLabel } from '../ui/field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';

// 【補足】このファイルの役割: ワークスペースの実行方式（daemon 上で直接実行するか、
// managed＝管理型エージェント実行にするか）を選ぶセレクトボックス部品。
// 呼び出し元: components/dialogs/AddWorkspaceDialog.tsx、
// components/managed/WorkspaceBindingCreator.tsx、client/App.tsx。
// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で
// 'daemon' か 'managed' 以外は型エラーになる。
export type WorkspaceExecutionMode = 'daemon' | 'managed';

export function WorkspaceExecutionSelect({
  value,
  onValueChange,
  disabled,
}: {
  value: WorkspaceExecutionMode;
  onValueChange: (value: WorkspaceExecutionMode) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  // 【補足】useId() はラベルとトリガーを aria-labelledby で結び付けるための一意 ID を生成する。
  const id = useId();
  // 【補足】onValueChange では、未知の値と現在値と同じ値を無視してから親へ通知する
  // （Select の値は string 型なので、ここで型を絞り込んでいる）。
  return (
    <Field>
      <FieldLabel id={id}>{t('managed.executionMode')}</FieldLabel>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if ((next === 'daemon' || next === 'managed') && next !== value)
            onValueChange(next);
        }}
      >
        <SelectTrigger className="w-full" aria-labelledby={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="daemon">
            {t('workspace.executionDaemon')}
          </SelectItem>
          <SelectItem value="managed">
            {t('workspace.executionManaged')}
          </SelectItem>
        </SelectContent>
      </Select>
      <FieldDescription>{t('workspace.executionHint')}</FieldDescription>
    </Field>
  );
}

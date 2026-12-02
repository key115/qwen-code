// 【補足】このファイルの役割: 会話を「分岐（branch）」して新しいセッションを作るときの確認ダイアログ本体。
// 分岐先を「現在の作業ディレクトリ（current）」か「新しい Git ワークツリー（worktree）」かラジオボタンで選ばせる。
// App.tsx がダイアログ枠の中に描画し、onConfirm で App.tsx の confirmBranchSession() が呼ばれて
// branchCurrentSession()（worktree 選択時は `worktree: {}` 付き）が実行される。
// 【補足】App.tsx 側では、ワークスペースが Git ワークツリーに対応しない場合はこのダイアログを出さずに直接分岐する。
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';

// 【補足】分岐の隔離方式。文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。
export type BranchSessionIsolation = 'current' | 'worktree';

export function BranchSessionDialog({
  busy,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: (isolation: BranchSessionIsolation) => void;
}) {
  const { t } = useI18n();
  // 【補足】選択中の隔離方式。既定は 'current'（新しいワークツリーを作らない）。
  // busy（分岐処理中）の間はラジオボタンもボタンも無効化して二重実行を防ぐ。
  const [isolation, setIsolation] = useState<BranchSessionIsolation>('current');

  return (
    <div className="flex flex-col gap-5">
      <RadioGroup
        value={isolation}
        onValueChange={(value) => setIsolation(value as BranchSessionIsolation)}
        aria-label={t('branch.dialog.title')}
        className="flex flex-col gap-2.5"
      >
        {(['current', 'worktree'] as const).map((value) => (
          <div
            key={value}
            className="flex items-start gap-2.5 rounded-lg border border-border p-3 has-data-[state=checked]:border-primary has-data-[state=checked]:bg-muted"
          >
            <RadioGroupItem
              id={`branch-session-isolation-${value}`}
              value={value}
              disabled={busy}
              className="mt-0.5"
            />
            <label
              htmlFor={`branch-session-isolation-${value}`}
              className="flex flex-1 cursor-pointer flex-col gap-1"
            >
              <span className="text-sm font-semibold text-foreground">
                {t(
                  value === 'current'
                    ? 'branch.dialog.current.title'
                    : 'branch.dialog.worktree.title',
                )}
              </span>
              <span className="text-xs leading-relaxed text-muted-foreground">
                {t(
                  value === 'current'
                    ? 'branch.dialog.current.description'
                    : 'branch.dialog.worktree.description',
                )}
              </span>
            </label>
          </div>
        ))}
      </RadioGroup>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onCancel}
        >
          {t('branch.dialog.cancel')}
        </Button>
        <Button
          type="button"
          disabled={busy}
          onClick={() => onConfirm(isolation)}
        >
          {t(busy ? 'branch.dialog.creating' : 'branch.dialog.confirm')}
        </Button>
      </div>
    </div>
  );
}

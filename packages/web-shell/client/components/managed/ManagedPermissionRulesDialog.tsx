// 【補足】このファイルの役割: マネージドセッションの権限ルール（allow / ask / deny）を
// テキストで編集するダイアログ。
// - 呼び出し元: ManagedSessionsPage.tsx（承認モード変更 approvalChange の UI の一部）。
// - 入力は 1 行 1 ルールのテキストで、core の parseManagedPermissionRules()
//   （packages/core/src/managed-runtime/managed-permission-rules.ts）で検証する。
//   クライアントとサーバーで同じ「移植可能な文法（portable grammar）」を使うため、保存前に
//   不正な入力を弾ける。
// - revision（承認設定のリビジョン）をダイアログを開いた時点で basis として記録し、
//   開いている間にサーバー側で変わったら stale（古い）として保存を禁止する（楽観的排他制御）。
import { useId, useState } from 'react';
import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Textarea } from '../ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import type { ManagedPermissionRules } from './managed-agent-provider';
import { managedPermissionRulesEqual } from './managed-agent-provider';

// 【補足】as const で読み取り専用タプル型 readonly ['allow','ask','deny'] になり、
// 各要素がリテラル型として扱われる（draft[kind] の型安全なアクセスに使う）。
const KINDS = ['allow', 'ask', 'deny'] as const;

export function ManagedPermissionRulesDialog({
  rules,
  revision,
  disabled,
  busy,
  errorCode,
  onSave,
}: {
  rules?: ManagedPermissionRules;
  revision: number;
  disabled: boolean;
  busy: boolean;
  errorCode?: string;
  onSave: (rules: ManagedPermissionRules) => Promise<boolean | undefined>;
}) {
  const { t } = useI18n();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [basis, setBasis] = useState(revision);
  const [draft, setDraft] = useState({ allow: '', ask: '', deny: '' });
  // 【補足】reset: 現在のルールを改行区切りテキストに戻し、比較基準のリビジョンを更新する。
  // ダイアログを開くときと、競合時の「再読み込み」で呼ばれる。
  const reset = () => {
    setDraft({
      allow: rules?.allow.join('\n') ?? '',
      ask: rules?.ask.join('\n') ?? '',
      deny: rules?.deny.join('\n') ?? '',
    });
    setBasis(revision);
  };
  // 【補足】描画のたびに下書きを解析する。各行をトリムして空行を除き、parse に失敗すれば
  // parsed は undefined のまま（＝不正表示・保存不可）。
  let parsed: ManagedPermissionRules | undefined;
  try {
    parsed = parseManagedPermissionRules(
      Object.fromEntries(
        KINDS.map((kind) => [
          kind,
          draft[kind]
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean),
        ]),
      ),
    );
  } catch {
    // The form displays the portable grammar before any request is persisted.
    // （訳）フォームはリクエストを永続化する前に移植可能な文法（portable grammar）を表示する
    // （ここで例外を握りつぶし、エラーは画面上の invalid 表示で知らせる）。
  }
  // 【補足】保存可能条件: 無効化・処理中でない、リビジョンが古くない、解析成功、かつ現在の
  // ルールと内容が異なる（変更なしの保存を防ぐ）。onSave が true を返したときだけ閉じる。
  const stale = basis !== revision;
  const canSave =
    !disabled &&
    !busy &&
    !stale &&
    parsed !== undefined &&
    !managedPermissionRulesEqual(parsed, rules);
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (value) reset();
        setOpen(value);
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled}>
          {t('managed.permissionRules.title')}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(90vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('managed.permissionRules.title')}</DialogTitle>
          <DialogDescription>
            {t('managed.permissionRules.description')}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSave || !parsed) return;
            void onSave(parsed).then((saved) => {
              if (saved) setOpen(false);
            });
          }}
          className="space-y-3"
        >
          <p className="text-sm text-muted-foreground" id={`${id}-syntax`}>
            {t('managed.permissionRules.syntax')}
          </p>
          {KINDS.map((kind) => (
            <div key={kind} className="space-y-1">
              <label htmlFor={`${id}-${kind}`} className="text-sm font-medium">
                {t(`managed.permissionRules.${kind}`)}
              </label>
              <Textarea
                id={`${id}-${kind}`}
                value={draft[kind]}
                rows={3}
                aria-describedby={`${id}-syntax`}
                disabled={busy}
                onChange={(event) =>
                  setDraft({ ...draft, [kind]: event.target.value })
                }
                className="font-mono text-sm"
              />
            </div>
          ))}
          {!parsed && (
            <p role="alert" className="text-sm text-destructive">
              {t('managed.permissionRules.invalid')}
            </p>
          )}
          {stale && (
            <div role="alert" className="text-sm text-destructive">
              {t('managed.approvalChange.conflict')}
              <Button type="button" variant="ghost" size="sm" onClick={reset}>
                {t('managed.approvalChange.reload')}
              </Button>
            </div>
          )}
          {errorCode && (
            <p role="alert" className="text-sm text-destructive">
              {t(
                errorCode === 'unconfirmed'
                  ? 'managed.approvalChange.unconfirmed'
                  : errorCode === 'approval_selection_conflict'
                    ? 'managed.approvalChange.conflict'
                    : 'managed.approvalChange.failed',
              )}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setDraft({ allow: '', ask: '', deny: '' })}
            >
              {t('managed.permissionRules.clear')}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {t(
                busy
                  ? 'managed.approvalChange.changing'
                  : 'managed.permissionRules.save',
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

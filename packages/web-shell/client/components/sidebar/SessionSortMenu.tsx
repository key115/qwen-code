// 【補足】このファイルの役割: サイドバーのセッション一覧の「表示設定」メニュー（グループ化方法・並び順・
// ワークスペースフィルタ・既定に戻す）と、それらの設定を localStorage に読み書きするヘルパー関数群。
// - SessionSortMenu は WebShellSidebar.tsx と workspaces/WorkspaceHostProjects.tsx から描画される。
// - SessionSort 型は ActivityDateSessions.tsx などでも並び順の型として使われる。
// - 設定は接続先ホスト（host）ごとに別のキーで保存する（複数デーモンを切り替えても設定が混ざらない）。
import { ListFilterIcon } from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { workspaceLabel } from '../../utils/workspace';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';

// 【補足】SessionSort: 並び順（'updatedAt' = 最終アクティビティ順、'lastUserPromptAt' = 最後の質問順）。
// SessionGroupBy: グループ化（ワークスペース別 / アクティビティ日付別）。
// WorkspaceFilter: 表示対象。`workspace:${string}` はテンプレートリテラル型で、
// 「'workspace:' で始まる任意の文字列」だけを許す型（Java には無い、文字列パターンを型で表す機能）。
export type SessionSort = 'updatedAt' | 'lastUserPromptAt';
export type SessionGroupBy = 'workspace' | 'activityDate';
export type WorkspaceFilter = 'all' | 'standalone' | `workspace:${string}`;

// 【補足】以下の read*/write* 関数は localStorage への保存・読み込み。未知の値や例外（ストレージ無効）時は既定値に戻す。
export function readSessionSort(host: string): SessionSort {
  try {
    return localStorage.getItem(`web-shell:session-sort:${host}`) ===
      'lastUserPromptAt'
      ? 'lastUserPromptAt'
      : 'updatedAt';
  } catch {
    return 'updatedAt';
  }
}

export function writeSessionSort(host: string, sort: SessionSort): void {
  try {
    localStorage.setItem(`web-shell:session-sort:${host}`, sort);
  } catch {
    // Storage may be disabled by an embedding host.
    // 埋め込み先のホストによってはストレージが無効化されている場合がある（保存できなくても無視する）。
  }
}

export function readSessionGroupBy(host: string): SessionGroupBy {
  try {
    return localStorage.getItem(`web-shell:session-group-by:${host}`) ===
      'activityDate'
      ? 'activityDate'
      : 'workspace';
  } catch {
    return 'workspace';
  }
}

export function writeSessionGroupBy(
  host: string,
  groupBy: SessionGroupBy,
): void {
  try {
    localStorage.setItem(`web-shell:session-group-by:${host}`, groupBy);
  } catch {
    // Storage may be disabled by an embedding host.
    // 埋め込み先のホストによってはストレージが無効化されている場合がある。
  }
}

// 【補足】'workspace:' だけで cwd が空の値は不正として 'all' に戻す。
export function readWorkspaceFilter(host: string): WorkspaceFilter {
  try {
    const value = localStorage.getItem(`web-shell:workspace-filter:${host}`);
    return value === 'standalone' ||
      (value?.startsWith('workspace:') && value.length > 'workspace:'.length)
      ? (value as WorkspaceFilter)
      : 'all';
  } catch {
    return 'all';
  }
}

export function writeWorkspaceFilter(
  host: string,
  filter: WorkspaceFilter,
): void {
  try {
    localStorage.setItem(`web-shell:workspace-filter:${host}`, filter);
  } catch {
    // Storage may be disabled by an embedding host.
    // 埋め込み先のホストによってはストレージが無効化されている場合がある。
  }
}

// 【補足】表示設定メニュー本体。値はすべて親が保持し、変更は onChange / onWorkspaceChange / onGroupChange で通知する。
// groupEnabled / sortEnabled が false の項目はメニューに出さない（デーモンの機能や表示モードに応じて親が決める）。
export function SessionSortMenu({
  value,
  onChange,
  workspaceValue,
  onWorkspaceChange,
  groupValue,
  onGroupChange,
  groupEnabled,
  workspaces,
  sortEnabled = true,
  triggerClassName = 'rounded-lg p-2 hover:bg-accent',
}: {
  value: SessionSort;
  onChange: (value: SessionSort) => void;
  workspaceValue: WorkspaceFilter;
  onWorkspaceChange: (value: WorkspaceFilter) => void;
  groupValue: SessionGroupBy;
  onGroupChange: (value: SessionGroupBy) => void;
  groupEnabled: boolean;
  workspaces: readonly DaemonWorkspaceCapability[];
  sortEnabled?: boolean;
  triggerClassName?: string;
}) {
  const { t } = useI18n();
  const sortLabel = t(
    value === 'lastUserPromptAt'
      ? 'sidebar.sortQuestion'
      : 'sidebar.sortActivity',
  );
  const groupLabel = t(
    groupValue === 'activityDate'
      ? 'sidebar.groupActivityDate'
      : 'sidebar.groupWorkspace',
  );
  const selectedWorkspaceCwd = workspaceValue.startsWith('workspace:')
    ? workspaceValue.slice('workspace:'.length)
    : undefined;
  const selectedWorkspace = workspaces.find(
    (workspace) => workspace.cwd === selectedWorkspaceCwd,
  );
  const currentWorkspaceLabel =
    workspaceValue === 'all'
      ? t('sidebar.filterAll')
      : workspaceValue === 'standalone'
        ? t('sidebar.noWorkspace')
        : selectedWorkspace
          ? selectedWorkspace.kind === 'live'
            ? t('sidebar.liveSessions')
            : workspaceLabel(selectedWorkspace)
          : (selectedWorkspaceCwd ?? t('sidebar.filterAll'));

  // 【補足】描画: 各サブメニュー（グループ化 / 並び順 / ワークスペース）をラジオ選択で表示する。
  // Radix の onValueChange は string を渡すため、想定した値かどうかを確認（型の絞り込み）してから親へ渡す。
  // 'live' 種別のワークスペースは「ライブセッション」として表示名を差し替える。
  // 「既定に戻す」はワークスペース別・すべて・最終アクティビティ順にまとめて戻す。
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={triggerClassName}
          aria-label={t('sidebar.sessionDisplay')}
          title={t('sidebar.sessionDisplay')}
        >
          <ListFilterIcon size={18} strokeWidth={1.5} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {groupEnabled && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span>{t('sidebar.groupBy')}</span>
                <span className="ml-auto min-w-0 truncate text-muted-foreground">
                  {groupLabel}
                </span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48">
              <DropdownMenuRadioGroup
                value={groupValue}
                onValueChange={(next) => {
                  if (next === 'workspace' || next === 'activityDate')
                    onGroupChange(next);
                }}
              >
                <DropdownMenuRadioItem value="workspace">
                  {t('sidebar.groupWorkspace')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="activityDate">
                  {t('sidebar.groupActivityDate')}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {sortEnabled && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span>{t('sidebar.sortBy')}</span>
                <span className="ml-auto min-w-0 truncate text-muted-foreground">
                  {sortLabel}
                </span>
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48">
              <DropdownMenuRadioGroup
                value={value}
                onValueChange={(next) => {
                  if (next === 'updatedAt' || next === 'lastUserPromptAt')
                    onChange(next);
                }}
              >
                <DropdownMenuRadioItem value="updatedAt">
                  {t('sidebar.sortActivity')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="lastUserPromptAt">
                  {t('sidebar.sortQuestion')}
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span>{t('sidebar.workspaceFilter')}</span>
              <span
                className="ml-auto min-w-0 truncate text-muted-foreground"
                title={currentWorkspaceLabel}
              >
                {currentWorkspaceLabel}
              </span>
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={workspaceValue}
              onValueChange={(next) => {
                if (
                  next === 'all' ||
                  next === 'standalone' ||
                  next.startsWith('workspace:')
                )
                  onWorkspaceChange(next as WorkspaceFilter);
              }}
            >
              <DropdownMenuRadioItem value="all">
                {t('sidebar.filterAll')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="standalone">
                {t('sidebar.noWorkspace')}
              </DropdownMenuRadioItem>
              {workspaces.length > 0 && <DropdownMenuSeparator />}
              {workspaces.map((workspace) => {
                const label =
                  workspace.kind === 'live'
                    ? t('sidebar.liveSessions')
                    : workspaceLabel(workspace);
                return (
                  <DropdownMenuRadioItem
                    key={workspace.id}
                    value={`workspace:${workspace.cwd}`}
                  >
                    <span className="min-w-0 truncate" title={label}>
                      {label}
                    </span>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            onGroupChange('workspace');
            onWorkspaceChange('all');
            onChange('updatedAt');
          }}
        >
          {t('sidebar.restoreDefaults')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

import { useMemo, useState } from 'react';
import type { CommandInfo } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { useFilterInput } from '../../hooks/useFilterInput';
import styles from './HelpDialog.module.css';

// 【補足】このファイルの役割: /help に相当するヘルプダイアログの中身。
// App.tsx で DialogShell の子として `<HelpDialog commands={commands} />` の形で描画される。
// 3 つのタブを持つ: 「一般」（キーボードショートカット一覧）、「コマンド」（組み込みスラッシュコマンド）、
// 「カスタムコマンド」（ユーザー/拡張機能などが追加したコマンド）。
// commands はデーモンから受け取った利用可能なスラッシュコマンドの一覧（adapters/types.ts の CommandInfo）。

// 【補足】ユニオン型（文字列リテラル型の和）。この 3 つの文字列以外は代入できない（Java の enum に近い）。
type HelpTab = 'general' | 'commands' | 'custom-commands';

interface HelpDialogProps {
  commands: readonly CommandInfo[];
}

const TABS: Array<{ id: HelpTab; labelKey: string }> = [
  { id: 'general', labelKey: 'help.tab.general' },
  { id: 'commands', labelKey: 'help.tab.commands' },
  { id: 'custom-commands', labelKey: 'help.tab.custom' },
];

// 【補足】組み込みコマンド名の一覧。ここに含まれない名前のコマンドはすべて「カスタム」扱いになる
// （isCustomCommand）。CommandInfo 側の source/displayCategory ではなく名前で判定している点に注意。
// CLI に組み込みコマンドが追加されたらこの集合も更新しないと、カスタムタブに表示されてしまう【推測】。
const BUILT_IN_COMMANDS = new Set([
  'about',
  'agents',
  'approval-mode',
  'arena',
  'auth',
  'branch',
  'btw',
  'bug',
  'clear',
  'compress',
  'context',
  'copy',
  'release',
  'diff',
  'directory',
  'docs',
  'doctor',
  'dream',
  'editor',
  'export',
  'extensions',
  'forget',
  'goal',
  'help',
  'hooks',
  'ide',
  'init',
  'insight',
  'language',
  'lsp',
  'mcp',
  'memory',
  'model',
  'new',
  'permissions',
  'plan',
  'pr',
  'quit',
  'recap',
  'remember',
  'rename',
  'reset',
  'restore',
  'resume',
  'rewind',
  'settings',
  'setup-github',
  'skills',
  'stats',
  'status',
  'statusline',
  'summary',
  'tasks',
  'terminal-setup',
  'theme',
  'tools',
  'trust',
  'vim',
]);

// 【補足】「一般」タブに表示するショートカット。[キー表記, 説明の i18n キー] のタプル（固定長配列）の配列。
const GENERAL_SHORTCUTS: Array<[string, string]> = [
  ['@', 'help.shortcut.addContext'],
  ['!', 'help.shortcut.shell'],
  ['/', 'help.shortcut.commandMenu'],
  ['Tab', 'help.shortcut.completion'],
  ['Esc', 'help.shortcut.cancel'],
  ['Ctrl+J', 'help.shortcut.newline'],
  ['Ctrl+L', 'help.shortcut.clear'],
  ['Ctrl+Y', 'help.shortcut.retry'],
  ['Shift+Tab', 'help.shortcut.approvals'],
  ['Alt+Left/Right', 'help.shortcut.altWords'],
  ['Up/Down', 'help.shortcut.history'],
];

// 【補足】表示用のコマンド書式を作る。例: name='model', argumentHint='<id>' → "/model <id>"。
// argumentHint が無ければ filter(Boolean) で除かれ "/model" だけになる。
function commandSignature(command: CommandInfo): string {
  return [`/${command.name}`, command.argumentHint].filter(Boolean).join(' ');
}

function isCustomCommand(command: CommandInfo): boolean {
  return !BUILT_IN_COMMANDS.has(command.name);
}

// 【補足】コマンド行の右側に出すタグ（「組み込み」/「カスタム」）の翻訳済み文字列を返す。
// `ReturnType<typeof useI18n>['t']` は「useI18n() の戻り値の t プロパティの型」を型レベルで取り出す書き方。
function commandMeta(
  command: CommandInfo,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return isCustomCommand(command)
    ? t('help.commandMeta.custom')
    : t('help.commandMeta.builtIn');
}

// 【補足】タブと検索語でコマンドを絞り込み、名前順に並べる。手順:
// 1. 名前が空、または description が undefined のコマンドを除く
// 2. タブに応じて組み込み/カスタムで振り分ける（'general' は全件だが、実際には呼ばれない）
// 3. 検索語があれば名前・説明・引数ヒントのいずれかに部分一致するものだけ残す（大文字小文字無視）
// 4. localeCompare で名前の辞書順にソートする
function filterCommands(
  commands: readonly CommandInfo[],
  tab: HelpTab,
  query: string,
): CommandInfo[] {
  const normalized = query.trim().toLowerCase();
  return commands
    .filter((command) => command.name && command.description !== undefined)
    .filter((command) => {
      if (tab === 'commands') return !isCustomCommand(command);
      if (tab === 'custom-commands') return isCustomCommand(command);
      return true;
    })
    .filter((command) => {
      if (!normalized) return true;
      return (
        command.name.toLowerCase().includes(normalized) ||
        (command.description ?? '').toLowerCase().includes(normalized) ||
        (command.argumentHint ?? '').toLowerCase().includes(normalized)
      );
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// 【補足】「一般」タブの中身: GENERAL_SHORTCUTS を説明とキーの 2 列で並べるだけ。
function GeneralHelp() {
  const { t } = useI18n();
  return (
    <div className={styles.general}>
      <div className={styles.shortcuts}>
        {GENERAL_SHORTCUTS.map(([key, description]) => (
          <div className={styles.shortcut} key={key}>
            <span className={styles.shortcutDesc}>{t(description)}</span>
            <span className={styles.shortcutKey}>{key}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// 【補足】「コマンド」「カスタムコマンド」タブの中身。各コマンドはカード形式で、クリックすると
// 説明とサブコマンドを展開する。展開できるのは同時に 1 件だけ（expandedCommand に名前を 1 つ保持）。
// 引数の型 `{ commands: ...; tab: ...; query: ... }` は props の型をインラインで書いたもの。
function CommandsHelp({
  commands,
  tab,
  query,
}: {
  commands: readonly CommandInfo[];
  tab: HelpTab;
  query: string;
}) {
  const { t } = useI18n();
  const [expandedCommand, setExpandedCommand] = useState<string | null>(null);
  const visibleCommands = useMemo(
    () => filterCommands(commands, tab, query),
    [commands, query, tab],
  );

  // 【補足】該当コマンドが無いときは、タブに応じた「見つかりません」メッセージを表示する。
  if (visibleCommands.length === 0) {
    return (
      <div className={styles.empty}>
        {tab === 'custom-commands' ? t('help.emptyCustom') : t('help.empty')}
      </div>
    );
  }

  return (
    <div className={styles.commandList}>
      {visibleCommands.map((command) => {
        const expanded = expandedCommand === command.name;
        return (
          <article
            className={`${styles.commandCard} ${
              expanded ? styles.commandCardExpanded : ''
            }`}
            key={command.name}
          >
            <button
              type="button"
              className={styles.commandRow}
              onClick={() => setExpandedCommand(expanded ? null : command.name)}
              aria-expanded={expanded}
            >
              <span className={styles.commandName}>
                {commandSignature(command)}
              </span>
              <span className={styles.commandTag}>
                {commandMeta(command, t)}
              </span>
              <svg
                className={`${styles.chevron} ${
                  expanded ? styles.chevronExpanded : ''
                }`}
                viewBox="0 0 16 16"
                aria-hidden="true"
              >
                <path
                  d="M6 4.5 9.5 8 6 11.5"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {expanded && (
              <div className={styles.commandDetail}>
                {command.description && (
                  <div className={styles.commandDescription}>
                    {command.description}
                  </div>
                )}
                {!!command.subcommands?.length && (
                  <div className={styles.commandSubcommands}>
                    {t('help.subcommands')}: {command.subcommands.join(', ')}
                  </div>
                )}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

// 【補足】ダイアログ本体。タブの状態と検索語を持ち、検索欄は「一般」以外のタブでだけ表示する。
// useFilterInput は IME 変換中の入力を確定まで反映しない検索入力用フック（hooks/useFilterInput.ts）。
export function HelpDialog({ commands }: HelpDialogProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<HelpTab>('general');
  const { filterValue: query, inputProps } = useFilterInput();
  const showSearch = activeTab !== 'general';

  return (
    <div className={styles.dialog}>
      <div className={styles.toolbar}>
        <div className={styles.tabs}>
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`${styles.tab} ${
                tab.id === activeTab ? styles.tabActive : ''
              }`}
              onClick={() => setActiveTab(tab.id)}
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
        {showSearch && (
          <input
            className={styles.search}
            {...inputProps}
            placeholder={t('help.search')}
          />
        )}
      </div>

      {activeTab === 'general' ? (
        <GeneralHelp />
      ) : (
        <CommandsHelp commands={commands} tab={activeTab} query={query} />
      )}
    </div>
  );
}

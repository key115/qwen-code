/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Help content for the OpenTUI renderer (PR1 slice 1), mirroring the original
 * ink `Help` dialog (packages/cli/src/ui/components/Help.tsx): same tabs,
 * same shortcut list, same command grouping/signature/truncation rules — so
 * `/help` output matches the original. The ink dialog renders these with Box
 * widgets; here the identical data is produced as plain lines the OpenTUI
 * backend draws in its help overlay, plus a text formatter for tests.
 *
 * Pure + unit-testable; no renderer imports.
 *
 * 日本語
 * OpenTUI レンダラー用のヘルプ内容（PR1 スライス 1）。元の ink の `Help` ダイアログ
 * （packages/cli/src/ui/components/Help.tsx）を写したもので、同じタブ、同じショートカット一覧、
 * 同じコマンドのグループ分け/シグネチャ/切り詰め規則を使うため、`/help` の出力は元と一致する。
 * ink のダイアログはこれらを Box ウィジェットで描画するが、ここでは同一のデータを、
 * OpenTUI バックエンドがヘルプのオーバーレイ内に描くプレーンな行として生成し、
 * テスト用のテキスト整形関数も併せて提供する。
 *
 * 純粋関数のみで単体テスト可能。レンダラーは import しない。
 */

// 【補足】このファイルの役割: /help オーバーレイの「データとレイアウト計算」部分。
// 描画は help-overlay.tsx（OpenTuiHelpOverlay）が担当し、ここから行データ（HelpLine[]）・
// ショートカット一覧・幅や行数の計算結果を受け取る。opentui-dialog-mount.tsx からも参照される。
// formatHelpText() は全タブをプレーンテキストにまとめたもので、主にテストで使う。

import type { SlashCommand } from '../commands/types.js';
import { t } from '../../i18n/index.js';
import {
  formatSupportedModes,
  getCommandDisplayName,
  getCommandSourceBadge,
  getCommandSourceGroup,
  getCommandSubcommandNames,
} from '../../services/commandMetadata.js';

// 【補足】レイアウト用の定数: 既定幅、ショートカット一覧のキー列の幅、コマンド一覧の最大表示行数、
// フッターに出すドキュメント URL。
export const HELP_DEFAULT_WIDTH = 100;
export const HELP_KEY_COL_WIDTH = 20;
export const HELP_COMMAND_LIST_VISIBLE_LINES = 18;
export const HELP_DOCS_URL = 'https://qwenlm.github.io/qwen-code-docs/';

/**
 * Row budget that keeps the whole overlay on screen. `regionHeight` is the
 * popup region's own budget, which already accounts for the banner, the status
 * bar and the composer — while the overlay is open none of those rows is
 * occupied, the banner living in the scrollbox split the region's height
 * derivation owns. Fixed rows are the overlay's own chrome plus the
 * always-rendered docs footer and key hints: borders (2), vertical padding (2),
 * header (1), footer (1), hints (1) and the three separator margins (3). The
 * tab body receives the remainder, so the footer/hints stay visible at 80x24.
 *
 * 日本語
 * オーバーレイ全体を画面内に収めるための行数の予算。`regionHeight` はポップアップ領域
 * 自体の予算で、バナー・ステータスバー・入力欄の分は既に差し引かれている。オーバーレイを
 * 開いている間はそれらの行はどれも使われず、バナーはスクロールボックス内にあって、その分割は
 * 領域の高さを導出する側が管理している。固定行はオーバーレイ自身の枠飾り（chrome）と、
 * 常に描画されるドキュメントへのフッターおよびキー操作ヒント: 枠線（2）、上下パディング（2）、
 * ヘッダー（1）、フッター（1）、ヒント（1）、3 つの区切り余白（3）。残りをタブ本文に割り当てる
 * ので、80x24 の端末でもフッターとヒントが見えたままになる。
 */
export const HELP_LAYOUT_FIXED_ROWS = 10;

/** Tab-body rows that fit below the header and above the footer/hints. （ヘッダーの下、フッター/ヒントの上に収まるタブ本文の行数） */
export function computeHelpBodyRows(regionHeight: number): number {
  return Math.max(0, regionHeight - HELP_LAYOUT_FIXED_ROWS);
}

export type HelpTab = 'general' | 'commands' | 'custom-commands';

export const HELP_TABS: ReadonlyArray<{ tab: HelpTab; label: string }> = [
  { tab: 'general', label: 'general' },
  { tab: 'commands', label: 'commands' },
  { tab: 'custom-commands', label: 'custom-commands' },
];

export interface HelpShortcut {
  key: string;
  description: string;
}

/** General tab shortcuts — identical list to the original GeneralHelp. （General タブのショートカット。元の GeneralHelp と同一の一覧） */
// 【補足】t() は i18n（多言語化）の翻訳関数。Windows では改行と承認モード切り替えの
// キーが異なるため process.platform で分岐している（理由は端末側のキー入力の制約と【推測】）。
export function getHelpShortcuts(): HelpShortcut[] {
  return [
    { key: '@', description: t('Add files or folders as context') },
    { key: '!', description: t('Run shell commands') },
    { key: '/', description: t('Open command menu') },
    { key: 'Tab', description: t('Accept ghost text or completion') },
    { key: 'Esc Esc', description: t('Clear input or cancel operation') },
    { key: 'Ctrl+L', description: t('Clear the screen') },
    { key: 'Ctrl+Q', description: t('Queue message for the next turn') },
    {
      key: process.platform === 'win32' ? 'Ctrl+Enter' : 'Ctrl+J',
      description: t('Insert a newline'),
    },
    {
      key: process.platform === 'win32' ? 'Tab' : 'Shift+Tab',
      description: t('Cycle approval modes'),
    },
    { key: 'Alt+←/→', description: t('Jump through words') },
    { key: '↑/↓', description: t('Cycle prompt history') },
  ];
}

// 【補足】コマンド一覧の 1 行を表す判別可能ユニオン。group = グループ見出し（件数付き）、
// signature = コマンド名 + 引数ヒント + メタ情報、description = 説明、subcommands = サブコマンド一覧、
// blank = グループ間の空行。help-overlay.tsx が type ごとに色を変えて描画する。
export type HelpLine =
  | { type: 'group'; text: string; count: number }
  | { type: 'signature'; text: string; meta: string }
  | { type: 'description'; text: string }
  | { type: 'subcommands'; text: string }
  | { type: 'blank' };

interface CommandGroup {
  key: string;
  title: string;
  order: number;
  commands: SlashCommand[];
}

/** Identical grouping logic to the original Help dialog. （元の Help ダイアログと同一のグループ分けロジック） */
// 【補足】説明があり非表示（hidden）でないコマンドだけを対象に、出自（組み込み/カスタム/
// スキル/プラグイン/MCP 等）でグループ化する。customOnly=true なら組み込み以外、false なら
// 組み込みのみ。グループは order 順、グループ内はコマンド名の辞書順に並べる。
export function groupHelpCommands(
  commands: readonly SlashCommand[],
  customOnly: boolean,
): CommandGroup[] {
  const groups = new Map<string, CommandGroup>();

  commands
    .filter((cmd) => cmd.description && !cmd.hidden)
    .forEach((cmd) => {
      const group = getCommandSourceGroup(cmd);
      if (customOnly ? group.key === 'built-in' : group.key !== 'built-in') {
        return;
      }
      const existing = groups.get(group.key);
      if (existing) {
        existing.commands.push(cmd);
      } else {
        groups.set(group.key, {
          key: group.key,
          title: group.title,
          order: group.order,
          commands: [cmd],
        });
      }
    });

  return Array.from(groups.values())
    .sort((a, b) => a.order - b.order)
    .map((group) => ({
      ...group,
      commands: group.commands.sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

/**
 * Ellipsis truncation shared by the help overlay and its plain-text
 * formatter (identical semantics to the ink Help dialog's `truncateText`).
 *
 * 日本語
 * ヘルプのオーバーレイとそのプレーンテキスト整形で共有する、省略記号（…）付きの切り詰め
 * （ink の Help ダイアログの `truncateText` と同じ意味論）。
 */
export function truncateHelpText(text: string, maxLength: number): string {
  if (maxLength <= 1 || text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}

/**
 * Width layout for the help overlay (parity of the ink Help dialog, which
 * receives the live main-area width and clamps it to at least 72):
 *
 *  - `safeWidth` is the outer border-box width;
 *  - the General tab's shortcut grid draws two FIXED-width columns of
 *    `colWidth` (ink: `Math.floor((bodyWidth - 2) / 2)`, bodyWidth =
 *    safeWidth - 6 for borders + horizontal padding) instead of flex-grow
 *    columns, which overlapped each other below ~100 columns;
 *  - descriptions truncate with an ellipsis to `descWidth` exactly like
 *    ink's ShortcutRow (`width - KEY_COL_WIDTH - 1`), so narrow terminals
 *    stay clean instead of wrapping rows out of the capped body window.
 *
 * 日本語
 * ヘルプのオーバーレイの幅レイアウト（ink の Help ダイアログと同等。ink は実際のメイン領域の
 * 幅を受け取り、最低 72 に切り上げる）:
 *
 *  - `safeWidth` は外側の枠を含む幅;
 *  - General タブのショートカット格子は、伸縮（flex-grow）する列ではなく、`colWidth` の
 *    「固定幅」の列を 2 つ描く（ink: `Math.floor((bodyWidth - 2) / 2)`、bodyWidth =
 *    safeWidth - 6 で、枠線 + 左右パディングの分を引く）。伸縮列だと約 100 桁未満で
 *    列同士が重なっていた;
 *  - 説明文は ink の ShortcutRow（`width - KEY_COL_WIDTH - 1`）とまったく同じく `descWidth` で
 *    省略記号付きに切り詰める。これにより狭い端末でも、行が折り返して上限付きの本文領域から
 *    はみ出すことなく、表示が崩れない。
 */
export interface HelpWidthLayout {
  safeWidth: number;
  bodyWidth: number;
  colWidth: number;
  descWidth: number;
}

export function computeHelpWidthLayout(
  availableWidth: number,
): HelpWidthLayout {
  const safeWidth = Math.max(72, availableWidth);
  const bodyWidth = safeWidth - 6;
  const colWidth = Math.floor((bodyWidth - 2) / 2);
  const descWidth = colWidth - HELP_KEY_COL_WIDTH - 1;
  return {
    safeWidth,
    bodyWidth,
    colWidth,
    descWidth,
  };
}

/** Same line model as the original CommandsHelp (signature/meta/desc/subs). （元の CommandsHelp と同じ行モデル: シグネチャ/メタ情報/説明/サブコマンド） */
// 【補足】1 コマンドあたり signature 行（幅の 42% で切り詰め）、description 行、
// subcommands 行（あれば）を出す。メタ情報は出自バッジ・対応モード・モデルから呼べるか（[model]）。
// グループ間には blank 行を挟む。
function buildCommandLines(groups: CommandGroup[], width: number): HelpLine[] {
  const lines: HelpLine[] = [];
  groups.forEach((group, groupIndex) => {
    lines.push({
      type: 'group',
      text: group.title,
      count: group.commands.length,
    });
    group.commands.forEach((cmd) => {
      const badge = getCommandSourceBadge(cmd);
      const name = getCommandDisplayName(cmd, {
        prefix: '/',
        includeAliases: false,
      });
      const signature = [name, cmd.argumentHint].filter(Boolean).join(' ');
      const meta = [
        badge,
        formatSupportedModes(cmd),
        cmd.modelInvocable ? '[model]' : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      lines.push({
        type: 'signature',
        text: truncateHelpText(signature, Math.floor(width * 0.42)),
        meta,
      });
      if (cmd.description) {
        lines.push({
          type: 'description',
          text: truncateHelpText(cmd.description, Math.max(20, width - 4)),
        });
      }
      const subcommands = getCommandSubcommandNames(cmd);
      if (subcommands.length > 0) {
        const descWidth = Math.max(20, width - 4);
        lines.push({
          type: 'subcommands',
          text: `${t('subcommands:')} ${truncateHelpText(subcommands.join(', '), descWidth - 13)}`,
        });
      }
    });
    if (groupIndex < groups.length - 1) {
      lines.push({ type: 'blank' });
    }
  });
  return lines;
}

/** Commands tab lines (built-in commands), widths mirroring the dialog. （Commands タブの行（組み込みコマンド）。幅はダイアログと同じ計算） */
export function buildHelpCommandsLines(
  commands: readonly SlashCommand[],
  width: number = HELP_DEFAULT_WIDTH,
): HelpLine[] {
  const safeWidth = Math.max(72, width);
  const bodyWidth = safeWidth - 6;
  return buildCommandLines(groupHelpCommands(commands, false), bodyWidth);
}

/** Custom-commands tab lines (everything except built-ins). （Custom-commands タブの行。組み込み以外すべて） */
export function buildHelpCustomCommandLines(
  commands: readonly SlashCommand[],
  width: number = HELP_DEFAULT_WIDTH,
): HelpLine[] {
  const safeWidth = Math.max(72, width);
  const bodyWidth = safeWidth - 6;
  return buildCommandLines(groupHelpCommands(commands, true), bodyWidth);
}

/**
 * Rows the commands tabs spend on their own chrome inside the body budget:
 * the intro line, the gap under it, the gap above the scroll hint, and the
 * hint itself.
 *
 * 日本語
 * コマンド系タブが本文の予算内で自身の枠飾りに使う行数: 導入文の行、その下の空き、
 * スクロールヒントの上の空き、ヒント自体。
 */
export const HELP_COMMANDS_TAB_CHROME_ROWS = 4;

/**
 * Command-list rows that fit beside that chrome. The body box clips at
 * `bodyRows`, and yoga resolves the overflow by dropping the intro line's
 * bottom margin and clipping the hint away, so the window must not claim rows
 * the chrome also needs.
 *
 * 日本語
 * その枠飾りと並んで収まるコマンド一覧の行数。本文の箱は `bodyRows` で切り取られ、
 * はみ出した分を yoga（レイアウトエンジン）は導入文の下余白を削り、ヒントを切り落とす
 * ことで解決してしまう。そのため一覧の表示窓が、枠飾りも必要とする行を奪ってはならない。
 * 【補足】結果は 1 以上、HELP_COMMAND_LIST_VISIBLE_LINES（18）以下に収める。
 */
export function helpCommandWindowRows(bodyRows: number): number {
  return Math.max(
    1,
    Math.min(
      HELP_COMMAND_LIST_VISIBLE_LINES,
      bodyRows - HELP_COMMANDS_TAB_CHROME_ROWS,
    ),
  );
}

/** Largest scroll offset that still moves the visible window. （表示窓を動かせる最大のスクロール位置） */
export function helpScrollMax(
  lines: readonly HelpLine[],
  windowRows: number,
): number {
  return Math.max(0, lines.length - windowRows);
}

function shortcutLine(shortcut: HelpShortcut): string {
  const key = shortcut.key.padEnd(HELP_KEY_COL_WIDTH);
  return `${key}${shortcut.description}`;
}

/**
 * Full `/help` output as plain text — all three tabs plus the dialog footer,
 * matching the original Help dialog's content.
 *
 * 日本語
 * `/help` の出力全体をプレーンテキストにしたもの。3 つのタブすべてとダイアログのフッターを含み、
 * 元の Help ダイアログの内容と一致する。
 * 【補足】現在のソースでは本番コードからの呼び出しは無く、help-content.test.ts と
 * slash-dispatch.test.ts で /help の内容を検証するために使われている。
 */
export function formatHelpText(
  commands: readonly SlashCommand[],
  width: number = HELP_DEFAULT_WIDTH,
): string {
  const out: string[] = [];
  const tabLabels = HELP_TABS.map(({ tab, label }) =>
    tab === 'general' ? `[${t(label)}]` : ` ${t(label)} `,
  );
  out.push(`Qwen Code ${tabLabels.join('')}`);

  out.push('');
  out.push(
    t(
      'Qwen Code understands your codebase, makes edits with your permission, and executes commands right from your terminal.',
    ),
  );
  out.push('');
  out.push(t('Shortcuts'));
  for (const shortcut of getHelpShortcuts()) {
    out.push(`  ${shortcutLine(shortcut)}`);
  }

  out.push('');
  out.push(t('Browse built-in commands:'));
  for (const line of buildHelpCommandsLines(commands, width)) {
    out.push(renderHelpLine(line));
  }

  out.push('');
  const customLines = buildHelpCustomCommandLines(commands, width);
  if (customLines.length > 0) {
    out.push(t('Browse custom, skill, plugin, and MCP commands:'));
    for (const line of customLines) {
      out.push(renderHelpLine(line));
    }
    out.push('');
  }

  out.push(`${t('For more help:')} ${HELP_DOCS_URL}`);
  out.push(t('Tab/Shift+Tab to switch tabs  ·  Esc to cancel'));
  return out.join('\n');
}

/** Renders one command-list line as plain text (for overlay + text output). （コマンド一覧の 1 行をプレーンテキストにする。オーバーレイとテキスト出力の両方で使う） */
export function renderHelpLine(line: HelpLine): string {
  switch (line.type) {
    case 'group':
      return `${line.text} (${line.count})`;
    case 'signature':
      return ` ${line.text}${line.meta ? ` ${line.meta}` : ''}`;
    case 'description':
      return `    ${line.text}`;
    case 'subcommands':
      return `    ${line.text}`;
    case 'blank':
      return ' ';
    default:
      return '';
  }
}

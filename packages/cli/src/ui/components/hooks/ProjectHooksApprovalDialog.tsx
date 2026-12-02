/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースの .qwen/settings.json にフック定義があるとき、起動時に
// 「このプロジェクトのフックを実行してよいか」をユーザーに尋ねる承認ダイアログ（セキュリティ上の確認）。
// - 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（uiState.isProjectHooksApprovalDialogOpen のとき）。
//   承認状態の管理は packages/cli/src/ui/hooks/use-project-hooks-approval.ts、承認内容の保存・照合は
//   packages/cli/src/config/hook-approvals.ts が担う。
// - 端末の高さが足りなくても選択肢（Approve / Reject）が画面外に押し出されないよう、説明文とフック一覧の
//   行数を計算して切り詰めるレイアウト関数を持つ。これらは OpenTUI 版レンダラー
//   （packages/cli/src/ui/opentui/dialogs-confirm.tsx）からも共有され、両方で同じ表示になる。
import { Box, Text } from 'ink';
import type React from 'react';
import { theme } from '../../semantic-colors.js';
import type { RadioSelectItem } from '../shared/RadioButtonSelect.js';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { fitHookLine, fitHookLines } from '../../../config/hook-approvals.js';
import { getCachedStringWidth } from '../../utils/textUtils.js';

// 【補足】ユーザーの選択結果。TS の enum は Java の enum に似るが、ここでは各メンバーが文字列値を持つ（string enum）。
export enum ProjectHooksApprovalChoice {
  APPROVE = 'approve',
  REJECT = 'reject',
  /** Esc: no decision is stored, so the next start asks again. （Esc: 判断は保存されないため、次回起動時に再度確認される） */
  DISMISS = 'dismiss',
}

// English-only, like the MCP server approval dialog.
// 日本語: MCP サーバー承認ダイアログと同様に英語のみ（翻訳しない）。
// 【補足】そのためタイトル・説明文は t() を通さない定数になっている。説明文は、承認するとフックが
// ユーザー権限で実行されること、承認は設定内容と .env ファイルに結び付けられ変更時は再確認されることを伝える。
export const PROJECT_HOOKS_DIALOG_TITLE =
  'Untrusted hooks in .qwen/settings.json';
export const PROJECT_HOOKS_DIALOG_DESCRIPTION =
  "This workspace declares hooks: commands Qwen Code runs on events such as session start or before a tool call. Approving lets them run with your privileges. Approval is bound to this exact configuration and the workspace's .env files — if either changes, you will be asked again.";

/** Rows besides the title and description: border, padding, two margins, two options, the Esc hint. （タイトルと説明以外で常に必要な行数: 枠線、パディング、2 つのマージン、2 つの選択肢、Esc のヒント） */
const PROJECT_HOOKS_DIALOG_FIXED_ROWS = 9;

/** The dialog's text width: main area (terminal less 4, at most 100) less margin, border and padding. （ダイアログ内のテキスト幅: メイン領域（端末幅 - 4、最大 100）からマージン・枠線・パディングを引いた値） */
function dialogTextWidth(terminalWidth: number): number {
  return Math.max(1, Math.min(terminalWidth - 4, 100) - 5);
}

/** `text` word-wrapped at `width` columns; the row count chrome budgets with. （`text` を `width` 桁で単語単位に折り返した行の配列。周辺部（chrome）の行数見積もりに使う） */
// 【補足】空白で単語に分け、表示幅（全角文字は 2 桁）で詰めていく。Ink の実際の折り返しに近い行数を見積もるため【推測】。
// getCachedStringWidth は文字列の端末上の表示幅を返す（文字数ではない点に注意）。
function wrapRows(text: string, width: number): string[] {
  const rows: string[] = [];
  let current = '';
  let used = 0;
  for (const word of text.split(' ')) {
    const w = getCachedStringWidth(word);
    if (used > 0 && used + 1 + w > width) {
      rows.push(current);
      current = '';
      used = 0;
    }
    current += (used > 0 ? ' ' : '') + word;
    used += (used > 0 ? 1 : 0) + w;
    // A word wider than the frame spans rows; the remainder stays for the
    // next word.
    // 日本語: 枠より幅の広い単語は複数行にまたがる。余りは次の単語のために残す。
    // 【補足】幅を超えた分を 1 文字ずつ表示幅を数えて切り出す。1 文字も入らない場合（cut === 0）は無限ループを避けるため全体を出す。
    while (used > width) {
      let cut = 0;
      let columns = 0;
      for (const ch of current) {
        const cw = getCachedStringWidth(ch);
        if (columns + cw > width) break;
        columns += cw;
        cut += ch.length;
      }
      if (cut === 0) cut = current.length;
      rows.push(current.slice(0, cut));
      current = current.slice(cut);
      used -= width;
    }
  }
  rows.push(current);
  return rows;
}

/** Rows `text` takes when word-wrapped at `width` columns. （`text` を `width` 桁で単語単位に折り返したときの行数） */
function wrappedRows(text: string, width: number): number {
  return wrapRows(text, width).length;
}

/**
 * Description rows the frame can show while the options stay on screen: the
 * fixed chrome and title win, and one row stays for the hook list.
 *
 * 日本語
 * 選択肢を画面内に残したまま、枠内に表示できる説明文の行数。固定の周辺部とタイトルが優先され、
 * フック一覧のために 1 行を残す。
 */
function descriptionRowBudget(
  titleRows: number,
  availableHeight: number,
): number {
  return Math.max(
    0,
    availableHeight - PROJECT_HOOKS_DIALOG_FIXED_ROWS - titleRows - 1,
  );
}

/**
 * The description cut to the rows the chrome leaves, so a short terminal
 * clips it instead of the Reject option; '' when no row fits. Both renderers
 * show this exact text, matching the chrome `layoutProjectHooksLines` budgets.
 *
 * 日本語
 * 周辺部が残した行数に合わせて切り詰めた説明文。高さの低い端末では Reject の選択肢ではなく説明文の方が
 * 切られるようにする。1 行も入らなければ ''。両方のレンダラー（Ink 版と OpenTUI 版）がこの文字列をそのまま
 * 表示し、`layoutProjectHooksLines` が見積もる周辺部の行数と一致させる。
 * 【補足】availableHeight が undefined（高さ制限なし）の場合は説明文をそのまま返す。
 */
export function fitProjectHooksDescription(
  description: string,
  terminalWidth: number,
  availableHeight: number | undefined,
): string {
  if (availableHeight === undefined) return description;
  const width = dialogTextWidth(terminalWidth);
  const budget = descriptionRowBudget(
    wrappedRows(PROJECT_HOOKS_DIALOG_TITLE, width),
    availableHeight,
  );
  return wrapRows(description, width).slice(0, budget).join('\n');
}

/**
 * The hook rows both renderers show: the list capped to the rows the header
 * leaves at this width, so the options stay on screen, and each row cut to
 * the dialog's text width with a marker instead of a silent clip.
 *
 * 日本語
 * 両方のレンダラーが表示するフックの行。選択肢が画面内に残るよう、この幅でヘッダーが残した行数に一覧を制限し、
 * 各行はダイアログのテキスト幅で切り詰める。黙って切るのではなく、切ったことを示す目印を付ける。
 * 【補足】header は [タイトル, 説明文...]。行数超過時は fitHookLines() が「… and N more」行に置き換え、
 * 各行の幅超過は fitHookLine() が「… [+N chars]」を付けて切る（どちらも config/hook-approvals.ts）。
 */
export function layoutProjectHooksLines(
  lines: readonly string[],
  header: readonly string[],
  terminalWidth: number,
  availableHeight: number | undefined,
): readonly string[] {
  const width = dialogTextWidth(terminalWidth);
  const titleRows = wrappedRows(header[0], width);
  const descriptionRows = header
    .slice(1)
    .reduce((rows, text) => rows + wrappedRows(text, width), 0);
  const budget =
    availableHeight === undefined
      ? undefined
      : descriptionRowBudget(titleRows, availableHeight);
  // On a short terminal the options win: the description shrinks first, then
  // the list to its `… and N more` row, rather than push them out of the
  // frame.
  // 日本語: 高さの低い端末では選択肢が優先される。選択肢を枠外に押し出すのではなく、まず説明文が縮み、
  // 次に一覧が `… and N more` の行まで縮む。
  const chrome =
    PROJECT_HOOKS_DIALOG_FIXED_ROWS +
    titleRows +
    (budget === undefined
      ? descriptionRows
      : Math.min(descriptionRows, budget));
  const shown =
    availableHeight === undefined
      ? lines
      : fitHookLines(lines, availableHeight - chrome);
  // Rows are indented by two columns.
  // 日本語: 各行は 2 桁インデントされるので、その分を幅から引く。
  return shown.map((line) => fitHookLine(line, width - 2));
}

interface ProjectHooksApprovalDialogProps {
  /** One line per configured hook, e.g. `SessionStart  ./setup.sh`. （設定されたフック 1 件につき 1 行。例: `SessionStart  ./setup.sh`） */
  lines: string[];
  terminalWidth: number;
  availableTerminalHeight?: number;
  onSelect: (choice: ProjectHooksApprovalChoice) => void;
}

// 【補足】ダイアログ本体。Esc は「保留」（DISMISS）として扱い、Approve/Reject は RadioButtonSelect の選択で返す。
// 選択結果は onSelect（DialogManager から uiActions.handleProjectHooksApprovalSelect）で親へ通知される。
export const ProjectHooksApprovalDialog: React.FC<
  ProjectHooksApprovalDialogProps
> = ({ lines, terminalWidth, availableTerminalHeight, onSelect }) => {
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(ProjectHooksApprovalChoice.DISMISS);
      }
    },
    { isActive: true },
  );

  const options: Array<RadioSelectItem<ProjectHooksApprovalChoice>> = [
    {
      label: 'Approve these hooks',
      value: ProjectHooksApprovalChoice.APPROVE,
      key: 'approve',
    },
    {
      label: 'Reject',
      value: ProjectHooksApprovalChoice.REJECT,
      key: 'reject',
    },
  ];
  const shown = layoutProjectHooksLines(
    lines,
    [PROJECT_HOOKS_DIALOG_TITLE, PROJECT_HOOKS_DIALOG_DESCRIPTION],
    terminalWidth,
    availableTerminalHeight,
  );
  const description = fitProjectHooksDescription(
    PROJECT_HOOKS_DIALOG_DESCRIPTION,
    terminalWidth,
    availableTerminalHeight,
  );

  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.status.warning}
        padding={1}
        width="100%"
        marginLeft={1}
      >
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            {PROJECT_HOOKS_DIALOG_TITLE}
          </Text>
          {description !== '' && (
            <Text color={theme.text.primary}>{description}</Text>
          )}
        </Box>

        <Box flexDirection="column" marginBottom={1}>
          {shown.map((line, index) => (
            <Text
              key={`${index}-${line}`}
              color={theme.text.primary}
              wrap="truncate"
            >
              {`  ${line}`}
            </Text>
          ))}
        </Box>

        <RadioButtonSelect items={options} onSelect={onSelect} isFocused />
        <Text color={theme.text.secondary}>Esc to decide later</Text>
      </Box>
    </Box>
  );
};

/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/permissions` dialog
 * (ui/components/PermissionsDialog.tsx): the Allow/Ask/Deny/Workspace tab
 * bar, the type-to-search rule list ("Add a new rule…" first), the
 * add-rule → scope-select and delete-confirm flows, and the workspace
 * directory views (initial dirs inline, "Add directory…" entry, remove
 * confirm). Rule parsing reuses the original core `parseRule`; fs-based
 * directory validation is a pure exported helper. Mutation is the
 * backend's job — the dialog reports intents through callbacks.
 *
 * 日本語
 * ink 版 `/permissions` ダイアログ（ui/components/PermissionsDialog.tsx）の OpenTUI 版:
 * Allow/Ask/Deny/Workspace のタブバー、入力で絞り込めるルール一覧（先頭に「Add a new rule…」）、
 * ルール追加 → 保存先スコープ選択の流れと削除確認の流れ、そしてワークスペースのディレクトリ画面
 * （起動時のディレクトリはインラインで表示、「Add directory…」項目、削除確認）を備える。
 * ルールの解析は元の core の `parseRule` を再利用し、ファイルシステムを使うディレクトリ検証は
 * export された純粋なヘルパーにしている。実際の変更はバックエンドの仕事で、ダイアログは
 * コールバックを通じて「何をしたいか（意図）」を伝えるだけ。
 */

// 【補足】このファイルの役割: ツール実行の権限ルール（例: `Bash(ls:*)` を常に許可）と、ワークスペースに
// 含める信頼済みディレクトリを管理する `/permissions` ダイアログ。
//  - 画面（view）は 7 種類の状態機械: rule-list → add-rule-input → add-rule-scope、rule-list → delete-confirm、
//    ws-dir-list → ws-add-dir-input、ws-dir-list → ws-remove-confirm。
//  - 権限ルールは core の permissions/rule-parser.ts の parseRule で検証する（構文エラーならその場で表示）。
//  - ルールやディレクトリの追加・削除は onAddRule / onDeleteRule / onAddDirectory / onRemoveDirectory で
//    呼び出し元（opentui-dialog-mount.tsx → dialog-data.ts）に委ね、設定ファイルへの保存はそちらで行う。
//  - ディレクトリ入力では Tab で fs.readdirSync によるパス補完を行う。
// セキュリティ上重要: ここで許可したルールは、ツール実行時に確認なしで実行されるかどうかを左右する。

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { useMemo, useState } from 'react';
import { decodePasteBytes } from '@opentui/core';
import { useKeyboard, usePaste, useTerminalDimensions } from '@opentui/react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import { SettingScope } from '../../config/settings.js';
import { Command, keyMatchers } from '../keyMatchers.js';
import { parseRule } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import { isPathWithinRoot } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import { toOriginalKey } from './key-map.js';
import { useLineEdit, windowLineAtCaret } from './line-edit.js';
import { isPrintableKeyInput } from './input-prompt-key.js';
import { normalizePastedText } from './input-prompt-model.js';
import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';
import {
  matchesSearchQuery,
  regionListWindow,
  wrappedRows,
} from './dialogs-core.js';
import {
  DialogFrame,
  DialogSelect,
  DialogTabBar,
  FooterHint,
  dialogAreaWidth,
  useDialogSelect,
} from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';

import {
  clipToWidth,
  cpLen,
  getCachedStringWidth,
  sanitizeTerminalLine,
  truncateToWidth,
} from '../utils/textUtils.js';

// 【補足】ディレクトリ入力欄の補完候補を返す（最大 6 件）。
// 手順: `~` をホームディレクトリに展開 → 末尾が区切り文字ならそのディレクトリ内を、そうでなければ
// 親ディレクトリ内で basename が前方一致するものを探す → 隠しディレクトリ（`.` 始まり）を除外。
// 読み取りに失敗（存在しない・権限なし）したら空配列を返す。同期 I/O だが入力のたびに数件読むだけなので許容している【推測】。
function directoryCompletions(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const expanded = trimmed.startsWith('~')
    ? trimmed.replace(/^~/, os.homedir())
    : trimmed;
  const endsWithSep = expanded.endsWith('/') || expanded.endsWith(nodePath.sep);
  const searchDir = endsWithSep ? expanded : nodePath.dirname(expanded);
  const prefix = endsWithSep ? '' : nodePath.basename(expanded);
  try {
    return fs
      .readdirSync(searchDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name.startsWith(prefix) &&
          !entry.name.startsWith('.'),
      )
      .map((entry) => nodePath.join(searchDir, entry.name))
      .slice(0, 6);
  } catch {
    return [];
  }
}

// 【補足】1 行入力欄の表示部品。windowLineAtCaret（line-edit.ts）でカーソル周辺が幅に収まるよう切り出し、
// カーソル位置の文字をアクセント色の背景で描いて疑似カーソルにする。値が空ならプレースホルダーを薄く表示する。
// sanitizeTerminalLine で制御文字などを除去し、端末エスケープシーケンスの混入を防ぐ。
function PermissionInput({
  value,
  caret,
  placeholder,
  width,
}: {
  value: string;
  caret: number;
  placeholder: string;
  width: number;
}) {
  if (width < 1) return null;
  const spans = windowLineAtCaret({ text: value, cursor: caret }, width);
  const before = sanitizeTerminalLine(spans.before);
  const after = value
    ? sanitizeTerminalLine(spans.after)
    : truncateToWidth(placeholder, Math.max(0, width - 1));
  return (
    <box id="screen-reader-input-line" flexDirection="row">
      {before ? <text fg={C.text}>{before}</text> : null}
      <text bg={C.accent}>{sanitizeTerminalLine(spans.at) || ' '}</text>
      {after ? <text fg={value ? C.text : C.dim}>{after}</text> : null}
    </box>
  );
}

// 【補足】タブ ID。allow（確認なしで許可）/ ask（毎回確認）/ deny（拒否）はルールの種類、
// workspace はディレクトリ管理タブ。
export type PermissionsTabId = 'allow' | 'ask' | 'deny' | 'workspace';

export interface PermissionsTabDef {
  id: PermissionsTabId;
  label: string;
  description: string;
}

/** Parity of getTabs() in PermissionsDialog.tsx. （PermissionsDialog.tsx の getTabs() と同等） */
export function getPermissionsTabs(): PermissionsTabDef[] {
  return [
    {
      id: 'allow',
      label: t('Allow'),
      description: t("Qwen Code won't ask before using allowed tools."),
    },
    {
      id: 'ask',
      label: t('Ask'),
      description: t('Qwen Code will ask before using these tools.'),
    },
    {
      id: 'deny',
      label: t('Deny'),
      description: t('Qwen Code is not allowed to use denied tools.'),
    },
    {
      id: 'workspace',
      label: t('Workspace'),
      description: t('Manage trusted directories for this workspace.'),
    },
  ];
}

/** Parity of describeRule in PermissionsDialog.tsx. （PermissionsDialog.tsx の describeRule と同等） */
// 【補足】ルール文字列を人が読める説明に変換する。正規表現で「ツール名」と「括弧内の指定子」に分解する:
//  例: "WebFetch" → 「Any use of the WebFetch tool」、"Bash(ls:*)" → 「Bash commands matching 'ls:*'」
// `match[1]!` の `!` は非 null アサーション（ここでは必ず値があると TypeScript に伝える）。
export function describePermissionRule(raw: string): string {
  const match = raw.match(/^([^(]+?)(?:\((.+)\))?$/);
  if (!match) return raw;
  const toolName = match[1]!.trim();
  const specifier = match[2]?.trim();
  if (!specifier) {
    return t('Any use of the {{tool}} tool', { tool: toolName });
  }
  return t("{{tool}} commands matching '{{pattern}}'", {
    tool: toolName,
    pattern: specifier,
  });
}

/** Parity of scopeLabel in PermissionsDialog.tsx. （PermissionsDialog.tsx の scopeLabel と同等。ルールの出所を表示用の文言にする） */
export function permissionScopeLabel(scope: string): string {
  switch (scope) {
    case 'user':
      return t('From user settings');
    case 'workspace':
      return t('From project settings');
    case 'session':
      return t('From session');
    default:
      return scope;
  }
}

/** Parity of getPermScopeItems in PermissionsDialog.tsx. （PermissionsDialog.tsx の getPermScopeItems と同等。新しいルールの保存先の選択肢: プロジェクト設定か、ユーザー設定か） */
export function getPermissionScopeItems(): Array<{
  label: string;
  description: string;
  value: SettingScope;
  key: string;
}> {
  return [
    {
      label: t('Project settings'),
      description: t('Checked in at .qwen/settings.json'),
      value: SettingScope.Workspace,
      key: 'project',
    },
    {
      label: t('User settings'),
      description: t('Saved in at ~/.qwen/settings.json'),
      value: SettingScope.User,
      key: 'user',
    },
  ];
}

// 【補足】一覧に表示する 1 件の権限ルール。raw はルール文字列そのもの、scope は出所（'user' / 'workspace' / 'session'）。
// dialog-data.ts が設定から組み立てて渡す。
export interface PermissionRuleEntry {
  raw: string;
  toolName: string;
  type: 'allow' | 'ask' | 'deny';
  scope: string;
}

/** The workspace-directory add validation, exactly as the ink dialog runs it. （ワークスペースへのディレクトリ追加時の検証。ink 版ダイアログとまったく同じ手順で行う） */
// 【補足】手順: 空入力 → error: ''（何も表示しない）/ `~` 展開と絶対パス化 / 存在確認 / ディレクトリか確認 /
// realpathSync でシンボリックリンクを解決 / 既に登録済みか / 既存ディレクトリの配下か（isPathWithinRoot）。
// 問題がなければ { resolved: 解決済みパス } を返す。戻り値はエラーか結果のどちらかを持つオブジェクト。
export function validateWorkspaceDirectory(
  input: string,
  currentDirectories: readonly string[],
): { error?: string; resolved?: string } {
  const trimmed = input.trim();
  if (!trimmed) return { error: '' };

  const expanded = trimmed.startsWith('~')
    ? trimmed.replace(/^~/, os.homedir())
    : trimmed;
  const absoluteExpanded = nodePath.isAbsolute(expanded)
    ? expanded
    : nodePath.resolve(expanded);

  if (!fs.existsSync(absoluteExpanded)) {
    return { error: t('Directory does not exist.') };
  }
  if (!fs.statSync(absoluteExpanded).isDirectory()) {
    return { error: t('Path is not a directory.') };
  }

  let resolved: string;
  try {
    resolved = fs.realpathSync(absoluteExpanded);
  } catch {
    resolved = absoluteExpanded;
  }

  if (currentDirectories.includes(resolved)) {
    return { error: t('This directory is already in the workspace.') };
  }
  for (const existingDir of currentDirectories) {
    if (isPathWithinRoot(resolved, existingDir)) {
      return {
        error: t('Already covered by existing directory: {{dir}}', {
          dir: existingDir,
        }),
      };
    }
  }
  return { resolved };
}

type PermissionsView =
  | 'rule-list'
  | 'add-rule-input'
  | 'add-rule-scope'
  | 'delete-confirm'
  | 'ws-dir-list'
  | 'ws-add-dir-input'
  | 'ws-remove-confirm';

export interface OpenTuiPermissionsDialogProps {
  rules: readonly PermissionRuleEntry[];
  directories: readonly string[];
  initialDirectories: readonly string[];
  onAddRule: (
    ruleText: string,
    type: PermissionRuleEntry['type'],
    scope: SettingScope,
  ) => void;
  onDeleteRule: (raw: string, type: PermissionRuleEntry['type']) => void;
  onAddDirectory: (resolvedDir: string) => void;
  onRemoveDirectory: (dir: string) => void;
  onExit: () => void;
  /**
   * The popup region's row budget. The rule and directory lists window from
   * it rather than painting a constant fifteen rows, so a short region's
   * clip never hides a row the digits and Enter can still commit.
   *
   * 日本語
   * ポップアップ領域の行数予算。ルール一覧とディレクトリ一覧は一定の 15 行を描画するのではなく
   * この値から窓を決める。そのため、低い領域のクリップが、数字キーや Enter でまだ確定できてしまう行を
   * 隠すことはない。
   */
  availableTerminalHeight?: number;
}

// 【補足】ダイアログ本体。props の rules / directories は呼び出し元が最新の設定から渡し直す
// （このコンポーネント自身は設定を書き換えず、コールバックで意図を伝えるだけ）。
export function OpenTuiPermissionsDialog(props: OpenTuiPermissionsDialogProps) {
  const {
    rules,
    directories,
    initialDirectories,
    onAddRule,
    onDeleteRule,
    onAddDirectory,
    onRemoveDirectory,
    onExit,
  } = props;

  const { width } = useTerminalDimensions();
  // These views are bare boxes — no DialogFrame — so every run inside them
  // is charged and clipped against the region's own width.
  // 日本語: これらの画面は DialogFrame を使わない素の箱なので、中のすべての文字列は領域そのものの幅で
  // 行数を計上し、切り詰める。
  const areaWidth = dialogAreaWidth(width);
  const tabs = getPermissionsTabs();
  const {
    cursor: activeTabIndex,
    cursorRef: tabIndexRef,
    setCursor: setActiveTabIndex,
  } = useBatchSafeCursor();
  const activeTab = tabs[activeTabIndex]!;
  // 【補足】useBatchSafeState / useBatchSafeCursor（batch-cursor.ts）は state と ref に同時に書き込むフック。
  // 貼り付けや高速入力で複数のキーが 1 回の描画の間に届いても、ハンドラーが ref から最新値を読めるようにする。
  const {
    value: view,
    ref: viewRef,
    setValue: setView,
  } = useBatchSafeState<PermissionsView>('rule-list');
  const [searchQuery, setSearchQuery] = useState('');
  // Enter lands in the same burst as the characters typed into the field, so
  // the handler submits the ref rather than the pre-burst render value.
  // 日本語: Enter は入力欄に打ち込まれた文字と同じ連続入力の中で届くので、ハンドラーは連続入力前の
  // 描画時の値ではなく ref の値を送信する。
  const { value: newRuleInput, setValue: setNewRuleInput } =
    useBatchSafeState('');
  const [ruleInputError, setRuleInputError] = useState('');
  const [pendingRuleText, setPendingRuleText] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<PermissionRuleEntry | null>(
    null,
  );
  const { value: newDirInput, setValue: setNewDirInput } =
    useBatchSafeState('');
  const [dirInputError, setDirInputError] = useState('');
  const [removeDirTarget, setRemoveDirTarget] = useState<string | null>(null);
  const {
    cursor: completionIndex,
    cursorRef: completionIndexRef,
    setCursor: setCompletionIndex,
  } = useBatchSafeCursor();
  // 【補足】useLineEdit（line-edit.ts）は 1 行入力欄のカーソル移動・挿入・削除を扱うフック。第 3 引数 mountKey が
  // 変わると入力欄を「新しくマウントされた」ものとして扱い、カーソルを値の末尾に置く。ディレクトリ入力では
  // dirInputEpoch を混ぜており、Tab で補完を確定したときにカーソルを末尾へ移すために使う。
  const ruleLine = useLineEdit(
    newRuleInput,
    (text) => {
      setNewRuleInput(text);
      setRuleInputError('');
    },
    view === 'add-rule-input',
  );
  const [dirInputEpoch, setDirInputEpoch] = useState(0);
  const dirLine = useLineEdit(
    newDirInput,
    (text) => {
      setNewDirInput(text);
      setDirInputError('');
      setCompletionIndex(0);
    },
    `${view === 'ws-add-dir-input'}:${dirInputEpoch}`,
  );
  const completions = useMemo(
    () =>
      view === 'ws-add-dir-input' ? directoryCompletions(newDirInput) : [],
    [newDirInput, view],
  );

  // 【補足】表示用データの組み立て: 現在のタブの種類のルールだけを取り出し、検索語で絞り込み、
  // 先頭に「Add a new rule…」の特別な行（value '__add__'）を置く。ディレクトリ一覧も同様に先頭に
  // 「Add directory…」を置き、起動時から含まれるディレクトリ（削除不可）は一覧から除いて上に別表示する。
  const currentTabRules =
    activeTab.id === 'workspace'
      ? []
      : rules.filter((r) => r.type === activeTab.id);
  const filteredRules = currentTabRules.filter((r) =>
    matchesSearchQuery(searchQuery, [r.raw, r.toolName]),
  );

  const ruleListItems = [
    { label: t('Add a new rule…'), key: '__add__', value: '__add__' },
    ...filteredRules.map((r) => ({
      label: r.raw,
      value: r.raw,
      key: `${r.type}-${r.scope}-${r.raw}`,
    })),
  ];
  const initialDirSet = new Set(initialDirectories);
  const dirListItems = [
    { label: t('Add directory…'), key: '__add_dir__', value: '__add_dir__' },
    ...directories
      .filter((dir) => !initialDirSet.has(dir))
      .map((dir) => ({ label: dir, value: dir, key: `dir-${dir}` })),
  ];

  // Chrome the rule list view pays outside the list: the tab bar (1), the
  // tab description and its margin (2), the bordered search box and its
  // margin (4), the spacer (1) and the footer hint (2). The workspace tab's
  // chrome is the tab bar, its description, a spacer and the footer hint
  // (5), plus one row per initial directory listed above the list. Each
  // description is paid for the rows it actually wraps into at this width —
  // the workspace tab's takes two at 80 columns — since a run left
  // uncharged paints over a row the window thinks it owns.
  // 日本語: ルール一覧画面がリスト以外に使う行: タブバー（1）、タブの説明とその余白（2）、枠付き検索ボックスと
  // その余白（4）、空行（1）、フッターヒント（2）。Workspace タブの装飾は、タブバー、説明、空行、
  // フッターヒント（5）に、リストの上に表示する起動時ディレクトリ 1 件につき 1 行を加えたもの。
  // 説明は、この幅で実際に折り返される行数を計上する（Workspace タブの説明は 80 桁で 2 行になる）。
  // 計上し忘れた文字列は、窓が自分のものだと思っている行の上に重ねて描画されてしまうため。
  // 【補足】以下、各画面の「入力欄を表示できるか（*InputVisible）」「補完候補を何件出せるか（completionRows）」
  // 「ルール/ディレクトリを何行出せるか（maxRulesToShow / maxDirsToShow）」を、固定行数 + 折り返し行数で算出している。
  const regionHeight = clampDialogHeight(props.availableTerminalHeight);
  const workspaceDescription = t(
    'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.',
  );
  const ruleDescriptionRows = wrappedRows(activeTab.description, areaWidth);
  const workspaceDescriptionRows = wrappedRows(workspaceDescription, areaWidth);
  const dirInputVisible =
    areaWidth > 4 &&
    (regionHeight === undefined ||
      regionHeight >=
        6 +
          wrappedRows(t('Add directory to workspace'), areaWidth) +
          wrappedRows(
            t(
              'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.',
            ),
            areaWidth,
          ) +
          wrappedRows(t('Enter the path to the directory:'), areaWidth));
  const ruleInputVisible =
    areaWidth > 8 &&
    (regionHeight === undefined ||
      regionHeight >=
        7 +
          wrappedRows(
            t('Add {{type}} permission rule', { type: activeTab.id }),
            areaWidth - 4,
          ) +
          wrappedRows(
            t(
              'Permission rules are a tool name, optionally followed by a specifier in parentheses.',
            ),
            areaWidth - 4,
          ) +
          wrappedRows(
            `${t('e.g.,')} WebFetch ${t('or')} Bash(ls:*)`,
            areaWidth - 4,
          ));
  const completionRows =
    regionHeight === undefined
      ? 6
      : Math.max(
          0,
          Math.min(
            6,
            regionHeight -
              8 -
              wrappedRows(t('Add directory to workspace'), areaWidth) -
              wrappedRows(
                t(
                  'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.',
                ),
                areaWidth,
              ) -
              wrappedRows(t('Enter the path to the directory:'), areaWidth) -
              wrappedRows(
                t('Tab to complete · Enter to add · Esc to cancel'),
                areaWidth,
              ) -
              (dirInputError ? wrappedRows(dirInputError, areaWidth) : 0),
          ),
        );
  const visibleCompletions = completions.slice(0, completionRows);
  const paintedCompletionIndex = Math.min(
    completionIndex,
    Math.max(0, visibleCompletions.length - 1),
  );
  const maxRulesToShow =
    regionHeight === undefined
      ? 15
      : Math.max(0, Math.min(15, regionHeight - 9 - ruleDescriptionRows));
  const maxDirsToShow =
    regionHeight === undefined
      ? 15
      : Math.max(
          0,
          Math.min(
            15,
            regionHeight -
              4 -
              workspaceDescriptionRows -
              initialDirectories.length,
          ),
        );

  // 【補足】ルール一覧: 「Add a new rule…」なら入力画面へ、既存ルールなら削除確認画面へ遷移する。
  const ruleList = useDialogSelect({
    items: ruleListItems,
    focused: view === 'rule-list' && activeTab.id !== 'workspace',
    numbers: true,
    maxItemsToShow: maxRulesToShow,
    onSelect: (value) => {
      if (value === '__add__') {
        setNewRuleInput('');
        setRuleInputError('');
        setView('add-rule-input');
        return;
      }
      const found = filteredRules.find((r) => r.raw === value);
      if (found) {
        setDeleteTarget(found);
        setView('delete-confirm');
      }
    },
  });

  // 【補足】ディレクトリ一覧: 「Add directory…」なら入力画面へ、追加済みディレクトリなら削除確認画面へ。
  // 起動時のディレクトリ（initialDirSet）は削除対象にしない。
  const dirList = useDialogSelect({
    items: dirListItems,
    focused: view === 'ws-dir-list' && activeTab.id === 'workspace',
    numbers: true,
    maxItemsToShow: maxDirsToShow,
    onSelect: (value) => {
      if (value === '__add_dir__') {
        setNewDirInput('');
        setView('ws-add-dir-input');
        return;
      }
      if (!initialDirSet.has(value)) {
        setRemoveDirTarget(value);
        setView('ws-remove-confirm');
      }
    },
  });

  const scopeItems = getPermissionScopeItems().map((s) => ({
    ...s,
    key: s.key,
    value: s.value,
  }));
  // ink gives every row `wrap="truncate"`; an unclipped rule or path wraps
  // its row into two physical rows the window charged as one. DialogSelect
  // sizes the number box from the full list's length, so the label's budget
  // is the container's width minus the `›` box (2) and that box — the bare
  // region's width for the list views, four columns less for the scope step,
  // whose DialogFrame pays border and padding first.
  // 日本語: ink はすべての行に `wrap="truncate"` を指定している。ルールやパスを切り詰めないと行が物理的に
  // 2 行へ折り返され、窓が 1 行として計上した分と食い違う。DialogSelect は番号枠の幅をリスト全体の長さから
  // 決めるので、ラベルの予算はコンテナの幅から `›` 枠（2）とその番号枠を引いたもの。コンテナの幅は、
  // 一覧画面では素の領域の幅、スコープ選択ステップでは（DialogFrame が先に枠線とパディングを取るので）
  // それより 4 桁少ない幅になる。
  const rowLabelWidth = (containerWidth: number, itemCount: number) =>
    Math.max(0, containerWidth - 2 - (String(itemCount).length + 2));
  // The scope step's chrome: the frame (4), the two spacer rows (2) and the
  // footer's margin row (1) are the rows no run can wrap into; the title,
  // the question and the footer are charged the rows they wrap into at the
  // width they paint (the footer paints below the frame, a column in), and
  // the rule block is measured the same way — the rule text is whatever was
  // typed, so a flat count under-pays the moment it wraps. The block paints
  // two columns in.
  // 日本語: スコープ選択ステップの装飾: 枠（4）、2 つの空行（2）、フッターの余白行（1）は、どの文字列も
  // 折り返して入り込めない行。タイトル・質問文・フッターには、描画される幅で折り返した行数を計上する
  // （フッターは枠の下、1 桁内側に描画される）。ルールのブロックも同じように計測する。ルール文字列は
  // ユーザーが入力したものなので、一律の行数では折り返した途端に不足するからである。ブロックは
  // 2 桁内側に描画される。
  const scopeRuleBlockRows =
    wrappedRows(sanitizeTerminalLine(pendingRuleText), areaWidth - 6) +
    wrappedRows(
      sanitizeTerminalLine(describePermissionRule(pendingRuleText)),
      areaWidth - 6,
    );
  const scopeWindow = regionListWindow(
    regionHeight,
    {
      fixed: 7,
      runs: [
        {
          text: t('Add {{type}} permission rule', { type: activeTab.id }),
          width: Math.max(1, areaWidth - 4),
        },
        {
          text: t('Where should this rule be saved?'),
          width: Math.max(1, areaWidth - 4),
        },
        {
          text: t('Enter to confirm · Esc to cancel'),
          width: Math.max(1, areaWidth - 1),
        },
      ],
      measuredRows: scopeRuleBlockRows,
    },
    scopeItems.length,
    10,
  );
  // 【補足】保存先スコープの選択で Enter → onAddRule(ルール文字列, タブの種類, スコープ) で追加を依頼し、一覧に戻る。
  // `activeTab.id as PermissionRuleEntry['type']` は 'workspace' を除いた型への型アサーション
  // （この画面はルール系タブからしか到達しないため安全）。
  const scopeList = useDialogSelect({
    items: scopeItems,
    focused: view === 'add-rule-scope',
    numbers: true,
    maxItemsToShow: scopeWindow.maxItemsToShow,
    onSelect: (scope) => {
      onAddRule(
        pendingRuleText,
        activeTab.id as PermissionRuleEntry['type'],
        scope,
      );
      setPendingRuleText('');
      setView('rule-list');
    },
  });

  // 【補足】タブ切り替え。検索語をリセットし、workspace タブならディレクトリ一覧、それ以外はルール一覧の画面にする。
  const cycleTab = (direction: 1 | -1) => {
    const newIndex =
      (tabIndexRef.current + direction + tabs.length) % tabs.length;
    setActiveTabIndex(newIndex);
    setSearchQuery('');
    const newTab = tabs[newIndex]!;
    setView(newTab.id === 'workspace' ? 'ws-dir-list' : 'rule-list');
  };

  // 【補足】画面（view）ごとのキー処理。先頭のガードは、同じ連続入力の中で既に画面が切り替わっていたら
  // （viewRef が描画時の view と違ったら）古い画面のハンドラーとして処理しないためのもの。
  // キーを離したイベント（release）も無視する。画面ごとの主な操作:
  //  - rule-list: Esc（検索クリア/閉じる）、Tab/←/→（タブ切り替え）、文字入力（検索）
  //  - add-rule-input: Enter で parseRule による構文チェック → OK ならスコープ選択へ
  //  - add-rule-scope: Esc で入力画面に戻る（選択自体は scopeList が処理）
  //  - delete-confirm / ws-remove-confirm: Enter で削除を依頼、Esc で戻る
  //  - ws-add-dir-input: Enter で validateWorkspaceDirectory → OK なら追加を依頼、Tab/↑/↓ で補完候補を操作
  useKeyboard((key) => {
    if (viewRef.current !== view || key.eventType === 'release') return;
    const original = toOriginalKey(key);
    const { name, ctrl } = original;

    if (view === 'rule-list') {
      if (name === 'escape') {
        if (searchQuery) setSearchQuery('');
        else onExit();
        return;
      }
      if (name === 'tab') {
        cycleTab(1);
        return;
      }
      if (name === 'right' || name === 'left') {
        cycleTab(name === 'right' ? 1 : -1);
        return;
      }
      if (name === 'backspace' || name === 'delete') {
        if (searchQuery.length > 0) setSearchQuery((q) => q.slice(0, -1));
        return;
      }
      if (
        original.sequence &&
        !ctrl &&
        !original.meta &&
        original.sequence.length === 1 &&
        original.sequence >= ' '
      ) {
        setSearchQuery((q) => q + original.sequence);
        return;
      }
    }
    if (view === 'add-rule-input') {
      if (ruleLine.settled) return;
      if (name === 'escape') {
        ruleLine.settle();
        setView('rule-list');
        return;
      }
      if (!ruleInputVisible) return;
      if (name === 'return') {
        const trimmed = ruleLine.text.trim();
        if (!trimmed) return;
        const rule = parseRule(trimmed);
        if (rule.invalid) {
          setRuleInputError(
            t(
              'Malformed rule: unbalanced parentheses. Use the format ToolName(specifier).',
            ),
          );
          return;
        }
        setRuleInputError('');
        setPendingRuleText(trimmed);
        ruleLine.settle();
        setView('add-rule-scope');
        return;
      }
      if (keyMatchers[Command.CLEAR_INPUT](original)) {
        ruleLine.clear();
        return;
      }
      if (!ruleLine.handleKey(original) && isPrintableKeyInput(key)) {
        ruleLine.insert(key.sequence);
      }
      return;
    }
    if (view === 'add-rule-scope') {
      if (name === 'escape') {
        setView('add-rule-input');
      }
      return;
    }
    if (view === 'delete-confirm') {
      if (name === 'escape') {
        setDeleteTarget(null);
        setView('rule-list');
        return;
      }
      if (name === 'return' && deleteTarget) {
        onDeleteRule(deleteTarget.raw, deleteTarget.type);
        setDeleteTarget(null);
        setView('rule-list');
      }
      return;
    }
    if (view === 'ws-dir-list') {
      if (name === 'escape') {
        onExit();
        return;
      }
      if (name === 'tab') {
        cycleTab(1);
        return;
      }
      if (name === 'right' || name === 'left') {
        cycleTab(name === 'right' ? 1 : -1);
      }
      return;
    }
    if (view === 'ws-add-dir-input') {
      if (dirLine.settled) return;
      if (name === 'escape') {
        dirLine.settle();
        setDirInputError('');
        setView('ws-dir-list');
        return;
      }
      if (!dirInputVisible) return;
      if (name === 'return') {
        // ink's handleAddDirSubmit returns early on empty input — the user
        // stays in the form instead of silently dropping back to the list
        // (validateWorkspaceDirectory's empty-input sentinel is falsy).
        // 日本語: ink の handleAddDirSubmit は空入力なら早期 return する。ユーザーは黙って一覧に戻されるのではなく
        // フォームに留まる（validateWorkspaceDirectory が空入力に返す目印 error: '' は偽値なので、
        // ここで先に弾く必要がある）。
        if (!dirLine.text.trim()) return;
        const result = validateWorkspaceDirectory(dirLine.text, directories);
        if (result.error) {
          setDirInputError(result.error);
          return;
        }
        if (result.resolved) {
          onAddDirectory(result.resolved);
          dirLine.settle();
        }
        setDirInputError('');
        setNewDirInput('');
        setView('ws-dir-list');
        return;
      }
      if (name === 'tab' || name === 'up' || name === 'down') {
        // One stdin read keeps dispatching to the render that armed it, so the
        // painted list can lag a character typed in this same read. Recompute
        // from the live value: dropping the key loses the Tab, and selecting
        // from the painted list applies a candidate the edit already ruled out.
        // 日本語: 1 回の標準入力の読み取りは、それを登録した描画のハンドラーに配送され続けるので、
        // 描画済みの候補リストは同じ読み取りで入力された文字に追いついていないことがある。そこで最新の
        // 値から候補を計算し直す: キーを捨てると Tab が失われ、描画済みのリストから選ぶと、
        // 入力によって既に除外された候補を適用してしまう。
        // 【補足】Tab は候補を確定（末尾に '/' を付けて入力欄を置き換え、dirInputEpoch を進めてカーソルを末尾へ）、
        // ↑/↓ は候補の選択位置を巡回する。
        const candidates = directoryCompletions(dirLine.text).slice(
          0,
          completionRows,
        );
        if (candidates.length === 0) return;
        const index = Math.min(
          completionIndexRef.current,
          candidates.length - 1,
        );
        if (name === 'tab') {
          dirLine.settle();
          setNewDirInput(candidates[index] + '/');
          setDirInputError('');
          setDirInputEpoch((epoch) => epoch + 1);
          setCompletionIndex(0);
        } else {
          setCompletionIndex(
            (index + (name === 'up' ? -1 : 1) + candidates.length) %
              candidates.length,
          );
        }
        return;
      }
      if (keyMatchers[Command.CLEAR_INPUT](original)) {
        dirLine.clear();
        return;
      }
      if (!dirLine.handleKey(original) && isPrintableKeyInput(key)) {
        dirLine.insert(key.sequence);
      }
      return;
    }
    if (view === 'ws-remove-confirm') {
      if (name === 'escape') {
        setRemoveDirTarget(null);
        setView('ws-dir-list');
        return;
      }
      if (name === 'return' && removeDirTarget) {
        onRemoveDirectory(removeDirTarget);
        setRemoveDirTarget(null);
        setView('ws-dir-list');
      }
    }
  });

  // 【補足】貼り付け（ブラケットペースト）の処理。入力欄が表示されている画面でだけ受け付け、
  // decodePasteBytes でバイト列を文字列にし、normalizePastedText で正規化してから挿入する。
  // event.preventDefault() で既定の処理（他のハンドラーへの伝播）を止める。
  usePaste((event) => {
    if (viewRef.current !== view) return;
    const line =
      view === 'add-rule-input' && ruleInputVisible
        ? ruleLine
        : view === 'ws-add-dir-input' && dirInputVisible
          ? dirLine
          : null;
    if (!line || line.settled) return;
    // These fields paint one line, so a kept break hides everything the caret
    // left behind while Enter still submits the whole buffer. The shared
    // normalizer must keep breaks for the composer; flatten here only.
    // 日本語: これらの入力欄は 1 行しか描画しないので、改行を残すとカーソルより前の内容がすべて見えなくなるのに、
    // Enter ではバッファ全体が送信されてしまう。共通の正規化処理は入力欄（composer）のために改行を残す
    // 必要があるので、平坦化（改行を空白に置換）はここだけで行う。
    const text = normalizePastedText(decodePasteBytes(event.bytes)).replace(
      /[\r\n]+/g,
      ' ',
    );
    if (!text) return;
    event.preventDefault();
    line.insert(text);
  });

  const footerText =
    view === 'rule-list' || view === 'ws-dir-list'
      ? t(
          'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel',
        )
      : '';

  // --- Workspace sub-views ---
  // 日本語: --- Workspace タブの各画面 ---
  // 【補足】以下は view と activeTab に応じて画面全体を返し分ける（早期 return による画面の切り替え）。

  if (activeTab.id === 'workspace' && view === 'ws-add-dir-input') {
    return (
      <box flexDirection="column">
        <text fg={C.accent} attributes={1}>
          {t('Add directory to workspace')}
        </text>
        <box height={1} />
        <text fg={C.dim}>
          {t(
            'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.',
          )}
        </text>
        <box height={1} />
        <text fg={C.text}>{t('Enter the path to the directory:')}</text>
        <box
          borderStyle="rounded"
          borderColor={C.dim}
          paddingX={1}
          marginTop={1}
        >
          <PermissionInput
            value={newDirInput}
            caret={dirLine.caret}
            placeholder={t('Enter directory path…')}
            width={Math.max(0, areaWidth - 4)}
          />
        </box>
        {dirInputError && <text fg={C.red}>{dirInputError}</text>}
        {visibleCompletions.length > 0 && (
          <box flexDirection="column" marginTop={1}>
            {visibleCompletions.map((completion, index) => (
              <text
                key={completion}
                fg={index === paintedCompletionIndex ? C.accent : C.dim}
              >
                {truncateToWidth(
                  `${sanitizeTerminalLine(nodePath.basename(completion))}/    directory`,
                  areaWidth,
                )}
              </text>
            ))}
          </box>
        )}
        <FooterHint
          text={t('Tab to complete · Enter to add · Esc to cancel')}
        />
      </box>
    );
  }

  if (
    activeTab.id === 'workspace' &&
    view === 'ws-remove-confirm' &&
    removeDirTarget
  ) {
    return (
      <box flexDirection="column">
        <DialogFrame>
          <text fg={C.text} attributes={1}>
            {t('Remove directory?')}
          </text>
          <box height={1} />
          <box marginLeft={2} flexDirection="column">
            <text fg={C.text} attributes={1}>
              {removeDirTarget}
            </text>
          </box>
          <box height={1} />
          <text fg={C.text}>
            {t(
              'Are you sure you want to remove this directory from the workspace?',
            )}
          </text>
        </DialogFrame>
        <box marginTop={1} marginLeft={1}>
          <text fg={C.dim}>{t('Enter to confirm · Esc to cancel')}</text>
        </box>
      </box>
    );
  }

  if (activeTab.id === 'workspace') {
    return (
      <box flexDirection="column">
        <DialogTabBar
          tabs={tabs}
          activeId={activeTab.id}
          hint={t('(←/→ or tab to cycle)')}
        />
        <text fg={C.dim}>{workspaceDescription}</text>
        <box height={1} />
        {initialDirectories.map((dir, idx) => {
          const suffix =
            idx === 0
              ? t('  (Original working directory)')
              : t('  (from settings)');
          return (
            <box key={dir} marginLeft={2} flexDirection="row">
              <text fg={C.dim}>{'- '}</text>
              <text fg={C.text}>
                {truncateToWidth(
                  sanitizeTerminalLine(dir),
                  Math.max(0, areaWidth - 4 - getCachedStringWidth(suffix)),
                )}
              </text>
              <text fg={C.dim}>{suffix}</text>
            </box>
          );
        })}
        <DialogSelect
          items={dirListItems}
          activeIndex={dirList.activeIndex}
          scrollOffset={dirList.scrollOffset}
          maxItemsToShow={maxDirsToShow}
          showNumbers={true}
          focused={view === 'ws-dir-list'}
          onHover={dirList.setActiveIndex}
          onSelectIndex={dirList.selectIndex}
          renderLabel={(item, { titleColor }) => (
            <text fg={titleColor}>
              {truncateToWidth(
                sanitizeTerminalLine(item.label),
                rowLabelWidth(areaWidth, dirListItems.length),
              )}
            </text>
          )}
        />
        {footerText ? (
          <FooterHint text={truncateToWidth(footerText, areaWidth)} />
        ) : null}
      </box>
    );
  }

  // --- Rule sub-views ---
  // 日本語: --- ルール系タブ（Allow/Ask/Deny）の各画面 ---

  if (view === 'add-rule-input') {
    return (
      <box flexDirection="column">
        <DialogFrame>
          <text fg={C.text} attributes={1}>
            {t('Add {{type}} permission rule', { type: activeTab.id })}
          </text>
          <box height={1} />
          <text fg={C.text}>
            {t(
              'Permission rules are a tool name, optionally followed by a specifier in parentheses.',
            )}
          </text>
          <box flexDirection="row">
            <text fg={C.text}>{`${t('e.g.,')} `}</text>
            <text attributes={1}>WebFetch</text>
            <text fg={C.text}>{` ${t('or')} `}</text>
            <text attributes={1}>Bash(ls:*)</text>
          </box>
          <box height={1} />
          <box borderStyle="rounded" borderColor={C.dim} paddingX={1}>
            <PermissionInput
              value={newRuleInput}
              caret={ruleLine.caret}
              placeholder={t('Enter permission rule…')}
              width={Math.max(0, areaWidth - 8)}
            />
          </box>
          {ruleInputError ? (
            <box marginTop={1}>
              <text fg={C.red}>{ruleInputError}</text>
            </box>
          ) : null}
        </DialogFrame>
        <box marginTop={1} marginLeft={1}>
          <text fg={C.dim}>{t('Enter to submit · Esc to cancel')}</text>
        </box>
      </box>
    );
  }

  if (view === 'add-rule-scope') {
    return (
      <box flexDirection="column">
        <DialogFrame>
          <text fg={C.text} attributes={1}>
            {t('Add {{type}} permission rule', { type: activeTab.id })}
          </text>
          <box height={1} />
          <box marginLeft={2} flexDirection="column">
            <text fg={C.text} attributes={1}>
              {sanitizeTerminalLine(pendingRuleText)}
            </text>
            <text fg={C.dim}>
              {sanitizeTerminalLine(describePermissionRule(pendingRuleText))}
            </text>
          </box>
          <box height={1} />
          <text fg={C.text}>{t('Where should this rule be saved?')}</text>
          <DialogSelect
            items={scopeItems}
            activeIndex={scopeList.activeIndex}
            scrollOffset={scopeList.scrollOffset}
            maxItemsToShow={scopeWindow.maxItemsToShow}
            showScrollArrows={scopeWindow.showScrollArrows}
            showNumbers={true}
            focused={true}
            onHover={scopeList.setActiveIndex}
            onSelectIndex={scopeList.selectIndex}
            renderLabel={(item, { titleColor }) => (
              <text fg={titleColor}>
                {clipToWidth(
                  `${item.label}    ${item.description}`,
                  rowLabelWidth(areaWidth - 4, scopeItems.length),
                )}
              </text>
            )}
          />
        </DialogFrame>
        <box marginTop={1} marginLeft={1}>
          <text fg={C.dim}>{t('Enter to confirm · Esc to cancel')}</text>
        </box>
      </box>
    );
  }

  if (view === 'delete-confirm' && deleteTarget) {
    return (
      <box flexDirection="column">
        <DialogFrame>
          <text fg={C.text} attributes={1}>
            {t('Delete {{type}} rule?', { type: deleteTarget.type })}
          </text>
          <box height={1} />
          <box marginLeft={2} flexDirection="column">
            <text fg={C.text} attributes={1}>
              {deleteTarget.raw}
            </text>
            <text fg={C.dim}>{describePermissionRule(deleteTarget.raw)}</text>
            <text fg={C.dim}>{permissionScopeLabel(deleteTarget.scope)}</text>
          </box>
          <box height={1} />
          <text fg={C.text}>
            {t('Are you sure you want to delete this permission rule?')}
          </text>
        </DialogFrame>
        <box marginTop={1} marginLeft={1}>
          <text fg={C.dim}>{t('Enter to confirm · Esc to cancel')}</text>
        </box>
      </box>
    );
  }

  // --- Default: rule list view ---
  // 日本語: --- 既定: ルール一覧画面 ---
  // 【補足】id="screen-reader-*" の属性は、スクリーンリーダー向けのプレーンテキスト出力が
  // 入力欄・カーソル位置・選択中タブを判別するための目印【推測】。

  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={C.accent} attributes={1}>
          {t('Permissions:')}{' '}
        </text>
        {tabs.map((tab, i) => (
          <box key={tab.id} marginRight={2}>
            <text
              id={
                i === activeTabIndex
                  ? 'screen-reader-selected-tab'
                  : 'screen-reader-unselected-tab'
              }
              fg={i === activeTabIndex ? '#000000' : C.dim}
              bg={i === activeTabIndex ? C.accent : undefined}
              attributes={i === activeTabIndex ? 1 : undefined}
            >
              {` ${tab.label} `}
            </text>
          </box>
        ))}
        <text fg={C.dim}>
          {truncateToWidth(
            t('(←/→ or tab to cycle)'),
            Math.max(
              0,
              areaWidth -
                getCachedStringWidth(`${t('Permissions:')} `) -
                tabs.reduce(
                  (total, tab) =>
                    total + getCachedStringWidth(` ${tab.label} `) + 2,
                  0,
                ),
            ),
          )}
        </text>
      </box>
      <box marginTop={1}>
        <text fg={C.text}>{activeTab.description}</text>
      </box>
      <box
        id={
          searchQuery
            ? 'screen-reader-input-line'
            : 'screen-reader-input-line-placeholder'
        }
        borderStyle="rounded"
        borderColor={C.dim}
        paddingX={1}
        marginTop={1}
        width={60}
        flexDirection="row"
      >
        <text id="screen-reader-input-glyph" fg={C.accent}>
          {'> '}
        </text>
        {searchQuery ? (
          // A query longer than the box would wrap it onto a second content
          // row the chrome budget does not pay for.
          // 日本語: 箱より長い検索語は、装飾の予算が払っていない 2 行目に折り返してしまうので切り詰める。
          <text
            id={`screen-reader-caret-active-${cpLen(searchQuery)}`}
            fg={C.text}
          >
            {truncateToWidth(searchQuery, 54)}
          </text>
        ) : (
          <text id="screen-reader-caret-active-0" fg={C.dim}>
            {t('Search…')}
          </text>
        )}
      </box>
      <box height={1} />
      <DialogSelect
        items={ruleListItems}
        activeIndex={ruleList.activeIndex}
        scrollOffset={ruleList.scrollOffset}
        maxItemsToShow={maxRulesToShow}
        showNumbers={true}
        focused={view === 'rule-list'}
        onHover={ruleList.setActiveIndex}
        onSelectIndex={ruleList.selectIndex}
        renderLabel={(item, { titleColor }) => (
          <text fg={titleColor}>
            {truncateToWidth(
              sanitizeTerminalLine(item.label),
              rowLabelWidth(areaWidth, ruleListItems.length),
            )}
          </text>
        )}
      />
      <FooterHint text={truncateToWidth(footerText, areaWidth)} />
    </box>
  );
}

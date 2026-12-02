/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { SettingScope } from '../../config/settings.js';
import { TextInput } from './shared/TextInput.js';
import { Colors } from '../colors.js';
import { t } from '../../i18n/index.js';
import type { PermissionManager } from '@qwen-code/qwen-code-core/permissions/permission-manager.js';
import type {
  RuleWithSource,
  RuleType,
} from '@qwen-code/qwen-code-core/permissions/types.js';
import { parseRule } from '@qwen-code/qwen-code-core/permissions/rule-parser.js';
import { isPathWithinRoot } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';

// 【補足】このファイルの役割: `/permissions` で開く権限管理ダイアログ。4 つのタブを持つ:
// - Allow / Ask / Deny: ツール利用の権限ルール（例: `Bash(git *)`）の一覧表示・検索・追加・削除。
//   ルールは core の PermissionManager（メモリ上）に反映し、settings の permissions.allow/ask/deny にも保存する。
// - Workspace: ワークスペースに含めるディレクトリ（context.includeDirectories）の追加・削除。
// 画面遷移は DialogView による状態機械（state machine）で管理し、view の値ごとに描画内容と
// キー操作を切り替える。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx。

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義

type TabId = 'allow' | 'ask' | 'deny' | 'workspace';

interface Tab {
  id: TabId;
  label: string;
  description: string;
}

/** Internal views for the dialog state machine. （ダイアログの状態機械が取る内部ビュー） */
// 【補足】遷移の例: rule-list →（「Add a new rule…」選択）→ add-rule-input →（Enter）→ add-rule-scope
// →（スコープ選択）→ rule-list。既存ルール選択時は rule-list → delete-confirm → rule-list。
// Workspace タブでは ws-dir-list を起点に ws-add-dir-input / ws-remove-confirm へ遷移する。
type DialogView =
  | 'rule-list' // main rule list view （メインのルール一覧画面）
  | 'add-rule-input' // text input for new rule （新しいルールのテキスト入力）
  | 'add-rule-scope' // scope selector after entering a rule （ルール入力後の保存スコープ選択）
  | 'delete-confirm' // confirm rule deletion （ルール削除の確認）
  | 'ws-dir-list' // workspace directory list （ワークスペースのディレクトリ一覧）
  | 'ws-add-dir-input' // text input for adding a directory （ディレクトリ追加のテキスト入力）
  | 'ws-remove-confirm'; // confirm directory removal （ディレクトリ削除の確認）

// ---------------------------------------------------------------------------
// Scope items (matches Claude Code screenshot layout)
// ---------------------------------------------------------------------------
// 保存スコープの選択肢（Claude Code のスクリーンショットのレイアウトに合わせている）
// 【補足】関数にしているのは、t()（翻訳）を呼ぶタイミングを描画時にして、言語設定を反映するため【推測】。

interface PermScopeItem {
  label: string;
  description: string;
  value: SettingScope;
  key: string;
}

function getPermScopeItems(): PermScopeItem[] {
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ヘルパー関数

function getTabs(): Tab[] {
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

// 【補足】ルール文字列を説明文にする。`ToolName(specifier)` を正規表現で分解し、
// 指定子が無ければ「Any use of the X tool」、あれば「X commands matching 'Y'」とする。
// 例: "Bash(ls:*)" → toolName = "Bash", specifier = "ls:*"。
function describeRule(raw: string): string {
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

// 【補足】ルールの出所（user / workspace / session）を表示用のラベルにする。
function scopeLabel(scope: string): string {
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

// ---------------------------------------------------------------------------
// Component props
// ---------------------------------------------------------------------------
// コンポーネントの props

interface PermissionsDialogProps {
  onExit: () => void;
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
// メインのコンポーネント

export function PermissionsDialog({
  onExit,
}: PermissionsDialogProps): React.JSX.Element {
  const config = useConfig();
  const settings = useSettings();
  // 【補足】pm は core の PermissionManager（実行中の権限ルールを保持）。取得できなければ null で、
  // その場合ルールの一覧・追加・削除は何もしない。
  const pm = config.getPermissionManager?.() as PermissionManager | null;

  // --- Tab state ---
  // --- タブの状態 ---
  // 【補足】`tabs[activeTabIndex]!` の `!` は非 null アサーション（インデックスは常に範囲内なので undefined ではないと宣言）。
  const tabs = useMemo(() => getTabs(), []);
  const [activeTabIndex, setActiveTabIndex] = useState(0);
  const activeTab = tabs[activeTabIndex]!;

  // --- Rule list state ---
  // --- ルール一覧の状態 ---
  const [allRules, setAllRules] = useState<RuleWithSource[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchActive, setIsSearchActive] = useState(false);

  // --- Dialog view state machine ---
  // --- ダイアログのビュー状態機械 ---
  // 【補足】pendingRuleText は入力済みでスコープ選択待ちのルール、deleteTarget は削除確認中のルール。
  const [view, setView] = useState<DialogView>('rule-list');
  const [newRuleInput, setNewRuleInput] = useState('');
  const [ruleInputError, setRuleInputError] = useState('');
  const [pendingRuleText, setPendingRuleText] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<RuleWithSource | null>(null);

  // --- Workspace directory state ---
  // --- ワークスペースのディレクトリの状態 ---
  // 【補足】dirInputRemountKey は TextInput の key に使い、値を変えることで入力欄を作り直す
  // （補完でテキストを差し替えたときにカーソル位置などの内部状態をリセットするため【推測】）。
  // dirRefreshKey はディレクトリ一覧を再計算させるためのカウンター。
  const workspaceContext = config.getWorkspaceContext();
  const [newDirInput, setNewDirInput] = useState('');
  const [dirInputError, setDirInputError] = useState('');
  const [dirInputRemountKey, setDirInputRemountKey] = useState(0);
  const [completionIndex, setCompletionIndex] = useState(0);
  const [removeDirTarget, setRemoveDirTarget] = useState<string | null>(null);
  const [dirRefreshKey, setDirRefreshKey] = useState(0);

  // Refresh rules from PermissionManager
  // PermissionManager からルールを読み直す
  const refreshRules = useCallback(() => {
    if (pm) {
      setAllRules(pm.listRules());
    }
  }, [pm]);

  useEffect(() => {
    refreshRules();
  }, [refreshRules]);

  // --- Workspace directory helpers ---
  // --- ワークスペースのディレクトリ用ヘルパー ---
  // 【補足】workspaceContext の中身は React の状態ではないため変化を検知できない。そこで dirRefreshKey を
  // 依存配列に入れ、追加・削除の後にカウンターを増やして再計算させている（下の式は依存を明示するためだけの参照）。
  const directories = useMemo(() => {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    dirRefreshKey; // dependency to trigger re-computation （再計算を発生させるための依存）
    return workspaceContext.getDirectories();
  }, [workspaceContext, dirRefreshKey]);

  // 【補足】起動時から含まれていたディレクトリ（作業ディレクトリや設定由来）。これらは削除できない。
  const initialDirs = useMemo(
    () => new Set(workspaceContext.getInitialDirectories()),
    [workspaceContext],
  );

  // Filesystem completions based on current input
  // 現在の入力に基づくファイルシステム上の補完候補
  // 【補足】入力の先頭の「~」をホームディレクトリに展開し、末尾が区切り文字ならそのディレクトリ内の全件、
  // そうでなければ親ディレクトリ内で入力の末尾部分から始まるものを探す。隠しディレクトリ（. 始まり）は除き、
  // 最大 6 件。readdirSync は同期 I/O だが、入力が変わったときだけ実行される。
  const dirCompletions = useMemo(() => {
    const trimmed = newDirInput.trim();
    if (!trimmed) return [];
    const expanded = trimmed.startsWith('~')
      ? trimmed.replace(/^~/, os.homedir())
      : trimmed;
    const endsWithSep =
      expanded.endsWith('/') || expanded.endsWith(nodePath.sep);
    const searchDir = endsWithSep ? expanded : nodePath.dirname(expanded);
    const prefix = endsWithSep ? '' : nodePath.basename(expanded);
    try {
      return fs
        .readdirSync(searchDir, { withFileTypes: true })
        .filter(
          (e) =>
            e.isDirectory() &&
            e.name.startsWith(prefix) &&
            !e.name.startsWith('.'),
        )
        .map((e) => nodePath.join(searchDir, e.name))
        .slice(0, 6);
    } catch {
      return [];
    }
  }, [newDirInput]);

  const handleDirInputChange = useCallback(
    (text: string) => {
      setNewDirInput(text);
      if (dirInputError) setDirInputError('');
    },
    [dirInputError],
  );

  // Reset selection to first item whenever the completions list changes
  // 補完候補の一覧が変わるたびに、選択を先頭の項目に戻す
  useEffect(() => {
    setCompletionIndex(0);
  }, [dirCompletions]);

  // 【補足】Tab キーで選択中の候補を入力欄に反映し（末尾に "/" を付けて続けて下位を補完できるようにする）、
  // 上下キーで候補の選択を循環移動する。
  const handleDirTabComplete = useCallback(() => {
    const selected = dirCompletions[completionIndex] ?? dirCompletions[0];
    if (selected) {
      setNewDirInput(selected + '/');
      setDirInputRemountKey((k) => k + 1);
    }
  }, [dirCompletions, completionIndex]);

  const handleDirCompletionUp = useCallback(() => {
    if (dirCompletions.length === 0) return;
    setCompletionIndex(
      (prev) => (prev - 1 + dirCompletions.length) % dirCompletions.length,
    );
  }, [dirCompletions.length]);

  const handleDirCompletionDown = useCallback(() => {
    if (dirCompletions.length === 0) return;
    setCompletionIndex((prev) => (prev + 1) % dirCompletions.length);
  }, [dirCompletions.length]);

  const dirListItems = useMemo(() => {
    const items: Array<{
      label: string;
      value: string;
      key: string;
    }> = [];
    // 'Add directory…' always FIRST
    // 「Add directory…（ディレクトリを追加）」は常に先頭
    items.push({
      label: t('Add directory…'),
      value: '__add_dir__',
      key: '__add_dir__',
    });
    // Only show non-initial (runtime-added) directories in the selectable list
    // 選択可能な一覧には、初期ディレクトリ以外（実行中に追加された）ディレクトリだけを表示する
    for (const dir of directories) {
      if (!initialDirs.has(dir)) {
        items.push({
          label: dir,
          value: dir,
          key: `dir-${dir}`,
        });
      }
    }
    return items;
  }, [directories, initialDirs]);

  const handleDirListSelect = useCallback(
    (value: string) => {
      if (value === '__add_dir__') {
        setNewDirInput('');
        setView('ws-add-dir-input');
        return;
      }
      // Selecting a directory → offer to remove if not initial
      // ディレクトリを選択 → 初期ディレクトリでなければ削除を提案する
      if (!initialDirs.has(value)) {
        setRemoveDirTarget(value);
        setView('ws-remove-confirm');
      }
    },
    [initialDirs],
  );

  // 【補足】ディレクトリ追加の確定処理:
  // 1. 「~」展開と絶対パス化 → 2. 存在確認とディレクトリかの確認 → 3. 実パス（シンボリックリンク解決後）を求める
  // → 4. 既存と完全一致、または既存ディレクトリ配下なら拒否 → 5. workspaceContext に追加し、
  // プロジェクト設定（Workspace スコープ）の context.includeDirectories にも保存する。
  // 【補足】existingDirs はマージ済み設定（全スコープを連結した値）から読むため、ユーザー設定由来の項目も
  // 含めた一覧がプロジェクト設定に書き込まれる点に注意。
  const handleAddDirSubmit = useCallback(() => {
    const trimmed = newDirInput.trim();
    if (!trimmed) return;

    const expanded = trimmed.startsWith('~')
      ? trimmed.replace(/^~/, os.homedir())
      : trimmed;
    const absoluteExpanded = nodePath.isAbsolute(expanded)
      ? expanded
      : nodePath.resolve(expanded);

    // Existence & type checks
    // 存在と種類の確認
    if (!fs.existsSync(absoluteExpanded)) {
      setDirInputError(t('Directory does not exist.'));
      return;
    }
    if (!fs.statSync(absoluteExpanded).isDirectory()) {
      setDirInputError(t('Path is not a directory.'));
      return;
    }

    // Resolve real path to match what workspaceContext stores
    // workspaceContext が保持する形式と一致させるため、実パスを解決する
    let resolved: string;
    try {
      resolved = fs.realpathSync(absoluteExpanded);
    } catch {
      resolved = absoluteExpanded;
    }

    // Validate: exact duplicate
    // 検証: 完全な重複
    if ((directories as string[]).includes(resolved)) {
      setDirInputError(t('This directory is already in the workspace.'));
      return;
    }

    // Validate: is a subdirectory of an existing workspace directory
    // 検証: 既存のワークスペースディレクトリのサブディレクトリかどうか
    for (const existingDir of directories) {
      if (isPathWithinRoot(resolved, existingDir)) {
        setDirInputError(
          t('Already covered by existing directory: {{dir}}', {
            dir: existingDir,
          }),
        );
        return;
      }
    }

    setDirInputError('');

    // Add to workspace context (already validated)
    // ワークスペースコンテキストに追加する（検証済み）
    workspaceContext.addDirectory(resolved);

    // Persist directly to project (Workspace) settings
    // プロジェクト（Workspace）設定に直接保存する
    const key = 'context.includeDirectories';
    const currentDirs = (settings.merged as Record<string, unknown>)[
      'context'
    ] as Record<string, string[]> | undefined;
    const existingDirs = currentDirs?.['includeDirectories'] ?? [];
    if (!existingDirs.includes(resolved)) {
      settings.setValue(SettingScope.Workspace, key, [
        ...existingDirs,
        resolved,
      ]);
    }

    setDirRefreshKey((k) => k + 1);
    setView('ws-dir-list');
    setNewDirInput('');
  }, [newDirInput, directories, workspaceContext, settings]);

  const handleRemoveDirConfirm = useCallback(() => {
    if (!removeDirTarget) return;

    // Remove from workspace context
    // ワークスペースコンテキストから削除する
    workspaceContext.removeDirectory(removeDirTarget);

    // Remove from settings (try both scopes)
    // 設定から削除する（両方のスコープを試す）
    // 【補足】User → Workspace の順に探し、最初に見つかったスコープからだけ削除して終了する（break）。
    for (const scope of [SettingScope.User, SettingScope.Workspace]) {
      const scopeSettings = settings.forScope(scope).settings;
      const contextSection = (scopeSettings as Record<string, unknown>)[
        'context'
      ] as Record<string, string[]> | undefined;
      const scopeDirs = contextSection?.['includeDirectories'];
      if (scopeDirs?.includes(removeDirTarget)) {
        const updated = scopeDirs.filter((d: string) => d !== removeDirTarget);
        settings.setValue(scope, 'context.includeDirectories', updated);
        break;
      }
    }

    setDirRefreshKey((k) => k + 1);
    setRemoveDirTarget(null);
    setView('ws-dir-list');
  }, [removeDirTarget, workspaceContext, settings]);

  // Filter rules for current tab
  // 現在のタブのルールに絞り込む
  const currentTabRules = useMemo(() => {
    if (activeTab.id === 'workspace') return [];
    return allRules.filter((r) => r.type === activeTab.id);
  }, [allRules, activeTab.id]);

  // Search-filtered rules
  // 検索で絞り込んだルール
  // 【補足】ルール文字列全体またはツール名に、検索語が大文字小文字を区別せず含まれるものを残す。
  const filteredRules = useMemo(() => {
    if (!searchQuery.trim()) return currentTabRules;
    const q = searchQuery.toLowerCase();
    return currentTabRules.filter(
      (r) =>
        r.rule.raw.toLowerCase().includes(q) ||
        r.rule.toolName.toLowerCase().includes(q),
    );
  }, [currentTabRules, searchQuery]);

  // Build radio items: "Add a new rule..." + filtered rules
  // ラジオボタンの項目を組み立てる: 「Add a new rule...（新しいルールを追加）」+ 絞り込んだルール
  const listItems = useMemo(() => {
    const items: Array<{
      label: string;
      value: string;
      key: string;
    }> = [
      {
        label: t('Add a new rule…'),
        value: '__add__',
        key: '__add__',
      },
    ];
    for (const r of filteredRules) {
      items.push({
        label: `${r.rule.raw}`,
        value: r.rule.raw,
        key: `${r.type}-${r.scope}-${r.rule.raw}`,
      });
    }
    return items;
  }, [filteredRules]);

  // --- Action handlers ---
  // --- 操作のハンドラー ---

  const handleTabCycle = useCallback(
    (direction: 1 | -1) => {
      const newIndex = (activeTabIndex + direction + tabs.length) % tabs.length;
      setActiveTabIndex(newIndex);
      setSearchQuery('');
      setIsSearchActive(false);
      setDirInputError('');
      // Set the appropriate default view for each tab
      // タブごとに適切な既定のビューを設定する
      const newTab = tabs[newIndex]!;
      setView(newTab.id === 'workspace' ? 'ws-dir-list' : 'rule-list');
    },
    [activeTabIndex, tabs],
  );

  const handleListSelect = useCallback(
    (value: string) => {
      if (value === '__add__') {
        setNewRuleInput('');
        setRuleInputError('');
        setView('add-rule-input');
        return;
      }
      // Selecting an existing rule → offer to delete
      // 既存のルールを選択 → 削除を提案する
      const found = filteredRules.find((r) => r.rule.raw === value);
      if (found) {
        setDeleteTarget(found);
        setView('delete-confirm');
      }
    },
    [filteredRules],
  );

  // 【補足】ルール入力の確定。core の parseRule() で構文を検証し（括弧の不一致などは invalid）、
  // 問題なければスコープ選択画面へ進む。
  const handleAddRuleSubmit = useCallback(() => {
    const trimmed = newRuleInput.trim();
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
    setView('add-rule-scope');
  }, [newRuleInput]);

  const handleScopeSelect = useCallback(
    (scope: SettingScope) => {
      if (!pm || activeTab.id === 'workspace') return;
      const ruleType = activeTab.id as RuleType;

      // Add to PermissionManager in-memory
      // メモリ上の PermissionManager に追加する（現在のセッションに即時反映）
      pm.addPersistentRule(pendingRuleText, ruleType);

      // Persist to settings file (with dedup)
      // 設定ファイルに保存する（重複は除く）
      // 【補足】currentRules はマージ済み設定（全スコープの和集合）から読むため、選んだスコープには
      // 他スコープ由来のルールも含めた一覧が書き込まれる点に注意。
      const key = `permissions.${ruleType}`;
      const perms = (settings.merged as Record<string, unknown>)[
        'permissions'
      ] as Record<string, string[]> | undefined;
      const currentRules = perms?.[ruleType] ?? [];
      if (!currentRules.includes(pendingRuleText)) {
        settings.setValue(scope, key, [...currentRules, pendingRuleText]);
      }

      // Refresh and go back
      // 一覧を再読み込みして戻る
      refreshRules();
      setView('rule-list');
      setPendingRuleText('');
    },
    [pm, activeTab.id, pendingRuleText, settings, refreshRules],
  );

  const handleDeleteConfirm = useCallback(() => {
    if (!pm || !deleteTarget) return;
    const ruleType = deleteTarget.type;

    // Remove from PermissionManager in-memory
    // メモリ上の PermissionManager から削除する
    pm.removePersistentRule(deleteTarget.rule.raw, ruleType);

    // Persist removal — find and remove from settings
    // We try both User and Workspace scopes
    //
    // 日本語
    // 削除を保存する — 設定から探して取り除く。
    // User と Workspace の両方のスコープを試す（最初に見つかったスコープからだけ削除する）。
    for (const scope of [SettingScope.User, SettingScope.Workspace]) {
      const scopeSettings = settings.forScope(scope).settings;
      const perms = (scopeSettings as Record<string, unknown>)[
        'permissions'
      ] as Record<string, string[]> | undefined;
      const scopeRules = perms?.[ruleType];
      if (scopeRules?.includes(deleteTarget.rule.raw)) {
        const updated = scopeRules.filter(
          (r: string) => r !== deleteTarget.rule.raw,
        );
        settings.setValue(scope, `permissions.${ruleType}`, updated);
        break;
      }
    }

    refreshRules();
    setDeleteTarget(null);
    setView('rule-list');
  }, [pm, deleteTarget, settings, refreshRules]);

  // --- Keypress handling ---
  // --- キー入力の処理 ---
  // 【補足】ビューごとの主な操作:
  // - rule-list: Esc（検索中なら検索解除、そうでなければ閉じる）/ Tab・←→ でタブ切り替え /
  //   Backspace で検索語を 1 文字削除 / 印字可能文字は検索語に追加。
  // - add-rule-input / add-rule-scope: Esc で 1 つ前の画面へ。
  // - delete-confirm / ws-remove-confirm: Enter で削除確定、Esc で取り消し。
  // - ws-dir-list: Esc で閉じる / Tab・←→ でタブ切り替え。ws-add-dir-input: Esc で一覧へ戻る。
  // テキスト入力欄（TextInput）内の文字入力や Enter は TextInput 側が処理する。

  useKeypress(
    (key) => {
      if (view === 'rule-list') {
        if (key.name === 'escape') {
          if (isSearchActive && searchQuery) {
            setSearchQuery('');
            setIsSearchActive(false);
          } else {
            onExit();
          }
          return;
        }
        if (key.name === 'tab') {
          handleTabCycle(1);
          return;
        }
        if (key.name === 'right' || key.name === 'left') {
          handleTabCycle(key.name === 'right' ? 1 : -1);
          return;
        }
        // Search input: backspace
        // 検索入力: Backspace キーの処理
        if (key.name === 'backspace' || key.name === 'delete') {
          if (searchQuery.length > 0) {
            setSearchQuery((prev) => prev.slice(0, -1));
          }
          return;
        }
        // Search input: printable characters
        // 検索入力: 印字可能な文字
        if (
          key.sequence &&
          !key.ctrl &&
          !key.meta &&
          key.sequence.length === 1 &&
          key.sequence >= ' '
        ) {
          setSearchQuery((prev) => prev + key.sequence);
          setIsSearchActive(true);
          return;
        }
      }
      if (view === 'add-rule-input') {
        if (key.name === 'escape') {
          setView('rule-list');
          return;
        }
      }
      if (view === 'add-rule-scope') {
        if (key.name === 'escape') {
          setView('add-rule-input');
          return;
        }
      }
      if (view === 'delete-confirm') {
        if (key.name === 'escape') {
          setDeleteTarget(null);
          setView('rule-list');
          return;
        }
        if (key.name === 'return') {
          handleDeleteConfirm();
          return;
        }
      }
      // Workspace tab views
      // Workspace タブのビュー
      if (view === 'ws-dir-list') {
        if (key.name === 'escape') {
          onExit();
          return;
        }
        if (key.name === 'tab') {
          handleTabCycle(1);
          return;
        }
        if (key.name === 'right' || key.name === 'left') {
          handleTabCycle(key.name === 'right' ? 1 : -1);
          return;
        }
      }
      if (view === 'ws-add-dir-input') {
        if (key.name === 'escape') {
          setDirInputError('');
          setView('ws-dir-list');
          return;
        }
      }
      if (view === 'ws-remove-confirm') {
        if (key.name === 'escape') {
          setRemoveDirTarget(null);
          setView('ws-dir-list');
          return;
        }
        if (key.name === 'return') {
          handleRemoveDirConfirm();
          return;
        }
      }
    },
    { isActive: true },
  );

  // --- Workspace tab: add directory input ---
  // --- Workspace タブ: ディレクトリ追加の入力画面 ---
  // 【補足】下の JSX 内コメントの訳: ファイルシステムの補完候補（↑/↓ で移動、Tab で適用）。
  // 補完候補があるときだけ TextInput に onTab / onUp / onDown を渡し、候補が無いときは通常の動作にする。
  if (activeTab.id === 'workspace' && view === 'ws-add-dir-input') {
    return (
      <Box flexDirection="column">
        <Text bold color={theme.text.accent}>
          {t('Add directory to workspace')}
        </Text>
        <Box height={1} />
        <Text color={theme.text.secondary} wrap="wrap">
          {t(
            'Qwen Code will be able to read files in this directory and make edits when auto-accept edits is on.',
          )}
        </Text>
        <Box height={1} />
        <Text>{t('Enter the path to the directory:')}</Text>
        <Box
          borderStyle="round"
          borderColor={theme.border.default}
          paddingLeft={1}
          paddingRight={1}
          marginTop={1}
        >
          <TextInput
            key={dirInputRemountKey}
            value={newDirInput}
            onChange={handleDirInputChange}
            onSubmit={handleAddDirSubmit}
            onTab={dirCompletions.length > 0 ? handleDirTabComplete : undefined}
            onUp={dirCompletions.length > 0 ? handleDirCompletionUp : undefined}
            onDown={
              dirCompletions.length > 0 ? handleDirCompletionDown : undefined
            }
            placeholder={t('Enter directory path…')}
            isActive={true}
            validationErrors={dirInputError ? [dirInputError] : []}
          />
        </Box>
        {/* Filesystem completions: ↑/↓ to navigate, Tab to apply */}
        {dirCompletions.length > 0 && (
          <Box flexDirection="column" marginTop={1} paddingLeft={2}>
            {dirCompletions.map((completion, idx) => {
              const name = nodePath.basename(completion);
              const isSelected = idx === completionIndex;
              return (
                <Box key={completion}>
                  <Text
                    bold={isSelected}
                    color={
                      isSelected ? theme.text.primary : theme.text.secondary
                    }
                  >
                    {`${name}/`}
                  </Text>
                  <Text color={theme.text.secondary}>{`    directory`}</Text>
                </Box>
              );
            })}
          </Box>
        )}
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('Tab to complete · Enter to add · Esc to cancel')}
          </Text>
        </Box>
      </Box>
    );
  }

  // --- Workspace tab: remove directory confirmation ---
  // --- Workspace タブ: ディレクトリ削除の確認画面 ---
  if (
    activeTab.id === 'workspace' &&
    view === 'ws-remove-confirm' &&
    removeDirTarget
  ) {
    return (
      <Box flexDirection="column">
        <Box
          borderStyle="round"
          borderColor={theme.border.default}
          flexDirection="column"
          padding={1}
        >
          <Text bold>{t('Remove directory?')}</Text>
          <Box height={1} />
          <Box marginLeft={2} flexDirection="column">
            <Text bold>{removeDirTarget}</Text>
          </Box>
          <Box height={1} />
          <Text>
            {t(
              'Are you sure you want to remove this directory from the workspace?',
            )}
          </Text>
        </Box>
        <Box marginTop={1} marginLeft={1}>
          <Text color={theme.text.secondary}>
            {t('Enter to confirm · Esc to cancel')}
          </Text>
        </Box>
      </Box>
    );
  }

  // --- Workspace tab: directory list (default) ---
  // --- Workspace タブ: ディレクトリ一覧（既定の画面） ---
  // 【補足】下の JSX 内コメントの訳:
  // - 初期（削除不可）ディレクトリ: ダッシュ付きで一覧と同じ見た目の階層にインライン表示する。
  //   先頭は元の作業ディレクトリ、それ以外は設定由来として表示される。
  // - 選択可能な一覧: 実行中に追加されたディレクトリ + 末尾の「Add directory…」。
  // 【注意: 実装との差異】JSX 内コメントは「Add directory…」が末尾にあると書いているが、
  // dirListItems は「Add directory…」を常に先頭に置いている（上の 'Add directory…' always FIRST）。
  if (activeTab.id === 'workspace') {
    const initialDirArray = Array.from(initialDirs);
    return (
      <Box flexDirection="column">
        <TabBar tabs={tabs} activeIndex={activeTabIndex} />
        <Text color={theme.text.secondary} wrap="wrap">
          {t(
            'Qwen Code can read files in the workspace, and make edits when auto-accept edits is on.',
          )}
        </Text>
        <Box height={1} />
        {/* Initial (non-removable) dirs: shown inline with dash, same visual level as list */}
        {initialDirArray.map((dir, idx) => (
          <Box key={dir} marginLeft={2}>
            <Text color={theme.text.secondary}>{'- '}</Text>
            <Text>{dir}</Text>
            <Text color={theme.text.secondary}>
              {idx === 0
                ? t('  (Original working directory)')
                : t('  (from settings)')}
            </Text>
          </Box>
        ))}
        {/* Selectable list: runtime-added dirs + 'Add directory…' at end */}
        <RadioButtonSelect
          items={dirListItems}
          onSelect={handleDirListSelect}
          isFocused={view === 'ws-dir-list'}
          showNumbers={true}
          showScrollArrows={false}
          maxItemsToShow={15}
        />
        <FooterHint view={view} />
      </Box>
    );
  }

  // --- Render views ---
  // --- 各ビューの描画 ---
  // 【補足】add-rule-input: ルール入力画面、add-rule-scope: 保存先スコープの選択画面、
  // delete-confirm: ルール削除の確認画面。

  if (view === 'add-rule-input') {
    return (
      <Box flexDirection="column">
        <Box
          borderStyle="round"
          borderColor={theme.border.default}
          flexDirection="column"
          padding={1}
        >
          <Text bold>
            {t('Add {{type}} permission rule', { type: activeTab.id })}
          </Text>
          <Box height={1} />
          <Text wrap="wrap">
            {t(
              'Permission rules are a tool name, optionally followed by a specifier in parentheses.',
            )}
          </Text>
          <Text>
            {t('e.g.,')} <Text bold>WebFetch</Text> {t('or')}{' '}
            <Text bold>Bash(ls:*)</Text>
          </Text>
          <Box height={1} />
          <Box
            borderStyle="round"
            borderColor={theme.border.default}
            paddingLeft={1}
            paddingRight={1}
          >
            <TextInput
              value={newRuleInput}
              onChange={setNewRuleInput}
              onSubmit={handleAddRuleSubmit}
              placeholder={t('Enter permission rule…')}
              isActive={true}
            />
          </Box>
          {ruleInputError && (
            <>
              <Box height={1} />
              <Text color={theme.status.error}>{ruleInputError}</Text>
            </>
          )}
        </Box>
        <Box marginTop={1} marginLeft={1}>
          <Text color={theme.text.secondary}>
            {t('Enter to submit · Esc to cancel')}
          </Text>
        </Box>
      </Box>
    );
  }

  if (view === 'add-rule-scope') {
    const scopeItems = getPermScopeItems();
    return (
      <Box flexDirection="column">
        <Box
          borderStyle="round"
          borderColor={theme.border.default}
          flexDirection="column"
          padding={1}
        >
          <Text bold>
            {t('Add {{type}} permission rule', { type: activeTab.id })}
          </Text>
          <Box height={1} />
          <Box marginLeft={2} flexDirection="column">
            <Text bold>{pendingRuleText}</Text>
            <Text color={theme.text.secondary}>
              {describeRule(pendingRuleText)}
            </Text>
          </Box>
          <Box height={1} />
          <Text>{t('Where should this rule be saved?')}</Text>
          <RadioButtonSelect
            items={scopeItems.map((s) => ({
              label: `${s.label}    ${s.description}`,
              value: s.value,
              key: s.key,
            }))}
            onSelect={handleScopeSelect}
            isFocused={true}
            showNumbers={true}
          />
        </Box>
        <Box marginTop={1} marginLeft={1}>
          <Text color={theme.text.secondary}>
            {t('Enter to confirm · Esc to cancel')}
          </Text>
        </Box>
      </Box>
    );
  }

  if (view === 'delete-confirm' && deleteTarget) {
    return (
      <Box flexDirection="column">
        <Box
          borderStyle="round"
          borderColor={theme.border.default}
          flexDirection="column"
          padding={1}
        >
          <Text bold>
            {t('Delete {{type}} rule?', { type: deleteTarget.type })}
          </Text>
          <Box height={1} />
          <Box marginLeft={2} flexDirection="column">
            <Text bold>{deleteTarget.rule.raw}</Text>
            <Text color={theme.text.secondary}>
              {describeRule(deleteTarget.rule.raw)}
            </Text>
            <Text color={theme.text.secondary}>
              {scopeLabel(deleteTarget.scope)}
            </Text>
          </Box>
          <Box height={1} />
          <Text>
            {t('Are you sure you want to delete this permission rule?')}
          </Text>
        </Box>
        <Box marginTop={1} marginLeft={1}>
          <Text color={theme.text.secondary}>
            {t('Enter to confirm · Esc to cancel')}
          </Text>
        </Box>
      </Box>
    );
  }

  // --- Default: rule-list view ---
  // --- 既定: ルール一覧画面 ---
  // 【補足】下の JSX 内コメントの訳: Search box = 検索ボックス、Rule list = ルール一覧。

  return (
    <Box flexDirection="column">
      <TabBar tabs={tabs} activeIndex={activeTabIndex} />
      <Text>{activeTab.description}</Text>
      {/* Search box */}
      <Box
        borderStyle="round"
        borderColor={theme.border.default}
        paddingLeft={1}
        paddingRight={1}
        width={60}
      >
        <Text color={theme.text.accent}>{'> '}</Text>
        {searchQuery ? (
          <Text>{searchQuery}</Text>
        ) : (
          <Text color={Colors.Gray}>{t('Search…')}</Text>
        )}
      </Box>
      <Box height={1} />
      {/* Rule list */}
      <RadioButtonSelect
        items={listItems}
        onSelect={handleListSelect}
        isFocused={view === 'rule-list'}
        showNumbers={true}
        showScrollArrows={false}
        maxItemsToShow={15}
      />
      <FooterHint view={view} />
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------
// サブコンポーネント

// 【補足】上部のタブバー。選択中のタブだけ背景色と文字色を反転して強調表示する。
function TabBar({
  tabs,
  activeIndex,
}: {
  tabs: Tab[];
  activeIndex: number;
}): React.JSX.Element {
  return (
    <Box marginBottom={1}>
      <Text color={theme.text.accent} bold>
        {t('Permissions:')}{' '}
      </Text>
      {tabs.map((tab, i) => (
        <Box key={tab.id} marginRight={2}>
          {i === activeIndex ? (
            <Text
              bold
              backgroundColor={theme.text.accent}
              color={theme.background.primary}
            >
              {` ${tab.label} `}
            </Text>
          ) : (
            <Text color={theme.text.secondary}>{` ${tab.label} `}</Text>
          )}
        </Box>
      ))}
      <Text color={theme.text.secondary}>{t('(←/→ or tab to cycle)')}</Text>
    </Box>
  );
}

// 【補足】一覧画面（rule-list / ws-dir-list）のときだけ操作ヒントを表示する。それ以外は空の Fragment。
function FooterHint({ view }: { view: DialogView }): React.JSX.Element {
  if (view !== 'rule-list' && view !== 'ws-dir-list') return <></>;
  return (
    <Box marginTop={1}>
      <Text color={theme.text.secondary}>
        {t(
          'Press ↑↓ to navigate · Enter to select · Type to search · Esc to cancel',
        )}
      </Text>
    </Box>
  );
}

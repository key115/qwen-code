/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useCallback, useMemo, useRef } from 'react';
import { Box, Text } from 'ink';
import {
  type PermissionBehavior,
  type PermissionRule,
  type PermissionRuleValue,
  type SettingsWriter,
  type UnreachableRule,
  type EditableSettingSource,
  type SessionPermissionManager,
  type AutoClassifier,
  permissionRuleValueToString,
  isEditableSource,
  deletePermissionRuleFromSettings,
  getAllowRules,
  getDenyRules,
  getAskRules,
} from '@qwen-code/core';
import { BaseTabDialog, type TabItem } from '../shared/BaseTabDialog.js';
import type { ShortcutHint } from '../../hooks/useContainerKeyboard.js';
import { PermissionRulesTab } from './PermissionRulesTab.js';
import { PermissionRuleInput } from './PermissionRuleInput.js';
import { AddPermissionRules } from './AddPermissionRules.js';
import { RuleDetails } from './RuleDetails.js';
import { TrustTab } from './TrustTab.js';
import {
  RecentDenialsTab,
  type RecentDenialsState,
} from './RecentDenialsTab.js';
import { useRegisterKeyboardContext } from '../../contexts/KeyboardContextRegistry.js';
import { usePermissionRules } from './usePermissionRules.js';
import { theme } from '../../semantic-colors.js';

// ── Types ────────────────────────────────────────────────────────────────────
// ── 型 ────────────────────────────────────────────────────────────────────

type TabType = 'recent' | 'allow' | 'ask' | 'deny' | 'trust';

interface PermissionRuleListProps {
  /** Close the dialog */
  // ダイアログを閉じる。
  onExit: (result?: string) => void;
  /** The session's permission module. Rules are read and written through it. */
  // セッションの権限モジュール。
  // ルールの読み書きはこれを通じて行う。
  permission: SessionPermissionManager;
  /**
   * The session's auto mode. The "Recently denied" tab reads the refusals this
   * session's classifier recorded — the list is per session, so the dialog can
   * never show what a different session was refused.
   */
  // このセッションの自動モード。
  // 「Recently denied」にはこのセッションの分類器が記録した拒否だけを表示し、他のセッションで拒否された内容を混在させない。
  autoMode: AutoClassifier;
  /** Settings writer for persistence */
  // 設定を永続化するための書き込み先。
  settingsWriter?: SettingsWriter;
  /** Initial tab to show */
  // 初めに表示するタブ。
  initialTab?: TabType;
  /** Whether folder trust feature is enabled */
  // フォルダーの信頼機能が有効かどうか。
  /** Called with command display strings when the user marks denials for retry */
  // 拒否された操作をユーザーが再試行対象にしたとき、表示用のコマンド文字列を渡して呼ぶ。
  onRetryDenials?: (commands: string[]) => void;
}

// ── Component ────────────────────────────────────────────────────────────────
// ── コンポーネント ────────────────────────────────────────────────────────────────

/**
 * Root component for the /permissions dialog.
 *
 * Implements a state machine that renders either:
 * - The main tabbed view (Recently denied / Allow / Ask / Deny)
 * - Sub-screens for adding rules, deleting rules, or viewing details
 *
 * State machine priority:
 *   selectedRule     → <RuleDetails>
 *   addingRuleToTab  → <PermissionRuleInput>
 *   validatedRule    → <AddPermissionRules>
 *   (default)        → <BaseTabDialog> with tabs
 */
// /permissions の親画面。
// 直近の拒否、許可、確認、拒否のタブと、ルール追加・削除・詳細の各画面を切り替える。
// ルール選択中なら詳細画面、追加先のタブが決まっていれば入力画面、入力の検証が終われば保存先の選択画面を優先し、それ以外ではタブ一覧を表示する。
export function PermissionRuleList({
  onExit,
  permission,
  autoMode,
  settingsWriter,
  initialTab,
  onRetryDenials,
}: PermissionRuleListProps): React.JSX.Element {
  // Register Dialog keyboard context to suppress Chat's key handlers (e.g. Enter → submit)
  // Without this, the ContextRouting system (priority 300) dispatches Enter to Chat's
  // input.submit action, which closes the dialog instead of reaching our TextInput.
  // Dialog のキー入力コンテキストを登録し、チャットの Enter 送信などを抑える。
  // 登録がないと優先度300の ContextRouting が Enter をチャットの input.submit に渡し、この画面の TextInput が受け取る前にダイアログが閉じてしまう。
  useRegisterKeyboardContext('Dialog', true);

  // Snapshot at mount, and only this session's refusals: the dialog lists what
  // had been denied when it opened rather than a feed that shifts underneath the
  // user while they read it.
  // 画面を開いた時点で、このセッションの拒否履歴だけを取得する。
  // ユーザーが読んでいる間に一覧の位置が変わらないよう、その時点の内容を表示する。
  const denials = useMemo(
    () => autoMode.getDenials(permission.getSessionId()),
    [autoMode, permission],
  );
  const hasDenials = denials.length > 0;
  const denialStateRef = useRef<RecentDenialsState>({
    approved: new Set(),
    retry: new Set(),
    denials: [],
  });
  const handleDenialStateChange = useCallback((state: RecentDenialsState) => {
    denialStateRef.current = state;
  }, []);

  // The dialog no longer keeps its own copy of the rules: the module is the live
  // state, and this handle re-reads it after every write. One owner for the whole
  // dialog — two would each miss the other's writes.
  // 最新のルールは権限モジュールが保持し、書き込みのたびにここから読み直す。
  // 画面側に別のコピーを作ると互いの変更が見えなくなるため、管理元はダイアログ全体で1つにする。
  const { rules, directories, apply } = usePermissionRules(permission);

  const [changes, setChanges] = useState<string[]>([]);
  const [deleteError, setDeleteError] = useState<string>();

  // --- State machine states ---
  // 画面遷移の各状態
  const [selectedRule, setSelectedRule] = useState<
    PermissionRule | undefined
  >();
  const [addingRuleToTab, setAddingRuleToTab] = useState<TabType | null>(null);
  const [validatedRule, setValidatedRule] = useState<{
    ruleValue: PermissionRuleValue;
    ruleBehavior: PermissionBehavior;
  } | null>(null);
  const [activeTab, setActiveTab] = useState<string>(
    () => initialTab ?? (hasDenials ? 'recent' : 'allow'),
  );
  const [lastFocusedRuleKey, setLastFocusedRuleKey] = useState<
    string | undefined
  >();

  // --- Exit handling ---
  // 画面を閉じる処理
  const handleClose = useCallback(() => {
    const s = denialStateRef.current;
    const denialsFor = (set: Set<number>) =>
      Array.from(set)
        .map((idx) => s.denials[idx])
        .filter((d): d is NonNullable<typeof d> => d !== undefined);

    // If user marked denials for retry, notify parent and exit
    // 拒否された操作に再試行の印が付いた場合は、親に通知して閉じる。
    const retryDenials = denialsFor(s.retry);
    if (retryDenials.length > 0) {
      const commands = retryDenials.map((d) => d.display);
      onRetryDenials?.(commands);
      onExit(
        `Permission granted for: ${commands.join(', ')}. You may now retry ${commands.length === 1 ? 'this command' : 'these commands'}.`,
      );
      return;
    }

    // If user approved denials (without retry), include in exit message
    // 再試行せずに許可した操作があれば、その件も終了時のメッセージに含める。
    const approvedDenials = denialsFor(s.approved);
    if (approvedDenials.length > 0 || changes.length > 0) {
      const approvedMsg =
        approvedDenials.length > 0
          ? [`Approved: ${approvedDenials.map((d) => d.display).join(', ')}`]
          : [];
      onExit([...approvedMsg, ...changes].join('\n'));
    } else {
      onExit('Permissions dialog dismissed');
    }
  }, [changes, onExit, onRetryDenials]);

  // --- Rule selection (view details / delete) ---
  // ルールを選び、詳細を表示するか削除する。
  const handleSelectRule = useCallback((rule: PermissionRule) => {
    setDeleteError(undefined);
    setSelectedRule(rule);
  }, []);

  const handleDeleteRule = useCallback(() => {
    if (!selectedRule) return;

    // Compute adjacent rule key for cursor restoration
    // 削除後のカーソル位置を復元するため、隣接するルールのキーを求める。
    const getRulesForBehavior = (b: PermissionBehavior) => {
      switch (b) {
        case 'allow':
          return getAllowRules(rules);
        case 'deny':
          return getDenyRules(rules);
        case 'ask':
          return getAskRules(rules);
        default:
          return [];
      }
    };
    const currentRules = getRulesForBehavior(selectedRule.ruleBehavior);
    const sortedRules = [...currentRules]
      .map((r) => ({ rule: r, key: permissionRuleValueToString(r.ruleValue) }))
      .sort((a, b) => a.key.toLowerCase().localeCompare(b.key.toLowerCase()));
    const deletedKey = permissionRuleValueToString(selectedRule.ruleValue);
    const idx = sortedRules.findIndex((r) => r.key === deletedKey);
    // Pick the next rule, or the previous one if we're deleting the last
    // 次のルールを選ぶ。
    // 末尾のルールを削除する場合は1つ前を選ぶ。
    const adjacentIdx = idx < sortedRules.length - 1 ? idx + 1 : idx - 1;
    const adjacentKey =
      adjacentIdx >= 0 ? sortedRules[adjacentIdx]?.key : undefined;

    // Delete from disk if source is editable
    // 定義元が編集可能なら、ディスクからルールを削除する。
    if (isEditableSource(selectedRule.source) && settingsWriter) {
      const editableSource = selectedRule.source;
      if (
        !deletePermissionRuleFromSettings(
          { ...selectedRule, source: editableSource },
          settingsWriter,
        )
      ) {
        setDeleteError(
          'Failed to delete permission rule. The current rule is unchanged. Retry or press Esc to cancel.',
        );
        return;
      }
    }

    setDeleteError(undefined);
    setLastFocusedRuleKey(adjacentKey);

    apply({
      type: 'removeRules',
      rules: [selectedRule.ruleValue],
      behavior: selectedRule.ruleBehavior,
      destination: selectedRule.source as EditableSettingSource,
    });

    setChanges((prev) => [
      ...prev,
      `Deleted ${selectedRule.ruleBehavior} rule: ${permissionRuleValueToString(selectedRule.ruleValue)}`,
    ]);
    setSelectedRule(undefined);
  }, [selectedRule, settingsWriter, apply, rules]);

  // --- Add new rule flow ---
  // 新しいルールを追加する手順
  const handleAddNewRule = useCallback((tab: TabType) => {
    setAddingRuleToTab(tab);
  }, []);

  const handleRuleInputSubmit = useCallback(
    (ruleValue: PermissionRuleValue, ruleBehavior: PermissionBehavior) => {
      setValidatedRule({ ruleValue, ruleBehavior });
      setAddingRuleToTab(null);
    },
    [],
  );

  const handleRuleInputCancel = useCallback(() => {
    setAddingRuleToTab(null);
  }, []);

  const handleAddRulesSuccess = useCallback(
    (rules: PermissionRule[], unreachable?: UnreachableRule[]) => {
      setValidatedRule(null);
      const newEntries: string[] = [];
      for (const rule of rules) {
        newEntries.push(
          `Added ${rule.ruleBehavior} rule: ${permissionRuleValueToString(rule.ruleValue)}`,
        );
      }
      if (unreachable && unreachable.length > 0) {
        for (const u of unreachable) {
          const severity = u.shadowType === 'deny' ? 'blocked' : 'shadowed';
          newEntries.push(
            `⚠ Warning: ${permissionRuleValueToString(u.rule.ruleValue)} is ${severity}`,
            `  ${u.reason}`,
            `  Fix: ${u.fix}`,
          );
        }
      }
      setChanges((prev) => [...prev, ...newEntries]);
    },
    [],
  );

  const handleAddRuleCancel = useCallback(() => {
    setValidatedRule(null);
  }, []);

  // --- State machine rendering ---
  // 現在の状態に対応する画面を描画する。
  const isAddingRule =
    addingRuleToTab !== null &&
    addingRuleToTab !== 'trust' &&
    addingRuleToTab !== 'recent';
  const isChoosingDestination = validatedRule !== null;
  const isViewingRule = selectedRule !== undefined;
  const showSubScreen = isAddingRule || isChoosingDestination || isViewingRule;

  // Tab definitions (stable across renders)
  // 描画のたびに変わらないタブの定義。
  const tabs: TabItem[] = useMemo(
    () => [
      ...(hasDenials ? [{ key: 'recent', label: 'Recently denied' }] : []),
      { key: 'allow', label: 'Allow' },
      { key: 'ask', label: 'Ask' },
      { key: 'deny', label: 'Deny' },
      // Always visible: the workspace's additional directories are a core
      // surface, not something the folder-trust feature gates.
      // ワークスペースの追加ディレクトリは基本機能なので、フォルダーの信頼機能の設定にかかわらず常に表示する。
      { key: 'trust', label: 'Trust' },
    ],
    [hasDenials],
  );

  // Dynamic footer hints based on active tab
  // 選択中のタブに合わせたフッターの操作ヒント。
  const extraHints: ShortcutHint[] = useMemo(() => {
    const hints: ShortcutHint[] = [
      { label: '↑↓ navigate', order: 10 },
      {
        label:
          activeTab === 'trust'
            ? 'Enter remove · x remove'
            : activeTab === 'recent'
              ? 'Enter approve · r retry'
              : 'Enter select',
        order: 20,
      },
    ];
    if (activeTab !== 'trust' && activeTab !== 'recent') {
      hints.push({ label: 'Type to search', order: 30 });
    }
    return hints;
  }, [activeTab]);

  // Keep BaseTabDialog always mounted to preserve internal state (selection
  // position, search query, keyboard registrations). Sub-screens render above
  // the hidden tab view and are conditionally mounted/unmounted as needed.
  // 選択位置、検索語、キー登録などの内部状態を保つため、BaseTabDialog は常にマウントしておく。
  // 必要に応じてタブ画面を隠し、その上に子画面を表示する。
  return (
    <Box flexDirection="column">
      {/* Sub-screen: View/delete rule（ルールの詳細・削除画面） */}
      {isViewingRule && selectedRule && (
        <PermissionErrorBoundary onReset={() => setSelectedRule(undefined)}>
          {deleteError && <Text color={theme.status.error}>{deleteError}</Text>}
          <RuleDetails
            rule={selectedRule}
            onDelete={handleDeleteRule}
            onCancel={() => setSelectedRule(undefined)}
          />
        </PermissionErrorBoundary>
      )}

      {/* Sub-screen: Add rule text input（新しいルールを入力する画面） */}
      {isAddingRule && (
        <PermissionErrorBoundary onReset={handleRuleInputCancel}>
          <PermissionRuleInput
            onCancel={handleRuleInputCancel}
            onSubmit={handleRuleInputSubmit}
            ruleBehavior={addingRuleToTab as PermissionBehavior}
            rules={rules}
          />
        </PermissionErrorBoundary>
      )}

      {/* Sub-screen: Choose save destination（ルールの保存先を選ぶ画面） */}
      {isChoosingDestination && validatedRule && (
        <PermissionErrorBoundary onReset={handleAddRuleCancel}>
          <AddPermissionRules
            onAddRules={handleAddRulesSuccess}
            onCancel={handleAddRuleCancel}
            ruleValues={[validatedRule.ruleValue]}
            ruleBehavior={validatedRule.ruleBehavior}
            applyUpdates={apply}
            rulesAfterApply={() => permission.getRules()}
            settingsWriter={settingsWriter}
          />
        </PermissionErrorBoundary>
      )}

      {/* Main tabbed view — always mounted, hidden when sub-screen is active（タブを備えた親画面。マウントしたままにして、子画面の表示中だけ隠す。） */}
      <Box display={showSubScreen ? 'none' : 'flex'} flexDirection="column">
        <BaseTabDialog
          title="Permissions"
          tabs={tabs}
          activeKey={activeTab}
          onTabChange={setActiveTab}
          onClose={handleClose}
          isActive={!showSubScreen}
          showSeparator={true}
          showContent={true}
          extraHints={extraHints}
        >
          {/* Unmount tab content when sub-screens are active to prevent
              keyboard context conflicts (multiple RadioButtonSelect instances
              competing for the same 'Select' context registration). BaseTabDialog
              itself stays mounted to avoid the freeze bug.（子画面の表示中はタブの中身をアンマウントし、複数の RadioButtonSelect が同じ Select コンテキストを登録し合って競合するのを防ぐ。画面が応答しなくなる既知の問題を避けるため、BaseTabDialog 自体はマウントを保つ。） */}
          {!showSubScreen && (
            <>
              {activeTab === 'recent' && (
                <RecentDenialsTab
                  initialDenials={denials}
                  onStateChange={handleDenialStateChange}
                />
              )}
              {(activeTab === 'allow' ||
                activeTab === 'ask' ||
                activeTab === 'deny') && (
                <PermissionRulesTab
                  tab={activeTab}
                  allRules={rules}
                  onSelectRule={handleSelectRule}
                  onAddNewRule={handleAddNewRule}
                  onCancel={handleClose}
                  isFocused={true}
                  lastFocusedRuleKey={lastFocusedRuleKey}
                />
              )}
              {activeTab === 'trust' && (
                <TrustTab
                  trustedDirectories={directories}
                  applyUpdates={apply}
                  onClose={handleClose}
                />
              )}
            </>
          )}
        </BaseTabDialog>
      </Box>
    </Box>
  );
}

// ── Error Boundary ─────────────────────────────────────────────────────────
// 描画エラーを受け止める境界

interface ErrorBoundaryState {
  error: Error | null;
}

class PermissionErrorBoundary extends React.Component<
  { children: React.ReactNode; onReset: () => void },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode; onReset: () => void }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override render(): React.ReactNode {
    if (this.state.error) {
      return (
        <Box flexDirection="column">
          <Text color="red" bold>
            Error in permissions dialog
          </Text>
          <Text color="red">{this.state.error.message}</Text>
          <Text dimColor>Press Esc to go back</Text>
        </Box>
      );
    }
    return this.props.children;
  }
}

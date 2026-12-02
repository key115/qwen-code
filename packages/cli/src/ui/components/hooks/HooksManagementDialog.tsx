/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/hooks` コマンドで開くフック管理ダイアログのルートコンポーネント。
// - 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（onClose に uiActions.closeHooksDialog を渡す）。
// - 責務は 3 つ:
//   1. 設定（User / Workspace の settings.json）、有効な拡張機能、現在セッションのセッションフックから
//      フック定義を集め、イベント → マッチャーグループ → フック設定 の表示用ツリー（HookEventDisplayInfo[]）を作る
//   2. 画面遷移を「ナビゲーションスタック」（配列の末尾が現在のステップ）で管理する
//      一覧（HooksListStep）→ イベント詳細（HookDetailStep）→ マッチャー詳細（HookMatcherDetailStep）→
//      フック詳細（HookConfigDetailStep）。Esc でスタックを 1 つ戻し、最下段なら閉じる
//   3. すべてのキー入力（↑↓ / Enter / Esc）をここで一括処理し、子ステップは表示専用にする
// - 読み取り専用で、フックの追加・編集機能は持たない。
import { useState, useCallback, useEffect, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { SettingScope } from '../../../config/settings.js';
import {
  HooksConfigSource,
  type HookDefinition,
  type HookConfig,
  type SessionHookEntry,
  createDebugLogger,
  HOOKS_CONFIG_FIELDS,
} from '@qwen-code/qwen-code-core';
import type {
  HooksManagementDialogProps,
  HookEventDisplayInfo,
} from './types.js';
import { HOOKS_MANAGEMENT_STEPS } from './types.js';
import { addConfigToMatcherGroup, getAllConfigs } from './matcherGrouping.js';
import { HooksListStep } from './HooksListStep.js';
import { HookDetailStep } from './HookDetailStep.js';
import { HookMatcherDetailStep } from './HookMatcherDetailStep.js';
import { HookConfigDetailStep } from './HookConfigDetailStep.js';
import { HooksDisabledStep } from './HooksDisabledStep.js';
import {
  DISPLAY_HOOK_EVENTS,
  getTranslatedSourceDisplayMap,
  createEmptyHookEventInfo,
  supportsMatchers,
} from './constants.js';
import { t } from '../../../i18n/index.js';

// 【補足】デバッグ用ロガー（タグ HOOKS_DIALOG）。不正なフック定義をスキップしたことなどを記録する。
const debugLogger = createDebugLogger('HOOKS_DIALOG');

// 【補足】settings.json から読んだ値（型が保証されない unknown）が、正しい形のフック設定かを確認する型ガード。
// 戻り値の型 `config is HookConfig` により、true を返した場合は呼び出し側で HookConfig 型として扱える。
// 種類ごとの必須フィールド: command→command 文字列、http→url 文字列、function→callback 関数、prompt→prompt 文字列。
function isValidHookConfig(config: unknown): config is HookConfig {
  if (typeof config !== 'object' || config === null || !('type' in config)) {
    return false;
  }
  const obj = config as Record<string, unknown>;
  if (obj['type'] === 'command') {
    return 'command' in obj && typeof obj['command'] === 'string';
  }
  if (obj['type'] === 'http') {
    return 'url' in obj && typeof obj['url'] === 'string';
  }
  if (obj['type'] === 'function') {
    return 'callback' in obj && typeof obj['callback'] === 'function';
  }
  if (obj['type'] === 'prompt') {
    return 'prompt' in obj && typeof obj['prompt'] === 'string';
  }
  return false;
}

// 【補足】1 つのフック定義（{ matcher?, sequential?, hooks: [...] }）の形を検証する型ガード。
// hooks 配列の全要素が正しいフック設定であり、matcher は文字列、sequential は真偽値である必要がある。
function isValidHookDefinition(def: unknown): def is HookDefinition {
  if (typeof def !== 'object' || def === null) {
    return false;
  }
  const obj = def as Record<string, unknown>;
  if (!('hooks' in obj) || !Array.isArray(obj['hooks'])) {
    return false;
  }
  for (const hook of obj['hooks']) {
    if (!isValidHookConfig(hook)) {
      return false;
    }
  }
  if ('matcher' in obj && typeof obj['matcher'] !== 'string') {
    return false;
  }
  if ('sequential' in obj && typeof obj['sequential'] !== 'boolean') {
    return false;
  }
  return true;
}

// 【補足】settings の `hooks` セクション全体の形を確認する。イベント名をキー、定義配列を値とするオブジェクトであること。
// HOOKS_CONFIG_FIELDS（イベントではない設定用フィールド名）に該当するキーは配列でなくても許容して読み飛ばす。
function isValidHooksRecord(hooks: unknown): hooks is Record<string, unknown> {
  if (typeof hooks !== 'object' || hooks === null) {
    return false;
  }
  const record = hooks as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (HOOKS_CONFIG_FIELDS.includes(key)) {
      continue;
    }
    if (!Array.isArray(value)) {
      return false;
    }
  }
  return true;
}

// 【補足】指定イベントの定義配列から、形が正しいものだけを取り出す。不正なものはデバッグログに残してスキップし、
// 1 件の不正な定義でダイアログ全体が表示できなくなるのを防ぐ。
function getValidHookDefinitions(
  hooksRecord: Record<string, unknown>,
  eventName: string,
): HookDefinition[] {
  const value = hooksRecord[eventName];
  if (!Array.isArray(value)) {
    return [];
  }
  const result: HookDefinition[] = [];
  for (const def of value) {
    if (isValidHookDefinition(def)) {
      result.push(def);
    } else {
      debugLogger.warn(
        `Skipping invalid hook definition for ${eventName}:`,
        def,
      );
    }
  }
  return result;
}

export function HooksManagementDialog({
  onClose,
}: HooksManagementDialogProps): React.JSX.Element {
  const config = useConfig();
  const settings = useSettings();
  const { columns: width } = useTerminalSize();
  const boxWidth = width - 4;

  // 【補足】上の boxWidth はダイアログ全体の枠幅で、端末幅から余白分を引いた値。
  // disableAllHooks が true なら、最初のステップを「無効化案内」画面（HooksDisabledStep）にする。
  const disableAllHooks = config?.getDisableAllHooks() ?? false;

  const [navigationStack, setNavigationStack] = useState<string[]>([
    disableAllHooks
      ? HOOKS_MANAGEMENT_STEPS.HOOKS_DISABLED
      : HOOKS_MANAGEMENT_STEPS.HOOKS_LIST,
  ]);
  // 【補足】状態の種類:
  // - selectedXxxIndex: Enter で「確定」した選択（イベント / マッチャー / フック設定）。-1 は未選択
  // - list/detail/matcherSelectedIndex: 各画面でカーソルが乗っている行（まだ確定していない）
  // - hooks / isLoading / loadError: 集めたフック情報と読み込み状態
  const [selectedHookIndex, setSelectedHookIndex] = useState<number>(-1);
  const [selectedMatcherIndex, setSelectedMatcherIndex] = useState<number>(-1);
  const [selectedConfigIndex, setSelectedConfigIndex] = useState<number>(-1);
  const [listSelectedIndex, setListSelectedIndex] = useState<number>(0);
  const [detailSelectedIndex, setDetailSelectedIndex] = useState<number>(0);
  const [matcherSelectedIndex, setMatcherSelectedIndex] = useState<number>(0);
  const [hooks, setHooks] = useState<HookEventDisplayInfo[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // 【補足】ナビゲーションスタックの末尾が現在のステップ。
  const currentStep =
    navigationStack[navigationStack.length - 1] ||
    HOOKS_MANAGEMENT_STEPS.HOOKS_LIST;

  const selectedHook = useMemo(() => {
    if (selectedHookIndex >= 0 && selectedHookIndex < hooks.length) {
      return hooks[selectedHookIndex];
    }
    return null;
  }, [hooks, selectedHookIndex]);

  const selectedMatcher = useMemo(() => {
    if (
      selectedHook &&
      selectedMatcherIndex >= 0 &&
      selectedMatcherIndex < selectedHook.matcherGroups.length
    ) {
      return selectedHook.matcherGroups[selectedMatcherIndex];
    }
    return null;
  }, [selectedHook, selectedMatcherIndex]);

  // 【補足】ダイアログ全体のキー入力ハンドラー。現在のステップごとに処理を分ける:
  // - 読み込み中/エラー時: Esc で閉じるだけ
  // - HOOKS_LIST: ↑↓ でカーソル移動、Enter で選択イベントを確定し HOOK_DETAIL へ、Esc で閉じる
  // - HOOK_DETAIL: マッチャー対応イベントならマッチャーグループを選んで HOOK_MATCHER_DETAIL へ、
  //   非対応ならフック一覧（平坦化）から選んで HOOK_CONFIG_DETAIL へ。Esc で戻る
  // - HOOK_MATCHER_DETAIL: グループ内のフックを選んで HOOK_CONFIG_DETAIL へ
  // - HOOK_CONFIG_DETAIL: Esc で戻るのみ
  // 【補足】handleNavigateBack は下で const 定義されているが、このコールバックが実際に呼ばれるのは定義後（キー入力時）なので参照できる。
  useKeypress(
    (key) => {
      if (isLoading || loadError) {
        if (key.name === 'escape') {
          onClose();
        }
        return;
      }

      switch (currentStep) {
        case HOOKS_MANAGEMENT_STEPS.HOOKS_DISABLED:
          if (key.name === 'escape') {
            onClose();
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOKS_LIST:
          if (keyMatchers[Command.SELECTION_UP](key)) {
            setListSelectedIndex((prev) => Math.max(0, prev - 1));
          } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
            setListSelectedIndex((prev) =>
              Math.min(hooks.length - 1, prev + 1),
            );
          } else if (key.name === 'return') {
            if (hooks.length > 0 && listSelectedIndex >= 0) {
              setSelectedHookIndex(listSelectedIndex);
              setSelectedMatcherIndex(-1);
              setSelectedConfigIndex(-1);
              setDetailSelectedIndex(0);
              setMatcherSelectedIndex(0);
              setNavigationStack((prev) => [
                ...prev,
                HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL,
              ]);
            }
          } else if (key.name === 'escape') {
            onClose();
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL:
          if (key.name === 'escape') {
            handleNavigateBack();
          } else if (selectedHook) {
            const matcherMode = supportsMatchers(selectedHook.event);
            if (matcherMode) {
              if (selectedHook.matcherGroups.length === 0) {
                break;
              }
              if (keyMatchers[Command.SELECTION_UP](key)) {
                setDetailSelectedIndex((prev) => Math.max(0, prev - 1));
              } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
                setDetailSelectedIndex((prev) =>
                  Math.min(selectedHook.matcherGroups.length - 1, prev + 1),
                );
              } else if (key.name === 'return') {
                setSelectedMatcherIndex(detailSelectedIndex);
                setMatcherSelectedIndex(0);
                setSelectedConfigIndex(-1);
                setNavigationStack((prev) => [
                  ...prev,
                  HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL,
                ]);
              }
            } else {
              const flatConfigs = getAllConfigs(selectedHook);
              if (flatConfigs.length === 0) {
                break;
              }
              if (keyMatchers[Command.SELECTION_UP](key)) {
                setDetailSelectedIndex((prev) => Math.max(0, prev - 1));
              } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
                setDetailSelectedIndex((prev) =>
                  Math.min(flatConfigs.length - 1, prev + 1),
                );
              } else if (key.name === 'return') {
                setSelectedMatcherIndex(-1);
                setSelectedConfigIndex(detailSelectedIndex);
                setNavigationStack((prev) => [
                  ...prev,
                  HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL,
                ]);
              }
            }
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL:
          if (key.name === 'escape') {
            handleNavigateBack();
          } else if (selectedMatcher && selectedMatcher.configs.length > 0) {
            if (keyMatchers[Command.SELECTION_UP](key)) {
              setMatcherSelectedIndex((prev) => Math.max(0, prev - 1));
            } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
              setMatcherSelectedIndex((prev) =>
                Math.min(selectedMatcher.configs.length - 1, prev + 1),
              );
            } else if (key.name === 'return') {
              setSelectedConfigIndex(matcherSelectedIndex);
              setNavigationStack((prev) => [
                ...prev,
                HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL,
              ]);
            }
          }
          break;

        case HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL:
          if (key.name === 'escape') {
            handleNavigateBack();
          }
          break;

        default:
          break;
      }
    },
    { isActive: true },
  );

  // 【補足】表示用のフック情報を集める（同期処理）。DISPLAY_HOOK_EVENTS の各イベントについて、次の順で追加する:
  // 1. ユーザー設定（~/.qwen/settings.json）の hooks
  // 2. ワークスペース設定（プロジェクトの .qwen/settings.json）の hooks（承認状態に応じて enabled を決める）
  // 3. 有効な拡張機能が提供する hooks
  // 4. 現在のセッションに動的登録されたセッションフック（一時的なもの）
  // マッチャー対応イベントはマッチャーごとにグループ化し、非対応イベントは '*' の 1 グループにまとめる（matcherGrouping.ts）。
  const fetchHooksData = useCallback((): HookEventDisplayInfo[] => {
    if (!config) return [];

    const userSettings = settings.forScope(SettingScope.User).settings;
    const workspaceSettings = settings.forScope(
      SettingScope.Workspace,
    ).settings;

    const sourceDisplayMap = getTranslatedSourceDisplayMap();

    const result: HookEventDisplayInfo[] = [];

    for (const eventName of DISPLAY_HOOK_EVENTS) {
      const hookInfo = createEmptyHookEventInfo(eventName);
      const groupByMatcher = supportsMatchers(eventName);

      const userSettingsRecord = userSettings as Record<string, unknown>;
      const userHooksRaw = userSettingsRecord?.['hooks'];
      if (isValidHooksRecord(userHooksRaw)) {
        const userDefs = getValidHookDefinitions(userHooksRaw, eventName);
        for (const def of userDefs) {
          for (const hookConfig of def.hooks) {
            addConfigToMatcherGroup(
              hookInfo,
              def.matcher,
              def.sequential,
              {
                config: hookConfig,
                source: HooksConfigSource.User,
                sourceDisplay: sourceDisplayMap[HooksConfigSource.User],
                enabled: true,
              },
              groupByMatcher,
            );
          }
        }
      }

      const workspaceSettingsRecord = workspaceSettings as Record<
        string,
        unknown
      >;
      const workspaceHooksRaw = workspaceSettingsRecord?.['hooks'];
      if (isValidHooksRecord(workspaceHooksRaw)) {
        const workspaceDefs = getValidHookDefinitions(
          workspaceHooksRaw,
          eventName,
        );
        for (const def of workspaceDefs) {
          for (const hookConfig of def.hooks) {
            addConfigToMatcherGroup(
              hookInfo,
              def.matcher,
              def.sequential,
              {
                config: hookConfig,
                source: HooksConfigSource.Project,
                sourceDisplay: sourceDisplayMap[HooksConfigSource.Project],
                // Match the execution accessor: pending/rejected withholds;
                // otherwise the block runs exactly when getProjectHooks()
                // serves it (approved, or explicitly trusted, or headless).
                // 日本語: 実行時のアクセサーと判定をそろえる。保留中/拒否済みなら実行されない。それ以外は
                // getProjectHooks() がこのブロックを返すとき（承認済み、明示的に信頼済み、またはヘッドレス実行）に
                // ちょうど実行される。
                // 【補足】プロジェクトフックは第三者のリポジトリから持ち込まれ得るため、ユーザー承認制になっている
                // （承認ダイアログは ProjectHooksApprovalDialog.tsx）。
                enabled:
                  !config.isProjectHooksPendingApproval() &&
                  config.getProjectHooks() !== undefined,
                rejected: config.isProjectHooksRejected(),
              },
              groupByMatcher,
            );
          }
        }
      }

      const extensions = config.getExtensions() || [];
      for (const extension of extensions) {
        if (extension.isActive && extension.hooks?.[eventName]) {
          const extensionHooks = extension.hooks[eventName];
          if (Array.isArray(extensionHooks)) {
            for (const def of extensionHooks) {
              if (isValidHookDefinition(def)) {
                for (const hookConfig of def.hooks) {
                  addConfigToMatcherGroup(
                    hookInfo,
                    def.matcher,
                    def.sequential,
                    {
                      config: hookConfig,
                      source: HooksConfigSource.Extensions,
                      sourceDisplay: extension.displayName ?? extension.name,
                      sourcePath: extension.path,
                      enabled: true,
                    },
                    groupByMatcher,
                  );
                }
              }
            }
          }
        }
      }

      // 【補足】セッションフックは実行中にプログラム側から登録されるもの（settings には無い）。
      // HookSystem が初期化済みでセッション ID がある場合のみ取得する。
      const hookSystem = config.getHookSystem();
      if (hookSystem) {
        const sessionId = config.getSessionId();
        if (sessionId) {
          const sessionHooksManager = hookSystem.getSessionHooksManager();
          const allSessionHooks =
            sessionHooksManager.getAllSessionHooks(sessionId);

          const eventSessionHooks = allSessionHooks.filter(
            (hook: SessionHookEntry) => hook.eventName === eventName,
          );

          for (const sessionHook of eventSessionHooks) {
            addConfigToMatcherGroup(
              hookInfo,
              sessionHook.matcher,
              sessionHook.sequential,
              {
                config: sessionHook.config as HookConfig,
                source: HooksConfigSource.Session,
                sourceDisplay: t('Session (temporary)'),
                enabled: true,
              },
              groupByMatcher,
            );
          }
        }
      }

      result.push(hookInfo);
    }

    return result;
  }, [config, settings]);

  // 【補足】マウント時（および config/settings 変化で fetchHooksData が作り直されたとき）にフック情報を読み込む。
  // 処理自体は同期だが、cancelled フラグでアンマウント後の setState を防ぐ定番の形をとっている。
  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setLoadError(null);
    try {
      debugLogger.debug('Fetching hooks data for dialog');
      const hooksData = fetchHooksData();
      debugLogger.debug('Hooks data fetched:', hooksData.length, 'events');
      if (!cancelled) {
        setHooks(hooksData);
      }
    } catch (error) {
      if (!cancelled) {
        debugLogger.error('Error loading hooks:', error);
        setLoadError(
          error instanceof Error ? error.message : 'Failed to load hooks',
        );
      }
    } finally {
      if (!cancelled) {
        setIsLoading(false);
      }
    }
    return () => {
      cancelled = true;
    };
  }, [fetchHooksData]);

  // 【補足】1 つ前のステップに戻る。スタックが 1 段しか無ければ（最初の画面なら）ダイアログを閉じる。
  // setState に関数を渡す形（関数型更新）で、常に最新のスタックを基に計算する。
  const handleNavigateBack = useCallback(() => {
    setNavigationStack((prev) => {
      if (prev.length <= 1) {
        onClose();
        return prev;
      }
      return prev.slice(0, -1);
    });
  }, [onClose]);

  // 【補足】詳細表示するフック設定を求める。マッチャー非対応イベントでは平坦化した一覧のインデックス、
  // 対応イベントでは選択中マッチャーグループ内のインデックスとして selectedConfigIndex を解釈する。
  const selectedConfig = useMemo(() => {
    if (!selectedHook) return null;
    if (!supportsMatchers(selectedHook.event)) {
      const flatConfigs = getAllConfigs(selectedHook);
      if (
        selectedConfigIndex >= 0 &&
        selectedConfigIndex < flatConfigs.length
      ) {
        return flatConfigs[selectedConfigIndex];
      }
      return null;
    }
    if (
      selectedMatcher &&
      selectedConfigIndex >= 0 &&
      selectedConfigIndex < selectedMatcher.configs.length
    ) {
      return selectedMatcher.configs[selectedConfigIndex];
    }
    return null;
  }, [selectedHook, selectedMatcher, selectedConfigIndex]);

  // 【補足】全イベントの設定済みフック総数。無効化案内画面（HooksDisabledStep）で表示する。
  const configuredHooksCount = useMemo(
    () =>
      hooks.reduce(
        (sum, hook) =>
          sum + hook.matcherGroups.reduce((s, g) => s + g.configs.length, 0),
        0,
      ),
    [hooks],
  );

  // 【補足】現在のステップに応じて中身を描画する。無効化案内は読み込み状態より優先して表示する。
  const renderContent = () => {
    if (currentStep === HOOKS_MANAGEMENT_STEPS.HOOKS_DISABLED) {
      return <HooksDisabledStep configuredHooksCount={configuredHooksCount} />;
    }

    if (isLoading) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text color={theme.text.secondary}>{t('Loading hooks...')}</Text>
        </Box>
      );
    }

    if (loadError) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text color={theme.status.error}>{t('Error loading hooks:')}</Text>
          <Text color={theme.text.secondary}>{loadError}</Text>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('Press Escape to close')}
            </Text>
          </Box>
        </Box>
      );
    }

    switch (currentStep) {
      case HOOKS_MANAGEMENT_STEPS.HOOKS_LIST:
        return (
          <HooksListStep
            hooks={hooks}
            selectedIndex={listSelectedIndex}
            hooksReloadable={Boolean(config?.getHookSystem())}
          />
        );

      case HOOKS_MANAGEMENT_STEPS.HOOK_DETAIL:
        if (selectedHook) {
          return (
            <HookDetailStep
              hook={selectedHook}
              selectedIndex={detailSelectedIndex}
            />
          );
        }
        return (
          <Box flexDirection="column" paddingX={1}>
            <Text color={theme.text.secondary}>{t('No hook selected')}</Text>
          </Box>
        );

      case HOOKS_MANAGEMENT_STEPS.HOOK_MATCHER_DETAIL:
        if (selectedHook && selectedMatcher) {
          return (
            <HookMatcherDetailStep
              hookEvent={selectedHook}
              matcherGroup={selectedMatcher}
              selectedIndex={matcherSelectedIndex}
            />
          );
        }
        return (
          <Box flexDirection="column" paddingX={1}>
            <Text color={theme.text.secondary}>{t('No matcher selected')}</Text>
          </Box>
        );

      case HOOKS_MANAGEMENT_STEPS.HOOK_CONFIG_DETAIL:
        if (selectedHook && selectedConfig) {
          return (
            <HookConfigDetailStep
              hookEvent={selectedHook}
              hookConfig={selectedConfig}
            />
          );
        }
        return (
          <Box flexDirection="column" paddingX={1}>
            <Text color={theme.text.secondary}>
              {t('No hook config selected')}
            </Text>
          </Box>
        );

      default:
        return null;
    }
  };

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.border.default}
      width={boxWidth}
      paddingX={1}
      paddingY={1}
    >
      {renderContent()}
    </Box>
  );
}

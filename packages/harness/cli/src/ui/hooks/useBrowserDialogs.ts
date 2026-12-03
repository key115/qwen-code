/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import type {
  ConfigLoadError,
  HookRegistryEntry,
} from '@qwen-code/core';
import type { SkillDisplayInfo } from '../components/SkillBrowser.js';

// 【補足】このファイルの役割: /skills、/plugins、/hooks、/mcp などのコマンドで開く「一覧（ブラウザー）＋詳細」ダイアログと、
// 設定読み込みエラーの詳細ダイアログの開閉状態をまとめて持つ React フック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（戻り値を UI の状態・操作として配る）。
// - どのダイアログも「is〇〇Open（開いているか）」と「選択中の項目」、open/close 関数の組で構成される。
//   close 時に選択中の項目も undefined に戻し、次に開いたとき前回の内容が残らないようにしている。
export interface UseBrowserDialogsReturn {
  // Skill browser + detail view
  // スキル一覧と詳細画面。
  isSkillBrowserOpen: boolean;
  isSkillDetailViewOpen: boolean;
  selectedSkillInfo: SkillDisplayInfo | undefined;
  openSkillBrowser: () => void;
  closeSkillBrowser: () => void;
  openSkillDetailView: (skill: SkillDisplayInfo) => void;
  closeSkillDetailView: () => void;

  // Plugin browser
  // プラグイン一覧。
  isPluginBrowserOpen: boolean;
  pluginBrowserArgs: string | undefined;
  openPluginBrowser: (args?: string) => void;
  closePluginBrowser: () => void;

  // Config error detail
  // 設定エラーの詳細。
  isConfigErrorDetailOpen: boolean;
  selectedConfigError: ConfigLoadError | undefined;
  configErrorLabel: string | undefined;
  openConfigErrorDetail: (error: ConfigLoadError, label: string) => void;
  closeConfigErrorDetail: () => void;

  // Hook browser + config
  // フックの一覧と設定。
  isHookBrowserOpen: boolean;
  isHookConfigDialogOpen: boolean;
  selectedHookEntry: HookRegistryEntry | undefined;
  openHookBrowser: () => void;
  closeHookBrowser: () => void;
  openHookConfigDialog: (entry: HookRegistryEntry) => void;
  closeHookConfigDialog: () => void;

  // MCP browser
  // MCP の一覧画面。
  isMcpBrowserOpen: boolean;
  openMcpBrowser: () => void;
  closeMcpBrowser: () => void;
}

/**
 * Bundles the inline browser/detail dialog state that doesn't have its own
 * specialized hook (skills, plugins, config-error, hooks, MCP). Each entry
 * is independent — extracting them together keeps the AppContainer body
 * shorter without coupling them to each other.
 */
// 専用のフックを持たないスキル、プラグイン、設定エラー、フック、MCP の一覧と詳細ダイアログの状態をまとめる。
// 各項目は独立したまま、AppContainer 本体を短く保つために同じ場所へ取り出す。
export function useBrowserDialogs(): UseBrowserDialogsReturn {
  const [isSkillBrowserOpen, setIsSkillBrowserOpen] = useState(false);
  const [isSkillDetailViewOpen, setIsSkillDetailViewOpen] = useState(false);
  const [selectedSkillInfo, setSelectedSkillInfo] = useState<
    SkillDisplayInfo | undefined
  >();

  const openSkillBrowser = useCallback(() => setIsSkillBrowserOpen(true), []);
  const closeSkillBrowser = useCallback(() => setIsSkillBrowserOpen(false), []);
  const openSkillDetailView = useCallback((skill: SkillDisplayInfo) => {
    setSelectedSkillInfo(skill);
    setIsSkillDetailViewOpen(true);
  }, []);
  const closeSkillDetailView = useCallback(() => {
    setIsSkillDetailViewOpen(false);
    setSelectedSkillInfo(undefined);
  }, []);

  const [isPluginBrowserOpen, setIsPluginBrowserOpen] = useState(false);
  const [pluginBrowserArgs, setPluginBrowserArgs] = useState<
    string | undefined
  >();
  const openPluginBrowser = useCallback((args?: string) => {
    setPluginBrowserArgs(args);
    setIsPluginBrowserOpen(true);
  }, []);
  const closePluginBrowser = useCallback(() => {
    setIsPluginBrowserOpen(false);
    setPluginBrowserArgs(undefined);
  }, []);

  const [isConfigErrorDetailOpen, setIsConfigErrorDetailOpen] = useState(false);
  const [selectedConfigError, setSelectedConfigError] = useState<
    ConfigLoadError | undefined
  >();
  const [configErrorLabel, setConfigErrorLabel] = useState<
    string | undefined
  >();
  const openConfigErrorDetail = useCallback(
    (error: ConfigLoadError, label: string) => {
      setSelectedConfigError(error);
      setConfigErrorLabel(label);
      setIsConfigErrorDetailOpen(true);
    },
    [],
  );
  const closeConfigErrorDetail = useCallback(() => {
    setIsConfigErrorDetailOpen(false);
    setSelectedConfigError(undefined);
    setConfigErrorLabel(undefined);
  }, []);

  const [isHookBrowserOpen, setIsHookBrowserOpen] = useState(false);
  const [isHookConfigDialogOpen, setIsHookConfigDialogOpen] = useState(false);
  const [selectedHookEntry, setSelectedHookEntry] = useState<
    HookRegistryEntry | undefined
  >();
  const openHookBrowser = useCallback(() => setIsHookBrowserOpen(true), []);
  // 【補足】フック一覧を閉じるときは、その上に重なっているフック設定ダイアログもまとめて閉じる。
  const closeHookBrowser = useCallback(() => {
    setIsHookBrowserOpen(false);
    setIsHookConfigDialogOpen(false);
    setSelectedHookEntry(undefined);
  }, []);
  const openHookConfigDialog = useCallback((entry: HookRegistryEntry) => {
    setSelectedHookEntry(entry);
    setIsHookConfigDialogOpen(true);
  }, []);
  const closeHookConfigDialog = useCallback(() => {
    setIsHookConfigDialogOpen(false);
    setSelectedHookEntry(undefined);
  }, []);

  const [isMcpBrowserOpen, setIsMcpBrowserOpen] = useState(false);
  const openMcpBrowser = useCallback(() => setIsMcpBrowserOpen(true), []);
  const closeMcpBrowser = useCallback(() => setIsMcpBrowserOpen(false), []);

  return {
    isSkillBrowserOpen,
    isSkillDetailViewOpen,
    selectedSkillInfo,
    openSkillBrowser,
    closeSkillBrowser,
    openSkillDetailView,
    closeSkillDetailView,

    isPluginBrowserOpen,
    pluginBrowserArgs,
    openPluginBrowser,
    closePluginBrowser,

    isConfigErrorDetailOpen,
    selectedConfigError,
    configErrorLabel,
    openConfigErrorDetail,
    closeConfigErrorDetail,

    isHookBrowserOpen,
    isHookConfigDialogOpen,
    selectedHookEntry,
    openHookBrowser,
    closeHookBrowser,
    openHookConfigDialog,
    closeHookConfigDialog,

    isMcpBrowserOpen,
    openMcpBrowser,
    closeMcpBrowser,
  };
}

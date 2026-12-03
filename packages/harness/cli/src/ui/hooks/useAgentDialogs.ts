/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import type { AgentDefinition } from '@qwen-code/core';
import type { SourceTabKey } from '../components/AgentBrowser.js';

// 【補足】このファイルの役割: サブエージェント関連の 2 つのダイアログ（エージェント一覧を見る「エージェントブラウザー」と、
// 1 つのエージェントの設定ダイアログ）の開閉状態を持つ React カスタムフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx。戻り値を UI の状態・操作として各コンポーネントへ渡す。
// - React のフック（useState / useCallback）は関数コンポーネントの中で状態を保持する仕組みで、
//   Java でいうとインスタンスフィールド＋setter に近い役割を持つ。
export interface UseAgentDialogsReturn {
  isAgentConfigDialogOpen: boolean;
  isAgentBrowserOpen: boolean;
  agentBrowserActiveTab: SourceTabKey;
  selectedAgentName: string | undefined;
  selectedAgentDefinition: AgentDefinition | undefined;
  setAgentBrowserActiveTab: (tab: SourceTabKey) => void;
  openAgentConfigDialog: (name: string, definition: AgentDefinition) => void;
  closeAgentConfigDialog: () => void;
  openAgentBrowser: () => void;
  closeAgentBrowser: () => void;
}

/**
 * Owns agent-related dialog state: the per-agent config dialog and the
 * agent browser. The config dialog tracks the selected agent's identity
 * (name, definition) so the dialog body can render without extra plumbing
 * through the parent.
 */
// エージェント別の設定ダイアログとエージェントブラウザーの状態を管理する。
// 設定ダイアログは選択中のエージェントの名前と定義を保持し、親を経由して追加の値を渡さずに本文を描画できるようにする。
export function useAgentDialogs(): UseAgentDialogsReturn {
  const [isAgentConfigDialogOpen, setIsAgentConfigDialogOpen] = useState(false);
  const [isAgentBrowserOpen, setIsAgentBrowserOpen] = useState(false);
  const [agentBrowserActiveTab, setAgentBrowserActiveTab] =
    useState<SourceTabKey>('project');
  const [selectedAgentName, setSelectedAgentName] = useState<
    string | undefined
  >();
  const [selectedAgentDefinition, setSelectedAgentDefinition] = useState<
    AgentDefinition | undefined
  >();

  // 【補足】useCallback(fn, []) は依存配列が空なので、再描画しても同じ関数インスタンスを返す。
  // 子コンポーネントに渡しても不要な再描画を起こさないための定番の書き方。
  const openAgentConfigDialog = useCallback(
    (name: string, definition: AgentDefinition) => {
      setSelectedAgentName(name);
      setSelectedAgentDefinition(definition);
      setIsAgentConfigDialogOpen(true);
    },
    [],
  );

  const closeAgentConfigDialog = useCallback(() => {
    setIsAgentConfigDialogOpen(false);
    setSelectedAgentName(undefined);
    setSelectedAgentDefinition(undefined);
  }, []);

  const openAgentBrowser = useCallback(() => {
    setIsAgentBrowserOpen(true);
  }, []);

  // 【補足】閉じるときにタブを既定の 'project' に戻し、次に開いたときは常に同じタブから始まるようにする。
  const closeAgentBrowser = useCallback(() => {
    setIsAgentBrowserOpen(false);
    setAgentBrowserActiveTab('project');
  }, []);

  return {
    isAgentConfigDialogOpen,
    isAgentBrowserOpen,
    agentBrowserActiveTab,
    selectedAgentName,
    selectedAgentDefinition,
    setAgentBrowserActiveTab,
    openAgentConfigDialog,
    closeAgentConfigDialog,
    openAgentBrowser,
    closeAgentBrowser,
  };
}

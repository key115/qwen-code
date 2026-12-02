/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 成果物（artifact）パネル等が「どのワークスペースのファイルを操作するか」を
// React のコンテキストから解決するフック useArtifactWorkspaceTarget() を提供する薄いラッパー。
// 実体のロジックは artifact-workspace-target.ts の useArtifactWorkspaceTargetFromRuntime() にあり、
// ここでは useWorkspace()（daemon 接続状態）と useWorkspaceActions()（主ワークスペースの操作群）を
// コンテキストから取り出して渡すだけ。ArtifactPanel.tsx などから使われる。
// 型や resolveArtifactWorkspaceOwner は、既存の import 先を変えずに済むようここから再 export している。
import {
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  resolveArtifactWorkspaceOwner,
  useArtifactWorkspaceTargetFromRuntime,
  type ArtifactWorkspaceActions,
  type ArtifactWorkspaceOwner,
  type ArtifactWorkspaceTarget,
} from './artifact-workspace-target.js';

export {
  resolveArtifactWorkspaceOwner,
  type ArtifactWorkspaceActions,
  type ArtifactWorkspaceOwner,
  type ArtifactWorkspaceTarget,
};

// 【補足】workspaceCwd（対象ワークスペースのパス）に対応する target（所有者情報 + 操作群）を返す。
// 解決できない（未信頼・曖昧・未指定など）場合は undefined。React フックなので、コンポーネントの
// 描画関数のトップレベルでのみ呼べる（条件分岐やループの中で呼んではいけない）。
export function useArtifactWorkspaceTarget(
  workspaceCwd: string | undefined,
): ArtifactWorkspaceTarget | undefined {
  const workspace = useWorkspace();
  const primaryActions = useWorkspaceActions();
  return useArtifactWorkspaceTargetFromRuntime(
    workspace,
    primaryActions,
    workspaceCwd,
  );
}

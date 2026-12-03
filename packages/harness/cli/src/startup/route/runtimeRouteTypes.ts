/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionResumeData, StartupWarning } from '@qwen-code/core';
import type { SessionHandle } from '../../session/session.js';
import type { StartupCoordinator } from '../startupCoordinator.js';
import type { WorktreeStartupRequest } from '../../utils/worktreeStartupRequest.js';
import type { SessionBrowserOpenOptions } from '../../ui/hooks/useSessionBrowser.js';

import type { RebuildInteractiveProject } from '../../interactiveProjectRuntime.js';
import type { SessionUiBinding } from '../../ui/session/prepareSessionUi.js';

// 【補足】このファイルの役割: 対話モードの起動経路（interactiveRouteRunner.ts の
// runInteractiveRoute）に渡すオプションの型定義。rootCommandHandler.ts で組み立てられる。
// session があれば「既存セッションに UI を結び付ける」形、無ければローカルセッションとして起動する。
// resumedSessionData はセッション再開（--resume 等）時の復元データ、themeError はテーマ読み込み
// エラー、worktreeStartupRequest は git worktree 起動要求、rebuildProject はプロジェクト切替時の
// 再構築関数。
export interface RuntimeRouteRunnerOptions {
  startupCoordinator: StartupCoordinator;
  themeError: string | null;
  startupWarnings: StartupWarning[];
  resumedSessionData?: SessionResumeData;
  session?: SessionHandle;
  initialSessionBrowserOptions?: SessionBrowserOpenOptions;
  worktreeStartupRequest?: WorktreeStartupRequest;
  initialSessionTitle?: string;
  rebuildProject?: RebuildInteractiveProject;
  sessionUi?: SessionUiBinding;
}

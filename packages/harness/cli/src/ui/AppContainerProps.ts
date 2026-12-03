/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TUI の状態管理の中心である AppContainer（AppContainer.tsx）が
// 受け取る props（引数）の型定義。interactiveCli.tsx や framework/tuiAppFramework.ts が
// 起動時の設定・セッション再開情報などを詰めて渡す。
// `import type` は型としてのみ使う import で、コンパイル後の JS には残らない（実行時依存を増やさない）。
import type { ComponentType, MutableRefObject } from 'react';
import type {
  Config,
  SessionResumeData,
  StartupWarning,
} from '@qwen-code/core';
import type { WorktreeStartupRequest } from '../utils/worktreeStartupRequest.js';
import type { SessionBrowserOpenOptions } from './hooks/useSessionBrowser.js';
import type {
  ProjectResumeHandler,
  SessionResumeOptions,
} from './hooks/useSessionResume.js';
import type { SessionGate } from './sessionGate.js';
import type { SessionUiBinding } from './session/prepareSessionUi.js';

export interface AppContainerProps {
  config: Config;
  /** Product session gate mounted above every other control. */
  // 他のすべての操作部品より上にマウントする、製品側のセッション開始条件の確認画面。
  SessionGate?: SessionGate;
  // 【補足】以下の主なフィールド（`?` 付きは省略可能 = Java の Optional に近い）:
  // - startupWarnings: 起動時に画面へ表示する警告
  // - version: CLI のバージョン文字列
  // - themeError: テーマ読み込み失敗時のエラーメッセージ（なければ null）
  // - resumedSessionData / initialResumeOptions: --resume 等で過去セッションを再開する場合のデータ
  // - initialSessionBrowserOptions: 起動直後にセッション一覧画面を開く場合の指定
  // - worktreeStartupRequest: git worktree 上で起動する要求
  // - onInitialResumeComplete: 起動時の再開処理が終わったときのコールバック
  // - initialPromptSubmittedRef: 初期プロンプトを送信済みかを共有する可変参照（useRef）
  startupWarnings?: StartupWarning[];
  version: string;
  themeError: string | null;
  resumedSessionData?: SessionResumeData;
  sessionUi?: SessionUiBinding;
  initialSessionTitle?: string;
  initialSessionBrowserOptions?: SessionBrowserOpenOptions;
  worktreeStartupRequest?: WorktreeStartupRequest;
  onProjectResume?: ProjectResumeHandler;
  initialResumeOptions?: SessionResumeOptions;
  onInitialResumeComplete?: (success: boolean) => void;
  initialPromptSubmittedRef?: MutableRefObject<boolean>;
}

// 【補足】AppContainer として差し替え可能なコンポーネントの型（製品ごとに独自実装を渡せる）。
export type AppContainerComponent = ComponentType<AppContainerProps>;

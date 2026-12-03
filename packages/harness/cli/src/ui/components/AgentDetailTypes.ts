/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentDefinition, AgentSource, Config } from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: エージェント（サブエージェント定義）の詳細画面
// （AgentDetailView.tsx / AgentDetailFieldRow.tsx など）で共有する型定義だけを置くファイル。
// 型だけを分離することで、コンポーネント同士の循環 import を避けている【推測】。

// 【補足】詳細ページに渡す props。definition はエージェント定義本体、source は定義の出所
// （組み込み / ユーザー / プロジェクト等）、filePath はファイルから読み込んだエージェントの場合のみ存在。
// onRunAgent は「このエージェントを実行」アクションで、名前と依頼文を受け取る。

export interface AgentDetailPageProps {
  agentName: string;
  description: string;
  definition: AgentDefinition;
  filePath?: string;
  source?: AgentSource;
  config: Config;
  settings: LoadedSettings;
  onClose: () => void;
  onSave?: () => void;
  onRunAgent?: (name: string, query: string) => void;
}

/** Final field descriptions shared by rendering, navigation, and persistence. */
// 表示、項目間の移動、保存で共通して使う最終的な項目定義。
// 【補足】type で区別するユニオン型:
// - 'select' … 選択肢から値を選ぶ設定項目。path は設定オブジェクト内の書き込み先
//   （例: ['model'] → definition.model）。
// - 'action' … 押すと処理が走るボタン行（実行 / 編集 / 削除）。
export type AgentDetailField =
  | {
      type: 'select';
      key: string;
      label: string;
      path: string[];
      options: Array<{ label: string; value: unknown }>;
    }
  | {
      type: 'action';
      key: 'runAgent' | 'editAgent' | 'deleteAgent';
      label: string;
      actionLabel: string;
    };

export interface AgentDetailEditorProps extends AgentDetailPageProps {
  fields: readonly AgentDetailField[];
}

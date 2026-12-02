/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャット入力欄（ChatEditor）に差し込む「追加 UI 部品」の型定義。
// 音声入力ボタン（VoiceButton）、リアルタイム音声ボタン（LiveVoiceButton）、
// ブランチ選択ポップオーバー（BranchPickerPopover）を外から注入できるようにしている。
// 実体の注入値は ./daemon-composer-integrations.ts の DAEMON_COMPOSER_INTEGRATIONS で、
// components/ChatPane.tsx と App.tsx が ChatEditor の composerIntegrations プロップとして渡す。
// 【推測】ChatEditor 自体がこれらの重いデーモン依存モジュールを直接 import しないための
// 依存性注入（DI）。注入されなければ該当ボタンは描画されない（ChatEditor.tsx 側で `?.` 参照）。
// 【補足】ここの import はすべて `import type`（型だけの import）で、ビルド後の JS には残らない。
// Java の import と違い、実行時の依存を生まないのがポイント。

import type { ComponentProps, ComponentType, RefAttributes } from 'react';
import type { VoiceButton, VoiceButtonHandle } from '../../voice/VoiceButton';
import type { LiveVoiceButton } from '../../live/LiveVoiceButton';
import type { BranchPickerPopover } from '../BranchPickerPopover';

// 【補足】各プロパティは省略可能（`?`）かつ読み取り専用（`readonly`）。
// `ComponentProps<typeof X>` は「コンポーネント X が受け取る props の型」を取り出す型ユーティリティで、
// 実装と同じ props を持つ任意のコンポーネントを差し替えとして受け付けられる。
// VoiceButton だけは `RefAttributes<VoiceButtonHandle>` を足して ref（命令的ハンドル）も受け取れるようにしている。
export interface ComposerIntegrations {
  readonly VoiceButton?: ComponentType<
    ComponentProps<typeof VoiceButton> & RefAttributes<VoiceButtonHandle>
  >;
  readonly LiveVoiceButton?: ComponentType<
    ComponentProps<typeof LiveVoiceButton>
  >;
  readonly BranchPickerPopover?: ComponentType<
    ComponentProps<typeof BranchPickerPopover>
  >;
}

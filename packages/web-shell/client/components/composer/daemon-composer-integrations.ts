/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン接続版 Web Shell で使う ComposerIntegrations の実体。
// 音声入力・リアルタイム音声・ブランチ選択の実コンポーネントを 1 つのオブジェクトにまとめ、
// components/ChatPane.tsx と App.tsx が ChatEditor の composerIntegrations プロップとして渡す。
// 型定義は ./composer-integrations.ts を参照。

import { VoiceButton } from '../../voice/VoiceButton';
import { LiveVoiceButton } from '../../live/LiveVoiceButton';
import { BranchPickerPopover } from '../BranchPickerPopover';
import type { ComposerIntegrations } from './composer-integrations';

// 【補足】`Required<T>` は T の全プロパティを必須にする型ユーティリティ。
// 「3 つとも必ず提供する」ことを型で保証し、追加漏れをコンパイル時に検出できる。
export const DAEMON_COMPOSER_INTEGRATIONS: Required<ComposerIntegrations> = {
  VoiceButton,
  LiveVoiceButton,
  BranchPickerPopover,
};

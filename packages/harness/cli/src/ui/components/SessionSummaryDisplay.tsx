/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 終了時（/quit など）に会話履歴へ出す「セッションのまとめ」表示。
// HistoryItemDisplay.tsx が履歴項目の種類が終了サマリーのときにこのコンポーネントを描画する。
// 中身の見た目は StatsDisplay.tsx に任せ、渡す props（タイトル・所要時間・再開コマンド等のフッター）は
// hooks/useSessionSummaryProps.ts が組み立てる。つまりこのファイルは両者をつなぐだけの薄いラッパー。
import type React from 'react';
import { StatsDisplay } from './StatsDisplay.js';
import { useSessionSummaryProps } from '../hooks/useSessionSummaryProps.js';

// 【補足】`React.FC<{ duration: string }>` は「props として duration（表示用の経過時間文字列）を受け取る関数コンポーネント」の型。
// `{...obj}` は JSX のスプレッド構文で、フックが返したオブジェクトの各プロパティをそのまま props として渡す。
// フック（useXxx）は React のルール上コンポーネント本体の中で呼ぶ必要があるため、ここで呼んでいる。
export const SessionSummaryDisplay: React.FC<{ duration: string }> = ({
  duration,
}) => <StatsDisplay {...useSessionSummaryProps(duration)} />;

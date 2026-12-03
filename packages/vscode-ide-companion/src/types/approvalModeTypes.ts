/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - ツール実行の「承認モード」（plan / default / auto-edit / auto / yolo）の定数・型・UI 表示情報を定義する。
//   承認モードは、エージェントがファイル編集やコマンド実行をするときにユーザー確認を求めるかどうかを決める。
// - モードの一覧は SDK の DAEMON_APPROVAL_MODES を唯一の情報源とし、ここでは Java の enum 風に使える
//   定数オブジェクト ApprovalMode を作っている。
// - types/acpTypes.ts から再エクスポートされ、Webview のモード切り替えボタンなどで使われる。
import {
  DAEMON_APPROVAL_MODES,
  type DaemonApprovalMode,
} from '@qwen-code/sdk/daemon';

// 【補足】各モード名をキーとし、値も同じモード名リテラル型とするマップ型。例: { plan: 'plan', yolo: 'yolo', ... }
// Object.fromEntries() で実行時にこの形のオブジェクトを作り、型アサーションで型を付けている。
type ApprovalModeByValue = {
  [Mode in DaemonApprovalMode]: Mode;
};

const APPROVAL_MODE_BY_VALUE = Object.fromEntries(
  DAEMON_APPROVAL_MODES.map((mode) => [mode, mode]),
) as ApprovalModeByValue;

export const ApprovalMode = {
  PLAN: APPROVAL_MODE_BY_VALUE.plan,
  DEFAULT: APPROVAL_MODE_BY_VALUE.default,
  AUTO_EDIT: APPROVAL_MODE_BY_VALUE['auto-edit'],
  AUTO: APPROVAL_MODE_BY_VALUE.auto,
  YOLO: APPROVAL_MODE_BY_VALUE.yolo,
} as const;

// 【補足】同名の値（上の const）と型（この type）を併存させるのは TS の定番パターン。
// `ApprovalMode.PLAN` と書けば値、`mode: ApprovalMode` と書けば型（'plan' | 'default' | ... のユニオン）になる。
export type ApprovalMode = DaemonApprovalMode;

/**
 * Mapping from string values to enum values for runtime conversion
 *
 * 日本語
 * 実行時に文字列値を列挙値へ変換するためのマッピング。
 * 【補足】型を Record<string, ...> に広げているので、未知の文字列で引くと undefined が返る（検証に使える）。
 */
export const APPROVAL_MODE_MAP: Record<string, ApprovalMode> =
  APPROVAL_MODE_BY_VALUE;

/**
 * UI display information for each approval mode
 *
 * 日本語
 * 各承認モードの UI 表示情報（ボタンのラベル、ツールチップ、アイコン種別）。
 * 【補足】`[ApprovalMode.PLAN]: ...` は計算プロパティ名（computed property name）で、キーに式の値を使う構文。
 */
export const APPROVAL_MODE_INFO: Record<
  ApprovalMode,
  {
    label: string;
    title: string;
    iconType?: 'edit' | 'auto' | 'plan' | 'yolo';
  }
> = {
  [ApprovalMode.PLAN]: {
    label: 'Plan mode',
    title: 'Qwen will plan before executing. Click to switch modes.',
    iconType: 'plan',
  },
  [ApprovalMode.DEFAULT]: {
    label: 'Ask before edits',
    title: 'Qwen will ask before each edit. Click to switch modes.',
    iconType: 'edit',
  },
  [ApprovalMode.AUTO_EDIT]: {
    label: 'Edit automatically',
    title: 'Qwen will edit files automatically. Click to switch modes.',
    iconType: 'auto',
  },
  [ApprovalMode.AUTO]: {
    label: 'Auto',
    title:
      'Qwen will use a classifier to auto-approve safe tools and block risky ones. Click to switch modes.',
    iconType: 'auto',
  },
  [ApprovalMode.YOLO]: {
    label: 'YOLO',
    title: 'Automatically approve all tools. Click to switch modes.',
    iconType: 'yolo',
  },
};

/**
 * Get UI display information for an approval mode from string value
 *
 * 日本語
 * 文字列値から承認モードの UI 表示情報を取得する。未知のモードなら「Unknown mode」の情報を返す。
 */
export function getApprovalModeInfoFromString(mode: string): {
  label: string;
  title: string;
  iconType?: 'edit' | 'auto' | 'plan' | 'yolo';
} {
  const enumValue = APPROVAL_MODE_MAP[mode];
  if (enumValue !== undefined) {
    return APPROVAL_MODE_INFO[enumValue];
  }
  return {
    label: 'Unknown mode',
    title: 'Unknown edit mode',
    iconType: undefined,
  };
}

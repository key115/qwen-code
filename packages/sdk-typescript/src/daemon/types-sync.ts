/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  HookLifecycleEvent as CoreHookLifecycleEvent,
  HookTurnPage as CoreHookTurnPage,
} from '@qwen-code/qwen-code-core/telemetry/hook-lifecycle-contract.js';
import type { HookLifecycleEvent, HookTurnPage } from './ui/hook-lifecycle.js';

import type {
  BridgePendingInteractionOption,
  BridgePendingPermissionInteraction,
  BridgePendingUserQuestion,
  BridgePendingUserQuestionInteraction,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';
import type {
  DaemonPendingInteractionOption,
  DaemonPendingPermissionInteraction,
  DaemonPendingUserQuestion,
  DaemonPendingUserQuestionInteraction,
  DaemonWorkspaceSkillsStatus,
} from './types.js';

// 【補足】このファイルの役割:
// SDK 側で手書きコピーしている「ワイヤ型（通信 JSON の型）」が、元の定義（core / acp-bridge）と
// ずれていないかを **コンパイル時に** 検査する。実行時の処理はほぼ無い。
// 仕組み: 型が一致しないと `Assert<false>` になり、`T extends true` 制約に違反して tsc がエラーを出す。
// 定数に `[true, true]` を代入しているのは、型の組を実際に評価させるため（未使用の型エイリアスだけだと
// noUnusedLocals に引っかかる・評価が省略される可能性があるため【推測】）。
// 利用元: test/unit/daemon-pending-interaction-types.test.ts がこのファイルの export を import する。
// Java には相当機能がないが、「型同士の等価性を型システム上で証明するテスト」と考えるとよい。

// 【補足】T が true のときだけ成り立つ型。false を渡すとコンパイルエラーになる。
type Assert<T extends true> = T;
// 【補足】A を B に、B を A に代入できれば true（双方向に互換＝実質的に同じ構造）。
// 条件型（conditional type）`X extends Y ? 真 : 偽` は型レベルの if 文。
type MutuallyAssignable<A, B> = A extends B
  ? B extends A
    ? true
    : false
  : false;
// 【補足】厳密な型の等価判定の定番テクニック。ジェネリック関数型の比較を使うことで、
// any やオプショナル・readonly の違いも区別できる（MutuallyAssignable より厳しい）。
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2
    ? true
    : false;

// 【補足】フックのライフサイクルイベント型が core の定義と完全一致していることの検査。
export const hookLifecycleTypesInSync: [
  Assert<Equal<CoreHookLifecycleEvent, HookLifecycleEvent>>,
  Assert<Equal<CoreHookTurnPage, HookTurnPage>>,
] = [true, true];

// 【補足】保留中のやり取り（ツール実行の許可確認・ユーザーへの質問）の型が、acp-bridge と SDK で
// 相互代入可能であることの検査。
type PendingInteractionOptionStaysInSync = Assert<
  MutuallyAssignable<
    BridgePendingInteractionOption,
    DaemonPendingInteractionOption
  >
>;
type PendingPermissionInteractionStaysInSync = Assert<
  MutuallyAssignable<
    BridgePendingPermissionInteraction,
    DaemonPendingPermissionInteraction
  >
>;
type PendingUserQuestionStaysInSync = Assert<
  MutuallyAssignable<BridgePendingUserQuestion, DaemonPendingUserQuestion>
>;
type PendingUserQuestionInteractionStaysInSync = Assert<
  MutuallyAssignable<
    BridgePendingUserQuestionInteraction,
    DaemonPendingUserQuestionInteraction
  >
>;

/** Compile-time assertion for bridge/SDK pending-interaction wire mirrors. （ブリッジと SDK の保留中インタラクションのワイヤ型の写しが一致していることのコンパイル時アサーション） */
export const pendingInteractionWireTypesInSync: [
  PendingInteractionOptionStaysInSync,
  PendingPermissionInteractionStaysInSync,
  PendingUserQuestionStaysInSync,
  PendingUserQuestionInteractionStaysInSync,
] = [true, true, true, true];

// 【補足】ワークスペースのスキル状態スナップショットについて、3 点を検査する:
// キー集合が同じ / snapshot が省略可能かどうかが同じ / 中身が相互代入可能。
type SkillsSnapshotKeysInSync = Assert<
  Equal<
    keyof NonNullable<ServeWorkspaceSkillsStatus['snapshot']>,
    keyof NonNullable<DaemonWorkspaceSkillsStatus['snapshot']>
  >
>;
type SkillsSnapshotOptionalityInSync = Assert<
  Equal<
    undefined extends ServeWorkspaceSkillsStatus['snapshot'] ? true : false,
    undefined extends DaemonWorkspaceSkillsStatus['snapshot'] ? true : false
  >
>;

export const skillsSnapshotWireTypesInSync: [
  Assert<
    MutuallyAssignable<
      NonNullable<ServeWorkspaceSkillsStatus['snapshot']>,
      NonNullable<DaemonWorkspaceSkillsStatus['snapshot']>
    >
  >,
  SkillsSnapshotKeysInSync,
  SkillsSnapshotOptionalityInSync,
] = [true, true, true];

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Validation for a `PermissionUpdate` that arrived from outside the process.
 *
 * A hook can print permission changes on stdout, so those have to be parsed
 * before they are believed. Everything inside the process constructs
 * `PermissionUpdate` values directly and needs no schema; this exists for the
 * one untrusted edge.
 *
 * 日本語
 * プロセス外から届いた `PermissionUpdate`（権限ルール変更）を検証するためのスキーマ。
 *
 * フック（hook）は権限変更を標準出力（stdout）に出力できるため、それをそのまま信用せず
 * まずパースして検証する必要がある。プロセス内部のコードは `PermissionUpdate` を
 * 直接組み立てるのでスキーマは不要で、これは唯一の「信頼できない境界」のためだけに存在する。
 */

// 【補足】このファイルの役割: zod（実行時の型検証ライブラリ。Java の Bean Validation に近い）
// で PermissionUpdate の形を定義する。packages/harness/core/src/hooks/hookOutputSchema.ts が
// フックの JSON 出力を検証する際に使う。TypeScript の型はコンパイル時にしか存在しないため、
// 外部入力は実行時にこうしたスキーマで確認しないと、不正な権限変更が紛れ込む恐れがある。

import { z } from 'zod';
import { PERMISSION_MODES } from './manager/decision/index.js';
import type { PermissionUpdate } from '../tools/tool-checkers/checker-reasons.js';

const permissionRuleValueSchema = z.object({
  toolName: z.string(),
  ruleContent: z.string().optional(),
});

const permissionBehaviorSchema = z.enum(['allow', 'deny', 'ask']);

const permissionUpdateDestinationSchema = z.enum([
  'userSettings',
  'projectSettings',
  'localSettings',
  'session',
]);

// 【補足】z.enum は「要素が 1 つ以上のタプル」を要求するため、配列をタプル型にキャストしている。
const permissionModeSchema = z.enum([...PERMISSION_MODES] as [
  string,
  ...string[],
]);

// 【補足】`type` フィールドの値で形が切り替わる判別共用体（discriminated union）。
// Java の sealed interface + record 群に近い。例: { type: 'addRules', rules: [...],
// behavior: 'allow', destination: 'projectSettings' }。
// 末尾の `as z.ZodType<PermissionUpdate>` は zod の推論型と手書きの型を合わせるための型アサーション。
export const permissionUpdateSchema: z.ZodType<PermissionUpdate> =
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('addRules'),
      rules: z.array(permissionRuleValueSchema),
      behavior: permissionBehaviorSchema,
      destination: permissionUpdateDestinationSchema,
    }),
    z.object({
      type: z.literal('replaceRules'),
      rules: z.array(permissionRuleValueSchema),
      behavior: permissionBehaviorSchema,
      destination: permissionUpdateDestinationSchema,
    }),
    z.object({
      type: z.literal('removeRules'),
      rules: z.array(permissionRuleValueSchema),
      behavior: permissionBehaviorSchema,
      destination: permissionUpdateDestinationSchema,
    }),
    z.object({
      type: z.literal('setMode'),
      mode: permissionModeSchema,
      destination: permissionUpdateDestinationSchema,
    }),
    z.object({
      type: z.literal('addDirectories'),
      directories: z.array(z.string()),
      destination: permissionUpdateDestinationSchema,
    }),
    z.object({
      type: z.literal('removeDirectories'),
      directories: z.array(z.string()),
      destination: permissionUpdateDestinationSchema,
    }),
  ]) as z.ZodType<PermissionUpdate>;

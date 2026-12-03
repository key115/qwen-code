/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import { REPORT_ID_PATTERN } from './contracts.js';

// 【補足】このファイルの役割: test_report_show ツールに LLM が任意で渡せる「ViewSpec v1」
// （UI の画面構成の指定）のスキーマと上限値を定義する。
// LLM は調査結果に応じて「失敗をファイル別にまとめる」「原因仮説ごとにグループ化する」などの
// レイアウトを提案できるが、UI に任意の内容を描かせると危険なので、取り得る形を厳密に制限している。
// report-query.ts の showResult() がこのスキーマで検証し、不正なら固定ビューにフォールバックする。
// app/App.tsx はこの型（ViewSection）に従ってセクションを描画する。
//
// 【補足】上限値: JSON 全体 8,000 文字、セクション 5 個、仮説グループ 8 個、ID 参照合計 128 件、
// ラベル 120 文字、仮説文 400 文字、初期テキストフィルター 512 文字。
export const MAX_VIEW_CHARS = 8_000;
export const MAX_VIEW_SECTIONS = 5;
export const MAX_HYPOTHESIS_GROUPS = 8;
export const MAX_VIEW_REFERENCES = 128;
export const MAX_GROUP_LABEL_CHARS = 120;
export const MAX_HYPOTHESIS_CHARS = 400;
export const MAX_INITIAL_FILTER_CHARS = 512;
// 【補足】ViewSpec を採用できず固定ビューに戻したときの理由コード:
// - unsupported-version: schemaVersion が 1 でない
// - invalid-schema: 形がスキーマに合わない
// - invalid-reference: 参照した failureId がこのレポートの失敗項目に存在しない
// - spec-too-large: ViewSpec が大きすぎる
// - result-too-large: ViewSpec を含めたツール結果が上限を超える
export const VIEW_FALLBACK_REASONS = [
  'unsupported-version',
  'invalid-schema',
  'invalid-reference',
  'spec-too-large',
  'result-too-large',
] as const;
// 【補足】`(typeof 配列)[number]` は「配列要素の型」を取り出す書き方。`as const` 配列なので
// 'unsupported-version' | 'invalid-schema' | ... というユニオン型になる。
export type ViewFallbackReason = (typeof VIEW_FALLBACK_REASONS)[number];

// 【補足】failureId の形式（例: "f0:a3", "f12:error"）。先頭ゼロを禁止し、ファイル番号は 4 桁、
// アサーション番号は 5 桁まで（MAX_FILES=2,000 / MAX_ASSERTIONS=20,000 に収まる範囲）。
// failureIdsSchema は 1〜128 件・重複なしの ID 配列。report-query.ts のクエリ filter でも再利用される。
const failureIdSchema = z
  .string()
  .regex(/^f(?:0|[1-9]\d{0,3}):(?:a(?:0|[1-9]\d{0,4})|error)$/);
export const failureIdsSchema = z
  .array(failureIdSchema)
  .min(1)
  .max(MAX_VIEW_REFERENCES)
  .refine((ids) => new Set(ids).size === ids.length);
// 【補足】空白だけの文字列を拒否する、最大長つきの文字列スキーマを作るヘルパー。
const nonemptyText = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => value.trim().length > 0);

// 【補足】discriminatedUnion: kind フィールドの値でどの形かを判別するユニオン型
// （Java の sealed interface + パターンマッチに近い）。セクションの種類:
// - summary: 概要、status-counts: ステータス別件数
// - failure-list: 失敗一覧。groupBy でファイル別グループ化、columns で表示列、initialTextFilter で初期絞り込み
// - evidence: 証拠（diagnostics など）表示。initialFailureId で最初に開く失敗を指定
// - hypothesis-groups: LLM が立てた原因仮説ごとの失敗グループ（あくまで仮説で、確定原因ではない）
const viewSectionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('summary') }).strict(),
  z.object({ kind: z.literal('status-counts') }).strict(),
  z
    .object({
      kind: z.literal('failure-list'),
      groupBy: z.enum(['none', 'file']),
      columns: z
        .array(z.enum(['path', 'title', 'status', 'duration']))
        .min(1)
        .max(4)
        .refine((columns) => new Set(columns).size === columns.length),
      initialTextFilter: z.string().max(MAX_INITIAL_FILTER_CHARS).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('evidence'),
      initialFailureId: failureIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('hypothesis-groups'),
      groups: z
        .array(
          z
            .object({
              label: nonemptyText(MAX_GROUP_LABEL_CHARS),
              hypothesis: nonemptyText(MAX_HYPOTHESIS_CHARS),
              failureIds: failureIdsSchema,
            })
            .strict(),
        )
        .min(1)
        .max(MAX_HYPOTHESIS_GROUPS),
    })
    .strict(),
]);

// 【補足】ViewSpec 全体のスキーマ。`.refine()` で型だけでは表せない追加条件を検査する:
// 1. failure-list セクションが必ず 1 つある
// 2. 同じ kind のセクションは 1 つまで（Set のサイズ == セクション数）
// 3. hypothesis-groups 内の failureIds 参照の合計が MAX_VIEW_REFERENCES 以下
// 4. JSON 文字列化した長さが MAX_VIEW_CHARS 以下
export const viewSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    reportId: z.string().regex(REPORT_ID_PATTERN),
    sections: z.array(viewSectionSchema).min(1).max(MAX_VIEW_SECTIONS),
  })
  .strict()
  .refine(({ sections }) => {
    const kinds = new Set(sections.map(({ kind }) => kind));
    return (
      kinds.has('failure-list') &&
      kinds.size === sections.length &&
      sections.reduce(
        (count, section) =>
          count +
          (section.kind === 'hypothesis-groups'
            ? section.groups.reduce(
                (references, group) => references + group.failureIds.length,
                0,
              )
            : 0),
        0,
      ) <= MAX_VIEW_REFERENCES
    );
  })
  .refine((view) => JSON.stringify(view).length <= MAX_VIEW_CHARS);

export type ViewSpecV1 = z.infer<typeof viewSpecSchema>;
export type ViewSection = z.infer<typeof viewSectionSchema>;

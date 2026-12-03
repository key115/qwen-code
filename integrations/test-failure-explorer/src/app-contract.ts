/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import {
  MAX_DETAIL_CHARS,
  MAX_RESULT_CHARS,
  REPORT_ID_PATTERN,
  normalizedReportSchema,
  reportItemSchema,
} from './contracts.js';
import type { querySchema } from './report-query.js';
import { viewSpecSchema, type ViewSpecV1 } from './view-spec.js';

// 【補足】このファイルの役割: MCP サーバー（report-query.ts）が返す structuredContent を、
// UI 側（app/main.tsx, app/App.tsx）で受け取る前に検証するためのスキーマと型を定義する。
// UI は iframe 内で動き、ホスト経由で届くデータを鵜呑みにしないため、サーバーと同じ形を
// UI 側でも zod で再検証する（「サーバーとクライアント間の契約」の意味で app-contract）。
// - APP_URI: UI リソースの URI。mcp.ts の registerAppResource / test_report_show の _meta で使う
// - showSchema: test_report_show の結果（および保存済みの表示データ）を ShowData に変換
// - readToolData / readQueryData: test_report_query の結果を取り出し、要求と一致するか確認
//
// 【補足】previewSchema は report-query.ts の preview() の戻り値、identity は全結果共通の
// protocolVersion と reportId。itemHeaderSchema は itemHeader() の戻り値に対応する
// （`.pick()` で reportItemSchema から一部フィールドだけ取り出し、`.extend()` で追加）。
export const APP_URI = 'ui://test-failure-explorer/v1/index.html';
const count = z.number().int().safe().nonnegative();
const previewSchema = z.object({
  text: z.string().max(320),
  truncated: z.boolean(),
});
const identity = {
  protocolVersion: z.literal(1),
  reportId: z.string().regex(REPORT_ID_PATTERN),
};
const itemHeaderSchema = reportItemSchema
  .pick({
    itemId: true,
    kind: true,
    status: true,
    duration: true,
    location: true,
  })
  .extend({
    path: previewSchema,
    title: previewSchema,
    diagnosticsAvailable: z.boolean(),
  });
// 【補足】summarySchema / listSchema / detailSchema / summaryDataSchema はそれぞれ
// report-query.ts の summary()、list 結果、detail 結果、summary 結果の形に対応する。
// 上限（max）も付けて、異常に大きなデータが UI に流れ込まないようにしている。
const summarySchema = normalizedReportSchema
  .pick({ adapter: true, provenance: true, reported: true, computed: true })
  .extend({
    source: z.object({
      relativePath: previewSchema,
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: count,
    }),
    importedAt: z.string().datetime(),
    consistencyWarnings: z.array(previewSchema).max(8),
    consistencyWarningCount: count,
    limits: z.object({
      resultChars: z.literal(MAX_RESULT_CHARS),
      pageItems: z.literal(50),
      detailChars: z.literal(MAX_DETAIL_CHARS),
    }),
  });
const listSchema = z.object({
  ...identity,
  kind: z.literal('list'),
  collection: z.enum(['failures', 'assertions', 'file-errors']),
  searchScope: z.string(),
  matchedCount: count,
  returnedCount: count.max(50),
  offset: count,
  nextOffset: count.nullable(),
  items: z.array(itemHeaderSchema).max(50),
});
const detailSchema = z.object({
  ...identity,
  kind: z.literal('detail'),
  item: itemHeaderSchema,
  field: z.enum(['path', 'title', 'diagnostics']),
  textRepresentation: z.literal('terminal-safe'),
  text: z.string().max(MAX_DETAIL_CHARS),
  offset: count,
  nextOffset: count.nullable(),
  totalLength: count,
});
const summaryDataSchema = z.object({
  ...identity,
  kind: z.literal('summary'),
  summary: summarySchema,
});
// 【補足】test_report_show（import も同形だが UI は show だけを受ける）の結果の外枠。
// view は後で viewSpecSchema で厳密に検証するため、ここでは unknown として受ける。
// refine で、firstPage が同じ reportId・failures・offset 0 であること、initialDetail が同じ reportId の
// 失敗項目の diagnostics の先頭であることを確認する（別レポートのデータ混入を防ぐ）。
const showEnvelopeSchema = z
  .object({
    ...identity,
    kind: z.literal('show'),
    summary: summarySchema,
    firstPage: listSchema.optional(),
    initialDetail: detailSchema.optional(),
    view: z.unknown().optional(),
    viewResolution: z.object({
      mode: z.string().max(32),
      reason: z.string().max(100).optional(),
      digest: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    }),
  })
  .refine(
    ({ reportId, firstPage, initialDetail }) =>
      (!firstPage ||
        (firstPage.reportId === reportId &&
          firstPage.collection === 'failures' &&
          firstPage.offset === 0)) &&
      (!initialDetail ||
        (initialDetail.reportId === reportId &&
          initialDetail.item.status === 'failed' &&
          initialDetail.field === 'diagnostics' &&
          initialDetail.offset === 0)),
  );

// 【補足】UI が使う表示データの型。`Omit<T, K>` は型 T からプロパティ K を除いた型で、
// view / viewResolution をより厳密な型（ViewSpecV1、fixed/generated のユニオン）に差し替えている。
export type ShowData = Omit<
  z.infer<typeof showEnvelopeSchema>,
  'view' | 'viewResolution'
> & {
  view?: ViewSpecV1;
  viewResolution:
    | { mode: 'fixed'; reason?: string }
    | { mode: 'generated'; digest: string };
};

// 【補足】検証後のデータを ShowData に変換する。
// - fixed: view と initialDetail を捨て、reason だけ残す
// - generated: view を viewSpecSchema で再検証し、reportId が一致すれば採用。initialDetail は
//   evidence セクションの initialFailureId と一致する場合だけ残す
// - それ以外（generated なのに view が不正など）: 固定ビュー（reason: 'unsupported-view'）に落とす
export const showSchema = showEnvelopeSchema.transform((data): ShowData => {
  const { view, viewResolution, initialDetail, ...report } = data;
  if (viewResolution.mode === 'fixed') {
    return {
      ...report,
      viewResolution: {
        mode: 'fixed',
        ...(viewResolution.reason ? { reason: viewResolution.reason } : {}),
      },
    };
  }
  const parsed = viewSpecSchema.safeParse(view);
  if (
    viewResolution.mode === 'generated' &&
    viewResolution.digest &&
    parsed.success &&
    parsed.data.reportId === report.reportId
  ) {
    const evidence = parsed.data.sections.find(
      (section) => section.kind === 'evidence',
    );
    return {
      ...report,
      view: parsed.data,
      viewResolution: { mode: 'generated', digest: viewResolution.digest },
      ...(initialDetail &&
      initialDetail.item.itemId === evidence?.initialFailureId
        ? { initialDetail }
        : {}),
    };
  }
  // A saved generated page may be filtered; its unknown layout cannot label it.
  // （訳）保存済みの生成ビューの一覧ページは initialTextFilter で絞り込まれている可能性があり、
  // レイアウトが解釈できない以上その絞り込みを表示上説明できない。そのため firstPage も捨てる。
  return {
    ...report,
    firstPage: undefined,
    viewResolution: { mode: 'fixed', reason: 'unsupported-view' },
  };
});
// 【補足】test_report_query の結果（list / detail / summary）を kind で判別するスキーマ。
// 下の型エイリアスは UI コードで使う型。`z.input` は default 適用前の入力型（offset 等が省略可能）、
// `z.infer`（= z.output）は検証・変換後の型。ReportQuery は UI が送るクエリの型になる。
// report-query.ts からは `import type` で型だけを取り込むので、サーバー側コードは UI バンドルに含まれない。
const queryDataSchema = z.discriminatedUnion('kind', [
  listSchema,
  detailSchema,
  summaryDataSchema,
]);

export type ListData = z.infer<typeof listSchema>;
export type DetailData = z.infer<typeof detailSchema>;
export type SummaryData = z.infer<typeof summaryDataSchema>;
export type QueryData = z.infer<typeof queryDataSchema>;
export type ItemHeader = z.infer<typeof itemHeaderSchema>;
export type ReportQuery = z.input<typeof querySchema>;

// 【補足】ツール結果から structuredContent を取り出す。isError なら mcp.ts の errorResult() 形式
// （code と message）を読んで Error を投げる。形が想定外ならホストの内部情報を出さず定型文にする。
export function readToolData(result: {
  isError?: boolean;
  structuredContent?: unknown;
}): unknown {
  if (result.isError) {
    const error = z
      .object({ code: z.string().max(64), message: z.string().max(512) })
      .safeParse(result.structuredContent);
    throw new Error(
      error.success
        ? `${error.data.code}: ${error.data.message}`
        : 'Report query failed. The snapshot or connection may be unavailable.',
    );
  }
  return result.structuredContent;
}

// 【補足】query 結果を検証し、さらに「送ったクエリへの応答か」を確認する
// （reportId・kind・collection・offset・itemId・field の一致）。古い応答や取り違えを UI に表示しないため。
// `?? 0` / `?? 'diagnostics'` はサーバー側の default と同じ既定値で比較するため。
export function readQueryData(
  value: unknown,
  reportId: string,
  query: ReportQuery,
): QueryData {
  const parsed = queryDataSchema.safeParse(value);
  if (!parsed.success)
    throw new Error('Unsupported or invalid report response.');
  const data = parsed.data;
  if (
    data.reportId !== reportId ||
    data.kind !== query.kind ||
    (data.kind === 'list' &&
      query.kind === 'list' &&
      (data.collection !== query.collection ||
        data.offset !== (query.offset ?? 0))) ||
    (data.kind === 'detail' &&
      query.kind === 'detail' &&
      (data.item.itemId !== query.itemId ||
        data.field !== (query.field ?? 'diagnostics') ||
        data.offset !== (query.offset ?? 0)))
  )
    throw new Error('The response does not match this report query.');
  return data;
}

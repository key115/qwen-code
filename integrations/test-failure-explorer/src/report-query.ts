/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ExplorerError,
  MAX_DETAIL_CHARS,
  MAX_RESULT_CHARS,
  testStatusSchema,
  type ReportItem,
  type ReportSnapshot,
} from './contracts.js';
import {
  failureIdsSchema,
  MAX_VIEW_CHARS,
  viewSpecSchema,
  type ViewFallbackReason,
  type ViewSpecV1,
} from './view-spec.js';

// 【補足】このファイルの役割: 読み込み済みスナップショット（ReportSnapshot）から MCP ツールの結果
// （CallToolResult）を組み立てる。mcp.ts の 3 ツールから呼ばれる:
// - importResult(): test_report_import の結果（概要 + 失敗一覧の最初の 5 件）
// - showResult(): test_report_show の結果（上記 + ViewSpec の検証結果）。UI（app/App.tsx）の初期データになる
// - queryReport(): test_report_query の結果（summary / list / detail の 3 種類）
// どの結果も MAX_RESULT_CHARS（24,000 文字）に収まるよう、件数や文字数を自動的に削って調整する。
// また、レポート中の文字列は信頼できないため、端末制御文字を除去した「terminal-safe」な文字列だけを返す。
//
// 【補足】querySchema: test_report_query の query 引数の形（kind で判別するユニオン）:
// - summary: 概要のみ
// - list: collection（failures=失敗全体 / assertions=全テストケース / file-errors=ファイルエラー）を
//   text（大文字小文字を区別する部分一致）・status・failureIds で絞り込み、offset/limit（最大 50）でページング
// - detail: 1 項目の path/title/diagnostics を offset から分割して読む（長い診断メッセージ用）
// `.default(0)` は省略時の既定値。parse 後の型では必須プロパティになる。
const offsetSchema = z.number().int().safe().nonnegative();
export const querySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('summary') }).strict(),
  z
    .object({
      kind: z.literal('list'),
      collection: z.enum(['failures', 'assertions', 'file-errors']),
      text: z.string().max(512).optional(),
      status: testStatusSchema.optional(),
      failureIds: failureIdsSchema.optional(),
      offset: offsetSchema.default(0),
      limit: z.number().int().min(1).max(50).default(25),
    })
    .strict(),
  z
    .object({
      kind: z.literal('detail'),
      itemId: z.string().regex(/^f\d+:(?:a\d+|error)$/),
      field: z.enum(['path', 'title', 'diagnostics']).default('diagnostics'),
      offset: offsetSchema.default(0),
    })
    .strict(),
]);

// 【補足】controls: C0 制御文字（タブ \x09 と改行 \x0a 以外）、DEL、C1 制御文字に一致する正規表現。
// terminalText() はまず stripVTControlCharacters で ANSI エスケープシーケンス（色付け等）を除き、
// 残った制御文字も削除する。レポート内の文字列で端末表示を乗っ取られる（画面書き換え等）のを防ぐ。
// 下の eslint-disable 行の英語説明（訳）: レポートのテキストに端末を制御させてはならない。
// eslint-disable-next-line no-control-regex -- Report text must not control the terminal.
const controls = new RegExp('[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f]', 'g');
function terminalText(value: string): string {
  return stripVTControlCharacters(value).replace(controls, '');
}

// 【補足】文字列を end 位置で切るとき、UTF-16 のサロゲートペア（絵文字など 2 コード単位で 1 文字）の
// 途中で切れるなら 1 つ手前にずらす。JavaScript（Java も同様）の文字列は UTF-16 なので、
// slice() で単純に切ると文字化けした半端な文字が残るため。
function safeEnd(value: string, end: number): number {
  if (
    end > 0 &&
    end < value.length &&
    value.charCodeAt(end - 1) >= 0xd800 &&
    value.charCodeAt(end - 1) <= 0xdbff &&
    value.charCodeAt(end) >= 0xdc00 &&
    value.charCodeAt(end) <= 0xdfff
  ) {
    return end - 1;
  }
  return end;
}

// 【補足】一覧表示用に、terminal-safe 化した文字列を最大 maximum 文字に切り詰め、切ったかどうかも返す。
function preview(value: string, maximum = 320) {
  const clean = terminalText(value);
  const end = safeEnd(clean, Math.min(clean.length, maximum));
  return { text: clean.slice(0, end), truncated: end < clean.length };
}

// 【補足】ツール結果の共通形式を作る。structuredContent（機械可読、UI が使う）に protocolVersion と
// reportId を付け、content のテキストには人間/LLM 向け説明 + 同じ JSON を入れる
// （structuredContent を読めないホストでも LLM が同じ情報を得られるようにするため）。
function result(
  snapshot: ReportSnapshot,
  payload: Record<string, unknown>,
  text: string,
): CallToolResult {
  const structuredContent = {
    protocolVersion: 1,
    reportId: snapshot.reportId,
    ...payload,
  };
  return {
    content: [
      {
        type: 'text',
        text: terminalText(`${text}\n${JSON.stringify(structuredContent)}`),
      },
    ],
    structuredContent,
  };
}

// 【補足】結果全体を JSON 化した長さが上限以内かを判定する。各所で「入るまで削る」ために使う。
function fits(value: CallToolResult): boolean {
  return JSON.stringify(value).length <= MAX_RESULT_CHARS;
}

// 【補足】一覧に載せる項目の要約。diagnostics 本文は含めず、有無だけを示す（本文は detail で読む）。
// title には fullName（describe 名を含む完全名）のプレビューを使う。
function itemHeader(item: ReportItem) {
  return {
    itemId: item.itemId,
    kind: item.kind,
    status: item.status,
    path: preview(item.path),
    title: preview(item.fullName),
    duration: item.duration,
    location: item.location,
    diagnosticsAvailable: item.diagnostics.length > 0,
  };
}

// 【補足】概要情報。申告値（reported）と再計算値（computed）を両方載せ、警告は先頭 8 件 + 総数に絞る。
// limits で 1 回の結果文字数や 1 ページの件数などを LLM に伝え、適切なクエリを組めるようにする。
function summary(snapshot: ReportSnapshot) {
  return {
    adapter: snapshot.adapter,
    source: {
      relativePath: preview(snapshot.source.relativePath),
      sha256: snapshot.source.sha256,
      bytes: snapshot.source.bytes,
    },
    importedAt: snapshot.importedAt,
    provenance: snapshot.provenance,
    reported: snapshot.reported,
    computed: snapshot.computed,
    consistencyWarnings: snapshot.consistencyWarnings
      .slice(0, 8)
      .map((warning) => preview(warning)),
    consistencyWarningCount: snapshot.consistencyWarnings.length,
    limits: {
      resultChars: MAX_RESULT_CHARS,
      pageItems: 50,
      detailChars: MAX_DETAIL_CHARS,
    },
  };
}

// 【補足】test_report_import の結果。固定ビュー扱いで initialResult() に委譲する。
export function importResult(snapshot: ReportSnapshot): CallToolResult {
  return initialResult(snapshot, 'import');
}

// 【補足】ViewSpec の解決結果。fixed（固定ビュー。採用しなかった理由 reason は任意）か、
// generated（LLM 生成ビューを採用。digest は ViewSpec の SHA-256 で、どの指定が使われたかの識別用）か。
// ユニオン型なので、mode をチェックすると view の有無も型レベルで絞り込まれる。
type ResolvedView =
  | {
      viewResolution: { mode: 'fixed'; reason?: ViewFallbackReason };
      view?: undefined;
    }
  | {
      viewResolution: { mode: 'generated'; digest: string };
      view: ViewSpecV1;
    };

// 【補足】LLM から渡された ViewSpec 候補を検証する。手順:
// 1. 未指定なら固定ビュー（reason なし）
// 2. JSON 化して長すぎれば spec-too-large（循環参照などで JSON 化できなければ invalid-schema）
// 3. schemaVersion が 1 以外なら unsupported-version（スキーマ検証より先に判定し、理由を区別する）
// 4. viewSpecSchema で検証し、失敗なら invalid-schema
// 5. reportId 不一致、または evidence / hypothesis-groups が参照する ID が「このレポートの失敗項目」に
//    無ければ invalid-reference
// 6. すべて通れば generated として採用
// 不正な指定でもエラーにせず固定ビューへフォールバックし、理由を返して LLM に 1 回の修正を促す設計。
function resolveView(
  snapshot: ReportSnapshot,
  candidate: unknown,
): ResolvedView {
  const fixed = (reason?: ViewFallbackReason): ResolvedView => ({
    viewResolution: { mode: 'fixed', ...(reason ? { reason } : {}) },
  });
  if (candidate === undefined) return fixed();
  try {
    if (JSON.stringify(candidate).length > MAX_VIEW_CHARS)
      return fixed('spec-too-large');
  } catch {
    return fixed('invalid-schema');
  }
  if (
    candidate !== null &&
    typeof candidate === 'object' &&
    'schemaVersion' in candidate &&
    candidate.schemaVersion !== 1
  )
    return fixed('unsupported-version');
  const parsed = viewSpecSchema.safeParse(candidate);
  if (!parsed.success) return fixed('invalid-schema');
  const view = parsed.data;
  const failures = new Set(
    snapshot.files.flatMap((file) =>
      file.items
        .filter((item) => item.status === 'failed')
        .map((item) => item.itemId),
    ),
  );
  if (
    view.reportId !== snapshot.reportId ||
    view.sections.some((section) =>
      section.kind === 'evidence'
        ? section.initialFailureId !== undefined &&
          !failures.has(section.initialFailureId)
        : section.kind === 'hypothesis-groups' &&
          section.groups.some((group) =>
            group.failureIds.some((id) => !failures.has(id)),
          ),
    )
  )
    return fixed('invalid-reference');
  return {
    view,
    viewResolution: {
      mode: 'generated',
      digest: createHash('sha256').update(JSON.stringify(view)).digest('hex'),
    },
  };
}

// 【補足】test_report_show の結果。ViewSpec を解決してから initialResult() に渡す。
export function showResult(
  snapshot: ReportSnapshot,
  candidate?: unknown,
): CallToolResult {
  return initialResult(snapshot, 'show', resolveView(snapshot, candidate));
}

// 【補足】import / show 共通の初期結果を作る。結果が上限に収まるよう段階的に情報を減らす:
// 1. ViewSpec の evidence に initialFailureId があれば、失敗一覧 5 件 + その詳細を含めた版を試す
// 2. 入らなければ詳細を外し、失敗一覧 5 件だけの版
// 3. それも入らなければ一覧も外した最小版（envelope のみ、説明文も短縮）
// 4. 最小版でも入らず、生成ビューを使っていたなら、固定ビュー（reason: result-too-large）で作り直す
//    （再帰呼び出し）。固定ビューでも入らなければ REPORT_TOO_LARGE エラー
// failure-list の initialTextFilter があれば、最初の一覧はそのテキストで絞り込む。
function initialResult(
  snapshot: ReportSnapshot,
  kind: 'import' | 'show',
  resolved: ResolvedView = { viewResolution: { mode: 'fixed' } },
): CallToolResult {
  const list = resolved.view?.sections.find(
    (section) => section.kind === 'failure-list',
  );
  const evidence = resolved.view?.sections.find(
    (section) => section.kind === 'evidence',
  );
  const page = queryReport(snapshot, {
    kind: 'list',
    collection: 'failures',
    ...(list?.initialTextFilter !== undefined
      ? { text: list.initialTextFilter }
      : {}),
    limit: 5,
  }).structuredContent;
  const detail = evidence?.initialFailureId
    ? queryReport(snapshot, {
        kind: 'detail',
        itemId: evidence.initialFailureId,
      }).structuredContent
    : undefined;
  const envelope = {
    kind,
    summary: summary(snapshot),
    ...(kind === 'show' ? resolved : {}),
  };
  const verb = kind === 'import' ? 'Imported' : 'Explore';
  const description = `${verb} ${snapshot.reportId}: ${snapshot.computed.fileEntries} file entries, ${snapshot.computed.assertions} assertions, ${snapshot.computed.failures} failure entries. Report success: ${snapshot.reported.success}. Process exit and run completeness are unknown. ${snapshot.consistencyWarnings.length} consistency warnings. Query this reportId for evidence.`;
  if (detail) {
    const withDetail = result(
      snapshot,
      { ...envelope, firstPage: page, initialDetail: detail },
      description,
    );
    if (fits(withDetail)) return withDetail;
  }
  const value = result(snapshot, { ...envelope, firstPage: page }, description);
  if (fits(value)) return value;
  const compact = result(
    snapshot,
    envelope,
    `${verb} ${snapshot.reportId}. Query failures for evidence. Process exit is unknown.`,
  );
  if (!fits(compact)) {
    if (resolved.view)
      return initialResult(snapshot, 'show', {
        viewResolution: { mode: 'fixed', reason: 'result-too-large' },
      });
    throw new ExplorerError(
      'REPORT_TOO_LARGE',
      'Report summary exceeds the tool result budget.',
    );
  }
  return compact;
}

// 【補足】test_report_query の本体。query は unknown で受け取り、ここで querySchema により検証する
// （UI など MCP SDK の検証を経ない呼び出しもあるため）。kind ごとの処理:
// - summary: 概要を返す
// - list: 絞り込み → 上限に収まる範囲でページを作る
// - detail: 指定フィールドを offset から MAX_DETAIL_CHARS 以内で切り出して返す
export function queryReport(
  snapshot: ReportSnapshot,
  query: unknown,
): CallToolResult {
  const parsed = querySchema.safeParse(query);
  if (!parsed.success) {
    throw new ExplorerError(
      'INVALID_QUERY',
      'Use summary, a bounded list query, or a valid item detail query.',
    );
  }
  const input = parsed.data;
  if (input.kind === 'summary') {
    const value = result(
      snapshot,
      { kind: 'summary', summary: summary(snapshot) },
      `${snapshot.reportId}: ${snapshot.computed.fileEntries} file entries, ${snapshot.computed.assertions} assertions, ${snapshot.computed.failures} failure entries. Report success: ${snapshot.reported.success}; process exit is unknown. ${snapshot.consistencyWarnings.length} consistency warnings.`,
    );
    if (!fits(value))
      throw new ExplorerError(
        'REPORT_TOO_LARGE',
        'Report summary exceeds the tool result budget.',
      );
    return value;
  }
  // 【補足】全ファイルの項目を 1 つの配列に平坦化（flatMap）。itemId 順＝ファイル順・アサーション順。
  const items = snapshot.files.flatMap((file) => file.items);
  if (input.kind === 'list') {
    // 【補足】failureIds 指定時は、すべてが「このレポートの失敗項目」でなければ INVALID_QUERY。
    // また collection と status の矛盾（例: failures なのに status=passed）も拒否する。
    // file-errors は passed（ファイルは成功扱い）もあり得るので passed/failed のみ許可。
    const failureIds = input.failureIds ? new Set(input.failureIds) : undefined;
    if (failureIds) {
      const available = new Set(
        items
          .filter((item) => item.status === 'failed')
          .map((item) => item.itemId),
      );
      if (input.failureIds?.some((id) => !available.has(id)))
        throw new ExplorerError(
          'INVALID_QUERY',
          'Every failureId must identify a failed entry in this report.',
        );
    }
    if (
      (input.collection === 'failures' &&
        input.status &&
        input.status !== 'failed') ||
      (input.collection === 'file-errors' &&
        input.status &&
        input.status !== 'failed' &&
        input.status !== 'passed')
    ) {
      throw new ExplorerError(
        'INVALID_QUERY',
        'The status filter is incompatible with this collection.',
      );
    }
    const needle =
      input.text === undefined ? undefined : terminalText(input.text);
    const matched = items.filter((item) => {
      if (failureIds && !failureIds.has(item.itemId)) return false;
      if (input.collection === 'assertions' && item.kind !== 'assertion')
        return false;
      if (input.collection === 'file-errors' && item.kind !== 'file-error')
        return false;
      if (input.collection === 'failures' && item.status !== 'failed')
        return false;
      if (input.status && item.status !== input.status) return false;
      return (
        needle === undefined ||
        [item.path, item.fullName, item.title, item.diagnostics].some((field) =>
          terminalText(field).includes(needle),
        )
      );
    });
    // 【補足】ページ構築: offset から limit 件を 1 件ずつ追加し、結果が上限を超えたらその 1 件を戻して打ち切る。
    // nextOffset は続きがあれば次の開始位置、なければ null。1 件も入らない場合は REPORT_TOO_LARGE。
    // `ReturnType<typeof itemHeader>` は関数の戻り値の型を取り出すユーティリティ型。
    const page: Array<ReturnType<typeof itemHeader>> = [];
    const build = () =>
      result(
        snapshot,
        {
          kind: 'list',
          collection: input.collection,
          searchScope:
            'whole-snapshot/path/title/diagnostics; terminal-safe, case-sensitive literal text',
          matchedCount: matched.length,
          returnedCount: page.length,
          offset: input.offset,
          nextOffset:
            input.offset + page.length < matched.length
              ? input.offset + page.length
              : null,
          items: page,
        },
        `${input.collection}: ${matched.length} matching entries; returned ${page.length} at offset ${input.offset}.`,
      );
    for (const item of matched.slice(
      input.offset,
      input.offset + input.limit,
    )) {
      page.push(itemHeader(item));
      if (!fits(build())) {
        page.pop();
        break;
      }
    }
    const value = build();
    if (!fits(value) || (input.offset < matched.length && page.length === 0)) {
      throw new ExplorerError(
        'REPORT_TOO_LARGE',
        'A list entry cannot fit the result budget.',
      );
    }
    return value;
  }
  // 【補足】ここからは detail。field が title のときは fullName を返す。
  // offset がフィールド長を超える、またはサロゲートペアの途中を指す場合は INVALID_QUERY。
  const item = items.find((candidate) => candidate.itemId === input.itemId);
  if (!item)
    throw new ExplorerError(
      'INVALID_QUERY',
      'The itemId does not exist in this report.',
    );
  const field = terminalText(
    input.field === 'title' ? item.fullName : item[input.field],
  );
  if (
    input.offset > field.length ||
    safeEnd(field, input.offset) !== input.offset
  ) {
    throw new ExplorerError(
      'INVALID_QUERY',
      'Detail offset is outside the field or splits a Unicode surrogate pair.',
    );
  }
  const build = (end: number) =>
    result(
      snapshot,
      {
        kind: 'detail',
        item: itemHeader(item),
        field: input.field,
        textRepresentation: 'terminal-safe',
        text: field.slice(input.offset, end),
        offset: input.offset,
        nextOffset: end < field.length ? end : null,
        totalLength: field.length,
      },
      `Detail ${item.itemId}, ${input.field}; characters ${input.offset}–${end} of ${field.length}.`,
    );
  // 【補足】まず最大 MAX_DETAIL_CHARS 文字で試し、結果が上限を超える間は切り出し幅を半分ずつに縮める
  // （JSON エスケープで文字数が膨らむ場合があるため）。0 文字しか入らないなら REPORT_TOO_LARGE。
  let end = safeEnd(
    field,
    Math.min(field.length, input.offset + MAX_DETAIL_CHARS),
  );
  while (!fits(build(end)) && end > input.offset) {
    end = safeEnd(field, input.offset + Math.floor((end - input.offset) / 2));
  }
  const value = build(end);
  if (!fits(value) || (end === input.offset && end < field.length)) {
    throw new ExplorerError(
      'REPORT_TOO_LARGE',
      'A detail fragment cannot fit the result budget.',
    );
  }
  return value;
}

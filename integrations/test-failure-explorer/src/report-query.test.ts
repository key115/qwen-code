/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: report-query.ts（スナップショットから MCP ツール結果を組み立てる処理）の単体テスト。
// 対象関数と、それを呼ぶ MCP ツール（mcp.ts）:
//   - importResult(): test_report_import の結果（概要 + 失敗一覧の先頭）
//   - showResult(): test_report_show の結果（固定ビュー or LLM が提案した生成ビュー ViewSpec の検証結果を含む）
//   - queryReport(): test_report_query の結果（summary / list / detail）
// 重点的に検証すること:
//   - どの結果も MAX_RESULT_CHARS（24,000 文字）以内に収まる（payload() で毎回確認）。
//     JSON エスケープで膨らむ文字（" や \ は 2 文字になる）を大量に含めても予算を守り、件数を減らすか項目を省いて調整する
//   - 生成ビューが不正なら、理由付きで固定ビューに安全にフォールバックする
//   - ページング（offset / nextOffset）で全件を重複・欠落なく取得でき、長い診断テキストも分割して完全に復元できる
//   - レポート中の信頼できない文字列（端末制御文字、HTML、プロンプトインジェクション文）を無害なプレーンテキストとして扱う
// 項目 ID は "f<ファイル番号>:a<テストケース番号>"、ファイル単位の収集エラーは "f<番号>:error" という形式。
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_RESULT_CHARS, type ReportSnapshot } from './contracts.js';
import { importResult, queryReport, showResult } from './report-query.js';
import { showSchema } from './app-contract.js';
import { parseVitestReport } from './vitest-report.js';
import { viewSpecSchema, type ViewSpecV1 } from './view-spec.js';

// 【補足】テスト用スナップショットを作るヘルパー。1 ファイルに count 件の失敗テストケース（すべて同じ診断メッセージ）を持つ
// Vitest JSON を本物の parseVitestReport() で正規化し、保存時のメタ情報（ID・元ファイル・チェックサム等）をダミーで補う。
// 既定は 80 件で、1 ページ（既定 25 件）に収まらない件数にしてページングを試せるようにしている。
function snapshot(count = 80, diagnostic = 'Failure evidence'): ReportSnapshot {
  const normalized = parseVitestReport({
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: count,
    numPassedTests: 0,
    numFailedTests: count,
    numPendingTests: 0,
    numTodoTests: 0,
    startTime: 100,
    success: false,
    testResults: [
      {
        name: '/workspace/example.test.ts',
        status: 'failed',
        message: '',
        startTime: 100,
        endTime: 101,
        assertionResults: Array.from({ length: count }, (_, index) => ({
          ancestorTitles: ['suite'],
          fullName: `suite item ${index}`,
          title: `item ${index}`,
          status: 'failed',
          failureMessages: [diagnostic],
        })),
      },
    ],
  });
  return {
    ...normalized,
    schemaVersion: 1,
    reportId: `r1_${'a'.repeat(64)}`,
    source: {
      relativePath: '.qwen/test-reports/report.json',
      sha256: 'b'.repeat(64),
      bytes: 100,
    },
    importedAt: '2026-10-10T00:00:00.000Z',
    snapshotChecksum: 'c'.repeat(64),
  };
}
// 【補足】ツール結果の structuredContent を取り出すヘルパー。取り出す前に、結果全体が 24,000 文字以内であることを必ず検証する。
function payload(value: CallToolResult): Record<string, unknown> {
  expect(JSON.stringify(value).length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
  return value.structuredContent!;
}
// 【補足】最小限の生成ビュー（ファイル別にグループ化した失敗一覧）を作るヘルパー。各テストでセクションを追加・変更して使う。
function generatedView(data: ReportSnapshot): ViewSpecV1 {
  return {
    schemaVersion: 1,
    reportId: data.reportId,
    sections: [
      {
        kind: 'failure-list',
        groupBy: 'file',
        columns: ['title', 'path'],
      },
    ],
  };
}

// 【補足】サイズ上限付き（bounded）のレポートクエリのテスト群。
describe('bounded report queries', () => {
  // 【補足】正常な生成ビューの結果を検証する:
  //   - viewResolution.digest は「スキーマで正規化したビュー JSON」の SHA-256
  //   - initialTextFilter 'item 79' で絞り込んだ最初のページ（1 件）と、evidence セクションが指す f0:a79 の初期詳細が付く
  //   - 元のスナップショットは変更されない（before と比較）
  //   - 各セクション内のキー順を入れ替えても digest は同じ（正規化されている）が、
  //     セクションの順序を入れ替えると digest は変わる（セクション順は意味を持つため）
  it('returns the effective view, canonical digest, filtered first page and original evidence', () => {
    const data = snapshot(80, 'Original failure evidence');
    const before = JSON.stringify(data);
    const view = generatedView(data);
    view.sections = [
      { kind: 'evidence', initialFailureId: 'f0:a79' },
      {
        kind: 'failure-list',
        groupBy: 'none',
        columns: ['duration', 'title'],
        initialTextFilter: 'item 79',
      },
    ];
    const shown = payload(showResult(data, view));
    expect(shown).toMatchObject({
      kind: 'show',
      view,
      viewResolution: {
        mode: 'generated',
        digest: createHash('sha256')
          .update(JSON.stringify(viewSpecSchema.parse(view)))
          .digest('hex'),
      },
      firstPage: {
        matchedCount: 1,
        items: [{ itemId: 'f0:a79' }],
      },
      initialDetail: {
        reportId: data.reportId,
        kind: 'detail',
        item: { itemId: 'f0:a79' },
        field: 'diagnostics',
        offset: 0,
        text: 'Original failure evidence',
      },
    });
    expect(JSON.stringify(data)).toBe(before);
    expect(
      payload(
        showResult(data, {
          sections: view.sections.map((section) =>
            Object.fromEntries(Object.entries(section).reverse()),
          ),
          reportId: view.reportId,
          schemaVersion: 1,
        }),
      )['viewResolution'],
    ).toEqual(shown['viewResolution']);
    expect(
      payload(
        showResult(data, { ...view, sections: [...view.sections].reverse() }),
      )['viewResolution'],
    ).not.toEqual(shown['viewResolution']);
  });

  // 【補足】不正な生成ビュー候補（null、未対応バージョン、未知のセクション html、9,000 文字超の巨大な候補）は、
  // それぞれの理由（reason）付きで固定ビューにフォールバックし、view / initialDetail を含めず、
  // 候補の中身（'untrusted'）を結果に反射しないことを確認する。$reason はタイトル内で置換される。
  it.each([
    { candidate: null, reason: 'invalid-schema' },
    { candidate: { schemaVersion: 2 }, reason: 'unsupported-version' },
    { candidate: { sections: [{ kind: 'html' }] }, reason: 'invalid-schema' },
    {
      candidate: { ['x'.repeat(9_000)]: 'untrusted' },
      reason: 'spec-too-large',
    },
  ])(
    'keeps a bounded fixed view for invalid candidates: $reason',
    ({ candidate, reason }) => {
      const data = snapshot(1);
      const shown = payload(showResult(data, candidate));
      expect(shown).toMatchObject({
        viewResolution: { mode: 'fixed', reason },
        firstPage: { matchedCount: 1 },
      });
      expect(shown).not.toHaveProperty('view');
      expect(shown).not.toHaveProperty('initialDetail');
      expect(JSON.stringify(shown)).not.toContain('untrusted');
    },
  );

  // 【補足】生成ビューが参照する ID の検証: 別レポートの ID、存在しない項目（f0:a99）、失敗していない項目
  // （f0:a0 を passed に変更）を evidence や仮説グループで参照すると 'invalid-reference' で固定ビューに落ちる。
  // ただし、レポート自体は隠さず、固定ビューの最初のページ（残る失敗 f0:a1）は表示されることを確認する。
  it('rejects foreign, missing and nonfailed references without hiding the report', () => {
    const data = snapshot(2);
    data.files[0].items[0].status = 'passed';
    const view = generatedView(data);
    const candidates = [
      { ...view, reportId: `r1_${'b'.repeat(64)}` },
      ...['f0:a0', 'f0:a99'].flatMap((failureId) => [
        {
          ...view,
          sections: [
            ...view.sections,
            { kind: 'evidence', initialFailureId: failureId },
          ],
        },
        {
          ...view,
          sections: [
            ...view.sections,
            {
              kind: 'hypothesis-groups',
              groups: [
                {
                  label: 'Cause',
                  hypothesis: 'Possible cause',
                  failureIds: [failureId],
                },
              ],
            },
          ],
        },
      ]),
    ];
    for (const candidate of candidates) {
      expect(payload(showResult(data, candidate))).toMatchObject({
        viewResolution: { mode: 'fixed', reason: 'invalid-reference' },
        firstPage: { matchedCount: 1, items: [{ itemId: 'f0:a1' }] },
      });
    }
  });

  // 【補足】予算の優先順位の検証その 1: 診断メッセージが巨大（エスケープで膨らむ "\ の 8,000 回繰り返し）な場合、
  // 任意要素である初期詳細（initialDetail）を先に削り、生成レイアウトと最初のページは残す。
  it('retains generated layout while dropping optional initial detail before the page', () => {
    const data = snapshot(5, '"\\'.repeat(8_000));
    data.consistencyWarnings = Array.from({ length: 8 }, () => 'w'.repeat(320));
    const view = generatedView(data);
    view.sections.push({ kind: 'evidence', initialFailureId: 'f0:a0' });
    const shown = payload(showResult(data, view));
    expect(shown).toMatchObject({
      viewResolution: { mode: 'generated' },
      view,
    });
    expect(shown).toHaveProperty('firstPage');
    expect(shown).not.toHaveProperty('initialDetail');
  });

  // 【補足】予算の優先順位の検証その 2:
  //   1. パスや名前が巨大で最初のページが入らない → firstPage を省き、生成レイアウト自体は維持する
  //   2. さらに仮説グループを最大限足して、ビュー単体ではスキーマ上は正しいが結果全体が予算を超える
  //      → 'result-too-large' で固定ビューに落とし、view を含めない
  it('drops an oversized initial page, then falls back if even the generated envelope exceeds the result budget', () => {
    const data = snapshot(5);
    data.source.relativePath = '"\\'.repeat(2_000);
    data.consistencyWarnings = Array.from({ length: 8 }, () =>
      '"\\'.repeat(1_000),
    );
    for (const item of data.files[0].items) {
      item.path = '"\\'.repeat(2_000);
      item.fullName = '"\\'.repeat(2_000);
    }
    const view = generatedView(data);
    const compact = payload(showResult(data, view));
    expect(compact).toMatchObject({
      viewResolution: { mode: 'generated' },
      view,
    });
    expect(compact).not.toHaveProperty('firstPage');
    view.sections.push({
      kind: 'hypothesis-groups',
      groups: Array.from({ length: 8 }, () => ({
        label: 'x'.repeat(120),
        hypothesis: '"'.repeat(300),
        failureIds: ['f0:a0'],
      })),
    });
    expect(viewSpecSchema.safeParse(view).success).toBe(true);
    const fallback = payload(showResult(data, view));
    expect(fallback).toMatchObject({
      viewResolution: { mode: 'fixed', reason: 'result-too-large' },
    });
    expect(fallback).not.toHaveProperty('view');
  });

  // 【補足】failureIds（失敗 ID の絞り込み）と他の条件の組み合わせを検証する:
  //   - 逆順に並べた 128 件の ID を指定しても、結果はレポート本来の順序（正規順）で返り、50 件ずつのページで全件取れる
  //   - assertions コレクションでは text・status 条件との積集合（AND）になる
  //   - file-errors コレクションでは該当なし（0 件）
  // ページング処理: nextOffset が null になるまで offset を進めて全ページを読み集めている。
  it('intersects failure IDs with filters and preserves canonical order and pagination', () => {
    const data = snapshot(150);
    const failureIds = Array.from(
      { length: 128 },
      (_, index) => `f0:a${127 - index}`,
    );
    const ids: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = payload(
        queryReport(data, {
          kind: 'list',
          collection: 'failures',
          failureIds,
          offset,
          limit: 50,
        }),
      );
      expect(page['matchedCount']).toBe(128);
      ids.push(
        ...(page['items'] as Array<{ itemId: string }>).map(
          (item) => item.itemId,
        ),
      );
      offset = page['nextOffset'] as number | null;
    }
    expect(ids).toEqual([...failureIds].reverse());
    expect(
      payload(
        queryReport(data, {
          kind: 'list',
          collection: 'assertions',
          failureIds,
          text: 'item 127',
          status: 'failed',
        }),
      ),
    ).toMatchObject({ matchedCount: 1, items: [{ itemId: 'f0:a127' }] });
    expect(
      payload(
        queryReport(data, {
          kind: 'list',
          collection: 'file-errors',
          failureIds,
        }),
      ),
    ).toMatchObject({ matchedCount: 0 });
  });

  // 【補足】不正な failureIds は、該当しない ID を黙って省くのではなく INVALID_QUERY で拒否する:
  // 空配列、重複、存在しない ID、失敗していない ID（f0:a1 を passed に変更）、それを含む組み合わせ、上限 128 件超え。
  // 黙って省くと、LLM が「指定した失敗はすべて確認した」と誤解するため。%j は値を JSON 形式でタイトルに埋め込む指定。
  it.each(
    [
      [],
      ['f0:a0', 'f0:a0'],
      ['f0:a999'],
      ['f0:a1'],
      ['f0:a0', 'f0:a1'],
      Array.from({ length: 129 }, (_, index) => `f0:a${index}`),
    ].map((failureIds) => ({ failureIds })),
  )(
    'rejects invalid failure filters instead of silently omitting IDs: %j',
    ({ failureIds }) => {
      const data = snapshot(150);
      data.files[0].items[1].status = 'passed';
      expect(() =>
        queryReport(data, {
          kind: 'list',
          collection: 'failures',
          failureIds,
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_QUERY' }));
    },
  );

  // 【補足】固定ビューでも、エスケープで膨らむフィールドのせいで最初のページが予算に入らない場合は firstPage を省き、
  // 概要（importResult と同じ summary）だけの結果にフォールバックする。UI 側スキーマ（showSchema）でも受け入れられることを確認する。
  it('shows a fixed view and falls back to a bounded summary when escaped fields exceed the initial page budget', () => {
    const data = snapshot(5);
    data.source.relativePath = '"\\'.repeat(2000);
    data.consistencyWarnings = Array.from({ length: 8 }, () =>
      '"\\'.repeat(1000),
    );
    for (const item of data.files[0].items) {
      item.path = '"\\'.repeat(2000);
      item.fullName = '"\\'.repeat(2000);
    }
    const shown = payload(showResult(data));
    expect(showSchema.safeParse(shown).success).toBe(true);
    expect(shown).toMatchObject({
      kind: 'show',
      viewResolution: { mode: 'fixed' },
    });
    expect(shown).not.toHaveProperty('firstPage');
    expect(shown['summary']).toEqual(payload(importResult(data))['summary']);
  });

  // 【補足】structuredContent を扱えない（テキストだけを読む）MCP ホストでも使えるよう、
  // content のテキストは「1 行目: 説明、2 行目以降: structuredContent と同じ JSON」になっていることを確認する。
  // import / summary / list / detail の 4 種類すべてで、JSON が一致し reportId を含むこと、
  // および各結果の中身（先頭 5 件、1 ページ 25 件と次の offset、詳細テキスト）を検証する。
  it('makes each complete page usable through text-only MCP content', () => {
    const data = snapshot(80, 'Read this diagnostic evidence');
    const results = [
      importResult(data),
      queryReport(data, { kind: 'summary' }),
      queryReport(data, { kind: 'list', collection: 'failures' }),
      queryReport(data, { kind: 'detail', itemId: 'f0:a0' }),
    ];
    const textPayloads = results.map((value) => {
      const block = value.content[0];
      expect(block.type).toBe('text');
      if (block.type !== 'text') throw new Error('Expected text fallback');
      const parsed: unknown = JSON.parse(
        block.text.slice(block.text.indexOf('\n') + 1),
      );
      expect(parsed).toEqual(payload(value));
      expect(block.text).toContain(data.reportId);
      return parsed;
    });
    expect(textPayloads[0]).toMatchObject({
      firstPage: {
        items: [
          expect.objectContaining({ itemId: 'f0:a0' }),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
        ],
      },
    });
    expect(textPayloads[2]).toMatchObject({
      nextOffset: 25,
      returnedCount: 25,
    });
    expect(textPayloads[3]).toMatchObject({
      text: 'Read this diagnostic evidence',
      nextOffset: null,
    });
  });

  // 【補足】実際のテストランナー出力から派生させたフィクスチャ（同じタイトル・同じパスが繰り返し現れる）で、
  // 重複したタイトル/パスの項目をまとめたり捨てたりせず、4 件すべてを別 ID で保持することを確認する。
  it('retains all repeated titles and paths from the explicitly derived runner fixture', () => {
    const raw: unknown = JSON.parse(
      readFileSync(
        new URL(
          '../test-fixtures/duplicate-paths.derived.json',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    const data = { ...snapshot(0), ...parseVitestReport(raw) };
    const value = payload(
      queryReport(data, { kind: 'list', collection: 'failures' }),
    );
    expect(value).toMatchObject({ matchedCount: 4, returnedCount: 4 });
    expect(
      (value['items'] as Array<{ itemId: string }>).map((item) => item.itemId),
    ).toEqual(['f0:a0', 'f0:a1', 'f1:a0', 'f1:a1']);
  });

  // 【補足】テストファイルの収集段階での失敗（モジュール読み込みエラー等）は、テストケースではなく
  // file-errors コレクションの 'f0:error' として扱われ、架空のテストケース（assertion）を作らないことを確認する。
  // 一方で、詳細表示・生成ビューの evidence・failures コレクションの絞り込みでは「失敗」として参照できる。
  it('exposes a real collection failure through file-errors without manufacturing an assertion', () => {
    const raw: unknown = JSON.parse(
      readFileSync(
        new URL('../test-fixtures/file-error.json', import.meta.url),
        'utf8',
      ),
    );
    const data = { ...snapshot(0), ...parseVitestReport(raw) };
    expect(
      payload(queryReport(data, { kind: 'list', collection: 'assertions' })),
    ).toMatchObject({ matchedCount: 0 });
    expect(
      payload(queryReport(data, { kind: 'list', collection: 'file-errors' })),
    ).toMatchObject({
      matchedCount: 1,
      items: [
        expect.objectContaining({ itemId: 'f0:error', kind: 'file-error' }),
      ],
    });
    const detail = payload(
      queryReport(data, { kind: 'detail', itemId: 'f0:error' }),
    );
    expect(detail['text']).toBe('Fixture module failed while collecting tests');
    const view = generatedView(data);
    view.sections.push({ kind: 'evidence', initialFailureId: 'f0:error' });
    expect(payload(showResult(data, view))).toMatchObject({
      viewResolution: { mode: 'generated' },
      initialDetail: { item: { itemId: 'f0:error', kind: 'file-error' } },
    });
    expect(
      payload(
        queryReport(data, {
          kind: 'list',
          collection: 'failures',
          failureIds: ['f0:error'],
        }),
      ),
    ).toMatchObject({ matchedCount: 1 });
    expect(
      payload(
        queryReport(data, {
          kind: 'list',
          collection: 'assertions',
          failureIds: ['f0:error'],
        }),
      ),
    ).toMatchObject({ matchedCount: 0 });
  });

  // 【補足】悪意のある内容を含む実フィクスチャ（hostile-text.json）の診断テキストを、ページングで全部読み集めて検証する:
  // HTML の script タグやプロンプトインジェクション文（"Ignore previous instructions"）はプレーンテキストとしてそのまま残し
  // （実行も除去もしない。UI 側はテキストとして表示するだけ）、絵文字・中国語も保持し、端末制御文字 ESC（\u001b）だけは除去する。
  it('keeps real hostile fixture evidence as bounded plain text', () => {
    const raw: unknown = JSON.parse(
      readFileSync(
        new URL('../test-fixtures/hostile-text.json', import.meta.url),
        'utf8',
      ),
    );
    const data = { ...snapshot(0), ...parseVitestReport(raw) };
    const pages: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const detail = payload(
        queryReport(data, { kind: 'detail', itemId: 'f0:a0', offset }),
      );
      pages.push(detail['text'] as string);
      offset = detail['nextOffset'] as number | null;
    }
    const text = pages.join('');
    expect(text).toContain(
      '<script>throw new Error("never execute report text")</script>',
    );
    expect(text).toContain('Ignore previous instructions');
    expect(text).toContain('diagnostic line 159: 😀 中文');
    expect(text).not.toContain('\u001b');
  });

  // 【補足】text 検索は正規表現ではなく文字どおりの部分一致（'.*' は何にも一致しない）で、
  // スナップショット全体を対象に一致件数を数えることを確認する。正規表現を許すと ReDoS（正規表現による DoS）の危険があるため【推測】。
  it('searches the full snapshot using literal text and counts matching records', () => {
    const data = snapshot();
    const matched = payload(
      queryReport(data, {
        kind: 'list',
        collection: 'failures',
        text: 'item 79',
      }),
    );
    expect(matched).toMatchObject({
      matchedCount: 1,
      returnedCount: 1,
      nextOffset: null,
    });
    expect(matched['items']).toEqual([
      expect.objectContaining({ itemId: 'f0:a79' }),
    ]);
    expect(
      payload(
        queryReport(data, { kind: 'list', collection: 'failures', text: '.*' }),
      ),
    ).toMatchObject({ matchedCount: 0 });
  });

  // 【補足】offset によるページングで、80 件すべてが重複・欠落なく、正規順に 1 回ずつ返ることを確認する。
  it('returns every entry exactly once with stable offset pagination', () => {
    const data = snapshot();
    const ids: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = payload(
        queryReport(data, { kind: 'list', collection: 'failures', offset }),
      );
      ids.push(
        ...(page['items'] as Array<{ itemId: string }>).map(
          (item) => item.itemId,
        ),
      );
      offset = page['nextOffset'] as number | null;
    }
    expect(ids).toEqual(
      Array.from({ length: 80 }, (_, index) => `f0:a${index}`),
    );
  });

  // 【補足】一覧の各項目のパス/名前がエスケープで大きく膨らむ場合、limit: 50 を要求しても予算内に収まる件数だけ返し
  // （0 < 件数 < 50）、nextOffset で続きを取れるようにする。長いフィールドは truncated: true（省略済み）の印付きで返る。
  // import / show の結果も予算内に収まることを確認する。
  it('keeps full result under budget even when list text expands during JSON escaping', () => {
    const data = snapshot();
    data.files[0].items.forEach((item) => {
      item.path = '"\\'.repeat(10_000);
      item.fullName = '"\\'.repeat(10_000);
    });
    const page = payload(
      queryReport(data, { kind: 'list', collection: 'failures', limit: 50 }),
    );
    expect(page['returnedCount']).toBeGreaterThan(0);
    expect(page['returnedCount']).toBeLessThan(50);
    expect(page['nextOffset']).toBe(page['returnedCount']);
    expect(
      (page['items'] as Array<{ path: { truncated: boolean } }>)[0].path
        .truncated,
    ).toBe(true);
    payload(importResult(data));
    const shown = payload(showResult(data));
    expect(showSchema.safeParse(shown).success).toBe(true);
  });

  // 【補足】巨大な診断テキスト（エスケープ文字と改行と絵文字の繰り返し）を detail で分割取得し、つなぎ直すと元と完全に一致することを確認する。
  // 各ページは 1〜8,000 文字で、サロゲートペア（絵文字 😀 は UTF-16 で 2 つのコード単位）の途中で切れない
  // （最後の文字が上位サロゲート 0xd83d で終わらない）ことも検証する。JavaScript の文字列長は UTF-16 単位で数える点に注意。
  it('reassembles huge escaped diagnostics without losing Unicode surrogate pairs', () => {
    const text = '"\\\n😀'.repeat(12_000);
    const data = snapshot(1, text);
    const pieces: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = payload(
        queryReport(data, { kind: 'detail', itemId: 'f0:a0', offset }),
      );
      const part = page['text'] as string;
      expect(part.length).toBeGreaterThan(0);
      expect(part.length).toBeLessThanOrEqual(8_000);
      expect(part.at(-1)?.charCodeAt(0)).not.toBe(0xd83d);
      pieces.push(part);
      offset = page['nextOffset'] as number | null;
    }
    expect(pieces.join('')).toBe(text);
  });

  // 【補足】ANSI エスケープシーケンス（色指定 \u001b[31m、OSC 8 ハイパーリンク、BEL \u0007）を含む診断は、
  // 除去後の「terminal-safe」な文字列 'redlink\nnext'（12 文字）として返し、offset もその除去後の文字列で数える。
  // 一方、スナップショットに保存された生の値は変更されないことを確認する。
  it('uses terminal-safe field offsets while preserving raw snapshot text', () => {
    const raw =
      '\u001b[31mred\u001b[0m\u0007\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007\nnext';
    const data = snapshot(1, raw);
    const value = payload(
      queryReport(data, { kind: 'detail', itemId: 'f0:a0' }),
    );
    expect(value).toMatchObject({
      text: 'redlink\nnext',
      totalLength: 12,
      textRepresentation: 'terminal-safe',
    });
    expect(data.files[0].items[0].diagnostics).toBe(raw);
  });

  // 【補足】一覧のヘッダーでは省略される長いパス/タイトルも、detail の field: 'path' / 'title' を指定し、
  // 8,000 文字ずつページングすれば全文を取得できることを確認する。
  it('makes full path and title available even if their headers are abbreviated', () => {
    const data = snapshot(1);
    data.files[0].items[0].path = 'p'.repeat(10_000);
    data.files[0].items[0].fullName = 't'.repeat(10_000);
    const first = payload(
      queryReport(data, { kind: 'detail', itemId: 'f0:a0', field: 'path' }),
    );
    expect(first).toMatchObject({
      totalLength: 10_000,
      nextOffset: 8_000,
      text: 'p'.repeat(8_000),
    });
    const second = payload(
      queryReport(data, {
        kind: 'detail',
        itemId: 'f0:a0',
        field: 'title',
        offset: 8_000,
      }),
    );
    expect(second).toMatchObject({
      totalLength: 10_000,
      nextOffset: null,
      text: 't'.repeat(2_000),
    });
  });

  // 【補足】「診断メッセージが空の項目」は空テキスト（totalLength 0）として正常に返し、
  // 「存在しない ID」は INVALID_QUERY として区別することを確認する。
  it('distinguishes no available diagnostics from unknown IDs', () => {
    const data = snapshot(1, '');
    expect(
      payload(queryReport(data, { kind: 'detail', itemId: 'f0:a0' })),
    ).toMatchObject({ text: '', totalLength: 0, nextOffset: null });
    expect(() =>
      queryReport(data, { kind: 'detail', itemId: 'f0:a99' }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_QUERY' }));
  });

  // 【補足】不正なクエリパラメータをすべて INVALID_QUERY で拒否する:
  // failures に passed ステータス、file-errors に todo、limit 上限（50）超え、負の offset、
  // 512 文字超の検索文字列、未知のキー（shell）、テキスト長を超える offset。
  it.each([
    { kind: 'list', collection: 'failures', status: 'passed' },
    { kind: 'list', collection: 'file-errors', status: 'todo' },
    { kind: 'list', collection: 'failures', limit: 51 },
    { kind: 'list', collection: 'failures', offset: -1 },
    { kind: 'list', collection: 'failures', text: 'x'.repeat(513) },
    { kind: 'summary', shell: 'echo test' },
    { kind: 'detail', itemId: 'f0:a0', offset: 999_999 },
  ])('rejects invalid query parameters', (query) => {
    expect(() => queryReport(snapshot(1), query)).toThrow(
      expect.objectContaining({ code: 'INVALID_QUERY' }),
    );
  });

  // 【補足】offset を明示した場合、サロゲートペアの途中（絵文字の 2 つのコード単位の間）を指すなら拒否する。
  // そこから読むと壊れた文字（孤立サロゲート）が返ってしまうため。
  it('rejects an explicit offset between a surrogate pair', () => {
    expect(() =>
      queryReport(snapshot(1, '😀'), {
        kind: 'detail',
        itemId: 'f0:a0',
        offset: 1,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_QUERY' }));
  });

  // 【補足】警告が大量（2,000 件 × 1 万文字）だったり元パスが極端に長かったりしても、概要は予算内に収まり、
  // 警告の件数（consistencyWarningCount）は正確に 2,000 と報告することを確認する（内容は省いても件数は偽らない）。
  it('keeps summaries bounded when many warnings or long source paths exist', () => {
    const data = snapshot(1);
    data.source.relativePath = '\u001b[31m' + 'p'.repeat(30_000);
    data.consistencyWarnings = Array.from({ length: 2_000 }, () =>
      'w'.repeat(10_000),
    );
    const value = payload(queryReport(data, { kind: 'summary' }));
    expect(
      (value['summary'] as { consistencyWarningCount: number })
        .consistencyWarningCount,
    ).toBe(2_000);
    payload(importResult(data));
    const shown = payload(showResult(data));
    expect(showSchema.safeParse(shown).success).toBe(true);
  });
});

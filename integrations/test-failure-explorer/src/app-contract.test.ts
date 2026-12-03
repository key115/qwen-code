/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: src/app-contract.ts（UI 側でサーバー応答を再検証するスキーマ群）の単体テスト。
// サーバー側の本物の関数（report-query.ts の showResult()/queryReport()）で作った応答を、
// UI 側のスキーマ（showSchema / readQueryData / readToolData）に通して、
//   - 正しい応答はそのまま受け入れ、生成ビュー（ViewSpec）や初期詳細を復元できるか
//   - 不正・無関係・別レポートの応答は拒否するか、または安全な固定ビューへフォールバックするか
// を確かめる。UI は iframe 内でホスト経由のデータを受け取るため、サーバーと UI の「契約」が一致していないと、
// 取り違えたデータや改ざんされたデータを表示してしまう。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readQueryData, readToolData, showSchema } from './app-contract.js';
import { queryReport, showResult } from './report-query.js';
import { parseVitestReport } from './vitest-report.js';
import type { ReportSnapshot } from './contracts.js';

// 【補足】テスト用スナップショット。test-fixtures/mixed.json（成功・失敗が混在する Vitest JSON レポート）を
// 本物のパーサー parseVitestReport() で正規化し、保存時に付く項目（reportId・source・取り込み時刻・チェックサム）
// をダミー値で補っている。'a'.repeat(64) は 64 桁の 16 進ハッシュに見せかけた固定値。
const snapshot: ReportSnapshot = {
  ...parseVitestReport(
    JSON.parse(
      readFileSync(
        new URL('../test-fixtures/mixed.json', import.meta.url),
        'utf8',
      ),
    ),
  ),
  schemaVersion: 1,
  reportId: `r1_${'a'.repeat(64)}`,
  source: { relativePath: 'report.json', sha256: 'b'.repeat(64), bytes: 100 },
  importedAt: '2026-10-11T00:00:00.000Z',
  snapshotChecksum: 'c'.repeat(64),
};

// 【補足】UI 側の契約（showSchema / readQueryData / readToolData）のテスト群。
describe('App report contract', () => {
  // 【補足】LLM が test_report_show に渡す想定の生成ビュー（ViewSpec v1）の例:
  // 「タイトルで 'does not match' を含む失敗の一覧」と「失敗 f0:a1 の証拠（diagnostics）表示」の 2 セクション。
  const view = {
    schemaVersion: 1,
    reportId: snapshot.reportId,
    sections: [
      {
        kind: 'failure-list',
        groupBy: 'none',
        columns: ['title'],
        initialTextFilter: 'does not match',
      },
      { kind: 'evidence', initialFailureId: 'f0:a1' },
    ],
  };

  // 【補足】正常系: 生成ビュー付きの show 結果を UI が受け取ると、ビュー指定・モード 'generated'（digest 付き）・
  // 絞り込み後の最初のページ（該当 0 件）・evidence セクションが指す失敗 f0:a1 の初期詳細がそのまま復元される。
  it('restores the effective generated layout and canonical evidence', () => {
    const data = showSchema.parse(showResult(snapshot, view).structuredContent);
    expect(data.view).toEqual(view);
    expect(data.viewResolution).toMatchObject({
      mode: 'generated',
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(data.firstPage?.matchedCount).toBe(0);
    expect(data.initialDetail).toMatchObject({
      reportId: snapshot.reportId,
      item: { itemId: 'f0:a1', status: 'failed' },
      field: 'diagnostics',
      offset: 0,
    });
  });

  // 【補足】保存済みの生成ビューが「今の UI では解釈できない」場合（未知のスキーマバージョン、別レポートの ID、
  // 未サポートの html セクション＝スクリプト注入の試み）のフォールバックを検証する。
  // UI は固定ビュー（reason: 'unsupported-view'）に落とし、概要（summary）は残すが、
  // firstPage（絞り込み済みかもしれない一覧ページ）・initialDetail・view は捨てる。
  // 絞り込まれたページを「全失敗」と誤解させないためで、テスト名の意味もそれ。
  it.each([
    { ...view, schemaVersion: 2 },
    { ...view, reportId: `r1_${'b'.repeat(64)}` },
    { ...view, sections: [{ kind: 'html', html: '<script>run()</script>' }] },
  ])(
    'falls back without treating a saved filtered page as all failures',
    (invalid) => {
      const generated = showResult(snapshot, view).structuredContent!;
      const data = showSchema.parse({ ...generated, view: invalid });
      expect(data.viewResolution).toEqual({
        mode: 'fixed',
        reason: 'unsupported-view',
      });
      expect(data.summary).toEqual(generated['summary']);
      expect(data.firstPage).toBeUndefined();
      expect(data.initialDetail).toBeUndefined();
      expect(data.view).toBeUndefined();
    },
  );

  // 【補足】固定ビューの結果に後から view を混ぜても採用しないこと（サーバーが却下した候補を UI が復元しない）、
  // および生成ビューが指す失敗と違う項目（f0:a0）の詳細や、別レポートの詳細を initialDetail として受け入れないことを確認する。
  it('does not restore a rejected candidate or an unrelated saved detail', () => {
    const fixed = showResult(snapshot).structuredContent!;
    expect(showSchema.parse({ ...fixed, view }).view).toBeUndefined();
    const generated = showResult(snapshot, view).structuredContent!;
    const otherDetail = queryReport(snapshot, {
      kind: 'detail',
      itemId: 'f0:a0',
    }).structuredContent;
    expect(
      showSchema.safeParse({ ...generated, initialDetail: otherDetail })
        .success,
    ).toBe(false);
    expect(
      showSchema.safeParse({
        ...generated,
        initialDetail: {
          ...(generated['initialDetail'] as object),
          reportId: `r1_${'b'.repeat(64)}`,
        },
      }).success,
    ).toBe(false);
  });

  // 【補足】サーバーが実際に返す外枠（envelope）は受け入れ、未知のプロトコルバージョンや
  // 別レポートの最初のページを含むものは拒否することを確認する。
  it('accepts the actual server envelope and rejects a foreign initial page or protocol', () => {
    const data = showResult(snapshot).structuredContent!;
    expect(showSchema.safeParse(data).success).toBe(true);
    expect(showSchema.safeParse({ ...data, protocolVersion: 2 }).success).toBe(
      false,
    );
    expect(
      showSchema.safeParse({
        ...data,
        firstPage: {
          ...(data['firstPage'] as object),
          reportId: `r1_${'b'.repeat(64)}`,
        },
      }).success,
    ).toBe(false);
  });

  // 【補足】一覧（list）クエリの応答が、送ったクエリと一致するか（reportId・collection・offset）を検証する。
  // UI がページ送りを素早く行ったとき、古い応答や別コレクションの応答を誤って表示しないための仕組み。
  // as const はオブジェクトのプロパティをリテラル型（'list' など）に固定する TypeScript の指定。
  it('matches query results to the report, collection and requested page', () => {
    const query = {
      kind: 'list',
      collection: 'assertions',
      offset: 2,
    } as const;
    const data = queryReport(snapshot, query).structuredContent;
    expect(readQueryData(data, snapshot.reportId, query)).toMatchObject({
      offset: 2,
    });
    expect(() => readQueryData(data, `r1_${'b'.repeat(64)}`, query)).toThrow(
      'does not match',
    );
    expect(() =>
      readQueryData(data, snapshot.reportId, { ...query, offset: 0 }),
    ).toThrow('does not match');
    expect(() =>
      readQueryData(data, snapshot.reportId, {
        ...query,
        collection: 'failures',
      }),
    ).toThrow('does not match');
  });

  // 【補足】詳細（detail）クエリの応答が、要求した項目 ID・フィールド・オフセットと一致する場合だけ受け入れることを確認する。
  it('matches detail results to the exact item and field', () => {
    const query = { kind: 'detail', itemId: 'f0:a0', field: 'title' } as const;
    const data = queryReport(snapshot, query).structuredContent;
    expect(readQueryData(data, snapshot.reportId, query)).toMatchObject({
      field: 'title',
    });
    expect(() =>
      readQueryData(data, snapshot.reportId, { ...query, itemId: 'f0:a1' }),
    ).toThrow('does not match');
    expect(() =>
      readQueryData(data, snapshot.reportId, { ...query, field: 'path' }),
    ).toThrow('does not match');
    expect(() =>
      readQueryData(data, snapshot.reportId, { ...query, offset: 1 }),
    ).toThrow('does not match');
  });

  // 【補足】「スナップショットが使えない」エラーや不正な応答を、「空のレポート」と区別して例外にすることを確認する。
  //   - コード付きのエラー結果 → "REPORT_UNAVAILABLE: ..." として投げる
  //   - 中身の無いエラー結果 → 定型文 "Report query failed ..."
  //   - 形の合わない応答 → "invalid report response"
  // 失敗を 0 件の結果として表示すると、ユーザーが「失敗なし」と誤解してしまうため。
  it('distinguishes unavailable snapshots and invalid responses from empty reports', () => {
    expect(() =>
      readToolData({
        isError: true,
        structuredContent: {
          code: 'REPORT_UNAVAILABLE',
          message: 'Snapshot is unavailable.',
        },
      }),
    ).toThrow('REPORT_UNAVAILABLE');
    expect(() => readToolData({ isError: true })).toThrow(
      'Report query failed',
    );
    expect(() =>
      readQueryData({}, snapshot.reportId, { kind: 'summary' }),
    ).toThrow('invalid report response');
  });
});

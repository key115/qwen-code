/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The CLI/renderer contract: the fixture is genuine `qwen review save-artifact`
// output, generated through `buildReport(validateFindings(...))` — not a
// hand-written copy. If the CLI's document shape or vocabulary changes,
// regenerate the fixture and bring this parser along.
//
// 日本語
// CLI とレンダラー（Web Shell の表示側）の間の契約テスト: フィクスチャは本物の
// `qwen review save-artifact` の出力で、`buildReport(validateFindings(...))` を通して生成したもの
// （手書きのコピーではない）。CLI 側のドキュメント構造や語彙が変わったら、フィクスチャを再生成し、
// このパーサーも合わせて更新すること。
//
// 【補足】このファイルの役割: CodeReviewArtifactDetail.tsx の parseCodeReviewDocument()（コードレビュー
// 成果物の JSON を検証・解析する関数）が、CLI の出力形式と食い違っていないかを検証する。
// フィクスチャは __fixtures__/code-review-artifact-v1.json。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCodeReviewDocument } from './CodeReviewArtifactDetail';

const fixture = readFileSync(
  fileURLToPath(
    new URL('./__fixtures__/code-review-artifact-v1.json', import.meta.url),
  ),
  'utf8',
);

describe('code review artifact contract', () => {
  // 【補足】CLI が生成した文書を解析して、表示に使うフィールド（対象・判定・指摘一覧・件数集計・
  // 測定で保留された指摘・複数箇所の指摘など）が欠けずに取り出せることを検証する。
  it('parses the CLI-generated document without losing fields', () => {
    const reviewDocument = parseCodeReviewDocument(fixture);

    expect(reviewDocument.schemaVersion).toBe(1);
    expect(reviewDocument.target).toBe('pr-8402');
    expect(reviewDocument.effort).toBe('high');
    // The parser validates only what the renderer displays; persisted-but-
    // unrendered fields (downgraded, outcomesRecorded, byOutcome, ...) pass
    // through unchecked and are asserted nowhere on purpose.
    // パーサーが検証するのはレンダラーが表示する項目だけ。保存はされるが表示されないフィールド
    // （downgraded、outcomesRecorded、byOutcome など）は検査されずに素通りし、意図的にどこでも assert しない。
    expect(reviewDocument.verdict).toMatchObject({
      event: 'COMMENT',
      baseEvent: 'REQUEST_CHANGES',
      cappedBy: ['no release-blocker evidence'],
      verdictLine: 'Verdict: Comment — Request changes was downgraded',
    });
    expect(reviewDocument.markdownReportPath).toBe(
      '.qwen/reviews/contract-v1.md',
    );

    // The fixture exercises the whole vocabulary — every source, severity,
    // confidence and outcome the CLI can canonicalize — so this parse proves
    // the renderer accepts all of it.
    // フィクスチャは語彙全体（CLI が正規化しうるすべての source・severity・confidence・outcome）を
    // 網羅しているので、この解析が通ればレンダラーがそれらをすべて受け付けることの証明になる。
    const findings = reviewDocument.findings;
    expect(findings.map((finding) => finding.id)).toEqual([
      'f-critical-review',
      'f-suggestion-build',
      'f-suggestion-test-held',
      'f-suggestion-lint',
      'f-nice-probe',
    ]);
    expect(new Set(findings.map((finding) => finding.source))).toEqual(
      new Set(['review', 'build', 'test', 'probe', 'lint']),
    );
    expect(new Set(findings.map((finding) => finding.severity))).toEqual(
      new Set(['Critical', 'Suggestion', 'Nice to have']),
    );
    expect(new Set(findings.map((finding) => finding.confidence))).toEqual(
      new Set(['high', 'low']),
    );
    expect(new Set(findings.map((finding) => finding.outcome))).toEqual(
      new Set(['fixed', 'skipped', 'no_change_needed']),
    );

    expect(reviewDocument.counts).toEqual({
      total: 5,
      bySeverity: { Critical: 1, Suggestion: 3, 'Nice to have': 1 },
      byConfidence: { high: 4, low: 1 },
      held: 1,
    });

    const held = findings.find((f) => f.id === 'f-suggestion-test-held');
    expect(held?.heldByMeasurement).toEqual({
      file: 'packages/cli/src/ui/pagination.test.ts',
    });

    const aggregate = findings.find((f) => f.id === 'f-suggestion-lint');
    expect(aggregate?.locations).toHaveLength(2);
  });

  it('fails closed on a vocabulary value the renderer does not know yet', () => {
    // The drift mode the contract guards: the CLI adds a value the renderer
    // copy has not been taught, and documents carrying it refuse to render
    // until the renderer is updated with it.
    // この契約が守ろうとしているずれ方: CLI が新しい値を追加したのにレンダラー側がまだ知らない場合、
    // その値を含む文書はレンダラーが更新されるまで表示を拒否する（fail closed: 安全側に倒して失敗させる）。
    // 【補足】ここでは source を未知の 'typecheck' に書き換え、明示的なエラーで throw することを確認する。
    const drifted = JSON.parse(fixture) as {
      findings: Array<{ source: string }>;
    };
    drifted.findings[0]!.source = 'typecheck';

    expect(() => parseCodeReviewDocument(JSON.stringify(drifted))).toThrow(
      'findings[0].source has an unsupported value.',
    );
  });
});

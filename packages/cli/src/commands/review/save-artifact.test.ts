/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yargs from 'yargs';
import type { Argv } from 'yargs';
import { buildReport, type Finding } from './findings.js';
import { saveArtifactCommand, saveReviewArtifact } from './save-artifact.js';

// 【補足】このファイルの役割: save-artifact.ts の saveReviewArtifact()（と CLI コマンド定義
// saveArtifactCommand）のテスト。`/review` スキルの手順 8 で呼ばれ、レビュー中に `.qwen/tmp/` に
// 作られた一時ファイル（正規化済み findings.json と、compose-review が作る判定 composed.json）を、
// スキーマ v1 の永続成果物（`.qwen/reviews/*.json`）として 1 つにまとめて保存する。
// 検証の柱は次の 4 つ:
//   1. 正常系: 値がそのまま引き継がれること、一時ファイル（*.tmp）が残らないこと（アトミック書き込み）。
//   2. 安全性: 出力先は `.qwen/reviews` 配下のみ。シンボリックリンク・ハードリンク・大文字小文字違いの
//      別名を経由して入力ファイルや外部を上書きしないこと。
//   3. 入力検証: 各フィールドが「欠落なら既定値（または欠落のまま保持）」「存在するが形が不正なら拒否」
//      という規則に従うこと（古いバージョンの composed.json との後方互換性と、不正値の混入防止の両立）。
//   4. パス解決: 相対パスは --workspace-root（なければ cwd）を基準にし、QWEN_CODE_PROJECT_DIR は使わないこと。

// On a case-sensitive filesystem the alias below never exists, so that test
// can only run where the filesystem folds case. Probe once, at load time, so
// the skip is visible in CI output instead of reading as a pass.
// 大文字と小文字を区別するファイルシステムでは下の別名は存在し得ず、このテストは区別しない環境でだけ実行できる。
// 読み込み時に1回検出し、CI では成功ではなくスキップとして見えるようにする。
const caseInsensitiveFs = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'review-artifact-case-probe-'));
  try {
    writeFileSync(join(dir, 'case-probe'), '');
    return existsSync(join(dir, 'CASE-PROBE'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

let root: string;

// 【補足】テスト用の指摘（finding）1 件。任意フィールドもすべて埋め、コピー時に欠落しないかを
// 確認できるようにしている。下の verdict は compose-review が出力する判定（composed.json）の模擬値。
const finding: Finding = {
  id: 'R1-1',
  severity: 'Critical',
  confidence: 'high',
  source: 'test',
  summary: 'The result is lost.',
  shortSummary: 'The result is lost.',
  failureScenario: 'Saving after cleanup loses the result.',
  suggestedFix: 'Save before cleanup.',
  category: 'correctness',
  locations: [{ file: 'src/review.ts', line: 12, anchor: 'save();' }],
  assetFiles: ['evidence/local.png'],
  assets: ['https://example.com/evidence.png'],
  outcome: 'fixed',
  outcomeNote: 'Saved atomically.',
  heldByMeasurement: { file: 'src/review.test.ts' },
};

const verdict = {
  event: 'REQUEST_CHANGES',
  body: 'One blocker remains.',
  baseEvent: 'REQUEST_CHANGES',
  cappedBy: ['coverage gap'],
  downgraded: true,
  downgradedFrom: 'Request changes',
  remediation: ['Run verification again.'],
  // Non-empty on purpose, like `remediation`: a verdict composed before the
  // field existed reads as `[]`, so the fixture value proves passthrough.
  // remediation と同様、意図的に空にしない。
  // フィールド導入前の判定は空配列として読むので、値をそのまま引き継いだことをフィクスチャで区別する。
  waivedFixes: ['reverse audit: the rebuild FIX is withheld — the wall.'],
  // Non-zero on purpose: the copy test then proves passthrough, not just
  // the validator's absent-means-zero default.
  // 意図的にゼロ以外にする。
  // コピーのテストで未指定時の既定値ゼロが出ただけではなく、値が引き継がれたことを確認する。
  deferredCount: 2,
  // Non-empty for the same reason — absent defaults to [].
  // 同じ理由で空にしない。
  // 未指定時の既定値は空配列。
  floorEnforced: [1],
  // Non-zero on purpose too, but for the OPPOSITE reason to its siblings:
  // this field's absence is preserved, not defaulted, so the fixture value
  // proves passthrough against a validator that would otherwise omit the
  // field entirely.
  // ここもゼロ以外を使うが、理由は他のフィールドと逆。
  // 未指定なら値を補わずフィールド自体を省くため、フィクスチャの値が実際に引き継がれたことを検証できる。
  postedInline: 3,
  // Also non-default on purpose — and on the DEFAULTING side, with
  // `deferredCount` and `floorEnforced`: an absent `bodyTrim` reads as an
  // untrimmed one and the field is always emitted. Spelled out rather than
  // said as "the same reason", which would now resolve against the
  // preserved-absence block above it and teach the opposite of what
  // `save-artifact.ts` does.
  // 意図的に既定以外の値を選ぶ。
  // こちらは deferredCount や floorEnforced と同じく既定値を補う側で、bodyTrim がなければ未短縮として読み、必ず出力する。
  // 直前のフィールドは欠落を保持するので、単に「同じ理由」と書いて save-artifact.ts の動作を逆に伝えないよう明記する。
  bodyTrim: { sections: 2, deferralList: true, fold: true, truncated: true },
  lowSignal: { agents: 4, srcDiffLines: 120 },
  // Populated on purpose, like `deferredCount` above: the copy test then
  // proves passthrough rather than only the validator's absent-means-null.
  // 上の deferredCount と同様、意図的に値を入れる。
  // 欠落時の null だけでなく、実際にコピーされたことを確かめる。
  approachSignal: {
    round: 6,
    src0: 228,
    srcDiffLines: 920,
    growth: 920 / 228,
    nonConverged: true,
  },
  verdictLine: 'Verdict: Comment — Request changes was downgraded',
};

// 【補足】親ディレクトリを作ってから JSON を書き込む小さなヘルパー。
function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

// 【補足】一時ルート配下に、正常な入力一式（findings / composed / Markdown レポート）を用意し、
// saveReviewArtifact に渡せる引数オブジェクトを返す。各テストはここから一部を壊して異常系を作る。
function fixture() {
  const findings = join(root, '.qwen/tmp/findings.json');
  const composed = join(root, '.qwen/tmp/composed.json');
  const report = join(root, '.qwen/reviews/review.md');
  const out = join(root, '.qwen/reviews/review.json');
  writeJson(findings, buildReport([finding]));
  writeJson(composed, verdict);
  mkdirSync(join(root, '.qwen/reviews'), { recursive: true });
  writeFileSync(report, '# Review\n');
  // The workspace root is explicit here because the test process's cwd is the
  // package directory, not the temp root — the same explicit-root path the
  // skill's own Step 8 invocation takes.
  // テストプロセスのカレントディレクトリは一時ルートでなくパッケージディレクトリなので、ワークスペースのルートを指定する。
  // スキルの手順8も同様に明示する。
  return { findings, composed, report, out, workspaceRoot: root };
}

beforeEach(() => {
  // realpath, because the cwd-default test below chdirs into the root and
  // compares against process.cwd(), which returns the physical path — on
  // macOS the temp dir is reached through a /var → /private/var symlink.
  // 下の既定値テストはルートに移動して物理パスを返す process.cwd() と比較するため、realpath で解決する。
  // macOS の一時ディレクトリは /var から /private/var へのリンクを経由する。
  root = realpathSync(mkdtempSync(join(tmpdir(), 'review-artifact-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('saveReviewArtifact', () => {
  // 【補足】正常系: findings と判定が schema v1 の 1 つの JSON にまとまり、末尾改行付きで書かれ、
  // 一時ファイル（.tmp。アトミック書き込みの途中ファイル）が残っていないこと。
  it('copies canonical findings and the composed verdict into schema v1', () => {
    const paths = fixture();
    saveReviewArtifact({
      ...paths,
      target: 'pr-123',
      effort: 'high',
    });

    const document = JSON.parse(readFileSync(paths.out, 'utf8'));
    expect(document).toEqual({
      schemaVersion: 1,
      target: 'pr-123',
      effort: 'high',
      verdict,
      ...buildReport([finding]),
      markdownReportPath: '.qwen/reviews/review.md',
    });
    expect(readFileSync(paths.out, 'utf8')).toMatch(/\n$/);
    expect(
      readdirSync(join(root, '.qwen/reviews')).filter((name) =>
        name.endsWith('.tmp'),
      ),
    ).toEqual([]);
  });

  // 【補足】PR レビューは `.qwen/tmp/review-pr-123` のような専用ワークツリーで行われる。入力は
  // そちらから読み、成果物はメインプロジェクトの `.qwen/reviews` に書けること。
  it('reads PR inputs from its worktree and writes durable output to the main project', () => {
    const paths = fixture();
    const worktree = join(root, '.qwen/tmp/review-pr-123');
    const findings = join(worktree, '.qwen/tmp/findings.json');
    const composed = join(worktree, '.qwen/tmp/composed.json');
    writeJson(findings, buildReport([finding]));
    writeJson(composed, verdict);

    saveReviewArtifact({
      ...paths,
      findings,
      composed,
      target: 'pr-123',
      effort: 'high',
    });

    expect(JSON.parse(readFileSync(paths.out, 'utf8'))).toMatchObject({
      schemaVersion: 1,
      target: 'pr-123',
      verdict,
      markdownReportPath: '.qwen/reviews/review.md',
    });
  });

  // 【補足】出力先の制限: `.qwen/tmp`（消える一時領域）、名前が似ているだけの `.qwen/reviews-other`、
  // ワークスペース外はいずれも拒否し、ファイルを作らないこと。
  it('refuses outputs outside .qwen/reviews, including .qwen/tmp and outside the workspace', () => {
    const paths = fixture();
    const outside = mkdtempSync(join(tmpdir(), 'review-artifact-outside-'));
    try {
      for (const out of [
        join(root, '.qwen/tmp/review.json'),
        join(root, '.qwen/reviews-other/review.json'),
        join(outside, 'review.json'),
      ]) {
        expect(() =>
          saveReviewArtifact({
            ...paths,
            out,
            target: 'local',
            effort: 'medium',
          }),
        ).toThrow(/workspace|under .*\.qwen.*reviews/);
        expect(existsSync(out)).toBe(false);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】`.qwen/reviews` 自体がワークスペース外へのシンボリックリンクにすり替えられていても、
  // リンク先（外部）に書き込まないこと。
  it('refuses an output path that traverses a symlink', () => {
    const paths = fixture();
    const outside = mkdtempSync(join(tmpdir(), 'review-artifact-outside-'));
    rmSync(join(root, '.qwen/reviews'), { recursive: true });
    symlinkSync(outside, join(root, '.qwen/reviews'));
    try {
      expect(() =>
        saveReviewArtifact({
          ...paths,
          target: 'local',
          effort: 'medium',
        }),
      ).toThrow(/symbolic link/);
      expect(existsSync(join(outside, 'review.json'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】入力側も同様。入力ファイルが外部ファイルへのシンボリックリンクなら、外部の内容を
  // 成果物に取り込まず拒否する。
  it.each(['findings', 'composed', 'report'] as const)(
    'refuses a %s input path that traverses a symlink',
    (input) => {
      const paths = fixture();
      const outside = mkdtempSync(join(tmpdir(), 'review-artifact-input-'));
      const outsideFile = join(
        outside,
        input === 'report' ? 'review.md' : `${input}.json`,
      );
      writeFileSync(
        outsideFile,
        input === 'report' ? '# Outside\n' : readFileSync(paths[input], 'utf8'),
      );
      rmSync(paths[input]);
      symlinkSync(outsideFile, paths[input]);
      try {
        expect(() =>
          saveReviewArtifact({
            ...paths,
            target: 'local',
            effort: 'medium',
          }),
        ).toThrow(/symbolic link/);
        expect(existsSync(paths.out)).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  // 【補足】壊れた JSON は例外で止め、中途半端な出力を残さない（fail closed）。
  it('fails closed on malformed findings without leaving output', () => {
    const paths = fixture();
    writeFileSync(paths.findings, '{');

    expect(() =>
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/not valid JSON/);
    expect(existsSync(paths.out)).toBe(false);
  });

  // 【補足】findings.json の件数集計（counts）が指摘一覧と食い違う場合、黙って再計算せず拒否する。
  // 上流のバグを隠さないため。
  it('rejects inconsistent canonical counts instead of recalculating them', () => {
    const paths = fixture();
    const report = buildReport([finding]);
    report.counts.total = 0;
    writeJson(paths.findings, report);

    expect(() =>
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/inconsistent/);
    expect(existsSync(paths.out)).toBe(false);
  });

  // 【補足】指摘をすべてインラインコメントで投稿した場合、レビュー本文（body）は空になりうる。
  // 空文字列は正当な値として受理されること。
  it('accepts an empty body from an inline-only request-changes verdict', () => {
    const paths = fixture();
    writeJson(paths.composed, { ...verdict, body: '' });

    saveReviewArtifact({
      ...paths,
      target: 'local',
      effort: 'medium',
    });

    expect(JSON.parse(readFileSync(paths.out, 'utf8')).verdict.body).toBe('');
  });

  // 【補足】必須フィールド（ここでは verdictLine）が欠けた判定は拒否する。
  // `const { verdictLine: _removed, ...incomplete } = verdict` は分割代入の残余（rest）構文で、
  // verdictLine だけを除いたコピーを作る（Java ならフィールドを 1 つ消したコピーを手で作る処理に相当）。
  it('fails closed when the composed verdict is incomplete', () => {
    const paths = fixture();
    const { verdictLine: _removed, ...incomplete } = verdict;
    writeJson(paths.composed, incomplete);

    expect(() =>
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/verdictLine/);
    expect(existsSync(paths.out)).toBe(false);
  });

  it.each(['two', -1, 1.5] as const)(
    'refuses a present deferredCount of the wrong shape (%s)',
    (bad) => {
      // The absent-means-zero default must not swallow a PRESENT malformed
      // value: a mutant deleting the refuse arm saved `deferredCount: -1`
      // into the durable artifact with the suite fully green.
      // 欠落をゼロとして扱う処理で、存在する不正な値まで受理してはならない。
      // 拒否分岐を削除すると、全テストが通ったまま deferredCount: -1 が永続記録に保存されていた。
      const paths = fixture();
      writeJson(paths.composed, { ...verdict, deferredCount: bad });

      expect(() =>
        saveReviewArtifact({
          ...paths,
          target: 'local',
          effort: 'medium',
        }),
      ).toThrow(/deferredCount/);
      expect(existsSync(paths.out)).toBe(false);
    },
  );

  it.each([
    ['a string', 'junk'],
    ['a negative index', [-1]],
    ['a fraction', [1.5]],
  ])(
    'refuses a present floorEnforced of the wrong shape (%s)',
    (_label, bad) => {
      // Same discipline as deferredCount: the absence default must not
      // swallow a PRESENT malformed value into the durable artifact.
      // deferredCount と同様、欠落時の既定値で、存在する不正な値が永続記録に紛れ込まないようにする。
      const paths = fixture();
      writeJson(paths.composed, { ...verdict, floorEnforced: bad });

      expect(() =>
        saveReviewArtifact({
          ...paths,
          target: 'local',
          effort: 'medium',
        }),
      ).toThrow(/floorEnforced/);
      expect(existsSync(paths.out)).toBe(false);
    },
  );

  it.each([
    ['not an object', 'trimmed'],
    [
      'a negative section count',
      { sections: -1, deferralList: false, fold: false, truncated: false },
    ],
    [
      'a fractional section count',
      { sections: 1.5, deferralList: false, fold: false, truncated: false },
    ],
    [
      'a non-boolean deferralList',
      { sections: 1, deferralList: 'yes', fold: false, truncated: false },
    ],
    [
      'a non-boolean truncated',
      // `fold` present and valid: the validator checks sections,
      // deferralList, fold, truncated in that order, and without it this
      // case threw on the fold clause — leaving the truncated clause it
      // exists to pin with zero deciding coverage.
      // fold は存在する正当な値にする。
      // バリデーターは sections、deferralList、fold、truncated の順に調べるため、そうしなければ fold で例外になり、本来テストすべき truncated の分岐が判定に一切寄与しない。
      { sections: 1, deferralList: false, fold: false, truncated: 1 },
    ],
    [
      'a non-boolean fold',
      { sections: 1, deferralList: false, fold: 'yes', truncated: false },
    ],
    ['a falsy non-null bodyTrim', false],
  ] as const)('refuses a present bodyTrim carrying %s', (_label, bad) => {
    // Same reasoning as deferredCount above: the absent-means-default arm
    // exists for pre-budget composed files, and it must not become a
    // laundering path for a present record that says nothing true.
    // 上の deferredCount と同様、既定値を補う分岐は容量制限導入前の生成ファイルのためにある。
    // 現在のレコードにある不正な情報をそのまま通す経路にはしない。
    const paths = fixture();
    writeJson(paths.composed, { ...verdict, bodyTrim: bad });

    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/bodyTrim/);
    expect(existsSync(paths.out)).toBe(false);
  });

  it.each(['sections', 'deferralList', 'fold', 'truncated'] as const)(
    'refuses a present bodyTrim with no `%s` — that shape never shipped',
    (key) => {
      // The object-level default below covers a composed file from a CLI
      // predating the budget. Within a PRESENT record there is no such
      // history to be kind to: every build that writes `bodyTrim` writes
      // all four fields, so a missing one is a malformed record — and the
      // validator is strict about all four, not only `fold`.
      // 下のオブジェクト単位の既定値は容量制限導入前の CLI が作ったファイルのためにある。
      // bodyTrim を書き出すすべてのビルドは4フィールドをそろえるため、存在するレコード内の欠落は古さでなく形式不正。
      // fold だけでなく全4項目を厳密に調べる。
      const paths = fixture();
      const bodyTrim = { ...(verdict.bodyTrim as Record<string, unknown>) };
      delete bodyTrim[key];
      writeJson(paths.composed, { ...verdict, bodyTrim });

      expect(() =>
        saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
      ).toThrow(/bodyTrim/);
      expect(existsSync(paths.out)).toBe(false);
    },
  );

  it.each([
    ['a string', 'three'],
    ['a negative', -1],
    ['a fraction', 1.5],
  ])(
    'refuses a present postedInline of the wrong shape (%s)',
    (_label, bad) => {
      // The sibling discipline: the absent-means-zero arm exists for
      // pre-telemetry composed files and must not launder a present value
      // that says nothing true into the durable artifact.
      // 関連フィールドと同じ規則。
      // 欠落をゼロにするのは計測導入前のファイルを扱うためで、存在する不正な値を永続記録に通してはならない。
      const paths = fixture();
      writeJson(paths.composed, { ...verdict, postedInline: bad });

      expect(() =>
        saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
      ).toThrow(/postedInline/);
      expect(existsSync(paths.out)).toBe(false);
    },
  );

  it('reads an absent waivedFixes as none withheld, and refuses a present one of the wrong shape', () => {
    // A verdict composed before the field existed named nothing withheld;
    // a present field is the composer's list and must be strings.
    // フィールド導入前の判定は保留内容を挙げていない。
    // フィールドがある場合は生成側による一覧で、要素は文字列でなければならない。
    const bad = fixture();
    writeJson(bad.composed, { ...verdict, waivedFixes: 'not a list' });
    expect(() =>
      saveReviewArtifact({ ...bad, target: 'local', effort: 'medium' }),
    ).toThrow(/waivedFixes/);
    expect(existsSync(bad.out)).toBe(false);

    const paths = fixture();
    const { waivedFixes: _dropped, ...older } = verdict;
    writeJson(paths.composed, older);
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    const document = JSON.parse(readFileSync(paths.out, 'utf8'));
    expect(document.verdict.waivedFixes).toEqual([]);
  });

  it('PRESERVES an absent or null postedInline — zero would assert an unobserved count', () => {
    // The one field here whose absence is not defaulted. Its siblings'
    // defaults are true of a pre-feature round (it deferred nothing,
    // enforced nothing, trimmed nothing); a pre-telemetry round DID post,
    // so a written zero would invent a count — and would be
    // indistinguishable from a genuinely converged round. `lowSignal` in
    // the same function already persists null rather than a default.
    // ここのフィールドでは唯一、欠落に既定値を補わない。
    // 導入前のラウンドが何も保留・強制・短縮しなかったという他の既定値は正しいが、投稿の計測導入前にもコメントは投稿されていた。
    // ゼロを保存すると件数を捏造し、実際に投稿ゼロで収束した場合と区別できない。
    // 同じ関数の lowSignal も既定値を作らず null を保存する。
    const paths = fixture();
    const { postedInline: _absent, ...preTelemetry } = verdict;
    for (const composed of [preTelemetry, { ...verdict, postedInline: null }]) {
      writeJson(paths.composed, composed);
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
      const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
      expect('postedInline' in saved.verdict).toBe(false);
      rmSync(paths.out, { force: true });
    }
  });

  it('persists a recorded zero — a converged round is an observation', () => {
    // The other half of the same distinction: absence is unknown, zero is a
    // measurement, and the artifact must carry the difference.
    // 同じ区別のもう片側。
    // 欠落は不明、ゼロは測定値であり、保存した記録にも違いを残す。
    const paths = fixture();
    writeJson(paths.composed, { ...verdict, postedInline: 0 });
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    expect(
      JSON.parse(readFileSync(paths.out, 'utf8')).verdict.postedInline,
    ).toBe(0);
  });

  it('carries the fresh count and the convergence paragraph into the artifact', () => {
    // Both are new surfaces on the composed result, and the allow-list is
    // where a new field silently stops existing. The paragraph matters most:
    // the overflow ladder sheds it LAST, so a round that lost it from the
    // body lost every other rank too, and the artifact may be the only
    // durable copy.
    // 両方とも生成結果に新しく加わったもので、許可リストに載らないと失われる。
    // 特に段落は容量超過時に最後に落とすので、本文から消えたラウンドでは他の順位の内容も消え、保存した記録が唯一の永続コピーかもしれない。
    const paths = fixture();
    writeJson(paths.composed, {
      ...verdict,
      postedFresh: 2,
      convergence: { en: 'Convergence: …', zh: '收敛情况：…' },
    });
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
    expect(saved.verdict.postedFresh).toBe(2);
    expect(saved.verdict.convergence.en).toBe('Convergence: …');
    expect(saved.verdict.convergence.zh).toBe('收敛情况：…');
  });

  it('carries the matched recommendation codes into the artifact', () => {
    // The machine-readable half. Dropped by the allow-list, a caller reading
    // the durable record sees the prose and not the codes it would key on.
    // 観測の機械可読な部分。
    // 許可リストから漏れると永続記録には文章だけが残り、呼び出し元が判断に使うコードが消える。
    const paths = fixture();
    writeJson(paths.composed, {
      ...verdict,
      recommendations: [
        { code: 'root-cause-triage', basis: '2 file(s) …' },
        { code: 'land-and-defer', basis: 'this round posts no Critical …' },
      ],
    });
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
    expect(
      saved.verdict.recommendations.map((r: { code: string }) => r.code),
    ).toEqual(['root-cause-triage', 'land-and-defer']);
    expect(saved.verdict.recommendations[0].basis).toBe('2 file(s) …');
    rmSync(paths.out, { force: true });

    // A present value of the wrong shape is refused like every sibling.
    // 他のフィールドと同様、存在する値の形が不正なら拒否する。
    writeJson(paths.composed, { ...verdict, recommendations: 'nope' });
    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/recommendations/);

    // ...and the code is checked against the closed set, not cast into it: a
    // set a caller wires actions to is a contract, and a cast writes
    // whatever string it was handed under a type that says otherwise.
    // コードは型キャストで済ませず、決められた集合に属するか確認する。
    // 呼び出し元が動作を結び付ける集合は契約であり、キャストだけでは任意の文字列が契約の型を名乗って保存される。
    writeJson(paths.composed, {
      ...verdict,
      recommendations: [{ code: 'make-coffee', basis: 'x' }],
    });
    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/recommendation codes/);
  });

  it('carries the mechanism-health note into the artifact', () => {
    // The first clause the overflow ladder sheds, so the artifact may be its
    // only durable copy on the rounds it fires.
    // 容量超過時に最初に削る節なので、該当ラウンドでは保存した成果物だけが永続コピーになるかもしれない。
    const paths = fixture();
    writeJson(paths.composed, {
      ...verdict,
      health: { en: 'Mechanism health: …', zh: '机制健康：…' },
    });
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
    expect(saved.verdict.health.en).toBe('Mechanism health: …');
    expect(saved.verdict.health.zh).toBe('机制健康：…');
    rmSync(paths.out, { force: true });

    // A present value of the wrong shape is refused, like every sibling.
    // 他のフィールドと同様、存在する値の形が不正なら拒否する。
    writeJson(paths.composed, { ...verdict, health: { en: 'x' } });
    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/health\.zh/);
  });

  it('carries the residual-risk advisory into the artifact (#9526)', () => {
    // For the reason its sibling paragraph above is carried: rank 2 sheds
    // before the not-reviewed disclosures, so the rounds that fire the
    // advisory are exactly the long rounds whose body is most likely to drop
    // it — and a maintainer reading `.qwen/reviews` to make the
    // `land-with-residual-risk` call would otherwise find a "did not fit"
    // breadcrumb and none of the facts behind it.
    // 上の段落と同じ理由で保持する。
    // 順位2は未レビューの開示より前に落とすので、注意書きが必要になる長いラウンドほど本文からそれが消えやすい。
    // 永続記録がなければ、land-with-residual-risk を判断するため .qwen/reviews を読む保守者には「収まらなかった」という印だけが残り、根拠の事実が見えなくなる。
    const paths = fixture();
    writeJson(paths.composed, {
      ...verdict,
      residualRisk: {
        shape: 'persistently-critical',
        recommendation: 'land-with-residual-risk',
        criticals: 2,
        fresh: 3,
        prevFresh: 3,
      },
    });
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
    expect(saved.verdict.residualRisk).toEqual({
      shape: 'persistently-critical',
      recommendation: 'land-with-residual-risk',
      criticals: 2,
      fresh: 3,
      prevFresh: 3,
      // Absent in the composed JSON reads as "not disclosed", never as a
      // refusal — an artifact written before the caveat existed still saves.
      // 生成 JSON に値がない場合は「開示なし」と読み、保存を拒否しない。
      // 注意書きの導入前の成果物も引き続き保存できる。
      prevTruncated: false,
    });
  });

  it('refuses a residual-risk advisory of the wrong shape (#9526)', () => {
    // Shape-checked rather than passed through, like every other field on
    // this boundary: the composed JSON is a file on disk between two
    // processes, and a consumer reading `criticals` off a hand-edited
    // artifact must not read a string. Absence stays absence — a round that
    // did not fire the signal is not a malformed round.
    // この境界の他のフィールドと同様、そのまま引き継がず形を検証する。
    // 2プロセス間の JSON はディスク上にあり、手で編集した成果物から criticals を読むときも文字列を渡してはいけない。
    // シグナルが発生しなかったラウンドは正常なので、欠落は欠落のままにする。
    const paths = fixture();
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    expect(
      'residualRisk' in JSON.parse(readFileSync(paths.out, 'utf8')).verdict,
    ).toBe(false);
    for (const bad of [
      {
        shape: 'something-else',
        recommendation: 'land-with-residual-risk',
        criticals: 1,
        posted: 1,
        prevPosted: 1,
      },
      {
        shape: 'persistently-critical',
        recommendation: 'merge-it',
        criticals: 1,
        posted: 1,
        prevPosted: 1,
      },
      {
        shape: 'persistently-critical',
        recommendation: 'land-with-residual-risk',
        criticals: '1',
        posted: 1,
        prevPosted: 1,
      },
      {
        shape: 'persistently-critical',
        recommendation: 'land-with-residual-risk',
        criticals: 1,
        posted: -1,
        prevPosted: 1,
      },
    ]) {
      writeJson(paths.composed, { ...verdict, residualRisk: bad });
      expect(() =>
        saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
      ).toThrow(/residualRisk/);
    }
  });

  it('PRESERVES an absent postedFresh and refuses a present one of the wrong shape', () => {
    // Same distinction as its sibling: a round that recorded no fresh count
    // is not a round that produced none.
    // 関連フィールドと同様、新規件数を記録しなかったラウンドと、新規件数がゼロだったラウンドを区別する。
    const paths = fixture();
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    expect(
      'postedFresh' in JSON.parse(readFileSync(paths.out, 'utf8')).verdict,
    ).toBe(false);
    rmSync(paths.out, { force: true });

    writeJson(paths.composed, { ...verdict, postedFresh: -1 });
    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/postedFresh/);
  });

  it('PRESERVES an absent or null fixedFindings — "no rulings recorded" is not "recorded: none"', () => {
    // The field's own distinction, pinned: an artifact written before the
    // thread lifecycle shipped carries no rulings, and defaulting absence
    // to `[]` would stamp a claim the older round never made.
    // このフィールド固有の区別を確認する。
    // スレッドのライフサイクル導入前の成果物には判定の記録がない。
    // それを空配列で補えば、古いラウンドが実際には行っていない申告を加えてしまう。
    const paths = fixture();
    const { fixedFindings: _absent, ...preLifecycle } = verdict as Record<
      string,
      unknown
    >;
    for (const composed of [
      preLifecycle,
      { ...verdict, fixedFindings: null },
    ]) {
      writeJson(paths.composed, composed);
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
      const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
      expect('fixedFindings' in saved.verdict).toBe(false);
      rmSync(paths.out, { force: true });
    }
  });

  it('round-trips a valid fixedFindings list and refuses a malformed one', () => {
    // One acceptance table for the state JSON and the artifact read-back:
    // a corrupt artifact must fail loudly here, not feed `submit` rulings
    // the compose boundary would have refused.
    // 状態の JSON と成果物の再読込で同じ受理条件を使う。
    // 破損した成果物はここで明確に失敗させ、生成時に拒否する判定を submit に渡さない。
    const paths = fixture();
    writeJson(paths.composed, {
      ...verdict,
      fixedFindings: [{ id: 'R1-2', by: 'the guard rewrite' }, { id: 'R2-7' }],
    });
    saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
    expect(
      JSON.parse(readFileSync(paths.out, 'utf8')).verdict.fixedFindings,
    ).toEqual([{ id: 'R1-2', by: 'the guard rewrite' }, { id: 'R2-7' }]);
    rmSync(paths.out, { force: true });

    writeJson(paths.composed, {
      ...verdict,
      fixedFindings: [{ id: 'not-a-ledger-id' }],
    });
    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/fixedFindings/);
    expect(existsSync(paths.out)).toBe(false);
  });

  it('reads an absent or null floorEnforced as empty — a pre-enforcement composed file must still save', () => {
    // Null rides the same absence semantics as the sibling deferredCount
    // pair — an undefined-only check would refuse a composed file that
    // wrote null, breaking the backward compatibility this field promises.
    // null は関連する deferredCount の組と同じく欠落扱い。
    // undefined だけを判定すると、明示的な null を書いた生成ファイルを拒否し、約束された後方互換性を失う。
    const paths = fixture();
    const { floorEnforced: _absent, ...preEnforcement } = verdict;
    for (const composed of [
      preEnforcement,
      { ...verdict, floorEnforced: null },
    ]) {
      writeJson(paths.composed, composed);
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      });
      const saved = JSON.parse(readFileSync(paths.out, 'utf8'));
      expect(saved.verdict.floorEnforced).toEqual([]);
      rmSync(paths.out, { force: true });
    }
  });

  // 【補足】bodyTrim（本文を容量制限で削った記録）が欠落/null なら「削っていない」既定値で保存する。
  it('reads an absent or null bodyTrim as untrimmed — a pre-budget composed file must still save', () => {
    const paths = fixture();
    const { bodyTrim: _absent, ...preBudget } = verdict;
    for (const composed of [preBudget, { ...verdict, bodyTrim: null }]) {
      writeJson(paths.composed, composed);
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
      expect(
        JSON.parse(readFileSync(paths.out, 'utf8')).verdict.bodyTrim,
      ).toEqual({
        sections: 0,
        deferralList: false,
        fold: false,
        truncated: false,
      });
      rmSync(paths.out, { force: true });
    }
  });

  it('reads an absent or null deferredCount as zero — a pre-posture composed file must still save', () => {
    // Null rides the same absence semantics compose-review's own toCount
    // boundary gives this field's siblings.
    // null は、compose-review 自身の toCount が関連フィールドに適用するのと同じ欠落時の扱いに従う。
    const paths = fixture();
    const { deferredCount: _absent, ...prePosture } = verdict;
    for (const composed of [prePosture, { ...verdict, deferredCount: null }]) {
      writeJson(paths.composed, composed);
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      });
      expect(
        JSON.parse(readFileSync(paths.out, 'utf8')).verdict.deferredCount,
      ).toBe(0);
    }
  });

  // 【補足】approachSignal（ラウンドを重ねても差分が収束しないことを示すシグナル）の round / src0 /
  // srcDiffLines は正の値のはず。0 は不正として拒否する（growth の割り算の分母にもなるため）。
  it.each(['round', 'src0', 'srcDiffLines'] as const)(
    'refuses a zero-valued approachSignal.%s',
    (key) => {
      const paths = fixture();
      writeJson(paths.composed, {
        ...verdict,
        approachSignal: { ...verdict.approachSignal, [key]: 0 },
      });

      expect(() =>
        saveReviewArtifact({
          ...paths,
          target: 'local',
          effort: 'medium',
        }),
      ).toThrow(new RegExp(`approachSignal\\.${key}`));
      expect(existsSync(paths.out)).toBe(false);
    },
  );

  it.each([
    ['a negative round', { round: -1 }],
    ['a fractional round', { round: 1.5 }],
    ['a non-numeric round', { round: 'six' }],
    ['a negative growth', { growth: -1 }],
    ['a non-numeric growth', { growth: 'big' }],
    ['a non-boolean nonConverged', { nonConverged: 'yes' }],
  ] as Array<[string, Record<string, unknown>]>)(
    'refuses a present approachSignal carrying %s',
    (_label, bad) => {
      // Same discipline as deferredCount: the absent-means-null default
      // must not swallow a PRESENT malformed value into the durable artifact.
      // deferredCount と同様、欠落時に null を補う規則で、存在する不正な値まで永続記録に通さない。
      const paths = fixture();
      writeJson(paths.composed, {
        ...verdict,
        approachSignal: { ...verdict.approachSignal, ...bad },
      });

      expect(() =>
        saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
      ).toThrow(/approachSignal/);
      expect(existsSync(paths.out)).toBe(false);
    },
  );

  // 【補足】approachSignal がオブジェクトでない（文字列など）なら拒否する。
  it('refuses a present approachSignal that is not an object', () => {
    const paths = fixture();
    writeJson(paths.composed, { ...verdict, approachSignal: 'junk' });

    expect(() =>
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' }),
    ).toThrow(/approachSignal/);
    expect(existsSync(paths.out)).toBe(false);
  });

  it('reads an absent or null approachSignal as null — a pre-signal composed file must still save', () => {
    // Null rides the same absence semantics as the sibling deferredCount:
    // a presence-required read would refuse every composed file written
    // before this field existed.
    // null の扱いは関連フィールド deferredCount と同じ。
    // 必須として読むと導入前の生成ファイルをすべて拒否してしまう。
    const paths = fixture();
    const { approachSignal: _absent, ...preSignal } = verdict;
    for (const composed of [preSignal, { ...verdict, approachSignal: null }]) {
      writeJson(paths.composed, composed);
      saveReviewArtifact({ ...paths, target: 'local', effort: 'medium' });
      expect(
        JSON.parse(readFileSync(paths.out, 'utf8')).verdict.approachSignal,
      ).toBeNull();
      rmSync(paths.out, { force: true });
    }
  });

  // 【補足】出力先が入力ファイルそのものなら拒否し、入力の内容が変わっていないことを確認する。
  // 読み込む前に入力を上書きして壊す事故を防ぐ。
  it.each(['findings', 'composed', 'report'] as const)(
    'refuses to overwrite the %s input',
    (input) => {
      const paths = fixture();
      const inputPath = join(
        root,
        '.qwen/reviews',
        input === 'report' ? 'review.md' : `${input}.json`,
      );
      if (input !== 'report') {
        writeFileSync(inputPath, readFileSync(paths[input], 'utf8'));
      }
      const original = readFileSync(inputPath, 'utf8');

      expect(() =>
        saveReviewArtifact({
          ...paths,
          [input]: inputPath,
          out: inputPath,
          target: 'local',
          effort: 'medium',
        }),
      ).toThrow(/must not overwrite/);
      expect(readFileSync(inputPath, 'utf8')).toBe(original);
    },
  );

  // Issue #12578: realpathSync never resolves hard links — two names of one
  // inode are different path strings, so a string-identity guard admits the
  // alias and the write goes through to the input. The three labels in the
  // guard loop (findings, composed, report) share one isSameFile call shape,
  // so a witness on the findings input pins dev/ino sight for all three.
  // Since #12568, isSameFile stats with { bigint: true }, so 64-bit ids
  // above 2^53 arrive exact; the only skip left is an unusable inode, the
  // same narrow gate the findings.test.ts / repo-context.test.ts witnesses
  // use.
  //
  // 日本語
  // Issue #12578: realpathSync はハードリンクを解決しない。同じ inode を指す 2 つの名前は別のパス文字列
  // なので、文字列の一致で判定するガードは別名を素通しし、入力ファイルに書き込んでしまう。ガードの
  // ループで扱う 3 つの入力（findings、composed、report）は同じ isSameFile 呼び出しを共有するため、
  // findings 入力で dev/ino（デバイス番号と inode 番号）を見ていることを確かめれば 3 つとも保証できる。
  // #12568 以降の isSameFile は { bigint: true } で stat するので、2^53 を超える 64 ビット ID も正確に
  // 扱える。残るスキップ条件は inode が使えない場合だけで、findings.test.ts / repo-context.test.ts の
  // 同種テストと同じ狭い条件にしている。
  // 【補足】ctx.skip() は実行時にテストをスキップ扱いにする vitest の機能（成功と区別して表示される）。
  it('refuses to overwrite the findings input when the output is hardlinked to it (#12578)', (ctx) => {
    const paths = fixture();
    const alias = join(root, '.qwen/reviews', 'out-findings-alias');
    linkSync(paths.findings, alias);
    const inode = statSync(paths.findings).ino;
    if (inode <= 0) {
      ctx.skip();
      return;
    }
    const original = readFileSync(paths.findings, 'utf8');
    expect(() =>
      saveReviewArtifact({
        ...paths,
        out: alias,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/must not overwrite the findings input/);
    expect(readFileSync(paths.findings, 'utf8')).toBe(original);
  });

  it('refuses an absent output spelled through a symlink onto an absent input', () => {
    // The hardened absent-side semantics: neither file is on disk yet, but
    // the output is spelled through a symlinked directory component, so its
    // canonical identity is the findings input's. A revert to the old local
    // sameFile — false whenever a side is absent — passes green and lets
    // saveReviewArtifact overwrite an input it is about to read.
    // 不在側の扱いを強化した仕様の確認。どちらのファイルもまだディスクにないが、出力パスは
    // シンボリックリンクのディレクトリを経由して綴られているので、正規化した実体は findings 入力と同じ。
    // 「片方が存在しなければ常に false」という旧来のローカル sameFile に戻すと、同一判定が素通り
    // （passes green）になり、saveReviewArtifact がこれから読む入力を上書きできてしまう
    // （このテストはその退行を検出する）。
    const paths = fixture();
    symlinkSync(join(root, '.qwen/tmp'), join(root, '.qwen/reviews/link'));
    const absentInput = join(root, '.qwen/tmp/next.json');
    const out = join(root, '.qwen/reviews/link/next.json');

    expect(() =>
      saveReviewArtifact({
        ...paths,
        findings: absentInput,
        out,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/must not overwrite/);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(absentInput)).toBe(false);
  });

  // 【補足】macOS 既定のように大文字小文字を区別しないファイルシステムでは REVIEW.MD と review.md は
  // 同じファイル。この別名経由でもレポートを上書きしないこと（区別する FS ではスキップ）。
  it.skipIf(!caseInsensitiveFs)(
    'refuses a case-insensitive output alias of the Markdown report',
    () => {
      const paths = fixture();
      const alias = join(root, '.qwen/reviews/REVIEW.MD');
      expect(existsSync(alias)).toBe(true);
      const original = readFileSync(paths.report, 'utf8');

      expect(() =>
        saveReviewArtifact({
          ...paths,
          out: alias,
          target: 'local',
          effort: 'medium',
        }),
      ).toThrow(/must not overwrite/);
      expect(readFileSync(paths.report, 'utf8')).toBe(original);
    },
  );

  // 【補足】成果物は markdownReportPath でレポートを参照するため、レポートも永続領域
  // （.qwen/reviews）になければならない。.qwen/tmp のレポートは後で消えて参照切れになる。
  it('requires the Markdown report to be durable under .qwen/reviews', () => {
    const paths = fixture();
    const temporaryReport = join(root, '.qwen/tmp/review.md');
    writeFileSync(temporaryReport, '# Temporary\n');

    expect(() =>
      saveReviewArtifact({
        ...paths,
        report: temporaryReport,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/Markdown report must be a file under/);
    expect(existsSync(paths.out)).toBe(false);
  });

  // 【補足】レポートが存在しない、またはディレクトリである場合に、原因が分かるメッセージで拒否すること。
  it('requires the Markdown report to exist before creating output', () => {
    const paths = fixture();
    rmSync(paths.report);

    expect(() =>
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/Could not read the Markdown report/);
    expect(existsSync(paths.out)).toBe(false);
  });

  it('names a directory Markdown report as not a file instead of unreadable', () => {
    const paths = fixture();
    rmSync(paths.report);
    mkdirSync(paths.report);

    expect(() =>
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'medium',
      }),
    ).toThrow(/Markdown report is not a file/);
    expect(existsSync(paths.out)).toBe(false);
  });

  // 【補足】low エフォートのレビューは成果物の保存対象外（拒否される）。
  it('refuses a low-effort artifact', () => {
    const paths = fixture();

    expect(() =>
      saveReviewArtifact({
        ...paths,
        target: 'local',
        effort: 'low',
      }),
    ).toThrow(/does not support low-effort reviews/);
    expect(existsSync(paths.out)).toBe(false);
  });

  it('resolves relative paths against the explicit workspace root, not cwd', () => {
    // The form the skill's Step 8 block uses. --workspace-root points at the
    // temp root while cwd stays the package directory, so the two roots
    // differ and the resolution direction is observable.
    // スキルの手順8が使う形式。
    // --workspace-root は一時ルートを指し、カレントディレクトリはパッケージに残す。
    // 両者を異なる場所にして、どちらを基準に解決したかを確認する。
    fixture();

    const saved = saveReviewArtifact({
      findings: '.qwen/tmp/findings.json',
      composed: '.qwen/tmp/composed.json',
      report: '.qwen/reviews/review.md',
      out: '.qwen/reviews/review.json',
      target: 'pr-123',
      effort: 'high',
      workspaceRoot: root,
    });

    expect(saved.path).toBe(join(root, '.qwen/reviews/review.json'));
    // Canonical root-relative locator. record_artifact now prefers the
    // absolute `path` as input and stores this form itself.
    // 正規化したワークスペースルートからの相対位置。
    // 現在の record_artifact は絶対パスの path を入力として優先し、この形式にして自分で保存する。
    expect(saved.workspacePath).toBe('.qwen/reviews/review.json');
    expect(JSON.parse(readFileSync(saved.path, 'utf8'))).toMatchObject({
      schemaVersion: 1,
      target: 'pr-123',
      markdownReportPath: '.qwen/reviews/review.md',
    });
  });

  it('resolves against cwd and never QWEN_CODE_PROJECT_DIR', () => {
    // The default path, with the trap armed. No `workspaceRoot` is passed —
    // an embedder that omits it must land on cwd — while the env var points
    // at a decoy the removed preference would have taken: the variable names
    // the session-storage directory under the runtime base, never the main
    // checkout, and six of six measured CI reviews fumbled on it (DESIGN.md —
    // The artifact root that pointed at qwen-home). Re-introducing
    // `explicit ?? env ?? cwd` fails this test: resolution lands on the
    // decoy, not on cwd.
    // workspaceRoot を省略する埋め込み側では cwd を使う必要がある。
    // 環境変数は、廃止した優先順位なら選ばれたはずの別の場所を指している。
    // この値は実行基盤のセッション保存先でありメインチェックアウトを指さず、実測した CI レビュー6件すべてがつまずいた。
    // 設計資料の qwen-home を指した成果物ルートの項参照。
    // 明示値、環境変数、cwd の順を復活させると別の場所を選ぶので、このテストが失敗する。
    const decoy = mkdtempSync(join(tmpdir(), 'review-artifact-decoy-'));
    const savedCwd = process.cwd();
    const previous = process.env['QWEN_CODE_PROJECT_DIR'];
    process.env['QWEN_CODE_PROJECT_DIR'] = decoy;
    try {
      fixture();
      process.chdir(root);
      const saved = saveReviewArtifact({
        findings: '.qwen/tmp/findings.json',
        composed: '.qwen/tmp/composed.json',
        report: '.qwen/reviews/review.md',
        out: '.qwen/reviews/review.json',
        target: 'pr-123',
        effort: 'high',
      });

      expect(saved.path).toBe(join(root, '.qwen/reviews/review.json'));
      expect(saved.workspacePath).toBe('.qwen/reviews/review.json');
      expect(existsSync(join(decoy, '.qwen/reviews/review.json'))).toBe(false);
    } finally {
      process.chdir(savedCwd);
      if (previous === undefined) {
        delete process.env['QWEN_CODE_PROJECT_DIR'];
      } else {
        process.env['QWEN_CODE_PROJECT_DIR'] = previous;
      }
      rmSync(decoy, { recursive: true, force: true });
    }
  });
});

describe('the CLI option contract', () => {
  // Every test above builds its args by hand — the same shape that let a
  // flag-name bug into `test-plan`: yargs camel-cases the flag, a field named
  // for the flag read `undefined` on every real invocation, and the suite
  // stayed green because nothing went through yargs. `--workspace-root` is
  // this command's only multi-word flag AND its trust anchor (it roots the
  // containment checks), so this test does not assert the parsed shape and
  // stop — it feeds the yargs-parsed object straight into saveReviewArtifact
  // and asserts on a write only reachable when the root actually arrived
  // from the flag: cwd stays the package directory, where none of the
  // fixture inputs exist.
  // 上のテストは手作りの引数を使い、test-plan で起きた yargs のキャメルケース変換のすれ違いを検出できない。
  // --workspace-root はこのコマンド唯一の複数語のフラグで、パス範囲の検査の基準にもなる。
  // パースしたオブジェクトを直接 saveReviewArtifact に渡し、フラグ由来のルートが届かなければ実行できない書き込みを検証する。
  // cwd はフィクスチャ入力が一切ないパッケージディレクトリのまま。
  // 【補足】yargs の builder でコマンドライン引数を実際にパースし、その結果をそのまま
  // saveReviewArtifact に渡す。`as unknown as Parameters<...>[0]` は型を強制的に合わせる二段キャスト
  // （Java のキャストと違い実行時チェックはない）。cwd には入力ファイルがないので、ルートが
  // --workspace-root から届いたときだけ保存が成功する。
  it('parses --workspace-root into the field saveReviewArtifact actually reads', () => {
    fixture();

    const parsed = (saveArtifactCommand.builder as (y: Argv) => Argv)(
      yargs([]),
    ).parseSync([
      '--findings',
      '.qwen/tmp/findings.json',
      '--composed',
      '.qwen/tmp/composed.json',
      '--report',
      '.qwen/reviews/review.md',
      '--target',
      'pr-123',
      '--effort',
      'high',
      '--out',
      '.qwen/reviews/review.json',
      '--workspace-root',
      root,
    ]) as unknown as Parameters<typeof saveReviewArtifact>[0];

    const saved = saveReviewArtifact(parsed);
    expect(saved.path).toBe(join(root, '.qwen/reviews/review.json'));
    expect(saved.workspacePath).toBe('.qwen/reviews/review.json');
  });
});

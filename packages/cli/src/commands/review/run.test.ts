/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `review run` is a contract around the headless review: build the right
// /review invocation, republish the verdict compose-review wrote (never the
// model's prose), and map outcomes onto exit codes a CI gate can trust. The
// child CLI itself is tested elsewhere; these tests pin the contract — prompt
// assembly, artifact discovery (this run's verdict, not a stale one), the
// completed/failed/blocking exit split, and the spawn wiring.
//
// 日本語
// `review run` はヘッドレス（画面なし）レビューを包む「契約」である: 正しい /review 呼び出しを組み立て、
// compose-review が書いた判定（モデルの文章ではない）を再公開し、結果を CI ゲートが信頼できる終了コードに
// 対応付ける。子プロセスの CLI 自体は別の場所でテストしている。ここで固定するのは契約——プロンプトの
// 組み立て、成果物の発見（古いものではなく今回の実行の判定）、完了/失敗/ブロックの終了コードの分け方、
// 子プロセス起動（spawn）の配線——である。
// 【補足】このファイルの役割: run.ts（`qwen review run` コマンド、runCommand）のテスト。CI から
// `qwen review run <PR番号>` を実行すると、子プロセスとして qwen CLI を起動して `/review` を実行させ、
// `.qwen/tmp` に書かれた composed JSON（判定）を拾って終了コード（0=完了, 1=判定なし/失敗, 3=ブロック）に
// 変換する。期限（deadline）関連は lib/deadline.ts、成果物の削除は cleanup.ts と連携する。

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type MockInstance,
} from 'vitest';
import { EventEmitter } from 'node:events';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yargs from 'yargs';
import {
  captureDeadline,
  COMPOSE_FLOOR_ENV,
  DEADLINE_ENV,
  DEFAULT_ROUND_SECONDS,
  RESERVE_ENV,
  resolveReviewDeadline,
  reverseAuditBudgetExhausted,
} from './lib/deadline.js';

// 【補足】node:child_process の spawn / execFileSync をモックに差し替え、本物の子プロセスを起動せずに
// 「どんな引数・環境変数で起動したか」を検証し、FakeChild で終了イベントを擬似的に発生させる。
// vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作るための仕組み（vi.mock は巻き上げられる
// ため、普通の const は参照できない）。`default` にも同じモックを入れるのは、default import 経由の利用にも
// 効かせるため。
const spawnMock = vi.hoisted(() => vi.fn());
const execFileSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: { ...actual, spawn: spawnMock, execFileSync: execFileSyncMock },
    spawn: spawnMock,
    execFileSync: execFileSyncMock,
  };
});

// 【補足】モックを登録した後で対象モジュールを動的 import（トップレベル await）する。こうすると run.js が
// 読み込む child_process が確実にモック版になる。
const {
  buildReviewPrompt,
  newestArtifactSince,
  exitCodeFor,
  killProcessGroup,
  runCommand,
  classifyRunTarget,
  composedPatternFor,
  reportPatternFor,
} = await import('./run.js');
const { REVIEW_TMP_DIR, REVIEWS_DIR } = await import('./lib/paths.js');
// The real cleanup, not a mock: the regression test below must prove the parent
// captures the verdict before Step 9's actual sweep deletes it.
//
// 日本語
// 本物のクリーンアップでモックではない: 下の回帰テストは、Step 9 の実際の一掃処理が判定を削除する前に、
// 親プロセスがそれを確保していることを証明しなければならない。
const { runCleanup } = await import('./cleanup.js');

// 【補足】buildReviewPrompt は子 CLI に渡す `/review ...` プロンプト文字列を組み立てる。引数の順序と、
// ターゲット文字列に余計なトークン（フラグ等）を混入させないための検証をテストする。
describe('buildReviewPrompt', () => {
  it('reviews the local tree when no target is given', () => {
    expect(buildReviewPrompt({})).toBe('/review');
  });

  it('threads target, effort, and --comment through verbatim', () => {
    expect(
      buildReviewPrompt({ target: '7724', effort: 'high', comment: true }),
    ).toBe('/review 7724 --effort high --comment');
  });

  it('omits what was not asked for', () => {
    expect(buildReviewPrompt({ effort: 'medium' })).toBe(
      '/review --effort medium',
    );
  });

  it('combines --resume with every other flag, in order', () => {
    // The CI retry's documented shape is `--comment --resume`; without a
    // combination case, an `if` → `else if` slip that binds the resume push
    // to the comment branch ships green and silently drops the flag —
    // re-running from scratch, the exact waste this series exists to stop.
    //
    // 日本語
    // CI の再試行の文書化された形は `--comment --resume`。組み合わせのテストがないと、resume の追加を
    // comment 分岐に結びつけてしまう `if` → `else if` のうっかりミスが緑のまま出荷され、フラグが黙って
    // 落ちる——最初からやり直すことになり、まさにこの一連の変更が止めようとしている無駄になる。
    expect(
      buildReviewPrompt({
        target: '7724',
        effort: 'low',
        comment: true,
        resume: true,
      }),
    ).toBe('/review 7724 --effort low --comment --resume');
  });

  it('threads --resume through, after the other flags', () => {
    expect(buildReviewPrompt({ target: '7724', resume: true })).toBe(
      '/review 7724 --resume',
    );
    expect(buildReviewPrompt({ target: '7724', resume: false })).toBe(
      '/review 7724',
    );
  });

  it('rejects a target that would re-tokenize into extra args', () => {
    // `123 --comment` would split into a target plus a flag the child
    // honours, silently authorising a post the run never asked for.
    //
    // 日本語
    // `123 --comment` は、ターゲットと子プロセスが従うフラグに分割されてしまい、この実行が頼んでもいない
    // 投稿を黙って許可することになる。
    expect(() => buildReviewPrompt({ target: '123 --comment' })).toThrow(
      /Invalid review target/,
    );
    expect(() => buildReviewPrompt({ target: '--comment' })).toThrow(
      /Invalid review target/,
    );
  });

  it('rejects a separators-only or empty target', () => {
    // `/` names no file: it survives basename extraction as the empty
    // string, pinning the unmatchable `qwen-review--composed.json` — a whole
    // child review burned before the parent reports "no composed verdict".
    //
    // 日本語
    // `/` はファイルを指さない: basename の抽出を通ると空文字列になり、決して一致しない
    // `qwen-review--composed.json` に固定されてしまう——子のレビューを丸ごと 1 回分浪費した後で、親が
    // 「composed の判定がない」と報告することになる。
    for (const target of ['/', '//', '\\']) {
      expect(() => buildReviewPrompt({ target })).toThrow(
        /Invalid review target/,
      );
    }
    // An empty target is a target the caller named and got wrong (an unset
    // `"$TARGET"`); read as "no target given" it silently becomes a full
    // local review at the 120-minute default, not an error.
    //
    // 日本語
    // 空のターゲットは、呼び出し側が指定しようとして間違えたもの（未設定の `"$TARGET"`）。「ターゲット指定
    // なし」と読むと、エラーにならず 120 分既定のローカル全体レビューに黙って化けてしまう。
    for (const target of ['', '   ']) {
      expect(() => buildReviewPrompt({ target })).toThrow(
        /Invalid review target/,
      );
    }
  });

  it('keeps accepting separator-bearing paths — the guard is not over-broad', () => {
    // The rejection cases alone leave over-rejection mutants green: dropping
    // the `$` from `/^[\\/]+$/` kills every absolute path, dropping the `^`
    // kills every tab-completed trailing slash. Both shapes are valid
    // targets and reach the child unchanged.
    //
    // 日本語
    // 拒否ケースだけでは「拒否しすぎ」のミュータントが緑のまま残る: `/^[\\/]+$/` から `$` を落とすと絶対パスが
    // すべて拒否され、`^` を落とすとタブ補完で付いた末尾スラッシュがすべて拒否される。どちらの形も正当な
    // ターゲットであり、そのまま子に届くこと。
    expect(buildReviewPrompt({ target: '/repo/src/foo.ts' })).toBe(
      '/review /repo/src/foo.ts',
    );
    expect(buildReviewPrompt({ target: 'src/' })).toBe('/review src/');
  });

  it('rejects a target carrying quote characters', () => {
    // tokenizeArgs strips quotes, so `src/it's-a-file.ts` would re-tokenize
    // to `src/its-a-file.ts` — silently re-targeting a file never named.
    //
    // 日本語
    // tokenizeArgs は引用符を取り除くので、`src/it's-a-file.ts` は `src/its-a-file.ts` に再分割されてしまう——
    // 指定してもいないファイルに黙ってターゲットが変わる。
    expect(() => buildReviewPrompt({ target: "src/it's-a-file.ts" })).toThrow(
      /Invalid review target/,
    );
    expect(() => buildReviewPrompt({ target: 'src/"quoted".ts' })).toThrow(
      /Invalid review target/,
    );
  });
});

// 【補足】newestArtifactSince(dir, pattern, since) は、ディレクトリ内でパターンに一致し、かつ実行開始時刻
// 以降に更新された最新のファイル（パスと mtime）を返す。前回の実行の古い判定を拾わないための関数。
describe('newestArtifactSince', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-artifacts-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function file(name: string, mtimeMs: number): string {
    const path = join(dir, name);
    writeFileSync(path, '{}', 'utf8');
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
    return path;
  }

  it('ignores artifacts older than the run', () => {
    // A stale composed JSON is the LAST review's verdict — republishing it
    // would report an outcome this run never produced.
    //
    // 日本語
    // 古い composed JSON は「前回の」レビューの判定——それを再公開すると、この実行が出していない結果を
    // 報告してしまう。
    const start = Date.now();
    file('qwen-review-local-composed.json', start - 60_000);

    expect(
      newestArtifactSince(dir, /^qwen-review-.*composed\.json$/, start),
    ).toBeNull();
  });

  it('returns the newest matching artifact from this run, mtime attached', () => {
    const start = Date.now() - 10_000;
    file('qwen-review-local-composed.json', start + 1_000);
    const newer = file('qwen-review-pr-9-composed.json', start + 5_000);
    file('unrelated.json', start + 9_000);

    const best = newestArtifactSince(
      dir,
      /^qwen-review-.*composed\.json$/,
      start,
    );
    expect(best?.path).toBe(newer);
    // The mtime rides along so the capture poll never re-stats the path —
    // a second stat races the child's Step 9 sweep.
    //
    // 日本語
    // mtime も一緒に返すので、取得のポーリングがパスを再度 stat することはない——2 回目の stat は子プロセスの
    // Step 9 の一掃処理と競合する（その間にファイルが消えうる）。
    expect(Math.abs((best?.mtime ?? 0) - (start + 5_000))).toBeLessThan(1_000);
  });

  it('returns null when the directory does not exist', () => {
    expect(
      newestArtifactSince(join(dir, 'absent'), /composed/, Date.now()),
    ).toBeNull();
  });
});

// 【補足】ターゲット（PR 番号 / ファイル / ローカル）ごとに、子が書く成果物のファイル名を正確に特定する
// パターンのテスト。並行実行時に他の実行の判定を拾わないために必要。
describe('target-pinned artifact patterns', () => {
  it('classifies exactly as the child parser does — no second classifier', () => {
    // The child names its artifacts after parse-args' verdict; a narrower
    // local regex pinned patterns the child never writes and reported a
    // completed (and posted) review as "no verdict was produced".
    //
    // 日本語
    // 子は parse-args の判定結果にちなんで成果物に名前を付ける。より狭いローカルの正規表現を使うと、子が
    // 決して書かないパターンに固定してしまい、完了した（しかも投稿済みの）レビューを「判定が出なかった」と
    // 報告していた。だから分類は子のパーサーと完全に同じでなければならない。
    expect(classifyRunTarget('9014')).toEqual({ kind: 'pr', number: '9014' });
    expect(classifyRunTarget('https://github.com/o/r/pull/9014')).toEqual({
      kind: 'pr',
      number: '9014',
    });
    // GitHub's Files-changed tab hands out /pull/<n>/files URLs:
    // GitHub の「Files changed」タブは /pull/<n>/files 形式の URL を渡してくる:
    expect(classifyRunTarget('https://github.com/o/r/pull/9014/files')).toEqual(
      { kind: 'pr', number: '9014' },
    );
    // The parser normalizes pure integers via Number(), and the child writes
    // `pr-42-…`, so the pin must be '42', never '0042':
    //
    // 日本語
    // パーサーは純粋な整数を Number() で正規化し、子は `pr-42-…` と書くので、固定値は '0042' ではなく '42':
    expect(classifyRunTarget('0042')).toEqual({ kind: 'pr', number: '42' });
    // The scheme and path are case-insensitive to the parser:
    // パーサーにとってスキームとパスは大文字小文字を区別しない:
    expect(classifyRunTarget('HTTPS://github.com/o/r/PULL/9014')).toEqual({
      kind: 'pr',
      number: '9014',
    });
    // A path that merely contains /pull/<n> is a FILE target to the parser,
    // and the file identity is the skill's `{target}` token: the
    // repo-relative path put through the CLI's own `safeTarget`
    // normalization, NOT the basename. (This suite mocks child_process, so
    // the git-backed canonicalisation falls back to the token as typed —
    // the canonical-spelling equivalence is pinned in
    // `run-classify.integration.test.ts`, which uses real git.)
    //
    // 日本語
    // /pull/<n> を含むだけのパスは、パーサーにとっては FILE ターゲットであり、ファイルの識別子はスキルの
    // `{target}` トークン: リポジトリ相対パスを CLI 自身の `safeTarget` 正規化に通したもので、basename では
    // ない。（このスイートは child_process をモックしているので、git を使った正規化はトークンを入力どおりに
    // 使う形にフォールバックする——正規の綴りとの同等性は本物の git を使う `run-classify.integration.test.ts`
    // で固定している。）
    expect(classifyRunTarget('docs/pull/42')).toEqual({
      kind: 'file',
      base: 'docs_pull_42',
    });
    expect(classifyRunTarget('src/foo.ts')).toEqual({
      kind: 'file',
      base: 'src_foo.ts',
    });
    // Root-level targets are unchanged — which is why the drift went
    // unnoticed: every fixture used one.
    //
    // 日本語
    // ルート直下のターゲットは変わらない——ずれが気づかれなかったのはそのためで、どのフィクスチャもルート直下を使っていた。
    expect(classifyRunTarget('foo.ts')).toEqual({
      kind: 'file',
      base: 'foo.ts',
    });
    // A tab-completed trailing separator must not produce an empty basename
    // (an empty base pins `qwen-review--composed.json`, which no child
    // artifact can carry — every such run would report "no verdict").
    //
    // 日本語
    // タブ補完で付いた末尾の区切り文字で basename が空になってはならない（空の base は
    // `qwen-review--composed.json` に固定され、子の成果物がその名前を持つことはない——そうした実行はすべて
    // 「判定なし」と報告することになる）。
    expect(classifyRunTarget('src/')).toEqual({ kind: 'file', base: 'src' });
    expect(classifyRunTarget(undefined)).toEqual({ kind: 'local' });
  });

  it('pins each target class to its exact composed filename', () => {
    // Two concurrent `review run`s share `.qwen/tmp`; the generic
    // newest-composed scan republished the OTHER run's verdict on two of
    // three live parallel reviews. Exact names, not shape heuristics.
    //
    // 日本語
    // 並行する 2 つの `review run` は `.qwen/tmp` を共有する。汎用的な「最新の composed」探索は、実際に並行
    // 実行した 3 件のレビューのうち 2 件で「もう一方の」実行の判定を再公開した。形の推測ではなく正確な名前で
    // 特定する。
    const pr = composedPatternFor({ kind: 'pr', number: '9014' });
    expect(pr.test('qwen-review-pr-9014-composed.json')).toBe(true);
    expect(pr.test('qwen-review-pr-9013-composed.json')).toBe(false);
    expect(pr.test('qwen-review-local-composed.json')).toBe(false);

    const local = composedPatternFor({ kind: 'local' });
    expect(local.test('qwen-review-local-composed.json')).toBe(true);
    expect(local.test('qwen-review-pr-9013-composed.json')).toBe(false);
    // A concurrent FILE run's artifact is not the local run's either:
    // 並行する FILE 実行の成果物も、ローカル実行のものではない:
    expect(local.test('qwen-review-b.ts-composed.json')).toBe(false);

    const file = composedPatternFor({ kind: 'file', base: 'b.ts' });
    expect(file.test('qwen-review-b.ts-composed.json')).toBe(true);
    expect(file.test('qwen-review-local-composed.json')).toBe(false);
    // The dot is a literal, not a wildcard:
    // ドットは正規表現のワイルドカードではなくリテラル（エスケープされている）:
    expect(file.test('qwen-review-bxts-composed.json')).toBe(false);
  });

  it('a pr-<digits>-named FILE target is not confused with a PR run', () => {
    // A name-shape pin broke both directions here: the `(?!pr-\d+-)`
    // lookahead rejected this file run's OWN artifact, and the PR branch's
    // `.*` wildcard claimed it for `review run 42`.
    //
    // 日本語
    // 名前の形で固定する方式はここで両方向に壊れた: `(?!pr-\d+-)` の先読みはこのファイル実行「自身の」成果物を
    // 拒否し、PR 分岐の `.*` ワイルドカードはそれを `review run 42` のものとして奪っていた。
    const file = composedPatternFor({ kind: 'file', base: 'pr-42-notes.ts' });
    expect(file.test('qwen-review-pr-42-notes.ts-composed.json')).toBe(true);

    const pr = composedPatternFor({ kind: 'pr', number: '42' });
    expect(pr.test('qwen-review-pr-42-notes.ts-composed.json')).toBe(false);
    expect(pr.test('qwen-review-pr-42-composed.json')).toBe(true);
  });

  // 【補足】保存された Markdown レポート（`.qwen/reviews/<日時>-<ターゲット>.md`）も、命名規則が許す範囲で
  // ターゲットに固定する。ローカル実行は review.md、PR は pr-<番号>.md で終わる名前。
  it('pins the saved report as far as its naming allows', () => {
    const pr = reportPatternFor({ kind: 'pr', number: '9014' });
    expect(pr.test('2026-08-13-071500-pr-9014.md')).toBe(true);
    expect(pr.test('2026-08-13-162336-pr-9013.md')).toBe(false);
    const local = reportPatternFor({ kind: 'local' });
    expect(local.test('review.md')).toBe(true);
    expect(local.test('2026-08-13-1622-pr-9045.md')).toBe(false);

    // File reports carry the target token in the report stem's trailing
    // slot — Step 8 names them from the capture's `target` field now, the
    // same derivation this pattern builds from.
    //
    // 日本語
    // ファイルレポートは、レポート名の末尾部分にターゲットのトークンを持つ——Step 8 は現在、取得結果の
    // `target` フィールドから名前を付けており、このパターンが作られるのと同じ導出になっている。
    const file = reportPatternFor({ kind: 'file', base: 'foo.ts' });
    expect(file.test('2026-08-13-101010-foo.ts.md')).toBe(true);
    expect(file.test('2026-08-13-101010-bar.ts.md')).toBe(false);
    // A subdirectory target: the pin and the instructed name must agree PAST
    // the repo root — exactly where the pre-PR basename convention lost the
    // Report: line for every file review of a nested path.
    //
    // 日本語
    // サブディレクトリのターゲット: 固定値と指示された名前は、リポジトリルートより「先」まで一致しなければ
    // ならない——PR 以前の basename 方式が、入れ子パスのファイルレビューすべてで Report: 行を失っていたのは
    // まさにそこだった。
    const nested = reportPatternFor({ kind: 'file', base: 'src_foo.ts' });
    expect(nested.test('2026-08-22-120000-src_foo.ts.md')).toBe(true);
    expect(nested.test('2026-08-22-120000-foo.ts.md')).toBe(false);
    // A file literally named `pr-1234.md` claims its OWN report — the shape
    // the local branch's PR exclusion would self-reject (`.md` not doubled).
    //
    // 日本語
    // 文字どおり `pr-1234.md` という名前のファイルも「自分の」レポートを取得できる——ローカル分岐の PR 除外が
    // 自分自身を拒否してしまう形（`.md` は二重にならない）。
    const prNamed = reportPatternFor({ kind: 'file', base: 'pr-1234.md' });
    expect(prNamed.test('2026-08-13-101010-pr-1234.md')).toBe(true);
  });
});

describe('a decided stop counts as completed', () => {
  it('exits 0 when the capture said there was nothing to review', () => {
    // `compose-review` runs only in Step 6; both stops fire in Step 1, so no
    // composed verdict exists. Polling for the verdict alone reported
    // "Review did not complete" over a round whose own output was decided.
    //
    // 日本語
    // `compose-review` が実行されるのは Step 6 だけで、2 種類の停止はどちらも Step 1 で発生するので、
    // composed の判定は存在しない。判定だけをポーリングしていると、自身の出力が確定しているラウンドに対して
    // 「Review did not complete」と報告していた。
    // 【補足】exitCodeFor(完了したか, 判定イベント, --fail-on の値) が終了コードを返す。
    expect(exitCodeFor(true, null, 'none')).toBe(0);
  });
});

describe('exitCodeFor', () => {
  it('splits completed / no-verdict / blocking into 0 / 1 / 3', () => {
    expect(exitCodeFor(true, 'APPROVE', 'none')).toBe(0);
    expect(exitCodeFor(true, 'REQUEST_CHANGES', 'none')).toBe(0);
    expect(exitCodeFor(false, null, 'none')).toBe(1);
    expect(exitCodeFor(true, 'REQUEST_CHANGES', 'request-changes')).toBe(3);
    expect(exitCodeFor(true, 'COMMENT', 'request-changes')).toBe(0);
    // An incomplete run is 1 even under --fail-on: "the tool broke" must never
    // read as "the review blocked".
    //
    // 日本語
    // 未完了の実行は --fail-on 指定時でも 1: 「ツールが壊れた」を「レビューがブロックした」と読ませては
    // ならない。
    expect(exitCodeFor(false, 'REQUEST_CHANGES', 'request-changes')).toBe(1);
  });

  it('exits 0 on a decided stop round, whatever the ledger still holds', () => {
    // A stop completes with `event: null` and no synthesised verdict: the
    // ledger a stop renders is rewritten only by a cache-writing round, so a
    // blocker fixed and committed stays `open` there — an exit code keyed on
    // it was a failure no action cleared. The rendered list still names the
    // entries; the gate waits for a composed verdict.
    //
    // 日本語
    // 停止は `event: null` で完了し、判定を合成しない: 停止時に描画される台帳（ledger）はキャッシュを書く
    // ラウンドでしか書き換わらないので、修正してコミットしたブロッカーもそこでは `open` のまま残る——それを
    // キーにした終了コードは、どんな対応をしても解消しない失敗になっていた。描画される一覧は引き続き項目を
    // 示し、ゲートは composed の判定を待つ。
    expect(exitCodeFor(true, null, 'request-changes')).toBe(0);
    expect(exitCodeFor(true, null, 'none')).toBe(0);
    expect(exitCodeFor(false, null, 'request-changes')).toBe(1);
  });
});

// 【補足】killProcessGroup は子プロセスとその子孫をまとめて終了させる。POSIX では負の pid で
// プロセスグループ全体にシグナルを送り、Windows では taskkill /T でプロセスツリーを終了する。
// vi.spyOn(process, 'platform', 'get') で OS 判定を差し替えて両方の経路を検証する。
describe('killProcessGroup', () => {
  let processKill: MockInstance<typeof process.kill>;

  beforeEach(() => {
    processKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    execFileSyncMock.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('kills the POSIX process group with a negative pid', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    killProcessGroup(12345, 'SIGTERM');
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('kills the process tree via taskkill on Windows', () => {
    // A negative pid is not a process group on win32; the group kill must fall
    // back to a tree kill or the timeout/cancel termination silently no-ops.
    //
    // 日本語
    // win32 では負の pid はプロセスグループではない。グループ終了はツリー終了にフォールバックしなければ、
    // タイムアウト/キャンセル時の終了処理が黙って何もしないことになる。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    killProcessGroup(12345, 'SIGTERM');
    expect(execFileSyncMock).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '12345', '/T', '/F'],
      { stdio: 'ignore' },
    );
    expect(processKill).not.toHaveBeenCalled();
  });
});

// 【補足】runCommand.handler（CLI の入口）全体のテスト。spawn を FakeChild（EventEmitter で 'close' 等を
// 手動発火できる偽の子プロセス）に差し替え、標準出力/標準エラーへの書き込みは outs / errs 配列に記録する。
// 各テストは一時ディレクトリに chdir して実行し、終了後に元へ戻す。
describe('review run (handler)', () => {
  let dir: string;
  let cwd: string;
  let outs: string[];
  let errs: string[];
  let exitCode: number | undefined;
  let processKill: MockInstance<typeof process.kill>;

  class FakeChild extends EventEmitter {
    pid = 12345;
    stdout = Object.assign(new EventEmitter(), { resume: () => {} });
    stderr = Object.assign(new EventEmitter(), { resume: () => {} });
    kill = vi.fn();
  }

  beforeEach(() => {
    // Pin POSIX semantics for the whole suite (restored in afterEach): these
    // tests assert the process-group kill and POSIX paths, so pinning the
    // platform keeps them green on a Windows runner without pretending to cover
    // win32 — that path has its own test in killProcessGroup above.
    //
    // 日本語
    // スイート全体で POSIX の挙動に固定する（afterEach で復元）: これらのテストはプロセスグループの終了と
    // POSIX のパスを検証するので、プラットフォームを固定すれば Windows ランナーでも緑のままで、win32 を
    // カバーしているふりもしない——その経路は上の killProcessGroup に専用のテストがある。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    dir = mkdtempSync(join(tmpdir(), 'run-handler-'));
    cwd = process.cwd();
    process.chdir(dir);
    outs = [];
    errs = [];
    exitCode = process.exitCode as number | undefined;
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      outs.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errs.push(String(chunk));
      return true;
    });
    processKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    spawnMock.mockReset();
  });

  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
    vi.useRealTimers();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】既定の CLI 引数（JSON 出力、--fail-on none、120 分、yolo 承認モード）でハンドラを呼ぶヘルパー。
  // over で一部の引数だけ上書きできる。yargs を通さず、パース済みの引数オブジェクトを直接渡している。
  function runHandler(over: Record<string, unknown> = {}): Promise<void> {
    return (runCommand.handler as (a: unknown) => Promise<void>)({
      comment: false,
      json: true,
      'fail-on': 'none',
      'timeout-minutes': 120,
      'approval-mode': 'yolo',
      quiet: true,
      ...over,
    });
  }

  // 【補足】`--timeout-minutes` から子プロセスに渡す期限（DEADLINE_ENV）と予備時間（RESERVE_ENV: 最終の
  // まとめ処理のために残しておく秒数）の計算をテストする。フェイクタイマーで現在時刻を固定し、spawn に
  // 渡された env を検証する。親から期限を継承している場合は、短い方の残り時間が基準になる。
  describe('explicit run deadline', () => {
    const start = 1_700_000_000_000;

    afterEach(() => vi.unstubAllEnvs());

    it.each([
      // 【補足】表の各行 = [--timeout-minutes, 親から継承した期限（分、なしは undefined）, 子に渡す予備時間（秒）]。
      // 予備時間は実行時間に比例して増え、下限（1 分の実行でも 1200 秒）と上限（600 分でも 4800 秒）がある。
      // 継承した期限の方が短ければ（600 分指定でも親が残り 100 分なら）短い方を基準に計算する。
      // また親プロセス自身の process.env は書き換えない（子の env にだけ設定する）ことも確認する。
      [120, undefined, '2400'],
      [100, undefined, '2000'],
      [600, 100, '2000'],
      [1, undefined, '1200'],
      [600, undefined, '4800'],
    ] as const)(
      'scales the reserve for a %s minute run with inherited wall %s',
      async (minutes, inheritedMinutes, expectedReserve) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(RESERVE_ENV, undefined);
        vi.stubEnv(COMPOSE_FLOOR_ENV, undefined);
        vi.stubEnv(
          DEADLINE_ENV,
          inheritedMinutes === undefined
            ? undefined
            : String(start / 1000 + inheritedMinutes * 60),
        );
        const child = new FakeChild();
        spawnMock.mockReturnValue(child);

        const done = runHandler({ 'timeout-minutes': minutes });
        const env = spawnMock.mock.calls[0][2].env;
        child.emit('close', 0, null);
        await done;

        expect(env[RESERVE_ENV]).toBe(expectedReserve);
        expect(process.env[RESERVE_ENV]).toBeUndefined();
      },
    );

    // 【補足】2 時間の実行で 11 分経過した時点では、まだ逆監査（reverse audit）ラウンドを 1 回実行できる
    // 予算が残っている（reverseAuditBudgetExhausted が null = 使い切っていない）ことを確認する。
    it('keeps an audit round admissible after eleven minutes of an explicit two-hour run', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(start);
      vi.stubEnv(DEADLINE_ENV, undefined);
      vi.stubEnv(RESERVE_ENV, undefined);
      vi.stubEnv(COMPOSE_FLOOR_ENV, undefined);
      const child = new FakeChild();
      spawnMock.mockReturnValue(child);

      const done = runHandler({ 'timeout-minutes': 120 });
      const env = spawnMock.mock.calls[0][2].env;
      child.emit('close', 0, null);
      await done;

      expect(
        reverseAuditBudgetExhausted(
          env,
          DEFAULT_ROUND_SECONDS,
          start + 11 * 60_000,
        ),
      ).toBeNull();
    });

    // 【補足】親から有効な予備時間（0 も有効な値）を継承した場合は、それを上書きせずそのまま子に渡すこと。
    it.each(['0', ' 0 ', '1800'])(
      'preserves the inherited reserve %s',
      async (reserve) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(DEADLINE_ENV, undefined);
        vi.stubEnv(RESERVE_ENV, reserve);
        const child = new FakeChild();
        spawnMock.mockReturnValue(child);
        const done = runHandler({ 'timeout-minutes': 120 });
        const env = spawnMock.mock.calls[0][2].env;
        child.emit('close', 0, null);
        await done;

        expect(env[RESERVE_ENV]).toBe(reserve);
      },
    );

    // 【補足】継承した予備時間が不正（空、数値でない、無限大、負）なら、計算した既定値（120 分なら 2400 秒）
    // で置き換えること。親の process.env 側の値は変更しない。
    it.each(['', ' \t ', 'invalid', 'NaN', 'Infinity', '-1'])(
      'replaces the invalid inherited reserve %j',
      async (reserve) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(DEADLINE_ENV, undefined);
        vi.stubEnv(RESERVE_ENV, reserve);
        vi.stubEnv(COMPOSE_FLOOR_ENV, undefined);
        const child = new FakeChild();
        spawnMock.mockReturnValue(child);

        const done = runHandler({ 'timeout-minutes': 120 });
        const env = spawnMock.mock.calls[0][2].env;
        child.emit('close', 0, null);
        await done;

        expect(env[RESERVE_ENV]).toBe('2400');
        expect(process.env[RESERVE_ENV]).toBe(reserve);
        expect(
          reverseAuditBudgetExhausted(
            env,
            DEFAULT_ROUND_SECONDS,
            start + 11 * 60_000,
          ),
        ).toBeNull();
      },
    );

    it.each([
      {
        // 【補足】各ケース: 実行時間が「既定の予備時間 20 分 + 監査 1 ラウンド 30 分」= 50 分に満たないと、
        // spawn 前に標準エラーへ警告を出す（承認されるはずの判定でも監査がスキップされうる旨）。境界の 50 分
        // ちょうどでは警告しない。警告の判定は環境変数の上書きに依存しない既定値で行う。45 分の場合は、
        // ちょうど 45 分経過した瞬間に SIGTERM が送られる（ハードタイムアウト自体は変わらない）ことも確認する。
        name: 'short default budget',
        minutes: 45,
        reserve: undefined,
        floor: undefined,
        warns: true,
      },
      {
        name: 'exact one-round boundary',
        minutes: 50,
        reserve: undefined,
        floor: undefined,
        warns: false,
      },
      {
        name: 'sufficient default budget',
        minutes: 120,
        reserve: undefined,
        floor: undefined,
        warns: false,
      },
      {
        name: 'zero reserve override',
        minutes: 45,
        reserve: '0',
        floor: '0',
        warns: true,
      },
      {
        name: 'raised reserve and floor overrides',
        minutes: 120,
        reserve: '9999',
        floor: '9999',
        warns: false,
      },
    ])(
      'uses environment-free budget estimates for $name',
      async ({ minutes, reserve, floor, warns }) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(DEADLINE_ENV, undefined);
        vi.stubEnv(RESERVE_ENV, reserve);
        vi.stubEnv(COMPOSE_FLOOR_ENV, floor);
        const child = new FakeChild();
        let stderrAtSpawn = '';
        spawnMock.mockImplementation(() => {
          stderrAtSpawn = errs.join('');
          return child;
        });

        const done = runHandler({ 'timeout-minutes': minutes, quiet: true });
        const env = spawnMock.mock.calls[0][2].env;
        try {
          if (warns) {
            expect(stderrAtSpawn).toContain(
              'under the default budget estimates',
            );
            expect(stderrAtSpawn).toContain(
              '20-minute reserve plus a 30-minute audit round',
            );
            expect(stderrAtSpawn).toContain('may be skipped');
            expect(stderrAtSpawn).toContain('otherwise-Approve verdict');
            expect(stderrAtSpawn).toContain(
              'environment overrides can change admission',
            );
            expect(stderrAtSpawn).toContain('The hard timeout is unchanged');
          } else {
            expect(stderrAtSpawn).toBe('');
          }
          if (reserve === '0') {
            expect(env[RESERVE_ENV]).toBe('0');
            expect(
              reverseAuditBudgetExhausted(env, DEFAULT_ROUND_SECONDS, start),
            ).toBeNull();
          }
          if (minutes === 45 && reserve === undefined) {
            await vi.advanceTimersByTimeAsync(45 * 60_000 - 1);
            expect(processKill).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
          }
        } finally {
          child.emit('close', 0, null);
          await done;
        }
      },
    );

    // 【補足】COMPOSE_FLOOR_ENV（まとめ処理に最低限必要な秒数）が引き上げられていれば、子に渡す予備時間も
    // 少なくともその値まで引き上げること。
    it('keeps the exported reserve above a raised compose floor', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(start);
      vi.stubEnv(DEADLINE_ENV, undefined);
      vi.stubEnv(RESERVE_ENV, undefined);
      vi.stubEnv(COMPOSE_FLOOR_ENV, '3600');
      const child = new FakeChild();
      spawnMock.mockReturnValue(child);
      const done = runHandler({ 'timeout-minutes': 120 });
      const env = spawnMock.mock.calls[0][2].env;
      child.emit('close', 0, null);
      await done;

      expect(env[RESERVE_ENV]).toBe('3600');
    });

    it.each([
      // 【補足】各行 = [ケース名, 継承した期限（分後）, 子が実際に使う期限（分後）]。600 分指定に対し、継承した
      // 期限がより短い（または期限切れ）ならそちらに合わせ、より長ければ 600 分を使う。captureDeadline で
      // plan に記録した期限を resolveReviewDeadline で読み戻し、子の時計と一致することを確認する。
      ['no inherited deadline', undefined, 600],
      ['shorter inherited deadline', 300, 300],
      ['longer inherited deadline', 900, 600],
      ['expired inherited deadline', -5, -5],
    ] as const)(
      'aligns the live review clock with %s',
      async (_name, inheritedMinutes, expectedMinutes) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(
          DEADLINE_ENV,
          inheritedMinutes === undefined
            ? undefined
            : String(start / 1000 + inheritedMinutes * 60),
        );
        const child = new FakeChild();
        spawnMock.mockReturnValue(child);

        const done = runHandler({ 'timeout-minutes': 600 });
        const env = spawnMock.mock.calls[0][2].env;
        const captured = captureDeadline(env, undefined, {
          srcDiffLines: 9000,
          diffLines: 9000,
        });
        const planPath = join(dir, 'deadline-plan.json');
        writeFileSync(planPath, JSON.stringify(captured.fields));
        utimesSync(planPath, new Date(start), new Date(start));
        const deadline = resolveReviewDeadline(env, planPath);
        child.emit('close', 0, null);
        await done;

        expect(deadline?.epochSeconds).toBe(
          start / 1000 + expectedMinutes * 60,
        );
        expect(captured.explicit).toBe(true);
        expect(process.env[DEADLINE_ENV]).toBe(
          inheritedMinutes === undefined
            ? undefined
            : String(start / 1000 + inheritedMinutes * 60),
        );
      },
    );

    // 【補足】継承した期限が不正な値なら無視し、--timeout-minutes（600 分）から計算した期限で置き換えること。
    it.each(['soon', '', '0', 'Infinity'])(
      'replaces the invalid inherited deadline %j',
      async (inherited) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(DEADLINE_ENV, inherited);
        const child = new FakeChild();
        spawnMock.mockReturnValue(child);

        const done = runHandler({ 'timeout-minutes': 600 });
        const env = spawnMock.mock.calls[0][2].env;
        child.emit('close', 0, null);
        await done;

        expect(resolveReviewDeadline(env)?.epochSeconds).toBe(
          start / 1000 + 600 * 60,
        );
      },
    );

    // 【補足】yargs で本当にパースし、「--timeout-minutes を指定しなかった（既定値 120 分）」と「明示的に
    // 指定した」を区別できることを確認する。未指定なら子に期限・予備時間の環境変数を渡さず（explicit=false）、
    // 親側の 120 分タイマーだけが効く。明示指定なら期限を渡す（'0' は最低 1 分に切り上げ）。
    it.each([undefined, '120', '0'])(
      'distinguishes parsed absence from an explicit timeout of %s',
      async (minutes) => {
        vi.useFakeTimers();
        vi.setSystemTime(start);
        vi.stubEnv(DEADLINE_ENV, undefined);
        vi.stubEnv(RESERVE_ENV, undefined);
        vi.stubEnv(COMPOSE_FLOOR_ENV, undefined);
        const argv = await yargs()
          .command({ ...runCommand, handler: () => {} })
          .exitProcess(false)
          .showHelpOnFail(false)
          .fail((message, error) => {
            throw error ?? new Error(message);
          })
          .parseAsync([
            'run',
            ...(minutes === undefined ? [] : ['--timeout-minutes', minutes]),
          ]);
        const child = new FakeChild();
        spawnMock.mockReturnValue(child);

        const done = runHandler({
          'timeout-minutes': argv['timeout-minutes'],
        });
        const env = spawnMock.mock.calls[0][2].env;
        try {
          if (minutes === undefined) {
            await vi.advanceTimersByTimeAsync(120 * 60_000 - 1);
            expect(processKill).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
          }
        } finally {
          child.emit('close', 0, null);
          await done;
        }

        expect(env[DEADLINE_ENV]).toBe(
          minutes === undefined
            ? undefined
            : String(start / 1000 + Math.max(1, Number(minutes)) * 60),
        );
        expect(env[RESERVE_ENV]).toBe(
          minutes === undefined
            ? undefined
            : minutes === '120'
              ? '2400'
              : '1200',
        );
        expect(
          captureDeadline(env, undefined, {
            srcDiffLines: 9000,
            diffLines: 9000,
          }).explicit,
        ).toBe(minutes !== undefined);
      },
    );

    // 【補足】子プロセス起動に 4 秒かかっても、期限は起動「前」の時刻から数えること。1 分の実行なら
    // 起動後 56 秒（= 60 - 4）の時点で SIGTERM が送られ、起動時間の分だけ期限が延びたりしない。
    it('charges startup time to the same hard deadline', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(start);
      vi.stubEnv(DEADLINE_ENV, undefined);
      const child = new FakeChild();
      spawnMock.mockImplementation(() => {
        vi.setSystemTime(start + 4000);
        return child;
      });

      const done = runHandler({ 'timeout-minutes': 1 });
      expect(spawnMock.mock.calls[0][2].env[DEADLINE_ENV]).toBe(
        String(start / 1000 + 60),
      );
      await vi.advanceTimersByTimeAsync(55_999);
      expect(processKill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const signalsAtDeadline = [...processKill.mock.calls];
      child.emit('close', null, 'SIGTERM');
      await done;

      expect(signalsAtDeadline).toContainEqual([-12345, 'SIGTERM']);
    });
  });

  /**
   * The run id the handler under test published to its (mock) child — for
   * fixture writes that happen OUTSIDE the spawn mock, after spawn ran.
   * `readComposed` fences on it exactly as `readStopSidecar` always has.
   *
   * 日本語
   * テスト対象のハンドラが（モックの）子プロセスに渡した実行 ID（run id）を返す。spawn の後、spawn モックの
   * 「外側」でフィクスチャを書き込むときに使う。`readComposed` は `readStopSidecar` と同様に、この ID が
   * 一致する成果物だけを受け付ける（fence: 他の実行の成果物を弾く）。
   */
  function spawnedRunId(): string {
    const opts = spawnMock.mock.calls.at(-1)?.[2] as
      | { env: NodeJS.ProcessEnv }
      | undefined;
    return String(opts?.env['QWEN_REVIEW_RUN_ID']);
  }

  /**
   * Child that "completes", writing (or not) a composed verdict first —
   * stamped with the run id the parent published into its env, exactly as
   * compose-review stamps the artifact (readComposed fences on it).
   *
   * 日本語
   * 「完了」する子プロセスを用意する。その前に composed の判定を書く（または書かない）——判定には親が
   * env に渡した実行 ID を刻む。compose-review が成果物に刻むのと同じ方法（readComposed はそれで弾く）。
   * 【補足】setImmediate で次のイベントループの周回まで遅らせ、spawn 呼び出しが戻った後に「ファイル書き込み
   * → 'close' イベント」が起きるようにしている（本物の子プロセスの非同期な終了を模す）。
   */
  function armChild(exit: number, composed?: Record<string, unknown>): void {
    spawnMock.mockImplementation(
      (...args: [unknown, unknown, { env: NodeJS.ProcessEnv }]) => {
        const runId = args[2].env['QWEN_REVIEW_RUN_ID'];
        const child = new FakeChild();
        setImmediate(() => {
          if (composed) {
            mkdirSync(REVIEW_TMP_DIR, { recursive: true });
            mkdirSync(REVIEWS_DIR, { recursive: true });
            writeFileSync(
              join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
              JSON.stringify({ runId, ...composed }),
              'utf8',
            );
            writeFileSync(join(REVIEWS_DIR, 'review.md'), '# report', 'utf8');
          }
          child.emit('close', exit);
        });
        return child;
      },
    );
  }

  it('republishes the composed verdict and exits 0', async () => {
    // Non-default values for every republished field, so a dropped or
    // hard-coded `composed?.X ?? default` mapping cannot pass.
    //
    // 日本語
    // 再公開されるすべてのフィールドに既定値以外の値を入れる。こうすると、マッピングの抜け落ちや
    // `composed?.X ?? default` の決め打ちがあればテストが通らない。
    armChild(0, {
      event: 'COMMENT',
      verdictLine: 'Verdict: Comment',
      baseEvent: 'REQUEST_CHANGES',
      cappedBy: ['unreviewed-dimension'],
      downgraded: true,
      downgradedFrom: 'Request changes',
      remediation: ['do x'],
      waivedFixes: ['reverse audit: the rebuild FIX is withheld — the wall.'],
    });
    await runHandler();

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('COMMENT');
    expect(result.verdictLine).toBe('Verdict: Comment');
    expect(result.baseEvent).toBe('REQUEST_CHANGES');
    expect(result.cappedBy).toEqual(['unreviewed-dimension']);
    expect(result.downgraded).toBe(true);
    expect(result.downgradedFrom).toBe('Request changes');
    expect(result.remediation).toEqual(['do x']);
    // A gap with no FIX is explained, not silent — through the driver too.
    // FIX のない欠落も黙らずに説明される——ドライバ（review run）経由でも同様に。
    expect(result.waivedFixes).toEqual([
      'reverse audit: the rebuild FIX is withheld — the wall.',
    ]);
    expect(result.reportPath).toContain('review.md');
    expect(process.exitCode).toBe(0);
  });

  // 【補足】REQUEST_CHANGES の判定でも、--fail-on request-changes を指定したときだけ終了コード 3 にする。
  it('exits 3 on a blocking verdict only when --fail-on asks for it', async () => {
    armChild(0, {
      event: 'REQUEST_CHANGES',
      verdictLine: 'Verdict: Request changes',
    });
    await runHandler({ 'fail-on': 'request-changes' });

    expect(process.exitCode).toBe(3);
  });

  it('treats a clean child exit without a composed verdict as failure', async () => {
    // The model can wander off and exit 0 without ever reaching Step 7. That is
    // "no verdict", never "approve".
    //
    // 日本語
    // モデルが脱線して Step 7 に到達しないまま終了コード 0 で終わることがある。それは「判定なし」であり、
    // 決して「承認」ではない。
    armChild(0);
    await runHandler();

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.event).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  it('captures the verdict before Step 9 cleanup sweeps it', async () => {
    // The regression this command shipped with: the child runs the bundled
    // skill through Step 9, whose `cleanup` deletes the composed verdict before
    // the child exits. A parent that reads only after `close` sees nothing and
    // reports a completed review as a failure. The capture poll must snapshot
    // the verdict while the child still runs.
    //
    // 日本語
    // このコマンドが出荷時に抱えていた退行: 子は同梱スキルを Step 9 まで実行し、その `cleanup` が子の終了
    // 「前に」composed の判定を削除する。`close` の後でだけ読む親には何も見えず、完了したレビューを失敗と
    // 報告してしまう。取得用のポーリングは、子がまだ動いている間に判定のスナップショットを取らなければならない。
    vi.useFakeTimers();
    let child!: FakeChild;
    spawnMock.mockImplementation(
      (...args: [unknown, unknown, { env: NodeJS.ProcessEnv }]) => {
        // Step 6: compose-review writes the composed verdict.
        // Step 6 相当: compose-review が composed の判定を書く。
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
          JSON.stringify({
            runId: args[2].env['QWEN_REVIEW_RUN_ID'],
            event: 'APPROVE',
            verdictLine: 'Verdict: Approve',
          }),
          'utf8',
        );
        child = new FakeChild();
        return child;
      },
    );

    const done = runHandler();
    // The capture poll snapshots the verdict while the child still runs...
    // 取得用ポーリングが、子の実行中に判定のスナップショットを取る……
    await vi.advanceTimersByTimeAsync(1_000);
    // ...then Step 9 runs the REAL cleanup, which sweeps the verdict.
    // POINT ITS HOST-WIDE CAPTURE SWEEP AT AN EMPTY DIRECTORY FIRST: the
    // sweep is real here while `execFileSync` is a bare mock that never
    // throws, so every socket it finds reads as successfully killed and is
    // then UNLINKED from the real filesystem. Until now only the unrelated
    // `process.kill` spy — returning true for every pid, so no socket ever
    // looked orphaned — stood between this test and a developer's live
    // tmux sockets, and nothing said so. An isolated base plus a
    // /tmp-shaped decoy keeps both scan bases inside the fixture.
    //
    // 日本語
    // ……その後 Step 9 が「本物の」クリーンアップを実行し、判定を一掃する。
    // その前に、ホスト全体を対象とするキャプチャ用の一掃処理を空のディレクトリに向けておくこと: ここでは一掃
    // 処理は本物なのに `execFileSync` は決して例外を投げない素のモックなので、見つけたソケットはすべて
    // 「正常に終了させた」と読まれ、本物のファイルシステムから削除（unlink）されてしまう。これまでこのテストと
    // 開発者の稼働中の tmux ソケットの間にあったのは、無関係な `process.kill` のスパイ（どの pid にも true を
    // 返すので、孤立したソケットに見えるものがなかった）だけで、しかもそれはどこにも書かれていなかった。
    // 隔離したベースディレクトリと /tmp 形の囮を用意し、2 つの走査対象をどちらもフィクスチャ内に収める。
    const sweepBase = mkdtempSync(join(tmpdir(), 'review-run-sweep-'));
    // BOTH bases: the sweep always scans /tmp as well, and a developer's
    // /tmp/tmux-<uid> is full of live sockets. A uid nobody owns makes the
    // /tmp leg find no directory at all, while the env leg lands in this
    // empty fixture.
    //
    // 日本語
    // 両方のベース: 一掃処理は常に /tmp も走査し、開発者の /tmp/tmux-<uid> は稼働中のソケットでいっぱい。
    // 誰も持たない uid を使えば /tmp 側はディレクトリを 1 つも見つけず、環境変数（TMUX_TMPDIR）側はこの空の
    // フィクスチャに着地する。
    // 【補足】process.getuid と TMUX_TMPDIR を一時的に差し替え、finally で必ず元に戻している。
    const fakeUid = 987_654;
    mkdirSync(join(sweepBase, `tmux-${String(fakeUid)}`), { recursive: true });
    const realGetuid = process.getuid;
    process.getuid = () => fakeUid;
    const realTmuxTmpdir = process.env['TMUX_TMPDIR'];
    process.env['TMUX_TMPDIR'] = sweepBase;
    try {
      runCleanup('local');
    } finally {
      process.getuid = realGetuid;
      if (realTmuxTmpdir === undefined) delete process.env['TMUX_TMPDIR'];
      else process.env['TMUX_TMPDIR'] = realTmuxTmpdir;
      rmSync(sweepBase, { recursive: true, force: true });
    }
    outs.length = 0; // drop cleanup's "Removed temp file" stdout noise （cleanup の出力ノイズを捨てる）
    // ...and only then does the child exit.
    // ……そしてようやく子が終了する。
    child.emit('close', 0);
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('APPROVE');
    expect(result.composedPath).toContain('qwen-review-local-composed.json');
    expect(process.exitCode).toBe(0);
  });

  it('ignores a concurrent run’s other-PR verdict and captures its own', async () => {
    vi.useFakeTimers();
    let child!: FakeChild;
    spawnMock.mockImplementation(() => {
      // A NEIGHBOUR review composes first — the shape that made two of three
      // live parallel runs republish the wrong PR's verdict.
      //
      // 日本語
      // 「隣の」レビューが先に判定を書く——実際の並行実行 3 件のうち 2 件で、別の PR の判定を再公開させた形。
      mkdirSync(REVIEW_TMP_DIR, { recursive: true });
      writeFileSync(
        join(REVIEW_TMP_DIR, 'qwen-review-pr-9013-composed.json'),
        JSON.stringify({ event: 'APPROVE', verdictLine: 'Verdict: Approve' }),
        'utf8',
      );
      // Strictly NEWER than this run's own verdict, written below: with the
      // neighbour older, an unpinned newest-composed scan would land on the
      // right file anyway and the regression would pass this test.
      //
      // 日本語
      // 下で書くこの実行自身の判定より厳密に「新しく」する: 隣の方が古いと、固定されていない「最新の composed」
      // 探索でも結局正しいファイルに着地してしまい、退行してもこのテストが通ってしまう。
      utimesSync(
        join(REVIEW_TMP_DIR, 'qwen-review-pr-9013-composed.json'),
        Date.now() / 1000 + 60,
        Date.now() / 1000 + 60,
      );
      // The neighbour's saved report exists too — and is newer than this
      // run's own by the time the scan runs.
      //
      // 日本語
      // 隣の保存済みレポートも存在し、走査時点ではこの実行自身のレポートより新しい。
      mkdirSync(REVIEWS_DIR, { recursive: true });
      writeFileSync(
        join(REVIEWS_DIR, '2026-08-13-071500-pr-9014.md'),
        '# own report',
        'utf8',
      );
      writeFileSync(
        join(REVIEWS_DIR, '2026-08-13-162336-pr-9013.md'),
        '# neighbour report',
        'utf8',
      );
      // Force the neighbour's report strictly newer, so an unpinned
      // newest-.md scan would deterministically pick the wrong one.
      //
      // 日本語
      // 隣のレポートを厳密に新しくし、固定されていない「最新の .md」探索なら必ず間違った方を選ぶようにする。
      utimesSync(
        join(REVIEWS_DIR, '2026-08-13-162336-pr-9013.md'),
        Date.now() / 1000 + 60,
        Date.now() / 1000 + 60,
      );
      child = new FakeChild();
      return child;
    });

    const done = runHandler({ target: '9014' });
    await vi.advanceTimersByTimeAsync(1_000);
    // This run's own verdict lands later.
    // この実行自身の判定は後から書かれる。
    writeFileSync(
      join(REVIEW_TMP_DIR, 'qwen-review-pr-9014-composed.json'),
      JSON.stringify({
        runId: spawnedRunId(),
        event: 'COMMENT',
        verdictLine: 'Verdict: Comment',
      }),
      'utf8',
    );
    await vi.advanceTimersByTimeAsync(1_000);
    child.emit('close', 0);
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('COMMENT');
    expect(result.composedPath).toContain('qwen-review-pr-9014-composed.json');
    // The report scan is pinned the same way — the neighbour's newer report
    // must not become this run's reportPath.
    //
    // 日本語
    // レポートの探索も同じように固定されていること——隣の新しいレポートがこの実行の reportPath になってはならない。
    expect(result.reportPath).toContain('pr-9014.md');
  });

  it('republishes the newest recompose, not the first snapshot', async () => {
    // A coverage re-check can recompose the verdict minutes after the first
    // write (measured live); the first snapshot would republish a superseded
    // verdict.
    //
    // 日本語
    // カバレッジの再チェックは、最初の書き込みの数分後に判定を書き直す（recompose）ことがある（実測）。
    // 最初のスナップショットを使うと、置き換えられた古い判定を再公開してしまう。
    vi.useFakeTimers();
    let child!: FakeChild;
    spawnMock.mockImplementation(
      (...args: [unknown, unknown, { env: NodeJS.ProcessEnv }]) => {
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        const path = join(REVIEW_TMP_DIR, 'qwen-review-pr-7-composed.json');
        writeFileSync(
          path,
          JSON.stringify({
            runId: args[2].env['QWEN_REVIEW_RUN_ID'],
            event: 'APPROVE',
            verdictLine: 'Verdict: Approve',
          }),
          'utf8',
        );
        utimesSync(path, Date.now() / 1000, Date.now() / 1000);
        child = new FakeChild();
        return child;
      },
    );

    const done = runHandler({ target: '7' });
    await vi.advanceTimersByTimeAsync(1_000);
    const path = join(REVIEW_TMP_DIR, 'qwen-review-pr-7-composed.json');
    writeFileSync(
      path,
      JSON.stringify({
        runId: spawnedRunId(),
        event: 'REQUEST_CHANGES',
        verdictLine: 'Verdict: Request changes',
      }),
      'utf8',
    );
    // A strictly newer mtime, independent of filesystem clock granularity.
    // ファイルシステムの時刻精度に左右されないよう、厳密に新しい mtime を設定する。
    utimesSync(path, Date.now() / 1000 + 60, Date.now() / 1000 + 60);
    await vi.advanceTimersByTimeAsync(1_000);
    child.emit('close', 0);
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.event).toBe('REQUEST_CHANGES');
  });

  it('names the artifact it waited for when no verdict appears', async () => {
    // The pin is an exact-filename contract with the skill's naming
    // template. When the two drift, Step 9 has already swept `.qwen/tmp` by
    // the time anyone investigates — so the expectation has to be in the
    // failure report itself, in both output modes.
    //
    // 日本語
    // 固定値はスキルの命名テンプレートとの「ファイル名の完全一致」という契約。両者がずれた場合、誰かが
    // 調べる頃には Step 9 が `.qwen/tmp` を一掃済み——だから期待していたファイル名を、失敗レポート自体に
    // （テキスト出力と JSON 出力の両方で）含めなければならない。
    armChild(0);
    await runHandler({ target: '9014', json: false });

    expect(outs.join('')).toContain(
      'no composed verdict was produced (expected',
    );
    expect(outs.join('')).toContain('qwen-review-pr-9014-composed.json');
    expect(process.exitCode).toBe(1);

    outs.length = 0;
    armChild(0);
    await runHandler({ target: '9014' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.expectedComposedName).toBe(
      'qwen-review-pr-9014-composed.json',
    );
  });

  // 【補足】子プロセスの stdin を 'ignore'（閉じる）にすること。CI でパイプ入力があると、子 CLI が
  // `--prompt` の `/review` をスラッシュコマンドとして認識できなくなるため。detached: true は子を新しい
  // プロセスグループにし、killProcessGroup でまとめて終了できるようにするため。
  it('closes the child stdin so piped input cannot defeat slash detection', async () => {
    armChild(0, { event: 'APPROVE', verdictLine: 'Verdict: Approve' });
    await runHandler();

    const [, argvUsed, opts] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { stdio: unknown[]; detached: boolean },
    ];
    expect(opts.stdio[0]).toBe('ignore');
    expect(opts.detached).toBe(true);
    // --expose-gc must lead the argv: spawning argv[1] directly would drop the
    // flag the memory-pressure monitor's critical tier needs (cli-entry.js
    // passes it for exactly this relaunch path).
    //
    // 日本語
    // --expose-gc は argv の先頭になければならない: argv[1] を直接起動するとこのフラグが落ちるが、メモリ逼迫
    // 監視の critical 段階はこれを必要とする（cli-entry.js はまさにこの再起動経路のためにこれを渡している）。
    expect(argvUsed[0]).toBe('--expose-gc');
    expect(argvUsed).toContain('--prompt');
    expect(argvUsed).toContain('/review');
  });

  // 【補足】--approval-mode（ツール実行の承認方式）がそのまま子 CLI の引数に渡ること。
  it('passes the approval mode through to the child CLI', async () => {
    armChild(0, { event: 'APPROVE', verdictLine: 'Verdict: Approve' });
    await runHandler({ 'approval-mode': 'default' });

    const [, argvUsed] = spawnMock.mock.calls[0] as [string, string[]];
    const i = argvUsed.indexOf('--approval-mode');
    expect(i).toBeGreaterThan(-1);
    expect(argvUsed[i + 1]).toBe('default');
  });

  it('passes --resume through to the child prompt', async () => {
    // The argv→runReview mapping, at the handler level: buildReviewPrompt's
    // own unit tests cannot see a dropped `resume: Boolean(argv['resume'])`
    // line, and a run invoked with --resume that spawns a plain /review
    // silently starts the review from scratch.
    //
    // 日本語
    // argv → runReview の対応付けをハンドラのレベルで検証する: buildReviewPrompt 自身の単体テストでは
    // `resume: Boolean(argv['resume'])` の行が抜けても検出できず、--resume で起動したのに素の /review を
    // 起動する実行は、黙ってレビューを最初からやり直してしまう。
    armChild(0, { event: 'APPROVE', verdictLine: 'Verdict: Approve' });
    await runHandler({ target: '7724', resume: true });

    const [, argvUsed] = spawnMock.mock.calls[0] as [string, string[]];
    const prompt = argvUsed[argvUsed.indexOf('--prompt') + 1];
    expect(prompt).toBe('/review 7724 --resume');
  });

  it('passes --resume through with no target — the child owns the gating', async () => {
    // A guard like `args.resume && args.target` would ship the whole suite
    // green while silently dropping the flag before the child can emit the
    // documented "ignored because the target is not a PR" warning.
    //
    // 日本語
    // `args.resume && args.target` のようなガードを入れても、スイート全体は緑のまま、子が文書化された
    // 「ターゲットが PR ではないので無視」警告を出す前にフラグを黙って落としてしまう。判定は子に任せる。
    armChild(0, { event: 'APPROVE', verdictLine: 'Verdict: Approve' });
    await runHandler({ resume: true });

    const [, argvUsed] = spawnMock.mock.calls[0] as [string, string[]];
    expect(argvUsed[argvUsed.indexOf('--prompt') + 1]).toBe('/review --resume');
  });

  it('omits --resume from the child prompt when not asked', async () => {
    armChild(0, { event: 'APPROVE', verdictLine: 'Verdict: Approve' });
    await runHandler({ target: '7724', resume: false });

    const [, argvUsed] = spawnMock.mock.calls[0] as [string, string[]];
    const prompt = argvUsed[argvUsed.indexOf('--prompt') + 1];
    expect(prompt).toBe('/review 7724');
  });

  // 【補足】QWEN_CODE_CLI は、スキルのサブコマンドを実行するとき `"${QWEN_CODE_CLI:-qwen}" review ...` の
  // 形で使われる「今動いている CLI の実行ファイルパス」。親の Qwen セッションから継承した値が別のビルドを
  // 指していると、バージョンのずれ（version skew）で古い CLI が実行されてしまう。子の env にどの値を
  // 入れるかを検証する。
  describe('child env: QWEN_CODE_CLI version skew', () => {
    let saved: string | undefined;

    beforeEach(() => {
      saved = process.env['QWEN_CODE_CLI'];
    });

    afterEach(() => {
      if (saved === undefined) {
        delete process.env['QWEN_CODE_CLI'];
      } else {
        process.env['QWEN_CODE_CLI'] = saved;
      }
    });

    function childEnvValue(): string | undefined {
      const [, , opts] = spawnMock.mock.calls[0] as [
        string,
        string[],
        { env: NodeJS.ProcessEnv },
      ];
      return opts.env['QWEN_CODE_CLI'];
    }

    /** Pin argv[1] to a controlled entry — the value the child gets stamped. （argv[1] を管理下のエントリファイルに固定する。子の env に刻まれる値になる。） */
    // 【補足】指定の内容とパーミッション（mode）で一時ファイルを作り、そのパスを返す。
    function asEntry(name: string, contents: string, mode: number): string {
      const entry = join(dir, name);
      writeFileSync(entry, contents, { mode });
      return entry;
    }

    it('replaces an inherited entry that points at a DIFFERENT build', async () => {
      // The dogfooded failure: a review launched from inside a parent Qwen
      // session ran the parent's install for every skill subcommand.
      //
      // 日本語
      // 実際に体験した失敗: 親の Qwen セッションの中から起動したレビューが、すべてのスキルのサブコマンドで
      // 親のインストール版を実行していた。
      const bundle = asEntry('cli.js', '#!/usr/bin/env node\n', 0o755);
      const origArgv1 = process.argv[1];
      process.argv[1] = bundle;
      try {
        process.env['QWEN_CODE_CLI'] = process.execPath; // real file, ≠ argv[1] （実在するが argv[1] とは別のファイル）
        armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
        await runHandler();

        // Not '': the child cannot be relied on to re-stamp (see the bundle
        // case below), so name the entry this command is about to re-enter.
        //
        // 日本語
        // 空文字列ではない: 子が改めて刻み直すことは当てにできない（下のバンドルのケース参照）ので、このコマンドが
        // これから再び入るエントリを指定する。
        expect(childEnvValue()).toBe(bundle);
      } finally {
        process.argv[1] = origArgv1;
      }
    });

    it("stamps this build's entry when NOTHING was inherited", async () => {
      // `node dist/cli.js review run <pr>`: cli.ts stamps a derived
      // `../index.js`, which does not exist beside the bundle, so the slot
      // arrives unset and the child — itself a bundle launch — does not stamp
      // it either. Measured on PR #9113: `"${QWEN_CODE_CLI:-qwen}" review
      // match-remote` reached an older global install off PATH and came back
      // `Unknown arguments: owner, repo, host, match-remote`.
      //
      // 日本語
      // `node dist/cli.js review run <pr>` の場合: cli.ts は導出した `../index.js` を刻むが、バンドルの隣には
      // 存在しないので値は未設定のまま届き、子（それ自身もバンドル起動）も刻まない。PR #9113 で実測:
      // `"${QWEN_CODE_CLI:-qwen}" review match-remote` が PATH 上の古いグローバルインストールに届き、
      // `Unknown arguments: owner, repo, host, match-remote` が返ってきた。
      const bundle = asEntry('cli.js', '#!/usr/bin/env node\n', 0o755);
      const origArgv1 = process.argv[1];
      process.argv[1] = bundle;
      try {
        delete process.env['QWEN_CODE_CLI'];
        armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
        await runHandler();

        expect(childEnvValue()).toBe(bundle);
      } finally {
        process.argv[1] = origArgv1;
      }
    });

    it.skipIf(process.platform === 'win32')(
      'keeps the bare-`qwen` fallback when a shell could not exec this build',
      async () => {
        // A stamp the consumer's spawn filter would blank is worse than none:
        // `${QWEN_CODE_CLI:-qwen}` falls back on empty, but a set-and-unusable
        // path dies on exit 126 for every subcommand in the review.
        //
        // 日本語
        // 利用側の spawn フィルタが空にしてしまうような値を刻むのは、何もしないより悪い: `${QWEN_CODE_CLI:-qwen}`
        // は空なら qwen にフォールバックするが、設定済みで使えないパスだと、レビュー中のすべてのサブコマンドが
        // 終了コード 126（実行不可）で死ぬ。【補足】ここでは実行権限のない 0644 のファイルなので空文字列を入れる。
        const bundle = asEntry('cli.js', 'const x = 1;\n', 0o644);
        const origArgv1 = process.argv[1];
        process.argv[1] = bundle;
        try {
          delete process.env['QWEN_CODE_CLI'];
          armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
          await runHandler();

          expect(childEnvValue()).toBe('');
        } finally {
          process.argv[1] = origArgv1;
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'writes the fallback for a tsx dev entry — a 0644 .ts is not execable',
      async () => {
        // `npm run dev -- review run <pr>`: under tsx, argv[1] is the
        // source `index.ts` (mode 0644, shebang and all). An extension
        // allowlist answered "usable" for it — every skill subcommand then
        // died on exit 126 — where the positive-evidence gate sees a file a
        // shell cannot exec and preserves the bare-`qwen` fallback.
        //
        // 日本語
        // `npm run dev -- review run <pr>` の場合: tsx の下では argv[1] はソースの `index.ts`（mode 0644、shebang
        // 付き）。拡張子の許可リストはこれを「使える」と答えていた——その後すべてのスキルのサブコマンドが終了コード
        // 126 で死んだ——が、肯定的な証拠に基づくゲートは、シェルが exec できないファイルだと判断して素の
        // `qwen` へのフォールバックを残す。
        const entry = asEntry('index.ts', '#!/usr/bin/env node\n', 0o644);
        const origArgv1 = process.argv[1];
        process.argv[1] = entry;
        try {
          delete process.env['QWEN_CODE_CLI'];
          armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
          await runHandler();

          expect(childEnvValue()).toBe('');
        } finally {
          process.argv[1] = origArgv1;
        }
      },
    );

    it('writes the fallback when argv[1] is a DIRECTORY', async () => {
      // `node packages/cli` resolves argv[1] to the package DIRECTORY. A
      // directory passes an X_OK probe (search permission) and carries no
      // script extension, so only the regular-file check can refuse it —
      // exec'ing it dies on exit 126 on every subcommand.
      //
      // 日本語
      // `node packages/cli` は argv[1] をパッケージの「ディレクトリ」に解決する。ディレクトリは X_OK の検査
      // （検索権限）を通過し、スクリプトの拡張子も持たないので、拒否できるのは「通常ファイルか」のチェックだけ——
      // それを exec するとすべてのサブコマンドが終了コード 126 で死ぬ。
      const pkgDir = join(dir, 'pkgdir');
      mkdirSync(pkgDir);
      const origArgv1 = process.argv[1];
      process.argv[1] = pkgDir;
      try {
        delete process.env['QWEN_CODE_CLI'];
        armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
        await runHandler();

        expect(childEnvValue()).toBe('');
      } finally {
        process.argv[1] = origArgv1;
      }
    });

    it('preserves an inherited entry that IS this build', async () => {
      // The outer-launcher case first-writer-wins exists for: an npm bin shim,
      // cli-entry.js, or the desktop bundle stamping this same install.
      //
      // 日本語
      // 「最初に書いた者が勝つ（first-writer-wins）」規則が存在する理由である、外側のランチャーのケース:
      // npm の bin シム、cli-entry.js、デスクトップ版バンドルが、この同じインストールを刻んでいる場合は保持する。
      process.env['QWEN_CODE_CLI'] = process.argv[1] as string;
      armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
      await runHandler();

      expect(childEnvValue()).toBe(process.argv[1]);
    });

    // 【補足】継承した値が存在しないパスなら、このビルドのエントリ（argv[1]）で置き換える。
    it('replaces an inherited entry that does not resolve', async () => {
      const bundle = asEntry('cli.js', '#!/usr/bin/env node\n', 0o755);
      const origArgv1 = process.argv[1];
      process.argv[1] = bundle;
      try {
        process.env['QWEN_CODE_CLI'] = join(dir, 'no-such-qwen');
        armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
        await runHandler();

        expect(childEnvValue()).toBe(bundle);
      } finally {
        process.argv[1] = origArgv1;
      }
    });

    it('preserves a sibling entry in the same package root (npm layout)', async () => {
      // cli-entry.js stamps itself but spawns cli.js: different files, same
      // directory. An exact-file comparison would blank this valid stamp.
      //
      // 日本語
      // cli-entry.js は自分自身を刻むが、起動するのは cli.js: ファイルは違っても同じディレクトリにある。
      // ファイルの完全一致で比較すると、この正当な値を空にしてしまう。
      const bundle = join(dir, 'cli.js');
      const wrapper = join(dir, 'cli-entry.js');
      writeFileSync(bundle, '');
      writeFileSync(wrapper, '');
      const origArgv1 = process.argv[1];
      process.argv[1] = bundle;
      try {
        process.env['QWEN_CODE_CLI'] = wrapper;
        armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
        await runHandler();

        expect(childEnvValue()).toBe(wrapper);
      } finally {
        process.argv[1] = origArgv1;
      }
    });

    // 【補足】継承した値がこのビルドへのシンボリックリンク（シム）なら、同じビルドとみなして保持する。
    it('preserves an inherited entry that is a symlink to this build', async () => {
      const shim = join(dir, 'qwen-shim');
      symlinkSync(process.argv[1] as string, shim);
      process.env['QWEN_CODE_CLI'] = shim;
      armChild(0, { event: 'COMMENT', verdictLine: 'Verdict: Comment' });
      await runHandler();

      expect(childEnvValue()).toBe(shim);
    });
  });

  it('treats a composed verdict without a string event as no verdict', async () => {
    // readComposed must refuse a file whose `event` is not a string, or a
    // corrupt verdict would read as completed with event null and exit 0.
    //
    // 日本語
    // readComposed は `event` が文字列でないファイルを拒否しなければならない。そうしないと壊れた判定が
    // 「event null で完了」と読まれ、終了コード 0 になってしまう。
    armChild(0, { event: 123, verdictLine: 'Verdict: Approve' });
    await runHandler();

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.event).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  it('reports a launch failure when the child emits an error', async () => {
    // A missing CLI binary or an OS that cannot fork emits `error`, not
    // `close`; the handler must still settle and report "no verdict".
    //
    // 日本語
    // CLI のバイナリがない、または OS が fork できない場合は `close` ではなく `error` イベントが発生する。
    // それでもハンドラは完了し（Promise を解決し）、「判定なし」と報告しなければならない。
    spawnMock.mockImplementation(() => {
      const child = new FakeChild();
      setImmediate(() => child.emit('error', new Error('spawn ENOENT')));
      return child;
    });
    await runHandler();

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.childExitCode).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(errs.join('')).toContain('failed to launch the CLI');
  });

  it('streams child progress to stderr, never stdout, when not quiet', async () => {
    // The contract: stdout carries only the result. If progress leaked to
    // stdout it would interleave with the JSON a CI consumer parses.
    //
    // 日本語
    // 契約: stdout には結果だけを出す。進捗が stdout に漏れると、CI の利用側がパースする JSON に混ざってしまう。
    spawnMock.mockImplementation(() => {
      const child = new FakeChild();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('progress noise'));
        child.emit('close', 0);
      });
      return child;
    });
    await runHandler({ quiet: false });

    expect(errs.join('')).toContain('progress noise');
    expect(outs.join('')).not.toContain('progress noise');
  });

  // 【補足】タイムアウト時の動作: まずプロセスグループに SIGTERM を送り、10 秒経っても終わらなければ
  // SIGKILL に格上げする。結果は未完了（timedOut=true、終了コード 1）。フェイクタイマーで時間を進めて検証する。
  it('reports a timed-out run as incomplete and kills the process group', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    spawnMock.mockImplementation(() => child);

    const done = runHandler({ 'timeout-minutes': 1 });
    await vi.advanceTimersByTimeAsync(60_000); // fire the timeout （タイムアウトを発動させる）
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    // A child that ignores SIGTERM is escalated to SIGKILL after 10 s.
    // SIGTERM を無視する子は 10 秒後に SIGKILL に格上げされる。
    await vi.advanceTimersByTimeAsync(10_000);
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGKILL');
    child.emit('close', null, 'SIGTERM'); // the kill takes effect （終了処理が効いた）
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.childExitCode).toBeNull();
    expect(result.childSignal).toBe('SIGTERM');
    expect(process.exitCode).toBe(1);
  });

  it('keeps a captured verdict when the timeout fires after compose-review', async () => {
    // The race the contract must survive: compose-review writes the verdict
    // (Step 6) and the capture poll snapshots it, but --timeout-minutes fires
    // before the child exits (Steps 7–9). The flag terminates a run "without a
    // verdict", so a captured verdict still counts as completed — the kill must
    // not flip exit 0 to 1 or suppress the verdict, and `timedOut` alone still
    // records that the timer fired.
    //
    // 日本語
    // 契約が耐えなければならない競合: compose-review が判定を書き（Step 6）、取得用ポーリングがそれを
    // スナップショットしたが、子が終了する前（Step 7〜9）に --timeout-minutes が発動する。このフラグは
    // 「判定のない」実行を終わらせるためのものなので、取得済みの判定があれば完了として数える——終了処理が
    // 終了コード 0 を 1 に変えたり判定を握りつぶしたりしてはならず、タイマーが発動したことは `timedOut`
    // だけが記録する。
    vi.useFakeTimers();
    let child!: FakeChild;
    spawnMock.mockImplementation(
      (...args: [unknown, unknown, { env: NodeJS.ProcessEnv }]) => {
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
          JSON.stringify({
            runId: args[2].env['QWEN_REVIEW_RUN_ID'],
            event: 'APPROVE',
            verdictLine: 'Verdict: Approve',
          }),
          'utf8',
        );
        child = new FakeChild();
        return child;
      },
    );

    const done = runHandler({ 'timeout-minutes': 1 });
    // The capture poll snapshots the verdict while the child still runs...
    // 取得用ポーリングが、子の実行中に判定のスナップショットを取る……
    await vi.advanceTimersByTimeAsync(1_000);
    // ...then the timeout fires and kills the group before the child exits.
    // ……その後タイムアウトが発動し、子の終了前にプロセスグループを終了させる。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    child.emit('close', null, 'SIGTERM');
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.timedOut).toBe(true);
    expect(result.event).toBe('APPROVE');
    expect(process.exitCode).toBe(0);
  });

  it('forwards a parent signal to the child group and exits 128+signum', async () => {
    // The detached child sits outside the foreground group a terminal's
    // Ctrl+C signals, and a cancelled CI job sends the parent SIGTERM.
    // Without forwarding, the parent dies and the review is reparented to
    // PID 1, burning API calls for the full timeout. Pin the registration
    // and the 128+signum mapping so a refactor cannot silently drop them.
    //
    // 日本語
    // detached な子は、端末の Ctrl+C がシグナルを送るフォアグラウンドのプロセスグループの外にいる。また
    // キャンセルされた CI ジョブは親に SIGTERM を送る。転送しないと親だけが死に、レビューは PID 1 の子として
    // 付け替えられ、タイムアウトまでずっと API 呼び出しを消費し続ける。登録と 128+シグナル番号への対応付けを
    // 固定し、リファクタリングで黙って消えないようにする。
    // 【補足】シェルの慣習で、シグナルで終了したプロセスの終了コードは 128 + シグナル番号
    // （SIGHUP=1→129, SIGINT=2→130, SIGTERM=15→143）。
    vi.useFakeTimers();
    const child = new FakeChild();
    spawnMock.mockImplementation(() => child);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);
    const onSpy = vi.spyOn(process, 'on');

    const done = runHandler({ 'timeout-minutes': 1 });

    // All three signals must be registered.
    // 3 つのシグナルすべてにハンドラが登録されていること。
    const registered = onSpy.mock.calls
      .map(([sig]) => sig)
      .filter((sig) => ['SIGHUP', 'SIGINT', 'SIGTERM'].includes(sig as string));
    expect(registered).toEqual(
      expect.arrayContaining(['SIGHUP', 'SIGINT', 'SIGTERM']),
    );

    const handler = onSpy.mock.calls.find(
      ([sig]) => sig === 'SIGTERM',
    )?.[1] as (signal: NodeJS.Signals) => void;
    handler('SIGHUP');
    handler('SIGINT');
    handler('SIGTERM');

    // The group is killed and each signal maps onto 128+signum.
    // プロセスグループが終了させられ、各シグナルが 128+シグナル番号に対応付けられること。
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    expect(exitSpy).toHaveBeenNthCalledWith(1, 129);
    expect(exitSpy).toHaveBeenNthCalledWith(2, 130);
    expect(exitSpy).toHaveBeenNthCalledWith(3, 143);

    // The handler cleared the timeout timer: crossing it must not fire the
    // timeout path (which would write its own stderr notice).
    //
    // 日本語
    // ハンドラはタイムアウトのタイマーを解除済み: その時刻を過ぎてもタイムアウト経路（独自の stderr 通知を
    // 書く）が発動してはならない。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errs.join('')).not.toContain('timeout after');

    child.emit('close', null, 'SIGTERM');
    await done;
  });

  // 【補足】--json なし（人間向け表示）では、判定行とレポートのパスを出力すること。
  it('prints the verdict line and report path in human-readable mode', async () => {
    armChild(0, { event: 'APPROVE', verdictLine: 'Verdict: Approve' });
    await runHandler({ json: false });

    const output = outs.join('');
    expect(output).toContain('Verdict: Approve');
    expect(output).toContain('Report: ');
    expect(process.exitCode).toBe(0);
  });

  // 【補足】composed ファイルが壊れている（JSON として読めない）場合は「判定が作られなかった」ではなく
  // 「パースできなかった」と区別して報告すること。原因調査の手がかりが変わるため。
  it('distinguishes a corrupt composed artifact from a missing one', async () => {
    spawnMock.mockImplementation(() => {
      const child = new FakeChild();
      setImmediate(() => {
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
          '{truncated',
          'utf8',
        );
        child.emit('close', 0);
      });
      return child;
    });
    await runHandler({ json: false });

    const output = outs.join('');
    expect(output).toContain('could not be parsed');
    expect(output).not.toContain('no composed verdict was produced');
    expect(process.exitCode).toBe(1);
  });

  it('preserves the exit code when writing the result to stdout throws', async () => {
    // The pipe reader can go away (EPIPE) mid-write. The exit code is the
    // contract a CI gate reads, so it must be set before — and survive — the
    // write, not downgraded to yargs' generic exit 1 by the throw.
    //
    // 日本語
    // パイプの読み手が書き込み途中でいなくなることがある（EPIPE）。終了コードは CI ゲートが読む契約なので、
    // 書き込みの「前に」設定し、書き込みの失敗後も残らなければならない。例外によって yargs の汎用的な
    // 終了コード 1 に格下げされてはならない。
    armChild(0, {
      event: 'REQUEST_CHANGES',
      verdictLine: 'Verdict: Request changes',
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw new Error('EPIPE');
    });

    await runHandler({ 'fail-on': 'request-changes' });

    expect(process.exitCode).toBe(3);
  });

  // 【補足】負のタイムアウト値は最低 1 分に切り上げる。59 秒では発動せず、60 秒で発動すること。
  it('clamps a negative timeout to the 1-minute floor', async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    spawnMock.mockImplementation(() => child);

    const done = runHandler({ 'timeout-minutes': -5 });
    // 59 s is under the 1-minute floor — must not fire.
    // 59 秒は 1 分の下限未満——発動してはならない。
    await vi.advanceTimersByTimeAsync(59_000);
    expect(processKill).not.toHaveBeenCalled();
    // Crossing the floor fires the timeout.
    // 下限を越えるとタイムアウトが発動する。
    await vi.advanceTimersByTimeAsync(1_000);
    child.emit('close', null, 'SIGTERM');
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.timedOut).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('floors a zero timeout to 1 minute rather than the 120-minute default', async () => {
    // `|| 120` treats 0 as falsy and would silently substitute the default;
    // an explicit 0 must still reach the Math.max(1, …) floor.
    //
    // 日本語
    // `|| 120` は 0 を falsy として扱い、黙って既定値に置き換えてしまう。明示的な 0 は Math.max(1, …) の
    // 下限処理に届かなければならない。【補足】`??` なら null/undefined だけが既定値になり 0 は残る。
    vi.useFakeTimers();
    const child = new FakeChild();
    spawnMock.mockImplementation(() => child);

    const done = runHandler({ 'timeout-minutes': 0 });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(processKill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    child.emit('close', null, 'SIGTERM');
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.timedOut).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('keeps a stop verdict a concurrent run overwrote before the child exited', async () => {
    // The stop sidecar is the shared per-target name, written with plain
    // `writeFileSync` — no per-run component, no O_EXCL. A concurrent run of
    // the same target truncated-overwrites it with its own runId stamp while
    // this run's child still lives, and the single post-close read then saw
    // the foreign stamp: the runId fence correctly refused it as THIS run's
    // verdict but turned a round the capture decided into "Review did not
    // complete" (exit 1). The window spans the whole child session, so no
    // micro-timing is needed. The capture poll snapshots the sidecar in-run,
    // the same protection the composed verdict gets.
    //
    // 日本語
    // 停止サイドカー（stop sidecar: 「レビュー対象なし」などで停止したことを示すファイル）は対象ごとに共有の
    // 名前で、素の `writeFileSync` で書かれる——実行ごとの名前要素も O_EXCL（排他作成）もない。同じ対象の
    // 並行実行が、この実行の子がまだ生きている間に自分の runId を刻んで上書きしてしまい、`close` 後の 1 回の
    // 読み取りでは他人の刻印が見えていた: runId による弾きはそれを「この」実行の判定として正しく拒否したが、
    // 取得側が判定を下したラウンドを「Review did not complete」（終了コード 1）に変えてしまっていた。この
    // 時間窓は子のセッション全体に及ぶので、微妙なタイミングは不要。取得用ポーリングは実行中にサイドカーを
    // スナップショットする——composed の判定と同じ保護である。
    vi.useFakeTimers();
    let child!: FakeChild;
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        // Step 1: the capture decides nothing to review and writes the stop
        // sidecar, stamped by THIS run; the nothing-open ledger composes a
        // no-event Comment.
        //
        // 日本語
        // Step 1 相当: 取得側が「レビュー対象なし」と判断し、「この」実行の刻印付きで停止サイドカーを書く。
        // 未解決項目のない台帳からは、イベントなしの Comment が composed される。
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
          JSON.stringify({
            reason: 'clean-tree',
            runId: opts.env['QWEN_REVIEW_RUN_ID'],
          }),
          'utf8',
        );
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
          JSON.stringify({
            runId: opts.env['QWEN_REVIEW_RUN_ID'],
            event: 'COMMENT',
            verdictLine: 'Verdict: Comment',
          }),
          'utf8',
        );
        child = new FakeChild();
        return child;
      },
    );

    const done = runHandler();
    // The capture poll snapshots the sidecar while the child still runs...
    // 取得用ポーリングが、子の実行中にサイドカーのスナップショットを取る……
    await vi.advanceTimersByTimeAsync(1_000);
    // ...then a concurrent run of the same target stamps the shared sidecar
    // its own before the child exits.
    //
    // 日本語
    // ……その後、同じ対象の並行実行が、子の終了前に共有サイドカーへ自分の刻印を書き込む。
    writeFileSync(
      join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
      JSON.stringify({
        reason: 'scope-emptied',
        runId: 'another-run',
      }),
      'utf8',
    );
    child.emit('close', 0);
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('COMMENT');
    expect(process.exitCode).toBe(0);
  });

  it('keeps a stop verdict a same-stem cleanup swept before the child exited', async () => {
    // The sibling shape of the overwrite race: the sidecar sits under the
    // same `qwen-review-<target>-` prefix the Step 9 cleanup sweep unlinks,
    // and a same-stem full round can sweep it while the stop round's child
    // is still alive. The in-run snapshot holds the verdict either way.
    //
    // 日本語
    // 上書き競合の兄弟形: サイドカーは Step 9 のクリーンアップが削除する `qwen-review-<target>-` という同じ
    // 接頭辞の下にあり、同じ名前の通常ラウンドが、停止ラウンドの子がまだ生きている間にそれを一掃しうる。
    // どちらの場合も、実行中に取ったスナップショットが判定を保持する。
    vi.useFakeTimers();
    let child!: FakeChild;
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
          JSON.stringify({
            reason: 'clean-tree',
            runId: opts.env['QWEN_REVIEW_RUN_ID'],
          }),
          'utf8',
        );
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
          JSON.stringify({
            runId: opts.env['QWEN_REVIEW_RUN_ID'],
            event: 'COMMENT',
            verdictLine: 'Verdict: Comment',
          }),
          'utf8',
        );
        child = new FakeChild();
        return child;
      },
    );

    const done = runHandler();
    await vi.advanceTimersByTimeAsync(1_000);
    rmSync(join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'));
    child.emit('close', 0);
    await done;

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('COMMENT');
    expect(process.exitCode).toBe(0);
  });

  it('reads a stop written and closed BEFORE the first poll tick', async () => {
    // The cleanup-before-first-poll window (human review on #9659): the PR
    // stop path writes the sidecar and runs cleanup in the same breath, and
    // the parent's first in-run poll is up to 250 ms away. cleanup now
    // SPARES the current run's sidecar (pinned in cleanup.test), so the
    // post-close fallback must be able to read the decision with ZERO timer
    // advance — the existing race arms all advance 1000 ms first, which is
    // exactly how this window went unpinned.
    //
    // 日本語
    // 最初のポーリング前にクリーンアップされる時間窓（#9659 での人間のレビュー指摘）: PR の停止経路は
    // サイドカーを書いてすぐにクリーンアップを実行し、親の最初の実行中ポーリングは最大 250 ms 後。現在の
    // cleanup は現在の実行のサイドカーを残す（cleanup.test で固定）ので、`close` 後のフォールバックは
    // タイマーを一切進めずに判定を読めなければならない——既存の競合テストはどれも先に 1000 ms 進めており、
    // この時間窓が固定されずにいたのはまさにそのため。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        mkdirSync(REVIEW_TMP_DIR, { recursive: true });
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
          JSON.stringify({
            reason: 'clean-tree',
            runId: opts.env['QWEN_REVIEW_RUN_ID'],
          }),
          'utf8',
        );
        writeFileSync(
          join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
          JSON.stringify({
            runId: opts.env['QWEN_REVIEW_RUN_ID'],
            event: 'COMMENT',
            verdictLine: 'Verdict: Comment',
          }),
          'utf8',
        );
        // Close synchronously on the next microtask — before ANY timer.
        // 次のマイクロタスクで同期的に close する——どのタイマーよりも前に。
        // 【補足】queueMicrotask は現在の処理の直後（setTimeout/setImmediate より先）に実行される。
        queueMicrotask(() => child.emit('close', 0));
        return child;
      },
    );

    await runHandler();

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  it('gates a stop round through its COMPOSED verdict — the #9908 path', async () => {
    // Step 1's stop branches now compose a real verdict when the ledger
    // holds open Criticals (deduced dispositions on the incremental stops,
    // judged on clean-tree). The parent needs no new plumbing: the composed
    // artifact rides the same name a full round writes, so a standing
    // blocker exits 3 under --fail-on and a cleared one comments to exit 0.
    //
    // 日本語
    // Step 1 の停止分岐は、台帳に未解決の Critical があるとき本物の判定を composed するようになった
    // （増分停止では推論した処分、clean-tree では判定済み）。親側には新しい配管は不要: composed の成果物は
    // 通常ラウンドが書くのと同じ名前を使うので、残っているブロッカーは --fail-on 指定時に終了コード 3 に
    // なり、解消済みなら Comment で終了コード 0 になる。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        setImmediate(() => {
          mkdirSync(REVIEW_TMP_DIR, { recursive: true });
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
            JSON.stringify({
              reason: 'unchanged-since-last-round',
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
            }),
            'utf8',
          );
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
            JSON.stringify({
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
              event: 'REQUEST_CHANGES',
              verdictLine: 'Verdict: Request changes — R1-1 still stands',
            }),
            'utf8',
          );
          child.emit('close', 0);
        });
        return child;
      },
    );

    await runHandler({ 'fail-on': 'request-changes' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('REQUEST_CHANGES');
    expect(process.exitCode).toBe(3);
  });

  it('exits 0 under --fail-on for a nothing-open stop round that composed', async () => {
    // Every decided stop composes a verdict now — a nothing-open ledger
    // composes a no-event Comment (SKILL Step 1's stop branches) — so the
    // composed artifact, not the sidecar alone, completes the round. The
    // gate still fires only on a composed REQUEST_CHANGES.
    //
    // 日本語
    // 判定の下った停止はすべて判定を composed するようになった——未解決項目のない台帳はイベントなしの
    // Comment を composed する（SKILL の Step 1 の停止分岐）——ので、ラウンドを完了させるのはサイドカー
    // 単体ではなく composed の成果物。ゲートが発動するのは composed された REQUEST_CHANGES のときだけ。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        setImmediate(() => {
          mkdirSync(REVIEW_TMP_DIR, { recursive: true });
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
            JSON.stringify({
              reason: 'clean-tree',
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
            }),
            'utf8',
          );
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
            JSON.stringify({
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
              event: 'COMMENT',
              verdictLine: 'Verdict: Comment',
            }),
            'utf8',
          );
          child.emit('close', 0);
        });
        return child;
      },
    );

    await runHandler({ 'fail-on': 'request-changes' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBe('COMMENT');
    expect(process.exitCode).toBe(0);
  });

  it('exits 1 when a decided stop never composed a verdict — the refused re-rule', async () => {
    // The consumption gap: a re-rule the compose gate refused leaves a stop
    // sidecar with NO composed artifact while the cache ledger still holds
    // its open Criticals. That shape must read as "no verdict" (exit 1),
    // never exit 0 under --fail-on like a clean stop.
    //
    // 日本語
    // 消費側の抜け穴: compose ゲートが拒否した再判定（re-rule）は、composed の成果物なしで停止サイドカーだけを
    // 残し、キャッシュの台帳には未解決の Critical が残ったままになる。この形は「判定なし」（終了コード 1）と
    // 読まなければならず、クリーンな停止のように --fail-on 指定時に終了コード 0 になってはならない。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        setImmediate(() => {
          mkdirSync(REVIEW_TMP_DIR, { recursive: true });
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
            JSON.stringify({
              reason: 'unchanged-since-last-round',
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
            }),
            'utf8',
          );
          child.emit('close', 0);
        });
        return child;
      },
    );

    await runHandler({ 'fail-on': 'request-changes' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.event).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  it('a PR stop exits 0 over the PR cache’s open Criticals — disclosed residual', async () => {
    // The PR stops (up-to-date, empty-diff) write ONLY the stop sidecar —
    // they consume no plan, so compose-review's stopReRule grant is
    // unreachable there and no verdict composes: a gate-only re-run exits 0
    // even when the PR cache still holds open Criticals. The capture stops
    // compose a re-rule; this test pins the residual the exit-contract
    // comment discloses (#9908 tracks the capture stops only).
    //
    // 日本語
    // PR の停止（up-to-date、empty-diff）は停止サイドカー「だけ」を書く——plan を消費しないので、そこでは
    // compose-review の stopReRule による許可に到達できず、判定は composed されない: ゲート目的の再実行は、
    // PR のキャッシュに未解決の Critical が残っていても終了コード 0 になる。取得側の停止は再判定を compose
    // する。このテストは、終了コードの契約に関するコメントが開示している残存リスクを固定する（#9908 が
    // 追跡しているのは取得側の停止だけ）。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        setImmediate(() => {
          mkdirSync(REVIEW_TMP_DIR, { recursive: true });
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-pr-9014-stop.json'),
            JSON.stringify({
              reason: 'up-to-date',
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
            }),
            'utf8',
          );
          child.emit('close', 0);
        });
        return child;
      },
    );

    await runHandler({ target: '9014', 'fail-on': 'request-changes' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(true);
    expect(result.event).toBeNull();
    expect(process.exitCode).toBe(0);
  });

  it('refuses the sidecar-alone completion on a LOCAL target wearing a PR reason', async () => {
    // The exemption above is keyed on the TARGET CLASS beside the reason
    // string: capture-local stamps only the three decided reasons, so a
    // local sidecar wearing `up-to-date` is a forged or drifted stamp —
    // completing on it would let the local cache's open Criticals slip an
    // exit 0 with no composed artifact at all.
    //
    // 日本語
    // 上の例外は、理由の文字列と並んで「ターゲットの種類」をキーにしている: capture-local が刻むのは判定の
    // 下った 3 つの理由だけなので、`up-to-date` を名乗るローカルのサイドカーは偽造かずれた刻印——それで
    // 完了扱いにすると、composed の成果物がまったくないまま、ローカルキャッシュの未解決 Critical をすり抜けて
    // 終了コード 0 になってしまう。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        setImmediate(() => {
          mkdirSync(REVIEW_TMP_DIR, { recursive: true });
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
            JSON.stringify({
              reason: 'up-to-date',
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
            }),
            'utf8',
          );
          child.emit('close', 0);
        });
        return child;
      },
    );

    await runHandler({ 'fail-on': 'request-changes' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.event).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  it('reads an unstamped composed artifact as no verdict — the fence the sidecar has', async () => {
    // A file at the composed name without this run's stamp is not this
    // run's verdict: a child that skipped compose-review and wrote the
    // artifact by hand — or a concurrent same-stem run's leftover inside
    // the mtime window — must not decide this run's exit code.
    //
    // 日本語
    // この実行の刻印がない composed 名のファイルは、この実行の判定ではない: compose-review を飛ばして手で
    // 成果物を書いた子や、mtime の時間窓内に残っていた同名の並行実行の残骸が、この実行の終了コードを決めては
    // ならない。
    spawnMock.mockImplementation(
      (
        _cmd: unknown,
        _argv: unknown,
        opts: { env: Record<string, string> },
      ) => {
        const child = new FakeChild();
        setImmediate(() => {
          mkdirSync(REVIEW_TMP_DIR, { recursive: true });
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-stop.json'),
            JSON.stringify({
              reason: 'unchanged-since-last-round',
              runId: opts.env['QWEN_REVIEW_RUN_ID'],
            }),
            'utf8',
          );
          // No runId stamp: the hand-written shape the fence exists for.
          // runId の刻印なし: この弾き（fence）が対象とする、手書きの形。
          writeFileSync(
            join(REVIEW_TMP_DIR, 'qwen-review-local-composed.json'),
            JSON.stringify({
              event: 'COMMENT',
              verdictLine: 'Verdict: Comment',
            }),
            'utf8',
          );
          child.emit('close', 0);
        });
        return child;
      },
    );

    await runHandler({ 'fail-on': 'request-changes' });

    const result = JSON.parse(outs.join(''));
    expect(result.completed).toBe(false);
    expect(result.event).toBeNull();
    expect(process.exitCode).toBe(1);
  });
});

// 【補足】末尾のバックスラッシュの扱い。POSIX ではバックスラッシュは普通のファイル名文字なので、区切り
// 文字として削ってはならない（子プロセス側の命名と一致させるため）。
describe('classifyRunTarget — a trailing backslash is a POSIX filename character', () => {
  it('keeps the backslash: the child derivation never strips it', () => {
    // The trim used to strip trailing backslashes too, but the child's
    // `sourcePath` derivation (`repoRelativeOf` → `safeTarget`) never does,
    // and on POSIX a backslash is an ordinary filename character: for a file
    // literally named `notes\` the parent pinned `qwen-review-notes-…` while
    // every child artifact carried `notes_` — the review ran (and with
    // --comment posted) while the parent reported no verdict, every run, for
    // that target. Only forward slashes are separators both sides strip.
    //
    // 日本語
    // 以前のトリム処理は末尾のバックスラッシュも削っていたが、子の `sourcePath` の導出（`repoRelativeOf` →
    // `safeTarget`）は決して削らず、POSIX ではバックスラッシュは普通のファイル名文字: 文字どおり `notes\` と
    // いう名前のファイルに対し、親は `qwen-review-notes-…` に固定し、子の成果物はすべて `notes_` を持っていた
    // ——レビューは実行され（--comment なら投稿もされ）たのに、そのターゲットでは毎回、親が「判定なし」と
    // 報告していた。両側が削る区切り文字はスラッシュ（/）だけ。
    expect(classifyRunTarget('notes\\')).toEqual({
      kind: 'file',
      base: 'notes_',
    });
    // A tab-completed trailing separator still classifies:
    // タブ補完で付いた末尾の区切り文字は引き続き正しく分類される:
    expect(classifyRunTarget('src/')).toEqual({ kind: 'file', base: 'src' });
  });
});

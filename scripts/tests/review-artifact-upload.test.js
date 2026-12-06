/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Cross-file guard for the 'Stage review artifacts' / 'Upload review
// artifacts' steps in qwen-code-pr-review.yml. The find patterns there are
// one side of a naming contract whose other side is the review CLI —
// `reportPatternFor` / `composedNameFor` in run.ts, the cost-ledger name in
// SKILL.md. With `if-no-files-found: 'ignore'` + `continue-on-error: true`,
// a rename on EITHER side silently empties the artifact and the body's
// "…and N more (see the run report)" pointer becomes a dead end again with
// no red check anywhere — the failure mode the steps exist to eliminate.
//
// 日本語
// qwen-code-pr-review.yml の「Stage review artifacts」「Upload review artifacts」ステップを
// 複数ファイルにまたがって守るテスト。ワークフロー内の find パターンは命名規約（naming contract）の
// 片側で、もう片側は review CLI（run.ts の `reportPatternFor` / `composedNameFor`、SKILL.md の
// コストレジャー名）にある。`if-no-files-found: 'ignore'` と `continue-on-error: true` の組み合わせでは、
// どちらか一方で名前を変えるとアーティファクトが黙って空になり、PR 本文の
// 「…ほか N 件（実行レポート参照）」という案内が再び行き止まりになる。しかもどこにも赤いチェックが
// 出ない。これこそ、これらのステップが解消するために存在する失敗パターンである。
//
// 【補足】このファイルの役割:
// - ワークフロー YAML をテキスト／パース済みオブジェクトの両方で読み、find パターンや upload 設定を抽出して
//   CLI 側の定数（packages/cli/src/commands/review/lib/paths.ts の REVIEWS_DIR / REVIEW_TMP_DIR）や
//   ドキュメント（persistence.md）と照合する（前半の describe）。
// - 「Stage review artifacts」の run スクリプトを実際に bash で実行し、フィクスチャのファイル群から
//   正しいファイルだけがステージされることを確かめる（後半の describe）。
// - セキュリティ面（PR 作成者が制御できる worktree を読まない、シンボリックリンクを辿らない、
//   改行入りファイル名でワークフローコマンドを偽造させない）も検証する。
// - 実行は `npm run test:scripts:unit`（scripts/tests/vitest.config.ts）。パスはリポジトリルート相対。

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';
import {
  REVIEW_TMP_DIR,
  REVIEWS_DIR,
} from '../../packages/cli/src/commands/review/lib/paths.js';

const workflowText = readFileSync(
  '.github/workflows/qwen-code-pr-review.yml',
  'utf8',
);
const workflow = parse(workflowText);
const runTs = readFileSync('packages/cli/src/commands/review/run.ts', 'utf8');
// The doc side of the contract lives in the persistence reference since
// the skill's Step 8 was extracted there: the findings name, the cost
// ledger, the retention window, and the deferred-marker literal.
//
// 日本語
// 規約のドキュメント側は、スキルの Step 8 が切り出されて以来 persistence の参照文書にある。
// findings のファイル名、コストレジャー、保持期間、deferred マーカーのリテラルがそこに書かれている。
const skillMd = readFileSync(
  'packages/core/src/skills/bundled/review/references/persistence.md',
  'utf8',
);

// 【補足】同じワークフローを 2 通りに扱う:
// - stageBlock / uploadBlock: workflow-helpers.js で切り出した YAML の生テキスト（文字列検索用）。
// - stageStep / uploadStep: yaml パーサーで得たオブジェクト（`run` や `if` などの値を直接参照する用）。
const reviewJob = getWorkflowJob(workflowText, 'review-pr');
const stageBlock = getWorkflowStep(reviewJob, 'Stage review artifacts');
const uploadBlock = getWorkflowStep(reviewJob, 'Upload review artifacts');
const reviewSteps = workflow.jobs['review-pr'].steps;
const stageStep = reviewSteps.find((s) => s.name === 'Stage review artifacts');
const uploadStep = reviewSteps.find(
  (s) => s.name === 'Upload review artifacts',
);

// The two find directories are the CLI's own constants — a rename on
// EITHER side must fail here, not silently empty the artifact (the
// cleanup-workflow test pins the same contract for the sweep steps).
//
// 日本語
// 2 つの find 対象ディレクトリは CLI 自身の定数である。どちらの側で名前を変えても、アーティファクトが
// 黙って空になるのではなく、ここで失敗しなければならない（cleanup ワークフローのテストも、掃除ステップに
// ついて同じ規約を固定している）。
// 【補足】toPosix は Windows 区切り `\` を `/` に変換、escapeRe は正規表現の特殊文字をエスケープする。
const toPosix = (value) => value.replace(/\\/g, '/');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Each find command's `-name` operands, per directory, with the PR number
// bound — the two finds scope their patterns to their own tree, and a
// fixture is only a valid (or invalid) match against the find that would
// see it.
//
// 日本語
// 各 find コマンドの `-name` オペランドを、ディレクトリごとに、PR 番号を埋め込んだ形で取り出す。
// 2 つの find はそれぞれ自分のツリーにパターンを限定しているので、フィクスチャが一致するか（しないか）は
// そのファイルを実際に見る find に対してだけ意味がある。
// 【補足】例: stageBlock 内の `find .qwen/reviews -maxdepth 1 -type f \( -name "*-pr-${PR_NUMBER}.*" ... -exec`
// から `-name "..."` を正規表現で抜き出し、`s.slice(7, -1)` で `-name "` と末尾の `"` を除き、
// `${PR_NUMBER}` を '42' に置換して `*-pr-42.*` のようなパターンにする。
// `?.[1] ?? ''` はマッチしなければ空文字列にする書き方（Java の Optional.map(...).orElse("") に近い）。
const findCmdOf = (dir) =>
  stageBlock.match(
    new RegExp(`find ${escapeRe(toPosix(dir))} ([\\s\\S]*?)-exec`),
  )?.[1] ?? '';
const operandsOf = (dir) =>
  findCmdOf(dir)
    .match(/-name "([^"]+)"/g)
    ?.map((s) => s.slice(7, -1).replaceAll('${PR_NUMBER}', '42')) ?? [];
const reviewsPatterns = operandsOf(REVIEWS_DIR);
const tmpPatterns = operandsOf(REVIEW_TMP_DIR);

// Minimal fnmatch for the workflow's patterns: `*` and literals only, no
// character classes — and `find -name` matches the basename, which is what
// every fixture below is.
//
// 日本語
// ワークフローのパターン用の最小限の fnmatch（シェルのワイルドカード照合）。`*` とリテラルだけを扱い、
// 文字クラスは扱わない。`find -name` はベース名（ファイル名部分）と照合するので、下のフィクスチャも
// すべてベース名にしている。
// 【補足】パターンを `*` で分割し、各部分をエスケープしてから `.*` で連結し、前後を `^...$` で囲んだ
// 正規表現に変換している。
const fnmatch = (pattern, name) =>
  new RegExp(`^${pattern.split('*').map(escapeRe).join('.*')}$`).test(name);
const inReviews = (name) => reviewsPatterns.some((p) => fnmatch(p, name));
const inTmp = (name) => tmpPatterns.some((p) => fnmatch(p, name));

// The findings artifact's name has no code constant — the persistence
// reference's prose is its only producer-side authority. Bind the
// documented template to this test's PR number and match THAT against the
// find patterns (the pin below holds the template to the doc), so a rename
// on either side fails here instead of silently emptying the artifact.
//
// 日本語
// findings アーティファクトの名前にはコード上の定数がなく、生成側の根拠は persistence 参照文書の
// 文章だけである。そこで文書に書かれたテンプレートにこのテストの PR 番号を当てはめ、それを find
// パターンと照合する（テンプレート自体が文書と一致することは下のテストで固定する）。こうすれば、
// どちらで名前を変えても、アーティファクトが黙って空になるのではなくここで失敗する。
const findingsTemplate = 'qwen-review-{target}-findings.json';
const findingsName = findingsTemplate.replace('{target}', 'pr-42');

const bashAvailable = spawnSync('bash', ['--version']).status === 0;
// The fixture-driven tests create filenames only the POSIX lanes allow
// (LF, `:`) and symlinks — both un-creatable on the Windows lane, where
// this suite still runs (the Windows runner image puts Git Bash on PATH,
// so `bashAvailable` alone does not gate them out). Gate on the CAPABILITY,
// not the platform: the production step is Linux-only, so the tests probe
// what they need instead of naming an OS.
//
// 日本語
// フィクスチャを使うテストは、POSIX 環境でしか作れないファイル名（改行 LF や `:` を含む名前）と
// シンボリックリンクを作る。どちらも Windows レーンでは作れないが、このスイートは Windows でも動く
// （Windows ランナーのイメージは PATH に Git Bash を含むので、`bashAvailable` だけでは除外できない）。
// そこでプラットフォーム名ではなく「その機能が使えるか」で判定する。本番のステップは Linux 専用なので、
// テストは OS 名を指定するのではなく必要な機能を実際に試す。
// 【補足】`(() => { ... })()` は即時実行関数（IIFE）。モジュール読み込み時に 1 回だけ実行し、
// 一時ディレクトリで実際に作成を試して true/false を得る。
const newlineNamesWork = (() => {
  const d = mkdtempSync(join(tmpdir(), 'probe-nl-'));
  try {
    writeFileSync(join(d, 'a\nb'), '');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();
const symlinksWork = (() => {
  const d = mkdtempSync(join(tmpdir(), 'probe-sl-'));
  try {
    const target = join(d, 't');
    writeFileSync(target, '');
    symlinkSync(target, join(d, 'l'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();
/** Run the stage step's extracted script against a fixture tree. （stage ステップから取り出したスクリプトを、フィクスチャのツリーに対して実行する。） */
// 【補足】GitHub Actions のランナーを模して、最小限の環境変数（PATH, RUNNER_TEMP, PR_NUMBER,
// GITHUB_OUTPUT）だけを渡して bash -c で実行する。戻り値は spawnSync の結果（status, stdout 等）。
const runStageStep = (cwd, runnerTemp, prNumber) => {
  // The step writes the minted staging dir to $GITHUB_OUTPUT for the
  // upload step to read; give the extracted run a file for that channel.
  // （ステップは作成したステージング用ディレクトリを $GITHUB_OUTPUT に書き、upload ステップがそれを読む。
  // 取り出して実行する際にも、その受け渡し用のファイルを用意する。）
  const githubOutput = join(runnerTemp, 'gho');
  writeFileSync(githubOutput, '');
  return spawnSync(
    'bash',
    // The run block spells the staging dir with the runner CONTEXT, so the
    // extracted script needs the expression bound before bash can run it —
    // the same value the runner would interpolate from RunnerContext.
    //
    // 日本語
    // run ブロックはステージングディレクトリを runner コンテキスト（`${{ runner.temp }}`）で書いているので、
    // bash で実行する前にこの式を値に置き換える必要がある。ランナーが RunnerContext から埋め込むのと同じ値を使う。
    ['-c', stageStep.run.replaceAll('${{ runner.temp }}', runnerTemp)],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: runnerTemp,
        PR_NUMBER: prNumber,
        GITHUB_OUTPUT: githubOutput,
      },
      encoding: 'utf8',
    },
  );
};

// 【補足】前半: ワークフローの静的な設定（YAML の文字列・値）と CLI／ドキュメントの命名規約の整合を検証する。
describe('review artifact upload — naming contract', () => {
  // 【補足】パターン抽出そのものが成功しているかの前提チェック。抽出が空だと後続テストが
  // 「何とも比較しない」状態で緑になってしまうため、件数まで確認する。
  it('extracts the stage patterns from the workflow', () => {
    expect(stageBlock).not.toBe('');
    expect(uploadBlock).not.toBe('');
    // .qwen/reviews: report-or-artifact plus the cost ledger. .qwen/tmp:
    // the side-file prefix. A rename of the workflow's find directories
    // away from the CLI constants empties these lists — and with
    // `if-no-files-found: 'ignore'` nothing else would raise a signal.
    //
    // 日本語
    // .qwen/reviews 側: レポート（またはアーティファクト）用とコストレジャー用の 2 パターン。
    // .qwen/tmp 側: サイドファイルの接頭辞の 1 パターン。ワークフローの find ディレクトリが CLI の定数と
    // ずれるとこれらのリストは空になり、`if-no-files-found: 'ignore'` の下では他に何も警告が出ない。
    expect(reviewsPatterns.length).toBe(2);
    expect(tmpPatterns.length).toBe(1);
    expect(stageBlock).toContain(`find ${toPosix(REVIEWS_DIR)} `);
    expect(stageBlock).toContain(`find ${toPosix(REVIEW_TMP_DIR)} `);
  });

  // 【補足】it.each([...]) は配列の各要素でテストを 1 件ずつ生成する（JUnit の @ParameterizedTest に相当）。
  // テスト名の `%s` に要素が入る。ここでは「ステージされるべき」ファイル名を列挙する（正のケース）。
  it.each([
    // reportPatternFor(pr): `<date>-<time>-pr-<n>.md` under .qwen/reviews/.
    // （reportPatternFor(pr) が生成する、.qwen/reviews/ 配下のレポート名。）
    '2026-08-23-120000-pr-42.md',
    // save-artifact reuses the report stem with .json (SKILL.md Step 8).
    // （save-artifact はレポートと同じ語幹に .json を付けて使う（SKILL.md Step 8）。）
    '2026-08-23-120000-pr-42.json',
    // cost-ledger --out: `.qwen/reviews/<report>-cost-ledger.json`.
    // （cost-ledger --out の出力先。）
    '2026-08-23-120000-pr-42-cost-ledger.json',
  ])('stages the durable record %s', (name) => {
    expect(inReviews(name)).toBe(true);
  });

  it.each(['qwen-review-pr-42-composed.json', findingsName])(
    'stages the main-checkout side file %s',
    (name) => {
      expect(inTmp(name)).toBe(true);
    },
  );

  // 【補足】ここからは「ステージされてはならない」紛らわしい名前（負のケース）。
  // パターンが緩すぎて他 PR のファイルまで拾わないことを確かめる。
  it.each([
    // A near PR number must not ride the pattern — `-pr-42.` is not a
    // substring of `-pr-421.`, and `pr-42-` is not a prefix of `pr-421-`.
    // （似た PR 番号がパターンに紛れ込んではならない。`-pr-42.` は `-pr-421.` の部分文字列ではなく、
    // `pr-42-` は `pr-421-` の接頭辞ではない。）
    '2026-08-23-120000-pr-421.md',
    '2026-08-23-120000-pr-421-cost-ledger.json',
    // A local run's report is not this PR's.
    // （ローカル実行のレポートはこの PR のものではない。）
    '2026-08-23-120000-local.md',
  ])('rejects the reviews near-miss %s', (name) => {
    expect(inReviews(name)).toBe(false);
  });

  it.each([
    'qwen-review-pr-421-findings.json',
    // The worktree lease file shares the prefix family but is not a record.
    // （worktree のリースファイルは同系統の接頭辞を持つが、記録ではない。）
    'qwen-review-lease-pr-42.json',
  ])('rejects the tmp near-miss %s', (name) => {
    expect(inTmp(name)).toBe(false);
  });

  it('pins the CLI side of the contract the patterns were derived from', () => {
    // A rename in run.ts or SKILL.md must fail HERE, not in a silent empty
    // artifact on the next run.
    // （run.ts や SKILL.md での名前変更は、次の実行で黙って空のアーティファクトになるのではなく、ここで失敗させる。）
    // 【補足】run.ts のソース文字列そのものに、テンプレートリテラルの形や正規表現の形が含まれるかを見ている。
    expect(runTs).toContain('qwen-review-pr-${cls.number}-composed.json');
    expect(runTs).toContain('-pr-${cls.number}\\\\.md$');
    expect(skillMd).toContain('-cost-ledger.json');
    expect(skillMd).toContain(findingsTemplate);
  });

  it('never reads the contributor-controlled worktree, and stages regular files only', () => {
    // The review worktree is a checkout of the PR head: a force-committed
    // symlink there is followed by upload-artifact (exfiltration), a
    // force-committed regular file is a forged record entry. The stage step
    // must not reference it, and the upload must read only the staging dir.
    //
    // 日本語
    // review 用 worktree は PR の head をチェックアウトしたもの（つまり PR 作成者が中身を制御できる）。
    // そこに強制コミットされたシンボリックリンクがあると upload-artifact がそれを辿ってしまい（情報の持ち出し
    // ＝exfiltration）、強制コミットされた通常ファイルは偽造された記録になる。stage ステップはそこを参照しては
    // ならず、upload はステージングディレクトリだけを読まなければならない。
    expect(stageBlock).not.toContain('.qwen/tmp/review-pr-');
    expect(uploadBlock).not.toContain('.qwen');
    // `-type f` without any follow mode: a planted symlink never matches.
    // Excluding only `-L` leaves `-follow` (and `-H`, which follows
    // command-line arguments) free to smuggle the same behaviour in.
    //
    // 日本語
    // `-type f` をリンク追跡モードなしで使えば、仕込まれたシンボリックリンクはマッチしない。`-L` だけを禁止しても、
    // `-follow`（やコマンドライン引数のリンクを辿る `-H`）で同じ挙動を持ち込めるので、これらもすべて禁止する。
    expect(stageBlock).toContain('-type f');
    expect(stageBlock).not.toMatch(/(^|\s)-(L|H|follow)(\s|$)/m);
    // The .qwen/tmp find's containment is ITS OWN `-maxdepth 1` (pinned to
    // that find, not the block): without it, find descends into the
    // worktree checkout living under that same tree. The reviews find has
    // no such subtree, so only the tmp find's flag load-bears.
    //
    // 日本語
    // .qwen/tmp の find を範囲内に閉じ込めているのは、その find 自身の `-maxdepth 1` である（ブロック全体
    // ではなくその find に対して固定する）。これがないと、同じツリーの下にある worktree のチェックアウトまで
    // 降りていってしまう。reviews 側の find にはそのようなサブツリーがないので、効いているのは tmp 側だけ。
    expect(findCmdOf(REVIEW_TMP_DIR)).toContain('-maxdepth 1');
    // The stage dir is a fresh per-run mktemp under runner.temp, and the
    // upload reads ONLY the path the stage step outputs — never a fixed
    // path. A fixed staging path on this pool can arrive pre-occupied by
    // foreign-uid residue a previous (root, containerised) job left in
    // RUNNER_TEMP and this job cannot remove; the unconditional upload
    // would then publish that residue as this run's record. The mktemp
    // name is unpredictable and minted 0700 for the runner user, and the
    // wiring below is the one join that keeps the residue unread: the
    // emitted output name and the upload's interpolation of it must agree
    // exactly, or the upload either reads a constant again or nothing.
    //
    // 日本語
    // ステージングディレクトリは runner.temp 配下に実行ごとに mktemp で新しく作られ、upload は stage ステップが
    // 出力したパスだけを読む（固定パスは使わない）。このランナープールでは、固定のステージングパスに、以前の
    // （root 権限・コンテナ内で動いた）ジョブが RUNNER_TEMP に残した、別 uid の残骸が既に存在することがあり、
    // このジョブでは削除できない。無条件に実行される upload は、その残骸をこの実行の記録として公開してしまう。
    // mktemp の名前は予測不能で、ランナーユーザー用に 0700 で作られる。下の結線が残骸を読ませない唯一の
    // 接点である。出力名と、upload 側でのその埋め込みが完全に一致しないと、upload は再び定数パスを読むか、
    // 何も読まないかのどちらかになる。
    // 【補足】確認する結線: stage ステップの id が 'stage' → `echo "dir=..." >> $GITHUB_OUTPUT` で出力 →
    // upload の `path:` が `${{ steps.stage.outputs.dir }}` で参照。
    expect(stageStep.id).toBe('stage');
    expect(stageBlock).toContain(
      'STAGE="$(mktemp -d "${{ runner.temp }}/qwen-review-upload.XXXXXX")"',
    );
    expect(stageBlock).toContain('echo "dir=${STAGE}" >> "${GITHUB_OUTPUT}"');
    const uploadPath = uploadBlock.match(/path: '([^']+)'/)?.[1] ?? '';
    expect(uploadPath).toBe('${{ steps.stage.outputs.dir }}');
    // No constant path for the upload to fall back to.
    // （upload がフォールバックできる定数パスが存在しないこと。）
    expect(uploadBlock).not.toContain('runner.temp');
    expect(uploadBlock).not.toContain('qwen-review-upload');
  });

  it('names the artifact per attempt and states its retention', () => {
    // Re-runs keep the run_id: without the attempt suffix the second
    // attempt 409s and the stale first-attempt record survives.
    //
    // 日本語
    // 再実行（re-run）でも run_id は変わらない。試行番号の接尾辞がないと、2 回目の試行のアップロードは
    // 409（名前の衝突）で失敗し、1 回目の古い記録が残ってしまう。
    expect(uploadBlock).toContain('${{ github.run_attempt }}');
    expect(uploadBlock).toContain('retention-days: 90');
    // The persistence reference promises the same window beside the
    // overflow pointer, and its own test pins the promise against the
    // doc's text alone — join the two sides here, so an edit on either
    // fails against the other instead of leaving the promise describing a
    // different artifact.
    //
    // 日本語
    // persistence 参照文書は、あふれた件数の案内の横で同じ保持期間を約束しており、その文書側のテストは文書の
    // 文面だけで約束を固定している。ここで両側を結び付け、どちらかを編集すると他方と食い違って失敗するようにする。
    // そうしないと、約束が別のアーティファクトを説明したまま残ってしまう。
    const days = uploadBlock.match(/retention-days: (\d+)/)?.[1] ?? '';
    expect(skillMd).toContain(`${days}-day retention window`);
  });

  it('keeps the deferred-marker literal joined between the emitter and the doc', () => {
    // The collector the marker exists for learns the literal from the
    // persistence reference; a rename in the emitter must not leave the
    // doc — and every collector reading it — grepping a string the body
    // no longer emits. Extract from the EMITTER (the literal heading its
    // block), not from anywhere in the file: a stale comment mentioning
    // the old literal must not satisfy this pin while the body emits the
    // new one.
    //
    // 日本語
    // このマーカーを使う収集処理（collector）は、そのリテラルを persistence 参照文書から知る。生成側
    // （emitter）で名前を変えたときに、文書と、それを読むすべての収集処理が、本文にもう出力されない文字列を
    // grep し続ける状態を残してはならない。リテラルはファイル中の任意の場所ではなく生成側（ブロックの先頭に
    // 出力されるリテラル）から抽出する。古いリテラルに触れた古いコメントが、本文は新しいリテラルを出している
    // のにこの固定を満たしてしまうことを防ぐため。
    // 【補足】compose-review.ts のソース中の `<!-- qwen-review-xxx -->\n\nDeferred under ...` という並びを
    // 正規表現で探す（ソース上では `\n` がエスケープされた文字列なので正規表現側は `\\n`）。
    const composeTs = readFileSync(
      'packages/cli/src/commands/review/compose-review.ts',
      'utf8',
    );
    const emitted = composeTs.match(
      /<!-- (qwen-review-[a-z-]+) -->\\n\\nDeferred under the convergence posture/,
    )?.[1];
    expect(emitted).toBe('qwen-review-deferred');
    expect(skillMd).toContain(`<!-- ${emitted} -->`);
  });

  it('runs on the failure and cancellation paths it exists for', () => {
    // Actions' default success() condition would skip both steps once any
    // earlier step fails — and the killed/failed runs are exactly the runs
    // whose record the steps preserve.
    //
    // 日本語
    // GitHub Actions の既定条件 success() のままだと、前のステップが 1 つでも失敗すると両ステップとも
    // スキップされる。しかし、強制終了・失敗した実行こそ、これらのステップが記録を残すべき実行である。
    expect(stageStep.if).toBe('always()');
    expect(uploadStep.if).toBe('always()');
  });

  it('keeps the agent away from the runner command files and the step PATH', () => {
    // The stage step's guards assume a trusted interpreter, PATH and env —
    // but the no-sandbox review agent can append to $GITHUB_PATH (prepended
    // for every later step, shell lookup included), write $GITHUB_ENV, and
    // drop shims into agent-writable prepended dirs. The dependency is
    // closed, not patched per bypass: the agent's command files are
    // invocation-scoped decoys (the real ones stay empty no matter how the
    // step dies), and the stage step pins an absolute shell and a known
    // PATH so prepended shims resolve nothing.
    //
    // 日本語
    // stage ステップの安全策は、インタプリタ・PATH・環境変数が信頼できることを前提にしている。しかし
    // サンドボックスなしで動く review エージェントは、$GITHUB_PATH に追記でき（以後の全ステップで PATH の先頭に
    // 追加され、シェルの探索にも効く）、$GITHUB_ENV に書き込め、エージェントが書けるディレクトリにシム（shim、
    // 本物のコマンドになりすます小さな実行ファイル）を置ける。この依存は抜け道ごとに塞ぐのではなく根本から断つ。
    // エージェントに渡すコマンドファイルは呼び出し単位のおとり（decoy）にし（ステップがどう終わっても本物は
    // 空のまま）、stage ステップはシェルを絶対パスで指定し PATH も既知の値に固定するので、先頭に追加された
    // シムは何も解決できない。
    // 【補足】AI エージェントがプロンプトインジェクション（prompt injection）で乗っ取られても、後続ステップを
    // 汚染できないようにするための多層防御。
    const runStep = reviewSteps.find((s) => s.name === 'Run review');
    expect(runStep).toBeDefined();
    expect(runStep.run).toContain('GITHUB_PATH="$PROXY_BIN/decoy.github-path"');
    expect(runStep.run).toContain('GITHUB_ENV="$PROXY_BIN/decoy.github-env"');
    // All four runner command files are decoyed — aligned with the copy in
    // resolve-pr's 'Resolve conflicts'; edit the pins together with it.
    // （ランナーの 4 つのコマンドファイルすべてをおとりにする。resolve-pr の「Resolve conflicts」にある
    // 同じ処理と揃えているので、固定を変えるときは一緒に編集すること。）
    expect(runStep.run).toContain(
      'GITHUB_OUTPUT="$PROXY_BIN/decoy.github-output"',
    );
    expect(runStep.run).toContain(
      'GITHUB_STEP_SUMMARY="$PROXY_BIN/decoy.github-step-summary"',
    );
    expect(runStep.run).not.toContain(': > "$GITHUB_PATH"');
    expect(stageStep.shell).toContain('/bin/bash');
    expect(stageBlock).toContain('PATH=/usr/bin:/bin');
  });
});

// 【補足】後半: ワークフローの stage ステップの run スクリプトを実際に bash で実行し、振る舞いを検証する。
describe('review artifact upload — the stage step, extracted and run', () => {
  // 【補足】PR 番号が空（解決できなかった）ときのガード終了（guard exit）の挙動を確認する。
  it.skipIf(!bashAvailable)(
    'guard exit leaves residue behind but stages nothing and emits no path',
    () => {
      // Staging is a fresh per-run mktemp dir, so residue at the old
      // fixed path (or any foreign-uid leftover in RUNNER_TEMP that this
      // job cannot remove) is simply never READ: the upload only follows
      // the path this step outputs, and the guard exit emits none. A
      // previous job's record can no longer upload as this run's — the
      // failure the old wipe-before-guard existed to prevent is closed by
      // construction instead of by wiping.
      //
      // 日本語
      // ステージングは実行ごとに mktemp で作る新しいディレクトリなので、古い固定パスの残骸（や、このジョブでは
      // 削除できない別 uid の RUNNER_TEMP 内の残り物）は単に「読まれない」。upload はこのステップが出力した
      // パスだけを辿り、ガード終了時は何も出力しない。以前のジョブの記録がこの実行の記録としてアップロード
      // されることはもうない。かつての「ガード前に消去する」処理が防ごうとした失敗は、消去ではなく構造的に
      // 塞がれている。
      // 【補足】旧固定パス `qwen-review-upload` に前回の PR 41 のファイルを置き、PR 番号を空で実行する。
      // 期待: 終了コード 0、「no valid PR number resolved」の出力、残骸はそのまま、新しいステージング
      // ディレクトリは作られず、GITHUB_OUTPUT も空。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'review-stage-temp-'));
      const stale = join(runnerTemp, 'qwen-review-upload');
      mkdirSync(stale);
      writeFileSync(join(stale, '2026-08-22-090000-pr-41.md'), 'stale');
      const cwd = mkdtempSync(join(tmpdir(), 'review-stage-cwd-'));
      try {
        const out = runStageStep(cwd, runnerTemp, '');
        expect(out.status).toBe(0);
        expect(out.stdout).toContain('no valid PR number resolved');
        // Residue stays — this job cannot necessarily remove it — but no
        // staging dir was minted and no upload path was emitted.
        // （残骸は残る（このジョブで削除できるとは限らない）が、ステージング用ディレクトリは作られず、
        // upload 用のパスも出力されない。）
        expect(existsSync(stale)).toBe(true);
        expect(
          readdirSync(runnerTemp).filter((n) =>
            n.startsWith('qwen-review-upload.'),
          ),
        ).toEqual([]);
        expect(readFileSync(join(runnerTemp, 'gho'), 'utf8')).toBe('');
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!bashAvailable || !newlineNamesWork || !symlinksWork)(
    "stages only this PR's regular files from the trusted trees",
    // 【補足】正しいファイル（PR 42 のレポートと findings）、紛らわしいファイル（PR 421、lease）、
    // 仕込まれたシンボリックリンク、改行入りのファイル名を用意し、ステージ結果が期待どおりの 3 ファイル
    // だけになり、stdout にワークフローコマンド風の行が出ないことを確かめる。
    () => {
      const runnerTemp = mkdtempSync(join(tmpdir(), 'review-stage-temp-'));
      const cwd = mkdtempSync(join(tmpdir(), 'review-stage-cwd-'));
      mkdirSync(join(cwd, '.qwen', 'reviews'), { recursive: true });
      mkdirSync(join(cwd, '.qwen', 'tmp'), { recursive: true });
      writeFileSync(
        join(cwd, '.qwen', 'reviews', '2026-08-23-120000-pr-42.md'),
        'report',
      );
      writeFileSync(
        join(cwd, '.qwen', 'tmp', 'qwen-review-pr-42-findings.json'),
        '{}',
      );
      // Near-misses the patterns must leave behind.
      // （パターンが取り残すべき紛らわしいファイル。）
      writeFileSync(
        join(cwd, '.qwen', 'tmp', 'qwen-review-pr-421-findings.json'),
        '{}',
      );
      writeFileSync(
        join(cwd, '.qwen', 'tmp', 'qwen-review-lease-pr-42.json'),
        '{}',
      );
      // A planted symlink matching the name pattern: `-type f` without a
      // follow mode must leave it (and its target) out of the upload.
      // （名前パターンに一致するよう仕込んだシンボリックリンク。リンク追跡なしの `-type f` なら、
      // それ（とリンク先）は upload から外れるはず。）
      symlinkSync(
        join(cwd, '.qwen', 'reviews', '2026-08-23-120000-pr-42.md'),
        join(cwd, '.qwen', 'tmp', 'qwen-review-pr-42-evil.json'),
      );
      // A planted filename carrying a workflow-command shape across an
      // embedded newline — legal on the Linux lanes, and the channel a
      // prompt-injected agent would use to forge `::error::` annotations
      // (or worse) through step stdout. The step prints nothing
      // filename-derived, so no command-shaped line may reach stdout.
      //
      // 日本語
      // 改行を挟んでワークフローコマンドの形（`::error::...`）を含むファイル名を仕込む。Linux レーンでは
      // 正当な名前で、プロンプトインジェクションを受けたエージェントがステップの stdout を通じて `::error::`
      // 注釈（やもっと悪いもの）を偽造するのに使う経路になる。ステップはファイル名由来の文字列を何も
      // 出力しないので、コマンド形の行が stdout に出てはならない。
      // 【補足】このファイルは名前パターン自体には一致するので、ステージ対象には含まれる（下の期待値参照）。
      writeFileSync(
        join(cwd, '.qwen', 'tmp', 'qwen-review-pr-42-note\n::error::forged'),
        '{}',
      );
      try {
        const out = runStageStep(cwd, runnerTemp, '42');
        expect(out.status).toBe(0);
        expect(out.stdout).not.toMatch(/^(::|##\[)/m);
        // The staged files live in the fresh mktemp dir the step OUTPUT —
        // the upload follows that path, never a constant. The dir name is
        // per-run random under the pinned prefix.
        //
        // 日本語
        // ステージされたファイルは、ステップが出力（OUTPUT）した新しい mktemp ディレクトリにある。upload は
        // 定数ではなくそのパスを辿る。ディレクトリ名は固定の接頭辞の下で実行ごとにランダムになる。
        const dirLine = readFileSync(join(runnerTemp, 'gho'), 'utf8')
          .split('\n')
          .find((l) => l.startsWith('dir='));
        expect(typeof dirLine).toBe('string');
        const stageDir = String(dirLine).slice('dir='.length);
        expect(stageDir).toMatch(
          new RegExp(
            `^${escapeRe(runnerTemp)}/qwen-review-upload\\.[A-Za-z0-9]+$`,
          ),
        );
        expect(readdirSync(stageDir).sort()).toEqual([
          '2026-08-23-120000-pr-42.md',
          'qwen-review-pr-42-findings.json',
          'qwen-review-pr-42-note\n::error::forged',
        ]);
      } finally {
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});

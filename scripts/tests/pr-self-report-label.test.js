/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';

// 【補足】このファイルの役割: .github/workflows/pr-self-report-label.yml の検証テスト。
// このワークフローは「PR の作成者が、自分で起票した Issue をその PR で close しようとしている」場合に
// review/self-reported ラベルを付け、条件を満たさなくなったら外す（自作自演の報告をレビュアーに知らせる目的）。
// テストの構成:
//   1. YAML を解析して label ジョブの run スクリプト（bash）を取り出し、偽の gh / jq コマンド（スタブ）を
//      PATH に置いた状態で実際に bash 実行し、どの API 呼び出しをしたかをログで検証する。
//   2. 全ワークフロー/スクリプトで、壊れている `gh pr edit --add-label/--remove-label` が使われていないか走査する。
//   3. ラベル削除（REST DELETE）の定型コードが qwen-autofix.yml と同一に保たれているか確認する。

const workflow = parse(
  readFileSync('.github/workflows/pr-self-report-label.yml', 'utf8'),
);
const runBlock = workflow.jobs.label.steps[0].run;
// 【補足】runBlock は label ジョブ最初のステップの `run:` に書かれた bash スクリプト本文（文字列）。

// The step decides label state from two inputs: the logins that opened the PR's
// closed issues (gh api graphql) and whether the label is already present (gh pr
// view). Stub both and record which mutation, if any, it makes. The
// GH_DELETE_FAILS / GH_POST_FAILS knobs make the matching REST call exit 1
// with the knob value on stderr (shaped like a real gh HTTP error), so BOTH
// failure policies the workflow introduces are pinned — DELETE tolerance and
// POST loudness — instead of the catch-all silently exiting 0.
//
// 日本語
// このステップは 2 つの入力からラベルの状態を決める: PR が close する Issue の起票者ログイン一覧
// （gh api graphql）と、ラベルが既に付いているか（gh pr view）。両方をスタブ化し、どの変更操作
// （mutation）を行ったか（行わなかったか）を記録する。GH_DELETE_FAILS / GH_POST_FAILS という
// 切り替えスイッチ（knob）を設定すると、対応する REST 呼び出しがその値を stderr に出して exit 1 する
// （本物の gh の HTTP エラーと同じ形）。これにより、ワークフローが導入した 2 つの失敗時方針
// ——DELETE の失敗は許容、POST の失敗は大きく失敗させる——の両方を固定でき、
// 何でも受け流して exit 0 になってしまうことを防ぐ。
// 【補足】スタブは受け取った引数を CALLS_LOG に追記し、引数パターン（case 文）ごとに応答を返す。
const GH_STUB = [
  '#!/usr/bin/env bash',
  'echo "gh $*" >> "${CALLS_LOG}"',
  'case "$*" in',
  "  *'api graphql'*) [ \"${GH_API_FAILS:-false}\" = true ] && exit 1; printf '%s\\n' ${GH_ISSUE_AUTHORS:-} ;;",
  "  *'pr view'*labels*) { [ \"${GH_HAS_LABEL:-false}\" = true ] && printf 'true' || printf 'false'; } ;;",
  '  *\'api -X DELETE\'*) [ -z "${GH_DELETE_FAILS:-}" ] || { printf \'%s\' "${GH_DELETE_FAILS}" >&2; exit 1; } ;;',
  '  *\'api -X POST\'*) [ -z "${GH_POST_FAILS:-}" ] || { printf \'%s\' "${GH_POST_FAILS}" >&2; exit 1; } ;;',
  '  *) : ;;',
  'esac',
  'exit 0',
].join('\n');

// The replayed DELETE URI-encodes the slashed label with a REAL jq — stub it
// on PATH like gh so the suite never depends on the host having jq (a fresh
// macOS has none, and the %2F assertion would fail opaquely). Supports only
// the one form the workflow executes — and ENFORCES it, program included:
// jq -rn --arg NAME VALUE '$NAME|@uri'. Any other program exits 1, so a
// mutation of the workflow's filter (e.g. dropping `|@uri`) fails the suite
// instead of riding the stub's unconditional percent-encoding.
//
// 日本語
// 再実行される DELETE は、スラッシュを含むラベル名を本物の jq で URI エンコードする。gh と同様に
// jq も PATH 上にスタブを置き、ホストに jq があるかどうかにテストが左右されないようにする
// （素の macOS には jq が無く、%2F の検証が原因不明の形で失敗してしまう）。スタブは
// ワークフローが実行する唯一の形式 `jq -rn --arg NAME VALUE '$NAME|@uri'` だけを、
// プログラム部分も含めて「強制的に」サポートする。それ以外のプログラムは exit 1 になるので、
// ワークフローのフィルターが改変された場合（例: `|@uri` を削除）に、スタブの無条件な
// パーセントエンコーディングに隠れて通ってしまうことなく、テストが失敗する。
const JQ_STUB = [
  '#!/usr/bin/env bash',
  // The FULL argv is enforced, not just the program: `-rn` is what makes jq
  // ignore the empty stdin of a run step (with `-r` alone it evaluates zero
  // inputs and prints nothing), and the binding NAME must be `l` or real jq
  // exits 3 on `$l is not defined`. Either mutation expands the command
  // substitution to an empty string, the DELETE hits …/labels/ with no name
  // segment, and the 404 race-tolerance swallows it — silent green.
  // 日本語
  // プログラムだけでなく引数（argv）全体を強制する。`-rn` があるからこそ jq は run ステップの空の
  // 標準入力を無視する（`-r` だけだと入力 0 件として評価され何も出力しない）。また束縛名 NAME は
  // `l` でなければならず、そうでないと本物の jq は `$l is not defined` で exit 3 する。
  // どちらの改変でもコマンド置換が空文字列になり、DELETE が名前部分の無い …/labels/ に飛び、
  // 404 競合の許容処理に飲み込まれて、何も気づかれず成功（緑）になってしまう。
  '[[ $# -eq 5 && "$1" == "-rn" && "$2" == "--arg" && "$3" == "l" && "$5" == \'$l|@uri\' ]] || exit 1',
  'value="$4"',
  'out=""',
  'for ((i = 0; i < ${#value}; i++)); do',
  '  c="${value:i:1}"',
  '  if [[ "$c" =~ [A-Za-z0-9._~-] ]]; then out+="$c"; else printf -v hex \'%02X\' "\'$c"; out+="%$hex"; fi',
  'done',
  'printf \'%s\' "$out"',
].join('\n');

describe('pr-self-report-label', () => {
  // 【補足】run() はテスト用ヘルパー。引数（分割代入 + デフォルト値。Java のビルダー的な名前付き引数の代わり）
  // で状況を指定し、一時ディレクトリに gh/jq スタブを置いて runBlock を bash で実行する。
  //   - prAuthor: PR 作成者 / issueAuthors: close 対象 Issue の起票者（改行区切り）
  //   - hasLabel: ラベルが既に付いているか / apiFails: GraphQL を失敗させるか
  //   - deleteFails / postFails: DELETE / POST を失敗させる際の stderr 文言（空なら成功）
  // 戻り値は「ラベル追加 POST をしたか」「削除 DELETE をしたか」「ラベル作成をしたか」と標準出力。
  // execFileSync はスクリプトが非 0 終了すると例外を投げるので、失敗すべきケースは toThrow で検証できる。
  const run = ({
    prAuthor = 'alice',
    issueAuthors = '',
    hasLabel = false,
    apiFails = false,
    deleteFails = '',
    postFails = '',
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'lbl-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const callsLog = join(dir, 'calls.log');
    writeFileSync(join(bin, 'gh'), GH_STUB);
    chmodSync(join(bin, 'gh'), 0o755);
    writeFileSync(join(bin, 'jq'), JQ_STUB);
    chmodSync(join(bin, 'jq'), 0o755);
    const out = execFileSync('bash', ['-c', runBlock], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CALLS_LOG: callsLog,
        REPO: 'o/r',
        PR: '1',
        PR_AUTHOR: prAuthor,
        LABEL: 'review/self-reported',
        GH_ISSUE_AUTHORS: issueAuthors,
        GH_HAS_LABEL: String(hasLabel),
        GH_API_FAILS: String(apiFails),
        GH_DELETE_FAILS: deleteFails,
        GH_POST_FAILS: postFails,
      },
      encoding: 'utf8',
    });
    const calls = existsSync(callsLog) ? readFileSync(callsLog, 'utf8') : '';
    rmSync(dir, { recursive: true, force: true });
    return {
      // Label mutations are REST — `gh pr edit`'s GraphQL lookup requests
      // repository.pullRequest.projectCards, which GitHub rejects on the gh
      // builds that still send it (this job's runner image does), so it
      // exits 1 before mutating (43 straight CI failures of the add/remove
      // arms, 2026-08-04..08). The full method + path is asserted,
      // including the %2F: the label is a PATH SEGMENT in the DELETE and
      // contains a slash, so an unencoded call 404s.
      // 日本語
      // ラベルの変更は REST API で行う。`gh pr edit` は内部の GraphQL 問い合わせで
      // repository.pullRequest.projectCards を要求し、それを送る gh のビルド（このジョブのランナー
      // イメージも該当）では GitHub に拒否されるため、変更前に exit 1 してしまう（2026-08-04〜08 に
      // 追加/削除の分岐で 43 回連続 CI 失敗）。メソッドとパスは %2F まで含めて完全一致で検証する。
      // DELETE ではラベル名がパスの一部（セグメント）になり、ラベル名にスラッシュが含まれるため、
      // エンコードしないと 404 になるからだ。
      added:
        /api -X POST repos\/o\/r\/issues\/1\/labels -f labels\[\]=review\/self-reported/.test(
          calls,
        ),
      removed:
        /api -X DELETE repos\/o\/r\/issues\/1\/labels\/review%2Fself-reported/.test(
          calls,
        ),
      labelCreated: /label create/.test(calls),
      out: out.trim(),
    };
  };

  // 【補足】PR 作成者自身が起票した Issue を close する PR にはラベルが付く（必要ならラベル自体も作成）。
  it('labels a PR that closes an issue its own author opened', () => {
    expect(run({ prAuthor: 'alice', issueAuthors: 'alice' })).toMatchObject({
      added: true,
      removed: false,
      labelCreated: true,
    });
    // One self-reported issue among several linked is enough.
    // 紐付いた複数の Issue のうち 1 つでも自己報告なら十分（ラベルを付ける）。
    expect(
      run({ prAuthor: 'alice', issueAuthors: 'bob\nalice\ncarol' }).added,
    ).toBe(true);
  });

  // 【補足】条件を満たさなくなったら（既に付いている）ラベルを外す。
  it('removes the label once no closed issue is self-reported', () => {
    // The link was re-pointed to someone else's issue…
    // 紐付けが他人の Issue に付け替えられた場合…
    expect(
      run({ prAuthor: 'alice', issueAuthors: 'bob', hasLabel: true }),
    ).toMatchObject({ added: false, removed: true });
    // …or removed entirely.
    // …または紐付けが完全に外された場合。
    expect(
      run({ prAuthor: 'alice', issueAuthors: '', hasLabel: true }).removed,
    ).toBe(true);
  });

  // 【補足】ラベルの有無が既にあるべき状態と一致していれば、無駄な API 呼び出しをしない。
  it('makes no change when the label already matches the state', () => {
    expect(
      run({ prAuthor: 'alice', issueAuthors: 'alice', hasLabel: true }),
    ).toMatchObject({ added: false, removed: false });
    expect(
      run({ prAuthor: 'alice', issueAuthors: 'bob', hasLabel: false }),
    ).toMatchObject({ added: false, removed: false });
    // A PR that closes no issue is never labelled.
    // Issue を 1 つも close しない PR にはラベルを付けない。
    expect(
      run({ prAuthor: 'alice', issueAuthors: '', hasLabel: false }),
    ).toMatchObject({ added: false, removed: false });
  });

  it('fails open: a GraphQL failure never adds or removes the label', () => {
    // gh api graphql 5xx → API_OK=false. The label state is unknown, so the
    // step must leave it untouched rather than read empty results as
    // "no self-reported link" and strip a correct label.
    // 日本語
    // gh api graphql が 5xx → API_OK=false。ラベルのあるべき状態が分からないので、空の結果を
    // 「自己報告の紐付けなし」と読み違えて正しいラベルを外すのではなく、ラベルには触らないこと。
    // 【補足】fail open（失敗時は現状維持）という方針の検証。
    expect(
      run({ prAuthor: 'alice', hasLabel: true, apiFails: true }),
    ).toMatchObject({ added: false, removed: false });
    expect(
      run({ prAuthor: 'alice', hasLabel: false, apiFails: true }),
    ).toMatchObject({ added: false, removed: false });
  });

  // 【補足】REST 呼び出し失敗時の方針を固定する:
  //   - DELETE が 404（既に外れていた競合）→ 警告なしで成功扱い、「removed」とログ
  //   - DELETE がその他の失敗 → ステップは成功のままだが ::warning:: を出し、「removal did not land」と報告
  //   - URL に 404 を含むだけの通信エラー → 404 扱いせず警告（"HTTP 404" という文字列だけを許容）
  //   - POST の失敗 → ステップを失敗させる（ラベルが付かないまま緑になるのを防ぐ）
  it('pins the REST failure policies: 404 race silent, other DELETEs warned, POST loud', () => {
    // DELETE: the presence check is not atomic with the DELETE — a 404 race
    // means the desired end state already holds: green, no warning, and the
    // removal is logged.
    // 日本語
    // DELETE: 存在確認と DELETE はアトミックではない。404 の競合は、望む最終状態が既に成立している
    // ことを意味するので、成功（緑）・警告なしとし、削除はログに記録する。
    const race = run({
      prAuthor: 'alice',
      issueAuthors: 'bob',
      hasLabel: true,
      deleteFails: 'HTTP 404: Not Found (https://api.github.com/…)',
    });
    expect(race.removed).toBe(true);
    expect(race.out).not.toContain('::warning::');
    // R7-5: a 404 race means the end state holds → the success claim fires,
    // the "did not land" claim must not.
    // R7-5: 404 競合では最終状態が成立しているので、成功メッセージを出し、「反映されなかった」は出してはならない。
    expect(race.out).toContain('removed');
    expect(race.out).not.toContain('removal did not land');
    // Any other DELETE failure keeps the step green (the job only re-runs
    // on the next PR event) but MUST surface — a silent run would claim
    // "removed" while the label stays on the PR.
    // 日本語
    // それ以外の DELETE 失敗ではステップは成功のまま（ジョブは次の PR イベントで再実行されるだけ）だが、
    // 必ず表に出さなければならない。黙っていると、ラベルが PR に残ったまま「removed」と主張してしまう。
    const failed = run({
      prAuthor: 'alice',
      issueAuthors: 'bob',
      hasLabel: true,
      deleteFails: 'HTTP 500',
    });
    expect(failed.removed).toBe(true);
    expect(failed.out).toContain('::warning::');
    expect(failed.out).toContain('removal failed');
    expect(failed.out).toContain('HTTP 500');
    // R7-5: the LBL_DEL_FAILED branching — a failed DELETE must NOT claim
    // the label was removed (the lying-log shape this change exists to kill).
    // R7-5: LBL_DEL_FAILED による分岐。失敗した DELETE がラベルを削除したと主張してはならない
    // （この変更が撲滅しようとしている「嘘のログ」のパターン）。
    expect(failed.out).toContain('removal did not land');
    expect(failed.out).not.toContain('removed');
    // R10-1/R10-3: the tolerated token is exactly "HTTP 404" — a transport
    // failure embedding a 404-bearing request URL must warn and report
    // not-landed, never read as the already-off case (the loose *404*
    // match hit the URL's PR number and claimed "removed").
    // 日本語
    // R10-1/R10-3: 許容するトークンは厳密に "HTTP 404" だけ。404 を含むリクエスト URL を埋め込んだ
    // 通信エラーは、警告して「反映されなかった」と報告しなければならず、「既に外れていた」ケースとして
    // 読んではならない（以前の緩い *404* マッチは URL 中の PR 番号に反応し「removed」と主張していた）。
    const transport = run({
      prAuthor: 'alice',
      issueAuthors: 'bob',
      hasLabel: true,
      deleteFails:
        'gh: Delete "https://api.github.com/repos/o/r/issues/4041/labels/review%2Fself-reported": dial tcp 140.82.121.4:443: connect: connection refused',
    });
    expect(transport.removed).toBe(true);
    expect(transport.out).toContain('::warning::');
    expect(transport.out).toContain('removal failed');
    expect(transport.out).toContain('removal did not land');
    expect(transport.out).not.toContain('removed');
    // POST carries NO tolerance: a label that fails to apply must fail the
    // step (the runBlock sets -e), not leave the PR unlabeled behind green.
    // POST には許容が一切ない。ラベル付与に失敗したらステップを失敗させる（runBlock は -e を設定している）。
    // ラベルが付かないまま成功（緑）で終わってはならない。
    expect(() =>
      run({ prAuthor: 'alice', issueAuthors: 'alice', postFails: 'HTTP 500' }),
    ).toThrow();
  });

  it('never interpolates PR-controlled data into the run body (env only)', () => {
    // pull_request_target hardening: the author/number/label reach the script
    // only through env, so a crafted title or body cannot inject shell.
    // 日本語
    // pull_request_target 向けの堅牢化: 作成者・番号・ラベルは環境変数（env）経由でのみスクリプトに渡すので、
    // 細工された PR タイトルや本文でシェルコマンドを注入できない。
    // 【補足】`${{ ... }}` 式を run 本文に直接書くと、GitHub が実行前に文字列展開するため注入の危険がある。
    expect(runBlock).not.toMatch(/\$\{\{/);
  });
});

// Scans the DECODED `run:` scripts of one parsed workflow for `gh pr edit`
// label mutations — what bash will actually execute, not the YAML surface.
// Scanning raw lines was evaded three ways (all reproduced): a `#` inside a
// quoted string ate the trailing backslash, a wrap INSIDE the command
// prefix (`gh \` / `pr edit`, or `--add-\` / `label`) never re-joined into
// the literal the regex wanted, and a folded scalar (`run: >`) has no
// backslashes at all. Parsing the YAML resolves folding; joining
// continuations the way bash does (backslash-newline removed, nothing
// inserted) resolves the wraps; the whitespace-tolerant regex resolves the
// prefix splits. Only WHOLE-line comments are stripped — a `#` mid-line may
// sit inside a quoted string, and a comment quoting the ban documents it.
// Offenders are reported as file » job » step (never a line number: those
// stop corresponding to the file after joining).
//
// 日本語
// 1 つのワークフロー（解析済み）について、「デコード後の」`run:` スクリプトから `gh pr edit` による
// ラベル変更を探す。YAML の見た目ではなく、bash が実際に実行する内容を対象にする。
// 生の行を走査する方式は 3 通りの方法ですり抜けられた（すべて再現済み）:
//   1. 引用符内の `#` が行末のバックスラッシュ（行継続）ごとコメント扱いされ消えた
//   2. コマンドの前半（`gh \` / `pr edit`、あるいは `--add-\` / `label`）の途中で折り返され、
//      正規表現が期待するリテラルに再結合されなかった
//   3. 折り畳みスカラー（`run: >`）にはバックスラッシュがそもそも無い
// YAML を解析すれば折り畳みが解決し、bash と同じ方法で行継続を結合（バックスラッシュ+改行を除去し、
// 何も挿入しない）すれば折り返しが解決し、空白を許容する正規表現で前半の分割が解決する。
// 除去するのは「行全体」のコメントだけ。行の途中の `#` は引用符内かもしれず、また禁止事項を
// 引用して説明するコメントは違反ではなくドキュメントだからだ。
// 違反箇所は「ファイル » ジョブ » ステップ」の形で報告する（行番号は結合後にファイルと対応しなくなるため使わない）。
function ghPrEditLabelOffenders(file, raw) {
  const banned = /gh\s+pr\s+edit[\s\S]*?(--add-label|--remove-label)/;
  const offenders = [];
  const doc = parse(raw);
  for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
    (job?.steps ?? []).forEach((step, i) => {
      if (typeof step?.run !== 'string') return;
      const script = step.run
        .split('\n')
        .filter((l) => !/^\s*#/.test(l))
        .join('\n')
        .replace(/\\\n/g, '');
      if (banned.test(script)) {
        offenders.push(`${file} » ${jobId} » ${step.name ?? `step ${i}`}`);
      }
    });
  }
  return offenders;
}

// The argv form (`execFileSync('gh', ['pr', 'edit', …, '--add-label'])`) is
// how scripts under .github/scripts spell the same broken command — the
// release path shipped it silently for months behind continue-on-error.
// 日本語
// 引数配列（argv）形式（`execFileSync('gh', ['pr', 'edit', …, '--add-label'])`）は、.github/scripts 配下の
// スクリプトが同じ壊れたコマンドを書く書き方。リリース経路では continue-on-error に隠れて
// 何か月も気づかれずに出荷されていた。
function ghPrEditLabelArgvOffenders(file, raw) {
  return /['"]pr['"],\s*['"]edit['"][\s\S]{0,400}?(--add-label|--remove-label)/.test(
    raw,
  )
    ? [file]
    : [];
}

describe('gh pr edit label mutations are banned in workflow files', () => {
  // `gh pr edit` label mutations fail wherever the gh build still requests
  // repository.pullRequest.projectCards: GitHub answers the Projects
  // (classic) deprecation as an error and the command exits 1 before
  // applying the change. Three workflows carried label mutations through it
  // and every such arm failed silently-green (the runs only passed when
  // there was nothing to do) or warned with a misdiagnosis. Labels go
  // through the REST issues/labels endpoints, which never touch that query.
  // Scope is workflow YAML: .github/scripts/classify-release-notes.mjs still
  // toggles skip-changelog-auto through `gh pr edit` on the release path and
  // needs its own conversion.
  // 日本語
  // gh のビルドがまだ repository.pullRequest.projectCards を要求する環境では、`gh pr edit` による
  // ラベル変更は失敗する。GitHub は Projects (classic) の廃止をエラーとして返し、コマンドは変更前に
  // exit 1 する。3 つのワークフローがこの方法でラベルを変更しており、その分岐はすべて
  // 何も気づかれず成功（緑）扱い（やることが無いときだけ通っていた）か、誤った診断の警告を出していた。
  // ラベルは REST の issues/labels エンドポイント経由で操作する（こちらはその問い合わせを使わない）。
  // 対象範囲はワークフロー YAML。.github/scripts/classify-release-notes.mjs はリリース経路でまだ
  // `gh pr edit` で skip-changelog-auto を切り替えており、別途変換が必要。
  // 【補足】検出関数自体のテスト: 実行される形はすべて検出し、コメント（説明）は無視することを確認する。
  // wf() は run スクリプト文字列を最小限のワークフロー YAML に埋め込むヘルパー。
  it('catches every executable shape and ignores documentation', () => {
    const wf = (run) =>
      `jobs:\n  j:\n    steps:\n      - name: s\n        run: |\n${run
        .split('\n')
        .map((l) => `          ${l}`)
        .join('\n')}\n`;
    // A comment quoting the banned pattern documents the ban — no offence.
    // 禁止パターンを引用するコメントは禁止事項の説明であり、違反ではない。
    expect(
      ghPrEditLabelOffenders(
        'w.yml',
        wf('# do not revert to gh pr edit --add-label here\necho ok'),
      ),
    ).toEqual([]);
    // Plain violation.
    // 単純な違反。
    expect(
      ghPrEditLabelOffenders('w.yml', wf('gh pr edit 1 --add-label x')),
    ).toEqual(['w.yml » j » s']);
    // Evasion 1 (reproduced by review): a `#` inside a quoted string on the
    // first line of a continuation — per-line comment stripping ate the
    // trailing backslash and never joined the halves.
    // すり抜け 1（レビューで再現）: 継続行の 1 行目にある引用符内の `#`。行単位のコメント除去が
    // 行末のバックスラッシュまで消してしまい、前後半が結合されなかった。
    expect(
      ghPrEditLabelOffenders(
        'w.yml',
        wf(
          'echo "🏷️ #${PR}: applying" && gh pr edit "${PR}" \\\n  --add-label "${LABEL}"',
        ),
      ),
    ).toEqual(['w.yml » j » s']);
    // Evasion 2: a wrap INSIDE the command prefix and inside a flag token —
    // bash joins backslash-newline with nothing inserted.
    // すり抜け 2: コマンド前半の途中やフラグの途中での折り返し。bash はバックスラッシュ+改行を何も挿入せずに結合する。
    expect(
      ghPrEditLabelOffenders('w.yml', wf('gh \\\n  pr edit 1 --add-label x')),
    ).toEqual(['w.yml » j » s']);
    expect(
      ghPrEditLabelOffenders('w.yml', wf('gh pr edit 1 --add-\\\nlabel x')),
    ).toEqual(['w.yml » j » s']);
    // Evasion 3: a folded scalar has no backslashes on any physical line.
    // すり抜け 3: 折り畳みスカラー（`>`）ではどの物理行にもバックスラッシュが無い。
    expect(
      ghPrEditLabelOffenders(
        'w.yml',
        'jobs:\n  j:\n    steps:\n      - name: s\n        run: >\n          gh pr edit 1\n          --add-label x\n',
      ),
    ).toEqual(['w.yml » j » s']);
    // The argv form used by .mjs scripts.
    // .mjs スクリプトで使われる引数配列形式（違反あり / REST を使う正しい形は違反なし）。
    expect(
      ghPrEditLabelArgvOffenders(
        's.mjs',
        "execFileSync('gh', ['pr', 'edit', n, '--repo', r, '--add-label', L]);",
      ),
    ).toEqual(['s.mjs']);
    expect(
      ghPrEditLabelArgvOffenders(
        's.mjs',
        "execFileSync('gh', ['api', '-X', 'POST', `repos/x/issues/1/labels`]);",
      ),
    ).toEqual([]);
  });

  // 【補足】実際のリポジトリ内の全ワークフロー YAML と .github/scripts/*.mjs を走査し、違反が 0 件であることを確認する。
  it('no workflow or script mutates labels through gh pr edit', () => {
    const offenders = [];
    for (const file of readdirSync('.github/workflows').filter((f) =>
      /\.ya?ml$/.test(f),
    )) {
      offenders.push(
        ...ghPrEditLabelOffenders(
          file,
          readFileSync(join('.github/workflows', file), 'utf8'),
        ),
      );
    }
    for (const file of readdirSync('.github/scripts').filter((f) =>
      /\.mjs$/.test(f),
    )) {
      offenders.push(
        ...ghPrEditLabelArgvOffenders(
          file,
          readFileSync(join('.github/scripts', file), 'utf8'),
        ),
      );
    }
    expect(offenders).toEqual([]);
  });
});

describe('REST DELETE idiom stays in sync across workflows', () => {
  // The one non-obvious line — URI-encoding a slash-containing label as a
  // DELETE path segment, plus the 404 race tolerance — exists in two
  // workflows and cannot be shared (workflow run blocks have no include).
  // This pin makes them drift-proof: normalize the label variable and the
  // two must be byte-identical.
  // 日本語
  // 唯一分かりにくい行——スラッシュを含むラベル名を DELETE のパスセグメントとして URI エンコードする処理と、
  // 404 競合の許容——は 2 つのワークフローに存在し、共有できない（run ブロックには include の仕組みがない）。
  // このテストで両者がずれないよう固定する: ラベル変数名を正規化すれば、両者はバイト単位で同一でなければならない。
  // 【補足】idiom() は対象行（`if ! REMOVE_ERR=...` とその次の 404 判定行）を正規表現で抜き出し、
  // ラベル変数名を LBL に置換し、行頭インデントを除去して比較可能にする。
  it('pr-self-report-label and qwen-autofix delete labels identically', () => {
    const idiom = (file, labelVar) => {
      const raw = readFileSync(join('.github/workflows', file), 'utf8');
      const m = raw.match(
        /if ! REMOVE_ERR="\$\(gh api -X DELETE[^\n]*\n[^\n]*404[^\n]*\n/,
      );
      expect(m, `${file}: DELETE idiom not found`).toBeTruthy();
      return m[0]
        .replace(new RegExp(labelVar, 'g'), 'LBL')
        .replace(/^\s+/gm, '');
    };
    expect(idiom('pr-self-report-label.yml', 'LABEL')).toEqual(
      idiom('qwen-autofix.yml', 'TAKEOVER_LABEL'),
    );
  });
});

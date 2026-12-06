/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: .github/workflows/qwen-triage-finalize.yml（AI トリアージの「後処理」ワークフロー）の
// メタテスト。トリアージエージェント（qwen-triage.yml）は CI 結果を 1 回しか読まず待機しないため、
// CI 完了（workflow_run: completed）をきっかけにこのワークフローが動き、
//   1. Stage 2 コメント内の CI 結果テーブル領域を確定結果で書き換え、
//   2. 全チェックが緑なら、保留していた「レビュー済み SHA に固定した承認（APPROVE）」を投稿する。
// このテストは YAML 構造（トリガー・並行制御・uses: なし）と、唯一のステップの bash スクリプト文字列に
// 安全上重要な断片（マーカー偽造対策、fail-closed、HTML エスケープ等）が含まれることを固定し、
// さらにスクリプト内のヘルパー関数を切り出して実際に bash で実行し挙動を検証する。
// ワークフローを変更したら AGENTS.md のルールに従いこのファイルも更新する。
//
// 【補足】script はジョブ finalize の最初（唯一）のステップの run 文字列（bash スクリプト全文）。
const workflowText = readFileSync(
  '.github/workflows/qwen-triage-finalize.yml',
  'utf8',
);
const workflow = parse(workflowText);
const script = workflow.jobs.finalize.steps[0].run;

describe('qwen-triage-finalize workflow', () => {
  it('fires on every pull_request-triggered workflow, only for PR-caused runs', () => {
    // 【補足】トリガー対象のワークフロー名一覧が正しいか（漏れ・余分・存在しない名前がないか）を検証する。
    // The deferred approval can only land on a firing that happens AFTER the
    // last PR CI run completes, so every workflow with a pull_request trigger
    // must be listed — and none without one (a dead entry just adds skipped
    // firings; E2E Tests has no pull_request trigger).
    // 日本語: 保留中の承認は「最後の PR CI 実行が完了した後」の起動でしか投稿できないので、
    // pull_request トリガーを持つワークフローはすべて列挙しなければならず、持たないものは載せない
    // （無駄なエントリはスキップされる起動を増やすだけ。E2E Tests には pull_request トリガーがない）。
    expect(workflow.on.workflow_run.workflows).toEqual([
      'Qwen Code CI',
      'Qwen Autofix',
      'Managed Agent gate',
      'Managed Agent loop verification',
      'SDK Python',
      'Serve A/B',
      'Web-shell Visuals',
    ]);
    expect(workflow.on.workflow_run.workflows).not.toContain('E2E Tests');
    // Literal against literal above, so tie each name to a `name:` some
    // workflow really carries: `workflow_run.workflows` matches on that name,
    // so a typo keeps this suite green while the finalizer never fires.
    // 日本語: 上は「リテラル対リテラル」の比較なので、各名前が実在するワークフローの `name:` と一致することも確認する。
    // `workflow_run.workflows` はその name で照合されるため、タイプミスがあるとこのスイートは緑のまま
    // finalizer が一切起動しなくなる。
    const names = readdirSync('.github/workflows')
      .filter((f) => f.endsWith('.yml'))
      .map(
        (f) => parse(readFileSync(join('.github/workflows', f), 'utf8')).name,
      );
    expect(
      workflow.on.workflow_run.workflows.filter((n) => !names.includes(n)),
      'names in workflow_run.workflows that no workflow carries:',
    ).toEqual([]);
    expect(workflow.on.workflow_run.types).toEqual(['completed']);
    expect(workflow.jobs.finalize.if).toContain(
      "github.event.workflow_run.event == 'pull_request'",
    );
    // House convention for bot workflows: forks opt in by editing the guard.
    // 日本語: bot ワークフローの慣例: フォークはこのガードを書き換えてオプトインする（本家以外では動かない）。
    expect(workflow.jobs.finalize.if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
  });

  it('never checks out or executes repository code', () => {
    // The whole point of the split: the agent job reads, this job writes, and
    // neither ever runs PR code. No `uses:` at all — a single API-only bash
    // step, so no action can ever put PR-controlled files next to the PAT.
    // 日本語: 分割の目的そのもの: エージェントのジョブは読むだけ、このジョブは書くだけで、どちらも PR のコードを
    // 実行しない。`uses:` は一切なく API だけを叩く bash ステップ 1 つなので、どのアクションも
    // PR が制御するファイルを PAT（書き込み権限トークン）の隣に置けない。
    expect(workflowText).not.toContain('uses:');
    expect(workflow.jobs.finalize.steps).toHaveLength(1);
  });

  it('serializes PR finalize runs per head SHA without cancelling', () => {
    // Two listed workflows can complete near-simultaneously; a cancelled PR
    // run would drop its read-modify-write, so queue instead of cancel.
    // Non-PR firings get a unique group so they never occupy a PR's group
    // before the job-level event gate skips them.
    // Keep the expression on one line: a more-indented continuation would
    // survive folding as a literal newline inside the group.
    // 日本語: 一覧中の 2 つのワークフローがほぼ同時に完了しうる。PR 実行がキャンセルされると
    // その読み取り→変更→書き込み（read-modify-write）が失われるので、キャンセルせず順番待ちにする。
    // PR 以外の起動には一意なグループを与え、ジョブレベルのイベント判定でスキップされる前に
    // PR のグループを占有しないようにする。式は 1 行に保つこと: 字下げを深くした継続行は
    // YAML の折りたたみ（folding）後もグループ名の中にリテラルの改行として残ってしまう。
    expect(workflow.concurrency.group).toBe(
      "qwen-triage-finalize-${{ github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.head_sha || github.run_id }}",
    );
    expect(workflowText).toContain('cancel-in-progress: false');
  });

  it('gates approval on pull_request workflow runs, not head-SHA check-runs', () => {
    // Check-runs on the head SHA include bot orchestration jobs
    // (pull_request_target / issue_comment) that can outlive CI; counting
    // them would silently drop the deferred approval forever, since only the
    // listed PR CI workflows re-fire this job.
    // 日本語: head SHA 上の check-run には、CI より長生きしうる bot のオーケストレーション用ジョブ
    // （pull_request_target / issue_comment）が含まれる。それを数えると保留中の承認が永遠に黙って落ちる
    // （このジョブを再起動するのは一覧の PR CI ワークフローだけだから）。そのため PR イベントの
    // workflow run だけを、ワークフローごとに最新（max_by(.id)）に絞って数える。
    expect(script).toContain('actions/runs?head_sha=$HEAD_SHA');
    expect(script).toContain('select(.event == "pull_request")');
    expect(script).toContain('group_by(.workflow_id) | map(max_by(.id))');
    // Green is a closed set bound to the conclusion BEFORE the membership
    // test (jq `|` rebinds `.`, so the array-first form raises an error).
    // 日本語: 「緑」は閉じた集合（success / neutral / skipped）で、所属判定の「前に」conclusion を束縛する
    // （jq の `|` は `.` を再束縛するので、配列を先に書く形はエラーになる）。
    expect(script).toContain(
      '(.conclusion // "") | IN("success","neutral","skipped") | not',
    );
    // A jq failure must read as "cannot attest": non-numeric counters are
    // caught and flip GATE_OK off instead of falling through to approve.
    // 日本語: jq が失敗したら「証明できない」と扱う: 数値でないカウンタを検出して GATE_OK を false にし、
    // 承認へ素通りしないようにする（fail-closed）。
    expect(script).toContain("'' | *[!0-9]*");
    expect(script).toContain('GATE_OK=false');
    expect(script).toContain('[ "$GATE_OK" != true ] || [ "$TOTAL" -eq 0 ]');
  });

  it('treats markers as forgeable and only honors bot-authored comments', () => {
    // Marker text is public: anyone can paste it into a PR comment. Every
    // lookup that acts on a marker must filter on the bot identity first.
    // 日本語: マーカー文字列は公開情報で、誰でも PR コメントに貼れる。マーカーに基づいて動く検索はすべて、
    // まず bot 自身のアカウント（gh api user の login）で絞り込まなければならない。
    expect(script).toContain("gh api user --jq '.login'");
    // Status-comment lookup: body starts with the marker (a comment that
    // merely quotes it must not be PATCHed), so startswith is the strict match.
    // 日本語: ステータスコメントの検索: 本文がマーカーで「始まる」こと（マーカーを引用しただけのコメントを
    // PATCH してはいけない）なので startswith が厳密な一致方法。
    expect(script).toContain(
      'select(.user.login == $bot) | select((.body | startswith($m)) or (.body | startswith($legacy)))',
    );
    // CI-region and new-head-marker lookups embed the marker inside the body
    // (not at the start), so contains is the correct match — still
    // author-filtered.
    // 日本語: CI 領域と新 head マーカーの検索は本文の途中にマーカーを埋め込むので contains が正しい
    // — ただし作成者での絞り込みは同様に行う（少なくとも 2 箇所あることを確認）。
    const authorFiltered = script.match(
      /select\(\.user\.login == \$bot\) \| select\(\.body \| contains\(\$m\)\)/g,
    );
    expect(authorFiltered?.length).toBeGreaterThanOrEqual(2);
  });

  it('honors the approve marker only in a bot-authored Stage 3 comment', () => {
    // Bot authorship alone is forgeable-by-proxy: other bot lanes (serve-ab,
    // visuals) publish bodies a fork PR's own scripts generated, so an
    // approve-on-green marker planted there must stay inert. The Stage 3
    // first-line marker is publisher-enforced (triage-publish.mjs guarantees
    // the exact first-line marker — prepending/normalizing it and rejecting
    // mismatched leading triage markers), which makes startswith the structural
    // filter — the skill emits approve-on-green only in that comment.
    // 日本語: bot が書いたというだけでは「代理で偽造」されうる: 他の bot レーン（serve-ab、visuals）は
    // フォーク PR 自身のスクリプトが生成した本文を投稿するので、そこに仕込まれた approve-on-green マーカーは
    // 無効でなければならない。Stage 3 の 1 行目マーカーは投稿側が強制する（triage-publish.mjs が正確な
    // 1 行目マーカーを保証し、付与・正規化し、食い違う先頭マーカーを拒否する）ので、startswith が構造的な
    // フィルタになる — スキルは approve-on-green をそのコメントでしか出力しない。
    expect(script).toContain("STAGE3_MARKER='<!-- qwen-triage stage=3 -->'");
    expect(script).toContain(
      'select(.user.login == $bot) | select(.body | startswith($s3)) | select(.body | contains($m))',
    );
    // The bare author+contains shape must not survive on the approval path.
    // 日本語: 承認経路に「作成者＋contains」だけの検索形が残っていてはならない
    // （HAS_MARKER= から判定行までを切り出し、startswith($s3) を含むことを確認）。
    const approveLookup = script.slice(
      script.indexOf('HAS_MARKER='),
      script.indexOf('[ "$HAS_MARKER" -gt 0 ]'),
    );
    expect(approveLookup).toContain('startswith($s3)');
  });

  it('pins the deferred approval to the reviewed SHA and fails closed', () => {
    // 【補足】承認はレビューした SHA に固定（commit_id 指定）し、少しでも状況が変わったら承認しない
    // （fail-closed）ことを、スクリプト内の文字列の有無と出現順（indexOf の大小）で検証する。
    expect(script).toContain('-f commit_id="$HEAD_SHA" -f event=APPROVE');
    // Head moved / closed / draft → no approval, explicit stale note — and
    // this re-check runs BEFORE the red/deferred verdicts, so a
    // cancel-in-progress firing on a stale SHA cannot stamp a red status
    // over the new head's comment.
    // 日本語: head が動いた / PR が閉じた / ドラフト → 承認せず、明示的な stale（古い）注記を出す。
    // この再確認は red/deferred 判定より「前に」行うので、古い SHA での起動が新しい head のコメントに
    // 赤ステータスを上書きすることはない。
    expect(script).toContain('"$CURRENT_HEAD" != "$HEAD_SHA"');
    expect(script.indexOf('update_status "$PR" stale')).toBeLessThan(
      script.indexOf('update_status "$PR" red'),
    );
    // The status comment is not SHA-scoped, so a late firing for an old SHA
    // must not overwrite it once the new head's re-review (whose sha= markers
    // sit in bot comments) owns it.
    // 日本語: ステータスコメントは SHA 単位ではないので、古い SHA への遅れた起動は、新しい head の再レビュー
    // （その sha= マーカーは bot コメント内にある）が所有した後は上書きしてはならない。
    expect(script).toContain('sha=${CURRENT_HEAD}');
    expect(script.indexOf('sha=${CURRENT_HEAD}')).toBeLessThan(
      script.indexOf('update_status "$PR" stale'),
    );
    // Still-pending is visible, not silent.
    // 日本語: まだ保留中であることも黙らず可視化する（deferred ステータス）。
    expect(script).toContain('update_status "$PR" deferred');
    // Re-running finalize must not stack approvals — and the already-approved
    // branch repairs a status comment that a later PENDING>0 firing flipped
    // back to "deferred" after the approval landed.
    // 日本語: finalize を再実行しても承認を重ねない — さらに「承認済み」分岐は、承認後に PENDING>0 の
    // 起動が deferred に戻してしまったステータスコメントを approved に修復する。
    expect(script).toContain('.state == "APPROVED" and .commit_id == $sha');
    expect(script).toMatch(
      /already approved at \$SHORT_SHA\."\n\s*update_status "\$PR" approved/,
    );
    // The fork-refactor guardrail is re-asserted structurally: even a marker
    // that slipped out on a cross-repository refactor PR never becomes an
    // approval, and a deleted fork (null head.repo) is treated as a fork.
    // 日本語: フォーク由来の refactor PR に対する安全策を構造的にも再確認する: クロスリポジトリの refactor PR に
    // マーカーが漏れ出ても承認にはならず、削除済みフォーク（head.repo が null）もフォーク扱いにする。
    // 【補足】jq の `//` は左辺が null/false のときの既定値（JS の `??` に近い）。
    expect(script).toContain(
      `(.head.repo.full_name // "") != .base.repo.full_name`,
    );
    expect(script).toContain("grep -qiE '^[[:space:]]*refactor'");
    expect(script.indexOf('update_status "$PR" guarded')).toBeLessThan(
      script.indexOf('update_status "$PR" deferred'),
    );
  });

  it('binds every marker to the full head SHA of the triggering run', () => {
    // 【補足】マーカーに完全な head SHA を埋め込むことで、別コミット向けの古いマーカーを誤って処理しないことを確認。
    expect(script).toContain(
      'CI_BEGIN="<!-- qwen-triage-ci sha=${HEAD_SHA} -->"',
    );
    expect(script).toContain(
      'APPROVE_MARKER="<!-- qwen-triage approve-on-green sha=${HEAD_SHA} -->"',
    );
    expect(workflowText).toContain(
      "HEAD_SHA: '${{ github.event.workflow_run.head_sha }}'",
    );
    expect(script).toContain("STATUS_MARKER='<!-- qwen-triage lifecycle -->'");
    expect(script).toContain(
      "LEGACY_STATUS_MARKER='<!-- qwen-triage stage=status -->'",
    );
  });

  it('sanitizes attacker-influenced check names before the table', () => {
    // Fork PRs can add or rename workflows that run on pull_request, so check
    // 【補足】チェック名はフォーク PR 側で自由に決められる＝攻撃者入力。Markdown/HTML の注入を防ぐ処理を固定する。
    // names are untrusted. Same discipline as the triage skill: & first,
    // control characters stripped, bounded, rendered in <code>.
    // 日本語: フォーク PR は pull_request で動くワークフローを追加・改名できるので、チェック名は信頼できない。
    // トリアージスキルと同じ規律: & を最初にエスケープ、制御文字を除去、長さ制限（120 文字・最大 60 行）、
    // <code> 内に描画する。
    expect(script).toContain("sed -e 's/&/\\&amp;/g'");
    expect(script).toContain("tr -d '\\r\\n\\000'");
    expect(script).toContain('cut -c1-120');
    expect(script).toContain('<code>%s</code>');
    expect(script).toContain('MAX_ROWS=60');
    // Belt-and-braces: this job's own check name stays out of the table.
    // 日本語: 念のための二重対策: このジョブ自身のチェック名はテーブルに載せない。
    expect(script).toContain('map(select(.name != $self))');
  });

  it('keeps the region deterministic so no-op PATCHes are skipped', () => {
    // RUN_URL carries the run id and would differ on every firing; inside the
    // region it would make the cmp always miss and every trigger PATCH.
    // 日本語: RUN_URL には実行 ID が入り起動ごとに変わる。領域内に含めると cmp が常に不一致になり、
    // 起動のたびに PATCH してしまう。内容が同じなら PATCH を省けるよう、領域を決定的に保つ。
    const start = script.indexOf(
      'table_rows /tmp/checks.json /tmp/runs.json > /tmp/rows.tsv',
    );
    expect(start).toBeGreaterThan(-1);
    const region = script.slice(start, script.indexOf('} > /tmp/region.md'));
    expect(region).not.toContain('RUN_URL');
    expect(script).toContain('cmp -s /tmp/body-in.md /tmp/body-out.md');
  });

  it('never blanks a table it cannot rebuild', () => {
    // Zero surviving rows (failed runs fetch, missing suite ids) skips the
    // rewrite instead of overwriting the agent's table with an empty one,
    // and replace_region refuses an empty region file outright.
    // 日本語: 残る行が 0（runs の取得失敗、suite ID 欠落）なら、エージェントのテーブルを空で上書きせず
    // 書き換え自体をスキップする。replace_region も空の領域ファイルは即座に拒否する。
    expect(script).toContain('REGION_OK=false');
    expect(script).toContain('[ -n "$CID" ] && [ "$REGION_OK" != true ]');
    expect(script).toContain('if [ ! -s "$2" ]; then');
  });

  it('exits quietly when no bot token or no matching PR exists', () => {
    // 【補足】トークン未設定（フォーク等）や対象 PR なしのときはエラーにせず静かに終了することを確認。
    expect(script).toContain('if [ -z "${GH_TOKEN:-}" ]');
    expect(script).toContain('No open PR for $SHORT_SHA; nothing to finalize.');
  });

  it('resolves PRs from the open-PR list by head sha, not only the commit association', () => {
    // commits/:sha/pulls returns empty for fork-branch commits (observed
    // live on the current head of an open fork PR), and
    // workflow_run.pull_requests is empty for forks too — filtering the
    // open-PR list by head.sha is the source that cannot miss the PR the
    // deferred approval belongs to. The association endpoint stays as the
    // second source (it powers the stale note when it works).
    // 日本語: commits/:sha/pulls はフォークブランチのコミットでは空を返し（開いているフォーク PR の現在の head で
    // 実際に観測）、workflow_run.pull_requests もフォークでは空。開いている PR 一覧を head.sha で絞り込むのが、
    // 保留承認の対象 PR を取りこぼさない情報源。関連付けエンドポイントは 2 番目の情報源として残す
    // （動くときは stale 注記に使われる）。sort -un で PR 番号の重複を除く。
    expect(script).toContain('pulls?state=open&per_page=100');
    expect(script).toContain('select(.head.sha == $sha)');
    expect(script.indexOf('pulls?state=open')).toBeLessThan(
      script.indexOf('commits/$HEAD_SHA/pulls'),
    );
    expect(script).toContain('sort -un');
  });
});

describe('qwen-triage-finalize helpers', () => {
  // 【補足】ここからはスクリプト中の「html_escape() {」から「# --- end triage-finalize helpers ---」までを
  // 文字列として切り出し、preamble（必要な変数定義）と driver（呼び出しコード）を連結して bash -c で実行する。
  // つまり YAML 内の本物の関数を単体テストしている。runHelpers() は終了コードと標準出力/エラーを返す。
  const helpers = script.slice(
    script.indexOf('html_escape() {'),
    script.indexOf('# --- end triage-finalize helpers ---'),
  );

  const preamble = [
    'set -uo pipefail',
    'CI_BEGIN="<!-- qwen-triage-ci sha=abc123 -->"',
    "CI_END='<!-- /qwen-triage-ci -->'",
    'SELF_CHECK_NAME=finalize-triage-ci',
  ];

  const runHelpers = (driver) => {
    const proc = spawnSync(
      'bash',
      ['-c', [...preamble, helpers, driver].join('\n')],
      { encoding: 'utf8' },
    );
    return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr };
  };

  it('extracted all helper functions', () => {
    // 【補足】切り出し範囲の前提が崩れていない（4 関数すべて含まれる）ことの確認。崩れると以降のテストが無意味になる。
    expect(helpers).toContain('html_escape() {');
    expect(helpers).toContain('replace_region() {');
    expect(helpers).toContain('gate_counts() {');
    expect(helpers).toContain('table_rows() {');
  });

  it('escapes ampersand first so entities are not double-encoded', () => {
    // 【補足】& を最初に置換しないと &lt; の & が再度 &amp; になる（二重エンコード）。Markdown の特殊記号も実体参照化されることを確認。
    const { status, stdout } = runHelpers(
      `printf '%s' 'a&<>|@[]()*\`b' | html_escape`,
    );
    expect(status).toBe(0);
    expect(stdout).toBe(
      'a&amp;&lt;&gt;&#124;&#64;&#91;&#93;&#40;&#41;&#42;&#96;b',
    );
  });

  it('gate_counts: event-filtered, deduped, closed green set, no jq errors', () => {
    // Covers every conclusion class plus the two poison shapes: non-PR events
    // that must be ignored, and a re-run pair where only the latest counts.
    // 日本語: すべての conclusion の種類と、2 つの「毒」となる形（無視すべき PR 以外のイベント、
    // 最新だけを数えるべき再実行のペア（workflow_id 11））を網羅する。
    // 【補足】gate_counts の出力は「総数\t保留数\t赤の数」のタブ区切り。
    const runs = [
      {
        event: 'pull_request',
        workflow_id: 1,
        id: 10,
        status: 'completed',
        conclusion: 'success',
      },
      {
        event: 'pull_request',
        workflow_id: 2,
        id: 11,
        status: 'completed',
        conclusion: 'failure',
      },
      {
        event: 'pull_request',
        workflow_id: 3,
        id: 12,
        status: 'in_progress',
        conclusion: null,
      },
      {
        event: 'pull_request',
        workflow_id: 4,
        id: 13,
        status: 'completed',
        conclusion: 'cancelled',
      },
      {
        event: 'pull_request',
        workflow_id: 5,
        id: 14,
        status: 'completed',
        conclusion: 'skipped',
      },
      {
        event: 'pull_request',
        workflow_id: 6,
        id: 15,
        status: 'completed',
        conclusion: 'timed_out',
      },
      {
        event: 'pull_request',
        workflow_id: 7,
        id: 16,
        status: 'completed',
        conclusion: 'action_required',
      },
      {
        event: 'pull_request',
        workflow_id: 8,
        id: 17,
        status: 'queued',
        conclusion: null,
      },
      {
        event: 'pull_request_target',
        workflow_id: 9,
        id: 18,
        status: 'completed',
        conclusion: 'failure',
      },
      {
        event: 'workflow_run',
        workflow_id: 10,
        id: 19,
        status: 'in_progress',
        conclusion: null,
      },
      {
        event: 'pull_request',
        workflow_id: 11,
        id: 20,
        status: 'completed',
        conclusion: 'failure',
      },
      {
        event: 'pull_request',
        workflow_id: 11,
        id: 21,
        status: 'completed',
        conclusion: 'success',
      },
    ];
    const dir = mkdtempSync(join(tmpdir(), 'triage-finalize-gate-'));
    try {
      writeFileSync(join(dir, 'runs.json'), JSON.stringify(runs));
      const { status, stdout, stderr } = runHelpers(
        `gate_counts '${join(dir, 'runs.json')}'`,
      );
      expect(stderr).toBe('');
      expect(status).toBe(0);
      // 9 deduped pull_request runs; 2 pending (in_progress + queued); red =
      // failure + cancelled + timed_out + action_required (the deduped
      // workflow 11 resolves to success; skipped and the non-PR failure are
      // not red).
      // 日本語: 重複除去後の pull_request 実行は 9 件。保留 2（in_progress と queued）。赤 = failure + cancelled +
      // timed_out + action_required の 4（重複除去したワークフロー 11 は success に解決され、skipped と
      // PR 以外の failure は赤に数えない）。
      expect(stdout.trim()).toBe('9\t2\t4');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('table_rows: suite-filtered, deduped by name, skipped dropped, failures first', () => {
    // Suite 1000 belongs to the latest pull_request run; suite 900 to a
    // superseded run of the same workflow; suite 2000 to a bot
    // (pull_request_target) run. Only suite-1000 checks may render.
    // 日本語: suite 1000 は最新の pull_request 実行、suite 900 は同じワークフローの置き換えられた古い実行、
    // suite 2000 は bot（pull_request_target）の実行に属する。描画されてよいのは suite 1000 のチェックだけ。
    // 【補足】期待値: 同名チェックは id の大きい方（success）だけ残し、skipped と自分自身（finalize-triage-ci）は除外、
    // 赤/未完了を先頭に並べる。出力は「名前\tstatus\tconclusion」。
    const runs = [
      {
        event: 'pull_request',
        workflow_id: 1,
        id: 100,
        check_suite_id: 1000,
      },
      { event: 'pull_request', workflow_id: 1, id: 90, check_suite_id: 900 },
      {
        event: 'pull_request_target',
        workflow_id: 2,
        id: 101,
        check_suite_id: 2000,
      },
    ];
    const checks = [
      {
        name: 'Test (ubuntu-latest)',
        id: 2,
        status: 'completed',
        conclusion: 'success',
        check_suite: { id: 1000 },
      },
      {
        name: 'Test (ubuntu-latest)',
        id: 1,
        status: 'completed',
        conclusion: 'failure',
        check_suite: { id: 1000 },
      },
      {
        name: 'old-run-check',
        id: 3,
        status: 'completed',
        conclusion: 'failure',
        check_suite: { id: 900 },
      },
      {
        name: 'triage',
        id: 4,
        status: 'completed',
        conclusion: 'failure',
        check_suite: { id: 2000 },
      },
      {
        name: 'skippy',
        id: 5,
        status: 'completed',
        conclusion: 'skipped',
        check_suite: { id: 1000 },
      },
      {
        name: 'running',
        id: 6,
        status: 'in_progress',
        conclusion: null,
        check_suite: { id: 1000 },
      },
      {
        name: 'finalize-triage-ci',
        id: 7,
        status: 'in_progress',
        conclusion: null,
        check_suite: { id: 1000 },
      },
      {
        name: 'redcheck',
        id: 8,
        status: 'completed',
        conclusion: 'cancelled',
        check_suite: { id: 1000 },
      },
      {
        name: 'beta',
        id: 9,
        status: 'completed',
        conclusion: 'success',
        check_suite: { id: 1000 },
      },
    ];
    const dir = mkdtempSync(join(tmpdir(), 'triage-finalize-table-'));
    try {
      writeFileSync(join(dir, 'checks.json'), JSON.stringify(checks));
      writeFileSync(join(dir, 'runs.json'), JSON.stringify(runs));
      const { status, stdout, stderr } = runHelpers(
        `table_rows '${join(dir, 'checks.json')}' '${join(dir, 'runs.json')}'`,
      );
      expect(stderr).toBe('');
      expect(status).toBe(0);
      expect(stdout.trimEnd().split('\n')).toEqual([
        'running\tin_progress\t',
        'redcheck\tcompleted\tcancelled',
        'beta\tcompleted\tsuccess',
        'Test (ubuntu-latest)\tcompleted\tsuccess',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces exactly the marked region and preserves the rest', () => {
    // 【補足】replace_region(本文, 新領域, 出力) が開始/終了マーカー間だけを差し替え、前後の文章を保つことを確認。
    const dir = mkdtempSync(join(tmpdir(), 'triage-finalize-io-'));
    try {
      writeFileSync(
        join(dir, 'body.md'),
        [
          'findings prose stays',
          '<!-- qwen-triage-ci sha=abc123 -->',
          '| old | table |',
          '<!-- /qwen-triage-ci -->',
          'footer stays',
        ].join('\n'),
      );
      writeFileSync(
        join(dir, 'region.md'),
        [
          '<!-- qwen-triage-ci sha=abc123 -->',
          '| new | table |',
          '<!-- /qwen-triage-ci -->',
        ].join('\n'),
      );
      const { status } = runHelpers(
        `replace_region '${join(dir, 'body.md')}' '${join(dir, 'region.md')}' '${join(dir, 'out.md')}'`,
      );
      expect(status).toBe(0);
      const out = readFileSync(join(dir, 'out.md'), 'utf8');
      expect(out).toContain('findings prose stays');
      expect(out).toContain('footer stays');
      expect(out).toContain('| new | table |');
      expect(out).not.toContain('| old | table |');
      // Markers survive so the NEXT finalize run can update again.
      // 日本語: マーカーは残るので、次回の finalize 実行でも再度更新できる。
      expect(out).toContain('<!-- qwen-triage-ci sha=abc123 -->');
      expect(out).toContain('<!-- /qwen-triage-ci -->');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the end marker is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'triage-finalize-noend-'));
    try {
      writeFileSync(
        join(dir, 'body.md'),
        ['<!-- qwen-triage-ci sha=abc123 -->', 'unterminated'].join('\n'),
      );
      writeFileSync(join(dir, 'region.md'), 'replacement');
      const { stdout } = runHelpers(
        [
          `replace_region '${join(dir, 'body.md')}' '${join(dir, 'region.md')}' '${join(dir, 'out.md')}'`,
          'echo "exit=$?"',
        ].join('\n'),
      );
      // Non-zero return, and no output file written: the caller leaves the
      // comment untouched rather than truncating it.
      // 日本語: 非ゼロで戻り、出力ファイルも書かない: 呼び出し側はコメントを切り詰めず手付かずのままにする。
      expect(stdout).toContain('exit=1');
      expect(() => readFileSync(join(dir, 'out.md'), 'utf8')).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when the end marker only appears before the begin marker', () => {
    // grep -qF proves both markers EXIST, not their order. Without the awk
    // END guard this shape opens the region at the begin marker, eats to
    // EOF (losing the signature and reviewed-commit footer), and exits 0.
    // 日本語: grep -qF は両マーカーの「存在」を示すだけで「順序」は示さない。awk の END ガードがないと、
    // この形では開始マーカーで領域を開いたまま EOF まで食べ（署名とレビュー済みコミットのフッターを失い）、
    // しかも終了コード 0 で終わってしまう。
    const dir = mkdtempSync(join(tmpdir(), 'triage-finalize-order-'));
    try {
      writeFileSync(
        join(dir, 'body.md'),
        [
          'quoted example: <!-- /qwen-triage-ci -->',
          'prose',
          '<!-- qwen-triage-ci sha=abc123 -->',
          '| old | table |',
          'FOOTER reviewed commit',
        ].join('\n'),
      );
      writeFileSync(join(dir, 'region.md'), 'replacement');
      const { stdout } = runHelpers(
        [
          `replace_region '${join(dir, 'body.md')}' '${join(dir, 'region.md')}' '${join(dir, 'out.md')}'`,
          'echo "exit=$?"',
        ].join('\n'),
      );
      expect(stdout).toContain('exit=1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割: GitHub Actions ワークフロー
// `.github/workflows/qwen-verify-cancel-on-close.yml`（PR が close されたら、その PR 向けに
// 走っている「verify（AI による検証）」ラン = workflow run をキャンセルする）の契約を固定する
// メタテスト（workflow meta-test）。
// - YAML を `yaml` パッケージで parse して、トリガー・権限・並行実行設定などの構造を検査する。
// - ワークフロー内の bash スクリプト（`run:`）を取り出し、`gh` CLI をスタブ（偽物）に差し替えた
//   PATH で実際に `bash -c` 実行し、どのランがキャンセルされるかを外部から観察する。
// - 「プロデューサー」側の `.github/workflows/qwen-triage.yml`（verify ランを起動し、PR に
//   状態コメントを書く側）とのマーカー文字列・run-name 形式の取り決めも一緒に固定する。
// AGENTS.md の方針により、これらのワークフローを変更したらこのテストも更新する必要がある。
// 実行: リポジトリルートで `npm run test:scripts:unit`（scripts/tests/vitest.config.ts）。
// bash 駆動のため Windows では除外される（同 config の exclude）。

// 【補足】ここはモジュール読み込み時（import 時）に 1 回だけ実行される。相対パスなので
// カレントディレクトリがリポジトリルートである前提。
const workflowPath = '.github/workflows/qwen-verify-cancel-on-close.yml';
const rawWorkflow = readFileSync(workflowPath, 'utf8');
const doc = parse(rawWorkflow);
const rawTriage = readFileSync('.github/workflows/qwen-triage.yml', 'utf8');
const triageDoc = parse(rawTriage);

describe('qwen-verify-cancel-on-close workflow', () => {
  // 【補足】構造（静的）検証: トリガーは pull_request_target の closed のみ、ワークフロー全体の
  // permissions は空 `{}`（最小権限）、PR 番号単位の concurrency（同じ PR の close ジョブ同士を
  // 直列化し、途中キャンセルはしない）、checkout をしない（pull_request_target は fork の
  // 信頼できないコードに書き込みトークンを渡しうるため、コードを取得しないことが安全策）。
  // さらに `run:` 内に `${{ }}` を直接埋め込まず env 経由で渡していることも確認する。
  // これは GitHub Actions のスクリプトインジェクション（ブランチ名などに細工された文字列が
  // シェルに展開される攻撃）対策の定石。
  it('triggers only on pull_request_target closed with per-PR concurrency, minimal permissions, and no checkout', () => {
    expect(doc.on).toEqual({
      pull_request_target: { types: ['closed'] },
    });
    expect(doc.permissions).toEqual({});
    expect(doc.concurrency).toEqual({
      group:
        'qwen-verify-cancel-on-close-${{ github.event.pull_request.number }}',
      'cancel-in-progress': false,
    });
    const job = doc.jobs['cancel-verify'];
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBe(5);
    expect(job.permissions).toEqual({
      actions: 'write',
      issues: 'read',
      'pull-requests': 'read',
    });
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(rawWorkflow).not.toContain('actions/checkout');
    const step = job.steps[0];
    expect(step.run).not.toContain('${{');
    expect(step.env.PR_NUMBER).toBe('${{ github.event.pull_request.number }}');
    expect(step.env.PR_HEAD_REPO).toBe(
      '${{ github.event.pull_request.head.repo.full_name }}',
    );
    expect(step.env.PR_HEAD_BRANCH).toBe(
      '${{ github.event.pull_request.head.ref }}',
    );
    expect(step.env.PR_CLOSED_AT).toBe(
      '${{ github.event.pull_request.closed_at || github.event.pull_request.merged_at || github.event.pull_request.updated_at }}',
    );
    expect(step.env.VERIFY_BOT_LOGIN).toBe(
      "${{ vars.REVIEW_BOT_LOGIN || 'qwen-code-review-bot' }}",
    );
  });

  // R1-4: producer contract pinned directly against qwen-triage.yml.
  // R1-4: プロデューサー側（qwen-triage.yml）との契約を、そのファイルを直接読んで固定する。
  // 【補足】「R1-4」などはレビューラウンド番号と指摘番号の識別子【推測】。キャンセル側は
  // (1) ジョブ名 `verify`、(2) run-name の「Qwen Triage — PR/Issue #<番号>」形式、
  // (3) PR コメント内の HTML コメントマーカー、に依存して対象ランを特定する。プロデューサー側が
  // これらを黙って変えるとキャンセルが静かに効かなくなるため、両ファイルを突き合わせて検証する。
  it('reads and pins the producer job key, run-name PR anchor, and status markers from qwen-triage.yml', () => {
    expect(triageDoc.jobs.verify).toBeTruthy();
    expect(triageDoc.jobs.verify.name).toBeUndefined(); // API job name must be `verify` （API 上のジョブ名が `verify` になるよう name: を付けない）
    expect(triageDoc['run-name']).toContain('PR/Issue #');
    // The consumer anchors its display_title regex to this exact prefix.
    // コンシューマー（キャンセル側）は display_title の正規表現をこの接頭辞に厳密にアンカーしている。
    expect(triageDoc['run-name'].startsWith('Qwen Triage — PR/Issue #')).toBe(
      true,
    );
    expect(rawWorkflow).toContain('^Qwen Triage — PR/Issue #');
    // R3-7: pin the COMPOSITION, not two independent substrings. A single
    // space after `#` keeps both substring assertions green while no real
    // title can ever match the consumer's regex.
    //
    // 日本語
    // R3-7: 2 つの部分文字列を別々に確認するのではなく「組み合わせ」を固定する。`#` の後に空白が
    // 1 つ入っただけでも、部分文字列の assert は両方通るのに、実際のタイトルはコンシューマーの
    // 正規表現に決して一致しなくなるため。
    // 【補足】手順: (1) run-name の `${{ ... }}` を 42 に置換して実際のタイトルを再現、
    // (2) キャンセル側スクリプトから jq の test("^Qwen Triage — PR/Issue #" + $pr + "$") の
    // 接頭辞部分を正規表現で抜き出す、(3) 再現タイトルが一致し、「# 42」（空白入り）は
    // 一致しないことを確認する。
    expect(triageDoc['run-name']).toMatch(
      /^Qwen Triage — PR\/Issue #\$\{\{ github\.event\.pull_request\.number /,
    );
    const rendered = triageDoc['run-name'].replace(/\$\{\{[^}]*\}\}/, '42');
    const consumerRe = rawWorkflow.match(
      /test\("(\^Qwen Triage — PR\/Issue #)" \+ \(\$pr \| tostring\) \+ /,
    );
    expect(consumerRe).toBeTruthy();
    expect(rawWorkflow).toContain('+ ($pr | tostring) + "$")');
    expect(new RegExp(`${consumerRe[1]}42$`).test(rendered)).toBe(true);
    expect(
      new RegExp(`${consumerRe[1]}42$`).test(
        rendered.replace('PR/Issue #42', 'PR/Issue # 42'),
      ),
    ).toBe(false);
    expect(triageDoc['run-name']).toContain('github.event.pull_request.number');
    expect(triageDoc['run-name']).toContain('github.event.issue.number');
    const verifyRun = triageDoc.jobs.verify.steps
      .map((s) => s.run ?? '')
      .join('\n');
    for (const marker of [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-state=running -->',
      'verify-run=',
    ]) {
      expect(verifyRun).toContain(marker);
      expect(rawWorkflow).toContain(marker);
    }
    expect(rawWorkflow).toContain('PR/Issue #');
  });

  // 【補足】動作（動的）検証の中心。キャンセル側の bash スクリプトを `gh` スタブ付きで何度も
  // 実行し、シナリオごとに「どのラン ID に cancel API を呼んだか」をログファイルで観察する。
  // 対象ランの探索元は 2 つ:
  //   Source 1: qwen-triage.yml の in_progress / queued ラン一覧（同一リポジトリの PR のみ）
  //   Source 2: PR コメントの `verify-run=<ID>` マーカー（bot 本人のコメントのみ信用）
  // 守るべき性質: 対象 PR のランは漏れなく止める／他 PR・reopen 後・偽造コメントは止めない／
  // API 失敗は警告して続行し、結果サマリーで「完全に調べた」と偽らない。
  it('cancels push, redirected-PR, empty-PR, and comment runs while protecting reopened PRs and rejecting forgeries', () => {
    const script = doc.jobs['cancel-verify'].steps[0].run;
    const dir = mkdtempSync(join(tmpdir(), 'verify-cancel-close-'));
    try {
      const cancels = join(dir, 'cancels.log');
      const runListCalls = join(dir, 'run-list-calls.log');
      const summary = join(dir, 'summary.md');

      // 【補足】PR_CLOSED_AT（T_CLOSE）より前に作られたランだけが「close 前の古いラン」として
      // キャンセル対象になる。T_AFTER のランは reopen 後の新しいランとみなして守る。
      const T_BEFORE = '2026-11-29T10:53:05Z';
      const T_CLOSE = '2026-11-29T11:38:25Z';
      const T_AFTER = '2026-11-29T11:39:10Z';

      // Stub `gh` serving realistic GitHub REST responses across both sources:
      // Source 1 (pull_request_target listing):
      // - 1001: in_progress verify run for PR 42 (legacy display_title) -> MUST cancel
      // - 1002: queued verify run for PR 42 (also in in_progress) -> MUST cancel ONCE
      // - 1003: triage-only run for PR 42 (`verify` skipped) -> MUST NOT cancel
      // - 1004: verify run for another PR (9999) -> MUST NOT cancel
      // - 1005: issue_comment run with unrelated [84,8,2,42] -> MUST NOT cancel via S1
      // - 1006: queued verify run for PR 42 returning HTTP 409 -> tolerated
      // - 1007: queued verify run whose `pull_requests` cleared to `[]` -> MUST cancel
      // - 1008: queued run with `pull_requests: []` for ANOTHER branch -> MUST NOT cancel
      // - 1009: new push run created AFTER PR_CLOSED_AT (reopen) -> MUST NOT cancel
      // - 1010: queued run whose `pull_requests` redirected to another open PR [43]
      //         on same head_branch, but display_title pins PR 42 -> MUST cancel
      // - 1011: queued run for PR 9999 sharing head_branch, display_title pins 9999 -> MUST NOT cancel
      // - 1015: queued run for PR 423 (near-miss prefix of 42) sharing head_branch -> MUST NOT cancel
      // - 1016: legacy run whose COMMIT SUBJECT merely mentions PR/Issue #42 -> MUST NOT cancel
      // - 1012: verify run whose GET /jobs fails -> warning + skip, not cancelled
      // - 1013: verify run whose GET /actions/runs/1013 fails -> warning + skip, not cancelled
      // - 1014: verify run whose POST /cancel fails with HTTP 500 -> warning, not cancelled
      //
      // Source 2 (PR 42 comments):
      // - 2001: bot-owned `verify-state=running` -> `issue_comment` run (T_BEFORE) -> MUST cancel
      // - 2002: bot-owned finalized comment -> MUST NOT cancel
      // - 2003: non-bot forged comment -> MUST NOT cancel
      // - 2004: bot-owned body-quoted markers -> MUST NOT cancel
      // - 2005: bot-owned non-triage workflow -> MUST NOT cancel
      // - 2009: bot-owned post-close run -> MUST NOT cancel
      //
      // 日本語
      // 現実的な GitHub REST 応答を返す `gh` スタブ。2 つの探索元それぞれについて:
      // Source 1（pull_request_target のラン一覧）:
      // - 1001: PR 42 の実行中 verify ラン（旧形式 display_title）-> 必ずキャンセル
      // - 1002: PR 42 の queued verify ラン（in_progress 一覧にも出る）-> キャンセルは 1 回だけ
      // - 1003: PR 42 の triage のみのラン（`verify` は skipped）-> キャンセルしない
      // - 1004: 別 PR（9999）の verify ラン -> キャンセルしない
      // - 1005: 無関係な [84,8,2,42] を持つ issue_comment ラン -> Source 1 経由ではキャンセルしない
      // - 1006: HTTP 409 を返す PR 42 の queued ラン -> 許容（既に終了済み扱い）
      // - 1007: `pull_requests` が `[]` に消えた queued verify ラン -> 必ずキャンセル
      // - 1008: 別ブランチで `pull_requests: []` の queued ラン -> キャンセルしない
      // - 1009: PR_CLOSED_AT より後に作られた新しいラン（reopen）-> キャンセルしない
      // - 1010: 同じ head_branch の別の open PR [43] に `pull_requests` が付け替わったが、
      //         display_title は PR 42 を固定している queued ラン -> 必ずキャンセル
      // - 1011: head_branch を共有し display_title が 9999 を固定する PR 9999 のラン -> キャンセルしない
      // - 1015: head_branch を共有する PR 423（42 の接頭辞に近い紛らわしい番号）-> キャンセルしない
      // - 1016: コミット件名で PR/Issue #42 に言及しているだけの旧形式ラン -> キャンセルしない
      // - 1012: GET /jobs が失敗する verify ラン -> 警告してスキップ、キャンセルしない
      // - 1013: GET /actions/runs/1013 が失敗する verify ラン -> 警告してスキップ、キャンセルしない
      // - 1014: POST /cancel が HTTP 500 で失敗する verify ラン -> 警告、キャンセル失敗
      //
      // Source 2（PR 42 のコメント）:
      // - 2001: bot 所有の `verify-state=running` -> `issue_comment` ラン（T_BEFORE）-> 必ずキャンセル
      // - 2002: bot 所有の確定済み（finalized）コメント -> キャンセルしない
      // - 2003: bot 以外による偽造コメント -> キャンセルしない
      // - 2004: bot 所有だが本文中に引用されたマーカー -> キャンセルしない
      // - 2005: bot 所有だが triage 以外のワークフロー（ci.yml）-> キャンセルしない
      // - 2009: bot 所有だが close 後に作られたラン -> キャンセルしない
      // 【補足】スタブは引数文字列 `$*` をパターンマッチして API ごとに応答を返す bash スクリプト。
      // STUB_* 環境変数で失敗・reopen などの状況を切り替える。1017〜1019 は上の一覧に無いが、
      // 下のアサーション（R3-1, R3-5）で使う追加ケース。テンプレートリテラル内の `\${...}` は
      // JS 側で展開させず bash 側の変数として残すためのエスケープ、`${T_BEFORE}` は JS 側で展開される。
      writeFileSync(
        join(dir, 'gh'),
        `#!/usr/bin/env bash
all="$*"
if [[ "$all" == *"actions/runs/"*"/cancel"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/cancel.*#\\1#')"
  printf '%s\\n' "$rid" >> "$CANCELS_LOG"
  if [ "$rid" = "1006" ]; then
    echo "gh: Cannot cancel a workflow run that is completed (HTTP 409)" >&2
    exit 1
  fi
  if [ "$rid" = "1014" ]; then
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
  fi
  if [ "$rid" = "1019" ]; then
    printf 'x\\n' >> "$CANCEL_1019"
    if [ "$(wc -l < "$CANCEL_1019" | tr -d ' ')" = "1" ]; then
      echo "gh: Internal Server Error (HTTP 500)" >&2
      exit 1
    fi
  fi
  echo '{}'
  exit 0
fi
if [[ "$all" == *"pulls/\${PR_NUMBER}"* ]]; then
  printf 'x\\n' >> "$STATE_CALLS"
  n="$(wc -l < "$STATE_CALLS" | tr -d ' ')"
  if [ "\${STUB_PR_STATE:-closed}" = "fail" ]; then exit 1; fi
  # Transient blip on the first read only; the retry must recover.
  if [ -n "\${STUB_STATE_FAIL_ONCE:-}" ] && [ "$n" = "1" ]; then exit 1; fi
  # Pre-flight succeeds, every later read is unreadable.
  if [ -n "\${STUB_STATE_FAIL_AFTER_FIRST:-}" ] && [ "$n" -gt 1 ]; then exit 1; fi
  # Reopen mid-sweep: closed for the pre-flight, open from the second read.
  if [ -n "\${STUB_REOPEN_AFTER_FIRST:-}" ] && [ "$n" -gt 1 ]; then echo open; exit 0; fi
  echo "\${STUB_PR_STATE:-closed}"
  exit 0
fi
if [[ "$all" == *"workflows/qwen-triage.yml/runs"* ]]; then
  printf '%s\\n' "$all" >> "$RUN_LIST_LOG"
  if [ -n "\${STUB_FAIL_LIST_RUNS:-}" ]; then exit 1; fi
  if [ -n "\${STUB_EMPTY:-}" ]; then echo '{"workflow_runs":[]}'; exit 0; fi
  case "$all" in
    *"status=in_progress"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1001,"event":"pull_request_target","display_title":"commit title A","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1002,"event":"pull_request_target","display_title":"commit title B","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1003,"event":"pull_request_target","display_title":"commit title C","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1004,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #9999","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":9999}]},
  {"id":1005,"event":"issue_comment","display_title":"commit title E","created_at":"${T_BEFORE}","head_branch":"main","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":84},{"number":8},{"number":2},{"number":42}]},
  {"id":1009,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_AFTER}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1012,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1013,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1014,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *"status=queued"*)
      cat <<JSON
{"workflow_runs":[
  {"id":1002,"event":"pull_request_target","display_title":"commit title B","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1006,"event":"pull_request_target","display_title":"commit title F","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1007,"event":"pull_request_target","display_title":"commit title G","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1008,"event":"pull_request_target","display_title":"commit title H","created_at":"${T_BEFORE}","head_branch":"feat/unrelated","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1010,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":43}]},
  {"id":1011,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #9999","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":9999}]},
  {"id":1015,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #423","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":423}]},
  {"id":1016,"event":"pull_request_target","display_title":"fix: mention PR/Issue #42 in docs","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[]},
  {"id":1017,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42 run-name: pin the number","created_at":"${T_BEFORE}","head_branch":"feat/other","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":100}]},
  {"id":1018,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #100 run-name: pin","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]},
  {"id":1019,"event":"pull_request_target","display_title":"Qwen Triage — PR/Issue #42","created_at":"${T_BEFORE}","head_branch":"feat/my-pr","head_repository":{"full_name":"QwenLM/qwen-code"},"pull_requests":[{"number":42}]}
]}
JSON
      ;;
    *) echo '{"workflow_runs":[]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"issues/\${PR_NUMBER}/comments"* ]]; then
  if [ -n "\${STUB_FAIL_LIST_COMMENTS:-}" ]; then exit 1; fi
  if [ -n "\${STUB_EMPTY:-}" ]; then echo '[]'; exit 0; fi
  if [ "\${PR_NUMBER}" != "42" ]; then echo '[]'; exit 0; fi
  cat <<'JSON'
[
  {
    "id": 1,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2001 -->\\n\\nRunning"
  },
  {
    "id": 2,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=2002 -->\\n\\nFinal report"
  },
  {
    "id": 3,
    "user": {"login": "random-external-user"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2003 -->\\n\\nForged"
  },
  {
    "id": 4,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=2004 -->\\n\\nQuoted below:\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2004 -->"
  },
  {
    "id": 5,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2005 -->\\n\\nWrong workflow"
  },
  {
    "id": 6,
    "user": {"login": "qwen-code-review-bot"},
    "body": "<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-state=running -->\\n<!-- qwen-triage:verify-run=2009 -->\\n\\nPost-reopen run"
  }
]
JSON
  exit 0
fi
if [[ "$all" == *"actions/runs/"*"/jobs"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+)/jobs.*#\\1#')"
  if [ "$rid" = "1012" ]; then exit 1; fi
  case "$rid" in
    1001|2001|2009|1010|1013|1014) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"in_progress"}]}' ;;
    1002|1007) echo '{"jobs":[{"name":"authorize","status":"completed"},{"name":"verify","status":"queued"}]}' ;;
    1003) echo '{"jobs":[{"name":"triage","status":"in_progress"},{"name":"verify","status":"completed","conclusion":"skipped"}]}' ;;
    1006) echo '{"jobs":[{"name":"verify","status":"pending"}]}' ;;
    *) echo '{"jobs":[{"name":"verify","status":"in_progress"}]}' ;;
  esac
  exit 0
fi
if [[ "$all" == *"actions/runs/"* ]]; then
  rid="$(printf '%s' "$all" | sed -E 's#.*actions/runs/([0-9]+).*#\\1#')"
  if [ "$rid" = "1013" ]; then exit 1; fi
  case "$rid" in
    2001) echo '{"id":2001,"event":"issue_comment","created_at":"${T_BEFORE}","path":".github/workflows/qwen-triage.yml","status":"in_progress","pull_requests":[{"number":84},{"number":8},{"number":2}]}' ;;
    2005) echo '{"id":2005,"event":"pull_request","created_at":"${T_BEFORE}","path":".github/workflows/ci.yml","status":"in_progress"}' ;;
    2009) echo '{"id":2009,"event":"issue_comment","created_at":"${T_AFTER}","path":".github/workflows/qwen-triage.yml","status":"in_progress"}' ;;
    1009) echo '{"id":1009,"event":"pull_request_target","created_at":"${T_AFTER}","path":".github/workflows/qwen-triage.yml","status":"in_progress"}' ;;
    *) echo "{\\"id\\":$rid,\\"event\\":\\"pull_request_target\\",\\"created_at\\":\\"${T_BEFORE}\\",\\"path\\":\\".github/workflows/qwen-triage.yml\\",\\"status\\":\\"in_progress\\"}" ;;
  esac
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const stateCalls = join(dir, 'state-calls.log');
      const cancel1019 = join(dir, 'cancel-1019.log');
      // 【補足】invoke: ログファイルを空にしてからキャンセル側スクリプトを 1 回実行するヘルパー。
      // PATH の先頭にスタブのディレクトリを置くことで、スクリプト内の `gh` がスタブに解決される。
      // 戻り値は「cancel を試みた ID の列（失敗・再試行も含む）」「ラン一覧 API を呼んだか」
      // 「PR 状態 API の呼び出し回数」「ステップサマリー」「標準出力」。
      const invoke = (extraEnv = {}) => {
        writeFileSync(cancels, '');
        writeFileSync(runListCalls, '');
        writeFileSync(summary, '');
        writeFileSync(stateCalls, '');
        writeFileSync(cancel1019, '');
        const res = spawnSync('bash', ['-c', script], {
          cwd: work,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            CANCELS_LOG: cancels,
            RUN_LIST_LOG: runListCalls,
            STATE_CALLS: stateCalls,
            CANCEL_1019: cancel1019,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_STEP_SUMMARY: summary,
            PR_NUMBER: '42',
            PR_HEAD_REPO: 'QwenLM/qwen-code',
            PR_HEAD_BRANCH: 'feat/my-pr',
            PR_CLOSED_AT: T_CLOSE,
            VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
            STUB_PR_STATE: 'closed',
            ...extraEnv,
          },
        });
        expect(res.status, res.stderr).toBe(0);
        return {
          cancelledIds: readFileSync(cancels, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean),
          runListCalled: readFileSync(runListCalls, 'utf8').trim().length > 0,
          stateCalls: readFileSync(stateCalls, 'utf8').trim()
            ? readFileSync(stateCalls, 'utf8').trim().split('\n').length
            : 0,
          summary: readFileSync(summary, 'utf8'),
          stdout: res.stdout,
        };
      };

      // Same-repo closed PR. Cancel ATTEMPTS, in candidate order: legacy
      // 1001/1002 (1002 deduped across statuses), 1014 (HTTP 500 -> warned,
      // loop continues), 1006 (HTTP 409 -> tolerated), empty-pull_requests
      // 1007, redirected-pull_requests 1010 (display_title pins PR 42), and
      // comment run 2001. Five of the seven attempts succeed.
      // Never attempted: triage-only 1003, other PR 1004/1011, near-miss
      // #423 1015, commit-subject mention 1016, unattributed 1005, unrelated
      // branch 1008, post-close 1009/2009, inspect-fail 1012/1013, finalized
      // 2002, forged 2003, body-quoted 2004, ci.yml 2005.
      //
      // 日本語
      // 同一リポジトリの closed PR。候補順でのキャンセル「試行」: 旧形式 1001/1002（1002 は
      // ステータス間で重複排除）、1014（HTTP 500 -> 警告してループ続行）、1006（HTTP 409 -> 許容）、
      // pull_requests が空の 1007、付け替えられた 1010（display_title が PR 42 を固定）、
      // コメント経由の 2001。7 試行のうち 5 つが成功する。
      // 一度も試行されないもの: triage のみの 1003、他 PR の 1004/1011、紛らわしい #423 の 1015、
      // コミット件名で言及しているだけの 1016、帰属不明の 1005、無関係ブランチの 1008、close 後の
      // 1009/2009、調査失敗の 1012/1013、確定済み 2002、偽造 2003、本文引用 2004、ci.yml の 2005。
      // 【注意: 実装との差異】上のコメントは古い説明で、下の期待値には 1014 の 3 回試行（cancel
      // 自体のリトライ）、1018、1019（1 回失敗後に成功）も含まれ、サマリーは「7 件キャンセル、
      // 失敗 1」となっている。コメントは追加ケース（R3-1, R3-5）導入前の状態のまま残っている。
      const sameRepo = invoke();
      expect(sameRepo.runListCalled).toBe(true);
      expect(sameRepo.cancelledIds).toEqual([
        '1001',
        '1002',
        '1014',
        '1014',
        '1014',
        '1006',
        '1007',
        '1010',
        '1018',
        '1019',
        '1019',
        '2001',
      ]);
      expect(sameRepo.summary).toContain(
        'cancelled 7 active verify run(s) (checked 14, skipped 5, failed 1)',
      );
      // R3-5: the cancel itself retries — 1019 fails once with 500 then lands.
      // R3-5: cancel 呼び出し自体がリトライされる — 1019 は 1 回 500 で失敗し、2 回目で成功する。
      expect(readFileSync(cancel1019, 'utf8').trim().split('\n').length).toBe(
        2,
      );
      // R3-1: a legacy run whose commit subject merely STARTS with the pin
      // prefix is still legacy. 1017 belongs to PR 100 -> never cancelled;
      // 1018 is PR 42's own legacy run -> must still be cancelled.
      //
      // 日本語
      // R3-1: コミット件名がたまたま固定用の接頭辞で「始まる」だけの旧形式ランは、依然として
      // 旧形式扱いとする。1017 は PR 100 のもの -> キャンセルしない。1018 は PR 42 自身の
      // 旧形式ラン -> それでもキャンセルしなければならない。
      // 【補足】display_title は「Qwen Triage — PR/Issue #42」で完全一致（末尾 `$`）した時だけ
      // 「番号が固定（pin）されている」とみなす。後ろに文字が続く場合は pin ではないため、
      // pull_requests 配列で判定する旧来ロジックに回る。
      expect(sameRepo.cancelledIds).not.toContain('1017');
      expect(sameRepo.cancelledIds).toContain('1018');
      expect(sameRepo.stdout).toContain(
        '::warning::Could not inspect run 1013; skipping cancel.',
      );
      expect(sameRepo.stdout).toContain(
        '::warning::Could not inspect jobs for run 1012; skipping cancel.',
      );
      expect(sameRepo.stdout).toContain(
        '::warning::Failed to cancel run 1014: gh: Internal Server Error (HTTP 500)',
      );
      expect(sameRepo.stdout).toContain(
        'Run 1006 already finished or cancelled (HTTP 409).',
      );

      // Fork PR: skips pull_request_target run listing, still cancels 2001.
      // fork からの PR: pull_request_target のラン一覧（Source 1）は調べないが、コメント経由の 2001 はキャンセルする。
      // 【補足】fork PR のランは head_branch が fork 側の名前で本リポジトリのブランチと衝突しうる
      // ため、ブランチ名ベースの照合はせず、bot コメント（Source 2）だけを信用する設計【推測】。
      const forkPr = invoke({ PR_HEAD_REPO: 'external-user/qwen-code' });
      expect(forkPr.runListCalled).toBe(false);
      expect(forkPr.cancelledIds).toEqual(['2001']);
      expect(forkPr.summary).toContain('cancelled 1 active verify run(s)');

      // Delayed close job arriving AFTER the PR was reopened / unreadable state.
      // close ジョブが遅れて実行され、その時点で PR が既に reopen 済み、または状態が読めない場合。
      // 【補足】どちらも「何もキャンセルせず、ラン一覧も取得しない」ことを確認する（安全側に倒す）。
      for (const state of ['open', 'fail']) {
        const reopened = invoke({ STUB_PR_STATE: state });
        expect(reopened.cancelledIds, `state=${state}`).toEqual([]);
        expect(reopened.runListCalled, `state=${state}`).toBe(false);
      }

      // Zero candidates: both sources confirmed empty -> explicit summary line.
      // 候補ゼロ: 両方の探索元が空だと確認できた -> その旨をサマリーに明示する。
      const empty = invoke({ STUB_EMPTY: '1' });
      expect(empty.cancelledIds).toEqual([]);
      expect(empty.summary).toContain(
        'No active verify runs found for closed PR #42',
      );
      expect(empty.summary).not.toContain('lookup incomplete');

      // Listing failures: must warn and NOT claim "No active verify runs found".
      // 一覧取得の失敗: 警告を出し、「アクティブな verify ランは無い」と断言してはならない。
      // 【補足】失敗を「0 件」と区別しないと、実際には止め損ねたランがあるのに完了したように見えてしまう。
      for (const failEnv of [
        { STUB_FAIL_LIST_RUNS: '1' },
        { STUB_FAIL_LIST_COMMENTS: '1' },
      ]) {
        const failedList = invoke({ STUB_EMPTY: '1', ...failEnv });
        expect(failedList.cancelledIds).toEqual([]);
        expect(failedList.summary).toContain('lookup incomplete');
        expect(failedList.summary).toContain('Warning: failed to list');
        expect(failedList.summary).not.toContain(
          'No active verify runs found for closed PR #42',
        );
      }

      // No bot login: comment attribution never ran, so a zero-candidate
      // sweep must not be reported as a complete lookup either.
      //
      // 日本語
      // bot のログイン名が無い場合: コメントの帰属判定（Source 2）が実行されていないので、
      // 候補ゼロの走査結果も「調査完了」と報告してはならない。
      const noBot = invoke({ STUB_EMPTY: '1', VERIFY_BOT_LOGIN: '' });
      expect(noBot.cancelledIds).toEqual([]);
      expect(noBot.summary).toContain('lookup incomplete');
      expect(noBot.summary).not.toContain(
        'No active verify runs found for closed PR #42',
      );

      // R2-1 (Critical): two same-repo PRs share `feat/my-pr`, so GitHub lists
      // BOTH numbers on each run. Closing PR 43 must NOT reach run 1010, whose
      // title pins PR 42 and which is still A's in-flight round — the legacy
      // `pull_requests` arm is gated off whenever a pin is present. The
      // un-pinned legacy run 1007 (empty pull_requests, same branch) still goes.
      //
      // 日本語
      // R2-1（Critical）: 同一リポジトリの 2 つの PR が `feat/my-pr` を共有すると、GitHub は各ランに
      // 両方の PR 番号を載せる。PR 43 を close しても、タイトルが PR 42 を固定していて PR 42（A）の
      // 進行中ラウンドである 1010 に手を出してはならない — pin がある場合は `pull_requests` による
      // 旧来の判定経路は無効化される。pin の無い旧形式ラン 1007（pull_requests が空、同じブランチ）は
      // 依然としてキャンセルされる。
      const otherPr = invoke({ PR_NUMBER: '43' });
      expect(otherPr.cancelledIds).toEqual(['1007']);
      expect(otherPr.summary).toContain('cancelled 1 active verify run(s)');

      // R2-4: one transient 5xx on the live-state read must be retried, not
      // reported as "the PR was reopened".
      // R2-4: PR 状態の読み取りで一時的な 5xx が 1 回起きたらリトライすべきで、「PR が reopen された」と報告してはならない。
      const blip = invoke({ STUB_STATE_FAIL_ONCE: '1' });
      expect(blip.cancelledIds).toEqual(sameRepo.cancelledIds);
      expect(blip.stateCalls).toBeGreaterThan(1);
      expect(blip.summary).not.toContain('no longer closed');

      // R2-4: an unreadable state is annotated, never passed off as a fact.
      // R2-4: 読めなかった状態は注記として残し、事実（「closed ではない」等）として扱わない。
      // 【補足】stateCalls が 3 = 状態読み取りは最大 3 回試行されることを固定している。
      const unreadable = invoke({ STUB_PR_STATE: 'fail' });
      expect(unreadable.cancelledIds).toEqual([]);
      expect(unreadable.stateCalls).toBe(3);
      expect(unreadable.stdout).toContain(
        '::warning::Could not confirm PR #42 state; refusing to cancel.',
      );
      expect(unreadable.summary).toContain('Could not confirm PR #42 state');
      expect(unreadable.summary).not.toContain('no longer closed');

      // R2-5(a): reopen DURING the sweep — the pre-flight reads closed, the
      // per-candidate re-check reads open, so the loop stops before cancelling.
      //
      // 日本語
      // R2-5(a): 走査の「途中」で reopen された場合 — 事前確認（pre-flight）では closed、候補ごとの
      // 再確認では open と読めるので、ループはキャンセル前に停止する。
      // 【補足】キャンセルは取り消せない操作なので、各キャンセル直前に毎回 PR 状態を再確認している。
      const midReopen = invoke({ STUB_REOPEN_AFTER_FIRST: '1' });
      expect(midReopen.cancelledIds).toEqual([]);
      expect(midReopen.summary).toContain('reopened while cancelling');

      // R2-4: an UNREADABLE re-check mid-sweep skips that candidate and keeps
      // going; it must not be reported as a reopen nor abandon the sweep.
      //
      // 日本語
      // R2-4: 走査途中の再確認が「読めない」場合は、その候補だけスキップして続行する。reopen と
      // 報告したり、走査全体を放棄したりしてはならない。
      const midUnreadable = invoke({ STUB_STATE_FAIL_AFTER_FIRST: '1' });
      expect(midUnreadable.cancelledIds).toEqual([]);
      expect(midUnreadable.stdout).toContain(
        '::warning::Could not confirm PR #42 state before cancelling run',
      );
      expect(midUnreadable.summary).not.toContain('reopened while cancelling');
      expect(midUnreadable.stateCalls).toBeGreaterThan(6);

      // Malformed / empty PR_NUMBER must refuse without any cancel call.
      // 不正な形式・空の PR_NUMBER は、cancel を一切呼ばずに拒否しなければならない。
      // 【補足】`42; rm -rf /` のようなシェルインジェクション風の値で、数値検証が効くことを確認する。
      const bad = invoke({ PR_NUMBER: '42; rm -rf /' });
      expect(bad.cancelledIds).toEqual([]);
      expect(bad.runListCalled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Dekker interlock regressions (P1 & P2-1):
  // - Comment POST must succeed (retried on transient failure) before build/agent.
  // - Post-registration state re-check must CONFIRM OPEN (fail closed on unreadable state).
  //
  // 日本語
  // Dekker インターロックの回帰テスト（P1 と P2-1）:
  // - 状態コメントの POST が（一時的失敗はリトライして）成功してからでないと、build/agent に進まない。
  // - 登録後の PR 状態の再確認で OPEN を「確認」できなければならない（読めなければ閉じる側＝実行しない側に倒す）。
  // 【補足】Dekker のアルゴリズム（2 者の相互排他）になぞらえた設計。
  //   プロデューサー: 「running コメントを書く」→「PR が OPEN か読む」
  //   キャンセル側:   「PR が closed になる（イベント）」→「running コメントを読んでキャンセル」
  // 互いに「書いてから相手を読む」順序なので、どのタイミングで close されても、
  // 「プロデューサーが close に気付いて止まる」か「キャンセル側が running コメントを見つける」の
  // どちらかが必ず成立し、close 済み PR で verify が走り続ける隙間が無くなる。
  // テストでは qwen-triage.yml の「Resolve PR（id: pr）」ステップと publish-verify ジョブの
  // 「Post verification report comment」ステップを続けて実行し、結果のコメント状態を観察する。
  it('requires successful status registration and confirmed OPEN state before entering build/agent', () => {
    const resolveScript = triageDoc.jobs.verify.steps.find(
      (s) => s.id === 'pr',
    ).run;
    const publishScript = triageDoc.jobs['publish-verify'].steps.find(
      (s) => s.name === 'Post verification report comment',
    ).run;
    expect(resolveScript && publishScript).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'verify-dekker-'));
    try {
      // 【補足】stateFile は PR コメント一覧を模した JSON（スタブが読み書きする疑似サーバー状態）。
      // こちらの `gh` スタブは Node.js スクリプト（shebang に現在の node 実行ファイルを指定）で、
      // コメントの POST/PATCH/GET や PR 状態の問い合わせを再現する。counts.json には API ごとの
      // 呼び出し回数を記録し、リトライ回数の検証に使う。
      const stateFile = join(dir, 'comments.json');
      const ghStub = join(dir, 'gh');
      writeFileSync(
        ghStub,
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const all = args.join(' ');
const stateFile = process.env.STATE_FILE;
const load = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = (arr) => fs.writeFileSync(stateFile, JSON.stringify(arr));
const bodyArg = () => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('body=@')) return fs.readFileSync(a.slice(6), 'utf8');
    if (a.startsWith('body=')) return a.slice(5);
    if ((a === '-f' || a === '-F') && args[i + 1]) {
      const v = args[i + 1];
      if (v.startsWith('body=@')) return fs.readFileSync(v.slice(6), 'utf8');
      if (v.startsWith('body=')) return v.slice(5);
    }
  }
  return '';
};
const bump = (k) => {
  const f = process.env.COUNTS_FILE;
  const o = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  o[k] = (o[k] || 0) + 1;
  fs.writeFileSync(f, JSON.stringify(o));
  return o[k];
};
if (all.includes('api user')) {
  if (process.env.STUB_FAIL_API_USER) process.exit(1);
  console.log('qwen-code-review-bot'); process.exit(0);
}
if (all.includes('/collaborators/')) { console.log('write'); process.exit(0); }
if (all.includes('--json state,isDraft,mergeable')) {
  console.log(JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE' }));
  process.exit(0);
}
if (all.includes('--json state --jq .state')) {
  const n = bump('state');
  if (process.env.STUB_FAIL_POST_STATE) process.exit(1);
  if (process.env.STUB_FAIL_POST_STATE_ONCE && n === 1) process.exit(1);
  console.log(process.env.STUB_POST_STATE || 'OPEN');
  process.exit(0);
}
if (all.includes('/pulls/') && all.includes('/files')) {
  console.log('packages/core/src/a.ts');
  process.exit(0);
}
if (all.includes('--json number,title')) {
  console.log(JSON.stringify({ number: 7, title: 't', headRefOid: 'c'.repeat(40), author: { login: 'maintainer' } }));
  process.exit(0);
}
if (all.includes('issues/comments/') && (all.includes('-X PATCH') || all.includes('--method PATCH'))) {
  const id = Number(all.match(/issues\\/comments\\/(\\d+)/)[1]);
  const arr = load();
  const item = arr.find((c) => c.id === id);
  if (!item) process.exit(1);
  item.body = bodyArg();
  save(arr);
  process.exit(0);
}
if (all.includes('/comments') && all.includes('--method GET')) {
  console.log(JSON.stringify(load()));
  process.exit(0);
}
if (all.includes('/issues/7/comments') && !all.includes('--method GET')) {
  // Resolve PR posts the status with an INLINE body (-f body=...); the
  // publisher posts the report from a FILE (-F body=@...). Fail only the
  // inline one, modelling a transient outage that has recovered by publish.
  const fileBody = args.some(
    (a, i) =>
      a.startsWith('body=@') ||
      ((a === '-f' || a === '-F') && (args[i + 1] || '').startsWith('body=@')),
  );
  if (process.env.STUB_FAIL_STATUS_POST && !fileBody) process.exit(1);
  const arr = load();
  const id = 555 + arr.length;
  arr.push({ id, user: { login: 'qwen-code-review-bot' }, body: bodyArg() });
  save(arr);
  if (!fileBody) {
    const n = bump('post');
    // Transient blip: the write never landed, the retry must succeed.
    if (process.env.STUB_FAIL_STATUS_POST_ONCE && n === 1) {
      save(load().filter((c) => c.id !== id));
      process.exit(1);
    }
    // Edge 502 AFTER the write committed: the comment exists but the client
    // saw an error. A blind re-POST would strand a duplicate running comment.
    if (process.env.STUB_POST_COMMITTED_BUT_FAILED && n === 1) process.exit(1);
  }
  process.exit(0);
}
if (all.includes('/pulls/7')) {
  // REST state is only ever open/closed — a merged PR reads closed.
  console.log(
    (process.env.STUB_POST_STATE || 'OPEN') === 'OPEN' ? 'open' : 'closed',
  );
  process.exit(0);
}
process.exit(0);
`,
        { mode: 0o755 },
      );

      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      const countsFile = join(dir, 'counts.json');
      // 【補足】runChain: (1) Resolve PR スクリプトを実行し、GITHUB_OUTPUT ファイル（key=value 形式）
      // から decision / verdict / head_oid などの出力を読み取る、(2) その出力と終了コードを環境変数に
      // 詰めて publish スクリプトを実行する、という実ワークフローの 2 段階を再現するヘルパー。
      // DOWNLOAD_OUTCOME=failure は検証レポートのアーティファクトが無い状況を模している【推測】。
      const runChain = (extraEnv = {}) => {
        writeFileSync(stateFile, '[]');
        writeFileSync(countsFile, '{}');
        const temp = mkdtempSync(join(dir, 'run-'));
        const out = join(temp, 'out');
        writeFileSync(out, '');
        const r = spawnSync('bash', ['-c', resolveScript], {
          cwd: temp,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            STATE_FILE: stateFile,
            COUNTS_FILE: countsFile,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '9001',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_OUTPUT: out,
            GITHUB_STEP_SUMMARY: '/dev/null',
            RUNNER_TEMP: temp,
            PR_NUMBER: '7',
            RUN_URL: 'https://run/9001',
            VERIFY_TRUST: 'trusted',
            SPONSORED_OID: '',
            REVIEW_OPENAI_API_KEY: 'k',
            REVIEW_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
            OPENAI_MODEL: 'm',
            ...extraEnv,
          },
        });
        const outputs = {};
        for (const l of readFileSync(out, 'utf8').split('\n')) {
          const i = l.indexOf('=');
          if (i > 0) outputs[l.slice(0, i)] = l.slice(i + 1);
        }
        const commentsAfterResolve = JSON.parse(
          readFileSync(stateFile, 'utf8'),
        );
        const p = spawnSync('bash', ['-c', publishScript], {
          cwd: work,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            STATE_FILE: stateFile,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_RUN_ID: '9001',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_STEP_SUMMARY: '/dev/null',
            RUNNER_TEMP: temp,
            PR_NUMBER: '7',
            RUN_URL: 'https://run/9001',
            AUTOMATIC_ROUND: 'false',
            VERIFY_RESULT: r.status === 0 ? 'success' : 'failure',
            VERDICT: outputs.verdict ?? '',
            VERIFY_HEAD_OID: outputs.head_oid ?? '',
            VERIFY_JOB_HEAD_OID: outputs.head_oid ?? '',
            SKIP_REASON: outputs.skip_reason ?? '',
            PREPARE_FAILURE_PHASE: '',
            DOWNLOAD_OUTCOME: 'failure',
            ...extraEnv,
          },
        });
        expect(p.status, p.stderr).toBe(0);
        return {
          resolveStatus: r.status,
          resolveStdout: r.stdout,
          counts: JSON.parse(readFileSync(countsFile, 'utf8')),
          commentsAfterResolve,
          outputs,
          comments: JSON.parse(readFileSync(stateFile, 'utf8')),
        };
      };

      // Case 1: status posted (#555), PR CLOSED before re-check -> a real
      // decision about the PR: verdict=skipped, exit 0, comment PATCH-finalized.
      //
      // 日本語
      // ケース 1: 状態コメント（#555）は投稿済み、再確認前に PR が CLOSED になった -> PR についての
      // 確かな判断なので: verdict=skipped、終了コード 0、コメントは PATCH で確定状態に更新される。
      const closedAfterPost = runChain({ STUB_POST_STATE: 'CLOSED' });
      expect(closedAfterPost.resolveStatus).toBe(0);
      expect(closedAfterPost.outputs.decision).toBe('skip');
      expect(closedAfterPost.outputs.verdict).toBe('skipped');
      expect(closedAfterPost.comments).toHaveLength(1);
      expect(closedAfterPost.comments[0].body).not.toContain(
        'verify-state=running',
      );
      expect(closedAfterPost.comments[0].body).toContain('not run — skipped');

      // Case 2: registration fails after all retries AND the PR merged ->
      // infrastructure exit, and publish-verify stays silent on the closed PR.
      //
      // 日本語
      // ケース 2: リトライを尽くしても登録に失敗し、かつ PR はマージ済み -> インフラ障害として
      // 終了（exit 1）し、publish-verify は閉じた PR に何もコメントしない。
      const postFailedAndMerged = runChain({
        STUB_FAIL_STATUS_POST: '1',
        STUB_POST_STATE: 'MERGED',
      });
      expect(postFailedAndMerged.resolveStatus).toBe(1);
      expect(postFailedAndMerged.outputs.decision).toBe('skip');
      expect(postFailedAndMerged.outputs.verdict).toBeUndefined();
      expect(postFailedAndMerged.comments).toHaveLength(0);

      // Case 3: registration alone is load-bearing — POST fails while the PR
      // is still CONFIRMED OPEN, so the state re-check cannot rescue the run.
      // An unreadable/failed API answer decides nothing about the PR, so it
      // must route to the infrastructure notice, NOT a benign skip that the
      // automatic lane would silence.
      //
      // 日本語
      // ケース 3: 登録（コメント POST）そのものが不可欠 — PR がまだ OPEN と確認できている状態で
      // POST が失敗するので、状態の再確認ではこのランを救えない。読めない／失敗した API 応答は
      // PR について何も決めていないので、自動レーン（automatic lane）が黙殺してしまう無害な skip
      // ではなく、インフラ障害の通知に回さなければならない。
      const postFailedWhileOpen = runChain({
        STUB_FAIL_STATUS_POST: '1',
        STUB_POST_STATE: 'OPEN',
      });
      expect(postFailedWhileOpen.resolveStatus).toBe(1);
      expect(postFailedWhileOpen.outputs.decision).toBe('skip');
      expect(postFailedWhileOpen.outputs.verdict).toBeUndefined();
      expect(postFailedWhileOpen.resolveStdout).toContain(
        '::error::Could not register verify run ID after retries',
      );
      expect(postFailedWhileOpen.comments).toHaveLength(1);
      expect(postFailedWhileOpen.comments[0].body).toContain(
        'infrastructure failure',
      );
      expect(
        postFailedWhileOpen.comments.some((c) =>
          c.body.includes('verify-state=running'),
        ),
      ).toBe(false);

      // Case 4: status posted, but the post-registration state query is
      // unreadable -> fail CLOSED as infrastructure, and finalize the comment.
      //
      // 日本語
      // ケース 4: 状態コメントは投稿済みだが、登録後の状態問い合わせが読めない -> インフラ障害として
      // 安全側（実行しない側）に倒し、コメントは確定状態にする（running のまま残さない）。
      const stateUnreadable = runChain({ STUB_FAIL_POST_STATE: '1' });
      expect(stateUnreadable.resolveStatus).toBe(1);
      expect(stateUnreadable.outputs.decision).toBe('skip');
      expect(stateUnreadable.outputs.verdict).toBeUndefined();
      expect(stateUnreadable.resolveStdout).toContain(
        '::error::Could not re-read PR #7 state after status registration',
      );
      expect(stateUnreadable.comments).toHaveLength(1);
      expect(stateUnreadable.comments[0].body).not.toContain(
        'verify-state=running',
      );
      expect(stateUnreadable.comments[0].body).toContain(
        'infrastructure failure',
      );

      // Case 5 (positive control): registration succeeds and state is
      // confirmed OPEN -> the guards must NOT block a normal round.
      //
      // 日本語
      // ケース 5（陽性対照 / positive control）: 登録に成功し状態も OPEN と確認できた -> ガードが
      // 通常のラウンドを妨げてはならない。
      const happyPath = runChain({ STUB_POST_STATE: 'OPEN' });
      expect(happyPath.resolveStatus).toBe(0);
      expect(happyPath.outputs.decision).toBe('run');
      expect(happyPath.outputs.head_oid).toBe('c'.repeat(40));

      // Case 6: the common trigger — the PR was MERGED after registration.
      // A confirmed non-OPEN answer is a real decision, so it stays a skip.
      //
      // 日本語
      // ケース 6: よくある発火経路 — 登録後に PR がマージされた。OPEN でないと確認できた応答は
      // 確かな判断なので、skip のままとする。
      const mergedAfterPost = runChain({ STUB_POST_STATE: 'MERGED' });
      expect(mergedAfterPost.resolveStatus).toBe(0);
      expect(mergedAfterPost.outputs.decision).toBe('skip');
      expect(mergedAfterPost.outputs.verdict).toBe('skipped');
      expect(mergedAfterPost.comments).toHaveLength(1);
      expect(mergedAfterPost.comments[0].body).toContain('not run — skipped');
      expect(mergedAfterPost.comments[0].body).not.toContain(
        'verify-state=running',
      );

      // R2-5(b): the retries exist for a TRANSIENT blip — pin the success path
      // and the attempt count, so `for attempt in 1 2 3` cannot shrink to 1.
      //
      // 日本語
      // R2-5(b): リトライは一時的な失敗（transient blip）のためにある — 成功経路と試行回数を固定し、
      // `for attempt in 1 2 3` が 1 回に縮められても気付けるようにする。
      const postBlip = runChain({ STUB_FAIL_STATUS_POST_ONCE: '1' });
      expect(postBlip.resolveStatus).toBe(0);
      expect(postBlip.outputs.decision).toBe('run');
      expect(postBlip.counts.post).toBe(2);
      expect(postBlip.comments).toHaveLength(1);

      const stateBlip = runChain({ STUB_FAIL_POST_STATE_ONCE: '1' });
      expect(stateBlip.resolveStatus).toBe(0);
      expect(stateBlip.outputs.decision).toBe('run');
      expect(stateBlip.counts.state).toBe(2);

      // R2-2: the POST committed server-side but the client saw an error. The
      // retry must ADOPT that comment, not create a second `running` one that
      // publish-verify (which finalizes only the newest) would never clear.
      //
      // 日本語
      // R2-2: POST はサーバー側で確定したが、クライアントにはエラーが見えたケース。リトライでは
      // そのコメントを「採用（adopt）」しなければならず、2 つ目の `running` コメントを作っては
      // ならない。publish-verify は最新のコメントしか確定させないので、古い方が running のまま残る。
      // 【補足】counts.post が 1 = 再 POST せず、既存コメントを bot ログイン名で探して採用したことを示す。
      const adopted = runChain({ STUB_POST_COMMITTED_BUT_FAILED: '1' });
      expect(adopted.resolveStatus).toBe(0);
      expect(adopted.outputs.decision).toBe('run');
      expect(adopted.counts.post).toBe(1);
      expect(adopted.commentsAfterResolve).toHaveLength(1);
      expect(
        adopted.commentsAfterResolve.filter((c) =>
          c.body.includes('verify-state=running'),
        ),
      ).toHaveLength(1);

      // R3-2: with no bot login there is nothing to adopt by, so a committed-
      // but-failed POST must NOT be retried blindly — stop and take the
      // infrastructure exit rather than strand a duplicate running comment.
      //
      // 日本語
      // R3-2: bot ログイン名が無いと採用の手掛かりが無いので、「確定したが失敗に見えた」POST を
      // 闇雲にリトライしてはならない — 重複した running コメントを放置するより、停止して
      // インフラ障害として終了する。
      const noIdentity = runChain({
        STUB_FAIL_API_USER: '1',
        STUB_POST_COMMITTED_BUT_FAILED: '1',
      });
      expect(noIdentity.resolveStatus).toBe(1);
      expect(noIdentity.counts.post).toBe(1);
      expect(noIdentity.commentsAfterResolve).toHaveLength(1);
      expect(noIdentity.outputs.verdict).toBeUndefined();

      // R2-5(c): the infrastructure exits were chosen for the AUTOMATIC lane's
      // silence rule — a requested round and an automatic one must both leave
      // a notice, never a silently dropped round.
      //
      // 日本語
      // R2-5(c): インフラ障害での終了（exit 1）は、自動レーンの「黙っている」ルールを考慮して
      // 選ばれた — 依頼されたラウンドでも自動ラウンドでも、必ず通知コメントを残し、ラウンドが
      // 黙って消えることがあってはならない。
      for (const env of [
        { STUB_FAIL_STATUS_POST: '1', STUB_POST_STATE: 'OPEN' },
        { STUB_FAIL_POST_STATE: '1' },
      ]) {
        const auto = runChain({ ...env, AUTOMATIC_ROUND: 'true' });
        expect(auto.resolveStatus).toBe(1);
        expect(auto.comments).toHaveLength(1);
        expect(auto.comments[0].body).toContain('infrastructure failure');
        expect(auto.comments[0].body).not.toContain('verify-state=running');
      }

      // R2-5(d): producer -> consumer marker contract, end to end. Feed the
      // body Resolve PR ACTUALLY emitted into the cancel workflow's own jq
      // filter; reordering the header must break extraction even though every
      // marker substring is still present.
      //
      // 日本語
      // R2-5(d): プロデューサー -> コンシューマーのマーカー契約をエンドツーエンドで検証する。
      // Resolve PR が「実際に」出力したコメント本文を、キャンセル側ワークフロー自身の jq フィルタに
      // 通す。ヘッダーの並びを変えたら、マーカーの部分文字列がすべて残っていても抽出が失敗する
      // べきである。
      // 【補足】キャンセル側スクリプトから `jq -sr --arg bot ... '<filter>'` の filter 部分を
      // 正規表現で切り出し、本物の jq コマンドで実行している（jq がインストール済みである前提）。
      // 期待値 9001 は GITHUB_RUN_ID、すなわちコメントに埋め込まれた verify-run の ID。
      const emitted = runChain({ STUB_POST_STATE: 'OPEN' })
        .commentsAfterResolve[0].body;
      const consumer = doc.jobs['cancel-verify'].steps[0].run;
      const filter = consumer.match(
        /jq -sr --arg bot "\$VERIFY_BOT_LOGIN" \\\n\s*'([\s\S]*?)' \\\n/,
      )?.[1];
      expect(filter).toBeTruthy();
      const extract = (body) =>
        spawnSync(
          'jq',
          ['-sr', '--arg', 'bot', 'qwen-code-review-bot', filter],
          {
            input: JSON.stringify([
              { id: 1, user: { login: 'qwen-code-review-bot' }, body },
            ]),
            encoding: 'utf8',
          },
        );
      const good = extract(emitted);
      expect(good.status, good.stderr).toBe(0);
      expect(good.stdout.trim()).toBe('9001');
      // Same markers, blank line moved after the first marker line.
      // マーカーは同じまま、空行を最初のマーカー行の直後に移動したもの（抽出できないことを期待）。
      const reordered = emitted.replace(
        '<!-- qwen-triage:verify -->\n',
        '<!-- qwen-triage:verify -->\n\n',
      );
      expect(reordered).toContain('<!-- qwen-triage:verify-state=running -->');
      expect(extract(reordered).stdout.trim()).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Cases 2-4 each exhaust the 3-attempt retry loop (2 x sleep 2).
    // ケース 2〜4 はそれぞれ 3 回試行のリトライループを使い切る（sleep 2 が 2 回）。
    // 【補足】そのため下の第 3 引数でこのテストのタイムアウトを 60 秒（60_000 ms）に延ばしている。
  }, 60_000);
});

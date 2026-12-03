/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// 【補足】このファイルの役割:
// .github/workflows/qwen-fleet-shepherd.yml（Fleet Shepherd = ボット PR 群の「羊飼い」
// ワークフロー）の契約を固定する vitest テスト。scripts/tests/ 配下の他のワークフロー
// メタテストと同様、AGENTS.md の「CI 定義を変えたら scripts/tests/*.test.js を更新する」
// ルールの対象になる。テストは大きく 2 種類:
// 1. 文字列ピン留め: YAML 本文に特定の文字列・正規表現が含まれる/含まれないことを確認する。
// 2. 振る舞いリプレイ（behavioral replay）: YAML から bash 関数や jq プログラムを
//    「一字一句そのまま（VERBATIM）」正規表現で抜き出し、偽の `gh` コマンド（PATH の
//    先頭に置いたスタブ）や GNU date の代替関数と組み合わせて実際に bash/jq で実行し、
//    出力を検証する。抜き出しの正規表現がマッチしなくなれば（ワークフロー側の変更＝
//    drift）、テストが赤になる仕組み。
// 用語: tick = cron による 1 回の実行（15 分ごと）、lever = PR を前進させる個々の
// 自動操作（衝突時の autofix ディスパッチ、update-branch、no-op PR のクローズ等）、
// wedged = queued のまま GitHub が開始しないワークフローラン、fail closed = 状態が読めない
// ときは安全側（何もしない／延期）に倒すこと。コメント中の「R7-4」等は
// レビューラウンド番号と指摘番号（例: 第 7 ラウンドの 4 番目）を指す。
// 関連: .github/workflows/qwen-autofix.yml（本ワークフローが起動・監視する autofix
// ループ。マーカーやラベルの「生産側」）。
// 【補足】テスト対象のワークフロー YAML を文字列のまま 1 回だけ読む。相対パスなので、
// リポジトリルートを cwd として vitest を実行する前提（Node の readFileSync は
// Java の Files.readString に相当）。
const workflow = readFileSync(
  '.github/workflows/qwen-fleet-shepherd.yml',
  'utf8',
);

// GNU `date -u -d` shim for the behavioral replays — on macOS hosts BSD date
// lacks `-d`, so route it through node. Shared by every date-shim replay
// (R7-4/R2-10): a fix to the shim must land once, not diverge across copies —
// so the shim keeps GNU's two traps faithfully: `date -d ""` SUCCEEDS (today
// 00:00, emulated as NOW_EPOCH - 43200 — inside the lever's age window at the
// fixtures' noon) and an unparsable date exits NON-zero. A 'NaN'-with-rc-0
// copy is not a bash number ($(( NOW_EPOCH - NaN )) reads it as 0) and would
// bless behavior no host produces. Answers ONLY the +%s call shape it
// emulates (R9-9): any other format falls through to the system date, so a
// format-string mutation cannot hide behind the shim.
// 日本語
// 振る舞いリプレイ用の GNU `date -u -d` 互換シム（shim）。macOS の BSD date には
// `-d` がないため、node 経由で計算する。date シムを使うすべてのリプレイで共有する
// （R7-4/R2-10）: シムの修正は 1 か所に入れるべきで、コピーごとに食い違わせない。
// そのためシムは GNU の 2 つの落とし穴を忠実に再現する: `date -d ""` は「成功」し
// （当日 00:00 を返す。ここでは NOW_EPOCH - 43200 で模擬し、フィクスチャの正午から見て
// レバーの年齢ウィンドウ内に入る）、解析不能な日付は 0 以外の終了コードで終わる。
// 'NaN' を返して rc=0 で終わるコピーは bash の数値にならず（$(( NOW_EPOCH - NaN )) は
// 0 として読まれる）、実機では起きない振る舞いを合格させてしまう。
// エミュレートするのは +%s の呼び出し形だけ（R9-9）: 他のフォーマットはシステムの
// date にフォールスルーするので、フォーマット文字列の改変がシムに隠れることはない。
// 【補足】これは bash の関数定義文字列で、各リプレイの bash -c スクリプト先頭に
// 埋め込まれる。bash では同名関数が外部コマンドより優先されるため、ワークフローの
// `date -u -d "$ts" +%s` 呼び出しがこの関数に横取りされる。
const gnuDateShim = `date() { if [[ "$1" == '-u' && "$2" == '-d' && "$4" == '+%s' ]]; then node -e 'const a = process.argv[1]; const t = a === "" ? Number(process.env.NOW_EPOCH) - 43200 : Math.floor(new Date(a).getTime() / 1000); if (Number.isNaN(t)) process.exit(1); console.log(t)' "$3"; else command date "$@"; fi; }`;

// The `wedged` predicate is defined once in the workflow and reused by the
// in-flight count, the census, and the liveness re-dispatch guard; tests
// replay it VERBATIM so a drift in any of them fails here.
// 日本語
// `wedged`（詰まり）判定の述語はワークフロー内で 1 回だけ定義され、in-flight（実行中）
// 件数、census（詰まりランの集計）、liveness 再ディスパッチのガードで再利用される。
// テストはそれを一字一句そのまま（VERBATIM）リプレイするので、どれかが変わればここで失敗する。
// 【補足】`?.[1]` はオプショナルチェーン: マッチしなければ undefined になり、
// 後続の expect(...).toBeTruthy() で検出される（Java の NullPointerException にはならない）。
const zombieDef = workflow.match(/ZOMBIE_JQ='([\s\S]*?)'\n/)?.[1];

// The SCAN_INFLIGHT program is extracted once and replayed by both the
// foreign-dispatch test and the wedged-queue test — one copy, so a workflow
// edit updates one extraction instead of drifting between two.
// 日本語
// SCAN_INFLIGHT の jq プログラムは 1 回だけ抽出し、外部ディスパッチ（foreign-dispatch）の
// テストと queued 詰まりのテストの両方でリプレイする。コピーを 1 つにすることで、
// ワークフローを編集したときに抽出を 1 か所直せば済み、2 つの間でずれない。
// 【補足】末尾の replace は YAML の run: ブロック由来の 12 文字インデントを取り除き、
// 単体の jq プログラムとして実行できる形に戻している。
const inflightProgram = workflow
  .match(
    /SCAN_INFLIGHT="\$\(jq -r --arg lvrun "\$\{PREV_LIVENESS_RUN\}" --arg now "\$\{NOW_EPOCH\}" --arg zmin "\$\{ZOMBIE_QUEUED_MINUTES\}" "\$\{ZOMBIE_JQ\}"'([\s\S]*?)' \/tmp\/scan-runs\.json/,
  )?.[1]
  ?.replace(/\n {12}/g, '\n');

// The `review-address (<pr>, …)` display-name contract, extracted from the
// PRODUCER (R2-7): GitHub builds a matrix job's display name from the job id
// plus the matrix values joined in the target object's key order, so the
// busy rail's prefix capture stands on (a) no job-level `name:`, (b) exactly
// one matrix dimension, (c) `pr` emitted first. Extracted once here so the
// contract test below and the rail's fixture names cannot drift apart.
// 日本語
// `review-address (<pr>, …)` という表示名の契約を、生成側（PRODUCER: qwen-autofix.yml）
// から抽出する（R2-7）。GitHub はマトリックスジョブの表示名を「ジョブ ID + マトリックス値を
// ターゲットオブジェクトのキー順で連結したもの」から作るため、busy rail（実行中判定）の
// 前方一致キャプチャは次の前提に立つ: (a) ジョブレベルの `name:` がない、
// (b) マトリックスの次元がちょうど 1 つ、(c) `pr` が最初に出力される。
// ここで 1 回だけ抽出するので、下の契約テストと rail のフィクスチャ名がずれない。
// 【補足】qwen-autofix.yml の `TARGETS="$(jq -c ... '. + [{pr: $pr, ...}]'` 部分から
// オブジェクトのキー名を出現順に取り出し、例えば ['pr', ...] のような配列にする。
const autofixTargetsKeys = [
  ...(
    readFileSync('.github/workflows/qwen-autofix.yml', 'utf8').match(
      /TARGETS="\$\(jq -c \\[\s\S]*?'\. \+ \[\{([^}]*)\}\]'/,
    )?.[1] ?? ''
  ).matchAll(/(\w+): \$/g),
].map((m) => m[1]);

// The rail fixtures' job names are BUILT from the producer's key order: a
// key reorder (or a renamed first key) on the qwen-autofix.yml side turns
// the rail replays red here instead of leaving the rail to capture nothing —
// fail-OPEN — in production.
// 日本語
// rail のフィクスチャのジョブ名は、生成側のキー順から「組み立てる」。qwen-autofix.yml 側で
// キーの並び替え（または先頭キーの改名）があると、ここで rail のリプレイが赤になる。
// そうでなければ本番で rail が何もキャプチャせず、fail-OPEN（危険側に倒れる）になってしまう。
// 【補足】pr 以外のマトリックス値は 'x' で埋める。status の既定値 = 'in_progress'
// （JS のデフォルト引数。Java のオーバーロードの代わり）。
const reviewAddressJob = (pr, status = 'in_progress') => ({
  name: `review-address (${autofixTargetsKeys
    .map((k) => (k === 'pr' ? pr : 'x'))
    .join(', ')})`,
  status,
});

// 【補足】以降はすべて 1 つの describe 内の it 群。各 it は「YAML の文字列ピン留め」か
// 「抽出したシェル/jq の振る舞いリプレイ」のどちらか（または両方）で 1 つの契約を守る。
describe('fleet shepherd workflow', () => {
  // 【補足】actions/checkout を使わないことを確認する。毎 tick（15 分ごと）走るため、
  // 不要な checkout は無駄なコストになる。
  it('runs checkout-free — every read goes through the API', () => {
    // The run step reads no repo files (the flake registry is gone with the
    // rerun lever), so a checkout would be pure per-tick waste.
    // 実行ステップはリポジトリのファイルを読まない（flake レジストリは rerun レバー廃止と
    // ともに消えた）ので、checkout は tick ごとの純粋な無駄になる。
    expect(workflow).not.toContain('actions/checkout');
  });

  // 【補足】15 分ごとの cron 起動と、手動実行（workflow_dispatch）の dry_run 入力があることを確認する。
  it('ticks on a schedule with a manual dry-run escape hatch', () => {
    expect(workflow).toContain("cron: '*/15 * * * *'");
    expect(workflow).toContain('workflow_dispatch');
    expect(workflow).toContain('dry_run');
    expect(workflow).toContain('DRY-RUN');
  });

  // 【補足】対象リポジトリ限定・停止スイッチ・同時実行制御・タイムアウト・bash の
  // 厳格モードという「安全装置」がすべて宣言されていることを確認する。
  it('is scoped, killable, and never self-cancels mid-action', () => {
    expect(workflow).toContain("github.repository == 'QwenLM/qwen-code'");
    // Global kill switch: flipping one repository variable stops all writes.
    // グローバル停止スイッチ: リポジトリ変数を 1 つ切り替えるだけで全書き込みが止まる。
    expect(workflow).toContain("vars.FLEET_SHEPHERD_DISABLED != 'true'");
    // A tick performs real writes; a newer tick must queue, not cancel it.
    // 1 回の tick は実際に書き込みを行うので、新しい tick はキャンセルせず待ち行列に入る必要がある。
    expect(workflow).toContain("group: 'fleet-shepherd'");
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).toContain('timeout-minutes: 15');
    // The strict-mode contract the comments, if-wrappers, and the act()
    // behavioral replay all assume is DECLARED, not left to Actions'
    // default shell (which has -e but not pipefail).
    // 日本語
    // コメント、if ラッパー、act() の振る舞いリプレイがすべて前提とする厳格モードの契約を
    // Actions のデフォルトシェル（-e はあるが pipefail はない）任せにせず、明示的に宣言する。
    expect(workflow).toContain('set -eo pipefail');
  });

  // 【補足】対象 PR の絞り込みを検証する: ボット作成・main 向け・フォークでない・
  // autofix/skip ラベルなしの PR だけを巡回し、PR ごとの情報は一覧 API 1 回で取得すること。
  // 後半では jq フィルタを実際に実行して、skip ラベル付きやフォーク PR が除外されることも確かめる。
  it('walks only in-repo main-targeting bot PRs', () => {
    expect(workflow).toContain(
      'AUTOFIX_BOT: "${{ vars.AUTOFIX_BOT_LOGIN || \'qwen-code-dev-bot\' }}"',
    );
    expect(workflow).toContain('--author "${AUTOFIX_BOT}" --base main');
    // Fail CLOSED on the fork field, matching the autofix workflow's
    // convention (jq's // treats false as empty; == false rejects a
    // missing field instead of passing it through).
    // 日本語
    // フォーク判定フィールドは fail CLOSED にする（autofix ワークフローの慣例と同じ）。
    // jq の // は false を空扱いするので使えず、== false ならフィールド欠落を通過させずに弾ける。
    expect(workflow).toContain('.isCrossRepository == false');
    expect(workflow).not.toContain('.isCrossRepository != true');
    // One list call carries all per-PR metadata — no N+1 gh pr view loop.
    // 一覧取得 1 回で PR ごとのメタデータをすべて運ぶ。gh pr view を PR ごとに呼ぶ N+1 ループはしない。
    expect(workflow).toContain(
      '--json number,headRefName,headRefOid,mergeable,isCrossRepository,statusCheckRollup',
    );
    // Per-PR metadata still rides the list calls — the sole gh pr view is
    // live_skip's recheck immediately before a mutation, whose exported
    // payload the auto-release scope check and the no-op notice's live
    // state/head guard ride (no second read).
    // 日本語
    // PR ごとのメタデータは引き続き一覧取得に乗る。唯一の gh pr view は、変更操作の直前に
    // live_skip が行う再確認で、そこでエクスポートされたペイロードを自動解放（auto-release）の
    // スコープ確認と no-op 通知の live な状態/head ガードが使い回す（2 回目の読み取りはしない）。
    expect(workflow.split('gh pr view').length - 1).toBe(1);
    expect(workflow).toContain(
      'gh pr view "${pr}" --repo "${REPO}" --json labels,state,headRefOid',
    );
    expect(workflow).toContain(
      'index($a) != null) and ([.labels[]?.name] | index($b) != null)\' <<< "${LIVE_LABELS_JSON}"',
    );
    // autofix/skip is the maintainer opt-out honored at every engagement
    // path: a skip-labeled PR gets no shepherd levers and no dashboard row.
    // Replay the filter VERBATIM to prove the label actually excludes.
    // 日本語
    // autofix/skip はメンテナーによるオプトアウトで、すべての関与経路で尊重される:
    // skip ラベル付き PR には shepherd のレバーも、ダッシュボードの行もない。
    // フィルタを一字一句そのままリプレイして、ラベルが実際に除外することを証明する。
    // 【補足】下の fixture は 1=通常（残る）、2=skip ラベル付き、3=フォーク、
    // 4=isCrossRepository 欠落（fail closed で除外）。結果が [1] だけであることを検証する。
    expect(workflow).toContain("SKIP_LABEL: 'autofix/skip'");
    const fleetFilter = workflow.match(
      /jq --arg skip "\$\{SKIP_LABEL\}" \\\n\s+'([\s\S]*?)' \\\n\s+\/tmp\/fleet-raw\.json/,
    )?.[1];
    expect(fleetFilter).toBeTruthy();
    const kept = JSON.parse(
      execFileSync('jq', ['--arg', 'skip', 'autofix/skip', fleetFilter], {
        encoding: 'utf8',
        input: JSON.stringify([
          { number: 1, isCrossRepository: false, labels: [] },
          {
            number: 2,
            isCrossRepository: false,
            labels: [{ name: 'autofix/skip' }],
          },
          { number: 3, isCrossRepository: true, labels: [] },
          { number: 4, labels: [] },
        ]),
      }),
    ).map((r) => r.number);
    expect(kept).toEqual([1]);
    // The PRODUCER must request labels too — the filter replay above stays
    // green on fixtures even if a future edit drops the field and every PR
    // silently bypasses the opt-out.
    // 日本語
    // 生成側（gh pr list の呼び出し）も labels を要求していなければならない。上のフィルタの
    // リプレイはフィクスチャ上では緑のままなので、将来の編集でフィールドが落ちると、
    // すべての PR が黙ってオプトアウトをすり抜けてしまう。
    expect(workflow).toContain(
      '--limit 50 --json number,headRefName,headRefOid,mergeable,isCrossRepository,statusCheckRollup,labels',
    );
    // The snapshot filter is only tick-start state: every MUTATING lever
    // re-checks the live label first (fail closed — an unreadable label
    // state counts as skipped), so consent withdrawn mid-tick still wins
    // before a dispatch or branch sync.
    // 日本語
    // スナップショットのフィルタは tick 開始時点の状態にすぎない。変更を伴うレバーはすべて
    // 直前に live なラベルを再確認する（fail closed — ラベル状態が読めなければ skip 扱い）ので、
    // tick の途中で同意が撤回されても、ディスパッチやブランチ同期の前にそれが優先される。
    expect(workflow).toContain('live_skip() {');
    expect(workflow).toContain('return 0');
    // Reason-aware notes: an API outage (fail closed) is never reported as
    // a maintainer decision, and the per-tick budget is checked BEFORE the
    // PAT-backed live read so an exhausted tick stops spending API calls.
    // 日本語
    // 理由を区別したメモ: API 障害（fail closed）をメンテナーの判断として報告しない。
    // また tick ごとの予算（budget）は PAT を使う live 読み取りの「前」に確認するので、
    // 予算を使い切った tick はそれ以上 API 呼び出しを消費しない。
    expect(workflow).toContain("LIVE_SKIP_REASON='unreadable'");
    expect(workflow).toContain('consent withdrawn, no %s');
    expect(workflow).toContain('fail closed, no %s');
    expect(workflow).toMatch(
      /DISPATCHES\}" -ge "\$\{MAX_CONFLICT_DISPATCHES_PER_TICK\}" \]\]; then[\s\S]{0,200}elif live_skip "\$\{PR\}"; then[\s\S]{0,800}conflict_paused "\$\{PR\}"; then/,
    );
    expect(workflow).toMatch(
      /SYNCS\}" -ge "\$\{MAX_SYNCS_PER_TICK\}" \]\]; then[\s\S]{0,160}elif live_skip "\$\{PR\}"; then/,
    );
    // PAT identity is verified before any write.
    // 書き込みの前に PAT の認証主体（identity）を検証する。
    expect(workflow).toContain(
      "::error::CI_DEV_BOT_PAT authenticates as '${bot_actor:-unknown}'",
    );
  });

  // 【補足】資格情報の使い分けを検証する: ワークフロー起動はワークフロートークン、
  // コメント・update-branch・ダッシュボードはボットの PAT を使うこと。
  it('splits credentials by purpose', () => {
    // Dispatches ride the workflow token (actions: write)…
    // ディスパッチはワークフロートークン（actions: write）で行う…
    expect(workflow).toContain("actions: 'write'");
    expect(workflow).toContain(
      'env GITHUB_TOKEN="${ACTIONS_TOKEN}" gh workflow run qwen-autofix.yml',
    );
    // …while comments, update-branch, and the dashboard use the bot PAT so
    // synced branches still trigger CI and writes carry the bot identity.
    // 日本語
    // …一方、コメント、update-branch、ダッシュボードはボットの PAT を使う。そうすることで
    // 同期したブランチでも CI が起動し、書き込みにボットの名義が付く。
    // 【補足】GITHUB_TOKEN による操作は新しいワークフローを起動しない GitHub の仕様があるため、
    // CI を走らせたい push 系の操作には PAT が必要。
    expect(workflow).toContain("GITHUB_TOKEN: '${{ secrets.CI_DEV_BOT_PAT }}'");
    expect(workflow).toContain('pulls/${PR}/update-branch');
  });

  // 【補足】各レバー（衝突ディスパッチ、ベース同期）が冪等（何度実行しても同じ結果）で、
  // tick ごとの上限があり、状態不明時は延期する（fail closed）ことをまとめて検証する。
  it('applies each lever idempotently with per-tick caps', () => {
    // Conflict dispatch: once per conflicted head SHA, marker-deduped, gated
    // on quiet checks (mirroring the autofix scan's own predicate so a
    // dispatch is never wasted on a scan that will skip), and the marker is
    // posted ONLY after a successful dispatch.
    // 日本語
    // 衝突ディスパッチ: 衝突した head SHA ごとに 1 回だけ、マーカーで重複排除し、
    // チェックが静かなとき（autofix スキャン自身の判定と同じ条件。スキップされるスキャンに
    // ディスパッチを無駄遣いしないため）に限って行う。マーカーはディスパッチ成功後に「だけ」投稿する。
    expect(workflow).toContain(
      '<!-- fleet-shepherd conflict-dispatch sha=%s -->',
    );
    expect(workflow).toContain('-f pr_number="${PR}"');
    expect(workflow).toContain('deferring conflict dispatch');
    expect(workflow).toContain('return "${rc}"');
    expect(workflow).toMatch(
      /if act "#\$\{PR\}: dispatch autofix for conflict resolution"/,
    );
    // The dispatch counts against the budget the moment it happens; a marker
    // outage only changes the note (the busy-set below absorbs a retry).
    // 日本語
    // ディスパッチは実行した瞬間に予算を消費する。マーカー投稿の障害はメモの文言を
    // 変えるだけ（再試行は下の busy-set が吸収する）。
    expect(workflow).toMatch(
      /DISPATCHES=\$\(\( DISPATCHES \+ 1 \)\)[\s\S]{0,400}if act "#\$\{PR\}: post conflict notice"/,
    );
    expect(workflow).toContain(
      'marker post failed — busy-set defers duplicates while the run lives',
    );
    // The shepherd builds its OWN busy-set from live autofix runs' matrix
    // jobs (schedule/dispatch runs never surface in a PR's check rollup), so
    // marker-failure retry idempotency does not lean on any autofix-side
    // dedup that may not be merged: a PR with a review-address job running or
    // queued is deferred, and an unreadable run snapshot defers every
    // conflict dispatch because busy-state is then UNKNOWN.
    // 日本語
    // shepherd は、実行中の autofix ランのマトリックスジョブから「自前の」busy-set
    // （処理中 PR の集合）を作る（schedule/dispatch 起動のランは PR のチェック一覧に
    // 出てこないため）。これにより、マーカー投稿失敗時の再試行の冪等性が、まだマージされて
    // いないかもしれない autofix 側の重複排除に頼らずに済む: review-address ジョブが
    // 実行中またはキュー中の PR は延期され、ラン一覧のスナップショットが読めなければ
    // busy 状態が「不明」なので、すべての衝突ディスパッチを延期する。
    expect(workflow).toContain(
      'capture("^review-address \\\\((?<pr>[0-9]+),") | .pr',
    );
    expect(workflow).toMatch(
      /if \[\[ "\$\{BUSY_OK\}" != "true" \]\]; then[\s\S]{0,300}elif \[\[ "\$\{SHEP_BUSY\}" == \*" \$\{PR\} "\* \]\]; then/,
    );
    expect(workflow).toContain(
      'review-address already in flight — deferring dispatch',
    );
    expect(workflow).toContain(
      'busy-state unknown (runs or jobs read failed) — deferring dispatch',
    );
    // EVERY jobs read is tracked — a partial enumeration is unknown
    // busy-state, not a smaller busy-set; and BUSY_OK inherits SCAN_RUNS_OK
    // so a failed run-list read defers conflict dispatches the same way.
    // 日本語
    // ジョブの読み取りはすべて追跡する — 一部しか列挙できなければ「小さい busy-set」ではなく
    // 「busy 状態不明」とする。また BUSY_OK は SCAN_RUNS_OK を引き継ぐので、ラン一覧の
    // 読み取り失敗でも同じように衝突ディスパッチが延期される。
    expect(workflow).toContain('BUSY_OK="${SCAN_RUNS_OK}"');
    expect(workflow).toContain(
      'jobs read failed for run ${LIVE_RUN}; busy-state unknown',
    );
    // Stale-base sync: threshold-gated, self-limiting (behind_by resets),
    // never while checks are in flight, and a compare-and-swap on the head.
    // 日本語
    // 古いベースの同期: 閾値で制御され、自己制限的（同期後は behind_by がリセットされる）、
    // チェック実行中には行わず、head に対する compare-and-swap（expected_head_sha）で行う。
    expect(workflow).toContain("BEHIND_SYNC_THRESHOLD: '25'");
    expect(workflow).toContain(
      '"${BEHIND}" -ge "${BEHIND_SYNC_THRESHOLD}" && "${PENDING}" == "0"',
    );
    expect(workflow).toContain('-f expected_head_sha="${HEAD}"');
    // WAITING and REQUESTED are also not-yet-final check states.
    // WAITING と REQUESTED もまだ確定していないチェック状態として扱う。
    expect(workflow).toContain(
      'IN("QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED")',
    );
    // Markers are consumed only by the conflict lever, so the paginated
    // comments read lives inside the CONFLICTING branch: the majority of the
    // fleet never fetches it, and a failed read defers just that lever
    // (never acting on empty history) instead of dropping the PR from the
    // dashboard and the other levers.
    // 日本語
    // マーカーを使うのは衝突レバーだけなので、ページングするコメント読み取りは CONFLICTING
    // 分岐の中にある: フリートの大半はそれを取得しない。読み取りに失敗してもそのレバーだけを
    // 延期し（空の履歴をもとに行動しない）、PR をダッシュボードや他のレバーから落とさない。
    expect(workflow).toContain('marker read failed — deferring dispatch');
    expect(workflow).toContain('MARKS_OK=false');
    expect(workflow).not.toContain('marker read failed; skipping this tick');
    expect(workflow).toMatch(
      /if \[\[ "\$\{MERGEABLE\}" == "CONFLICTING" \]\]; then[\s\S]{0,900}gh api "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/comments" --paginate/,
    );
    // A failed fleet fetch must not masquerade as an empty fleet — and it
    // must not exit either (B5): the takeover/needs-human processing runs
    // off its OWN enumerations, so the fleet failure degrades to a loud
    // error row and the tick falls through to the dashboard write (which
    // carries the liveness watermark). Pin the WHOLE failure branch — an
    // exit statement BEFORE the warning escapes a forward-only scan
    // (R8-11).
    // 日本語
    // フリート取得の失敗を「空のフリート」に見せかけてはならず、exit してもいけない（B5）:
    // takeover/needs-human の処理は自前の列挙で動くので、フリート取得失敗は目立つエラー行に
    // 格下げし、tick はダッシュボード書き込み（liveness の watermark を運ぶ）まで進む。
    // 失敗分岐「全体」をピン留めする — 警告より前にある exit 文は、前方にだけ探す検査を
    // すり抜けてしまうため（R8-11）。
    // 【補足】fleetFetch は「gh pr list ... の if ! から else FLEET_OK=true まで」を丸ごと抜き出し、
    // その中に exit がないこと、エラー行の文言と FLEET_OK=false があることを確認する。
    const fleetFetch = workflow.match(
      /if ! gh pr list --repo "\$\{REPO\}" --state open --author "\$\{AUTOFIX_BOT\}" --base main[\s\S]*?\n {10}else\n {12}FLEET_OK=true/,
    )?.[0];
    expect(fleetFetch).toBeTruthy();
    expect(fleetFetch).not.toMatch(/\n\s*exit( 0| 1)?\s*($|;)/m);
    expect(fleetFetch).toContain(
      'fleet enumeration failed; the bot-fleet table shows an error row this tick',
    );
    expect(fleetFetch).toContain(
      '⚠️ fleet enumeration unreadable this tick | fail closed — fleet levers skipped',
    );
    expect(fleetFetch).toContain('FLEET_OK=false');
    // The fleet walk is gated on FLEET_OK so the error row is the only row
    // — the success side assigns true, and the gate CLOSES before the
    // takeover section, so a fleet fetch failure can never skip the
    // independently-fed levers (R8-14).
    // 日本語
    // フリートの巡回は FLEET_OK で囲まれているので、失敗時はエラー行だけが表示される。
    // 成功側は true を代入し、ゲートは takeover セクションの「前」で閉じるため、フリート取得が
    // 失敗しても、独立したデータで動く他のレバーがスキップされることはない（R8-14）。
    expect(workflow).toContain('FLEET_OK=true');
    expect(workflow).toMatch(
      /if \[\[ "\$\{FLEET_OK\}" == "true" \]\]; then\n\s+while IFS= read -r ROW; do/,
    );
    expect(workflow).toMatch(
      /done < <\(jq -c '\.\[\]' \/tmp\/fleet\.json\)\n {10}fi # FLEET_OK\n\n {10}# ---- takeover pool/,
    );
    // Per-tick blast-radius caps.
    // tick ごとの影響範囲（blast radius）の上限。
    expect(workflow).toContain("MAX_SYNCS_PER_TICK: '3'");
    expect(workflow).toContain("MAX_CONFLICT_DISPATCHES_PER_TICK: '2'");
  });

  // 【補足】flaky な CI の再実行は別ワークフロー（CI Failure Patrol）の担当であり、
  // shepherd 側に再実行のコードが残っていないことを確認する。
  it('leaves flaky-rerun ownership with the CI Failure Patrol', () => {
    // Two scheduled rerun owners raced each other live; the shepherd only
    // reports red CI and never reruns anything.
    // 日本語
    // スケジュール実行される再実行担当が 2 つあると実際に競合した。shepherd は赤い CI を
    // 報告するだけで、何も再実行しない。
    expect(workflow).toContain('NON-GOAL: rerunning flaky-failed CI');
    expect(workflow).toContain('qwen-ci-flaky-rerun.yml');
    expect(workflow).toContain('reruns owned by CI Failure Patrol');
    expect(workflow).not.toContain('gh run rerun');
    expect(workflow).not.toContain('known-flakes');
    expect(workflow).not.toContain('RERUN_MAX_ATTEMPTS');
  });

  // 【補足】GitHub の cron は止まることがあるため、autofix の定期スキャンが一定時間
  // （60 分）走っていなければ shepherd が自らディスパッチする「liveness（生存監視）」レバーの契約を検証する。
  it('keeps the autofix scan alive when cron goes silent', () => {
    expect(workflow).toContain("SCAN_LIVENESS_MINUTES: '60'");
    expect(workflow).toContain('-f phase=review');
    // Never stacks a liveness scan on top of an in-flight one.
    // 実行中の liveness スキャンの上に、さらに liveness スキャンを重ねない。
    expect(workflow).toContain('"${SCAN_INFLIGHT}" == "0"');
    // The liveness signal counts SCHEDULE runs plus the shepherd's own
    // liveness dispatch, attributed by RECORDED RUN ID (a same-tick conflict
    // dispatch sits seconds from the watermark, so timestamp proximity would
    // count its two-hour run and starve the watchdog).
    // 日本語
    // liveness のシグナルには SCHEDULE 起動のランと shepherd 自身の liveness ディスパッチを数え、
    // 後者は「記録したラン ID」で帰属させる（同じ tick の衝突ディスパッチは watermark の数秒後に
    // 作られるため、時刻の近さで判定すると、その 2 時間かかるランを数えてしまい watchdog が飢える）。
    expect(workflow).toContain('[.[] | select(.event == "schedule")] | first');
    expect(workflow).toContain(
      '<!-- fleet-shepherd liveness-dispatched: ${LIVENESS_OUT} run=${LIVENESS_RUN_OUT:-none} -->',
    );
    expect(workflow).toContain("grep -oE 'run=[0-9]+'");
    // The dispatched run's id is captured right after the dispatch, while no
    // other dispatch can exist yet in the tick (conflict dispatches come
    // later in the walk).
    // 日本語
    // ディスパッチしたランの ID はディスパッチ直後に取得する。この時点では tick 内に
    // 他のディスパッチはまだ存在しえない（衝突ディスパッチは巡回の後半で行われる）。
    expect(workflow).toContain('--event workflow_dispatch --limit 5');
    expect(workflow).toContain('DISPATCH_T0=');
    // A wide window so event storms can't push schedule runs out of view;
    // databaseId feeds the busy-set walk over the same snapshot.
    // 日本語
    // イベントが殺到しても schedule ランが視界から押し出されないよう、広いウィンドウを取る。
    // databaseId は同じスナップショット上での busy-set 巡回に使われる。
    expect(workflow).toContain(
      '--limit 50 --json event,createdAt,status,databaseId',
    );
    // ONE snapshot call feeds the age, in-flight, and busy-set computations
    // (the only other run-list is the post-dispatch id capture).
    // 日本語
    // 1 回のスナップショット取得で、経過時間・実行中件数・busy-set の計算をまかなう
    // （他のラン一覧取得は、ディスパッチ後の ID 取得だけ）。
    expect(
      workflow.match(/--limit 50 --json event,createdAt,status,databaseId/g) ??
        [],
    ).toHaveLength(1);
    // A FAILED snapshot read is UNKNOWN, not an empty repo: no '[]' fallback
    // (which would zero in-flight AND blank the schedule signal, stacking a
    // duplicate scan); instead the lever is gated off for the tick.
    // 日本語
    // スナップショット読み取りの「失敗」は不明であって、空のリポジトリではない: '[]' への
    // フォールバックはしない（それをすると実行中件数がゼロになり schedule シグナルも消え、
    // 重複スキャンを積んでしまう）。代わりにこの tick ではレバーをゲートで止める。
    expect(workflow).not.toContain("echo '[]' > /tmp/scan-runs.json");
    expect(workflow).toContain(
      'run-list read failed; liveness lever and conflict dispatches skipped',
    );
    // The FULL gate, including the wedge self-limit: a still-wedged recorded
    // liveness run keeps it closed, so an ATTRIBUTED persistent wedge plants
    // one corpse per snapshot window at worst, not one per watermark cycle (a
    // run=none attribution fallback records no id the guard could see).
    // 日本語
    // 詰まりの自己制限を含む「完全な」ゲート: 記録済みの liveness ランがまだ詰まっていれば
    // ゲートは閉じたまま。帰属できた持続的な詰まりでも、最悪でスナップショットのウィンドウ
    // 1 つにつき 1 つの死骸ランしか作らず、watermark の周期ごとに 1 つ作ることはない
    // （run=none の帰属フォールバックはガードが見られる ID を記録しない）。
    expect(workflow).toContain(
      '"${DASH_LOOKUP_OK}" == "true" && "${SCAN_RUNS_OK}" == "true" && "${SCAN_AGE_MIN}" -ge "${SCAN_LIVENESS_MINUTES}" && "${SCAN_INFLIGHT}" == "0" && "${PREV_LIVENESS_WEDGED}" == "0"',
    );
    // The watermark LIVES in the dashboard body: an unreadable body is
    // unknown watermark state, so the lever is skipped AND the body is not
    // overwritten (which would destroy the stored watermark).
    // 日本語
    // watermark はダッシュボード本文の中に保存されている: 本文が読めなければ watermark の
    // 状態は不明なので、レバーをスキップし、本文も上書きしない（上書きすると保存済みの
    // watermark が消えてしまう）。
    expect(workflow).toContain(
      'dashboard body read failed; dashboard write and liveness lever skipped this tick',
    );
  });

  // 【補足】liveness ディスパッチ後に「自分が起動したラン」を特定する相関ループを、
  // 偽の gh で実際に動かして検証する。他のワークフローが同時にディスパッチした
  // ランを誤って自分のものとみなさないことが要点。
  it('behaviorally proves liveness attribution refuses an ambiguous dispatch window', () => {
    // The fork-review bridge dispatches autonomously at arbitrary times, so
    // the "a dispatch since T0 is ours" window can hold TWO dispatches —
    // and GitHub may expose a foreign dispatch before our own run appears.
    // Extract the correlation loop VERBATIM (drift fails the test) and
    // replay it with a PATH-stubbed gh: a singleton is attributed only once
    // it is the sole candidate across two consecutive polls, an ambiguous
    // window records run=none instead of tracking a foreign run, and
    // dispatches older than T0 do not count.
    // 日本語
    // fork-review bridge は任意のタイミングで自律的にディスパッチするので、「T0 以降の
    // ディスパッチは自分のもの」というウィンドウに 2 件入りうるし、GitHub は自分のランより先に
    // 他者のディスパッチを見せることもある。相関ループを一字一句そのまま抽出し
    // （変化すればテスト失敗）、PATH でスタブした gh でリプレイする: 単一候補は「2 回連続の
    // ポーリングで唯一の候補」になって初めて帰属させ、曖昧なウィンドウでは他者のランを
    // 追跡せず run=none を記録し、T0 より古いディスパッチは数えない。
    expect(workflow).toContain('if [[ "${COUNT}" == "1" ]]; then');
    expect(workflow).toContain('attribution ambiguous');
    expect(workflow).toContain('two consecutive polls');
    const loop = workflow.match(
      /(for _ in 1 2 3 4 5; do\n[\s\S]*?\n {16}done\n {16}LIVENESS_RUN_OUT="\$\{ATTRIBUTED:-\}")/,
    )?.[1];
    expect(loop).toBeTruthy();
    // 【補足】replay(ghScript): 一時ディレクトリに `gh` という実行可能スクリプトを書き、
    // PATH の先頭に置いて bash -c で抽出したループを実行する。sleep は空関数に
    // 置き換えてポーリング待ちを省略し、最後の行（LIVENESS_RUN_OUT）を返す。
    // finally で一時ディレクトリを必ず削除する（Java の try-finally と同じ）。
    const replay = (ghScript) => {
      const dir = mkdtempSync(join(tmpdir(), 'shepherd-corr-'));
      try {
        writeFileSync(join(dir, 'gh'), `#!/bin/bash\n${ghScript}\n`);
        chmodSync(join(dir, 'gh'), 0o755);
        // The loop logs an ambiguity note to stdout; the VALUE under test
        // is the recorded run id, printed last.
        // 日本語
        // ループは曖昧さのメモを標準出力に出す。テスト対象の「値」は記録されたラン ID で、最後に出力される。
        return execFileSync(
          'bash',
          [
            '-c',
            `set -eo pipefail
sleep() { :; }
${loop.replace(/\n {16}/g, '\n')}
printf '%s' "${'$'}{LIVENESS_RUN_OUT:-}"`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              ACTIONS_TOKEN: 'x',
              REPO: 'QwenLM/qwen-code',
              DISPATCH_T0: '2026-08-07T08:00:00Z',
              DRY_RUN: 'false',
            },
            encoding: 'utf8',
          },
        )
          .split('\n')
          .at(-1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const staticStub = (dispatches) =>
      `if [[ "$1" == 'run' && "$2" == 'list' ]]; then
  printf '%s' '${JSON.stringify(dispatches)}'
  exit 0
fi
exit 1`;
    const run = (databaseId, createdAt) => ({ databaseId, createdAt });
    // Exactly one dispatch in the window, stable across the polls → ours,
    // attributed by id.
    // 日本語
    // ウィンドウ内にディスパッチがちょうど 1 件で、ポーリング間で安定 → 自分のものとして ID で帰属する。
    expect(replay(staticStub([run(900001, '2026-08-07T08:00:05Z')]))).toBe(
      '900001',
    );
    // Two dispatches in the window (the bridge raced us) → run=none; the
    // heuristic must not attribute a run it cannot prove is its own.
    // 日本語
    // ウィンドウ内にディスパッチが 2 件（bridge と競合）→ run=none。自分のものと証明できない
    // ランをヒューリスティックで帰属させてはならない。
    expect(
      replay(
        staticStub([
          run(900001, '2026-08-07T08:00:05Z'),
          run(900002, '2026-08-07T08:00:06Z'),
        ]),
      ),
    ).toBe('');
    // Only dispatches older than T0 → nothing attributed.
    // T0 より古いディスパッチしかない → 何も帰属しない。
    expect(replay(staticStub([run(899999, '2026-08-07T07:59:00Z')]))).toBe('');
    // Nothing at all → the polling loop exhausts and records nothing.
    // 何もない → ポーリングループを使い切り、何も記録しない。
    expect(replay(staticStub([]))).toBe('');

    // STATEFUL stubs: a static stub cannot tell single-poll from five-poll,
    // so loop mutants escape it. These sequences change per call (the last
    // line repeats), proving the retry-until-appears semantics and the
    // stabilization window.
    // 日本語
    // 状態を持つ（STATEFUL）スタブ: 静的なスタブでは 1 回ポーリングと 5 回ポーリングを
    // 区別できないので、ループの改変（mutant）がすり抜ける。これらの列は呼び出しごとに
    // 変わり（最後の行は繰り返す）、「現れるまで再試行する」意味論と安定化ウィンドウを証明する。
    const statefulStub = (responses) => {
      const dir = mkdtempSync(join(tmpdir(), 'shepherd-corr-seq-'));
      try {
        writeFileSync(join(dir, 'responses'), responses.join('\n'));
        const script = `if [[ "$1" == 'run' && "$2" == 'list' ]]; then
  n="$(cat '${dir}/polls' 2>/dev/null || echo 0)"
  n=$(( n + 1 )); printf '%s' "$n" > '${dir}/polls'
  line="$(sed -n "$((${responses.length} < n ? ${responses.length} : n))p" '${dir}/responses')"
  printf '%s' "$line"
  exit 0
fi
exit 1`;
        return replay(script);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // First poll empty, our run appears on the second → still attributed.
    // A loop that broke after the first empty poll would record nothing.
    // 日本語
    // 1 回目のポーリングは空、2 回目に自分のランが現れる → それでも帰属する。
    // 最初の空ポーリングで抜けるループなら何も記録しないはず。
    expect(
      statefulStub([
        '[]',
        JSON.stringify([run(900001, '2026-08-07T08:00:05Z')]),
      ]),
    ).toBe('900001');
    // The filed defect: a FOREIGN dispatch is visible before our own run.
    // Accepting the first singleton would attribute the foreign id; the
    // stabilization window sees two candidates on the next poll and records
    // run=none instead.
    // 日本語
    // 報告された不具合: 自分のランより先に「他者の」ディスパッチが見える。最初の単一候補を
    // 受け入れると他者の ID を帰属してしまう。安定化ウィンドウなら次のポーリングで候補が
    // 2 件見えるので、代わりに run=none を記録する。
    expect(
      statefulStub([
        JSON.stringify([run(900002, '2026-08-07T08:00:05Z')]),
        JSON.stringify([
          run(900002, '2026-08-07T08:00:05Z'),
          run(900001, '2026-08-07T08:00:07Z'),
        ]),
      ]),
    ).toBe('');
  });

  // 【補足】衝突レバー用の busy-set（review-address ジョブ実行中の PR 集合）を作る
  // シェルループを偽の gh で動かし、ジョブ読み取り失敗が「空集合」ではなく
  // 「不明（BUSY_OK=false）」になることを検証する。
  it('behaviorally proves a failed jobs read yields unknown busy-state, not an empty busy-set', () => {
    // Extract the busy-set walk VERBATIM (drift fails the test) and replay it
    // with a PATH-stubbed gh: one live run whose jobs read fails must flip
    // BUSY_OK to false (deferring every conflict dispatch), a successful read
    // must collect the PR into the busy-set, and no live runs at all must
    // leave BUSY_OK true with an empty set.
    // 日本語
    // busy-set の巡回を一字一句そのまま抽出し（変化すればテスト失敗）、PATH でスタブした gh で
    // リプレイする: ジョブ読み取りに失敗した実行中ランが 1 つでもあれば BUSY_OK は false
    // （すべての衝突ディスパッチを延期）、読み取りに成功すれば PR を busy-set に集め、
    // 実行中ランが 1 つもなければ BUSY_OK は true のまま空集合になる。
    const busyWalk = workflow.match(
      /(SHEP_BUSY=' '\n[\s\S]*?done < <\(jq -r '\.\[\] \| select\(\.status != "completed"\) \| \.databaseId' \/tmp\/scan-runs\.json 2> \/dev\/null\))/,
    )?.[1];
    expect(busyWalk).toBeTruthy();
    const runBusyWalk = ({ runs, ghScript }) => {
      const dir = mkdtempSync(join(tmpdir(), 'shepherd-busy-'));
      try {
        const gh = join(dir, 'gh');
        writeFileSync(gh, `#!/bin/bash\n${ghScript}\n`);
        chmodSync(gh, 0o755);
        writeFileSync(join(dir, 'scan-runs.json'), JSON.stringify(runs));
        const out = execFileSync(
          'bash',
          [
            '-c',
            `${busyWalk
              .replace(/\n {10}/g, '\n')
              .replace(
                '/tmp/scan-runs.json',
                '"$SCAN_RUNS_FILE"',
              )}\nprintf '%s|%s' "$BUSY_OK" "$SHEP_BUSY"`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              SCAN_RUNS_OK: 'true',
              SCAN_RUNS_FILE: join(dir, 'scan-runs.json'),
              ACTIONS_TOKEN: 'x',
              REPO: 'QwenLM/qwen-code',
            },
            encoding: 'utf8',
          },
        );
        return out.split('\n').at(-1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const live = [{ databaseId: 101, status: 'in_progress' }];
    // Jobs read fails → busy-state UNKNOWN, never "nothing is busy".
    // ジョブ読み取り失敗 → busy 状態は不明。決して「何も処理中でない」にはしない。
    expect(runBusyWalk({ runs: live, ghScript: 'exit 1' })).toBe('false| ');
    // Jobs read succeeds → the queued/running review-address PR is busy.
    // ジョブ読み取り成功 → キュー中/実行中の review-address の PR は busy。
    expect(
      runBusyWalk({
        runs: live,
        ghScript: `printf '%s' '{"jobs":[{"status":"queued","name":"review-address (7127, ci/autofix-concurrent-fanout)"},{"status":"completed","name":"review-address (7000, x)"}]}'`,
      }),
    ).toBe('true| 7127 ');
    // No live runs → known-empty busy-set, dispatches stay enabled.
    // 実行中ランなし → busy-set は「確実に空」、ディスパッチは有効なまま。
    expect(
      runBusyWalk({
        runs: [{ databaseId: 100, status: 'completed' }],
        ghScript: 'exit 1',
      }),
    ).toBe('true| ');
    // A run wedged by AGE is still inspected — age alone proves jobless
    // only for the wedge class that defined the threshold. When the runner
    // pool is offline, queued runs hold live review-address jobs
    // indefinitely, and the busy-set must keep deferring their PRs (the
    // marker-failure safety net), so the jobs read decides, not the birthday.
    // 日本語
    // 経過時間（AGE）で詰まりと判定されたランもジョブは調べる — 経過時間だけで「ジョブなし」と
    // 言えるのは、閾値を決めた詰まりの種類に限られる。ランナープールがオフラインのときは、
    // キュー中のランが live な review-address ジョブを無期限に抱え、busy-set はその PR を
    // 延期し続けなければならない（マーカー失敗時の安全網）。決めるのはジョブの読み取りであって、作成日時ではない。
    expect(
      runBusyWalk({
        runs: [
          {
            databaseId: 102,
            status: 'queued',
            createdAt: '2026-08-19T05:01:14Z',
          },
        ],
        ghScript: `printf '%s' '{"jobs":[{"status":"queued","name":"review-address (7127, ci/autofix-concurrent-fanout)"}]}'`,
      }),
    ).toBe('true| 7127 ');
    // The wedge class that defined the threshold reads clean: zero jobs,
    // nothing collected, BUSY_OK survives.
    // 日本語
    // 閾値を決めた種類の詰まりはクリーンに読める: ジョブ 0 件、何も集めず、BUSY_OK は維持される。
    expect(
      runBusyWalk({
        runs: [
          {
            databaseId: 102,
            status: 'queued',
            createdAt: '2026-08-19T05:01:14Z',
          },
        ],
        ghScript: `printf '%s' '{"jobs":[]}'`,
      }),
    ).toBe('true| ');
    // And a FAILED jobs read on an old queued run stays fail-closed like any
    // other run: busy-state unknown, conflict dispatches deferred this tick.
    // 日本語
    // そして古いキュー中ランでジョブ読み取りが「失敗」した場合は、他のランと同じく fail closed:
    // busy 状態は不明となり、この tick の衝突ディスパッチは延期される。
    expect(
      runBusyWalk({
        runs: [
          {
            databaseId: 102,
            status: 'queued',
            createdAt: '2026-08-19T05:01:14Z',
          },
        ],
        ghScript: 'exit 1',
      }),
    ).toBe('false| ');
  });

  // 【補足】実行中（in-flight）件数を数える jq プログラムが、時刻の近さではなく
  // 記録済みラン ID で自分の liveness ディスパッチを判別し、他者のディスパッチを数えないことを検証する。
  it('behaviorally proves in-flight counting ignores foreign dispatches', () => {
    // Extract the SCAN_INFLIGHT jq program VERBATIM from the workflow (drift
    // fails the test) and replay it. Attribution is by RECORDED RUN ID, not
    // timestamp proximity: a conflict dispatch fired later in the same tick
    // is created seconds from the liveness watermark, so any proximity
    // window would count its two-hour address run as in-flight liveness and
    // starve the watchdog.
    // 日本語
    // SCAN_INFLIGHT の jq プログラムをワークフローから一字一句そのまま抽出し（変化すれば
    // テスト失敗）、リプレイする。帰属は時刻の近さではなく「記録したラン ID」で行う:
    // 同じ tick の後半で起動した衝突ディスパッチは liveness の watermark の数秒後に作られる
    // ので、どんな近さのウィンドウでも、その 2 時間かかる address ランを liveness の
    // 実行中として数え、watchdog を飢えさせてしまう。
    expect(inflightProgram).toBeTruthy();
    expect(zombieDef).toBeTruthy();
    const NOW = Math.floor(Date.parse('2026-07-18T08:00:05Z') / 1000);
    const count = (runs, lvrun) =>
      execFileSync(
        'jq',
        [
          '-r',
          '--arg',
          'lvrun',
          lvrun,
          '--arg',
          'now',
          String(NOW),
          '--arg',
          'zmin',
          '30',
          zombieDef + inflightProgram,
        ],
        { encoding: 'utf8', input: JSON.stringify(runs) },
      ).trim();
    const OURS = '900001';
    const run = (event, databaseId, createdAt, status = 'in_progress') => ({
      event,
      databaseId,
      createdAt,
      status,
    });
    // Live schedule run → counted (no stacking).
    // 実行中の schedule ラン → 数える（重ねない）。
    expect(count([run('schedule', 900000, '2026-07-18T07:59:00Z')], OURS)).toBe(
      '1',
    );
    // Completed schedule run → not counted.
    // 完了した schedule ラン → 数えない。
    expect(
      count(
        [run('schedule', 900000, '2026-07-18T07:59:00Z', 'completed')],
        OURS,
      ),
    ).toBe('0');
    // Our own recorded liveness dispatch, still running → counted.
    // 自分が記録した liveness ディスパッチがまだ実行中 → 数える。
    expect(
      count([run('workflow_dispatch', 900001, '2026-07-18T07:59:58Z')], OURS),
    ).toBe('1');
    // The reviewer's reachable case: a conflict dispatch fired in the SAME
    // tick, created 5 seconds after the watermark — inside any plausible
    // proximity window — must NOT be counted (its id is not ours).
    // 日本語
    // レビュアーが指摘した現実的なケース: 同じ tick で起動され watermark の 5 秒後に
    // 作られた衝突ディスパッチ — どんな妥当な近さのウィンドウにも入る — は数えてはならない
    // （その ID は自分のものではない）。
    expect(
      count([run('workflow_dispatch', 900002, '2026-07-18T08:00:05Z')], OURS),
    ).toBe('0');
    // Our run finished, only the same-tick conflict run lives on → the
    // watchdog is free to dispatch once the age expires.
    // 日本語
    // 自分のランは終わり、同じ tick の衝突ランだけが動いている → 経過時間が過ぎれば
    // watchdog は自由にディスパッチできる。
    expect(
      count(
        [
          run('workflow_dispatch', 900001, '2026-07-18T07:59:58Z', 'completed'),
          run('workflow_dispatch', 900002, '2026-07-18T08:00:05Z'),
        ],
        OURS,
      ),
    ).toBe('0');
    // No id recorded (pre-id marker or capture failure) → nothing
    // attributed; the failure mode is one absorbed duplicate scan, never
    // starvation.
    // 日本語
    // ID が記録されていない（ID 導入前のマーカー、または取得失敗）→ 何も帰属しない。
    // この失敗モードの影響は、吸収可能な重複スキャン 1 回にとどまり、飢餓にはならない。
    expect(
      count([run('workflow_dispatch', 900001, '2026-07-18T07:59:58Z')], ''),
    ).toBe('0');
  });

  // 【補足】GitHub が開始しないまま queued に張り付いた「詰まり（wedged）」ランを
  // 実行中として数えないこと、およびその閾値の境界値・変数による調整・集計（census）を検証する。
  it('behaviorally proves a run wedged in queued is not in flight', () => {
    // 2026-08-19: qwen-autofix.yml crossed GitHub's 500 KB workflow-file
    // limit, and GitHub answered by CREATING runs it never started — queued
    // forever, zero jobs, uncancellable through the API. The watchdog counted
    // one of them as its own in-flight liveness dispatch and stopped
    // dispatching for 18 hours ("last scan signal 1107m ago, in-flight: 1")
    // while the loop was dark. A queued run older than ZOMBIE_QUEUED_MINUTES
    // is wedged, not live, and must drop out of the count.
    // 日本語
    // 2026-08-19: qwen-autofix.yml が GitHub のワークフローファイル上限 500 KB を超え、
    // GitHub は「開始しないランを作成する」という応答をした — 永久に queued、ジョブ 0 件、
    // API からキャンセル不能。watchdog はその 1 つを自分の liveness ディスパッチ（実行中）と
    // みなし、ループが止まっている間 18 時間ディスパッチを止めた
    // （"last scan signal 1107m ago, in-flight: 1"）。ZOMBIE_QUEUED_MINUTES より古い
    // キュー中ランは実行中ではなく詰まりであり、件数から外れなければならない。
    const censusProgram = workflow
      .match(
        /SCAN_ZOMBIES="\$\(jq -r --arg now "\$\{NOW_EPOCH\}" --arg zmin "\$\{ZOMBIE_QUEUED_MINUTES\}" "\$\{ZOMBIE_JQ\}"'([\s\S]*?)' \/tmp\/scan-runs\.json/,
      )?.[1]
      ?.replace(/\n {12}/g, '\n');
    const oldestProgram = workflow
      .match(
        /SCAN_ZOMBIE_OLDEST="\$\(jq -r --arg now "\$\{NOW_EPOCH\}" --arg zmin "\$\{ZOMBIE_QUEUED_MINUTES\}" "\$\{ZOMBIE_JQ\}"'([\s\S]*?)' \/tmp\/scan-runs\.json/,
      )?.[1]
      ?.replace(/\n {12}/g, '\n');
    expect(inflightProgram).toBeTruthy();
    expect(censusProgram).toBeTruthy();
    expect(oldestProgram).toBeTruthy();

    const NOW = Math.floor(Date.parse('2026-08-20T00:00:00Z') / 1000);
    const jq = (program, runs, extra, zmin = '30') =>
      execFileSync(
        'jq',
        [
          '-r',
          ...extra,
          '--arg',
          'now',
          String(NOW),
          '--arg',
          'zmin',
          zmin,
          zombieDef + program,
        ],
        { encoding: 'utf8', input: JSON.stringify(runs) },
      ).trim();
    const inflight = (runs, zmin) =>
      jq(inflightProgram, runs, ['--arg', 'lvrun', '900001'], zmin);
    const census = (runs) => jq(censusProgram, runs, []);
    const oldest = (runs) => jq(oldestProgram, runs, []);
    const run = (event, databaseId, createdAt, status) => ({
      event,
      databaseId,
      createdAt,
      status,
    });

    // A dispatch queued for four minutes is a runner queue, not a wedge.
    // 4 分間キューに入っているディスパッチはランナーの待ち行列であって、詰まりではない。
    expect(
      inflight([
        run('workflow_dispatch', 900001, '2026-08-19T23:56:00Z', 'queued'),
      ]),
    ).toBe('1');
    // The observed failure: our own liveness dispatch, queued for 19 hours.
    // 実際に観測された障害: 自分の liveness ディスパッチが 19 時間キューに入ったまま。
    expect(
      inflight([
        run('workflow_dispatch', 900001, '2026-08-19T05:01:14Z', 'queued'),
      ]),
    ).toBe('0');
    // Schedule runs wedge the same way and must not starve the watchdog either.
    // schedule ランも同じように詰まるので、それも watchdog を飢えさせてはならない。
    expect(
      inflight([run('schedule', 900007, '2026-08-19T05:01:14Z', 'queued')]),
    ).toBe('0');
    // Boundary: exactly ZOMBIE_QUEUED_MINUTES old is wedged, a second younger
    // is not — the cutoff is inclusive and has no dead zone.
    // 日本語
    // 境界: ちょうど ZOMBIE_QUEUED_MINUTES 経過したものは詰まり、1 秒若ければ詰まりではない
    // — 境界は「以上」で判定し、どちらにも属さない隙間はない。
    expect(
      inflight([
        run('workflow_dispatch', 900001, '2026-08-19T23:30:00Z', 'queued'),
      ]),
    ).toBe('0');
    expect(
      inflight([
        run('workflow_dispatch', 900001, '2026-08-19T23:30:01Z', 'queued'),
      ]),
    ).toBe('1');
    // The repository-variable override is behaviorally live: the same
    // 10-minute-old queued run is wedged at zmin=5 and in flight at zmin=15.
    // A hardcoded threshold would pass this whole suite while silently
    // ignoring a tuned variable mid-incident.
    // 日本語
    // リポジトリ変数による上書きが実際に効くこと: 同じ 10 分前のキュー中ランが、zmin=5 なら
    // 詰まり、zmin=15 なら実行中になる。閾値がハードコードされていても、このテスト以外は
    // 全部通ってしまい、障害対応中に調整した変数が黙って無視される。
    expect(
      inflight(
        [run('workflow_dispatch', 900001, '2026-08-19T23:50:00Z', 'queued')],
        '5',
      ),
    ).toBe('0');
    expect(
      inflight(
        [run('workflow_dispatch', 900001, '2026-08-19T23:50:00Z', 'queued')],
        '15',
      ),
    ).toBe('1');
    // Only QUEUED runs wedge. A review-address run legitimately runs for
    // hours, and must keep deferring the watchdog for every one of them.
    // 日本語
    // 詰まりになるのは QUEUED のランだけ。review-address ランは正当に何時間も実行されうるので、
    // その間ずっと watchdog を延期させ続けなければならない。
    expect(
      inflight([
        run('workflow_dispatch', 900001, '2026-08-19T02:00:00Z', 'in_progress'),
      ]),
    ).toBe('1');
    // Unknown age is not evidence of a wedge: an absent createdAt keeps the
    // run in flight rather than licensing a duplicate dispatch.
    // 日本語
    // 経過時間が不明なことは詰まりの証拠ではない: createdAt がなければ、重複ディスパッチを
    // 許すのではなく、ランを実行中のまま扱う。
    expect(
      inflight([
        { event: 'workflow_dispatch', databaseId: 900001, status: 'queued' },
      ]),
    ).toBe('1');

    // The census counts every wedged run whatever its event or attribution —
    // it exists to make the wedge VISIBLE, which is what the incident lacked.
    // 日本語
    // census（詰まりの集計）はイベント種別や帰属にかかわらず詰まったランをすべて数える —
    // 存在理由は詰まりを「見える化」することで、それこそが障害時に欠けていたもの。
    expect(
      census([
        run('workflow_dispatch', 1, '2026-08-19T01:04:50Z', 'queued'),
        run('workflow_dispatch', 2, '2026-08-19T13:44:13Z', 'queued'),
        run('pull_request_review', 3, '2026-08-19T05:14:09Z', 'queued'),
        run('schedule', 4, '2026-08-19T23:55:00Z', 'queued'),
        run('schedule', 5, '2026-08-19T20:00:00Z', 'completed'),
      ]),
    ).toBe('3');
    // ...and the reported "oldest" is the EARLIEST wedged createdAt, not the
    // newest — a sort|first→last mutant would flip the banner during the
    // very incident it exists for.
    // 日本語
    // …そして報告される「最も古い」時刻は、詰まったランの中で「最も早い」createdAt であって、
    // 最新ではない — sort|first を last にする改変があると、まさにそのための障害時に
    // バナーの内容が反転してしまう。
    expect(
      oldest([
        run('workflow_dispatch', 1, '2026-08-19T01:04:50Z', 'queued'),
        run('workflow_dispatch', 2, '2026-08-19T13:44:13Z', 'queued'),
        run('pull_request_review', 3, '2026-08-19T05:14:09Z', 'queued'),
        run('schedule', 4, '2026-08-19T23:55:00Z', 'queued'),
        run('schedule', 5, '2026-08-19T20:00:00Z', 'completed'),
      ]),
    ).toBe('2026-08-19T01:04:50Z');
    // Nothing wedged → empty, never a bogus timestamp.
    // 何も詰まっていない → 空。でたらめなタイムスタンプは出さない。
    expect(
      oldest([
        run('workflow_dispatch', 6, '2026-08-19T23:56:00Z', 'queued'),
        run('schedule', 7, '2026-08-19T20:00:00Z', 'completed'),
      ]),
    ).toBe('');
  });

  // 【補足】自分が記録した liveness ランが詰まっている間は、liveness ゲートを閉じ続けて
  // 詰まりランを毎時量産しないことを、ゲート判定をリプレイして検証する。
  it('behaviorally proves the liveness gate refuses to stack on a wedged dispatch', () => {
    // During a PERSISTENT wedge the watermark cycle would reopen the gate
    // every 60 minutes and plant a fresh uncancellable queued dispatch per
    // hour, each refreshing the very liveness watermark whose growing age
    // exposed the incident. The guard looks at the RECORDED liveness run:
    // still wedged in the snapshot → the gate stays closed. It lengthens
    // the interval rather than blocking hard — once that run starts,
    // completes, or leaves the snapshot window, the gate reopens on its own.
    // 日本語
    // 持続的な詰まりの間、watermark の周期は 60 分ごとにゲートを再び開き、キャンセル不能な
    // キュー中ディスパッチを毎時新たに植え付けてしまう。しかも各ディスパッチは、年齢の
    // 増大で障害を露呈させていたはずの liveness watermark そのものを更新してしまう。
    // ガードは「記録された」liveness ランを見る: スナップショットでまだ詰まっていれば
    // ゲートは閉じたまま。これは強制停止ではなく間隔を延ばすだけ — そのランが開始・完了するか、
    // スナップショットのウィンドウから外れれば、ゲートは自然に再び開く。
    const prevWedgedProgram = workflow
      .match(
        /PREV_LIVENESS_WEDGED="\$\(jq -r --arg lvrun "\$\{PREV_LIVENESS_RUN\}" --arg now "\$\{NOW_EPOCH\}" --arg zmin "\$\{ZOMBIE_QUEUED_MINUTES\}" "\$\{ZOMBIE_JQ\}"'([\s\S]*?)' \/tmp\/scan-runs\.json/,
      )?.[1]
      ?.replace(/\n {12}/g, '\n');
    expect(prevWedgedProgram).toBeTruthy();
    const NOW = Math.floor(Date.parse('2026-08-20T00:00:00Z') / 1000);
    const prevWedged = (runs, lvrun) =>
      execFileSync(
        'jq',
        [
          '-r',
          '--arg',
          'lvrun',
          lvrun,
          '--arg',
          'now',
          String(NOW),
          '--arg',
          'zmin',
          '30',
          zombieDef + prevWedgedProgram,
        ],
        { encoding: 'utf8', input: JSON.stringify(runs) },
      ).trim();
    const run = (event, databaseId, createdAt, status) => ({
      event,
      databaseId,
      createdAt,
      status,
    });
    // Our recorded liveness run, still wedged → the gate must stay closed.
    // 自分が記録した liveness ランがまだ詰まっている → ゲートは閉じたままでなければならない。
    expect(
      prevWedged(
        [run('workflow_dispatch', 900001, '2026-08-19T05:01:14Z', 'queued')],
        '900001',
      ),
    ).toBe('1');
    // The same run once GitHub starts it → the gate reopens.
    // 同じランを GitHub が開始した → ゲートが再び開く。
    expect(
      prevWedged(
        [
          run(
            'workflow_dispatch',
            900001,
            '2026-08-19T05:01:14Z',
            'in_progress',
          ),
        ],
        '900001',
      ),
    ).toBe('0');
    // A wedged run that is NOT ours (a foreign dispatch) never blocks the
    // watchdog — attribution stays by recorded run id.
    // 日本語
    // 自分のものでない詰まりラン（他者のディスパッチ）は watchdog を決して止めない —
    // 帰属は記録したラン ID で行うまま。
    expect(
      prevWedged(
        [run('workflow_dispatch', 900002, '2026-08-19T05:01:14Z', 'queued')],
        '900001',
      ),
    ).toBe('0');
    // No id recorded → nothing can be wedged by attribution.
    // ID が記録されていない → 帰属による詰まりは起こりえない。
    expect(
      prevWedged(
        [run('workflow_dispatch', 900001, '2026-08-19T05:01:14Z', 'queued')],
        '',
      ),
    ).toBe('0');
    // The recorded run left the snapshot window → the gate reopens; the
    // residual is the documented one absorbed duplicate scan.
    // 日本語
    // 記録したランがスナップショットのウィンドウから外れた → ゲートが再び開く。
    // 残る影響は、ドキュメント化済みの吸収可能な重複スキャン 1 回。
    expect(prevWedged([], '900001')).toBe('0');
  });

  // 【補足】詰まりランの閾値設定・不正値フォールバック・ログ/ダッシュボードへの表示文言など、
  // 詰まり対策がワークフロー内の必要な箇所すべてに入っていることを検証する。
  it('reports and routes around wedged runs everywhere they matter', () => {
    // Tunable without a deploy, and generous enough never to fire on an
    // ordinary runner queue.
    // 日本語
    // デプロイなしで調整可能で、通常のランナー待ち行列では決して発火しない程度に大きい値。
    expect(workflow).toContain(
      'ZOMBIE_QUEUED_MINUTES: "${{ vars.QWEN_SHEPHERD_ZOMBIE_QUEUED_MINUTES || \'30\' }}"',
    );
    // The tunable is operator-breakable — a non-numeric repo variable falls
    // back to the default with a warning instead of failing every $zmin
    // consumer open (mirrors AUTO_RELEASE_DAYS), and the guard runs BEFORE
    // the first consumer (the census), not after.
    // 日本語
    // この調整値はオペレーターが壊しうる — 数値でないリポジトリ変数は警告付きで既定値に
    // フォールバックし、$zmin を使う箇所すべてを fail open させることはない（AUTO_RELEASE_DAYS と同じ）。
    // またガードは最初の利用箇所（census）の「前」で実行され、後ではない。
    const guardCondition = workflow.match(
      /^ {10}(if \[\[ ! "\$\{ZOMBIE_QUEUED_MINUTES\}".*); then$/m,
    )?.[1];
    expect(guardCondition).toBeTruthy();
    expect(guardCondition).toBe(
      'if [[ ! "${ZOMBIE_QUEUED_MINUTES}" =~ ^[0-9]+$ ]] || [[ ${#ZOMBIE_QUEUED_MINUTES} -gt 3 ]] || [[ "${ZOMBIE_QUEUED_MINUTES}" =~ ^0+$ ]]',
    );
    // Replayed VERBATIM: zero is the degenerate lower bound — it wedges
    // every queued run at birth — so it falls back like a non-numeric or
    // oversized value instead of reaching the jq consumers.
    // 日本語
    // 一字一句そのままリプレイ: 0 は退化した下限値 — 生まれた瞬間にすべてのキュー中ランを
    // 詰まりにする — なので、数値でない値や大きすぎる値と同様にフォールバックし、jq の利用箇所に届かせない。
    const guardVerdict = (value) =>
      spawnSync(
        'bash',
        [
          '-c',
          `ZOMBIE_QUEUED_MINUTES='${value}'; ${guardCondition}; then echo fallback; else echo keep; fi`,
        ],
        { encoding: 'utf8' },
      ).stdout.trim();
    expect(guardVerdict('0')).toBe('fallback');
    expect(guardVerdict('00')).toBe('fallback');
    expect(guardVerdict('000')).toBe('fallback');
    expect(guardVerdict('abc')).toBe('fallback');
    expect(guardVerdict('1000')).toBe('fallback');
    expect(guardVerdict('1')).toBe('keep');
    expect(guardVerdict('30')).toBe('keep');
    expect(guardVerdict('999')).toBe('keep');
    expect(workflow).toMatch(
      /is not a positive integer or is too large; using 30"\n\s+ZOMBIE_QUEUED_MINUTES=30\n[\s\S]*?SCAN_ZOMBIES="/,
    );
    // The conflict lever's busy-set deliberately does NOT share the wedged
    // exclusion: age alone proves jobless only for the wedge class that
    // defined the threshold — offline runners keep live jobs queued
    // indefinitely, so the jobs read decides, not the birthday.
    // 日本語
    // 衝突レバーの busy-set は、意図的に詰まり除外を共有「しない」: 経過時間だけで
    // ジョブなしと証明できるのは閾値を決めた詰まりの種類に限られる — オフラインのランナーは
    // live なジョブを無期限にキューに置くので、決めるのはジョブの読み取りであって作成日時ではない。
    expect(workflow).toContain(
      'done < <(jq -r \'.[] | select(.status != "completed") | .databaseId\' /tmp/scan-runs.json 2> /dev/null)',
    );
    // Visible in the tick log and on the dashboard, not just in the count.
    // 件数だけでなく、tick のログとダッシュボードにも表示される。
    expect(workflow).toContain('wedged-queued: ${SCAN_ZOMBIES}');
    expect(workflow).toContain(
      "autofix run(s) stuck 'queued' for over ${ZOMBIE_QUEUED_MINUTES}m",
    );
    expect(workflow).toContain(
      '${SCAN_ZOMBIES} autofix run(s) wedged in \\`queued\\`',
    );
    // The census is status+age only (no jobs read), so the banner must not
    // assert the runs are jobless: an offline runner pool keeps live jobs
    // queued just as long, and deleting them kills live work. The honest
    // phrasing points at a jobs check before any deletion.
    // 日本語
    // census はステータスと経過時間だけ（ジョブは読まない）なので、バナーでランが
    // ジョブなしだと断言してはならない: オフラインのランナープールも同じくらい長く live な
    // ジョブをキューに置き、それらを削除すると生きた作業を殺してしまう。正直な文言は、
    // 削除の前にジョブを確認するよう促すもの。
    expect(workflow).not.toContain('GitHub never started them');
    expect(workflow).toContain('gh run view <id> --json jobs');
    // While the recorded liveness run stays wedged, the banner also names
    // the paused re-dispatch gate AND its escape hatch: recovery from a
    // persistent wedge leaves the gate closed until THAT run leaves the
    // snapshot window, and nothing else tells oncall why scans stay dark.
    // The remedy must name the ONE id whose deletion reopens the gate —
    // the gate replay above proves deleting any other wedged run leaves it
    // closed, so a generic 'delete the wedged run(s)' would be a trap.
    // 日本語
    // 記録した liveness ランが詰まっている間、バナーは停止中の再ディスパッチゲートと
    // その「脱出口」も示す: 持続的な詰まりから回復しても、そのランがスナップショットの
    // ウィンドウから外れるまでゲートは閉じたままで、オンコール担当にはスキャンが止まっている
    // 理由を教えるものが他にない。対処法では、削除するとゲートが再び開く「1 つの」ID を
    // 名指ししなければならない — 上のゲートのリプレイは、他の詰まりランを削除しても
    // ゲートが閉じたままであることを証明しているので、一般的な「詰まったランを削除せよ」は罠になる。
    expect(workflow).toContain(
      'liveness re-dispatch stays paused while the recorded liveness run (id ${PREV_LIVENESS_RUN}) is among them',
    );
    expect(workflow).toContain('gh run delete ${PREV_LIVENESS_RUN}');
  });

  // 【補足】ダッシュボード issue が 1 つだけで、コメントを増やさず本文を編集して更新されること、
  // タイトル検索の厳密一致、検索失敗時に新規作成しないこと等を検証する。
  it('maintains one dashboard issue edited in place', () => {
    expect(workflow).toContain("DASHBOARD_TITLE: 'Fleet Shepherd Dashboard'");
    // Exact-title equality via real jq --arg (in:title search is substring
    // based — a bystander issue containing the title must never be hijacked);
    // gh's own --jq has no --arg, so the JSON is piped to standalone jq.
    // 日本語
    // タイトルの完全一致判定を本物の jq --arg で行う（in:title 検索は部分一致なので、
    // タイトルを含む無関係な issue を乗っ取ってはならない）。gh 自身の --jq には --arg が
    // ないため、JSON を単独の jq にパイプする。
    expect(workflow).not.toContain('--jq --arg');
    expect(workflow).toContain('map(select(.title == $t)) | .[0].number');
    // A FAILED lookup is not "not found" — never create-on-failure.
    // 検索の「失敗」は「見つからない」ではない — 失敗時に新規作成しない。
    expect(workflow).toContain(
      'dashboard lookup failed; dashboard update skipped this tick',
    );
    expect(workflow).toContain('gh issue edit');
    expect(workflow).toContain('gh issue create');
    expect(workflow).toContain('do not edit by hand');
    // CI-red detection is platform-blind: a Windows- or macOS-only failure
    // is just as red on the health view as an Ubuntu one.
    // 日本語
    // CI の赤判定はプラットフォームを区別しない: Windows や macOS だけの失敗も、
    // Ubuntu の失敗と同じく健全性ビューでは赤。
    expect(workflow).toContain('startswith("Test (")');
    expect(workflow).not.toContain('Test (ubuntu');
    // The extracted URL is surfaced as a dashboard link to the failing job —
    // extracting it just to test non-emptiness would be dead weight.
    // 日本語
    // 抽出した URL は失敗したジョブへのダッシュボードリンクとして表示される —
    // 空でないかを確かめるためだけに抽出するのは無駄になる。
    expect(workflow).toContain('STATUS_NOTE="[ci red](${FAILED_TEST_URL})"');
    // act() propagates exit codes, so EVERY call site must be if-wrapped or a
    // failure aborts the tick under set -e — including the dashboard writes.
    // 日本語
    // act() は終了コードを伝播するので、すべての呼び出し箇所を if で包まなければならない。
    // さもなくば set -e の下で失敗が tick を中断させる — ダッシュボードの書き込みも含めて。
    expect(workflow).toMatch(/if ! act "create dashboard issue"/);
    expect(workflow).toMatch(/if ! act "update dashboard issue/);
    expect(workflow).not.toMatch(/^\s+act "/m);
  });

  // 【補足】act() は「dry-run なら表示だけ、そうでなければ実行して終了コードを返す」
  // ラッパー関数。成功時だけ後続のマーカー投稿が行われる契約を、bash で実行して確かめる。
  it('behaviorally proves act() gates follow-up markers on success', () => {
    // Extract act() VERBATIM from the workflow (drift fails the test) and run
    // it under bash: a failing primary action must return nonzero so the
    // if-wrapper skips the marker; a succeeding one must return zero.
    // 日本語
    // act() をワークフローから一字一句そのまま抽出し（変化すればテスト失敗）、bash で実行する:
    // 主操作が失敗したら 0 以外を返して if ラッパーがマーカー投稿をスキップし、成功したら 0 を返すこと。
    const act = workflow.match(/act\(\) \{[\s\S]*?\n {10}\}/)?.[0];
    expect(act).toBeTruthy();
    const script = (cmd) =>
      [
        'set -eo pipefail',
        "DRY_RUN='false'",
        act.replace(/\n {10,12}/g, '\n'),
        `if act "primary" ${cmd}; then echo MARKER-POSTED; else echo MARKER-SKIPPED; fi`,
      ].join('\n');
    expect(
      execFileSync('bash', ['-c', script('true')], { encoding: 'utf8' }),
    ).toContain('MARKER-POSTED');
    expect(
      execFileSync('bash', ['-c', script('false')], { encoding: 'utf8' }),
    ).toContain('MARKER-SKIPPED');
    // Dry-run must return 0 WITHOUT executing the command: `false` as the
    // primary would fail if executed, so DRY-OK proves the branch short-circuits.
    // 日本語
    // dry-run ではコマンドを実行「せずに」0 を返さなければならない: 主操作が `false` なので
    // 実行されれば失敗するはず。DRY-OK が出ることで分岐がショートカットしたことを証明する。
    const dryScript = [
      'set -eo pipefail',
      "DRY_RUN='true'",
      act.replace(/\n {10,12}/g, '\n'),
      'if act "primary" false; then echo DRY-OK; else echo DRY-FAIL; fi',
    ].join('\n');
    expect(
      execFileSync('bash', ['-c', dryScript], { encoding: 'utf8' }),
    ).toContain('DRY-OK');
  });

  // 【補足】takeover（人間が autofix ループを引き継がせた PR）プールの列挙、
  // ダッシュボードの行、上限付きの自動解放（auto-release）レバーの契約を検証する。
  it('covers the takeover pool: enumeration, dashboard rows, and a bounded auto-release', () => {
    // Label contract, mirroring qwen-autofix.yml.
    // ラベルの契約。qwen-autofix.yml と同じ値。
    expect(workflow).toContain("TAKEOVER_LABEL: 'autofix/takeover'");
    expect(workflow).toContain("NEEDS_HUMAN_LABEL: 'autofix/needs-human'");
    expect(workflow).toContain(
      'AUTO_RELEASE_DAYS: "${{ vars.QWEN_SHEPHERD_AUTO_RELEASE_DAYS || \'3\' }}"',
    );
    expect(workflow).toContain("MAX_RELEASES_PER_TICK: '3'");
    expect(workflow).toContain("RESUME_COMMAND_GRACE_SEC: '7200'");
    expect(workflow).toContain("MAX_CLEANUPS_PER_TICK: '5'");
    // One list call carries the takeover row payload — forks INCLUDED (no
    // isCrossRepository filter: visibility covers fork takeovers, and the
    // release lever needs no push access). sort:updated-asc keeps the stale
    // tail in view; the saturation warnings keep truncation loud on BOTH
    // enumerations.
    // 日本語
    // 一覧取得 1 回で takeover 行のペイロードを運ぶ — フォークも「含める」（isCrossRepository
    // フィルタなし: 表示はフォークの takeover もカバーし、解放レバーには push 権限が不要）。
    // sort:updated-asc で古い順に並べて「放置された末尾」を視界に残し、飽和警告で
    // 両方の列挙とも切り捨てを目立たせる。
    expect(workflow).toContain('--state open --label "${TAKEOVER_LABEL}"');
    expect(workflow).toContain(
      '--limit 100 --json number,author,updatedAt,mergeable,statusCheckRollup,labels',
    );
    expect(workflow).toContain("--search 'sort:updated-asc'");
    expect(workflow).toContain('takeover pool at the 100-PR enumeration limit');
    expect(workflow).toContain(
      'needs-human pool at the 100-PR enumeration limit',
    );
    const takeoverEnum = workflow.match(
      /--label "\$\{TAKEOVER_LABEL\}"[\s\S]*?\/tmp\/takeover-raw\.json/,
    )?.[0];
    expect(takeoverEnum).toBeTruthy();
    expect(takeoverEnum).not.toContain('isCrossRepository');
    // R4-30: pin the stale-first sort on THIS enumeration (not just the
    // needs-human one) — over the 100 cap, unsorted order drops exactly the
    // stale tail the dashboard exists to surface.
    // 日本語
    // R4-30: 古い順ソートを needs-human の列挙だけでなく「この」列挙にもピン留めする —
    // 上限 100 件を超えると、ソートなしの順序ではダッシュボードが見せるべき放置された末尾が
    // ちょうど落ちてしまう。
    expect(takeoverEnum).toContain("--search 'sort:updated-asc'");
    // Enumeration failures degrade to a loud error row and FALL THROUGH to
    // the dashboard write (which carries the liveness watermark) — they
    // must not exit the tick. The release lever gets its OWN enumeration of
    // the paused population (both labels), never the long-lived needs-human
    // display window (R5-7).
    // 日本語
    // 列挙の失敗は目立つエラー行に格下げし、ダッシュボード書き込み（liveness の watermark を
    // 運ぶ）まで「進む」— tick を exit してはならない。解放レバーは一時停止中の集団（両ラベル付き）
    // の「自前の」列挙を持ち、長期にわたる needs-human 表示用のウィンドウは使わない（R5-7）。
    expect(workflow).toContain(
      'takeover enumeration failed; the takeover table shows an error row this tick',
    );
    expect(workflow).toContain(
      'needs-human enumeration failed; the awaiting-human table shows an error row this tick',
    );
    expect(workflow).toContain(
      'paused-takeover enumeration failed; the release lever is skipped this tick',
    );
    expect(workflow).toContain(
      '--state open --label "${TAKEOVER_LABEL}" --label "${NEEDS_HUMAN_LABEL}"',
    );
    expect(workflow).not.toMatch(
      /takeover enumeration failed[\s\S]{0,200}exit 0/,
    );
    expect(workflow).toContain('enumeration unreadable this tick');
    // The released-but-unresolved tail (needs-human WITHOUT takeover) gets
    // its own read-only section with neutral wording — capped bot PRs land
    // here too, and they never had a takeover to release.
    // 日本語
    // 解放済みだが未解決の末尾（takeover なしの needs-human）は、中立的な文言の読み取り専用
    // セクションを持つ — 上限に達したボット PR もここに入り、それらには解放すべき takeover が元々ない。
    expect(workflow).toContain('--state open --label "${NEEDS_HUMAN_LABEL}"');
    expect(workflow).toContain("'## Awaiting human'");
    expect(workflow).toContain(
      'loop stopped — needs a human decision (merge / close / split / re-engage)',
    );
    // autofix/skip wins in the pool too — replay the filter VERBATIM. The
    // program-prefix anchor keeps this from capturing the bot-fleet filter
    // (same jq shape, different file and a leading isCrossRepository leg).
    // 日本語
    // プールでも autofix/skip が優先する — フィルタを一字一句そのままリプレイする。
    // プログラムの先頭部分でアンカーしているので、ボットフリートのフィルタ（jq の形は同じだが
    // ファイルが違い、先頭に isCrossRepository の条件がある）を誤って捕まえない。
    const takeoverFilter = workflow.match(
      /jq --arg skip "\$\{SKIP_LABEL\}" \\\n\s+'(\[\.\[\] \| select\(\[\.labels[\s\S]*?)' \\\n\s+\/tmp\/takeover-raw\.json/,
    )?.[1];
    expect(takeoverFilter).toBeTruthy();
    const kept = JSON.parse(
      execFileSync('jq', ['--arg', 'skip', 'autofix/skip', takeoverFilter], {
        encoding: 'utf8',
        input: JSON.stringify([
          { number: 1, labels: [] },
          { number: 2, labels: [{ name: 'autofix/skip' }] },
          { number: 3, labels: [{ name: 'unrelated' }] },
        ]),
      }),
    ).map((r) => r.number);
    expect(kept).toEqual([1, 3]);
    // Dashboard: the takeover table is rendered (edited in place with the
    // bot-fleet table), and the header line reports releases.
    // 日本語
    // ダッシュボード: takeover の表が描画され（ボットフリートの表と一緒にその場で編集される）、
    // ヘッダー行が解放件数を報告する。
    expect(workflow).toContain("'## Takeover pool'");
    expect(workflow).toContain("'| PR | Author | Updated | State | Note |'");
    expect(workflow).toContain('releases: ${RELEASES}');
    // needs-human bot PRs surface on the bot-fleet table too.
    // needs-human のボット PR はボットフリートの表にも表示される。
    expect(workflow).toContain("NH_PREFIX='🛑 '");
  });

  // 【補足】takeover PR の「一時停止（pause）」検出、再開（re-arm）判定、自動解放の
  // 経過日数ゲートを検証する最大のテスト。流れは次の通り:
  // 1. コメント列から停止時刻（TERM_TS）・再開時刻（RESUME_TS）・停止理由（REASON）を
  //    求める jq を抜き出して、偽のコメント列で実行する。
  // 2. compute_resume_ts 関数全体を偽の gh（権限 API）と date シムで実行し、
  //    信頼できるコマンド・ラベルイベント・権限確認・同時刻の扱いを確認する。
  // 3. re-arm ガード、解放ゲートの順序、要約コメントの重複排除、ラベル削除、
  //    stale ラベルの自動修復（heal）などをピン留め／リプレイする。
  // 「停止したまま AUTO_RELEASE_DAYS 日放置された PR だけを解放する」ことが目的で、
  // 誤って再開済みの PR を解放しないよう、再開の証拠を広く・厳密に数える。
  it('behaviorally proves pause detection, the re-arm guard, and the release age gate', () => {
    // Extract the three pause-detection jq programs VERBATIM (drift fails
    // the test) and replay them against comment-stream fixtures.
    // 日本語
    // 停止検出の 3 つの jq プログラムを一字一句そのまま抽出し（変化すればテスト失敗）、
    // コメントストリームのフィクスチャに対してリプレイする。
    const termJq = workflow.match(
      /TERM_TS="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' \/tmp\/tk-ic\.json\)"/,
    )?.[1];
    const resumeJq = workflow.match(
      /local resume refusal\n\s+resume="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' "\$\{ic\}"\)"/,
    )?.[1];
    const reasonJq = workflow.match(
      /REASON="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' \/tmp\/tk-ic\.json\)"/,
    )?.[1];
    expect(termJq).toBeTruthy();
    expect(resumeJq).toBeTruthy();
    expect(reasonJq).toBeTruthy();
    // 【補足】run は jq を外部プロセスとして実行して結果文字列を返すヘルパー。
    // bot/human はコメントのフィクスチャを作るファクトリ（投稿者 login だけが異なる）。
    const run = (program, comments) =>
      execFileSync('jq', ['-r', '--arg', 'ab', 'qwen-code-dev-bot', program], {
        encoding: 'utf8',
        input: JSON.stringify(comments),
      }).trim();
    const bot = (created_at, body) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at,
      body,
    });
    const human = (created_at, body) => ({
      user: { login: 'wenshao' },
      created_at,
      body,
    });
    // TERM_TS: latest bot cap notice only — a human forging the marker text
    // does not move the pause clock.
    // 日本語
    // TERM_TS: ボットによる最新の上限到達通知（cap notice）だけを使う — 人間がマーカーの
    // 文字列を偽造しても停止時刻は動かない。
    expect(
      run(termJq, [
        bot('2026-08-01T00:00:00Z', '⏸️ … <!-- takeover-cap-reached -->'),
        bot('2026-08-05T00:00:00Z', '⏸️ … <!-- takeover-cap-reached -->'),
        human('2026-08-06T00:00:00Z', '<!-- takeover-cap-reached -->'),
      ]),
    ).toBe('2026-08-05T00:00:00Z');
    expect(run(termJq, [human('2026-08-06T00:00:00Z', 'x')])).toBe('');
    // RESUME_TS: re-arm markers and engage acks both count as a resume.
    // RESUME_TS: re-arm マーカーと engage の ack（受領返信）は、どちらも再開として数える。
    expect(
      run(resumeJq, [
        bot('2026-08-02T00:00:00Z', '🔄 … <!-- autofix-rearm -->'),
        bot('2026-08-03T00:00:00Z', '🤝 … <!-- takeover-ack engaged -->'),
      ]),
    ).toBe('2026-08-03T00:00:00Z');
    expect(run(resumeJq, [bot('2026-08-02T00:00:00Z', '⏸️ unrelated')])).toBe(
      '',
    );
    // Resume evidence is computed by compute_resume_ts — replay the WHOLE
    // function verbatim (markers + trusted commands + labeled events +
    // permission gate + tie-break), with `gh` and GNU date stubbed. Each
    // case pins one of R4-14 / R5-4 / R5-5 / R5-9.
    // 日本語
    // 再開の証拠は compute_resume_ts が計算する — 関数「全体」を一字一句そのままリプレイし
    // （マーカー + 信頼できるコマンド + labeled イベント + 権限ゲート + 同時刻の扱い）、
    // `gh` と GNU date はスタブにする。各ケースは R4-14 / R5-4 / R5-5 / R5-9 のいずれかをピン留めする。
    const resumeFn = workflow.match(
      /(compute_resume_ts\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    expect(resumeFn).toBeTruthy();
    // 【補足】computeResume は 1 ケース分のサンドボックス: 一時ディレクトリにコメント（ic.json）・
    // イベント（ev.json）・偽の gh を置き、関数を実行して RESUME_OUT（再開時刻）と
    // PERM_READ_FAILED（権限の読み取り失敗フラグ）を取り出す。引数は分割代入
    // （destructuring）とデフォルト値で、指定しなかった項目は既定値になる。
    const computeResume = ({
      comments = [],
      events = [],
      perm = 'write',
      permFail = false,
      permError = 'HTTP 502',
      now = '2026-08-06T00:30:00Z',
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'resume-'));
      try {
        writeFileSync(join(dir, 'ic.json'), JSON.stringify(comments));
        writeFileSync(join(dir, 'ev.json'), JSON.stringify(events));
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            'if [[ "$1" == "api" ]]; then',
            `  if [[ "${permFail}" == "true" ]]; then echo "${permError}" >&2; exit 1; fi`,
            // Per-user permission: the collaborators path ($2) names the
            // user; `perm` is the default, `stranger` always reads `read`.
            // 日本語
            // ユーザーごとの権限: collaborators のパス（$2）にユーザー名が入る。
            // 既定は `perm`、`stranger` は常に `read` を返す。
            `  case "$2" in *collaborators/stranger/*) printf '%s' "read" ;; *) printf '%s' "${perm}" ;; esac`,
            'fi',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        // R10-2: the verbatim function carries production's shared
        // /tmp/cperm-err path — rewrite it into THIS case's temp dir so
        // concurrent suite runs on one machine (shared self-hosted
        // runners) cannot corrupt each other's classification fixtures
        // through the one global file.
        // 日本語
        // R10-2: 抽出した関数は本番の共有パス /tmp/cperm-err を含んでいる — それを「この」ケースの
        // 一時ディレクトリに書き換え、同じマシン上で並行するテスト実行（共有のセルフホストランナー）が、
        // 1 つのグローバルファイルを通じて互いの分類フィクスチャを壊せないようにする。
        const replayFn = resumeFn
          .replace(/\n {10}/g, '\n')
          .replaceAll('/tmp/cperm-err', join(dir, 'cperm-err'));
        expect(replayFn).not.toContain('/tmp/cperm-err');
        const out = execFileSync(
          'bash',
          [
            '-c',
            `${gnuDateShim}\n${replayFn}\ncompute_resume_ts "${dir}/ic.json" "${dir}/ev.json"\necho "TS=$RESUME_OUT"\necho "PERM_FAILED=$PERM_READ_FAILED"`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              TAKEOVER_LABEL: 'autofix/takeover',
              TAKEOVER_COMMAND: '@qwen-code /takeover',
              RETRY_COMMAND: '@qwen-code /retry',
              RESUME_COMMAND_GRACE_SEC: '7200',
              NOW_EPOCH: String(Date.parse(now) / 1000),
            },
            encoding: 'utf8',
          },
        ).trim();
        const ts = out.match(/^TS=(.*)$/m)?.[1] ?? '';
        const flag = out.match(/^PERM_FAILED=(.*)$/m)?.[1] ?? '';
        return { ts, flag };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const cmd = (ts, login, body = '@qwen-code /takeover') => ({
      user: { login },
      created_at: ts,
      body,
    });
    const evt = (ts, name = 'autofix/takeover', kind = 'labeled') => ({
      event: kind,
      label: { name },
      created_at: ts,
    });
    // bot markers: newest re-arm/engage wins.
    // ボットのマーカー: 最新の re-arm/engage が勝つ。
    expect(
      computeResume({
        comments: [
          bot('2026-08-02T00:00:00Z', '🔄 … <!-- autofix-rearm -->'),
          bot('2026-08-03T00:00:00Z', '🤝 … <!-- takeover-ack engaged -->'),
        ],
      }).ts,
    ).toBe('2026-08-03T00:00:00Z');
    // a fresh trusted command counts (the R1 race fix)…
    // 新しい信頼できるコマンドは数える（R1 の競合の修正）…
    expect(
      computeResume({ comments: [cmd('2026-08-06T00:00:00Z', 'wenshao')] }).ts,
    ).toBe('2026-08-06T00:00:00Z');
    // …and the parameterized forms route accepts count too (R4-3): without
    // these two arms a `for N` / `from N` command between the maintainer's
    // comment and the ack leaves the shepherd blind, and it auto-releases a
    // PR that was just re-engaged.
    // 日本語
    // …パラメータ付きの形式（route が受け付ける `for N` / `from N`）も数える（R4-3）:
    // この 2 つの分岐がないと、メンテナーのコメントと ack の間にあるそうしたコマンドが
    // shepherd に見えず、再開されたばかりの PR を自動解放してしまう。
    expect(
      computeResume({
        comments: [
          cmd('2026-08-06T00:00:00Z', 'wenshao', '@qwen-code /takeover for 2'),
        ],
      }).ts,
    ).toBe('2026-08-06T00:00:00Z');
    expect(
      computeResume({
        comments: [
          cmd('2026-08-06T00:00:00Z', 'wenshao', '@qwen-code /takeover from 4'),
        ],
      }).ts,
    ).toBe('2026-08-06T00:00:00Z');
    // A near-miss is not a command: the number is part of the grammar.
    // 惜しいがコマンドではないもの: 番号は文法の一部である。
    expect(
      computeResume({
        comments: [
          cmd('2026-08-06T00:00:00Z', 'wenshao', '@qwen-code /takeover for'),
        ],
      }).ts,
    ).toBe('');
    // …but a stranger's command does not (R4-14)…
    // …しかし権限のない人（stranger）のコマンドは数えない（R4-14）…
    expect(
      computeResume({
        comments: [cmd('2026-08-06T00:00:00Z', 'stranger')],
        perm: 'read',
      }).ts,
    ).toBe('');
    // …and a stale command past the grace window expires (R1-1)…
    // …猶予ウィンドウを過ぎた古いコマンドは失効する（R1-1）…
    expect(
      computeResume({
        comments: [cmd('2026-08-06T00:00:00Z', 'wenshao')],
        now: '2026-08-06T03:00:00Z',
      }).ts,
    ).toBe('');
    // …a refusal ack NEWER than the command supersedes it (R1-2)…
    // …コマンドより「新しい」拒否の ack はそれを上書きする（R1-2）…
    expect(
      computeResume({
        comments: [
          cmd('2026-08-06T00:00:00Z', 'wenshao'),
          bot(
            '2026-08-06T00:01:00Z',
            '🚫 … <!-- takeover-ack fork-refused -->',
          ),
        ],
      }).ts,
    ).toBe('');
    // …but a refusal OLDER than the fresh command does not (R4-29)…
    // …しかし新しいコマンドより「古い」拒否は上書きしない（R4-29）…
    expect(
      computeResume({
        comments: [
          bot(
            '2026-08-06T00:01:00Z',
            '🚫 … <!-- takeover-ack fork-refused -->',
          ),
          cmd('2026-08-06T01:00:00Z', 'wenshao'),
        ],
        now: '2026-08-06T01:30:00Z',
      }).ts,
    ).toBe('2026-08-06T01:00:00Z');
    // …and a stranger's echo NEWER than the maintainer's command cannot
    // shadow it — every in-grace command is permission-checked (R5-5), so
    // the maintainer's still promotes.
    // 日本語
    // …そしてメンテナーのコマンドより新しい stranger の真似コメントでも、それを隠せない —
    // 猶予内のコマンドはすべて権限確認される（R5-5）ので、メンテナーのものは再開として扱われる。
    expect(
      computeResume({
        comments: [
          cmd('2026-08-06T00:00:00Z', 'wenshao'),
          cmd('2026-08-06T00:10:00Z', 'stranger'),
        ],
      }).ts,
    ).toBe('2026-08-06T00:00:00Z');
    // a labeled event counts (UI re-apply)…
    // labeled イベント（UI からの再付与）は数える…
    expect(computeResume({ events: [evt('2026-08-06T00:00:00Z')] }).ts).toBe(
      '2026-08-06T00:00:00Z',
    );
    // …and a same-second tie resolves toward RESUME (R5-9).
    // …同じ秒の同着は RESUME（再開）側に倒す（R5-9）。
    expect(
      computeResume({
        comments: [bot('2026-08-06T00:00:00Z', '🔄 … <!-- autofix-rearm -->')],
        events: [evt('2026-08-06T00:00:00Z')],
      }).ts,
    ).toBe('2026-08-06T00:00:00Z');
    // a failed permission read sets PERM_READ_FAILED and does not promote
    // the command (R5-4).
    // 日本語
    // 権限の読み取り失敗は PERM_READ_FAILED を立て、コマンドを再開として扱わない（R5-4）。
    const permFailed = computeResume({
      comments: [cmd('2026-08-06T00:00:00Z', 'wenshao')],
      permFail: true,
    });
    expect(permFailed.ts).toBe('');
    expect(permFailed.flag).toBe('true');
    // R9-10: a 404 is GitHub's decisive "not a collaborator" answer — the
    // command is classified read-only WITHOUT PERM_READ_FAILED: failing
    // closed here would let any stranger renewably defer the release with
    // one exact command comment per grace window, reported as an outage.
    // 日本語
    // R9-10: 404 は GitHub の決定的な「コラボレーターではない」という回答 — コマンドは
    // PERM_READ_FAILED を立て「ずに」読み取り専用として分類する: ここで fail closed にすると、
    // 誰でも猶予ウィンドウごとに正確なコマンドコメントを 1 つ書くだけで解放を延々と延期でき、
    // しかもそれが障害として報告されてしまう。
    const notCollab = computeResume({
      comments: [cmd('2026-08-06T00:00:00Z', 'stranger')],
      permFail: true,
      permError: 'HTTP 404: Not Found',
    });
    expect(notCollab.ts).toBe('');
    expect(notCollab.flag).toBe('');
    // R11-1: …but the match is the exact "HTTP 404" token: a transport
    // failure embeds the request URL, which carries the commenter login —
    // a login containing "404" must classify as an outage (defer), never
    // as "not a collaborator".
    // 日本語
    // R11-1: …ただしマッチは厳密な "HTTP 404" トークン: 通信障害のメッセージにはリクエスト
    // URL が含まれ、そこにはコメント投稿者の login が入る — "404" を含む login は
    // 「コラボレーターではない」ではなく障害（延期）として分類されなければならない。
    const transportErr = computeResume({
      comments: [cmd('2026-08-06T00:00:00Z', 'maintainer4041')],
      permFail: true,
      permError:
        'Get https://api.github.com/repos/QwenLM/qwen-code/collaborators/maintainer4041/permission: connection refused',
    });
    expect(transportErr.ts).toBe('');
    expect(transportErr.flag).toBe('true');
    // R8-4: budget exhaustion — with THREE distinct-author fresh commands
    // the 2-read budget runs out before the oldest is examined; that must
    // surface as PERM_READ_FAILED (defer), never as "no trusted command"
    // (fail open).
    // 日本語
    // R8-4: 予算切れ — 投稿者の異なる新しいコマンドが 3 つあると、最も古いものを調べる前に
    // 読み取り予算 2 回を使い切る。それは「信頼できるコマンドなし」（fail open）ではなく、
    // PERM_READ_FAILED（延期）として表に出なければならない。
    const budgeted = computeResume({
      comments: [
        cmd('2026-08-06T00:30:00Z', 'reader-a'),
        cmd('2026-08-06T00:20:00Z', 'reader-b'),
        cmd('2026-08-06T00:10:00Z', 'reader-c'),
      ],
      perm: 'read',
    });
    expect(budgeted.ts).toBe('');
    expect(budgeted.flag).toBe('true');
    // R8-4: the grace-window boundary — at EXACTLY RESUME_COMMAND_GRACE_SEC
    // the command has expired (strict -lt; a still-unacked command that old
    // is route-ignored, so the boundary resolves toward release), and one
    // second inside the window still counts.
    // 日本語
    // R8-4: 猶予ウィンドウの境界 — ちょうど RESUME_COMMAND_GRACE_SEC のときコマンドは
    // 失効している（厳密な -lt。それほど古い未 ack のコマンドは route に無視されているので、
    // 境界は解放側に倒す）。ウィンドウ内に 1 秒でも入っていれば数える。
    expect(
      computeResume({
        comments: [cmd('2026-08-06T00:00:00Z', 'wenshao')],
        now: '2026-08-06T02:00:00Z',
      }).ts,
    ).toBe('');
    expect(
      computeResume({
        comments: [cmd('2026-08-06T00:00:01Z', 'wenshao')],
        now: '2026-08-06T02:00:00Z',
      }).ts,
    ).toBe('2026-08-06T00:00:01Z');
    // R6-15: the resume/refusal author filters — a HUMAN-forged re-arm
    // marker never counts (only the bot posts real ones)…
    // 日本語
    // R6-15: 再開/拒否の投稿者フィルタ — 人間が偽造した re-arm マーカーは数えない
    // （本物はボットしか投稿しない）…
    expect(
      computeResume({
        comments: [
          {
            user: { login: 'wenshao' },
            created_at: '2026-08-06T00:00:00Z',
            body: 'forged <!-- autofix-rearm -->',
          },
        ],
      }).ts,
    ).toBe('');
    // …and a forged refusal ack cannot supersede a fresh maintainer
    // command.
    // 日本語
    // …偽造された拒否 ack は、新しいメンテナーのコマンドを上書きできない。
    expect(
      computeResume({
        comments: [
          {
            user: { login: 'wenshao' },
            created_at: '2026-08-06T00:01:00Z',
            body: 'forged <!-- takeover-ack fork-refused -->',
          },
          cmd('2026-08-06T01:00:00Z', 'wenshao'),
        ],
        now: '2026-08-06T01:30:00Z',
      }).ts,
    ).toBe('2026-08-06T01:00:00Z');
    // R6-28: a command OLDER than the newest resume marker never counts —
    // the ordering guard keeps the marker (without it, a cap notice posted
    // between the command and its processing would release a PR re-armed
    // minutes earlier).
    // 日本語
    // R6-28: 最新の再開マーカーより「古い」コマンドは数えない — 順序ガードがマーカーを優先する
    // （これがないと、コマンドとその処理の間に投稿された上限通知が、数分前に再開した PR を解放してしまう）。
    expect(
      computeResume({
        comments: [
          cmd('2026-08-06T00:00:00Z', 'wenshao'),
          bot('2026-08-06T01:00:00Z', '🔄 … <!-- autofix-rearm -->'),
        ],
      }).ts,
    ).toBe('2026-08-06T01:00:00Z');
    // The event read fails closed, like the comment read.
    // イベントの読み取りも、コメントの読み取りと同様に fail closed。
    expect(workflow).toContain(
      'event read failed — evaluation deferred this tick (fail closed)',
    );
    // REASON: the terminal round's own headline beats the scan-side notice,
    // which always says "round cap" even when a breaker fired first.
    // 日本語
    // REASON: 最終ラウンド自身の見出しが、スキャン側の通知より優先される
    // （スキャン側は、先にブレーカーが作動していても常に "round cap" と書くため）。
    const reason = run(reasonJq, [
      bot(
        '2026-08-04T00:00:00Z',
        '🤖 AutoFix stopped: this counting window now contains 3 time-budget exhaustions …\ndetails',
      ),
    ]);
    expect(reason).toContain('time-budget exhaustions');
    expect(reason).not.toContain('details');
    // Only TERMINAL headlines count: the transient setup-failure variant
    // retries on the next scan and says nothing about why the loop stopped.
    // 日本語
    // 数えるのは「終端（TERMINAL）」の見出しだけ: 一時的なセットアップ失敗の変種は
    // 次のスキャンで再試行され、ループが止まった理由については何も語らない。
    expect(
      run(reasonJq, [
        bot(
          '2026-08-04T00:00:00Z',
          '🤖 AutoFix could not start — a setup step failed …',
        ),
      ]),
    ).toBe('');
    // R4-31: two terminal headlines (a re-armed PR stopped twice) — the
    // NEWEST is reported (pins `last`; a stale round-1 reason must not win).
    // 日本語
    // R4-31: 終端の見出しが 2 つ（再開後に 2 度止まった PR）— 「最新」が報告される
    // （`last` をピン留め。第 1 ラウンドの古い理由が勝ってはならない）。
    expect(
      run(reasonJq, [
        bot(
          '2026-08-01T00:00:00Z',
          '🤖 AutoFix stopped after 3 consecutive rounds that failed to push anything …',
        ),
        bot(
          '2026-08-04T00:00:00Z',
          '🤖 AutoFix stopped: this counting window now contains 3 time-budget exhaustions …',
        ),
      ]),
    ).toContain('time-budget exhaustions');
    // The re-arm guard (R7-1): the stale-label cleanup fires only when a
    // MARKER-confirmed re-arm is at-or-newer than the CURRENT pause boundary
    // (latest needs-human apply), never on command/label evidence, and a
    // cap notice NEWER than the marker (a re-pause) vetoes it (R8-10).
    // Replay the gate VERBATIM so a dropped comparison fails the test.
    // 日本語
    // re-arm ガード（R7-1）: 古いラベルの掃除は、マーカーで確認された re-arm が「現在の」停止境界
    // （最新の needs-human 付与）と同時刻以降のときだけ発火し、コマンドやラベルの証拠では
    // 発火しない。またマーカーより「新しい」上限通知（再停止）があれば拒否される（R8-10）。
    // 比較が 1 つでも欠ければテストが失敗するよう、ゲートを一字一句そのままリプレイする。
    // 【補足】guard(marker, apply, term) は抽出した if 文に then/else を補って bash で実行し、
    // REARMED（再開済み）か RELEASE-ELIGIBLE（解放対象）かを返す。bash の [[ a > b ]] は
    // 文字列比較で、ISO 8601 の時刻文字列はそのまま時系列順に比較できる。
    const rearmGuard = workflow.match(
      /\n {16}(if \[\[ -n "\$\{PAUSE_APPLY_TS\}" && -n "\$\{MARKER_RESUME\}" && ! "\$\{PAUSE_APPLY_TS\}" > "\$\{MARKER_RESUME\}" && ! "\$\{TERM_TS\}" > "\$\{MARKER_RESUME\}" \]\]; then\n {18}STATE='managed \(re-armed\)')/,
    )?.[1];
    expect(rearmGuard).toBeTruthy();
    const guard = (marker, apply, term = '') =>
      execFileSync(
        'bash',
        [
          '-c',
          `${rearmGuard.replace(/\n {18}/g, '\n')}\necho REARMED\nelse\necho RELEASE-ELIGIBLE\nfi`,
        ],
        {
          env: {
            ...process.env,
            MARKER_RESUME: marker,
            PAUSE_APPLY_TS: apply,
            TERM_TS: term,
          },
          encoding: 'utf8',
        },
      ).trim();
    // Marker-confirmed re-arm newer than the current pause apply → re-armed
    // — also with NO cap notice: a lost notice must not make the cleanup
    // unreachable (R8-1).
    // 日本語
    // マーカーで確認された re-arm が現在の停止付与より新しい → re-armed。上限通知が
    // 「ない」場合も同じ: 通知が失われても掃除が到達不能になってはならない（R8-1）。
    expect(guard('2026-08-06T00:00:00Z', '2026-08-05T00:00:00Z')).toBe(
      'REARMED',
    );
    // A same-second tie resolves toward REARMED (R5-9 / R7-1).
    // 同じ秒の同着は REARMED 側に倒す（R5-9 / R7-1）。
    expect(guard('2026-08-05T00:00:00Z', '2026-08-05T00:00:00Z')).toBe(
      'REARMED',
    );
    // Marker older than the pause apply (stale cycle-1 evidence) → NOT
    // re-armed; the fresh pause stands.
    // 日本語
    // マーカーが停止付与より古い（第 1 サイクルの古い証拠）→ re-armed ではない。新しい停止が有効。
    expect(guard('2026-08-04T00:00:00Z', '2026-08-05T00:00:00Z')).toBe(
      'RELEASE-ELIGIBLE',
    );
    // No marker at all → not re-armed (command-grace evidence alone never
    // triggers this cleanup).
    // 日本語
    // マーカーなし → re-armed ではない（コマンドの猶予だけの証拠では、この掃除は発火しない）。
    expect(guard('', '2026-08-05T00:00:00Z')).toBe('RELEASE-ELIGIBLE');
    // No pause anchor → cannot correlate → not re-armed (fail closed).
    // 停止のアンカーなし → 関連付けできない → re-armed ではない（fail closed）。
    expect(guard('2026-08-06T00:00:00Z', '')).toBe('RELEASE-ELIGIBLE');
    // A notice OLDER than the marker does not veto the cleanup.
    // マーカーより「古い」通知は掃除を拒否しない。
    expect(
      guard(
        '2026-08-06T00:00:00Z',
        '2026-08-05T00:00:00Z',
        '2026-08-04T00:00:00Z',
      ),
    ).toBe('REARMED');
    // R8-10: a cap notice NEWER than the marker means the PR re-paused
    // after the re-arm — the fresh pause wins, no cleanup.
    // 日本語
    // R8-10: マーカーより「新しい」上限通知は、re-arm の後に PR が再停止したことを意味する —
    // 新しい停止が勝ち、掃除はしない。
    expect(
      guard(
        '2026-08-06T00:00:00Z',
        '2026-08-05T00:00:00Z',
        '2026-08-07T00:00:00Z',
      ),
    ).toBe('RELEASE-ELIGIBLE');
    // The release gates run in blast-radius order: per-tick budget BEFORE
    // the PAT-backed live read, then the shared live_skip veto (fail closed
    // on an unreadable read; skip wins — both worded by skip_note), then the
    // both-labels scope condition riding live_skip's exported payload — and
    // the writes are act()-wrapped so dry-run makes no mutation.
    // 日本語
    // 解放ゲートは影響範囲の順に実行される: tick ごとの予算を PAT による live 読み取りの「前」に、
    // 次に共有の live_skip による拒否（読めなければ fail closed、skip が優先 — どちらも
    // skip_note で文言化）、次に live_skip がエクスポートしたペイロードを使う両ラベルの
    // スコープ条件 — そして書き込みは act() で包まれるので、dry-run では何も変更しない。
    expect(workflow).toMatch(
      /RELEASES\}" -ge "\$\{MAX_RELEASES_PER_TICK\}" \]\]; then[\s\S]{0,200}elif live_skip "\$\{PR\}"; then\n\s+NOTE="\$\(skip_note release\)"[\s\S]{0,400}labels changed since the snapshot — deferring release/,
    );
    // The summary posts FIRST (dedup'd by its own marker), then the label
    // DELETE: a failed summary leaves both labels in place and the whole
    // release retries next tick; a failed DELETE finds the marker and
    // retries only itself. Neither half can strand the other.
    // 日本語
    // 要約コメントを「先に」投稿し（自前のマーカーで重複排除）、次にラベルを DELETE する:
    // 要約が失敗すれば両ラベルが残り、解放全体が次の tick で再試行される。DELETE が失敗すれば
    // 次回はマーカーを見つけて DELETE だけを再試行する。どちらの半分も他方を取り残さない。
    expect(workflow).toMatch(
      /SUMMARY_POSTED="\$\(jq[\s\S]{0,500}fleet-shepherd auto-release/,
    );
    // R4-31: replay the dedup counter's aggregation — empty stream and a
    // stale (pre-term) marker both yield "0", a fresh one yields "1" (pins
    // `| length`; a `last` mutant would emit null and skip the summary).
    // 日本語
    // R4-31: 重複排除カウンターの集計をリプレイする — 空のストリームと古い（停止前の）マーカーは
    // どちらも "0"、新しいマーカーは "1" になる（`| length` をピン留め。`last` に変える改変は
    // null を出して要約をスキップしてしまう）。
    const summaryJq = workflow.match(
      /SUMMARY_POSTED="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" --arg term "\$\{TERM_TS\}" '([\s\S]*?)' \/tmp\/tk-ic\.json\)"/,
    )?.[1];
    expect(summaryJq).toBeTruthy();
    const runSummary = (comments, term) =>
      execFileSync(
        'jq',
        [
          '-r',
          '--arg',
          'ab',
          'qwen-code-dev-bot',
          '--arg',
          'term',
          term,
          summaryJq,
        ],
        { encoding: 'utf8', input: JSON.stringify(comments) },
      ).trim();
    expect(runSummary([], '2026-08-05T00:00:00Z')).toBe('0');
    expect(
      runSummary(
        [
          bot(
            '2026-08-04T00:00:00Z',
            '🔓 … <!-- fleet-shepherd auto-release -->',
          ),
        ],
        '2026-08-05T00:00:00Z',
      ),
    ).toBe('0');
    expect(
      runSummary(
        [
          bot(
            '2026-08-06T00:00:00Z',
            '🔓 … <!-- fleet-shepherd auto-release -->',
          ),
        ],
        '2026-08-05T00:00:00Z',
      ),
    ).toBe('1');
    expect(workflow).toMatch(
      /if act "#\$\{PR\}: post auto-release summary"[\s\S]{0,3200}if act "#\$\{PR\}: auto-release takeover/,
    );
    // The budget is consumed BEFORE the first external write (R4-C3): a
    // release ATTEMPT is bounded, so a DELETE outage can't mutate many PRs
    // in one tick while RELEASES stays 0.
    // 日本語
    // 予算は最初の外部書き込みの「前」に消費される（R4-C3）: 解放の「試行」に上限があるので、
    // DELETE の障害で RELEASES が 0 のまま 1 tick で多数の PR を変更することはない。
    expect(workflow).toMatch(
      /RELEASES=\$\(\( RELEASES \+ 1 \)\)[\s\S]{0,1200}if act "#\$\{PR\}: post auto-release summary"/,
    );
    // And the DELETE removes the TAKEOVER label — never needs-human (the
    // filterable TODO must survive the release).
    // 日本語
    // そして DELETE で外すのは TAKEOVER ラベル — needs-human は決して外さない
    // （フィルタ可能な TODO として解放後も残す）。
    expect(workflow).toMatch(
      /auto-release takeover \(paused \$\{PAUSE_D\}d\)" \\\n\s+gh api -X DELETE "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels\/\$\(jq -rn --arg l "\$\{TAKEOVER_LABEL\}"/,
    );
    // The fail-closed deferral guards are load-bearing (a missing one runs
    // `date -d ""` under set -e and kills the tick) — pin their wording.
    // 日本語
    // fail closed の延期ガードは重要な役割を担う（1 つ欠けると set -e の下で `date -d ""` が
    // 実行されて tick が死ぬ）— その文言をピン留めする。
    expect(workflow).toContain(
      'pause timestamp unreadable — release deferred (fail closed)',
    );
    expect(workflow).toContain(
      'comment read failed — release deferred this tick',
    );
    // The release is idempotent: the summary dedups on its own marker and
    // the label side's scope condition (both labels) goes false once the
    // takeover label lands off.
    // 日本語
    // 解放は冪等: 要約は自前のマーカーで重複排除され、ラベル側のスコープ条件（両ラベル）は
    // takeover ラベルが外れた時点で false になる。
    expect(workflow).toContain(
      'index($a) != null) and ([.labels[]?.name] | index($b) != null)',
    );
    expect(workflow).toContain('<!-- fleet-shepherd auto-release -->');
    // The age gate compares whole days against the tunable.
    // 経過日数ゲートは、日数（整数）を調整値と比較する。
    expect(workflow).toContain('"${PAUSE_D}" -ge "${AUTO_RELEASE_DAYS}"');
    // The tunable is operator-breakable — a non-numeric repo variable falls
    // back to the default instead of dying mid-tick under set -e. Pin the
    // fallback ASSIGNMENT with the message (newline-anchored: a bare
    // toContain('AUTO_RELEASE_DAYS=3') would substring-match '=30').
    // 日本語
    // この調整値はオペレーターが壊しうる — 数値でないリポジトリ変数は、set -e で tick の途中で
    // 死ぬのではなく既定値にフォールバックする。フォールバックの「代入」をメッセージとともに
    // ピン留めする（改行でアンカー: 素の toContain('AUTO_RELEASE_DAYS=3') だと '=30' に部分一致してしまう）。
    expect(workflow).toContain('=~ ^[0-9]+$');
    expect(workflow).toMatch(
      /is not numeric or is too large; using 3"\n\s+AUTO_RELEASE_DAYS=3\n/,
    );
    // The stale-label heal (R1-13): a HUMAN unlabeled event on an
    // awaiting-human PR clears the stale escalation label — budgeted,
    // skip-vetoed, never triggered by the bot's own auto-release, and (R5-10)
    // anchored to the CURRENT pause boundary (the latest needs-human
    // label-apply event), so a stale unlabel from an EARLIER cycle can't
    // heal this cycle's label, and an absent anchor skips the cleanup
    // (fail closed).
    // R8-3: BOTH cleanup levers carry the budget → live_skip veto chain
    // BEFORE their DELETE — a dropped veto would strip needs-human from a
    // skip-frozen PR that nothing manages (the R4-3 invariant, on the
    // cleanup side). R8-7: and both DELETE failure branches surface the
    // failure the same way, so the dashboard distinguishes an outage from
    // steady state.
    // 日本語
    // 古いラベルの修復（heal, R1-13）: 人間の判断待ち PR で「人間による」unlabeled イベントが
    // あれば、古いエスカレーションラベル（needs-human）を外す — 予算付き、skip で拒否可能、
    // ボット自身の自動解放では発火せず、さらに（R5-10）「現在の」停止境界（最新の needs-human
    // 付与イベント）にアンカーされるので、以前のサイクルの古い unlabel がこのサイクルのラベルを
    // 修復することはなく、アンカーがなければ掃除をスキップする（fail closed）。
    // R8-3: 「両方の」掃除レバーが DELETE の「前」に 予算 → live_skip 拒否 のチェーンを持つ —
    // 拒否が欠けると、何も管理していない skip 凍結中の PR から needs-human を剥がしてしまう
    // （掃除側における R4-3 の不変条件）。R8-7: また両方の DELETE 失敗分岐は同じ方法で失敗を
    // 表に出すので、ダッシュボードで障害と定常状態を区別できる。
    expect(
      workflow.match(/"\$\{CLEANUPS\}" -ge "\$\{MAX_CLEANUPS_PER_TICK\}"/g),
    ).toHaveLength(2);
    expect(workflow).toMatch(
      /NOTE='resumed; stale-label cleanup budget reached this tick'\n\s+elif live_skip "\$\{PR\}"; then\n\s+NOTE="\$\(skip_note cleanup\)"[\s\S]{0,300}clear stale \$\{NEEDS_HUMAN_LABEL\} \(re-armed\)/,
    );
    expect(workflow).toMatch(
      /NOTE='cleanup budget reached this tick'\n\s+elif live_skip "\$\{PR\}"; then\n\s+NOTE="\$\(skip_note cleanup\)"[\s\S]{0,700}clear stale \$\{NEEDS_HUMAN_LABEL\} \(manual release/,
    );
    expect(
      workflow.match(/stale-label cleanup failed — will retry next tick/g),
    ).toHaveLength(2);
    // R6-16: the heal arm's R5-8 live re-apply check sits between the skip
    // veto and the heal DELETE — a mid-tick re-engagement cancels the
    // cleanup instead of deleting a re-managed PR's escalation label.
    // 日本語
    // R6-16: heal 分岐の R5-8 の live 再付与チェックは、skip 拒否と heal の DELETE の間にある —
    // tick 途中の再関与（re-engagement）があれば、再管理された PR のエスカレーションラベルを
    // 削除せずに掃除を取りやめる。
    expect(workflow).toMatch(
      /skip_note cleanup\)"[\s\S]{0,600}takeover label re-applied since the snapshot — cleanup cancelled'[\s\S]{0,300}clear stale \$\{NEEDS_HUMAN_LABEL\} \(manual release/,
    );
    const nhApplyJq = workflow.match(
      /NH_APPLY_TS="\$\(jq -r --arg nl "\$\{NEEDS_HUMAN_LABEL\}" '([\s\S]*?)' \/tmp\/tk-ev\.json\)"/,
    )?.[1];
    const unlabelJq = workflow.match(
      /UNLABEL_ACTOR="\$\(jq -r --arg tl "\$\{TAKEOVER_LABEL\}" --arg ab "\$\{AUTOFIX_BOT\}" --arg ll "\$\{NH_APPLY_TS\}" '([\s\S]*?)' \/tmp\/tk-ev\.json\)"/,
    )?.[1];
    expect(nhApplyJq).toBeTruthy();
    expect(unlabelJq).toBeTruthy();
    // R8-19: the absent-anchor guard is pinned — without it UNLABEL_ACTOR
    // would be computed against an empty anchor and admit every human
    // takeover-unlabel in the window (a needs-human apply past the ~90-day
    // events lookback must skip the heal, not admit everything).
    // 日本語
    // R8-19: アンカーなしのガードをピン留めする — これがないと UNLABEL_ACTOR が空のアンカーに
    // 対して計算され、ウィンドウ内の人間による takeover の unlabel をすべて受け入れてしまう
    // （約 90 日のイベント遡及期間より前の needs-human 付与は、すべてを受け入れるのではなく
    // heal をスキップしなければならない）。
    expect(workflow).toMatch(
      /UNLABEL_ACTOR=''\n\s+if \[\[ -n "\$\{NH_APPLY_TS\}" \]\]; then/,
    );
    const runUnlabel = (events) => {
      const ll = execFileSync(
        'jq',
        ['-r', '--arg', 'nl', 'autofix/needs-human', nhApplyJq],
        { encoding: 'utf8', input: JSON.stringify(events) },
      ).trim();
      if (ll === '') return '';
      return execFileSync(
        'jq',
        [
          '-r',
          '--arg',
          'tl',
          'autofix/takeover',
          '--arg',
          'ab',
          'qwen-code-dev-bot',
          '--arg',
          'll',
          ll,
          unlabelJq,
        ],
        { encoding: 'utf8', input: JSON.stringify(events) },
      ).trim();
    };
    const nhLabeled = (ts) => ({
      event: 'labeled',
      label: { name: 'autofix/needs-human' },
      created_at: ts,
    });
    // Same-cycle manual release → heal fires (human unlabel newer than the
    // current pause's label-apply).
    // 日本語
    // 同じサイクル内の手動解放 → heal が発火する（人間の unlabel が現在の停止のラベル付与より新しい）。
    expect(
      runUnlabel([
        nhLabeled('2026-08-01T12:00:00Z'),
        {
          event: 'unlabeled',
          label: { name: 'autofix/takeover' },
          actor: { login: 'wenshao' },
          created_at: '2026-08-02T00:00:00Z',
        },
      ]),
    ).toBe('wenshao');
    // The bot's own unlabel (the auto-release DELETE) must NOT trigger a
    // cleanup — needs-human survives auto-release by design.
    // 日本語
    // ボット自身の unlabel（自動解放の DELETE）は掃除を発火させてはならない —
    // needs-human は設計上、自動解放の後も残る。
    expect(
      runUnlabel([
        nhLabeled('2026-08-01T12:00:00Z'),
        {
          event: 'unlabeled',
          label: { name: 'autofix/takeover' },
          actor: { login: 'qwen-code-dev-bot' },
          created_at: '2026-08-02T00:00:00Z',
        },
      ]),
    ).toBe('');
    // R5-10's core scenario: a stale human unlabel OLDER than the current
    // pause's needs-human apply must not heal (cycle-1 human release, then
    // /retry re-arm + re-cap re-applied needs-human).
    // 日本語
    // R5-10 の中心シナリオ: 現在の停止の needs-human 付与より「古い」人間の unlabel は修復しない
    // （第 1 サイクルで人間が解放 → /retry で re-arm → 再び上限到達で needs-human が再付与された場合）。
    expect(
      runUnlabel([
        {
          event: 'unlabeled',
          label: { name: 'autofix/takeover' },
          actor: { login: 'wenshao' },
          created_at: '2026-08-01T00:00:00Z',
        },
        {
          event: 'labeled',
          label: { name: 'autofix/takeover' },
          created_at: '2026-08-02T00:00:00Z',
        },
        nhLabeled('2026-08-03T00:00:00Z'),
        {
          event: 'unlabeled',
          label: { name: 'autofix/takeover' },
          actor: { login: 'qwen-code-dev-bot' },
          created_at: '2026-08-05T00:00:00Z',
        },
      ]),
    ).toBe('');
    // An absent anchor (needs-human apply beyond the ~90-day events
    // lookback) → cannot correlate → cleanup skipped (fail closed).
    // 日本語
    // アンカーなし（needs-human の付与が約 90 日のイベント遡及期間より前）→ 関連付けできない →
    // 掃除をスキップ（fail closed）。
    expect(
      runUnlabel([
        {
          event: 'unlabeled',
          label: { name: 'autofix/takeover' },
          actor: { login: 'wenshao' },
          created_at: '2026-08-02T00:00:00Z',
        },
      ]),
    ).toBe('');
    // R6-27: a two-cycle history pins the LATEST anchor (`| max`): the
    // human unlabel healed cycle 1 — it must NOT heal cycle 2's fresh
    // label (a `min` mutant anchors on cycle 1 and admits the stale
    // unlabel).
    // 日本語
    // R6-27: 2 サイクル分の履歴で「最新の」アンカー（`| max`）をピン留めする: 人間の unlabel は
    // 第 1 サイクルを修復した — それが第 2 サイクルの新しいラベルを修復してはならない
    // （`min` に変える改変は第 1 サイクルにアンカーし、古い unlabel を受け入れてしまう）。
    expect(
      runUnlabel([
        nhLabeled('2026-08-01T00:00:00Z'),
        {
          event: 'unlabeled',
          label: { name: 'autofix/takeover' },
          actor: { login: 'wenshao' },
          created_at: '2026-08-02T00:00:00Z',
        },
        nhLabeled('2026-08-03T00:00:00Z'),
      ]),
    ).toBe('');
    // A human unlabel of an UNRELATED label must not count (pins the
    // `.label.name == $tl` select).
    // 日本語
    // 「無関係な」ラベルに対する人間の unlabel は数えない（`.label.name == $tl` の select をピン留め）。
    expect(
      runUnlabel([
        nhLabeled('2026-08-01T12:00:00Z'),
        {
          event: 'unlabeled',
          label: { name: 'autofix/skip' },
          actor: { login: 'wenshao' },
          created_at: '2026-08-02T00:00:00Z',
        },
      ]),
    ).toBe('');
    // The heal removes NEEDS_HUMAN (never takeover), act-wrapped.
    // heal が外すのは NEEDS_HUMAN（takeover ではない）で、act() で包まれている。
    expect(workflow).toMatch(
      /clear stale \$\{NEEDS_HUMAN_LABEL\}[\s\S]{0,300}gh api -X DELETE "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels\/\$\(jq -rn --arg l "\$\{NEEDS_HUMAN_LABEL\}"/,
    );
    // act() echoes its own DRY-RUN preview / failure warning — the two new
    // DELETE levers must not swallow that with a redirect (R2-5).
    // 日本語
    // act() は自前の DRY-RUN プレビュー／失敗警告を出力する — 新しい 2 つの DELETE レバーは
    // リダイレクトでそれを握りつぶしてはならない（R2-5）。
    const actDeleteSites = workflow.match(
      /act "[^\n]+" \\\n\s+gh api -X DELETE[^\n]+/g,
    );
    expect(actDeleteSites?.length).toBeGreaterThanOrEqual(2);
    for (const site of actDeleteSites ?? []) {
      expect(site).not.toContain('> /dev/null');
    }
    // A zero-padded variable must not kill the lever: base-10 normalize
    // AFTER the numeric guard (R2-6). Pin the ORDER, anchored on the
    // AUTO_RELEASE_DAYS-specific guard line — a looser regex would match the
    // unrelated COUNT guard earlier in the file, and moving the normalize
    // above the guard would let `$((10#abc))` abort the tick under set -e
    // (R3-10). R4-C5: the guard ALSO rejects over-long digit strings before
    // any arithmetic (Bash-int overflow would wrap negative and pass -ge).
    // 日本語
    // ゼロ埋めされた変数でレバーが死んではならない: 数値ガードの「後」で 10 進に正規化する
    // （R2-6）。その「順序」を、AUTO_RELEASE_DAYS 専用のガード行にアンカーしてピン留めする —
    // 緩い正規表現だとファイル前方の無関係な COUNT ガードにマッチしてしまうし、正規化を
    // ガードより上に移すと `$((10#abc))` が set -e の下で tick を中断させる（R3-10）。
    // R4-C5: ガードは算術の前に長すぎる数字列も拒否する（bash の整数オーバーフローで
    // 負数に巻き戻り、-ge を通ってしまうため）。
    expect(workflow).toContain('is not numeric or is too large; using 3');
    expect(workflow).toMatch(
      /if \[\[ ! "\$\{AUTO_RELEASE_DAYS\}" =~ \^\[0-9\]\+\$ \]\] \|\| \[\[ \$\{#AUTO_RELEASE_DAYS\} -gt 2 \]\]; then[\s\S]*?AUTO_RELEASE_DAYS=\$\(\(10#\$\{AUTO_RELEASE_DAYS\}\)\)/,
    );
    // The summary dedup is scoped to THIS pause cycle — markers older than
    // the latest cap notice don't suppress a second release's summary
    // (R2-4).
    // 日本語
    // 要約の重複排除は「この」停止サイクルに限定される — 最新の上限通知より古いマーカーは、
    // 2 回目の解放の要約を抑止しない（R2-4）。
    expect(workflow).toContain('select((.created_at // "") > $term)');
    // Tick summary and dashboard header report the same counters (R1-12).
    // tick の要約とダッシュボードのヘッダーは同じカウンターを報告する（R1-12）。
    expect(workflow).toContain(
      '✅ tick complete (syncs=${SYNCS} dispatches=${DISPATCHES} releases=${RELEASES} cleanups=${CLEANUPS} noop_notices=${NOTICES} closes=${CLOSES} noop_probe_failures=${PROBE_FAILS})',
    );
    expect(workflow).toContain('cleanups: ${CLEANUPS}');
    expect(workflow).toContain(
      'no-op notices: ${NOTICES} · closes: ${CLOSES} · no-op probe failures: ${PROBE_FAILS}',
    );
    // Dynamic note text is sanitized before it reaches the printf '%b'
    // table: backslashes first (else %b expands them), then pipes.
    // 日本語
    // 動的なメモの文字列は printf '%b' の表に入る前にサニタイズされる:
    // まずバックスラッシュ（さもないと %b が展開してしまう）、次にパイプ（Markdown 表の区切り）。
    expect(workflow).toContain('SAFE_NOTE="${NOTE//\\\\/\\\\\\\\}"');
    expect(workflow).toContain('${SAFE_NOTE//|/\\\\|}');
    // Shared day-math helper (R1-10) instead of pasted epoch arithmetic.
    // 共有の日数計算ヘルパー（R1-10）を使い、エポック秒の計算を貼り付けない。
    expect(workflow).toContain('days_since() {');
    // Loop 3 renders exactly one row per needs-human-only PR — appended
    // OUTSIDE the evaluation arms, so a fail-closed deferral (event read
    // failure) still renders instead of silently vanishing from the
    // dashboard for the tick something went wrong.
    // 日本語
    // ループ 3 は needs-human のみの PR ごとにちょうど 1 行を描画する — 評価分岐の「外」で
    // 追記するので、fail closed の延期（イベント読み取り失敗）でも行は描画され、何かがおかしい
    // その tick にダッシュボードから黙って消えることはない。
    const loop3 = workflow.match(
      /# Loop 3: needs-human-ONLY PRs[\s\S]*?done < <\(jq -c '\.\[\]' \/tmp\/human\.json\)/,
    )?.[0];
    expect(loop3).toBeTruthy();
    expect(loop3.match(/echo "🐑 #\$\{PR\} \[/g)).toHaveLength(1);
    expect(loop3.match(/HUMAN_ROWS="\$\{HUMAN_ROWS\}/g)).toHaveLength(1);
    // R2-17: …and the append is POSITIONALLY outside the evaluation arms
    // (a bare occurrence count can't tell arm-level from loop-body level).
    // 日本語
    // R2-17: …しかも追記は評価分岐の「位置的に」外にある
    // （単純な出現回数では、分岐レベルとループ本体レベルを区別できない）。
    expect(loop3).toMatch(
      /\n {14}fi\n(?: {14}#[^\n]*\n)* {14}echo "🐑 #\$\{PR\} \[/,
    );
    // R8-15: the post-action routing — a successful release sets
    // ROUTE='awaiting' so the row lands in Awaiting human, and loop 3 both
    // defaults to awaiting and guards its append on ROUTE != none (a heal
    // drops the row entirely).
    // 日本語
    // R8-15: 操作後の振り分け — 解放に成功すると ROUTE='awaiting' となり行は
    // "Awaiting human" に入る。ループ 3 は既定で awaiting とし、ROUTE != none のときだけ
    // 追記する（heal が成功した場合は行ごと消える）。
    expect(workflow).toMatch(
      /ROUTE='awaiting'\n\s+NOTE="auto-released after \$\{PAUSE_D\}d paused"/,
    );
    expect(workflow).toMatch(
      /elif \[\[ "\$\{ROUTE\}" == 'awaiting' \]\]; then\n\s+HUMAN_ROWS=/,
    );
    expect(loop3).toContain("ROUTE='awaiting'");
    expect(loop3).toContain('[[ "${ROUTE}" != \'none\' ]]');
  });

  // 【補足】shepherd（消費側）と qwen-autofix.yml（生産側）の間で共有される
  // 「マーカー文字列・再開コマンド・停止見出し」が両ファイルで一致していることを、
  // 両方の YAML から抽出して突き合わせる。片方だけ変更されたときにここで失敗させる。
  it('pins the marker/headline contracts against qwen-autofix.yml — drift fails here, not in production', () => {
    // The resume-marker set, the trusted re-arm commands, and the terminal
    // headline formats are all PRODUCED by qwen-autofix.yml and CONSUMED by
    // the shepherd. Each side's own suite pins its own file; only a
    // cross-file assertion fails when one side moves without the other.
    // 日本語
    // 再開マーカーの集合、信頼できる re-arm コマンド、終端見出しの書式は、すべて qwen-autofix.yml が
    // 「生成」し、shepherd が「消費」する。各側のテストは自分のファイルだけをピン留めするので、
    // 片方だけが変わったときに失敗するのは、ファイルをまたぐアサーションだけである。
    const autofix = readFileSync('.github/workflows/qwen-autofix.yml', 'utf8');
    // 1. Resume markers: the scan's REARM_KEY (the write side's own idea of
    //    "management resumed") and the shepherd's RESUME_TS must name the
    //    same markers — compare the FULL sets, so a resume path added to
    //    only one file fails here, never as a wrongful auto-release (R2-10).
    // 日本語
    // 1. 再開マーカー: スキャン側の REARM_KEY（書き込み側が考える「管理再開」）と、shepherd の
    //    RESUME_TS は同じマーカーを指さなければならない — 集合「全体」を比較するので、片方の
    //    ファイルだけに再開経路を追加するとここで失敗し、誤った自動解放として本番で表面化しない（R2-10）。
    const rearmKey = autofix.match(
      /REARM_KEY="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)'/,
    )?.[1];
    expect(rearmKey).toBeTruthy();
    const resumeTs = workflow.match(
      /local resume refusal\n\s+resume="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' "\$\{ic\}"\)"/,
    )?.[1];
    expect(resumeTs).toBeTruthy();
    const markerSet = (p) =>
      new Set(
        [...p.matchAll(/contains\("(<!-- [^"]+ -->)"\)/g)].map((m) => m[1]),
      );
    expect(markerSet(rearmKey)).toEqual(markerSet(resumeTs));
    // R5-16: conflict_paused carries a THIRD copy of the resume-marker set
    // — compare its resume jq against the same resume set so a marker added
    // to only one side fails here too, never as a silent dispatch
    // suppression.
    // 日本語
    // R5-16: conflict_paused は再開マーカー集合の「3 つ目の」コピーを持つ — その resume の jq も
    // 同じ再開集合と比較するので、片側だけに追加されたマーカーもここで失敗し、黙った
    // ディスパッチ抑止にはならない。
    const conflictResumeJq = workflow.match(
      /resume="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' \/tmp\/cf-ic\.json\)"/,
    )?.[1];
    expect(conflictResumeJq).toBeTruthy();
    expect(markerSet(conflictResumeJq)).toEqual(markerSet(resumeTs));
    // 1b. The label constants the whole integration keys on (R2-11).
    // 1b. 連携全体のキーとなるラベル定数（R2-11）。
    expect(autofix).toContain("NEEDS_HUMAN_LABEL: 'autofix/needs-human'");
    expect(autofix).toContain("TAKEOVER_LABEL: 'autofix/takeover'");
    // 2. The re-arm commands the shepherd greps for are MIRRORED constants
    //    (R7-2): the shepherd env defines TAKEOVER_COMMAND/RETRY_COMMAND and
    //    passes them to the matcher via --arg, so they must equal the
    //    qwen-autofix.yml route constants exactly — a command-syntax edit on
    //    the autofix side desyncs here, not silently in production. The
    //    refusal-ack variants that supersede a refused command are exactly
    //    the ones the producer can emit.
    // 日本語
    // 2. shepherd が grep する re-arm コマンドは「ミラーされた」定数（R7-2）: shepherd の env が
    //    TAKEOVER_COMMAND/RETRY_COMMAND を定義し、--arg でマッチャーに渡すので、それらは
    //    qwen-autofix.yml の route 定数と完全に一致しなければならない — autofix 側でコマンド構文を
    //    変えると、本番で黙ってではなく、ここでずれが検出される。拒否されたコマンドを上書きする
    //    拒否 ack の種類は、生産側が出しうるものとちょうど一致する。
    expect(autofix).toContain("TAKEOVER_COMMAND: '@qwen-code /takeover'");
    expect(autofix).toContain("RETRY_COMMAND: '@qwen-code /retry'");
    expect(workflow).toContain("TAKEOVER_COMMAND: '@qwen-code /takeover'");
    expect(workflow).toContain("RETRY_COMMAND: '@qwen-code /retry'");
    // R8-6: the env constant is the ONLY literal command text in this file
    // — the auto-release summary interpolates TAKEOVER_COMMAND like every
    // ack body on the producer side, so a command-syntax rename can never
    // strand a hardcoded instruction.
    // 日本語
    // R8-6: env の定数が、このファイル（ワークフロー）唯一のコマンド文字列リテラル — 自動解放の要約は、
    // 生産側のすべての ack 本文と同様に TAKEOVER_COMMAND を埋め込むので、コマンド構文を
    // 改名してもハードコードされた手順書きが取り残されることはない。
    expect(workflow.match(/@qwen-code \/takeover/g)).toHaveLength(1);
    expect(workflow).toContain(
      'comment `%s` to re-engage with a fresh round window',
    );
    const cmdTs = workflow.match(
      /cands="\$\(jq -r --arg tc "\$\{TAKEOVER_COMMAND\}" --arg rc "\$\{RETRY_COMMAND\}" '([\s\S]*?)' "\$\{ic\}"\)"/,
    )?.[1];
    expect(cmdTs).toBeTruthy();
    // The matcher compares against the --arg'd constants, not hardcoded
    // literals — so it can never drift from the env constants above.
    // 日本語
    // マッチャーはハードコードされたリテラルではなく --arg で渡した定数と比較する —
    // したがって上の env 定数からずれることはない。
    expect(cmdTs).toContain('== $tc');
    expect(cmdTs).toContain('== $rc');
    const refusalTs = workflow.match(
      /refusal="\$\(jq -r --arg ab "\$\{AUTOFIX_BOT\}" '([\s\S]*?)' "\$\{ic\}"\)"/,
    )?.[1];
    expect(refusalTs).toBeTruthy();
    // Compare the refusal-variant SET against the producer's full ack
    // taxonomy (minus engaged/released) — a one-sided addition on either
    // side fails here (R2-10).
    // 日本語
    // 拒否の種類の「集合」を、生産側の ack 分類全体（engaged/released を除く）と比較する —
    // どちらか一方だけへの追加はここで失敗する（R2-10）。
    const producerAckVariants = new Set(
      [...autofix.matchAll(/<!-- takeover-ack ([a-z-]+) -->/g)].map(
        (m) => m[1],
      ),
    );
    // release-failed is a release-side outcome ack (posted only when the
    // release DELETE did NOT land), not a command-superseding refusal.
    // 日本語
    // release-failed は解放側の結果 ack（解放の DELETE が成功しなかったときだけ投稿）であり、
    // コマンドを上書きする拒否ではない。
    const producerRefusals = [...producerAckVariants].filter(
      (v) => v !== 'engaged' && v !== 'released' && v !== 'release-failed',
    );
    expect(producerRefusals.sort()).toEqual([
      'base-refused',
      'fork-refused',
      'skip-blocked',
    ]);
    const shepherdRefusals = (
      refusalTs.match(/takeover-ack \(([^)]+)\)/)?.[1] ?? ''
    )
      .split('|')
      .filter(Boolean)
      .sort();
    expect(shepherdRefusals).toEqual(producerRefusals.sort());
    // 3. Every TERMINAL headline the address leg can print matches the
    //    shepherd's REASON regex, and the transient setup-failure headline
    //    does not. Templates are extracted from the producer and exercised
    //    against the consumer's verbatim regex — a reworded headline on
    //    either side fails this test.
    // 日本語
    // 3. address 処理が出力しうるすべての終端見出しが shepherd の REASON 正規表現にマッチし、
    //    一時的なセットアップ失敗の見出しはマッチしない。テンプレートは生産側から抽出し、
    //    消費側の正規表現（一字一句そのまま）で試す — どちらかで見出しの文言が変われば失敗する。
    const reasonRe = workflow.match(
      /REASON="\$\(jq -r[\s\S]*?\| test\("([^"]+)"\)\)/,
    )?.[1];
    expect(reasonRe).toBeTruthy();
    const headlines = [...autofix.matchAll(/HEADLINE="(🤖 [^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(headlines.length).toBeGreaterThanOrEqual(5);
    const terminal = headlines.filter(
      (h) =>
        h.includes('stopped after') ||
        h.includes('stopped: this counting window') ||
        h.includes('could not start evaluation') ||
        h.includes('reached the round cap') ||
        h.includes('this was the last automatic attempt'),
    );
    // R4-S1: BOTH sets must be explicit and exhaustive. A headline in
    // neither list means the producer added wording nobody classified — and
    // if that wording is terminal, the dashboard reason silently degrades.
    // So unclassified must be EMPTY, not "asserted false": require every
    // producer headline to be named terminal or transient here.
    // 日本語
    // R4-S1: 「両方の」集合は明示的かつ網羅的でなければならない。どちらのリストにもない見出しは、
    // 生産側が誰も分類していない文言を追加したことを意味し、それが終端の文言なら、
    // ダッシュボードの理由表示は黙って劣化する。したがって「未分類」は「false と断言」ではなく
    // 「空」でなければならない: 生産側のすべての見出しを、ここで終端か一時的かのどちらかに名指しする。
    const transient = headlines.filter(
      (h) =>
        h.includes('a setup step failed') ||
        h.includes('will retry on the next scan') ||
        h.includes('Could not produce a passing fix for this feedback') ||
        h.includes('deferred this item to a human under instruction') ||
        h.includes('wrote a handoff but left a dirty workspace') ||
        h.includes('wrote a handoff but the round HAS a commit') ||
        // #10110: the report step held its stale-base update-branch because
        // a review-pr was in flight; the loop retries next scan, so the
        // shepherd must read it as a transient stop, never a terminal one.
        // 日本語
        // #10110: report ステップは review-pr が実行中だったため古いベースの update-branch を保留した。
        // ループは次のスキャンで再試行するので、shepherd はこれを終端ではなく一時的な停止として読まなければならない。
        h.includes('deferred a stale-base refresh'),
    );
    const unclassified = headlines.filter(
      (h) => !terminal.includes(h) && !transient.includes(h),
    );
    expect(terminal.length).toBe(5);
    expect(transient).toHaveLength(8);
    expect(unclassified).toEqual([]);
    const matches = (h) =>
      execFileSync('jq', ['-rn', '--arg', 'b', h, `$b | test("${reasonRe}")`], {
        encoding: 'utf8',
      }).trim();
    for (const h of terminal) expect(matches(h)).toBe('true');
    for (const h of transient) expect(matches(h)).toBe('false');
  });

  // 【補足】busy rail が頼る `review-address (<pr>, …)` というジョブ表示名が、qwen-autofix.yml の
  // ジョブ定義から必ず生成されることを確認する（name: なし、マトリックス 1 次元、pr が先頭）。
  it('pins the review-address job-name contract against qwen-autofix.yml — the busy rail’s input (R2-7)', () => {
    // The rail matches GitHub's generated matrix display name
    // `review-address (<pr>, …)`. The contract is exactly: no job-level
    // `name:` (it would replace the generated name), exactly one matrix
    // dimension (a second would append values), and `pr` FIRST in the
    // targets object (the rail's capture is prefix-anchored). A drift on the
    // producer side fails HERE, not silently in production — there the
    // rail's gh run view SUCCEEDS on a renamed job and captures nothing,
    // which reads as "nothing live": fail-OPEN onto a close under a working
    // agent.
    // 日本語
    // rail は GitHub が生成するマトリックスの表示名 `review-address (<pr>, …)` にマッチする。
    // 契約は厳密に次の通り: ジョブレベルの `name:` がない（あると生成名を置き換える）、
    // マトリックスの次元がちょうど 1 つ（2 つ目があると値が追加される）、ターゲットオブジェクトで
    // `pr` が「先頭」（rail のキャプチャは前方一致アンカー）。生産側のずれはここで失敗する —
    // 本番では、rail の gh run view が改名されたジョブに対して「成功」し何もキャプチャせず、
    // それが「何も動いていない」と読まれる: 作業中のエージェントがいるのにクローズへ
    // fail-OPEN してしまう。
    const autofixDoc = parse(
      readFileSync('.github/workflows/qwen-autofix.yml', 'utf8'),
    );
    const addressJob = autofixDoc.jobs['review-address'];
    expect(addressJob).toBeTruthy();
    expect(addressJob.name).toBeUndefined();
    expect(Object.keys(addressJob.strategy.matrix)).toEqual(['target']);
    expect(autofixTargetsKeys[0]).toBe('pr');
  });

  // 【補足】レビュー第 2 ラウンド以降で「この行を壊してもテストが通ってしまう」と
  // ミューテーションテストで判明した穴を、1 つずつピン留め／リプレイして塞ぐ雑多な検証の集まり。
  // 各コメントの R 番号が対応する指摘を示す。
  it('pins the previously mutation-tested gaps from review round 2', () => {
    // R2-7: days_since() is behaviorally replayed (the /86400 → /3600
    // mutation must fail) — the shared module-scope GNU date shim applies.
    // 日本語
    // R2-7: days_since() を振る舞いとしてリプレイする（/86400 → /3600 の改変は失敗しなければならない）—
    // モジュールスコープの共有 GNU date シムを使う。
    const daysSince = workflow.match(/days_since\(\) \{[\s\S]*?\n {10}\}/)?.[0];
    expect(daysSince).toBeTruthy();
    const runDays = (now, ts) =>
      execFileSync(
        'bash',
        [
          '-c',
          `${gnuDateShim}\n${daysSince.replace(/\n {10}/g, '\n')}\ndays_since "\${TS}"`,
        ],
        {
          env: { ...process.env, NOW_EPOCH: String(now), TS: ts },
          encoding: 'utf8',
        },
      ).trim();
    const NOW = Date.parse('2026-08-10T00:00:00Z') / 1000;
    expect(runDays(NOW, '2026-08-07T01:00:00Z')).toBe('2');
    expect(runDays(NOW, '2026-08-06T23:00:00Z')).toBe('3');
    // R2-8: the 🛑 prefix must reach the bot-fleet row, not just exist.
    // R2-8: 🛑 の接頭辞は、存在するだけでなくボットフリートの行に届かなければならない。
    expect(workflow).toContain('${NH_PREFIX}${STATUS_NOTE} | ${ACTION_NOTE} |');
    // R2-18: the prefix condition's truth mapping — replay verbatim.
    // R2-18: 接頭辞の条件の真偽対応 — 一字一句そのままリプレイする。
    const nhCond = workflow.match(
      /if \[\[ "\$\(jq -r --arg l "\$\{NEEDS_HUMAN_LABEL\}" '([^']*)' <<< "\$\{ROW\}"\)" == "true" \]\]/,
    )?.[1];
    expect(nhCond).toBeTruthy();
    const nhRun = (labels) =>
      execFileSync('jq', ['-r', '--arg', 'l', 'autofix/needs-human', nhCond], {
        encoding: 'utf8',
        input: JSON.stringify({ labels }),
      }).trim();
    expect(nhRun([{ name: 'autofix/needs-human' }])).toBe('true');
    expect(nhRun([])).toBe('false');
    // R2-9: loop 1's deferral and its HM_OK=false fallback are pinned.
    // R2-9: ループ 1 の延期と、その HM_OK=false のフォールバックをピン留めする。
    const loop1 = workflow.match(
      /# Loop 1: managed takeover PRs[\s\S]*?done < <\(jq -c '\.\[\]' \/tmp\/takeover\.json\)/,
    )?.[0];
    expect(loop1).toBeTruthy();
    expect(loop1).toContain('continue # loop 2 renders this paused PR');
    expect(loop1).toContain(
      'pause evaluation unavailable this tick (truncated or unreadable paused enumeration)',
    );
    // R2-16: the needs-human skip filter is byte-identical to the pinned
    // takeover filter (an inverted population ships red, not green). The
    // [^']+ capture cannot span across call sites (the lazy [\s\S]*? form
    // silently would).
    // 日本語
    // R2-16: needs-human の skip フィルタは、ピン留め済みの takeover フィルタとバイト単位で同一
    // （集団が反転していれば緑ではなく赤で出荷される）。[^']+ のキャプチャは呼び出し箇所をまたげない
    // （遅延マッチの [\s\S]*? 形式だと黙ってまたいでしまう）。
    const humanFilter = workflow.match(
      /jq --arg skip "\$\{SKIP_LABEL\}" \\\n\s+'([^']+)' \\\n\s+\/tmp\/human-raw\.json/,
    )?.[1];
    expect(humanFilter).toBeTruthy();
    const takeoverFilterP = workflow.match(
      /jq --arg skip "\$\{SKIP_LABEL\}" \\\n\s+'([^']+)' \\\n\s+\/tmp\/takeover-raw\.json/,
    )?.[1];
    expect(humanFilter).toBe(takeoverFilterP);
    // R2-24/R2-28: the needs-human enumeration (the awaiting DISPLAY
    // population) carries the stale-first sort and the labels payload.
    // 日本語
    // R2-24/R2-28: needs-human の列挙（awaiting の「表示」用集団）は、古い順ソートと labels ペイロードを持つ。
    const humanEnum = workflow.match(
      /--label "\$\{NEEDS_HUMAN_LABEL\}"[\s\S]*?\/tmp\/human-raw\.json/,
    )?.[0];
    expect(humanEnum).toBeTruthy();
    expect(humanEnum).toContain("--search 'sort:updated-asc'");
    expect(humanEnum).toContain(
      '--json number,author,updatedAt,mergeable,labels',
    );
    // R8-12: the release lever's OWN paused enumeration (R5-7) is pinned on
    // the same axes as its siblings: the skip filter, the stale-first sort,
    // the labels payload, the saturation warning, and loop 2's feed + gate.
    // 日本語
    // R8-12: 解放レバー「自前の」停止中 PR の列挙（R5-7）も、兄弟と同じ観点でピン留めする:
    // skip フィルタ、古い順ソート、labels ペイロード、飽和警告、そしてループ 2 への入力とゲート。
    const pausedEnum = workflow.match(
      /--label "\$\{TAKEOVER_LABEL\}" --label "\$\{NEEDS_HUMAN_LABEL\}"[\s\S]*?\/tmp\/paused-raw\.json/,
    )?.[0];
    expect(pausedEnum).toBeTruthy();
    expect(pausedEnum).toContain("--search 'sort:updated-asc'");
    expect(pausedEnum).toContain(
      '--json number,author,updatedAt,mergeable,labels',
    );
    expect(workflow).toContain(
      'paused-takeover pool at the 100-PR enumeration limit',
    );
    const pausedFilter = workflow.match(
      /jq --arg skip "\$\{SKIP_LABEL\}" \\\n\s+'([^']+)' \\\n\s+\/tmp\/paused-raw\.json/,
    )?.[1];
    expect(pausedFilter).toBe(takeoverFilterP);
    expect(workflow).toMatch(
      /if \[\[ "\$\{PAUSED_OK\}" == "true" \]\]; then\n\s+while IFS= read -r ROW; do[\s\S]*?done < <\(jq -c '\.\[\]' \/tmp\/paused\.json\)/,
    );
    // R2-22: neither enumeration failure may terminate the tick — any
    // spelling of exit — because the dashboard write carries the liveness
    // watermark.
    // 日本語
    // R2-22: どちらの列挙失敗も tick を終了させてはならない — exit のどんな書き方でも —
    // ダッシュボードの書き込みが liveness の watermark を運ぶため。
    expect(workflow).not.toMatch(
      /takeover enumeration failed[\s\S]{0,400}exit( 0| 1)?\b/,
    );
    expect(workflow).not.toMatch(
      /needs-human enumeration failed[\s\S]{0,400}exit( 0| 1)?\b/,
    );
    // R2-29: both loop-2 evidence fetches paginate (paused PRs are the
    // high-comment population — page 1 alone misses the newest notice).
    // R4-28: pin the page-MERGE program too — GitHub returns comments
    // oldest-first, so `.[0] // []` would anchor TERM_TS to a stale page-1
    // cycle while the current cycle's re-arm marker sits on page 2.
    // R8-16: the events fetch exists TWICE — loop 3's heal read shares the
    // shape; pin both occurrences, and pin loop 3's site INSIDE its own
    // extraction so dropping --paginate only there (loop 3's population is
    // the long-lived one that outgrows a page first) fails.
    // 日本語
    // R2-29: ループ 2 の証拠取得は両方ともページングする（停止中 PR はコメントの多い集団で、
    // 1 ページ目だけでは最新の通知を取りこぼす）。
    // R4-28: ページを「マージする」プログラムもピン留めする — GitHub はコメントを古い順に返すので、
    // `.[0] // []` では TERM_TS が古い 1 ページ目のサイクルにアンカーされ、現在のサイクルの
    // re-arm マーカーは 2 ページ目にある、ということになる。
    // R8-16: イベント取得は「2 か所」ある — ループ 3 の heal 用読み取りも同じ形をしている。
    // 両方の出現をピン留めし、ループ 3 の箇所はそれ自身の抽出範囲の「中で」ピン留めするので、
    // そこだけ --paginate を落としても失敗する（ループ 3 の集団は長期にわたるので、最初にページを超える）。
    expect(
      workflow.match(
        /issues\/\$\{PR\}\/events" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ev\.json/g,
      ),
    ).toHaveLength(2);
    expect(workflow).toMatch(
      /issues\/\$\{PR\}\/comments" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ic\.json/,
    );
    const loop3Pag = workflow.match(
      /# Loop 3: needs-human-ONLY PRs[\s\S]*?done < <\(jq -c '\.\[\]' \/tmp\/human\.json\)/,
    )?.[0];
    expect(loop3Pag).toBeTruthy();
    expect(loop3Pag).toMatch(
      /issues\/\$\{PR\}\/events" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ev\.json/,
    );
    // R2-3: a re-arm landing BETWEEN the summary post and the DELETE is
    // caught by a final evidence re-fetch immediately before the removal —
    // the re-arm's label re-apply is a no-op while the label still rides
    // the PR, so no live label read can catch it. Pin the shape and the
    // veto's ordering ahead of the DELETE.
    // 日本語
    // R2-3: 要約投稿と DELETE の「間」に入った re-arm は、削除直前の最終的な証拠の再取得で捕まえる —
    // ラベルがまだ PR に付いている間、re-arm によるラベル再付与は何も変えない（no-op）ので、
    // live なラベル読み取りでは捕まえられない。その形と、DELETE より前に拒否が来る順序をピン留めする。
    expect(workflow).toMatch(
      /issues\/\$\{PR\}\/comments" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ic3\.json[\s\S]{0,200}issues\/\$\{PR\}\/events" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ev3\.json/,
    );
    expect(workflow).toContain(
      're-arm landed during the release — takeover kept',
    );
    // R6-8: the pre-write re-fetches paginate too — a page-1-only re-check
    // reads the OLDEST comments and would miss a just-landed re-arm marker
    // on exactly the high-comment paused population. R6-14: and the
    // re-check's fail-closed arm, its veto comparison, and the cancellation
    // NOTE are pinned (both re-check sites share the fail-closed wording).
    // 日本語
    // R6-8: 書き込み前の再取得もページングする — 1 ページ目だけの再確認は「最も古い」コメントを読み、
    // まさにコメントの多い停止中集団で、届いたばかりの re-arm マーカーを見逃してしまう。
    // R6-14: 再確認の fail closed 分岐、その拒否の比較、取りやめの NOTE もピン留めする
    // （2 か所の再確認箇所は同じ fail closed の文言を共有する）。
    expect(workflow).toMatch(
      /issues\/\$\{PR\}\/comments" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ic2\.json/,
    );
    expect(workflow).toMatch(
      /issues\/\$\{PR\}\/events" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/tk-ev2\.json/,
    );
    expect(
      workflow.match(
        /evidence re-check unreadable — release deferred \(fail closed\)/g,
      ),
    ).toHaveLength(2);
    expect(workflow).toContain(
      'resume evidence appeared during evaluation — release cancelled',
    );
    expect(
      workflow.match(
        /\[\[ -n "\$\{RESUME_NOW\}" && ! "\$\{TERM_TS\}" > "\$\{RESUME_NOW\}" \]\]/g,
      ),
    ).toHaveLength(2);
    expect(workflow).toMatch(
      /re-arm landed during the release — takeover kept'[\s\S]{0,400}auto-release takeover \(paused/,
    );
    // R2-19: the release scope check requires BOTH labels — the --arg
    // bindings are the load-bearing part. R3-12: the pin runs through the
    // comparison operator, so a polarity flip (`!=` → `==`) of the scope
    // guard fails instead of silently releasing label-changed PRs.
    // 日本語
    // R2-19: 解放のスコープ確認は「両方の」ラベルを要求する — --arg の束縛が肝心な部分。
    // R3-12: ピン留めは比較演算子まで含むので、スコープガードの極性反転（`!=` → `==`）は
    // ラベルが変わった PR を黙って解放するのではなく、テスト失敗になる。
    expect(workflow).toContain(
      'jq -r --arg a "${TAKEOVER_LABEL}" --arg b "${NEEDS_HUMAN_LABEL}" \'([.labels[]?.name] | index($a) != null) and ([.labels[]?.name] | index($b) != null)\' <<< "${LIVE_LABELS_JSON}")" != "true" ]]; then',
    );
    // R2-20: live_skip exports the payload the scope check rides.
    // R2-20: live_skip は、スコープ確認が使うペイロードをエクスポートする。
    expect(workflow).toContain(
      'LIVE_LABELS_JSON="$(gh pr view "${pr}" --repo "${REPO}" --json labels,state,headRefOid',
    );
    // R2-12/R5-9: the labeled-event merge lives in compute_resume_ts with a
    // tie-safe comparison — an event at-or-newer than other evidence wins.
    // 日本語
    // R2-12/R5-9: labeled イベントのマージは compute_resume_ts の中にあり、同着に安全な比較を使う —
    // 他の証拠と同時刻以降のイベントが勝つ。
    expect(workflow).toMatch(
      /if \[\[ -n "\$\{evt\}" && ! "\$\{resume\}" > "\$\{evt\}" \]\]; then\n\s+resume="\$\{evt\}"/,
    );
    // R2-21/R8-5: the resume evidence is computed only at RELEASE time —
    // the pre-summary recompute (R5-6) and the pre-DELETE re-check (R2-3)
    // — in the global-return form (a `$(...)` subshell would drop
    // PERM_READ_FAILED, making the R5-4 defer dead code). The old
    // loop-entry call left a dead RESUME_TS store and spent discarded
    // permission reads every tick; it must not return.
    // 日本語
    // R2-21/R8-5: 再開の証拠は「解放時」にだけ計算される — 要約前の再計算（R5-6）と DELETE 前の
    // 再確認（R2-3）— グローバル変数で返す形式で（`$(...)` のサブシェルだと PERM_READ_FAILED が
    // 失われ、R5-4 の延期がデッドコードになる）。以前のループ入口での呼び出しは、使われない
    // RESUME_TS を保存し、毎 tick 捨てられる権限読み取りを消費していた。それを復活させてはならない。
    // 【補足】bash の $(...) はサブシェル（子プロセス）で実行されるため、その中で設定した変数は
    // 呼び出し元に戻らない。そのため関数は結果をグローバル変数（RESUME_OUT 等）に書く。
    expect(workflow).toContain(
      'compute_resume_ts /tmp/tk-ic2.json /tmp/tk-ev2.json; RESUME_NOW="${RESUME_OUT}"',
    );
    expect(workflow).not.toContain('$(compute_resume_ts');
    expect(workflow).not.toContain('RESUME_TS=');
    // R8-1: the re-armed cleanup branch PRECEDES the empty-TERM_TS
    // deferral, so a lost cap notice cannot make it unreachable.
    // 日本語
    // R8-1: re-armed の掃除分岐は、空の TERM_TS による延期より「前」にあるので、
    // 上限通知が失われても到達不能にならない。
    expect(workflow).toMatch(
      /STATE='managed \(re-armed\)'[\s\S]*?elif \[\[ -z "\$\{TERM_TS\}" \]\]; then/,
    );
    // R5-4: a failed permission read defers the release (fail closed),
    // pinned at BOTH release-time evaluation points (the pre-summary veto
    // and the pre-DELETE R2-3 re-check).
    // 日本語
    // R5-4: 権限の読み取り失敗は解放を延期する（fail closed）。解放時の評価箇所「両方」
    // （要約前の拒否と DELETE 前の R2-3 再確認）でピン留めする。
    expect(
      workflow.match(/command-permission read failed — release deferred/g)
        ?.length,
    ).toBe(2);
    // R9-5: the cleanups budget counts ATTEMPTS like the release budget —
    // incremented BEFORE the act() call in both arms, so a DELETE outage
    // trips the cap instead of leaving it at 0 while every candidate burns
    // a live read plus a failing DELETE each tick.
    // 日本語
    // R9-5: 掃除の予算も解放の予算と同様に「試行」を数える — 両分岐で act() 呼び出しの「前」に
    // 加算するので、DELETE 障害で上限に達する。そうしないと 0 のままとなり、毎 tick すべての
    // 候補が live 読み取りと失敗する DELETE を消費し続ける。
    expect(workflow).toMatch(
      /CLEANUPS=\$\(\( CLEANUPS \+ 1 \)\)\n\s+if act "#\$\{PR\}: clear stale \$\{NEEDS_HUMAN_LABEL\} \(re-armed\)/,
    );
    expect(workflow).toMatch(
      /CLEANUPS=\$\(\( CLEANUPS \+ 1 \)\)\n\s+if act "#\$\{PR\}: clear stale \$\{NEEDS_HUMAN_LABEL\} \(manual release/,
    );
    // R2-23: both shepherd DELETEs are URI-encoded (the encoded path is the
    // addressable route).
    // 日本語
    // R2-23: shepherd の DELETE は 2 つとも URI エンコードされる（ラベル名の / をエンコードしたパスが
    // アクセス可能なルートとなる）。
    expect(workflow).toMatch(
      /auto-release takeover \(paused \$\{PAUSE_D\}d\)" \\\n\s+gh api -X DELETE "repos\/\$\{REPO\}\/issues\/\$\{PR\}\/labels\/\$\(jq -rn --arg l "\$\{TAKEOVER_LABEL\}" '\$l\|@uri'\)"/,
    );
    // R3-2: the takeover-enum error row must NOT claim "no release
    // evaluation ran" — the lever is fed by the paused enumeration.
    // 日本語
    // R3-2: takeover 列挙のエラー行は「解放評価は実行されなかった」と主張してはならない —
    // このレバーは停止中 PR の列挙から供給されるため。
    expect(workflow).toContain(
      'paused rows below still evaluated (paused pool fed)',
    );
    expect(workflow).not.toContain('fail closed — no release evaluation ran');
    // R3-8: the conflict-dispatch lever refuses a paused (needs-human) PR
    // instead of spending a dispatch slot the scan would refuse. R4-C1: the
    // check reads the LIVE label payload (after live_skip), not the
    // tick-start snapshot — a needs-human applied after enumeration is
    // still caught.
    // 日本語
    // R3-8: 衝突ディスパッチのレバーは停止中（needs-human）の PR を拒否する。スキャンが拒否する
    // ディスパッチ枠を無駄遣いしないため。R4-C1: チェックは tick 開始時のスナップショットではなく、
    // （live_skip 後の）live なラベルのペイロードを読む — 列挙後に付与された needs-human も捕まえる。
    expect(workflow).toContain(
      'paused (needs-human) — conflict stays unhandled until re-arm',
    );
    expect(workflow).toMatch(
      /elif \[\[ "\$\(jq -r --arg l "\$\{NEEDS_HUMAN_LABEL\}" '\[\.labels\[\]\?\.name\] \| index\(\$l\) != null' <<< "\$\{LIVE_LABELS_JSON\}"\)" == "true" \]\] && conflict_paused "\$\{PR\}"; then\n\s+#[\s\S]*?conflict stays unhandled until re-arm/,
    );
    // R4-6: the marker-truth helper exists and fails closed (an unreadable
    // comment history suppresses the dispatch, not wastes it).
    // 日本語
    // R4-6: マーカーの真偽を返すヘルパーが存在し、fail closed になる
    // （コメント履歴が読めなければ、ディスパッチを無駄にせず抑止する）。
    expect(workflow).toContain('conflict_paused() {');
    expect(workflow).toMatch(
      /conflict_paused\(\) \{[\s\S]*?return 0[\s\S]*?return 1[\s\S]*?return 0/,
    );
    // R5-14: replay conflict_paused's decision condition (a structural pin
    // alone lets `-n term &&` drop and every label-without-notice PR read as
    // "armed"). The helper reads /tmp/cf-ic.json via gh, so stub gh to write
    // it and run the extracted function verbatim.
    // 日本語
    // R5-14: conflict_paused の判定条件をリプレイする（構造だけのピン留めだと `-n term &&` が
    // 落ちても通り、通知なしでラベルだけ付いた PR がすべて "armed" と読まれてしまう）。
    // ヘルパーは gh 経由で /tmp/cf-ic.json を読むので、gh をスタブしてそれを書かせ、
    // 抽出した関数をそのまま実行する。
    const conflictFn = workflow.match(
      /(conflict_paused\(\) \{[\s\S]*?\n {10}\})/,
    )?.[1];
    expect(conflictFn).toBeTruthy();
    const conflictPaused = ({ comments, failRead = false }) => {
      const dir = mkdtempSync(join(tmpdir(), 'conflict-'));
      try {
        // gh api --paginate emits the paginated array to stdout; the helper
        // itself pipes it through `jq -s 'add // []'`.
        // 日本語
        // gh api --paginate はページングした配列を標準出力に出す。ヘルパー自身がそれを
        // `jq -s 'add // []'` に通す。
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/usr/bin/env bash',
            'if [[ "$1" == "api" ]]; then',
            `  if [[ "${failRead}" == "true" ]]; then echo "HTTP 502" >&2; exit 1; fi`,
            `  printf '%s' '${JSON.stringify(comments).replace(/'/g, `'\\''`)}'`,
            'fi',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        // R10-2: same isolation as the compute_resume_ts replay — the
        // verbatim function writes /tmp/cf-ic.json, a path shared with
        // every concurrent run on the machine.
        // 日本語
        // R10-2: compute_resume_ts のリプレイと同じ分離 — 抽出した関数は /tmp/cf-ic.json に書き込むが、
        // そのパスはマシン上で並行するすべての実行と共有されている。
        const replayFn = conflictFn
          .replace(/\n {10}/g, '\n')
          .replaceAll('/tmp/cf-ic.json', join(dir, 'cf-ic.json'));
        expect(replayFn).not.toContain('/tmp/cf-ic.json');
        const res = spawnSync(
          'bash',
          [
            '-c',
            `${replayFn}\nif conflict_paused 7354; then echo PAUSED; else echo ARMED; fi`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
            },
            encoding: 'utf8',
          },
        );
        return res.stdout.trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const bot = (ts, body) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at: ts,
      body,
    });
    // No cap notice + old engage ack → paused (fail closed, R5-3).
    // 上限通知なし + 古い engage ack → paused（fail closed, R5-3）。
    expect(
      conflictPaused({
        comments: [
          bot('2026-08-01T00:00:00Z', '🤝 … <!-- takeover-ack engaged -->'),
        ],
      }),
    ).toBe('PAUSED');
    // Re-arm newer than the cap notice → armed.
    // 上限通知より新しい re-arm → armed。
    expect(
      conflictPaused({
        comments: [
          bot('2026-08-01T00:00:00Z', '⏸️ … <!-- takeover-cap-reached -->'),
          bot('2026-08-02T00:00:00Z', '🔄 … <!-- autofix-rearm -->'),
        ],
      }),
    ).toBe('ARMED');
    // Cap notice newer than the re-arm → paused.
    // re-arm より新しい上限通知 → paused。
    expect(
      conflictPaused({
        comments: [
          bot('2026-08-02T00:00:00Z', '🔄 … <!-- autofix-rearm -->'),
          bot('2026-08-03T00:00:00Z', '⏸️ … <!-- takeover-cap-reached -->'),
        ],
      }),
    ).toBe('PAUSED');
    // Unreadable comments → paused (fail closed).
    // コメントが読めない → paused（fail closed）。
    expect(conflictPaused({ comments: [], failRead: true })).toBe('PAUSED');
    // R4-9: loop 1 defers a paused PR to loop 2 ONLY when it is actually in
    // the paused enumeration (membership), so a truncated PR still renders.
    // 日本語
    // R4-9: ループ 1 は、停止中 PR を実際に停止中の列挙に「含まれる」ときだけループ 2 に委ねる
    // （メンバーシップ判定）ので、切り捨てられた PR もちゃんと描画される。
    expect(workflow).toContain(
      'HUMAN_IDS=",$(jq -r \'[.[].number | tostring] | join(",")\' /tmp/paused.json),"',
    );
    expect(workflow).toContain('if [[ "${HUMAN_IDS}" == *",${PR},"* ]]; then');
    // R9-1/R9-13: loop 3 renders a both-label PR only when BOTH other
    // owners are blind — not a paused member AND the takeover enumeration
    // failed — so a paused-enum outage never duplicates the row and a
    // takeover-enum outage never drops it.
    // 日本語
    // R9-1/R9-13: ループ 3 が両ラベル付き PR を描画するのは、他の担当が両方とも見えない場合だけ —
    // 停止中 PR の列挙に含まれず「かつ」takeover の列挙が失敗した — ので、停止中列挙の障害で
    // 行が重複することも、takeover 列挙の障害で行が消えることもない。
    expect(workflow).toContain(
      '[[ "${HUMAN_IDS}" == *",${PR},"* || "${TK_OK}" == "true" ]] && continue',
    );
    // R4-10: loop 1's row escapes STATE (the ci-red detailsUrl) as well as
    // NOTE — a `|` or `\c` in the URL must not break the printf '%b' table.
    // 日本語
    // R4-10: ループ 1 の行は NOTE だけでなく STATE（ci-red の detailsUrl）もエスケープする —
    // URL 内の `|` や `\c` が printf '%b' の表を壊してはならない。
    expect(workflow).toContain('SAFE_STATE="${STATE//\\\\/\\\\\\\\}"');
    expect(workflow).toContain('${SAFE_STATE//|/\\\\|}');
    // R4-13: the takeover-enum error row is finalized AFTER the paused
    // result and branches on PAUSED_OK — it must not claim evaluation
    // proceeds when the paused feed also failed.
    // 日本語
    // R4-13: takeover 列挙のエラー行は停止中の結果の「後」で確定し、PAUSED_OK で分岐する —
    // 停止中の入力も失敗したときに「評価は進む」と主張してはならない。
    expect(workflow).toContain(
      'paused rows NOT evaluated — paused enumeration also failed',
    );
    // R4-14: a command comment counts only after a write/maintain/admin
    // permission read on its author.
    // 日本語
    // R4-14: コマンドコメントは、投稿者の write/maintain/admin 権限を読み取れた後でだけ数える。
    expect(workflow).toContain(
      'gh api "repos/${REPO}/collaborators/${cauthor}/permission"',
    );
    expect(workflow).toMatch(
      /cperm}" == 'write' \|\| "\$\{cperm\}" == 'maintain' \|\| "\$\{cperm\}" == 'admin'/,
    );
    // R1-10: the CI-status classifiers are shared helpers, and NEITHER loop
    // inlines its own copy of the jq (a check-naming change must land once).
    // 日本語
    // R1-10: CI ステータスの分類器は共有ヘルパーで、どちらのループも jq の独自コピーを
    // インライン化しない（チェック名の変更は 1 か所で済むべき）。
    expect(workflow).toContain('pending_checks() {');
    expect(workflow).toContain('failed_test_url() {');
    expect(
      workflow.match(/PENDING="\$\(pending_checks "\$\{ROW\}"\)/g),
    ).toHaveLength(2);
    expect(
      workflow.match(/FAILED_TEST_URL="\$\(failed_test_url "\$\{ROW\}"\)/g),
    ).toHaveLength(2);
    expect(workflow).not.toContain(
      'IN("QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"))] | length\' <<< "${ROW}"',
    );
    // R4-11: the two classifiers are replayed behaviorally (a polarity or
    // arithmetic mutation of the jq body must fail, not ship green).
    // 日本語
    // R4-11: 2 つの分類器を振る舞いとしてリプレイする（jq 本体の極性や算術の改変は、
    // 緑で出荷されるのではなく失敗しなければならない）。
    const pendingJq = workflow.match(
      /pending_checks\(\) \{\n\s+jq -r '([^']+)'/,
    )?.[1];
    const failedJq = workflow.match(
      /failed_test_url\(\) \{\n\s+jq -r '([^']+)'/,
    )?.[1];
    expect(pendingJq).toBeTruthy();
    expect(failedJq).toBeTruthy();
    const runClassifier = (prog, rollup) =>
      execFileSync('jq', ['-r', prog], {
        encoding: 'utf8',
        input: JSON.stringify({ statusCheckRollup: rollup }),
      }).trim();
    expect(runClassifier(pendingJq, [])).toBe('0');
    expect(
      runClassifier(pendingJq, [
        { status: 'QUEUED' },
        { status: 'IN_PROGRESS' },
        { status: 'COMPLETED' },
      ]),
    ).toBe('2');
    expect(
      runClassifier(failedJq, [
        { conclusion: 'FAILURE', name: 'Test (x)', detailsUrl: 'u1' },
      ]),
    ).toBe('u1');
    expect(
      runClassifier(failedJq, [
        { conclusion: 'SUCCESS', name: 'Test (x)', detailsUrl: 'u1' },
      ]),
    ).toBe('');
    expect(
      runClassifier(failedJq, [
        { conclusion: 'FAILURE', name: 'Lint', detailsUrl: 'u1' },
      ]),
    ).toBe('');
  });

  // 【補足】no-op（マージしても main に何の変化もない）PR を閉じるレバーの静的な契約を検証する。
  // 流れ: (1) GitHub のテストマージのツリーが main と同じかを GraphQL 1 回で調べる、
  // (2) まず head SHA 付きの通知コメントを投稿、(3) 後の tick で通知が十分古く、head が
  // 変わっておらず、処理中のランもなければ PR を閉じる。各段階の順序とガードをピン留めする。
  it('closes a proven no-op in two steps, on the conflict lever’s rails', () => {
    // The lever exists, is capped, timed, and documented in the header list.
    // レバーが存在し、上限があり、時間制御され、ヘッダーの一覧に記載されている。
    expect(workflow).toContain("MAX_NOOP_CLOSES_PER_TICK: '3'");
    expect(workflow).toContain("NOOP_NOTICE_GRACE_SEC: '600'");
    expect(workflow).toContain("NOOP_NOTICE_MAX_AGE_SEC: '86400'");
    expect(workflow).toContain('• no-op merge      → close it.');
    // The probe reads GitHub's OWN test merge (one GraphQL call, no
    // checkout) and compares its tree with its BASE parent's tree —
    // parents.nodes[0] is the base side of a test merge, and its oid names
    // the main the verdict is against. nodes[1] is the HEAD side: it must
    // equal the fleet snapshot's head, or the test merge was built from an
    // older head and its equal tree would be a verdict for a head the notice
    // does not name (R2-1 — structural, not an observation about GitHub's
    // rebuild timing). The same read says whether the PR was
    // ever closed, which is what the at-most-once guard stands on.
    // 日本語
    // プローブは GitHub「自身の」テストマージを読み（GraphQL 呼び出し 1 回、checkout なし）、
    // そのツリーを BASE 側の親のツリーと比較する — parents.nodes[0] はテストマージのベース側で、
    // その oid は判定の対象となる main を示す。nodes[1] は HEAD 側: これはフリートの
    // スナップショットの head と一致しなければならない。一致しなければテストマージは古い head から
    // 作られており、ツリーが同じでも、通知に書かれていない head に対する判定になってしまう
    // （R2-1 — GitHub の再構築タイミングに関する観察ではなく、構造的な理由）。同じ読み取りで、
    // PR が過去にクローズされたことがあるかも分かり、「最大 1 回」ガードはそれに基づく。
    expect(workflow).toContain('potentialMergeCommit {');
    // …and the head the verdict is FOR: both the live headRefOid AND the
    // head-side parent of the test merge it was built from.
    // 日本語
    // …そして判定の「対象」となる head: live な headRefOid と、テストマージの作成元である
    // head 側の親の両方。
    expect(workflow).toMatch(
      /pullRequest\(number: \$pr\) \{\n\s+headRefOid\n\s+potentialMergeCommit \{/,
    );
    expect(workflow).toContain('elif $p.headRefOid != $head then "head-moved"');
    expect(workflow).toContain(
      'elif ($p.potentialMergeCommit.parents.nodes[1].oid // "") != $head then "head-moved"',
    );
    expect(workflow).toContain(
      'parents(first: 2) { nodes { oid tree { oid } } }',
    );
    // filteredCount, NOT totalCount: totalCount ignores itemTypes and counts
    // the whole timeline, which would read every PR as "closed before" and
    // switch the lever off for the entire fleet.
    // 日本語
    // totalCount ではなく filteredCount: totalCount は itemTypes を無視してタイムライン全体を数えるので、
    // すべての PR が「以前クローズされた」と読まれ、フリート全体でレバーが無効になってしまう。
    expect(workflow).toMatch(
      /timelineItems\(itemTypes: \[CLOSED_EVENT\], last: 1\) \{\n\s+filteredCount\n\s+\}/,
    );
    expect(workflow).toContain(
      '($p.timelineItems.filteredCount | type) != "number"',
    );
    expect(workflow).toContain(
      '-f owner="${REPO%/*}" -f name="${REPO#*/}" -F pr="${pr}"',
    );
    // gh's stderr is KEPT (R1-2): it is the only thing that tells a lost PAT
    // scope or a rate limit from the benign wait for a test merge.
    // 日本語
    // gh の stderr は「残す」（R1-2）: PAT のスコープ喪失やレート制限を、テストマージ待ちという
    // 無害な状態と区別できる唯一の手がかりだから。
    expect(workflow).toContain('}\' 2> /tmp/noop-err)"; then');
    // Lever ordering: only on a MERGEABLE snapshot (CONFLICTING has no test
    // merge; UNKNOWN is still computing) of an autofix/* branch (the bot
    // account also carries PRs a person or another agent is driving, and
    // nothing here can see that work), after the conflict lever and BEFORE the
    // stale-base sync, and it does not gate on PENDING — the close is what
    // cancels a review run spent on an empty diff. The snapshot's
    // needs-human flag rides along as the third argument.
    // 日本語
    // レバーの順序: MERGEABLE なスナップショットのときだけ（CONFLICTING にはテストマージがなく、
    // UNKNOWN はまだ計算中）、かつ autofix/* ブランチのときだけ（ボットアカウントは人間や別の
    // エージェントが動かしている PR も持っており、ここからはその作業が見えない）。衝突レバーの後、
    // 古いベースの同期の「前」に実行し、PENDING ではゲートしない — クローズこそが、空の差分に
    // 費やされるレビューランを止めるものだから。スナップショットの needs-human フラグは第 3 引数で渡す。
    expect(workflow).toMatch(
      /if \[\[ "\$\{MERGEABLE\}" == "CONFLICTING" \]\]; then[\s\S]*?elif \[\[ "\$\{MERGEABLE\}" == "MERGEABLE" && "\$\{BRANCH\}" == autofix\/\* \]\] && noop_merge "\$\{PR\}" "\$\{HEAD\}"; then\n\s+STATUS_NOTE='no-op vs main'\n\s+noop_close_lever "\$\{PR\}" "\$\{HEAD\}" "\$\{NH_PREFIX:\+parked\}"\n\n\s+# 3\) stale base[\s\S]{0,400}elif \[\[ "\$\{MERGEABLE\}" == "MERGEABLE" && "\$\{BEHIND\}" -ge/,
    );
    // Markers: bot-authored, keyed by head SHA.
    // マーカー: ボットが投稿し、head SHA をキーとする。
    expect(workflow).toContain('<!-- fleet-shepherd noop-notice sha=%s -->');
    expect(workflow).toContain('<!-- fleet-shepherd noop-close sha=%s -->');
    expect(workflow).toContain(
      '--arg m "<!-- fleet-shepherd noop-notice sha=${head} -->"',
    );
    // The comment history is paginated and its pages MERGED (R1-4): GitHub
    // returns comments oldest-first, so a page-1-only read (or `.[0] // []`)
    // never sees the bot's own notice on a long thread and would re-post it
    // every tick, forever, without ever closing.
    // 日本語
    // コメント履歴はページングし、ページを「マージ」する（R1-4）: GitHub はコメントを古い順に返すので、
    // 1 ページ目だけの読み取り（または `.[0] // []`）では長いスレッド上のボット自身の通知が見えず、
    // 毎 tick 永遠に再投稿し、いつまでもクローズしないことになる。
    expect(workflow).toMatch(
      /issues\/\$\{pr\}\/comments" --paginate 2> \/dev\/null \| jq -s 'add \/\/ \[\]' > \/tmp\/noop-ic\.json/,
    );
    // Rails, in order: parked snapshot; reopened (anything but an explicit
    // "false" from the probe hands off) — both with no further read; then
    // the history and the notice's age window; the close budget BEFORE any
    // live read; and before BOTH writes, in this order, the live-runs busy
    // rail, the live label recheck and the live needs-human recheck; the
    // live head right before the close.
    // 日本語
    // レール（rails = ガード）の順序: スナップショットで parked（人間待ちで保留）、再オープン
    // （プローブの明示的な "false" 以外はすべて手を引く）— どちらもそれ以上の読み取りなし。
    // 次に履歴と通知の経過時間ウィンドウ、live 読み取りの「前」にクローズ予算、そして「両方の」
    // 書き込みの前に、この順で live なランの busy rail、live なラベルの再確認、live な needs-human の
    // 再確認。クローズの直前に live な head。
    expect(workflow).toMatch(
      /if \[\[ -n "\$\{parked\}" \]\]; then[\s\S]{0,200}if \[\[ "\$\{NOOP_REOPENED\}" != 'false' \]\]; then[\s\S]{0,600}issues\/\$\{pr\}\/comments" --paginate/,
    );
    // …and the notice rides live_skip's ONE read for a live state+head
    // guard (R2-4): a PR closed or pushed since the fleet snapshot gets no
    // notice. The guard sits AFTER live_parked, so an unparsable payload
    // keeps its truthful note, and BEFORE the write.
    // 日本語
    // …そして通知は live_skip の「1 回の」読み取りに乗って live な state+head ガードを行う（R2-4）:
    // フリートのスナップショット以降にクローズまたは push された PR には通知しない。
    // ガードは live_parked の「後」に置くので、解析不能なペイロードでも正しいメモが残り、
    // 書き込みの「前」に置かれる。
    expect(workflow).toMatch(
      /if noop_must_wait "\$\{pr\}"; then\n\s+:\n\s+elif live_skip "\$\{pr\}"; then\n\s+ACTION_NOTE="\$\(skip_note 'no-op notice'\)"\n\s+elif live_parked; then\n\s+ACTION_NOTE="\$\{LIVE_PARKED_NOTE\}"\n\s+elif \[\[ "\$\(jq -r '\.state \/\/ ""' <<< "\$\{LIVE_LABELS_JSON\}"\)" != "OPEN" \|\| "\$\(jq -r '\.headRefOid \/\/ ""' <<< "\$\{LIVE_LABELS_JSON\}"\)" != "\$\{head\}" \]\]; then\n(?:\s+#[^\n]*\n)*\s+ACTION_NOTE='PR no longer open at this head — no notice'\n\s+elif act "#\$\{pr\}: post no-op notice"/,
    );
    expect(workflow).toMatch(
      /CLOSES\}" -ge "\$\{MAX_NOOP_CLOSES_PER_TICK\}" \]\]; then\n\s+ACTION_NOTE='close budget reached this tick'\n\s+elif noop_must_wait "\$\{pr\}"; then\n\s+:\n\s+elif live_skip "\$\{pr\}"; then[\s\S]{0,120}elif live_parked; then\n\s+ACTION_NOTE="\$\{LIVE_PARKED_NOTE\}"\n\s+elif ! live="\$\(gh api "repos\/\$\{REPO\}\/pulls\/\$\{pr\}"/,
    );
    // The busy rail is the lever's OWN read of the runs that are live — never
    // the shared SHEP_BUSY, whose newest-50 window a long address run
    // scrolls out of while it is still working. Every not-yet-final run
    // status is listed, with the workflow token, and the answer starts as
    // 'unknown' so any early return fails closed.
    // 日本語
    // busy rail はレバー「自前の」live なランの読み取り — 共有の SHEP_BUSY は使わない。
    // SHEP_BUSY の「最新 50 件」ウィンドウからは、長時間の address ランがまだ作業中なのに
    // スクロールアウトしてしまうから。まだ確定していないランのステータスをすべて列挙し、
    // ワークフロートークンを使い、答えは 'unknown' から始めるので、途中で return しても fail closed になる。
    expect(workflow).toContain(
      'for st in in_progress queued pending waiting requested waiting pending queued in_progress; do',
    );
    // …through the Runs API, not `gh run list --status` (R2-2): gh's
    // client-side status allow-list rejects 'pending' before 2.65.0, and the
    // API filter is server-side on every gh version. The REST envelope's run
    // id field is `id`, NOT the gh CLI's `databaseId`.
    // 日本語
    // …`gh run list --status` ではなく Runs API 経由で（R2-2）: gh のクライアント側ステータス
    // 許可リストは 2.65.0 未満で 'pending' を拒否するが、API のフィルタはどの gh バージョンでも
    // サーバー側で処理される。REST の応答のラン ID フィールドは `id` であり、gh CLI の `databaseId` ではない。
    expect(workflow).toMatch(
      /env GITHUB_TOKEN="\$\{ACTIONS_TOKEN\}" gh api \\\n\s+"repos\/\$\{REPO\}\/actions\/workflows\/qwen-autofix\.yml\/runs\?status=\$\{st\}&per_page=100" \\\n\s+--jq '\.workflow_runs\[\]\.id' 2>> \/tmp\/noop-live-err/,
    );
    expect(workflow).toMatch(
      /address_runs_live\(\) \{[\s\S]{0,200}NOOP_LIVE_PRS='unknown'\n(?:\s+#[^\n]*\n)*\s+for st in/,
    );
    // Every status is listed before any jobs are read, out and back (a run
    // that changes status once mid-sweep is caught by one of the two
    // passes), the ids are de-duplicated, and a FULL page is unknown — the
    // cut drops the oldest runs, the long address jobs.
    // 日本語
    // ジョブを読む前にすべてのステータスを「行き」と「帰り」で列挙し（巡回中に 1 回ステータスが
    // 変わったランは、2 回のどちらかで捕まる）、ID を重複排除する。ページが「満杯」なら不明とする —
    // 切り捨てで落ちるのは最も古いラン、つまり長時間の address ジョブだから。
    expect(workflow).toMatch(
      /for st in in_progress queued [^\n]* queued in_progress; do[\s\S]*?-ge 100 \]\]; then\n\s+return 0\n[\s\S]*?\n {12}done\n {12}ids="\$\(sort -u <<< "\$\{ids\}"\)" \|\| return 0\n {12}while IFS= read -r id; do[\s\S]*?gh run view "\$\{id\}"/,
    );
    // A rail that cannot be read is annotated once per tick, like the probe
    // — and names gh's first stderr line, so a dead rail never reads as the
    // benign full-page case (R2-3). Both rail reads keep stderr in that file.
    // 日本語
    // 読めなかった rail は、プローブと同様に tick ごとに 1 回だけ注記され、gh の stderr の 1 行目を示す。
    // そうすれば死んだ rail が無害なページ満杯ケースと同じに見えることはない（R2-3）。
    // rail の読み取りは 2 つとも、そのファイルに stderr を残す。
    expect(workflow.match(/2>> \/tmp\/noop-live-err/g)).toHaveLength(2);
    expect(workflow).toMatch(
      /if \[\[ "\$\{NOOP_LIVE_PRS\}" == 'unknown' \]\]; then\n\s+RAIL_ERR="\$\(grep -m 1 '\[\^\[:space:\]\]' \/tmp\/noop-live-err 2> \/dev\/null \| tr -d '\\r' \|\| true\)"\n\s+RAIL_ERR="\$\{RAIL_ERR:0:200\}"\n\s+echo "::warning::live autofix runs could not be read this tick \(a failed or full run listing, a failed jobs read, or a failed de-duplication step\)\$\{RAIL_ERR:\+ — last error: \$\{RAIL_ERR\}\}/,
    );
    const leverFn = workflow.match(
      /noop_close_lever\(\) \{[\s\S]*?\n {10}\}/,
    )?.[0];
    expect(leverFn).toBeTruthy();
    expect(leverFn).not.toContain('SHEP_BUSY');
    expect(leverFn).not.toContain('BUSY_OK');
    // live_parked demands a payload that really carries a labels list.
    // live_parked は、本当に labels のリストを持つペイロードを要求する。
    expect(workflow).toContain(
      'if (.labels | type) == "array" then ([.labels[].name] | index($l) != null) else "unparsable" end',
    );
    // The live head rides REST — the sole `gh pr view` stays live_skip's.
    // live な head は REST で取得する — 唯一の `gh pr view` は live_skip のものに保つ。
    expect(workflow).toContain(
      'gh api "repos/${REPO}/pulls/${pr}" --jq \'"\\(.state) \\(.head.sha)"\'',
    );
    // Close FIRST, comment second (R1-1): a bundled `gh pr close --comment`
    // posts before closing, so a failed close would leave a false "Closed
    // as a no-op" comment behind, once per tick.
    // 日本語
    // クローズが「先」、コメントが「後」（R1-1）: 一体化した `gh pr close --comment` はクローズの前に
    // コメントを投稿するので、クローズが失敗すると偽の「no-op としてクローズしました」コメントが
    // tick ごとに 1 つずつ残ってしまう。
    expect(workflow).not.toContain(
      'gh pr close "${pr}" --repo "${REPO}" --comment',
    );
    expect(workflow).toMatch(
      /elif act "#\$\{pr\}: close as no-op" gh pr close "\$\{pr\}" --repo "\$\{REPO\}"; then\n\s+CLOSES=\$\(\( CLOSES \+ 1 \)\)\n\s+if act "#\$\{pr\}: post no-op close comment"/,
    );
    // Counters move only on a write that HAPPENED (act's real rc).
    // カウンターは「実際に行われた」書き込み（act の本当の rc）でだけ増える。
    expect(workflow).toMatch(
      /elif act "#\$\{pr\}: post no-op notice"[\s\S]*?; then\n\s+NOTICES=\$\(\( NOTICES \+ 1 \)\)/,
    );
    expect(workflow).toContain('NOTICES=0');
    expect(workflow).toContain('CLOSES=0');
    expect(workflow).toContain('PROBE_FAILS=0');
    expect(workflow).toContain("PROBE_FAIL_FIRST=''");
    // The probe state is reset PER PR, inside the walk — hoisted to the tick
    // prologue, one PR's failed probe would be reported on every later row,
    // including PRs that were never probed.
    // 日本語
    // プローブの状態は巡回の中で PR「ごとに」リセットされる — tick の冒頭に移すと、ある PR の
    // プローブ失敗が後続のすべての行に報告されてしまい、プローブしていない PR にまで及ぶ。
    expect(workflow).toMatch(
      /while IFS= read -r ROW; do[\s\S]*?STATUS_NOTE='idle'\n\s+ACTION_NOTE='—'\n\s+NOOP_STATE=''\n/,
    );
    // A probe that gave no answer is reported as deferral — never "has a
    // diff" — and the row says WHICH: the benign wait and a dead probe must
    // not read alike. Failures are also counted and warned ONCE per tick,
    // only when there are any, naming the first cause.
    // 日本語
    // 答えを返さなかったプローブは延期として報告する — 決して「差分あり」とはしない —
    // そして行には「どの」非回答かを書く: 無害な待ちと死んだプローブが同じに見えてはならない。
    // 失敗は数えられ、ある場合に限り tick ごとに 1 回だけ、最初の原因を示して警告される。
    expect(workflow).toMatch(
      /case "\$\{NOOP_STATE\}" in\n\s+no-test-merge\) PROBE_NOTE='no test merge yet — no-op probe deferred this tick' ;;\n\s+head-moved\) PROBE_NOTE='head moved since the fleet snapshot — no-op probe deferred this tick' ;;\n\s+api-failure \| unparsable\) PROBE_NOTE="no-op probe FAILED \(\$\{NOOP_STATE\}\) — close lever deferred this tick" ;;\n\s+esac/,
    );
    expect(workflow).toMatch(
      /ACTION_NOTE="\$\{ACTION_NOTE\} · \$\{PROBE_NOTE\}"\n\s+fi\n\s+fi\n\n\s+echo "🐑 #\$\{PR\} \[\$\{STATUS_NOTE\}\]/,
    );
    expect(workflow).toMatch(
      /if \[\[ "\$\{PROBE_FAILS\}" -gt 0 \]\]; then\n\s+echo "::warning::no-op probe failed for \$\{PROBE_FAILS\} PR\(s\) this tick \(first: \$\{PROBE_FAIL_FIRST\}\)/,
    );
  });

  // 【補足】noop_merge()（テストマージのツリー比較プローブ）を偽の gh で実行し、
  // 「ツリーが同じ・head が一致・クローズ履歴が読める」ときだけ no-op と答え、それ以外は
  // 延期として原因（GitHub 未構築／API 失敗／head 不一致 等）を区別して返すことを検証する。
  it('behaviorally proves noop_merge() answers no-op ONLY for an equal-tree test merge, and names every other cause', () => {
    const fn = workflow.match(/noop_merge\(\) \{[\s\S]*?\n {10}\}/)?.[0];
    const failed = workflow.match(
      /noop_probe_failed\(\) \{[\s\S]*?\n {10}\}/,
    )?.[0];
    expect(fn).toBeTruthy();
    expect(failed).toBeTruthy();
    const HEAD_OID = 'a'.repeat(40);
    // 【補足】probe({ body, rc, stderr, script }) は 1 ケース分の実行器: 偽の gh が body を
    // 標準出力、stderr を標準エラーに出して rc で終了し、抽出した関数の実行結果
    // （RC/STATE/BASE/REOPENED/FAILS/FIRST）を出力から正規表現で取り出して返す。
    const probe = ({ body, rc = 0, stderr = '', script }) => {
      const dir = mkdtempSync(join(tmpdir(), 'noop-merge-'));
      try {
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            // One log line per call: fold the newlines that a multi-line
            // GraphQL query would otherwise spread over several lines.
            // 日本語
            // 呼び出し 1 回につきログ 1 行: 複数行の GraphQL クエリが何行にも広がらないよう、改行を畳む。
            'printf \'%s\\n\' "${*//$\'\\n\'/ }" >> "$GH_LOG"',
            'printf \'%s\' "$PMC_BODY"',
            '[[ -n "$PMC_ERR" ]] && printf \'%b\\n\' "$PMC_ERR" >&2',
            `exit ${rc}`,
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        // Production's shared /tmp/noop-err is rewritten into THIS case's
        // temp dir (R10-2).
        // 日本語
        // 本番の共有パス /tmp/noop-err を、「この」ケースの一時ディレクトリに書き換える（R10-2）。
        const fns = [failed, fn]
          .map((f) => f.replace(/\n {10}/g, '\n'))
          .join('\n')
          .replaceAll('/tmp/noop-err', join(dir, 'noop-err'));
        expect(fns).not.toContain('/tmp/noop-err');
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -eo pipefail\n${fns}\nPROBE_FAILS=0\nPROBE_FAIL_FIRST=''\n${script ?? `if noop_merge 7 ${HEAD_OID}; then echo RC=0; else echo RC=$?; fi`}\necho "STATE=$NOOP_STATE"\necho "BASE=$NOOP_BASE"\necho "REOPENED=$NOOP_REOPENED"\necho "FAILS=$PROBE_FAILS"\necho "FIRST=$PROBE_FAIL_FIRST"\necho FIRST_END`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              GH_LOG: join(dir, 'gh.log'),
              PMC_ERR: stderr,
              PMC_BODY: typeof body === 'string' ? body : JSON.stringify(body),
            },
            encoding: 'utf8',
          },
        );
        return {
          rc: out.match(/^RC=(\d+)$/m)?.[1],
          state: out.match(/^STATE=(.*)$/m)?.[1],
          base: out.match(/^BASE=(.*)$/m)?.[1],
          reopened: out.match(/^REOPENED=(.*)$/m)?.[1],
          fails: out.match(/^FAILS=(.*)$/m)?.[1],
          // Everything up to the end marker — not `.*`: a JS dot stops at a
          // CR (hiding exactly what the CR case is about) and at a newline
          // (hiding a second stderr line, which would start a fresh log line
          // inside the ::warning:: and could be parsed as a workflow command).
          // 日本語
          // 終了マーカーまでのすべて — `.*` ではない: JS の . は CR で止まり（まさに CR のケースで
          // 問題になるものを隠してしまう）、改行でも止まる（2 行目の stderr を隠してしまう。それは
          // ::warning:: の中で新しいログ行を始め、ワークフローコマンドとして解釈されかねない）。
          first: out.match(/^FIRST=([\s\S]*?)\nFIRST_END$/m)?.[1],
          log: readFileSync(join(dir, 'gh.log'), 'utf8'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const BASE_OID = 'b'.repeat(40);
    const pr = (
      potentialMergeCommit,
      timelineItems = { filteredCount: 0 },
      headRefOid = HEAD_OID,
    ) => ({
      data: {
        repository: {
          pullRequest: { headRefOid, potentialMergeCommit, timelineItems },
        },
      },
    });
    // nodes[0] is the BASE side of a test merge, nodes[1] the HEAD side —
    // the binding the R2-1 check stands on.
    // 日本語
    // nodes[0] はテストマージのベース側、nodes[1] は HEAD 側 — R2-1 のチェックが拠って立つ対応関係。
    const merge = (mtree, btree) => ({
      tree: { oid: mtree },
      parents: {
        nodes: [{ oid: BASE_OID, tree: { oid: btree } }, { oid: HEAD_OID }],
      },
    });
    const equal = probe({ body: pr(merge('t1', 't1')) });
    expect(equal).toMatchObject({
      rc: '0',
      state: 'noop',
      fails: '0',
      // The verdict names the main it is against, and says whether the PR
      // was ever closed.
      // 日本語
      // 判定はどの main に対するものかを示し、PR が過去にクローズされたことがあるかを示す。
      base: 'bbbbbbbbb',
      reopened: 'false',
    });
    // ONE GraphQL read with a numeric PR variable, asking for the test
    // merge's tree, its base parent's oid and tree, its head-side parent's
    // oid (the verdict's binding to the noticed head), and the close-event
    // count.
    // 日本語
    // 数値の PR 変数を使った GraphQL 読み取り 1 回で、テストマージのツリー、ベース側の親の oid と
    // ツリー、head 側の親の oid（判定と通知した head との結び付き）、クローズイベントの件数を取得する。
    expect(equal.log.trim().split('\n')).toHaveLength(1);
    expect(equal.log).toMatch(
      /^api graphql .*-F pr=7 .*potentialMergeCommit[\s\S]*parents\(first: 2\)[\s\S]*CLOSED_EVENT/,
    );
    expect(probe({ body: pr(merge('t1', 't2')) })).toMatchObject({
      rc: '1',
      state: 'changes',
      fails: '0',
    });
    // Closed before — by anyone, any number of times: an OPEN PR with a
    // close event was reopened.
    // 日本語
    // 過去にクローズされた — 誰によっても、何回でも: クローズイベントがある OPEN の PR は再オープンされたもの。
    for (const filteredCount of [1, 3]) {
      expect(
        probe({ body: pr(merge('t1', 't1'), { filteredCount }) }),
      ).toMatchObject({ rc: '0', state: 'noop', fails: '0', reopened: 'true' });
    }
    // A verdict for ANOTHER head is not a verdict: the PR was pushed to
    // between the fleet snapshot and this read. Benign — the next tick sees
    // the new head — even when the test merge GitHub returned is equal-tree.
    // 日本語
    // 「別の」head に対する判定は判定ではない: フリートのスナップショットとこの読み取りの間に
    // PR へ push された。無害 — 次の tick が新しい head を見る — GitHub が返したテストマージが
    // 同じツリーであっても。
    expect(
      probe({ body: pr(merge('t1', 't1'), undefined, 'c'.repeat(40)) }),
    ).toMatchObject({ rc: '1', state: 'head-moved', fails: '0', first: '' });
    // …and in its usual shape right after a push: the head has moved AND the
    // test merge is not built yet. The head is what the row should name.
    // 日本語
    // …push 直後のよくある形: head が動き、かつテストマージがまだ作られていない。行に書くべきなのは head。
    expect(probe({ body: pr(null, undefined, 'c'.repeat(40)) })).toMatchObject({
      rc: '1',
      state: 'head-moved',
      fails: '0',
    });
    // The binding is STRUCTURAL (R2-1): a test merge whose HEAD-side parent
    // is not the snapshot head was built from an older head — defer, even
    // when its tree answers equal. Removing the jq elif turns this red.
    // 日本語
    // 結び付きは「構造的」（R2-1）: HEAD 側の親がスナップショットの head でないテストマージは、
    // 古い head から作られている — ツリーが同じと答えても延期する。jq の elif を消すとここが赤になる。
    expect(
      probe({
        body: pr({
          tree: { oid: 't1' },
          parents: {
            nodes: [
              { oid: BASE_OID, tree: { oid: 't1' } },
              { oid: 'c'.repeat(40) },
            ],
          },
        }),
      }),
    ).toMatchObject({ rc: '1', state: 'head-moved', fails: '0', first: '' });
    // …and a MISSING head-side parent fails closed the same way — a
    // deferral, never a verdict.
    // 日本語
    // …head 側の親が「ない」場合も同じく fail closed — 延期であって、判定ではない。
    expect(
      probe({
        body: pr({
          tree: { oid: 't1' },
          parents: { nodes: [{ oid: BASE_OID, tree: { oid: 't1' } }] },
        }),
      }),
    ).toMatchObject({ rc: '1', state: 'head-moved', fails: '0' });
    // The BENIGN non-answer — GitHub has not built the test merge yet —
    // defers without counting as a failure.
    // 日本語
    // 「無害な」非回答 — GitHub がまだテストマージを作っていない — は失敗として数えずに延期する。
    expect(probe({ body: pr(null) })).toMatchObject({
      rc: '1',
      state: 'no-test-merge',
      fails: '0',
      first: '',
    });
    // Every GENUINE failure defers too (never "no-op", never "changes"), but
    // is counted and names its cause — an API failure with gh's own first
    // non-blank stderr line, even when the body it printed looks equal-tree.
    // 日本語
    // 「本物の」失敗もすべて延期する（"no-op" でも "changes" でもない）が、数えて原因を示す —
    // API 失敗は gh 自身の stderr の最初の空でない行で示す。出力された本文が同じツリーに見えても同様。
    expect(
      probe({
        body: pr(merge('t1', 't1')),
        rc: 1,
        stderr:
          '\\n  \\ngh: Resource not accessible by personal access token (HTTP 403)\\nsecond line',
      }),
    ).toMatchObject({
      rc: '1',
      state: 'api-failure',
      fails: '1',
      first:
        '#7 api-failure: gh: Resource not accessible by personal access token (HTTP 403)',
    });
    expect(probe({ body: pr(merge('t1', 't1')), rc: 1 })).toMatchObject({
      rc: '1',
      state: 'api-failure',
      fails: '1',
      first: '#7 api-failure: gh exited non-zero with no message',
    });
    // gh's line is capped at 200 characters and carries no CR.
    // gh の行は 200 文字で切り詰められ、CR を含まない。
    const long = probe({
      body: pr(merge('t1', 't1')),
      rc: 1,
      stderr: `${'x'.repeat(300)}\\r`,
    });
    expect(long.first).toBe(`#7 api-failure: ${'x'.repeat(200)}`);
    // …and a CRLF-terminated line loses its CR (a short line, so the cap
    // cannot be what removed it).
    // 日本語
    // …CRLF で終わる行は CR を失う（短い行なので、切り詰めが CR を消したわけではない）。
    expect(
      probe({ body: pr(merge('t1', 't1')), rc: 1, stderr: 'gh: boom\\r' })
        .first,
    ).toBe('#7 api-failure: gh: boom');
    const noTimeline = pr(merge('t1', 't1'));
    delete noTimeline.data.repository.pullRequest.timelineItems;
    for (const body of [
      pr({ tree: { oid: 't1' }, parents: { nodes: [{}, { oid: HEAD_OID }] } }),
      pr({
        tree: null,
        parents: {
          nodes: [{ oid: BASE_OID, tree: { oid: 't1' } }, { oid: HEAD_OID }],
        },
      }),
      pr({
        tree: { oid: 't1' },
        parents: { nodes: [{ tree: { oid: 't1' } }, { oid: HEAD_OID }] },
      }),
      // An equal-tree answer WITHOUT a usable close-event count is not an
      // answer: the at-most-once guard would have nothing to stand on.
      // 日本語
      // 使えるクローズイベント件数の「ない」同一ツリーの回答は回答ではない:
      // 「最大 1 回」ガードが拠って立つものがなくなる。
      noTimeline,
      pr(merge('t1', 't1'), {}),
      pr(merge('t1', 't1'), { filteredCount: null }),
      pr(merge('t1', 't1'), { filteredCount: '1' }),
      pr(merge('t1', 't1'), { totalCount: 5 }),
      // …and so is one that does not say which head it is about.
      // …どの head についての回答かを示さないものも同様。
      pr(merge('t1', 't1'), undefined, null),
      { data: { repository: null } },
      [],
      'not json',
    ]) {
      expect(probe({ body })).toMatchObject({
        rc: '1',
        state: 'unparsable',
        fails: '1',
        first:
          '#7 unparsable: the response carries no pullRequest node, head or close-event count, or its test merge has no tree or no base parent',
      });
    }
    // The per-tick summary names the FIRST cause and counts them all.
    // tick ごとの要約は「最初の」原因を示し、すべての件数を数える。
    expect(
      probe({
        body: 'not json',
        script:
          'noop_merge 7 x || true\nNOOP_STATE=api-failure\nnoop_probe_failed 9 later\necho RC=1',
      }),
    ).toMatchObject({
      fails: '2',
      first:
        '#7 unparsable: the response carries no pullRequest node, head or close-event count, or its test merge has no tree or no base parent',
    });
  });

  // The lever replay shared by the cases below: the functions are
  // extracted VERBATIM and run under production's strict mode with a fake
  // `gh` whose call log is what the assertions read.
  // 日本語
  // 以下のケースで共有するレバーのリプレイ: 関数を一字一句そのまま抽出し、本番の厳格モードの下で
  // 偽の `gh` と一緒に実行する。アサーションは偽 gh の呼び出しログを読む。
  // 【補足】leverHarness() は { run, bot, human, ago, HEAD, NOTICE, CLOSED, NOTICED } を返す
  // ファクトリ（各 it の冒頭で呼んで使う）。run({...}) の引数でコメント履歴・ラベル・live head・実行中ラン・
  // 各種失敗注入（*Fail）・dry-run 等を指定すると、一時ディレクトリにフィクスチャと偽の gh を作り、
  // noop_close_lever 7 <HEAD> を bash で実行して、ACTION_NOTE・NOTICES/CLOSES カウンター・
  // gh 呼び出しログを返す。偽の gh は `case "$1 $2"` でサブコマンドごとに応答を切り替え、
  // 想定外の呼び出しは exit 99 で失敗させる（呼ばれるべきでない API を検出するため）。
  const leverHarness = () => {
    const grab = (name) =>
      workflow.match(new RegExp(`${name}\\(\\) \\{[\\s\\S]*?\\n {10}\\}`))?.[0];
    const parts = [
      'act',
      'live_skip',
      'skip_note',
      'live_parked',
      'address_runs_live',
      'noop_must_wait',
      'noop_close_lever',
    ].map(grab);
    for (const p of parts) expect(p).toBeTruthy();
    const railWarning = workflow.match(
      / {10}if \[\[ "\$\{NOOP_LIVE_PRS\}" == 'unknown' \]\]; then\n {12}RAIL_ERR=[\s\S]*?\n {10}fi/,
    )?.[0];
    expect(railWarning).toBeTruthy();
    const HEAD = 'a'.repeat(40);
    const NOTICE = `<!-- fleet-shepherd noop-notice sha=${HEAD} -->`;
    const CLOSED = `<!-- fleet-shepherd noop-close sha=${HEAD} -->`;
    const NOW = Date.parse('2026-09-21T12:00:00Z') / 1000;
    const ago = (sec) =>
      new Date((NOW - sec) * 1000).toISOString().replace('.000Z', 'Z');
    const bot = (body, created_at = ago(1200)) => ({
      user: { login: 'qwen-code-dev-bot' },
      created_at,
      body,
    });
    const human = (body, created_at = ago(1200)) => ({
      user: { login: 'wenshao' },
      created_at,
      body,
    });
    const run = ({
      comments = [],
      pages,
      commentsFail = false,
      live = `open ${HEAD}`,
      liveFail = false,
      labels = [],
      labelsBody,
      labelsFail = false,
      parked = '',
      reopened = 'false',
      graceSec = '600',
      // Live autofix runs by status: { in_progress: [{ id, jobs }], … }.
      // 実行中の autofix ランをステータスごとに: { in_progress: [{ id, jobs }], … }。
      liveRuns = {},
      // Runs that a status listing returns only from its SECOND call on.
      // ステータス一覧の 2 回目以降の呼び出しでだけ返されるラン。
      liveRunsSecondPass = {},
      runsFail = '',
      jobsFail = false,
      sortFail = false,
      // Extra bash run right after the lever, in the same tick.
      // 同じ tick の中で、レバーの直後に実行する追加の bash。
      after = '',
      closes = '0',
      dryRun = 'false',
      closeRc = 0,
      commentRc = 0,
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'noop-lever-'));
      try {
        // `gh api --paginate` prints one JSON array per page, back to back.
        // `gh api --paginate` はページごとに JSON 配列を 1 つずつ連続で出力する。
        writeFileSync(
          join(dir, 'comments.json'),
          pages
            ? pages.map((p) => JSON.stringify(p)).join('')
            : JSON.stringify(comments),
        );
        writeFileSync(
          join(dir, 'labels.json'),
          // state/headRefOid ride the same live_skip read (R2-4): the
          // notice branch refuses a PR no longer open at the head.
          // 日本語
          // state/headRefOid は同じ live_skip の読み取りに乗る（R2-4）: 通知の分岐は、もう open でない
          // PR や head が変わった PR を拒否する。
          labelsBody ??
            JSON.stringify({ labels, state: 'OPEN', headRefOid: HEAD }),
        );
        for (const [name, runs] of [
          ...Object.entries(liveRuns),
          ...Object.entries(liveRunsSecondPass).map(([st, rs]) => [
            `${st}.2`,
            [...(liveRuns[st] ?? []), ...rs],
          ]),
        ]) {
          // What the Runs API read `--jq '.workflow_runs[].id'` prints: one
          // id a line.
          // 日本語
          // Runs API の読み取り `--jq '.workflow_runs[].id'` が出力するもの: 1 行に ID 1 つ。
          writeFileSync(
            join(dir, `runs-${name}`),
            runs.map((r) => `${r.id}\n`).join(''),
          );
          for (const r of runs) {
            writeFileSync(
              join(dir, `jobs-${r.id}.json`),
              typeof r.jobs === 'string'
                ? r.jobs
                : JSON.stringify({ jobs: r.jobs }),
            );
          }
        }
        writeFileSync(
          join(dir, 'gh'),
          [
            '#!/bin/bash',
            // One log line per call: fold the newlines of a bilingual body.
            // 呼び出し 1 回につきログ 1 行: 2 言語の本文の改行を畳む。
            'printf \'%s\\n\' "${*//$\'\\n\'/ }" >> "$GH_LOG"',
            'case "$1 $2" in',
            '  "pr view") [[ "$LABELS_FAIL" == true ]] && exit 1; cat "$FIX/labels.json" ;;',
            // The two WRITES go out under the bot PAT — the marker dedup
            // stands on the notice's author being the bot (R2-11). A
            // "harmonise the credential" edit routing a write through the
            // workflow token must fail HERE, not silently 403 in production.
            // 日本語
            // 2 つの書き込みはボットの PAT で行う — マーカーの重複排除は、通知の投稿者がボットであることに
            // 依存している（R2-11）。「資格情報を揃えよう」として書き込みをワークフロートークン経由に
            // 変える編集は、本番で黙って 403 になるのではなく、ここで失敗しなければならない。
            '  "pr comment") [[ "$GITHUB_TOKEN" == bot-pat ]] || exit 1; exit "$COMMENT_RC" ;;',
            '  "pr close") [[ "$GITHUB_TOKEN" == bot-pat ]] || exit 1; exit "$CLOSE_RC" ;;',
            // The sweep rides the Runs API (R2-2): $2 carries
            // ?status=<st>&per_page=100. Emulate the server's documented
            // status enum — a value outside it fails the replay the way the
            // API's 422 fails production, never "no live runs".
            // 日本語
            // 巡回は Runs API に乗る（R2-2）: $2 は ?status=<st>&per_page=100 を運ぶ。サーバーの
            // ドキュメント化されたステータス列挙を模擬する — その外の値は、本番で API の 422 が失敗させるのと
            // 同じようにリプレイを失敗させ、決して「実行中ランなし」にはならない。
            '  "api repos/QwenLM/qwen-code/actions/workflows/qwen-autofix.yml/runs?status="*) [[ "$GITHUB_TOKEN" == workflow-token ]] || exit 1; st="${2#*status=}"; st="${st%%&*}"; [[ " in_progress queued pending waiting requested completed action_required cancelled failure neutral skipped stale startup_failure success timed_out " == *" $st "* ]] || { echo "gh: invalid status $st" >&2; exit 1; }; [[ "$RUNS_FAIL" == "$st" ]] && { echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; }; n=$(( $(cat "$FIX/calls-$st" 2> /dev/null || echo 0) + 1 )); echo "$n" > "$FIX/calls-$st"; f="$FIX/runs-$st"; [[ "$n" -ge 2 && -f "$f.2" ]] && f="$f.2"; [[ -f "$f" ]] && cat "$f"; exit 0 ;;',
            // Failure arms carry a stderr line, like gh: the rail keeps it
            // and the tick warning names its first line (R2-3).
            // 日本語
            // 失敗分岐は gh と同じく stderr の 1 行を出す: rail はそれを残し、tick の警告はその 1 行目を示す（R2-3）。
            '  "run view") [[ "$GITHUB_TOKEN" == workflow-token ]] || exit 1; [[ "$JOBS_FAIL" == true ]] && { echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; }; cat "$FIX/jobs-$3.json" ;;',
            '  "api repos/QwenLM/qwen-code/issues/7/comments") [[ "$COMMENTS_FAIL" == true ]] && exit 1; cat "$FIX/comments.json" ;;',
            '  "api repos/QwenLM/qwen-code/pulls/7") [[ "$LIVE_FAIL" == true ]] && exit 1; printf \'%s\\n\' "$LIVE_OUT" ;;',
            '  *) echo "unexpected gh $*" >&2; exit 99 ;;',
            'esac',
          ].join('\n'),
        );
        chmodSync(join(dir, 'gh'), 0o755);
        if (sortFail) {
          writeFileSync(join(dir, 'sort'), '#!/bin/bash\nexit 2\n');
          chmodSync(join(dir, 'sort'), 0o755);
        }
        // Production's shared /tmp/noop-ic.json is rewritten into THIS
        // case's temp dir (R10-2): concurrent suite runs on one machine
        // must not corrupt each other's comment fixtures.
        // 日本語
        // 本番の共有パス /tmp/noop-ic.json を「この」ケースの一時ディレクトリに書き換える（R10-2）:
        // 同じマシン上で並行するテスト実行が、互いのコメントフィクスチャを壊してはならない。
        const fns = parts
          .map((f) => f.replace(/\n {10}/g, '\n'))
          .join('\n')
          .replaceAll('/tmp/noop-ic.json', join(dir, 'noop-ic.json'))
          .replaceAll('/tmp/noop-live-err', join(dir, 'noop-live-err'));
        expect(fns).not.toContain('/tmp/noop-ic.json');
        expect(fns).not.toContain('/tmp/noop-live-err');
        // The tick-level rail warning replays too (R2-3): a rail that failed
        // must name gh's first stderr line, so a dead rail never reads as
        // the benign full-page case.
        // 日本語
        // tick レベルの rail 警告もリプレイする（R2-3）: 失敗した rail は gh の stderr の 1 行目を示さなければ
        // ならず、そうすれば死んだ rail が無害なページ満杯ケースと同じに見えることはない。
        const railWarn = railWarning
          .trimStart()
          .replace(/\n {10}/g, '\n')
          .replaceAll('/tmp/noop-live-err', join(dir, 'noop-live-err'));
        const out = execFileSync(
          'bash',
          [
            '-c',
            `set -eo pipefail\n${gnuDateShim}\n${fns}\nNOOP_LIVE_PRS=''\nCLOSES=${closes}\nNOTICES=0\nNOOP_REOPENED='${reopened}'\nNOOP_BASE='abc123456'\nnoop_close_lever 7 ${HEAD} '${parked}'\n${after}\n${railWarn}\necho "NOTE=$ACTION_NOTE"\necho "NOTICES=$NOTICES CLOSES=$CLOSES"`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              REPO: 'QwenLM/qwen-code',
              AUTOFIX_BOT: 'qwen-code-dev-bot',
              SKIP_LABEL: 'autofix/skip',
              NEEDS_HUMAN_LABEL: 'autofix/needs-human',
              MAX_NOOP_CLOSES_PER_TICK: '3',
              NOOP_NOTICE_GRACE_SEC: graceSec,
              NOOP_NOTICE_MAX_AGE_SEC: '86400',
              NOW_EPOCH: String(NOW),
              ACTIONS_TOKEN: 'workflow-token',
              GITHUB_TOKEN: 'bot-pat',
              RUNS_FAIL: runsFail,
              JOBS_FAIL: String(jobsFail),
              DRY_RUN: dryRun,
              GH_LOG: join(dir, 'gh.log'),
              FIX: dir,
              LIVE_OUT: live,
              LIVE_FAIL: String(liveFail),
              COMMENTS_FAIL: String(commentsFail),
              LABELS_FAIL: String(labelsFail),
              CLOSE_RC: String(closeRc),
              COMMENT_RC: String(commentRc),
            },
            encoding: 'utf8',
          },
        );
        const log = existsSync(join(dir, 'gh.log'))
          ? readFileSync(join(dir, 'gh.log'), 'utf8').split('\n')
          : [];
        return {
          note: out.match(/^NOTE=(.*)$/m)?.[1],
          counters: out
            .match(/^NOTICES=(\d+) CLOSES=(\d+)$/m)
            ?.slice(1)
            .join('/'),
          writes: log.filter((l) => /^pr (comment|close) /.test(l)),
          calls: log.filter(Boolean).length,
          views: log.filter((l) => l.startsWith('pr view ')).length,
          out,
          warnings: [...out.matchAll(/^::warning::(.*)$/gm)].map((m) => m[1]),
          // The listings ride the Runs API (R2-2); the jobs reads stay
          // gh run view.
          // 日本語
          // 一覧は Runs API に乗り（R2-2）、ジョブの読み取りは gh run view のまま。
          runReads: log.filter(
            (l) =>
              /^run view /.test(l) ||
              l.startsWith('api repos/QwenLM/qwen-code/actions/workflows/'),
          ).length,
          runOrder: log
            .filter(
              (l) =>
                /^run view /.test(l) ||
                l.startsWith('api repos/QwenLM/qwen-code/actions/workflows/'),
            )
            .map((l) => (l.startsWith('run view ') ? 'view' : 'list'))
            .join(','),
          liveReads: log.filter((l) =>
            l.startsWith('api repos/QwenLM/qwen-code/pulls/7 '),
          ).length,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    return {
      run,
      bot,
      human,
      ago,
      HEAD,
      NOTICE,
      CLOSED,
      NOTICED:
        'no-op notice posted — closes on a later tick unless the head moves',
    };
  };

  // 【補足】no-op レバーの基本動作: 1 回目の tick で通知だけを投稿し、十分時間が経った後の tick で
  // 「クローズ → クローズ報告コメント」の順に 2 つの書き込みを行うこと、そして PR ごとに最大 1 回
  // （再オープンされた PR には二度と手を出さない）であることを、leverHarness で検証する。
  it('behaviorally proves the no-op lever notices first, closes later as two ordered writes, and at most once', () => {
    const { run, bot, human, HEAD, NOTICE, CLOSED, NOTICED } = leverHarness();
    // Step 1: no notice on the PR → the bot posts one keyed by the head,
    // bilingual, naming the main the verdict is against and promising only
    // what the code guarantees (R1-3), and closes nothing (no live head read
    // is spent either).
    // 日本語
    // ステップ 1: PR に通知がない → ボットは head をキーにした通知を 1 つ投稿する。通知は 2 言語で、
    // 判定の対象となる main を示し、コードが保証することだけを約束する（R1-3）。何もクローズしない
    // （live な head の読み取りも消費しない）。
    let r = run({});
    expect(r.note).toBe(NOTICED);
    expect(r.counters).toBe('1/0');
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(
      /^pr comment 7 --repo QwenLM\/qwen-code --body 🫥 No-op detected/,
    );
    expect(r.writes[0]).toContain(NOTICE);
    expect(r.writes[0]).toContain('中文说明');
    expect(r.writes[0]).toContain(
      `test merge of head \`${HEAD}\` into \`main\` (as of \`abc123456\`, the \`main\` it was built against)`,
    );
    expect(r.writes[0]).toContain(
      `head \`${HEAD}\` 与 \`main\`（以 \`abc123456\` 为准`,
    );
    expect(r.writes[0]).toContain(
      'closes this PR on a later tick: no sooner than 10 minutes from now, usually within about 20.',
    );
    expect(r.writes[0]).toContain(
      'or the per-tick close cap postpones it, and the `autofix/needs-human` label parks it for a human. To keep it open, add the `autofix/skip` label — the fleet-wide opt-out: the PR leaves the dashboard and every shepherd lever until it is removed.',
    );
    expect(r.writes[0]).toContain(
      '带有 `autofix/needs-human` 标签则交由人工处理。如需保留，请添加 `autofix/skip` 标签（车队级退出开关：标签存续期间，本 PR 不出现在仪表盘上，也不经过任何 shepherd 杠杆）。',
    );
    expect(r.writes[0]).toContain(
      '会在之后的某个 tick 关闭本 PR：最早在 10 分钟之后，通常在约 20 分钟内。',
    );
    expect(r.writes[0]).not.toContain('on its next tick');
    expect(r.writes[0]).not.toContain('%s');
    expect(r.liveReads).toBe(0);
    // The floor in the text is RENDERED from the variable, in both languages.
    // 本文中の下限時間は変数から「描画」され、両言語に入る。
    r = run({ graceSec: '1200' });
    expect(r.writes[0]).toContain('no sooner than 20 minutes from now');
    expect(r.writes[0]).toContain('最早在 20 分钟之后');
    // Step 2: the bot's notice for THIS head is old enough and the head is
    // still the live head of an open PR → close FIRST, then the marker
    // comment as a separate write.
    // 日本語
    // ステップ 2: この head に対するボットの通知が十分古く、head がまだ open な PR の live な head である
    // → 「先に」クローズし、次にマーカー付きコメントを別の書き込みとして投稿する。
    r = run({ comments: [bot(`… ${NOTICE}`)] });
    expect(r.note).toBe('closed as no-op');
    expect(r.counters).toBe('0/1');
    expect(r.writes).toHaveLength(2);
    expect(r.writes[0]).toBe('pr close 7 --repo QwenLM/qwen-code');
    expect(r.writes[1]).toMatch(
      /^pr comment 7 --repo QwenLM\/qwen-code --body 🫥 Closed as a no-op/,
    );
    expect(r.writes[1]).toContain(CLOSED);
    expect(r.writes[1]).toContain('中文说明');
    expect(r.writes[1]).toContain('into `main` (as of `abc123456`)');
    expect(r.writes[1]).toContain(
      `将 head \`${HEAD}\` 合入 \`main\`（以 \`abc123456\` 为准）`,
    );
    expect(r.writes[1]).toContain('closes a PR as a no-op only once');
    expect(r.writes[1]).toContain('只会按空壳关闭一次');
    expect(r.writes[1]).not.toContain('%s');
    expect(r.liveReads).toBe(1);
    // A failed close posts NO closing comment — it would be false text,
    // re-posted every tick.
    // 日本語
    // クローズに失敗したらクローズ報告コメントは投稿しない — 偽の文言になり、毎 tick 再投稿されるから。
    r = run({ comments: [bot(NOTICE)], closeRc: 1 });
    expect(r.note).toBe('no-op close FAILED — will retry next tick');
    expect(r.counters).toBe('0/0');
    expect(r.writes).toEqual(['pr close 7 --repo QwenLM/qwen-code']);
    // A lost closing comment after a real close still counts the close.
    // クローズは成功しコメントだけが失われた場合でも、クローズは数える。
    r = run({ comments: [bot(NOTICE)], commentRc: 1 });
    expect(r.note).toBe(
      'closed as no-op — the closing comment FAILED to post (the close stands)',
    );
    expect(r.counters).toBe('0/1');
    // AT MOST ONCE per PR (R1-1): the probe read the PR's own close events;
    // a PR that was closed before — by this lever, by triage, by anyone — is
    // open again only because a human reopened it: hands off at any head,
    // spending no further read and no write. It does not depend on the
    // closing comment having been posted, and an UNKNOWN answer hands off
    // too (fail closed).
    // 日本語
    // PR ごとに「最大 1 回」（R1-1）: プローブは PR 自身のクローズイベントを読んだ。過去に
    // クローズされた PR — このレバーでも、トリアージでも、誰によっても — が open なのは、
    // 人間が再オープンしたからにほかならない: どの head でも手を引き、それ以上の読み取りも
    // 書き込みもしない。これはクローズ報告コメントが投稿されたかどうかに依存せず、
    // 「不明」な回答でも手を引く（fail closed）。
    for (const reopened of ['true', '']) {
      r = run({ comments: [bot(NOTICE)], reopened });
      expect(r.note).toBe('closed before and reopened — left to a human');
      expect(r.calls).toBe(0);
    }
    r = run({ reopened: 'true' });
    expect(r.calls).toBe(0);
    // Comments GitHub returns with a null body or a deleted author do not
    // break the history read.
    // 日本語
    // GitHub が body が null のコメントや、投稿者が削除されたコメントを返しても、履歴の読み取りは壊れない。
    r = run({
      comments: [
        { user: null, created_at: '2026-09-01T00:00:00Z', body: null },
        {
          user: { login: 'qwen-code-dev-bot' },
          created_at: '2026-09-01T00:00:00Z',
          body: null,
        },
        bot(NOTICE),
      ],
    });
    expect(r.note).toBe('closed as no-op');
    // Only the BOT's own notice counts: a human pasting the marker cannot
    // pull the close forward.
    // 日本語
    // 数えるのは「ボット自身の」通知だけ: 人間がマーカーを貼り付けてもクローズを早めることはできない。
    r = run({ comments: [human(NOTICE)] });
    expect(r.note).toBe(NOTICED);
    expect(r.writes[0]).toMatch(/^pr comment /);
    // A notice for ANOTHER head is stale: a fresh notice, never a close.
    // 「別の」head に対する通知は古い: 新しい通知を出し、クローズはしない。
    r = run({
      comments: [
        bot(`… <!-- fleet-shepherd noop-notice sha=${'b'.repeat(40)} -->`),
      ],
    });
    expect(r.note).toBe(NOTICED);
    expect(r.writes[0]).toMatch(/^pr comment /);
    // The comment history is read across pages (R1-4): 100 older comments
    // fill page 1 and the bot's notice sits on page 2 — it must be seen.
    // 日本語
    // コメント履歴はページをまたいで読まれる（R1-4）: 古いコメント 100 件で 1 ページ目が埋まり、
    // ボットの通知は 2 ページ目にある — それが見えなければならない。
    r = run({
      pages: [
        Array.from({ length: 100 }, (_, i) => human(`comment ${i}`)),
        [bot(NOTICE)],
      ],
    });
    expect(r.note).toBe('closed as no-op');
    // Dry-run performs no write on either step.
    // dry-run ではどちらのステップでも書き込みを行わない。
    r = run({ comments: [bot(NOTICE)], dryRun: 'true' });
    expect(r.writes).toHaveLength(0);
    r = run({ dryRun: 'true' });
    expect(r.writes).toHaveLength(0);
  });

  // 【補足】通知からの経過時間ウィンドウ（下限 = 猶予 graceSec、上限 = 最大年齢）を検証する:
  // 新しすぎればクローズを待ち、古すぎれば通知を出し直し、日時が読めなければ延期する。
  it('behaviorally proves the no-op close waits out a notice that is too new and re-posts one that is too old', () => {
    const { run, bot, ago, NOTICE, NOTICED } = leverHarness();
    // The reaction window is enforced on the notice's OWN timestamp (R1-5),
    // in both directions. Too new → defer, spending no live read.
    // 日本語
    // 反応を待つウィンドウは、通知「自身の」タイムスタンプで両方向に強制される（R1-5）。
    // 新しすぎる → 延期し、live 読み取りも消費しない。
    let r = run({ comments: [bot(NOTICE, ago(30))] });
    expect(r.note).toBe(
      'no-op notice is 30s old — closes once it is 600s old, unless the head moves',
    );
    expect(r.writes).toHaveLength(0);
    expect(r.calls).toBe(1);
    r = run({ comments: [bot(NOTICE, ago(599))] });
    expect(r.writes).toHaveLength(0);
    r = run({ comments: [bot(NOTICE, ago(600))] });
    expect(r.note).toBe('closed as no-op');
    // A notice from the future (clock skew) is "too new", never a close.
    // 未来の日時の通知（時計のずれ）は「新しすぎる」扱いで、決してクローズしない。
    r = run({ comments: [bot(NOTICE, ago(-3600))] });
    expect(r.writes).toHaveLength(0);
    // Too old → the warning is spent: a fresh notice, not a close…
    // 古すぎる → 警告の効力は切れている: クローズではなく新しい通知…
    r = run({ comments: [bot(NOTICE, ago(30 * 86400))] });
    expect(r.note).toBe(NOTICED);
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(/^pr comment /);
    r = run({ comments: [bot(NOTICE, ago(86400))] });
    expect(r.note).toBe('closed as no-op');
    r = run({ comments: [bot(NOTICE, ago(86401))] });
    expect(r.note).toBe(NOTICED);
    // …and the NEWEST notice for the head is the one that counts.
    // …そしてその head に対する「最新の」通知が数えられる。
    r = run({ comments: [bot(NOTICE, ago(30 * 86400)), bot(NOTICE)] });
    expect(r.note).toBe('closed as no-op');
    r = run({ comments: [bot(NOTICE), bot(NOTICE, ago(30))] });
    expect(r.writes).toHaveLength(0);
    // A notice that exists but cannot be dated defers: never "old enough"
    // (a close), never "absent" (a duplicate notice every tick). The shim
    // keeps GNU's trap — `date -d ""` succeeds with an in-window epoch — so
    // the missing and empty shapes pass ONLY because the lever tests for
    // emptiness itself.
    // 日本語
    // 存在するが日時の読めない通知は延期する: 決して「十分古い」（クローズ）にも「ない」
    // （毎 tick の重複通知）にもしない。シムは GNU の落とし穴 — `date -d ""` はウィンドウ内の
    // エポック秒で成功する — を再現しているので、日時欠落や空のケースが通るのは、
    // レバー自身が空かどうかを検査している場合「だけ」である。
    for (const created_at of [undefined, '', 'garbage-date']) {
      r = run({
        comments: [
          { user: { login: 'qwen-code-dev-bot' }, created_at, body: NOTICE },
        ],
      });
      expect(r.note).toBe(
        'notice timestamp unreadable — fail closed, no close',
      );
      expect(r.writes).toHaveLength(0);
    }
  });

  // 【補足】no-op レバー専用の busy rail（この PR の review-address ジョブが動いているか）を検証する:
  // 全ステータスのランを往復で列挙し、ジョブを読み、この PR のジョブが 1 つでも live なら
  // 両方の書き込みを延期する。読み取りが 1 つでも失敗すれば「不明」として延期する（fail closed）。
  it('behaviorally proves the no-op lever’s busy rail reads the autofix runs that ARE live, all of them, and fails closed', () => {
    const { run, bot, NOTICE } = leverHarness();
    let r;
    // A live review-address job for THIS PR defers BOTH writes — whatever
    // state its run is in (running, queued behind a runner, pending in a
    // concurrency group) — and the lever finds it by listing the runs that
    // ARE live, not by looking through a window of recent ones.
    // 日本語
    // この PR の live な review-address ジョブは「両方の」書き込みを延期させる — そのランが
    // どの状態でも（実行中、ランナー待ちのキュー、concurrency グループで pending）— そしてレバーは、
    // 最近のランのウィンドウを見るのではなく、live な「ラン」を列挙することでそれを見つける。
    const job = (name, status = 'in_progress') => ({ name, status });
    const BUSY = 'review-address in flight — deferring the no-op lever';
    for (const status of ['in_progress', 'queued', 'pending']) {
      for (const comments of [[bot(NOTICE)], []]) {
        r = run({
          comments,
          // Production is a matrix: one run holds several live address
          // jobs, more runs follow it, and other statuses hold other PRs.
          // THIS PR's job is read FIRST of all of them, so an accumulator
          // that keeps only the last job, or resets per run, cannot pass.
          // 日本語
          // 本番はマトリックス: 1 つのランが複数の live な address ジョブを持ち、さらに他のランが続き、
          // 他のステータスは他の PR を持つ。この PR のジョブはその中で「最初に」読まれるので、
          // 最後のジョブだけを残す、あるいはランごとにリセットするような集計は通らない。
          liveRuns: {
            [status]: [
              { id: 900, jobs: [job('route', 'completed')] },
              {
                id: 901,
                jobs: [
                  reviewAddressJob(7, status),
                  reviewAddressJob(12117, status),
                  reviewAddressJob(11679, status),
                ],
              },
              {
                id: 906,
                jobs: [reviewAddressJob(11989)],
              },
            ],
            requested: [
              {
                id: 907,
                jobs: [reviewAddressJob(5, 'queued')],
              },
            ],
          },
        });
        expect(r.note).toBe(BUSY);
        expect(r.writes).toHaveLength(0);
        expect(r.views).toBe(0);
        // The sweep lists every status out and back (nine listings) before
        // the first jobs read, and reads each run once although the second
        // pass lists it again.
        // 日本語
        // 巡回は最初のジョブ読み取りの前に、すべてのステータスを往復で列挙し（9 回の一覧取得）、
        // 2 回目のパスで再び列挙されたランも、読むのは 1 回だけ。
        expect(r.runOrder).toBe(`${'list,'.repeat(9)}view,view,view,view`);
      }
    }
    // …and when THIS PR's job is the LAST of its run's jobs, so stopping at a
    // run's first address job cannot pass either.
    // 日本語
    // …そしてこの PR のジョブがランのジョブの「最後」にある場合 — ランの最初の address ジョブで
    // 止める実装も通らない。
    r = run({
      comments: [bot(NOTICE)],
      liveRuns: {
        in_progress: [
          {
            id: 908,
            jobs: [
              reviewAddressJob(12117),
              reviewAddressJob(11679),
              reviewAddressJob(7),
            ],
          },
        ],
      },
    });
    expect(r.note).toBe(BUSY);
    expect(r.writes).toHaveLength(0);
    // A job for ANOTHER PR (token match, not substring: 17 is not 7), or a
    // job for this PR that already completed, does not defer.
    // 日本語
    // 「別の」PR のジョブ（部分一致ではなくトークン一致: 17 は 7 ではない）や、この PR のジョブでも
    // 既に完了しているものは延期させない。
    r = run({
      comments: [bot(NOTICE)],
      liveRuns: {
        in_progress: [
          {
            id: 902,
            jobs: [reviewAddressJob(17), reviewAddressJob(7, 'completed')],
          },
        ],
      },
    });
    expect(r.note).toBe('closed as no-op');
    // …and the rail's SUCCESSFUL answer is loud (R2-5): the tick log names
    // the PRs it defers for, like the sibling busy line — a deferral that
    // lasts days must not leave "which run holds it?" unanswerable.
    // 日本語
    // …そして rail の「成功した」回答は目立つ（R2-5）: tick ログは、兄弟の busy 行と同様に延期対象の
    // PR を示す — 何日も続く延期で「どのランが掴んでいるのか」が答えられない状態にしてはならない。
    r = run({
      comments: [bot(NOTICE)],
      liveRuns: {
        in_progress: [
          { id: 911, jobs: [reviewAddressJob(7), reviewAddressJob(12)] },
        ],
      },
    });
    expect(r.note).toBe(BUSY);
    expect(r.out).toContain(
      '🫥 no-op rail: live review-address for PR(s): 7 12 ',
    );
    // A run that was nowhere on the way out — it changed status between two
    // listings — is caught on the way back.
    // 日本語
    // 行きの一覧のどこにもなかったラン — 2 回の一覧取得の間にステータスが変わった — は帰りで捕まえる。
    r = run({
      comments: [bot(NOTICE)],
      liveRunsSecondPass: {
        in_progress: [
          {
            id: 909,
            jobs: [reviewAddressJob(7)],
          },
        ],
      },
    });
    expect(r.note).toBe(BUSY);
    expect(r.writes).toHaveLength(0);
    // All five not-yet-final statuses are listed, every tick that reaches a
    // write — and ANY failed or unparsable read is unknown busy-state, which
    // defers (fail closed), never "nothing is running".
    // 日本語
    // まだ確定していない 5 つのステータスはすべて、書き込みに到達するすべての tick で列挙される —
    // そして失敗・解析不能な読み取りは 1 つでも busy 状態「不明」となり延期する（fail closed）。
    // 決して「何も実行されていない」にはしない。
    r = run({ comments: [bot(NOTICE)] });
    expect(r.runReads).toBe(9);
    // …but only ONCE per tick: the next PR that needs the answer reuses it.
    // …ただし tick ごとに「1 回だけ」: 答えを必要とする次の PR はそれを再利用する。
    r = run({ comments: [bot(NOTICE)], after: 'noop_must_wait 8 || true' });
    expect(r.note).toBe('closed as no-op');
    expect(r.runReads).toBe(9);
    const UNKNOWN =
      'live autofix runs unreadable — busy-state unknown, deferring the no-op lever';
    for (const broken of [
      // Even the de-duplication of the run ids: if it fails, the rail is
      // unknown, never "nothing is running".
      // 日本語
      // ラン ID の重複排除でさえ: それが失敗すれば rail は不明であって、決して「何も実行されていない」ではない。
      // 【補足】sortFail で偽の `sort` コマンド（常に exit 2）を PATH に置き、この失敗を注入する。
      {
        sortFail: true,
        liveRuns: {
          in_progress: [
            {
              id: 910,
              jobs: [reviewAddressJob(7)],
            },
          ],
        },
      },
      { runsFail: 'in_progress' },
      { runsFail: 'requested' },
      {
        jobsFail: true,
        liveRuns: { queued: [{ id: 903, jobs: [] }] },
      },
      { liveRuns: { queued: [{ id: 904, jobs: '{}' }] } },
      { liveRuns: { queued: [{ id: 905, jobs: 'not json' }] } },
    ]) {
      for (const comments of [[bot(NOTICE)], []]) {
        r = run({ comments, ...broken });
        expect(r.note).toBe(UNKNOWN);
        expect(r.writes).toHaveLength(0);
        expect(r.views).toBe(0);
      }
    }
    // …and the tick-level warning names the rail's own stderr (R2-3): a
    // token that lost Actions scope must not read as the benign full-page
    // case.
    // 日本語
    // …そして tick レベルの警告は rail 自身の stderr を示す（R2-3）: Actions スコープを失ったトークンが
    // 無害なページ満杯ケースのように見えてはならない。
    r = run({ comments: [bot(NOTICE)], runsFail: 'queued' });
    expect(r.note).toBe(UNKNOWN);
    expect(r.warnings.join('\n')).toContain(
      'live autofix runs could not be read this tick',
    );
    expect(r.warnings.join('\n')).toContain(
      'last error: gh: Resource not accessible by integration (HTTP 403)',
    );
  });

  // 【補足】Runs API の 1 ページ（per_page=100）がちょうど満杯なら、それより古いランが
  // 切り捨てられている可能性があるので「不明」として扱い、99 件なら通常どおり読むことを検証する（境界値テスト）。
  it('behaviorally proves a full page of live runs is unknown busy-state, and one short of full is read through', () => {
    const { run, bot, NOTICE } = leverHarness();
    const UNKNOWN =
      'live autofix runs unreadable — busy-state unknown, deferring the no-op lever';
    let r;
    // A FULL page of one status may be a truncated one: unknown, with no
    // jobs read at all. One short of full is read through.
    // 日本語
    // あるステータスの「満杯」のページは切り捨てられたものかもしれない: 不明とし、ジョブは一切読まない。
    // 1 件足りなければ通常どおり読む。
    const manyRuns = (n) =>
      Array.from({ length: n }, (_, i) => ({ id: 2000 + i, jobs: [] }));
    r = run({ comments: [bot(NOTICE)], liveRuns: { queued: manyRuns(100) } });
    expect(r.note).toBe(UNKNOWN);
    expect(r.runOrder).not.toContain('view');
    r = run({ comments: [bot(NOTICE)], liveRuns: { queued: manyRuns(99) } });
    expect(r.note).toBe('closed as no-op');
    expect(r.runReads).toBe(9 + 99);
  });

  // 【補足】no-op レバーが延期すべきあらゆる状態（人間待ちで保留、各種読み取り失敗、
  // 予算切れ、head の移動、他者によるクローズ等）で、書き込みを一切行わないことを網羅的に検証する。
  it('behaviorally proves the no-op lever defers on every parked, unreadable, budgeted or moved state', () => {
    const { run, bot, HEAD, NOTICE, NOTICED } = leverHarness();
    // A PR parked for a human is neither noticed nor closed — not from the
    // snapshot (no read at all), and not from the LIVE labels on either
    // write path (a label applied after enumeration).
    // 日本語
    // 人間待ちで保留（parked）された PR には通知もクローズもしない — スナップショットによる場合
    // （読み取りなし）も、どちらの書き込み経路でも LIVE なラベルによる場合（列挙後に付与されたラベル）も。
    let r = run({ comments: [bot(NOTICE)], parked: 'parked' });
    expect(r.note).toBe(
      'parked (autofix/needs-human) — a no-op, left to the human decision',
    );
    expect(r.calls).toBe(0);
    const PARKED_LIVE =
      'parked (autofix/needs-human, live) — a no-op, left to the human decision';
    r = run({
      comments: [bot(NOTICE)],
      labels: [{ name: 'autofix/needs-human' }],
    });
    expect(r.note).toBe(PARKED_LIVE);
    expect(r.writes).toHaveLength(0);
    expect(r.liveReads).toBe(0);
    r = run({ labels: [{ name: 'autofix/needs-human' }] });
    expect(r.note).toBe(PARKED_LIVE);
    expect(r.writes).toHaveLength(0);
    // The live parked check fails CLOSED, and says so truthfully: a label
    // payload that answered but cannot be parsed stops the write without
    // being worded as a maintainer's label.
    // 日本語
    // live な parked チェックは fail CLOSED で、それを正直に言う: 応答はあったが解析できない
    // ラベルのペイロードは、メンテナーのラベルとは言わずに書き込みを止める。
    r = run({ comments: [bot(NOTICE)], labelsBody: 'not json' });
    expect(r.note).toBe('label payload unparsable — fail closed, no write');
    expect(r.writes).toHaveLength(0);
    r = run({ labelsBody: 'not json' });
    expect(r.note).toBe('label payload unparsable — fail closed, no write');
    expect(r.writes).toHaveLength(0);
    // …and so does a payload that parses but carries no labels LIST, which
    // live_skip alone would have read as "no skip label".
    // 日本語
    // …解析はできるが labels の「リスト」を持たないペイロードも同様。live_skip だけなら
    // これを「skip ラベルなし」と読んでいたはず。
    for (const labelsBody of ['{}', '{"labels":null}', '[]']) {
      r = run({ comments: [bot(NOTICE)], labelsBody });
      expect(r.note).toBe('label payload unparsable — fail closed, no write');
      expect(r.writes).toHaveLength(0);
    }
    // The head moved since the notice → no close (that push would have
    // landed on a closed PR); the notice for the new head follows next tick.
    // 日本語
    // 通知以降に head が動いた → クローズしない（その push はクローズ済みの PR に着地してしまう）。
    // 新しい head に対する通知は次の tick で出る。
    r = run({ comments: [bot(NOTICE)], live: `open ${'c'.repeat(40)}` });
    expect(r.note).toBe(
      'head moved since the notice (now ccccccccc) — re-evaluating next tick',
    );
    expect(r.writes).toHaveLength(0);
    // Closed by someone else meanwhile → nothing to close.
    // その間に他の誰かがクローズした → クローズするものはない。
    r = run({ comments: [bot(NOTICE)], live: `closed ${HEAD}` });
    expect(r.note).toBe('PR no longer open (closed) — nothing to close');
    expect(r.writes).toHaveLength(0);
    // Every unreadable input defers in the fail-closed direction, with NO
    // write: the live head, and the comment history (pipefail carries the gh
    // failure through the jq merge).
    // 日本語
    // 読めない入力はすべて fail closed の方向に延期し、書き込みは「しない」: live な head と、
    // コメント履歴（pipefail が gh の失敗を jq のマージ越しに伝える）。
    r = run({ comments: [bot(NOTICE)], liveFail: true });
    expect(r.note).toBe('live head unreadable — fail closed, no close');
    expect(r.writes).toHaveLength(0);
    // The NOTICE also guards on the live state and head riding live_skip's
    // one read (R2-4): a PR a human closed or pushed to since the fleet
    // snapshot must not get a comment promising a close that will never
    // come — and no second live read is spent.
    // 日本語
    // 「通知」も、live_skip の 1 回の読み取りに乗る live な state と head でガードする（R2-4）:
    // フリートのスナップショット以降に人間がクローズまたは push した PR に、決して来ないクローズを
    // 約束するコメントを書いてはならない — そして 2 回目の live 読み取りは消費しない。
    r = run({
      labelsBody: JSON.stringify({
        labels: [],
        state: 'CLOSED',
        headRefOid: HEAD,
      }),
    });
    expect(r.note).toBe('PR no longer open at this head — no notice');
    expect(r.writes).toHaveLength(0);
    expect(r.views).toBe(1);
    expect(r.liveReads).toBe(0);
    r = run({
      labelsBody: JSON.stringify({
        labels: [],
        state: 'OPEN',
        headRefOid: 'b'.repeat(40),
      }),
    });
    expect(r.note).toBe('PR no longer open at this head — no notice');
    expect(r.writes).toHaveLength(0);
    r = run({ comments: [bot(NOTICE)], commentsFail: true });
    expect(r.note).toBe('marker read failed — deferring the no-op lever');
    expect(r.writes).toHaveLength(0);
    expect(r.views).toBe(0);
    // A page that is not a comment array (the marks jq then fails) is the
    // same deferral — and, because the lever runs in the loop BODY under
    // errexit, the assignment must sit inside the condition or a garbled
    // page would abort the whole tick instead of deferring one PR.
    // 日本語
    // コメント配列でないページ（marks の jq が失敗する）も同じ延期になる — そしてレバーはループ
    // 「本体」で errexit（set -e）の下で実行されるので、代入は条件式の中に置かなければならない。
    // さもないと壊れたページ 1 つで、PR 1 件の延期ではなく tick 全体が中断してしまう。
    // 【補足】bash の set -e は if の条件部で失敗したコマンドでは終了しない。そのため
    // `if ! x="$(...)"; then` の形にすると、失敗を安全に分岐として扱える。
    r = run({ comments: { message: 'boom' } });
    expect(r.note).toBe('marker read failed — deferring the no-op lever');
    expect(r.writes).toHaveLength(0);
    // The budget is checked BEFORE the live label read and the live head
    // read — an exhausted tick spends no more API calls…
    // 日本語
    // 予算は live なラベル読み取りと live な head 読み取りの「前」に確認される —
    // 使い切った tick はそれ以上 API 呼び出しを消費しない…
    r = run({ comments: [bot(NOTICE)], closes: '3' });
    expect(r.note).toBe('close budget reached this tick');
    expect(r.views).toBe(0);
    expect(r.liveReads).toBe(0);
    expect(r.runReads).toBe(0);
    expect(r.writes).toHaveLength(0);
    // …and it caps CLOSES only (R1-6): notices are uncapped, so an exhausted
    // close budget still posts the first notice (and no close).
    // 日本語
    // …そして上限があるのはクローズ「だけ」（R1-6）: 通知には上限がないので、クローズ予算を使い切っても
    // 最初の通知は投稿される（クローズはしない）。
    r = run({ closes: '3' });
    expect(r.note).toBe(NOTICED);
    expect(r.counters).toBe('1/3');
    expect(r.writes).toHaveLength(1);
    expect(r.writes[0]).toMatch(/^pr comment /);
    // The live label recheck precedes BOTH writes, reason-aware, and an
    // unreadable label state fails closed.
    // 日本語
    // live なラベルの再確認は「両方の」書き込みの前にあり、理由を区別し、ラベル状態が読めなければ fail closed。
    r = run({ comments: [bot(NOTICE)], labels: [{ name: 'autofix/skip' }] });
    expect(r.note).toBe(
      'autofix/skip present (live) — consent withdrawn, no no-op close',
    );
    expect(r.writes).toHaveLength(0);
    r = run({ labels: [{ name: 'autofix/skip' }] });
    expect(r.note).toBe(
      'autofix/skip present (live) — consent withdrawn, no no-op notice',
    );
    expect(r.writes).toHaveLength(0);
    r = run({ labelsFail: true });
    expect(r.note).toBe(
      'label state unreadable — fail closed, no no-op notice',
    );
    expect(r.writes).toHaveLength(0);
    r = run({ comments: [bot(NOTICE)], labelsFail: true });
    expect(r.note).toBe('label state unreadable — fail closed, no no-op close');
    expect(r.writes).toHaveLength(0);
    // A failed notice post never counts and is retried next tick.
    // 通知の投稿に失敗しても数えず、次の tick で再試行する。
    r = run({ commentRc: 1 });
    expect(r.note).toBe('no-op notice post FAILED — will retry next tick');
    expect(r.counters).toBe('0/0');
  });

  // 【補足】プローブが答えを返さなかったとき、ダッシュボードの行に「どの」非回答だったか
  // （テストマージ未構築か、プローブ失敗か）を表示すること、他のレバーが書いた行には追記することを検証する。
  it('behaviorally proves the row says WHICH non-answer the probe gave, on an idle row and on a busy one', () => {
    const tail = workflow.match(
      /( {12}PROBE_NOTE=''\n[\s\S]*?\n {12}fi)\n\n {12}echo "🐑/,
    )?.[1];
    expect(tail).toBeTruthy();
    const note = (state, action) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -eo pipefail\nNOOP_STATE='${state}'\nACTION_NOTE='${action}'\n${tail}\nprintf '%s' "$ACTION_NOTE"`,
        ],
        { encoding: 'utf8' },
      );
    // An otherwise idle row (the placeholder dash) is REPLACED by the note…
    // それ以外は暇な行（プレースホルダーのダッシュ）は、メモで「置き換え」られる…
    expect(note('no-test-merge', '—')).toBe(
      'no test merge yet — no-op probe deferred this tick',
    );
    expect(note('head-moved', '—')).toBe(
      'head moved since the fleet snapshot — no-op probe deferred this tick',
    );
    expect(note('api-failure', '—')).toBe(
      'no-op probe FAILED (api-failure) — close lever deferred this tick',
    );
    // …and a row another lever already wrote on gets it APPENDED.
    // …そして他のレバーが既に書いた行には「追記」される。
    expect(note('unparsable', 'synced with main')).toBe(
      'synced with main · no-op probe FAILED (unparsable) — close lever deferred this tick',
    );
    // A probe that answered (or never ran) leaves the row alone.
    // 答えたプローブ（あるいは実行されなかったプローブ）は行に手を付けない。
    for (const state of ['', 'noop', 'changes']) {
      expect(note(state, '—')).toBe('—');
      expect(note(state, 'synced with main')).toBe('synced with main');
    }
  });
});

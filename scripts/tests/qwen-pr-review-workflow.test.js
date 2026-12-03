/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: GitHub Actions ワークフロー .github/workflows/qwen-code-pr-review.yml
// （Qwen Code による自動 PR レビュー）の「契約」を固定する巨大なメタテスト（vitest）。
// 大きく 2 種類の検証がある:
// 1. 静的検証: YAML を parse して runs-on / if: / env: / steps の文字列が期待どおりか固定（pin）
//    する。
// 2. 実行検証（replay）: run: ブロックの bash を抜き出し、qwen・gh・timeout・sleep・date などを
//    スタブ（偽コマンド）に差し替えた一時ディレクトリで実際の bash に実行させ、
//    終了コードや出力を確かめる。
// コメント中の「R4-1」「R19-1」などは過去のレビューラウンドで指摘された不具合の番号で、
// その回帰を防ぐテストであることを示す。AGENTS.md の方針により、ワークフロー YAML を変更したら
// このテストも更新する必要がある。関連: scripts/tests/workflow-helpers.js（bracketOf
// など共通ヘルパー）。
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { parse } from 'yaml';
import { arePermissionBitsEnforced } from '../../packages/cli/src/test-utils/permission-bits.js';
import { bracketOf } from './workflow-helpers.js';

const workflow = readFileSync(
  '.github/workflows/qwen-code-pr-review.yml',
  'utf8',
);
const workflowsDir = '.github/workflows';
const workflowFiles = readdirSync(workflowsDir).filter((f) =>
  /\.ya?ml$/.test(f),
);

// The gates compare the requested reviewer against this repository-variable
// expression; the literal remains the offline fallback.
//
// 日本語
// ゲートは「レビュー依頼された相手（requested reviewer）」をこのリポジトリ変数の式と比較する。
// リテラル値は（変数が未設定の）オフライン時のフォールバックとして残している。
const botLogin = 'qwen-code-review-bot';
const botLoginExpression = `(vars.REVIEW_BOT_LOGIN || '${botLogin}')`;

// The supersede kill dir is minted under RUNNER_TEMP with a fixed prefix and
// never exported (R4-1), so the replay's forge stub can only DISCOVER it by
// listing that prefix. The two literals live in different files; renaming one
// side alone leaves the stub globbing nothing, the forged kill record never
// lands, and the refusal replay goes vacuously green. Derive the production
// prefix from the workflow text and pin the stub glob to it (the supersede
// suite asserts the pair).
//
// 日本語
// supersede（古いレビューを置き換える処理）の kill ディレクトリは RUNNER_TEMP
// 配下に固定プレフィックスで作られ、
// 環境変数として export されない（R4-1）。そのため replay の偽造スタブは、
// そのプレフィックスを列挙して
// 「探し出す」しかない。2 つのリテラルは別ファイルにあるので、片方だけ名前を変えるとスタブの glob
// が何にもマッチせず、
// 偽造した kill 記録が置かれないまま拒否の replay が「中身のない合格（vacuously green）」
// になってしまう。
// そこで本番のプレフィックスをワークフローの本文から導出し、スタブの glob
// をそれに固定する（対応関係は supersede のテスト群で検証）。
const supersedeKillDirPrefix =
  workflow.match(/SUPERSEDE_KILL_DIR="[^\n]*?\/tmp\}\/([^."]+)\.XXXXXX/)?.[1] ??
  '';
const forgedKillDirGlob = `"\${RUNNER_TEMP}"/qwen-review-supersede-kill.*`;

// Capability probe, not a platform check: the FIFO wedge tests need
// mkfifo(1). vitest.config excludes win32 only, so the merge_group/schedule
// gated test_macos lane runs this suite too, and a host without mkfifo
// would throw ENOENT or vacuously pass (R11-7). Probe PRESENCE, not
// GNU-ness: BSD mkfifo rejects `--help`, so an exit-code probe skipped the
// whole FIFO coverage on every macOS host although macOS ships
// /usr/bin/mkfifo. With no operand both implementations print usage and
// exit non-zero without spawning anything; only ENOENT means "absent".
//
// 日本語
// プラットフォーム判定ではなく機能の有無を調べるプローブ: FIFO が詰まる（wedge）テストには
// mkfifo(1) が必要。
// vitest.config は win32 しか除外しないので、merge_group/schedule で動く test_macos
// レーンでもこのスイートが走る。
// mkfifo の無いホストでは ENOENT で落ちるか、中身のない合格になってしまう（R11-7）。
// 調べるのは GNU 版かどうかではなく「存在するか」: BSD 版 mkfifo は `--help` を拒否するため、
// 終了コードで判定すると
// macOS には /usr/bin/mkfifo があるのに FIFO のテストが全部スキップされていた。
// 引数なしで実行すればどちらの実装も usage を出して非 0 で終わり、何も生成しない。ENOENT
// だけが「無い」を意味する。
const hasMkfifo = (() => {
  const probe = spawnSync('mkfifo', [], { stdio: 'ignore' });
  return probe.error?.code !== 'ENOENT';
})();

// The truthful id(1) for the watcher-replay pin: production captures it
// before the $proxy_bin prepend; a hardcoded path is not portable to the
// BSD lane, so resolve it once like the mkfifo probe above.
//
// 日本語
// ウォッチャー replay の固定（pin）に使う本物の id(1) のパス。本番は $proxy_bin を PATH
// の先頭に足す前にこれを取得する。
// パスをハードコードすると BSD レーンで動かないので、上の mkfifo プローブと同様に 1
// 回だけ解決しておく。
const realIdPath = (() => {
  try {
    return execFileSync('bash', ['-c', 'command -v id'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'id';
  }
})();

// The truthful path of a utility production captures before the $proxy_bin
// prepend — realIdPath's portability rationale, for the rest of the sweep.
//
// 日本語
// 本番が $proxy_bin を PATH 先頭に足す前に取得するユーティリティの本当のパス。
// realIdPath と同じ移植性の理由を、他のユーティリティ全般に適用したもの。
function realUtilityPath(name) {
  try {
    return execFileSync('bash', ['-c', `command -v "${name}"`], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

// The review lane exports the production QWEN_CI_REAL_* captures into the
// reviewed agent's environment, and every replay harness below spreads
// process.env: inherited, a capture resolves a replayed
// `"${QWEN_CI_REAL_X:-x}"` read to the REAL utility instead of the
// bin-planted stub — the FIFO wedge tests then pass without a FIFO ever
// being swapped in, and a bound-removing regression ships green on exactly
// the lane the suite is documented to run on (R28-1). Neutralize EVERY
// inherited capture up front (empty reads as unset to the :- fallbacks,
// restoring PATH-stub resolution); the per-harness pins after the spread
// still override. A sweep, not a name list: the next capture production
// adds must not reopen the door.
//
// 日本語
// レビューのレーンは本番の QWEN_CI_REAL_* 取得値を、レビュー対象エージェントの環境に export
// している。
// 下の replay ハーネスはすべて process.env を展開（spread）して引き継ぐため、そのままだと replay
// 中の
// `"${QWEN_CI_REAL_X:-x}"` 参照が bin に置いたスタブではなく「本物」
// のユーティリティに解決されてしまう。
// すると FIFO の詰まりテストは FIFO が一度も差し替えられないまま合格し、境界（bound）を外す回帰が
// このスイートの想定レーンでそのまま通ってしまう（R28-1）。
// そこで最初に「継承した取得値をすべて」無効化する（空文字は :-
// フォールバックでは未設定扱いになり、PATH のスタブ解決に戻る）。
// spread の後に書く各ハーネス固有の pin は引き続き上書きできる。
// 名前の列挙ではなく全件スイープにしているのは、
// 本番が今後追加する取得値で再び穴が開かないようにするため。
// 【補足】Object.fromEntries + filter で「QWEN_CI_REAL_ で始まる環境変数を全部 ''
// にしたオブジェクト」を作る。
function neutralizedRealPins() {
  return Object.fromEntries(
    Object.keys(process.env)
      .filter((k) => k.startsWith('QWEN_CI_REAL_'))
      .map((k) => [k, '']),
  );
}

// The CEDE kill-scope replay signals real processes, so it needs a real
// pkill(1) plus the real pgrep(1) that resolves the process group the
// escalation signals (R25-1). Capability probe, not a platform check
// (R11-7's rationale).
//
// 日本語
// CEDE（譲渡）の kill 範囲を確かめる replay は実際のプロセスにシグナルを送るため、本物の pkill(1)
// と、
// エスカレーションでシグナルを送るプロセスグループを解決する本物の pgrep(1) が必要（R25-1）。
// プラットフォーム判定ではなく機能プローブにしているのは R11-7 と同じ理由。
const realPkillPath = realUtilityPath('pkill');
const realPgrepPath = realUtilityPath('pgrep');

// 【補足】ランナーのルーティング検証: どのイベント/PR がどのランナープール（常駐の ECS
// セルフホスト or GitHub ホスト型 ubuntu-latest）で動くか、
// および authorize ジョブが「コードを実行しない権限ゲート」であり続けることを固定する。
// 信頼できないフォークのコードがシークレットを持つ常駐プールに届かないことが目的。
describe('qwen pr review runner routing', () => {
  it('isolates the long-running review job on the schedule-sized review pool', () => {
    // Review and autofix use separate runner pools.
    // レビューと autofix は別々のランナープールを使う。
    const runsOn = String(parse(workflow).jobs['review-pr']['runs-on']);

    expect(runsOn).toBe(
      "${{ (github.repository == 'QwenLM/qwen-code' && vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true' && (github.event_name != 'pull_request_target' || github.event.pull_request.head.repo.full_name == github.repository || needs.authorize.outputs.verified_write_permission == 'true')) && fromJSON('[\"self-hosted\", \"linux\", \"x64\", \"ecs-review\"]') || fromJSON('[\"ubuntu-latest\"]') }}",
    );
    expect(runsOn).not.toContain('ecs-qwen');
    expect(runsOn).not.toContain('ecs-agent');
    expect(runsOn).not.toContain('author_association');
    // Untrusted fork pull_request_target payloads never reach the persistent
    // pool; fork PRs whose author has API-verified write+ permission
    // (needs.authorize.outputs.verified_write_permission) share the same trust
    // level as same-repo branches and stay on ecs-review.
    //
    // 日本語
    // 信頼できないフォークからの pull_request_target ペイロードは、常駐（persistent）
    // プールには決して届かない。
    // 作者が API で write 以上の権限を確認済み（needs.authorize.outputs.verified_write_permission）
    // のフォーク PR は、
    // 同一リポジトリのブランチと同じ信頼レベルとして ecs-review に残る。
    expect(runsOn).toContain(
      "github.event_name != 'pull_request_target' || github.event.pull_request.head.repo.full_name == github.repository || needs.authorize.outputs.verified_write_permission == 'true'",
    );
    expect(runsOn).toContain("vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'");
    expect(runsOn).toContain('fromJSON(\'["ubuntu-latest"]\')');
    // The hosted toolchain setup must fire on every shape the routing sends
    // to ubuntu-latest, and stay in sync with the verified_write_permission clause.
    //
    // 日本語
    // ホスト型（GitHub-hosted）のツールチェーン準備ステップは、ルーティングが ubuntu-latest
    // に送るすべての形で動き、
    // verified_write_permission 条件とも同期していなければならない。
    const setupNode = parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.name === 'Setup Node.js for hosted review',
    );
    expect(setupNode.if).toContain(
      "(github.event_name == 'pull_request_target' && github.event.pull_request.head.repo.full_name != github.repository && needs.authorize.outputs.verified_write_permission != 'true')",
    );
  });

  it('routes the command gate, review triggers, and write-access fork PRs to ECS, keeps the untrusted fork guard', () => {
    // authorize is the write-permission gate for /review and /resolve. It
    // loads CI_BOT_PAT but checks out nothing and runs no agent. Same-repo
    // PRs, API-verified write-access fork PRs (precheck-pr
    // verified_write_permission), and comment/review/dispatch command triggers
    // route to ECS; unverified pull_request_target fork PRs stay on
    // ubuntu-latest.
    //
    // 日本語
    // authorize は /review と /resolve 用の書き込み権限ゲート。CI_BOT_PAT を読み込むが、
    // 何もチェックアウトせず
    // エージェントも実行しない。同一リポジトリの PR、API で write 権限を確認済みのフォーク
    // PR（precheck-pr の
    // verified_write_permission）、コメント/レビュー/dispatch によるコマンド起動は ECS
    // にルーティングされ、
    // 未確認の pull_request_target フォーク PR は ubuntu-latest に残る。
    const parsed = parse(workflow);
    const runsOn = String(parsed.jobs['authorize']['runs-on']);

    expect(runsOn).toBe(
      "${{ (github.repository == 'QwenLM/qwen-code' && vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true' && ((github.event.pull_request && (github.event.pull_request.head.repo.full_name == github.repository || needs.precheck-pr.outputs.verified_write_permission == 'true')) || github.event_name == 'issue_comment' || github.event_name == 'pull_request_review' || github.event_name == 'pull_request_review_comment' || github.event_name == 'workflow_dispatch')) && fromJSON('[\"self-hosted\", \"linux\", \"x64\", \"ecs-qwen\"]') || fromJSON('[\"ubuntu-latest\"]') }}",
    );
    expect(runsOn).not.toContain('author_association');
    // verified_write_permission is computed inside Check principal write
    // permission so comment/review triggers resolve the PR author separately
    // from should_review while pull_request_target forwards precheck-pr.
    //
    // 日本語
    // verified_write_permission は「Check principal write permission」ステップの中で計算される。
    // コメント/レビューのトリガーでは should_review とは別に PR 作者を解決し、pull_request_target
    // では precheck-pr の値をそのまま渡す。
    expect(parsed.jobs['authorize'].outputs.verified_write_permission).toBe(
      '${{ steps.principal_permission.outputs.verified_write_permission }}',
    );
    // The command/review events must reach the persistent pool...
    // コマンド/レビューのイベントは常駐プールに届かなければならない…
    expect(runsOn).toContain("github.event_name == 'issue_comment'");
    expect(runsOn).toContain("github.event_name == 'pull_request_review'");
    expect(runsOn).toContain(
      "github.event_name == 'pull_request_review_comment'",
    );
    expect(runsOn).toContain("github.event_name == 'workflow_dispatch'");
    // ...while PR-payload events keep the same-repo / API-verified guard, and
    // the hosted fallback + ECS kill switch stay for untrusted forks / disabled routing.
    //
    // 日本語
    // …一方、PR ペイロードのイベントは同一リポジトリ / API 確認済みのガードを維持し、
    // 信頼できないフォークや
    // ルーティング無効時のためにホスト型フォールバックと ECS のキルスイッチ（kill switch）も残す。
    expect(runsOn).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository',
    );
    expect(runsOn).toContain("vars.MAINTAINER_ECS_RUNNER_DISABLED != 'true'");
    expect(runsOn).toContain('fromJSON(\'["ubuntu-latest"]\')');
    // The ECS routing above is only safe while authorize stays checkout-free:
    // a `uses:` step (e.g. actions/checkout to read a label or config) would
    // execute contributor-authored files on the persistent pool with
    // CI_BOT_PAT in the step env while the expression pin stayed green. Scope
    // to authorize — other jobs in this workflow legitimately check out.
    //
    // 日本語
    // 上の ECS ルーティングが安全なのは authorize がチェックアウトをしない間だけ。`uses:` ステップ
    // （例: ラベルや設定を読むための actions/checkout）があると、式の pin は緑のままなのに、
    // コントリビューターが書いたファイルを CI_BOT_PAT 入りの環境で常駐プール上で実行してしまう。
    // 対象は authorize に限定する（このワークフローの他のジョブは正当にチェックアウトする）。
    const authorizeJob = parse(workflow).jobs['authorize'];
    expect(authorizeJob.steps.every((s) => s.uses === undefined)).toBe(true);
    // Pin the run: half of the premise too: the step inventory is exactly
    // the one permission step, and no event value is spliced into the shell
    // — everything must keep arriving through env:. A run-only debug step
    // interpolating github.event.comment.body adds no `uses:` key and would
    // slip past the assertion above.
    //
    // 日本語
    // 前提の run: 側も固定する: ステップ構成はその権限ステップ 1 つだけで、
    // イベント値をシェルに直接埋め込まない
    // （すべて env: 経由で渡す）。github.event.comment.body を展開する run だけのデバッグステップは
    // `uses:` キーを持たないので、上のアサーションをすり抜けてしまうため。
    expect(authorizeJob.steps.map((s) => s.name)).toEqual([
      'Check principal write permission',
    ]);
    for (const s of authorizeJob.steps) {
      expect(String(s.run ?? '')).not.toContain('${{');
    }
    // On the persistent pool the step must also pin gh's config resolution:
    // GH_HOST plus a private, guarded GH_CONFIG_DIR, like qwen-autofix.yml's
    // route/review-scan. Without them a planted shared ~/.config/gh
    // (http_unix_socket) receives CI_BOT_PAT and can forge the permission
    // response that downstream jobs consume as should_review.
    //
    // 日本語
    // 常駐プール上では、このステップは gh の設定解決も固定しなければならない: qwen-autofix.yml の
    // route/review-scan と同様に
    // GH_HOST と、専用でガード付きの GH_CONFIG_DIR を設定する。これが無いと、仕込まれた共有の
    // ~/.config/gh
    // （http_unix_socket）が CI_BOT_PAT を受け取り、後続ジョブが should_review
    // として使う権限レスポンスを偽造できてしまう。
    const authorizeStep = authorizeJob.steps.find(
      (s) => s.id === 'principal_permission',
    );
    // Evaluate the live (comment-stripped) lines, not mere substrings: an
    // unguarded `export GH_CONFIG_DIR="$(mktemp ...)"` one-liner (a failed
    // mktemp then leaves it empty and gh falls back to the shared config) or
    // a preamble relocated below the first gh call must both red this test.
    //
    // 日本語
    // 単なる部分文字列ではなく、実際に動く（コメントを除いた）行で評価する: ガードなしの
    // `export GH_CONFIG_DIR="$(mktemp ...)"` 1 行（mktemp が失敗すると空になり gh
    // は共有設定に戻る）や、
    // 最初の gh 呼び出しより下に移された前処理は、どちらもこのテストを赤にしなければならない。
    const live = String(authorizeStep.run)
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    // Fail-closed guarded mint in the sibling route/review-scan shape.
    // 兄弟ジョブ route/review-scan と同じ形の、失敗時は閉じる（fail-closed）ガード付き作成。
    const guard =
      'if ! GH_CONFIG_DIR="$(mktemp -d "${RUNNER_TEMP}/authorize-gh-config.XXXXXX")"; then';
    expect(live).toContain('export GH_HOST=github.com');
    expect(live).toContain(guard);
    expect(live).toMatch(/exit 1\n\s*fi\n\s*export GH_CONFIG_DIR\n/);
    // Both pins must be exported BEFORE the first permission API call.
    // 両方の pin は最初の権限 API 呼び出しより「前」に export されていなければならない。
    const api = live.indexOf(
      'gh api "repos/${GITHUB_REPOSITORY}/collaborators/',
    );
    expect(api).toBeGreaterThan(-1);
    expect(live.indexOf('export GH_HOST=github.com')).toBeLessThan(api);
    expect(live.indexOf(guard)).toBeLessThan(api);
    // The body must execute no repository code: on the pool the cwd is the
    // reused $GITHUB_WORKSPACE, which other lanes fill with contributor
    // files, so a relative-path or interpreter invocation here would run a
    // planted file with CI_BOT_PAT in the environment.
    //
    // 日本語
    // 本文はリポジトリのコードを一切実行してはならない: プール上の cwd は使い回しの
    // $GITHUB_WORKSPACE で、
    // 他のレーンがコントリビューターのファイルで埋めている。ここで相対パスやインタプリタを呼ぶと、
    // 仕込まれたファイルを CI_BOT_PAT 入りの環境で実行してしまう。
    expect(live).not.toMatch(/(^|[\s;&|(`'"])(\.{1,2}\/)/m);
    expect(live).not.toMatch(
      /(^|[\s;&|(`])(?:[^\s;&|()`'"]*\/)?(source|bash|sh|node|python[0-9.]*|npx|npm|pnpm|yarn)(\s|$)/m,
    );
  });

  it('computes verified_write_permission separately from should_review across pull_request_target, comment, and review events (replayed)', () => {
    const authorizeStep = parse(workflow).jobs['authorize'].steps.find(
      (s) => s.id === 'principal_permission',
    );
    // 【補足】runAuth は authorize ジョブの権限判定ステップ（id: principal_permission）の bash を、
    // 偽の gh と一時ディレクトリで実行し、
    // $GITHUB_OUTPUT に書かれた should_review / verified_write_permission を読み取るヘルパー。下の
    // 1〜5 の各シナリオで使う。
    const runAuth = ({
      eventName,
      prAction = '',
      commentUser = '',
      reviewUser = '',
      sender = '',
      prAuthor = '',
      precheckVerifiedWrite = '',
      permissionsByUser = {},
    }) => {
      const dir = mkdtempSync(join(tmpdir(), 'qwen-review-auth-'));
      try {
        const binDir = join(dir, 'bin');
        const runnerTemp = join(dir, 'temp');
        const outputFile = join(dir, 'github-output');
        const summaryFile = join(dir, 'github-summary');
        const callLog = join(dir, 'calls.log');
        mkdirSync(binDir);
        mkdirSync(runnerTemp);
        writeFileSync(outputFile, '');
        writeFileSync(summaryFile, '');
        writeFileSync(callLog, '');

        const cases = Object.entries(permissionsByUser)
          .map(
            ([u, p]) =>
              `  repos/QwenLM/qwen-code/collaborators/${u}/permission) printf '%s\\n' ${JSON.stringify(p)}; exit 0 ;;`,
          )
          .join('\n');
        writeFileSync(
          join(binDir, 'gh'),
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(callLog)}
case "$2" in
${cases}
  *) printf 'HTTP 404: Not Found\\n' >&2; exit 1 ;;
esac
`,
        );
        chmodSync(join(binDir, 'gh'), 0o755);

        const res = spawnSync(
          '/bin/bash',
          ['--noprofile', '--norc', '-c', authorizeStep.run],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH ?? ''}`,
              RUNNER_TEMP: runnerTemp,
              GITHUB_REPOSITORY: 'QwenLM/qwen-code',
              GITHUB_OUTPUT: outputFile,
              GITHUB_STEP_SUMMARY: summaryFile,
              GH_TOKEN: 'stub-token',
              EVENT_NAME: eventName,
              PR_ACTION: prAction,
              COMMENT_USER: commentUser,
              REVIEW_USER: reviewUser,
              SENDER: sender,
              PR_NUMBER: '42',
              PRECHECK_VERIFIED_WRITE: precheckVerifiedWrite,
              PR_AUTHOR: prAuthor,
            },
          },
        );
        const outputs = Object.fromEntries(
          readFileSync(outputFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => l.split('=', 2)),
        );
        const calls = readFileSync(callLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean);
        return { status: res.status, outputs, calls };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // 1. Maintainer requests review on an external fork PR: should_review=true,
    //    verified_write_permission stays false (never promoted from requester).
    //
    // 日本語
    // 1. メンテナーが外部フォーク PR にレビューを依頼: should_review=true、
    //    verified_write_permission は false のまま（依頼者の権限から昇格させない）。
    const reqExternal = runAuth({
      eventName: 'pull_request_target',
      prAction: 'review_requested',
      sender: 'maintainer',
      prAuthor: 'outsider',
      precheckVerifiedWrite: 'false',
      permissionsByUser: { maintainer: 'write', outsider: 'none' },
    });
    expect(reqExternal.status).toBe(0);
    expect(reqExternal.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
    });

    // 2. Maintainer comments /review on their own fork PR (review / review_comment / issue_comment):
    //    reuses the principal lookup (1 API call) and emits verified_write_permission=true.
    //
    // 日本語
    // 2. メンテナーが自分のフォーク PR で /review とコメント（review / review_comment /
    //    issue_comment）:
    //    プリンシパル照会（API 呼び出し 1 回）を再利用し、verified_write_permission=true
    //    を出力する。
    for (const [eventName, extra] of [
      ['issue_comment', { commentUser: 'maintainer' }],
      ['pull_request_review', { reviewUser: 'maintainer' }],
      ['pull_request_review_comment', { commentUser: 'maintainer' }],
    ]) {
      const ownFork = runAuth({
        eventName,
        prAuthor: 'maintainer',
        permissionsByUser: { maintainer: 'admin' },
        ...extra,
      });
      expect(ownFork.status, eventName).toBe(0);
      expect(ownFork.outputs, eventName).toEqual({
        should_review: 'true',
        verified_write_permission: 'true',
      });
      expect(ownFork.calls, eventName).toHaveLength(1);
    }

    // 3. Maintainer comments /review on an external or read-only collaborator's fork PR:
    //    should_review=true, verified_write_permission=false (fail-closed).
    //
    // 日本語
    // 3. メンテナーが外部または read 権限のみのコラボレーターのフォーク PR で /review とコメント:
    //    should_review=true、verified_write_permission=false（失敗時は閉じる）。
    for (const [author, perm] of [
      ['outsider', 'none'],
      ['reader', 'read'],
    ]) {
      const extFork = runAuth({
        eventName: 'pull_request_review_comment',
        commentUser: 'maintainer',
        prAuthor: author,
        permissionsByUser: { maintainer: 'write', [author]: perm },
      });
      expect(extFork.status, author).toBe(0);
      expect(extFork.outputs, author).toEqual({
        should_review: 'true',
        verified_write_permission: 'false',
      });
      expect(extFork.calls, author).toHaveLength(2);
    }

    // 4. Maintainer comments /review on another maintainer's fork PR:
    //    both should_review and verified_write_permission are true.
    //
    // 日本語
    // 4. メンテナーが別のメンテナーのフォーク PR で /review とコメント: should_review と
    //    verified_write_permission の両方が true。
    const peerFork = runAuth({
      eventName: 'pull_request_review',
      reviewUser: 'maintainerA',
      prAuthor: 'maintainerB',
      permissionsByUser: { maintainerA: 'write', maintainerB: 'maintain' },
    });
    expect(peerFork.status).toBe(0);
    expect(peerFork.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'true',
    });
    expect(peerFork.calls).toHaveLength(2);

    // 5. workflow_dispatch carries no PR author context: verified_write_permission=false.
    // 5. workflow_dispatch には PR 作者の情報が無い: verified_write_permission=false。
    const dispatch = runAuth({
      eventName: 'workflow_dispatch',
      sender: 'maintainer',
      permissionsByUser: { maintainer: 'admin' },
    });
    expect(dispatch.status).toBe(0);
    expect(dispatch.outputs).toEqual({
      should_review: 'true',
      verified_write_permission: 'false',
    });
  });
});

// 【補足】review-pr ジョブの「Run review」ステップの run: 本文（bash スクリプト文字列）を返す。
// このファイルの多くのテストがここから断片を抜き出して実行・検査する。
function runReviewStep() {
  const doc = parse(workflow);
  const step = doc.jobs['review-pr'].steps.find((s) => s.name === 'Run review');
  return step.run;
}

// Extract the transient-retry loop (run_review_once + the while loop) so the
// real bash is exercised, not a paraphrase.
//
// 日本語
// 一時エラー時のリトライループ（run_review_once と while ループ）を抜き出し、
// 言い換えではなく本物の bash を実行させる。
function retryLoopSource() {
  // js-yaml strips the block scalar's leading indentation, so top-level lines
  // (OUTCOME='' and the while loop's `done`) sit at column 0 — extract between
  // them verbatim and run it as-is.
  //
  // 日本語
  // js-yaml はブロックスカラー（YAML の `|` 文字列）の先頭インデントを取り除くので、
  // トップレベルの行
  // （OUTCOME='' と while ループの `done`）は 0 桁目に来る。その間をそのまま切り出して実行する。
  const run = runReviewStep();
  const start = run.indexOf("OUTCOME=''");
  // Anchor the end on the retry loop's own budget comment, then its `done` —
  // `lastIndexOf('\ndone')` would silently drift to any later loop added to
  // this run block.
  //
  // 日本語
  // 終端はリトライループ自身の予算コメント、その後の `done` を目印にする。`lastIndexOf('\ndone')`
  // だと、
  // この run ブロックに後から追加された別のループへ黙ってずれてしまうため。
  const budget = run.indexOf('# Retry budget:');
  expect(budget).toBeGreaterThan(start);
  const end = run.indexOf('\ndone', budget) + '\ndone'.length;
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return run.slice(start, end);
}

// A forged-date shim for $proxy_bin plants: answers `date -d <ts> +%s` with
// a FUTURE epoch — the hijacked agent's lift of server-side timestamps past
// the supersede window bound (R16-3) — and the bare `+%s` the run's own
// timeline baseline reads with a PAST one, which drops both window bounds and
// admits every event in the timeline (R23-3). Every other call passes
// through; /bin/date keeps that lane-independent.
//
// 日本語
// $proxy_bin に仕込む偽の date シム: `date -d <ts> +%s` には「未来」の epoch
// を返し（乗っ取られたエージェントが
// サーバー側タイムスタンプを supersede ウィンドウの境界より先へずらす攻撃、R16-3）、
// 実行自身のタイムライン基準として
// 読む素の `+%s` には「過去」の値を返す（両方のウィンドウ境界が外れ、
// タイムライン中の全イベントが許可されてしまう、R23-3）。
// それ以外の呼び出しはそのまま通す。/bin/date を使うことでレーンに依存しなくしている。
function forgedDateShim() {
  return (
    [
      '#!/bin/bash',
      'if [ "${1:-}" = "-d" ] && [ "$#" -eq 3 ] && [ "${3:-}" = "+%s" ]; then',
      '  echo $(( $(/bin/date +%s) + 1000 ))',
      '  exit 0',
      'fi',
      'if [ "${1:-}" = "+%s" ]; then',
      '  echo $(( $(/bin/date +%s) - 100000 ))',
      '  exit 0',
      'fi',
      'exec /bin/date "$@"',
    ].join('\n') + '\n'
  );
}

// A timeout(1) stub that ENFORCES the bound, for the replay harnesses: the
// workflow's salvage-signal reads are `timeout 5 head/node ...` opens, and a
// lane without GNU coreutils (macOS) ships no timeout(1) — without the stub
// the bounded-read condition exits 127 instead of resolving (R6-3). Run the
// child, SIGKILL it past the leading duration, exit 124 like the real tool.
// A bare pass-through is not sufficient: a rename-swapped FIFO then blocks
// the open forever.
//
// 日本語
// 境界を「強制する」timeout(1) スタブ（replay ハーネス用）: ワークフローの救済（salvage）
// シグナル読み取りは
// `timeout 5 head/node ...` 形式で、GNU coreutils の無いレーン（macOS）には timeout(1) が無い。
// スタブが無いと境界付き読み取りの条件が解決されず 127 で終わる（R6-3）。
// 子プロセスを実行し、先頭の秒数を過ぎたら SIGKILL して、本物と同じく 124 で終わる。
// 素通しだけでは不十分: rename で差し替えられた FIFO の open が永遠にブロックしてしまうため。
function boundedTimeoutStub() {
  const js =
    'const [dur, ...cmd] = process.argv.slice(1);' +
    'const ms = Math.max(0, Number.parseFloat(dur) || 0) * 1000;' +
    'const child = require("child_process").spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });' +
    'let killed = false;' +
    'const timer = setTimeout(() => { killed = true; try { child.kill("SIGKILL"); } catch (e) {} }, ms);' +
    'child.on("exit", (code, signal) => { clearTimeout(timer); process.exit(killed ? 124 : code === null ? (signal ? 137 : 1) : code); });';
  return `#!/bin/bash\nexec "${process.execPath}" -e '${js}' "$@"\n`;
}

// A reader stub (installed as head AND cat) that rename-swaps a FIFO onto
// its target at open time — the exact check-then-open window a [ -f ] gate
// cannot refuse — then blocks exactly like a real open would (no writer).
// Only a timeout bound resolves the read (R8-10). Shimming both readers
// keeps the wedge witness red even for a regression that swaps the bounded
// `timeout 5 head -c N` back to a bare `cat`.
//
// 日本語
// open の瞬間に対象ファイルへ FIFO を rename で差し替える読み取りスタブ（head と cat
// の両方として設置）。
// [ -f ] のチェックでは拒否できない「確認してから開く」までの隙間を再現し、その後は本物の open
// と同じく
// （書き手がいないので）ブロックする。読み取りを終わらせられるのは timeout の境界だけ（R8-10）。
// 両方の読み取りコマンドを差し替えておけば、境界付きの `timeout 5 head -c N` を素の `cat`
// に戻す回帰でも
// 詰まりの検出が赤のままになる。
function swapAtOpenStub() {
  return (
    [
      '#!/bin/bash',
      'for last in "$@"; do :; done',
      'if [ -n "$last" ] && [ -f "$last" ]; then',
      '  rm -f "$last"',
      '  mkfifo "$last"',
      'fi',
      'exec cat "$last"',
    ].join('\n') + '\n'
  );
}

// Drive the extracted loop with a stub qwen whose stream-json `result` event is
// scripted per attempt, plus stub timeout/sleep so the test is instant.
//
// 日本語
// 抜き出したループを、stream-json の `result` イベントを試行ごとに台本化したスタブ qwen で動かす。
// timeout/sleep もスタブにしてテストを即座に終わらせる。
// 【補足】戻り値は bash の終了コード・出力・各スタブが記録したログ等。下の多くの it()
// がこの関数を使う。
function runScenario(
  scenario,
  {
    timeoutMinutes = 180,
    logPath,
    extraEnv = {},
    armWatcher = false,
    proxyPlants = {},
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'review-retry-'));
  try {
    const bin = join(dir, 'bin');
    const attemptFile = join(dir, 'attempts');
    const durationFile = join(dir, 'durations');
    const promptFile = join(dir, 'prompts');
    writeFileSync(attemptFile, '');
    writeFileSync(durationFile, '');
    writeFileSync(promptFile, '');
    const write = (name, body) => {
      const p = join(bin, name);
      writeFileSync(p, body);
      chmodSync(p, 0o755);
    };
    execFileSync('mkdir', ['-p', bin]);
    // Production prepends the agent-writable $proxy_bin to PATH before the
    // loop (configure_qwen_network); the replay mirrors that layout so a
    // plant there resolves ahead of the bin stubs, exactly like a hijacked
    // agent's (R16-3).
    //
    // 日本語
    // 本番はループ前に、エージェントが書き込める $proxy_bin を PATH
    // の先頭に足す（configure_qwen_network）。
    // replay も同じ配置にして、そこに仕込んだものが bin
    // のスタブより先に解決されるようにする（乗っ取られたエージェントと同じ状況、R16-3）。
    const proxyBin = join(dir, 'proxy-bin');
    execFileSync('mkdir', ['-p', proxyBin]);
    for (const [name, body] of Object.entries(proxyPlants)) {
      const plant = join(proxyBin, name);
      writeFileSync(plant, body);
      chmodSync(plant, 0o755);
    }
    // timeout: record the per-attempt duration (`$2`, e.g. `10800s`) so tests
    // can assert the budget each attempt was given, then drop
    // `--kill-after=Xs` and that duration and exec the rest.
    // `timeout_kill` dies before the agent ever runs; `timeout_partial_line`
    // lets it stream first and only then reports 124, which is what a real
    // `--kill-after` SIGKILL looks like: output already on stdout, cut off
    // mid-line.
    //
    // 日本語
    // timeout: 試行ごとの時間（`$2`、例: `10800s`）
    // を記録して各試行に与えた予算をテストで検証できるようにし、
    // `--kill-after=Xs` とその時間を取り除いて残りを exec する。`timeout_kill`
    // はエージェントが動く前に死ぬ。
    // `timeout_partial_line` は先に出力させてから 124 を返す。これは本物の `--kill-after` による
    // SIGKILL の様子
    // （stdout に出力済みで、行の途中で切れる）と同じ。
    write(
      'timeout',
      [
        '#!/bin/bash',
        // The attempt wrapper always leads with --kill-after; the watcher's
        // bounded signal reads lead with a bare duration (timeout 5 head
        // ...). Record only the attempt budgets — anything else in $DUR
        // would poison the duration assertions.
        //
        // 日本語
        // 試行ラッパーは必ず --kill-after から始まり、
        // ウォッチャーの境界付きシグナル読み取りは素の秒数から始まる
        // （timeout 5 head ...）。記録するのは試行の予算だけ。$DUR
        // に他のものが混ざると時間のアサーションが狂う。
        'case "${1:-}" in',
        '--kill-after*)',
        '  echo "$2" >> "$DUR"',
        '  if [ "${SCENARIO:-}" = "timeout_kill" ]; then exit 124; fi',
        '  shift',
        '  shift',
        '  if [ "${SCENARIO:-}" = "timeout_partial_line" ]; then "$@"; exit 124; fi',
        '  exec "$@"',
        '  ;;',
        '*)',
        '  shift',
        '  exec "$@"',
        '  ;;',
        'esac',
      ].join('\n') + '\n',
    );
    // The retry backoff and the watcher's poll loop are the sleeps in the
    // extraction window (a replay arms the watcher only by armWatcher
    // opt-in — see the AUTO_REVIEW pin below). The opt-in envs turn the
    // backoff into "the watcher cedes while qwen is down" and observe the
    // salvage state the watcher would poll through it.
    //
    // 日本語
    // 抽出範囲にある sleep はリトライのバックオフとウォッチャーのポーリングループの 2 つ（replay
    // がウォッチャーを
    // 起動するのは armWatcher を指定したときだけ。下の AUTO_REVIEW の pin を参照）。
    // オプトインの環境変数を使うと、バックオフを「qwen が止まっている間にウォッチャーが譲る」
    // 状況にでき、
    // またウォッチャーがその間にポーリングで見るはずの救済状態を観測できる。
    write(
      'sleep',
      [
        '#!/bin/bash',
        // The R4-2 witness needs the spent watcher STILL DRAINING its
        // TERM→15s→KILL wind-down when the retry branch probes it, so the
        // wind-down sleep (arg 15) really sleeps in that scenario; a
        // liveness-probed relaunch then skips it and attempt 2 runs
        // unwatched, while kill+wait reaps it and relaunches.
        //
        // 日本語
        // R4-2 の検証には、リトライ分岐が調べる時点で、使い終わったウォッチャーがまだ TERM→15
        // 秒→KILL の終了処理中である必要がある。
        // そのためこのシナリオでは終了処理の sleep（引数 15）を本当に待つ。
        // 生存確認だけで再起動を判断すると再起動を飛ばし
        // 試行 2 が監視なしで走ってしまう。kill+wait なら回収して再起動する。
        'if [ "${SCENARIO:-}" = "retry_watcher_relaunch" ] && [ "${1:-}" = "15" ]; then',
        '  /bin/sleep 0.4',
        'fi',
        'if [ -n "${SUPERSEDE_DURING_BACKOFF:-}" ]; then',
        '  printf "head-b" > "$SUPERSEDE_DURING_BACKOFF"',
        'fi',
        // The observation stands in for the watcher's poll THROUGH the
        // backoff, so it must see the RESET state — gate it on the marker
        // the scenario's attempt-1 stub drops at its exit: no observation
        // during attempt 1 (a watcher's early poll there would race the
        // compose writes), every observation after is post-reset.
        //
        // 日本語
        // この観測はバックオフ中にウォッチャーが行うポーリングの代わりなので、
        // リセット後の状態を見なければならない。
        // シナリオの試行 1 スタブが終了時に置くマーカーで制御する: 試行 1
        // の間は観測しない（そこでのウォッチャーの早いポーリングは
        // 書き込みと競合する）。それ以降の観測はすべてリセット後。
        'if [ -n "${BACKOFF_OBS:-}" ] && [ -f "${BACKOFF_OBS}.ready" ]; then',
        '  if [ -f "$SALVAGE_DIR/compose-seen" ] || [ -e "$COMPOSED_ARTIFACT" ]; then',
        '    echo present >> "$BACKOFF_OBS"',
        '  else',
        '    echo absent >> "$BACKOFF_OBS"',
        '  fi',
        'fi',
        // SLEEP_FAIL_AFTER=N exits 0 for the first N calls and 1 after:
        // `while sleep ...; do` ends the watcher's loop deterministically,
        // so an AUTO_REVIEW replay can run a watcher that never polls (the
        // extreme poll gap) without leaking a background job. The ordinal
        // claim is a mkdir — atomic, unlike the old cat/echo counter, which
        // let concurrent sleepers (the retry backoff and a relaunched
        // watcher polling THROUGH it) both claim "first" under load and
        // fail the backoff sleep itself.
        //
        // 日本語
        // SLEEP_FAIL_AFTER=N なら最初の N 回は 0 で、それ以降は 1 で終わる。`while sleep ...; do`
        // のウォッチャーループが
        // 決定的に終わるので、AUTO_REVIEW の replay
        // でも一度もポーリングしないウォッチャー（ポーリング間隔が極端に長い場合）を
        // バックグラウンドジョブを漏らさず動かせる。何回目かの判定は mkdir で取る（アトミック）。
        // 以前の cat/echo カウンターは、並行する sleep（リトライのバックオフと、
        // その間にポーリングする再起動ウォッチャー）が
        // 高負荷時に両方「1 回目」を取り、バックオフの sleep 自体を失敗させていた。
        'if [ -n "${SLEEP_FAIL_AFTER:-}" ] || [ -n "${SLEEP_FAIL_ONLY_FIRST:-}" ]; then',
        '  SLC="$ATT.sleep-count"',
        '  n=0',
        '  while ! mkdir "$SLC.$(( n + 1 ))" 2>/dev/null; do n=$(( n + 1 )); done',
        '  n=$(( n + 1 ))',
        'fi',
        'if [ -n "${SLEEP_FAIL_AFTER:-}" ]; then',
        '  [ "$n" -le "$SLEEP_FAIL_AFTER" ] || exit 1',
        'fi',
        // The inverse of SLEEP_FAIL_AFTER: ONLY the first sleep fails. The
        // watcher is launched before the loop, so its first poll-sleep is
        // the first sleep in the window — it ends without ever polling gh,
        // while the retry backoff (and a relaunched watcher) still sleep
        // normally. That gives a backoff-cede replay an AUTO_REVIEW=true
        // run whose watcher deterministically misses the attempt.
        //
        // 日本語
        // SLEEP_FAIL_AFTER の逆: 最初の sleep だけ失敗させる。
        // ウォッチャーはループより前に起動されるので、
        // その最初のポーリング sleep が範囲内で最初の sleep になる。つまり gh
        // を一度もポーリングせずに終わり、
        // リトライのバックオフ（と再起動されたウォッチャー）は普通に sleep する。
        // これで「バックオフ中の譲渡」replay に、ウォッチャーが確実に試行を見逃す AUTO_REVIEW=true
        // の実行を与えられる。
        'if [ -n "${SLEEP_FAIL_ONLY_FIRST:-}" ]; then',
        '  [ "$n" -gt 1 ] || exit 1',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
    );
    // The cede exits re-read the live head before trusting their marker
    // files; scripted per test (empty output = failed read / unmoved head,
    // which must NOT cede). `api` answers the timeline verification
    // (STUB_TIMELINE lines, STUB_TIMELINE_STATUS for an unavailable API).
    // STUB_LIVE_HEAD_A1 answers the FIRST pr-view call and
    // STUB_LIVE_HEAD_A2 every call from attempt 2 on, so one replay can
    // script the watcher's poll and the loop's later re-checks
    // differently.
    // The macOS lane runs this suite in BSD userland, where `date -d <ts>`
    // does not parse — supersede_reverted_during_run's timestamp read would
    // silently degrade to 0 and the replay would flip red there on every
    // run. Emulate the one GNU shape the workflow uses (fleet-shepherd's
    // gnuDateShim precedent) and pass every other call through, so the
    // coverage stays live on every lane.
    //
    // 日本語
    // CEDE の終了経路は、マーカーファイルを信じる前に最新の head を読み直す。テストごとに台本化する
    // （空出力 = 読み取り失敗 / head が動いていない。このとき譲ってはならない）。
    // `api` はタイムライン検証に答える（STUB_TIMELINE の各行、API 不可は STUB_TIMELINE_STATUS）。
    // STUB_LIVE_HEAD_A1 は最初の pr view 呼び出しに、STUB_LIVE_HEAD_A2 は試行 2
    // 以降のすべての呼び出しに答えるので、
    // 1 つの replay でウォッチャーのポーリングとループの後の再確認を別々に台本化できる。
    // macOS レーンは BSD のユーザーランドで動き、`date -d <ts>` が解析できない。すると
    // supersede_reverted_during_run の
    // タイムスタンプ読み取りが黙って 0 になり、replay が毎回赤になる。ワークフローが使う GNU
    // の形だけをエミュレートし
    // （fleet-shepherd の gnuDateShim が先例）、他は素通しすることで、
    // すべてのレーンでカバレッジを有効に保つ。
    write(
      'date',
      [
        '#!/bin/bash',
        // R19-1 replays a run whose attempt 1 burned 6480s (60%) of the
        // default 180-minute budget: from attempt 1 on (the qwen stub owns
        // the attempt counter), the truthful clock reports the advanced
        // time, so the retry gate, the reset rewrite, and the watcher's
        // eligibility all measure the simulated run depth.
        //
        // 日本語
        // R19-1 は、試行 1 が既定 180 分予算のうち 6480 秒（60%）を使い切った実行を再現する。試行
        // 1 以降
        // （試行カウンターは qwen スタブが持つ）、正直な時計は進んだ時刻を返すので、
        // リトライゲート、リセット時の書き直し、
        // ウォッチャーの適格性判定がすべて、シミュレートした経過時間で測られる。
        'if [ "${1:-}" = "+%s" ] && [ "${SCENARIO:-}" = "retry_planted_attempt_start" ]; then',
        '  att="$(cat "$ATT" 2>/dev/null || echo 0)"',
        '  if [ "${att:-0}" -ge 1 ]; then',
        '    echo $(( $(/bin/date +%s) + 6480 ))',
        '    exit 0',
        '  fi',
        'fi',
        'if [ "${1:-}" = "-d" ] && [ "$#" -eq 3 ] && [ "${3:-}" = "+%s" ]; then',
        '  node -e \'const t=Date.parse(process.argv[1]);if(Number.isNaN(t))process.exit(1);console.log(Math.floor(t/1000))\' "$2"',
        'else',
        '  /bin/date "$@"',
        'fi',
      ].join('\n') + '\n',
    );
    write(
      'gh',
      [
        '#!/bin/bash',
        'if [ "${1:-}" = "api" ]; then',
        // supersede_reverted_during_run resolves the credential's own login
        // so it can refuse force-push events the reviewed agent authored
        // with the GH_TOKEN it inherits (R22-1).
        //
        // 日本語
        // supersede_reverted_during_run は認証情報自身のログイン名を解決し、
        // レビュー対象エージェントが継承した GH_TOKEN で
        // 起こした force-push イベントを拒否できるようにする（R22-1）。
        '  if [ "${2:-}" = "user" ]; then',
        // A failed identity read yields no stdout, like the real gh: exit
        // status alone would still leave the login captured.
        //
        // 日本語
        // 本物の gh と同じく、ID 読み取りが失敗したら stdout
        // には何も出さない（終了コードだけだとログイン名が取得されたままになる）。
        '    [ "${STUB_BOT_LOGIN_STATUS:-0}" = "0" ] || exit "${STUB_BOT_LOGIN_STATUS}"',
        '    printf \'%s\\n\' "${STUB_BOT_LOGIN:-qwen-ci-bot}"',
        '    exit 0',
        '  fi',
        // The real API returns only the columns the query selects, so the
        // actor column appears only once the workflow asks for it: a
        // pre-actor build still sees the three-column shape it requested.
        //
        // 日本語
        // 本物の API はクエリで選んだ列だけを返すので、actor
        // 列はワークフローがそれを要求したときにだけ現れる。
        // actor 対応前のビルドは自分が要求した 3 列の形をそのまま受け取る。
        '  case "$*" in',
        '    *actor*)',
        '      printf \'%s\\n\' "${STUB_TIMELINE:-}" | while IFS= read -r line; do',
        '        [ -n "$line" ] && printf \'%s %s\\n\' "$line" "${STUB_TIMELINE_ACTOR-pr-author}"',
        '      done',
        '      ;;',
        '    *) printf \'%s\\n\' "${STUB_TIMELINE:-}" ;;',
        '  esac',
        '  exit "${STUB_TIMELINE_STATUS:-0}"',
        'fi',
        'att="$(cat "$ATT" 2>/dev/null || echo 0)"',
        'if [ "$att" -ge 2 ] && [ -n "${STUB_LIVE_HEAD_A2:-}" ]; then',
        '  echo "$STUB_LIVE_HEAD_A2"',
        '  exit 0',
        'fi',
        'if [ -n "${STUB_GH_COUNT:-}" ]; then',
        '  n=0',
        '  while ! mkdir "${STUB_GH_COUNT}.$(( n + 1 ))" 2>/dev/null; do n=$(( n + 1 )); done',
        '  n=$(( n + 1 ))',
        '  if [ "$n" -eq 1 ] && [ -n "${STUB_LIVE_HEAD_A1:-}" ]; then',
        '    echo "$STUB_LIVE_HEAD_A1"',
        '    exit 0',
        '  fi',
        'fi',
        'echo "${STUB_LIVE_HEAD:-}"',
      ].join('\n') + '\n',
    );
    write(
      'qwen',
      [
        '#!/bin/bash',
        'n=$(( $(cat "$ATT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$ATT"',
        // The full argv, one line per attempt, with the boundaries INTACT:
        // `$*` would join on spaces and render `--prompt "/review x --resume"`
        // identically to `--prompt "/review x" --resume`, which are different
        // wirings — the second reaches the root CLI's own session-resume flag
        // and the skill never sees it.
        //
        // 日本語
        // 引数（argv）全体を試行ごとに 1 行で、引数の区切りを保ったまま記録する。`$*`
        // だとスペースで連結され、
        // `--prompt "/review x --resume"` と `--prompt "/review x" --resume` が同じに見えてしまう。
        // この 2 つは別物で、後者はルート CLI 自身のセッション再開フラグに届き、
        // スキルはそれを受け取らない。
        'printf "%s\\n" "$(printf "<%s>" "$@")" >> "$PRM"',
        'r(){ printf \'{"type":"result","subtype":"%s","is_error":%s,"result":"%s"}\\n\' "$1" "$2" "$3"; }',
        'case "$SCENARIO" in',
        '  success) r success false "Reviewed — no blockers." ;;',
        '  transient_then_success) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else r success false "ok on retry"; fi ;;',
        '  transient_persist) r success false "[API Error: 503 upstream overloaded]" ;;',
        '  quota) r success false "[API Error: 429 Your token-plan quota has been exhausted. The quota will reset at 07-19 13:17:00 UTC.]" ;;',
        '  quota_noreset) r success false "[API Error: 429 Your quota has been exhausted.]" ;;',
        '  abort_no_status) r success false "[API Error: Connection error.]" ;;',
        '  abort_status_suffix) r success false "[API Error: Rate limit exceeded (Status: RESOURCE_EXHAUSTED)]" ;;',
        '  abort_long_body) EPAD=$(printf "A%.0s" $(seq 1 750)); r success false "[API Error: upstream returned an unparseable error body: ${EPAD}]" ;;',
        '  abort_appended) r success false "Partial review text streamed before the connection dropped.[API Error: Connection error.]" ;;',
        '  abort_appended_long) EPAD=$(printf "A%.0s" $(seq 1 750)); r success false "Partial review text streamed before the error.[API Error: upstream returned an unparseable error body: ${EPAD}]" ;;',
        '  abort_with_suffix) r success false "[API Error: Rate limit exceeded]\\nPossible quota limitations in place or slow response times detected. Please wait and try again later." ;;',
        '  success_mentions_api_error) PAD=$(printf "x%.0s" $(seq 1 600)); r success false "This PR detects the [API Error: ...] pattern and routes to retry. quota and rate.?limit keywords cover the common messages. ${PAD} Review complete: COMMENT posted (0 Critical, 1 Suggestion inline)." ;;',
        '  success_quotes_status_code) PAD=$(printf "x%.0s" $(seq 1 700)); r success false "This PR adds retry for [API Error: 429 quota exceeded] and similar. ${PAD} Verdict: COMMENT, 0 Critical." ;;',
        '  success_ends_with_bracket) r success false "Review of [API Error: 429 quota exhausted] handling. Checklist: - [x]" ;;',
        // A transcript that quotes a file containing a workflow command. The
        // real case: reviewing a PR that touches actions/setup-node, the agent
        // read that action's main.ts, which contains `##[add-matcher]...`.
        //
        // 日本語
        // ワークフローコマンドを含むファイルを引用するトランスクリプト。実例: actions/setup-node
        // に触れる PR をレビューしたとき、
        // エージェントがそのアクションの main.ts を読み、そこに `##[add-matcher]...`
        // が含まれていた。
        // 【補足】GitHub Actions は stdout の `##[...]` / `::...::` 行を「ワークフローコマンド」
        // として解釈するため、
        // エージェント出力にそれが混ざると意図しない操作が起こり得る。
        '  workflow_command) printf \'{"type":"assistant","content":"90-    const matchersPath = ...\\n91-    core.info(`##[add-matcher]${path.join(matchersPath, \\x27tsc.json\\x27)}`);"}\\n\'; r success false "Review complete: COMMENT posted (0 Critical)." ;;',
        // Killed mid-write: the last line reaches stdout WITHOUT its newline,
        // so whatever the step prints next lands on the same line.
        //
        // 日本語
        // 書き込み途中で kill された場合: 最後の行が改行なしで stdout に届くので、
        // ステップが次に出力するものが同じ行に続いてしまう。
        '  timeout_partial_line) printf \'{"type":"assistant","content":"90-    core.info(`##[add-matcher]x`);"}\\n{"type":"assistant","content":"91- trunc\' ;;',
        '  supersede_mid_attempt) r success false "[API Error: 503 upstream overloaded]"; printf "head-b\\n::error::injected forged annotation" > "$SUPERSEDE_FILE" ;;',
        // Hostile salvage-state shapes during a retryable attempt 1 (the
        // reviewed agent derives every path from its exported environment):
        // planted DIRECTORIES at the signal names, attempt-start included
        // (a surviving directory swallows the rewrite's mv -f, R19-1) —
        // rm -f would abort the reset under errexit — and a deleted
        // SALVAGE_DIR (the rewrite must not abort it either). Attempt 2
        // must run and win.
        //
        // 日本語
        // リトライ可能な試行 1 の間に作られる悪意ある救済状態の形（レビュー対象エージェントは
        // export された環境から全パスを導出できる）:
        // シグナル名の位置に「ディレクトリ」を仕込む（attempt-start も含む。
        // 残ったディレクトリは書き直しの mv -f を飲み込む、R19-1）。
        // rm -f だと errexit でリセットが中断してしまう。また SALVAGE_DIR
        // 自体を削除する（書き直しはこれでも中断してはならない）。
        // 試行 2 が実行されて勝たなければならない。
        '  retry_planted_dirs) if [ "$n" -eq 1 ]; then rm -rf "$SALVAGE_DIR/attempt-start"; mkdir -p "$SALVAGE_DIR/attempt-start" "$SALVAGE_DIR/compose-seen" "$SALVAGE_DIR/moved-to" "$SALVAGE_DIR/salvage-ok" "$COMPOSED_ARTIFACT"; [ -z "${SUPERSEDE_FILE:-}" ] || mkdir -p "$SUPERSEDE_FILE"; r success false "[API Error: 503 upstream overloaded]"; else r success false "ok after hostile reset"; fi ;;',
        // R19-1: the reset's missing operand — attempt 1 replaces
        // attempt-start with a DIRECTORY (the rewrite's mv -f renames the
        // fresh temp INTO the directory: exit 0, silent) and dies
        // retryable past the salvage threshold (the date stub advances the
        // truthful clock with the attempt counter); the head moves early
        // in attempt 2, which waits for the watcher's CEDE. A reset that
        // never removes the plant keeps the watcher on the START_TS
        // fallback — run-level elapsed — and arms KEEP instead.
        //
        // 日本語
        // R19-1: リセットが取りこぼすケース。試行 1 が attempt-start
        // をディレクトリに置き換え（書き直しの mv -f は新しい一時ファイルを
        // ディレクトリの「中へ」移動し、終了コード 0 で何も言わない）、
        // 救済しきい値を超えてリトライ可能なエラーで死ぬ
        // （date スタブが試行カウンターに合わせて正直な時計を進める）。試行 2 の早い段階で head
        // が動き、ウォッチャーの CEDE を待つ。
        // 仕込みを消さないリセットでは、ウォッチャーが START_TS
        // フォールバック（実行全体の経過時間）のままになり、代わりに KEEP を有効にしてしまう。
        '  retry_planted_attempt_start) if [ "$n" -eq 1 ]; then rm -rf "$SALVAGE_DIR/attempt-start"; mkdir -p "$SALVAGE_DIR/attempt-start"; r success false "[API Error: 503 upstream overloaded]"; else i=0; until [ -f "$SUPERSEDE_FILE" ] || [ "$i" -ge 200 ]; do /bin/sleep 0.05; i=$((i+1)); done; r success false "[API Error: 503 upstream overloaded]"; fi ;;',
        '  retry_deleted_salvage_dir) if [ "$n" -eq 1 ]; then rm -rf "$SALVAGE_DIR"; r success false "[API Error: 503 upstream overloaded]"; else r success false "ok after salvage dir vanished"; fi ;;',
        // The watcher arms the salvage marker mid-attempt (simulated here by
        // the stub: the replay keeps the honest clock, so a below-threshold
        // watcher never arms on its own) and the attempt still dies
        // retryable.
        //
        // 日本語
        // ウォッチャーが試行の途中で救済マーカーを有効にし（ここではスタブで再現。replay
        // は正直な時計を使うので、
        // しきい値未満のウォッチャーは自分では有効にしない）、
        // それでも試行はリトライ可能なエラーで死ぬ。
        '  salvage_armed_then_die) printf "head-a" > "$QWEN_CI_REVIEW_SALVAGE_OK_FILE"; r success false "[API Error: 503 upstream overloaded]" ;;',
        '  supersede_forge_mid_attempt) printf "head-b" > "$SUPERSEDE_FILE"; r success false "Reviewed." ;;',
        '  supersede_during_backoff) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else r success false "attempt 2 must not run"; fi ;;',
        '  compose_then_backoff_supersede) if [ "$n" -eq 1 ]; then : > "$SALVAGE_DIR/compose-seen"; printf "{}" > "$COMPOSED_ARTIFACT"; r success false "[API Error: 503 upstream overloaded]"; [ -z "${BACKOFF_OBS:-}" ] || touch "${BACKOFF_OBS}.ready"; else r success false "attempt 2 must not run"; fi ;;',
        '  supersede_after_success) printf "head-b" > "$SUPERSEDE_FILE"; r success false "Reviewed." ;;',
        '  cede_revert_kill) exit 143 ;;',
        // The FF-departure shape of a supersede-then-revert: attempt 1
        // waits for the watcher's cede (the SUPERSEDE_FILE write) and then
        // dies as killed — the watcher's local kill record is the only
        // departure witness, since a normal push emits no force-push event.
        //
        // 日本語
        // supersede して元に戻した（revert）場合の fast-forward 離脱の形: 試行 1
        // はウォッチャーの譲渡（SUPERSEDE_FILE の書き込み）を待ってから
        // kill されたものとして死ぬ。通常の push は force-push イベントを出さないので、
        // ウォッチャーのローカル kill 記録だけが離脱の証拠になる。
        '  cede_revert_ff_kill) if [ "$n" -eq 1 ]; then i=0; until [ -f "$SUPERSEDE_FILE" ] || [ "$i" -ge 400 ]; do /bin/sleep 0.05; i=$((i+1)); done; exit 143; else r success false "attempt 2 must not run"; fi ;;',
        // R4-1 agent-side forgery: the kill dir is never exported, but it
        // is minted under the enumerable RUNNER_TEMP with a fixed prefix —
        // the stub DISCOVERS it by listing (no derivation), plants the kill
        // record plus SUPERSEDE_FILE, and dies non-retryably (a fatal
        // skips the retry reset that clears plants).
        //
        // 日本語
        // R4-1 エージェント側の偽造: kill ディレクトリは export されないが、列挙可能な RUNNER_TEMP
        // 配下に固定プレフィックスで作られる。
        // スタブは（導出ではなく）列挙で見つけ出し、kill 記録と SUPERSEDE_FILE を仕込み、
        // リトライ不可で死ぬ
        // （致命的エラーでは仕込みを消すリトライ時リセットが走らない）。
        '  supersede_forged_kill_record) for d in ' +
          forgedKillDirGlob +
          '; do if [ -d "$d" ]; then printf "head-b" > "$d/killed"; fi; done; printf "head-b" > "$SUPERSEDE_FILE"; exit 3 ;;',
        '  retry_watcher_relaunch) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else i=0; until [ -f "$SUPERSEDE_FILE" ] || [ "$i" -ge 200 ]; do /bin/sleep 0.05; i=$((i+1)); done; r success false "[API Error: 503 upstream overloaded]"; fi ;;',
        '  retry_clears_stale_signals) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; else { [ -f "$SUPERSEDE_FILE" ] && echo present || echo absent; } >> "$OBS"; r success false "ok"; fi ;;',
        '  compose_latch_reset) if [ "$n" -eq 1 ]; then r success false "[API Error: 503 upstream overloaded]"; : > "$SALVAGE_DIR/compose-seen"; else { [ -f "$SALVAGE_DIR/compose-seen" ] && echo present || echo absent; } >> "$OBS"; r success false "[API Error: 503 upstream overloaded]"; fi ;;',
        '  compose_artifact_reset) if [ "$n" -eq 1 ]; then printf \'{"downgraded":false}\' > "$COMPOSED_ARTIFACT"; r success false "[API Error: 503 upstream overloaded]"; else { [ -e "$COMPOSED_ARTIFACT" ] && echo present || echo absent; } >> "$OBS"; r success false "ok"; fi ;;',
        '  errresult) r error true "connection dropped mid-review" ;;',
        '  hardexit) exit 3 ;;',
        'esac',
        'exit 0',
      ].join('\n') + '\n',
    );
    const harness = [
      'set -euo pipefail',
      `QWEN_TIMEOUT=${timeoutMinutes}; MODEL_ARGS=(--model x); PROMPT="/review x"`,
      `LOG_PATH="${logPath ?? join(dir, 'log')}"`,
      `GITHUB_OUTPUT="${join(dir, 'gho')}"; GITHUB_STEP_SUMMARY="${join(dir, 'gss')}"`,
      ': > "$GITHUB_OUTPUT"; : > "$GITHUB_STEP_SUMMARY"',
      // The retry loop keeps per-attempt salvage state here; exported so
      // the stub qwen can simulate the watcher's compose latch.
      //
      // 日本語
      // リトライループは試行ごとの救済状態をここに保持する。スタブ qwen がウォッチャーの compose
      // ラッチを再現できるよう export する。
      `SALVAGE_DIR="${join(dir, 'salvage')}"; mkdir -p "$SALVAGE_DIR"; export SALVAGE_DIR`,
      `COMPOSED_ARTIFACT="${join(dir, 'composed.json')}"; export COMPOSED_ARTIFACT`,
      'fail(){ echo "FAIL kind=[${3:-}] reason=[$1]"; exit "${2:-1}"; }',
      // The extraction window starts at OUTCOME='', past the eligibility
      // function's definition; a replayed watcher that can only CEDE could
      // never witness a plant that arms KEEP (R19-1).
      //
      // 日本語
      // 抽出範囲は OUTCOME='' から始まり、適格性判定関数（salvage_eligible）の定義より後ろにある。
      // CEDE しかできない replay のウォッチャーでは、KEEP を有効にする仕込みを検出できない（R19-1）
      // ので、関数定義を別途抜き出して前に足す。
      runReviewStep().match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0] ?? '',
      retryLoopSource(),
      'echo "OK outcome=$OUTCOME"',
    ].join('\n');
    let stdout = '';
    let timedOut = false;
    let status = 0;
    try {
      stdout = execFileSync('bash', ['-c', harness], {
        encoding: 'utf8',
        // A planted-FIFO regression blocks the child instead of failing
        // it; the bound turns the hang into a red test.
        //
        // 日本語
        // FIFO を仕込む回帰は子プロセスを失敗させずにブロックさせる。
        // この上限時間でハングを赤いテストに変える。
        timeout: 30_000,
        env: {
          ...process.env,
          // Every inherited QWEN_CI_REAL_* capture neutralized first
          // (R28-1); the pins below re-establish the ones this replay
          // needs to point somewhere specific.
          //
          // 日本語
          // 継承した QWEN_CI_REAL_* をまず全部無効化する（R28-1）。下の pin で、この replay
          // が特定の場所を指してほしいものだけ設定し直す。
          ...neutralizedRealPins(),
          // The review lane exports QWEN_CI_REAL_GH; inherited, it would
          // bypass the PATH gh stub every replay decides through. Empty
          // restores the stub — the production :-gh fallback treats it as
          // unset — while extraEnv's R14-1 arms still override. Same for
          // QWEN_CI_REAL_DATE, pinned to the truthful bin/date stub the
          // loop's conversions must read (R16-1, R16-3).
          //
          // 日本語
          // レビューのレーンは QWEN_CI_REAL_GH を export している。継承すると、各 replay
          // が判定に使う PATH 上の gh スタブを迂回してしまう。
          // 空文字にすればスタブに戻る（本番の :-gh フォールバックは空を未設定扱いにする）。
          // extraEnv の R14-1 系はこれを上書きできる。
          // QWEN_CI_REAL_DATE も同様で、ループの変換処理が読むべき正直な bin/date
          // スタブに固定する（R16-1、R16-3）。
          QWEN_CI_REAL_GH: '',
          QWEN_CI_REAL_DATE: join(bin, 'date'),
          // Same for the R18-4 rm/tee pins: production captures absolute
          // paths before the $proxy_bin prepend; the replay pins the real
          // utilities so proxyPlants shadow bare-command resolution only.
          // Resolved, not hardcoded: /bin/tee does not exist on macOS
          // (/usr/bin/tee), and the replayed cede's tee then exited 127
          // under errexit on the test_macos lane.
          //
          // 日本語
          // R18-4 の rm/tee の pin も同様: 本番は $proxy_bin を足す前に絶対パスを取得する。replay
          // では本物のユーティリティに固定し、
          // proxyPlants が影響するのは素のコマンド名の解決だけにする。
          // ハードコードせず解決するのは、macOS には /bin/tee が無く
          // （/usr/bin/tee）、replay の CEDE で tee が 127 になり test_macos レーンで errexit
          // により止まったため。
          QWEN_CI_REAL_RM: realUtilityPath('rm'),
          QWEN_CI_REAL_TEE: realUtilityPath('tee'),
          // The review lane exports this marker path into the agent
          // environment (R21-1); inherited through the spread, the
          // retry-branch reset rm-rfs and the watcher rewrite writes the
          // PARENT run's live marker. Empty restores plain-lane behaviour
          // (every in-window consumer is a :- / [ -f ] gate) while
          // extraEnv's scenario overrides still win after the spread.
          //
          // 日本語
          // レビューのレーンはこのマーカーのパスをエージェント環境に export している（R21-1）。
          // spread で継承すると、
          // リトライ分岐のリセットの rm -rf とウォッチャーの書き直しが「親の実行」
          // の本物のマーカーを操作してしまう。
          // 空文字にすれば普通のレーンの動作に戻る（範囲内の利用箇所はすべて :- か [ -f ]
          // のゲート）。spread の後に書く extraEnv のシナリオ上書きは引き続き優先される。
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: '',
          // Same for the R21-2 sleep pin: inherited from a review lane
          // that exports the production capture, the real sleep 60 would
          // stall every armWatcher replay's poll loop; the harness stub is
          // the replay's truthful sleep (pkill/id stay inherited-harmless:
          // the armWatcher's REVIEW_URL pattern matches nothing here).
          //
          // 日本語
          // R21-2 の sleep の pin も同様: 本番の取得値を export
          // しているレビューレーンから継承すると、本物の sleep 60 が
          // armWatcher を使う replay のポーリングループを全部止めてしまう。ハーネスのスタブがこの
          // replay での「正直な」sleep になる
          // （pkill/id は継承しても無害。armWatcher の REVIEW_URL
          // パターンはここでは何にもマッチしない）。
          QWEN_CI_REAL_SLEEP: join(bin, 'sleep'),
          PATH: `${proxyBin}:${bin}:${process.env.PATH}`,
          SCENARIO: scenario,
          ATT: attemptFile,
          DUR: durationFile,
          PRM: promptFile,
          ...(armWatcher
            ? {
                // The watcher polls and pkills with these; the stubs make
                // every call inert except the decision itself.
                //
                // 日本語
                // ウォッチャーはこれらを使ってポーリングと pkill を行う。スタブにより、
                // 判定そのもの以外の呼び出しはすべて無害になる。
                PR_NUMBER: '1',
                REPO: 'o/r',
                REVIEW_URL: 'zz-no-such-review-url',
                DOCS_ONLY_MEDIUM: 'false',
                SALVAGE_ELAPSED_PERCENT: '50',
              }
            : {}),
          ...extraEnv,
          // The extraction window contains the watcher's AUTO_REVIEW-gated
          // arming and the spread above inherits the parent environment, so
          // pin AFTER it: an exported AUTO_REVIEW=true (this workflow's own
          // review lane exports one) would arm a watcher with no REPO to
          // poll and hang every replay. The production arming stays pinned
          // by the shape tests; a replay arms it only by armWatcher opt-in,
          // with the stub environment above.
          //
          // 日本語
          // 抽出範囲には AUTO_REVIEW で制御されるウォッチャー起動が含まれ、上の spread
          // は親の環境を継承するので、その「後」で固定する。
          // export された AUTO_REVIEW=true（このワークフロー自身のレビューレーンが export する）
          // があると、ポーリング先の REPO が無いのに
          // ウォッチャーが起動し、全 replay がハングしてしまう。
          // 本番の起動処理は形のテストで固定済み。replay がウォッチャーを起動するのは、
          // 上のスタブ環境で armWatcher を指定したときだけ。
          AUTO_REVIEW: armWatcher ? 'true' : 'false',
          // The step initializes PROXY_BIN before the retry loop and the
          // agent invocation's decoy GITHUB_PATH/GITHUB_ENV wiring expands
          // it; the extraction starts at OUTCOME='', past the init, so the
          // harness must supply it (set -u would otherwise abort the loop).
          //
          // 日本語
          // ステップはリトライループより前に PROXY_BIN を初期化し、
          // エージェント起動時のおとり（decoy）GITHUB_PATH/GITHUB_ENV 設定がそれを展開する。
          // 抽出は初期化より後の OUTCOME='' から始まるので、
          // ハーネスが値を与えなければならない（さもないと set -u でループが中断する）。
          PROXY_BIN: proxyBin,
        },
      });
    } catch (e) {
      if (`${e?.error?.code ?? ''}` === 'ETIMEDOUT') {
        timedOut = true;
      } else {
        stdout = `${e.stdout ?? ''}`;
        // The cede exits are load-bearing clean — a non-zero cede opens
        // the failure-fallback gate — so a swallowed exit code would
        // hide the regression this harness exists to catch.
        //
        // 日本語
        // CEDE の終了経路は「正常終了すること」に意味がある（非 0
        // で終わると失敗時フォールバックのゲートが開く）。
        // 終了コードを握りつぶすと、このハーネスが捕まえるべき回帰が隠れてしまう。
        status = e.status ?? 1;
      }
    }
    const line =
      stdout
        .trim()
        .split('\n')
        .filter((l) => l.startsWith('OK ') || l.startsWith('FAIL '))
        .pop() ?? stdout.trim();
    const durations = readFileSync(durationFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((d) => Number.parseInt(d, 10));
    return {
      line,
      // The whole transcript, so the stop-commands bracket around the agent
      // can be checked in the order the runner would see it.
      //
      // 日本語
      // トランスクリプト全体。エージェントを囲む stop-commands の括り（bracket）を、
      // ランナーが見るのと同じ順序で確認できるようにする。
      raw: stdout,
      attempts: Number(readFileSync(attemptFile, 'utf8').trim()),
      durations,
      prompts: readFileSync(promptFile, 'utf8').split('\n').filter(Boolean),
      timedOut,
      status,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 【補足】ワークフローコマンドの封じ込め: エージェントの出力を ::stop-commands:: で括り、出力中の
// `##[...]` などがランナーに解釈されないことを、
// runScenario で本物の bash を動かして検証する。
describe('qwen pr review workflow-command containment', () => {
  // The agent streams its whole transcript to stdout and the runner scans every
  // line for workflow commands, so a tool result that quotes a file containing
  // one gets EXECUTED. Observed on run 31167034020 (PR #8681): the agent read
  // actions/setup-node's main.ts, whose `core.info(\`##[add-matcher]...\`)`
  // made the runner take the rest of the JSON line as a matcher path — three
  // `Unable to process command` errors and 1h37m of review work discarded.
  // bracketOf lives in workflow-helpers.js: the whole-line rules it encodes
  // are shared with the triage suite, so a correction to either rule reaches
  // both instead of whichever copy the next author happens to open.
  //
  // 日本語
  // エージェントはトランスクリプト全体を stdout に流し、
  // ランナーは各行をワークフローコマンドとして走査する。
  // そのため、ワークフローコマンドを含むファイルを引用したツール結果が「実行」されてしまう。
  // 実行 31167034020（PR #8681）で観測: エージェントが actions/setup-node の main.ts を読み、
  // その中の
  // `core.info(\`##[add-matcher]...\`)` によってランナーが JSON 行の残りを matcher
  // のパスとして扱った。
  // 結果「Unable to process command」エラーが 3 つ出て、1 時間 37 分のレビュー作業が捨てられた。
  // bracketOf は workflow-helpers.js にある: それが表す「行全体」のルールは triage
  // のテスト群と共有しているので、
  // どちらかの修正が両方に反映される（次の作者がたまたま開いた方のコピーだけが直る、
  // ということが起きない）。
  // 【補足】`::stop-commands::<token>` を出すとランナーは同じ token
  // の再開行が来るまでワークフローコマンドを解釈しなくなる。
  // その「停止〜再開」の間にエージェント出力を挟むのが bracket（括り）。

  it('brackets the agent transcript so a quoted command is inert', () => {
    const r = runScenario('workflow_command');
    // The review still succeeds — containment must not change the outcome.
    // レビュー自体は成功のまま: 封じ込め（containment）が結果を変えてはならない。
    expect(r.line).toContain('OK outcome=success');

    const { token, stopAt, resumeAt } = bracketOf(r.raw);
    expect(token).toBeTruthy();
    // A fixed token could be re-enabled by anything the agent chose to print.
    // 固定のトークンだと、エージェントが出力する何かによって再び有効化されてしまう可能性がある。
    expect(token).not.toBe('stop-commands');
    expect(token.length).toBeGreaterThan(16);

    // The dangerous line must land strictly INSIDE the bracket.
    // 危険な行は必ず括りの「内側」に来なければならない。
    const injected = r.raw.indexOf('##[add-matcher]');
    expect(injected).toBeGreaterThan(stopAt);
    expect(resumeAt).toBeGreaterThan(injected);
  });

  it('resumes command parsing on every agent outcome', () => {
    // Left off, the rest of the job goes silent: its own ::error:: and the
    // fallback comment's diagnostics would stop reaching the log — turning one
    // broken review into an unexplained one. The failure paths are the ones
    // that matter, since they are what still needs to report.
    //
    // 日本語
    // 再開しないままだと、ジョブの残りが沈黙する: 自身の ::error:: や、
    // フォールバックコメントの診断がログに届かなくなり、
    // 1 つの壊れたレビューが「原因不明の」レビューになってしまう。
    // 重要なのは失敗経路のほう（そこでこそ報告が必要なため）。
    for (const scenario of ['success', 'hardexit', 'timeout_kill']) {
      const { token, resumeAt } = bracketOf(runScenario(scenario).raw);
      expect(token, scenario).toBeTruthy();
      expect(resumeAt, scenario).toBeGreaterThan(-1);
    }
  });

  it('resumes on its own line when the agent is killed mid-write', () => {
    // `--kill-after` SIGKILLs the agent, so its last stream-json line can reach
    // stdout without a trailing newline. An `echo`d resume would be appended to
    // that fragment, where the runner never sees it at a line start: parsing
    // stays off for the remainder of the job — losing the retry `::warning::`
    // and every later diagnostic — on the exact path the guard exists for.
    //
    // 日本語
    // `--kill-after` はエージェントを SIGKILL するので、最後の stream-json 行が末尾の改行なしで
    // stdout に届くことがある。
    // `echo` で出した再開行はその断片の後ろに連結され、ランナーは行頭として認識しない。
    // するとジョブの残りでずっと解析が止まり、
    // リトライの `::warning::` やその後のすべての診断が失われる。
    // それもこのガードが本来守るべき経路で起こる。
    const r = runScenario('timeout_partial_line');
    expect(r.line).toContain('FAIL kind=[timeout]');

    const { token, lines } = bracketOf(r.raw);
    expect(token).toBeTruthy();
    // The agent's truncated line really is truncated, or this proves nothing.
    // エージェントの切り詰められた行が本当に切り詰められていなければ、このテストは何も証明しない。
    expect(lines.some((l) => l.endsWith('"91- trunc'))).toBe(true);
    expect(lines).toContain(`::${token}::`);
  });

  it('resumes command parsing when the log write fails', () => {
    // The tee-failure branch returns before every other check, so a resume
    // relocated past it would leave parsing off exactly when the step still has
    // to report why it failed.
    //
    // 日本語
    // tee 失敗の分岐は他のすべてのチェックより前に return するので、再開処理をその後ろに移すと、
    // ステップが失敗理由を報告しなければならないまさにその時に解析が止まったままになる。
    const r = runScenario('success', {
      logPath: join(sep, 'nonexistent-qwen-review-dir', 'log'),
    });
    expect(r.line).toContain('Failed to write qwen review log');
    const { token, resumeAt } = bracketOf(r.raw);
    expect(token).toBeTruthy();
    expect(resumeAt).toBeGreaterThan(-1);
  });

  it('opens a fresh bracket for every attempt', () => {
    // Hoisting the stop echo and token out of `run_review_once` would still
    // pass every single-attempt test, but attempt 2 would then run unbracketed
    // under a token the runner has already consumed.
    //
    // 日本語
    // stop の echo とトークンを `run_review_once` の外に出しても単一試行のテストはすべて通るが、
    // 試行 2 は、ランナーが既に消費したトークンのもとで括りなしで実行されてしまう。
    const r = runScenario('transient_then_success');
    expect(r.attempts).toBe(2);
    const tokens = r.raw
      .split('\n')
      .filter((l) => l.startsWith('::stop-commands::'))
      .map((l) => l.slice('::stop-commands::'.length));
    expect(tokens).toHaveLength(2);
    // Per-attempt randomness: a reused token is one the transcript has already
    // had the chance to print.
    //
    // 日本語
    // 試行ごとにランダムにする: 使い回したトークンは、トランスクリプトが既に出力し得たものだから。
    expect(new Set(tokens).size).toBe(2);
    for (const t of tokens) {
      expect(r.raw.split('\n')).toContain(`::${t}::`);
    }
  });

  it('reads the agent exit status before resuming', () => {
    // `echo` clobbers PIPESTATUS, so a resume placed before the capture would
    // read the echo's status instead of the agent's and report every timeout
    // or crash as a clean run. Pinned on the source because the symptom is a
    // silent misclassification, not a failure.
    //
    // 日本語
    // `echo` は PIPESTATUS を上書きするので、取得より前に再開処理を置くとエージェントではなく echo
    // の終了コードを読み、
    // タイムアウトやクラッシュをすべて正常終了と報告してしまう。症状が失敗ではなく「黙った誤分類」
    // なので、ソースで固定する。
    // 【補足】PIPESTATUS は bash の配列変数で、直前のパイプライン各コマンドの終了コードを持つ。
    // 次のコマンドを実行すると上書きされる。
    const run = runReviewStep();
    const capture = run.indexOf('local ps=("${PIPESTATUS[@]}")');
    const resume = run.indexOf('printf \'\\n::%s::\\n\' "$stop_token"');
    const stop = run.indexOf('echo "::stop-commands::${stop_token}"');
    const agent = run.indexOf('--output-format stream-json');
    // Every anchor is asserted present: `indexOf` returns -1 when a line is
    // deleted or reworded, and -1 satisfies every ordering comparison below.
    //
    // 日本語
    // すべての目印が存在することを検証する: 行が削除・言い換えられると `indexOf` は -1 を返し、-1
    // は下の順序比較をすべて満たしてしまうため。
    expect(capture).toBeGreaterThan(-1);
    expect(resume).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(-1);
    expect(agent).toBeGreaterThan(-1);
    expect(resume).toBeGreaterThan(capture);
    // And the stop must come before the agent it is meant to contain.
    // さらに stop は、それが封じ込める対象のエージェント起動より前に来なければならない。
    expect(stop).toBeLessThan(agent);
  });
});

// 【補足】一時エラーのリトライ: qwen の結果（成功・API エラー・クォータ切れ・タイムアウト等）を
// runScenario で再現し、
// 「何をリトライし、何をリトライしないか」「各試行にどれだけの時間予算を与えるか」を検証する。
describe('qwen pr review transient retry', () => {
  it('does not retry a clean success', () => {
    const r = runScenario('success');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(1);
  });

  it('retries a transient failure once and succeeds', () => {
    const r = runScenario('transient_then_success');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(2);
  });

  it('retries a transient failure at most once, then fails', () => {
    const r = runScenario('transient_persist');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('does NOT retry a quota exhaustion and surfaces a quota kind + reset time', () => {
    const r = runScenario('quota');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.line).toContain('reset at 07-19 13:17:00 UTC');
    expect(r.attempts).toBe(1);
  });

  it('classifies a quota error with NO reset time without dying — the unguarded grep killed the step here', () => {
    // `grep -oiE 'reset at …'` finds nothing, exits 1, and under
    // `set -euo pipefail` the bare assignment aborted the script before
    // fail() ran: no failure_kind, no quota-aware fallback comment.
    //
    // 日本語
    // `grep -oiE 'reset at …'` が何も見つけず 1 で終わると、`set -euo pipefail`
    // のもとでは素の代入でスクリプトが fail() の前に中断していた:
    // failure_kind も、クォータを考慮したフォールバックコメントも出なかった。
    const r = runScenario('quota_noreset');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.line).not.toContain('reset at');
    expect(r.attempts).toBe(1);
  });

  it('retries an abort with no status code in the message', () => {
    const r = runScenario('abort_no_status');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('retries an abort with status at the end (Status: …) shape', () => {
    const r = runScenario('abort_status_suffix');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects an abort whose error body exceeds the 600-byte tail window', () => {
    const r = runScenario('abort_long_body');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects the production abort shape: error appended to partial review', () => {
    // BaseJsonOutputAdapter appendText puts the error last, after any
    // partial review text the model already streamed.
    //
    // 日本語
    // BaseJsonOutputAdapter の appendText は、モデルが既に流した部分的なレビュー本文の後ろ、
    // つまり最後にエラーを置く。
    const r = runScenario('abort_appended');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects a long error appended to partial review (exceeds any fixed window)', () => {
    const r = runScenario('abort_appended_long');
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[quota]');
    expect(r.attempts).toBe(2);
  });

  it('detects an abort with a rate-limit guidance suffix after the ]', () => {
    // "Rate limit exceeded" + "quota limitations" in the suffix → quota
    // bucket → no retry (1 attempt).
    //
    // 日本語
    // 接尾辞に「Rate limit exceeded」+「quota limitations」→ クォータ扱い → リトライしない（試行 1
    // 回）。
    const r = runScenario('abort_with_suffix');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.attempts).toBe(1);
  });

  it('does NOT misclassify a successful review that mentions [API Error: ...] in its summary', () => {
    // A review of PR #7247 (API error retry) quoted "[API Error: ...]" and
    // "quota … limit" in its result text. The old pattern *"[API Error"*
    // matched the prose and the quota grep hit "quota … limit", falsely
    // reporting quota exhaustion on a successful review.
    //
    // 日本語
    // PR #7247（API エラーのリトライ）のレビューが結果テキスト中で「[API Error: ...]」と「quota …
    // limit」を引用していた。
    // 古いパターン *"[API Error"* がその文章にマッチし、クォータの grep も「quota … limit」
    // にヒットして、
    // 成功したレビューなのにクォータ切れと誤報告していた。
    const r = runScenario('success_mentions_api_error');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(1);
  });

  it('does NOT misclassify prose quoting a real status code mid-body', () => {
    // A long review (>600 bytes) that quotes "[API Error: 429 quota
    // exceeded]" early in the body must not trip the tail-anchored detector.
    //
    // 日本語
    // 本文の前半で「[API Error: 429 quota exceeded]」を引用する長いレビュー（600 バイト超）が、
    // 末尾固定の検出器に引っかかってはならない。
    const r = runScenario('success_quotes_status_code');
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(1);
  });

  it('retries an aborted (error-result) run', () => {
    const r = runScenario('errresult');
    expect(r.line).toContain('FAIL');
    expect(r.attempts).toBe(2);
  });

  it('does NOT retry a hard non-zero exit', () => {
    const r = runScenario('hardexit');
    expect(r.line).toContain('FAIL');
    expect(r.attempts).toBe(1);
  });

  it('does NOT retry a real timeout, and names the attempt that timed out', () => {
    // The stub timeout execs the child unconditionally before this scenario
    // existed, so exit 124 -> OUTCOME='timeout' was never exercised: a
    // regression adding `timeout` to the retryable set would burn a 5-minute
    // retry on a genuinely timed-out review with the suite green.
    //
    // 日本語
    // このシナリオができる前は、スタブの timeout が無条件で子を exec していたので、終了コード 124
    // → OUTCOME='timeout' の経路は一度も通っていなかった。
    // `timeout` をリトライ対象に加える回帰があっても、本当にタイムアウトしたレビューに 5
    // 分のリトライを浪費しつつスイートは緑のままだった。
    const r = runScenario('timeout_kill');
    expect(r.line).toContain('FAIL kind=[timeout]');
    expect(r.line).toContain('seconds (of the 180-minute budget)');
    expect(r.attempts).toBe(0); // qwen never ran; timeout killed the attempt （qwen は一度も実行されていない。timeout が試行を kill した）
  });

  it('refuses to start an attempt with under 30s of budget', () => {
    // QWEN_TIMEOUT=0 -> the guard fires before any qwen run: without it the
    // workflow would start a run with seconds of budget, an immediate timeout
    // on a wasted runner slot.
    //
    // 日本語
    // QWEN_TIMEOUT=0 → qwen を実行する前にガードが働く。ガードが無いと、
    // 予算が数秒しかない実行を開始し、
    // 即タイムアウトしてランナーの枠を無駄にする。
    const r = runScenario('success', { timeoutMinutes: 0 });
    expect(r.line).toContain('FAIL');
    expect(r.line).toContain('ran out of time budget');
    expect(r.attempts).toBe(0);
  });

  it('gives the retry the remaining budget, not a fixed cap', () => {
    // A retry re-runs the whole review from scratch, so the 300s cap this
    // replaced killed it mid-preamble on any large PR and reported a timeout.
    // The stub timeout used to discard the duration argument, so no test
    // observed what each attempt was actually given: reintroducing a cap here
    // would leave the suite green while making every retry unusable again.
    //
    // 日本語
    // リトライはレビュー全体を最初からやり直すので、以前の 300 秒上限は大きな PR
    // では前置き処理の途中で kill し、タイムアウトと報告していた。
    // スタブの timeout は以前は時間の引数を捨てていたので、
    // 各試行に実際どれだけ与えられたかをテストで観測できなかった。
    // ここに上限を再導入すると、スイートは緑のまま全リトライが再び使い物にならなくなる。
    const r = runScenario('transient_then_success');
    expect(r.attempts).toBe(2);
    expect(r.durations).toHaveLength(2);
    expect(r.durations[0]).toBeGreaterThan(10_000); // ~10800s == 180min budget （約 10800 秒 = 180 分の予算）
    expect(r.durations[1]).toBeGreaterThan(300); // the cap this replaced （置き換えた旧上限）
    expect(r.durations[1]).toBeGreaterThan(10_000); // the rest of the budget （予算の残り）
    // Attempts share one budget, so the retry can never exceed what is left.
    // 試行は 1 つの予算を共有するので、リトライが残りの時間を超えることは決してない。
    expect(r.durations[1]).toBeLessThanOrEqual(r.durations[0]);
  });

  it('does NOT start a retry that the remaining budget cannot finish', () => {
    // 8min budget: over the old 360s gate, under the current 660s one. Pins
    // the gate — dropping RETRY_MIN_SECONDS back to the old cap would retry
    // here into a review that cannot complete.
    //
    // 日本語
    // 8 分の予算: 旧ゲート 360 秒は超えるが、現在の 660 秒ゲートは下回る。ゲートを固定する:
    // RETRY_MIN_SECONDS を旧上限に戻すと、
    // 完了できないレビューにここでリトライしてしまう。
    const r = runScenario('transient_then_success', { timeoutMinutes: 8 });
    expect(r.line).toContain('FAIL');
    expect(r.line).not.toContain('kind=[timeout]'); // reports the transient （一時エラーを報告する）
    expect(r.attempts).toBe(1);
  });

  it('still retries once the remaining budget clears the gate', () => {
    // 12min budget, just over the 660s gate: the other side of the boundary,
    // so a RETRY_MIN_SECONDS raised too far cannot pass unnoticed.
    //
    // 日本語
    // 12 分の予算、660 秒ゲートをわずかに超える: 境界の反対側。RETRY_MIN_SECONDS
    // を上げすぎても気づけるようにする。
    const r = runScenario('transient_then_success', { timeoutMinutes: 12 });
    expect(r.line).toContain('OK outcome=success');
    expect(r.attempts).toBe(2);
  });

  it('keeps the fallback comment quota-aware', () => {
    const doc = parse(workflow);
    const fallback = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Post fallback comment on failure',
    ).run;
    expect(fallback).toContain('"$FAILURE_KIND" = "quota"');
    expect(fallback).toContain('model quota exhausted');
  });

  it('keeps the workflow rate-limit suffix list in sync with errorParsing.ts', () => {
    const src = readFileSync('packages/core/src/utils/errorParsing.ts', 'utf8');
    const blk = src.slice(
      src.indexOf('RATE_LIMIT_MESSAGE_BY_AUTH = {'),
      src.indexOf('} as const;'),
    );
    const suffixes = [...blk.matchAll(/'\\n([^']+)'/g)].map((m) => m[1]);
    expect(suffixes).toHaveLength(3);
    for (const s of suffixes) expect(workflow).toContain(s);
  });

  // Known limitation: a successful review that quotes "[API Error: …]" and
  // ends with "]" (e.g. a "- [x]" checklist or a "[1]" ref link) trips the
  // ends-with gate. The current review template ends with </details> + a
  // <sub> footer, which accidentally protects us. Accepted trade-off; the
  // durable fix is checking that the bot comment actually landed (§5).
  //
  // 日本語
  // 既知の制限: 「[API Error: …]」を引用し、かつ「]」で終わる（例: 「- [x]」チェックリストや「[1]」
  // 参照リンク）成功レビューは
  // 末尾判定に引っかかる。現在のレビューテンプレートは </details> と <sub> フッターで終わるので、
  // 偶然これを防いでいる。
  // 受け入れたトレードオフ。恒久的な修正は、
  // ボットのコメントが実際に投稿されたかを確認すること（§5）。
  it('KNOWN: prose ending with ] after quoting the pattern is a false positive', () => {
    const r = runScenario('success_ends_with_bracket');
    expect(r.line).toContain('FAIL kind=[quota]');
    expect(r.attempts).toBe(1);
  });
});

// The capture-tools install step's contract is "never fails the review":
// every guard below is load-bearing under the runner's default `bash -e`,
// and this harness exists precisely because an unguarded command under
// `set -e` already killed a step of this workflow once. Extract the step's
// REAL bash and run it against stubbed binaries.
//
// 日本語
// capture-tools インストールステップの契約は「レビューを決して失敗させない」こと。ランナー既定の
// `bash -e` のもとでは
// 下のガードはすべて欠かせない。ガードのないコマンドが `set -e`
// でこのワークフローのステップを実際に止めたことがあるので、
// このハーネスが存在する。ステップの本物の bash を抜き出し、スタブ化したバイナリに対して実行する。
function captureToolsSource() {
  const doc = parse(workflow);
  const step = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Install capture tools (tmux + freeze)',
  );
  expect(step).toBeDefined();
  // The YAML half of the never-fails promise.
  // 「決して失敗しない」約束の YAML 側。
  expect(step['continue-on-error']).toBe(true);
  // continue-on-error bounds failure, not duration: without a step-level
  // cap a stalled `sudo apt-get update` mirror eats the job's 300-minute
  // budget instead of degrading to ans-only.
  //
  // 日本語
  // continue-on-error は失敗を抑えるが、時間は抑えない: ステップ単位の上限が無いと、止まった `sudo
  // apt-get update` のミラーが
  // ジョブの 300 分予算を食いつぶし、ans-only（スクリーンショット無し）への縮退ができなくなる。
  expect(step['timeout-minutes']).toBe(5);
  // The curl budget must fit that cap: if the worst-case retry budget
  // exceeds it, the cap fires mid-retry and the degradation branch and
  // scratch cleanup below the curl line are unreachable. The arithmetic
  // assumes the apt half above stays short — it shares the same cap, but
  // tmux is preinstalled on both runner classes, so it rarely runs at all.
  //
  // 日本語
  // curl の予算はその上限に収まらなければならない: 最悪時のリトライ予算が超えると、
  // リトライ中に上限が発動し、
  // curl 行より下の縮退分岐と一時ファイル掃除に到達できない。この計算は上の apt
  // 部分が短いままである前提
  // （同じ上限を共有するが、tmux はどちらのランナー種別にもプリインストールされているので、
  // ほとんど実行されない）。
  const retryFlag = /--retry (\d+)/.exec(step.run);
  const maxTimeFlag = /--max-time (\d+)/.exec(step.run);
  // Fail on the missing flag itself, not as a null dereference below.
  // フラグが無いこと自体で失敗させる（下で null 参照エラーとして落とさない）。
  expect(retryFlag).not.toBeNull();
  expect(maxTimeFlag).not.toBeNull();
  const curlRetries = Number(retryFlag[1]);
  const curlMaxTime = Number(maxTimeFlag[1]);
  // + backoff: curl doubles its default 1s retry delay each retry, so
  // n retries add 2^n - 1s on top of the (retries + 1) transfer windows.
  //
  // 日本語
  // + バックオフ: curl は既定 1 秒のリトライ待ちを毎回倍にするので、n 回のリトライは (retries + 1)
  // 回分の転送時間に加えて 2^n - 1 秒かかる。
  expect(
    (curlRetries + 1) * curlMaxTime + (2 ** curlRetries - 1),
  ).toBeLessThanOrEqual(step['timeout-minutes'] * 60);
  // A freeze bump edits exactly these three adjacent lines. The harness
  // exports all of them into every stub, so a malformed or missing value can
  // never disagree with itself downstream — only this shape check sees it.
  //
  // 日本語
  // freeze のバージョンを上げるときは、この隣接する 3 行だけを編集する。
  // ハーネスは全部をすべてのスタブに export するので、
  // 不正・欠落した値が下流で自分自身と食い違うことは無い。
  // それを見つけられるのはこの形のチェックだけ。
  // 【補足】freeze はターミナル出力を画像化するツール（レビューのスクリーンショット証跡用）。
  expect(step.env.FREEZE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  expect(step.env.FREEZE_SHA256).toMatch(/^[0-9a-f]{64}$/);
  expect(step.env.FREEZE_BIN_SHA256).toMatch(/^[0-9a-f]{64}$/);
  return { run: step.run, env: step.env };
}

// The download half of the happy path: a curl that satisfies `-o <out>` but
// only for the exact pinned release URL, a sha256sum that only accepts a
// pinned checksum over a file curl actually wrote, and a tar that only
// "extracts" an existing file. Shared by the scenarios that vary only the
// verify/install half — each stub models its real contract's consumption
// side, so a wrong URL, hash variable, or severed file path fails the
// download exactly like production would.
//
// 日本語
// 正常系のダウンロード側: 固定したリリース URL のときだけ `-o <out>` を満たす curl、curl
// が実際に書いたファイルに対して
// 固定のチェックサムだけを受け付ける sha256sum、存在するファイルだけを「展開」する tar。
// 検証/インストール側だけを変えるシナリオで共有する。各スタブは本物の契約の「消費側」
// を模しているので、
// URL・ハッシュ変数・ファイルパスの取り違えは本番と同じようにダウンロードを失敗させる。
const okCurlStub = [
  'url=""; out=""; prev=""',
  'for a in "$@"; do',
  '  [ "$prev" = "-o" ] && out="$a"',
  '  case "$a" in -*) ;; *) url="$a" ;; esac',
  '  prev="$a"',
  'done',
  'want="https://github.com/charmbracelet/freeze/releases/download/v${FREEZE_VERSION}/freeze_${FREEZE_VERSION}_Linux_x86_64.tar.gz"',
  '[ "$url" = "$want" ] && [ -n "$out" ] && : > "$out"',
].join('\n');
const okSha256Stub = [
  'read -r hash file',
  // Record the verified TARGET, not just the invocation: copy-then-verify is
  // void if the check reads anything other than the promoted per-run copy.
  //
  // 日本語
  // 呼び出しだけでなく検証した「対象」も記録する:
  // チェックが昇格した実行ごとのコピー以外を読むなら、「コピーしてから検証」は無意味になるため。
  'echo "sha256-target $file" >> "$CALLS"',
  '[ -f "$file" ] || exit 1',
  // The tarball check (FREEZE_SHA256) passes once curl wrote the file.
  // tarball のチェック（FREEZE_SHA256）は curl がファイルを書いた後なら通る。
  'if [ "$hash" = "$FREEZE_SHA256" ]; then exit 0; fi',
  'if [ "$hash" = "$FREEZE_BIN_SHA256" ]; then',
  '  case "$file" in',
  // Target inside the download scratch = the just-extracted binary: the real
  // check passes iff FREEZE_SHA256 and FREEZE_BIN_SHA256 describe the same
  // release, which PINS_DISAGREE=1 negates (a transposed pair) — the one
  // invariant the stub world models but can never compute.
  //
  // 日本語
  // ダウンロード用一時ディレクトリ内の対象 = 展開したばかりのバイナリ: 本物のチェックは
  // FREEZE_SHA256 と FREEZE_BIN_SHA256 が
  // 同じリリースを表すときだけ通る。PINS_DISAGREE=1 でそれを否定する（入れ違いのペア）。
  // スタブの世界では模せるが計算はできない唯一の不変条件。
  '  *qwen-review-tools.dl.*) [ "${PINS_DISAGREE:-0}" = 1 ] || exit 0 ;;',
  // Any other target = the cached bytes copied into the per-run dir:
  // CACHE_HASH_OK=1 means they are the pinned binary's; anything else is a
  // planted or stale cache and must be rejected.
  //
  // 日本語
  // それ以外の対象 = 実行ごとのディレクトリにコピーしたキャッシュのバイト列: CACHE_HASH_OK=1
  // なら固定バイナリのもの。
  // それ以外は仕込まれた or 古いキャッシュなので拒否しなければならない。
  '  *) [ "${CACHE_HASH_OK:-0}" = 1 ] && exit 0 ;;',
  '  esac',
  '  exit 1',
  'fi',
  'exit 1',
].join('\n');
const okTarStub = [
  'src=""; dest=""; prev=""',
  'for a in "$@"; do',
  '  [ "$prev" = "-xzf" ] && src="$a"',
  '  [ "$prev" = "-C" ] && dest="$a"',
  '  prev="$a"',
  'done',
  '[ -f "$src" ] || exit 1',
  'mkdir -p "$dest/freeze_x"',
  'printf \'#!/bin/bash\\necho "freeze ${FREEZE_VERSION}"\\n\' > "$dest/freeze_x/freeze"',
  'chmod +x "$dest/freeze_x/freeze"',
].join('\n');
// okTarStub's lying twin: the extracted binary REPORTS whatever version
// the scenario names. The report probes only the freeze this step installs,
// so the version-regex boundary coverage must ride in the promoted bytes.
//
// 日本語
// okTarStub の「嘘をつく」双子: 展開したバイナリが、シナリオが指定する任意のバージョンを「報告」
// する。
// レポートが調べるのはこのステップがインストールする freeze だけなので、
// バージョン正規表現の境界ケースは昇格するバイト列に乗せて検証する必要がある。
function lyingVersionTarStub(reportedVersion) {
  return [
    'src=""; dest=""; prev=""',
    'for a in "$@"; do',
    '  [ "$prev" = "-xzf" ] && src="$a"',
    '  [ "$prev" = "-C" ] && dest="$a"',
    '  prev="$a"',
    'done',
    '[ -f "$src" ] || exit 1',
    'mkdir -p "$dest/freeze_x"',
    `printf '#!/bin/bash\\necho "freeze ${reportedVersion}"\\n' > "$dest/freeze_x/freeze"`,
    'chmod +x "$dest/freeze_x/freeze"',
  ].join('\n');
}

// Extracts "nothing": the tarball checksum passes but the archive holds no
// freeze binary.
//
// 日本語
// 「何も」展開しない: tarball のチェックサムは通るが、アーカイブに freeze バイナリが無い。
const noBinTarStub = [
  'src=""; dest=""; prev=""',
  'for a in "$@"; do',
  '  [ "$prev" = "-xzf" ] && src="$a"',
  '  [ "$prev" = "-C" ] && dest="$a"',
  '  prev="$a"',
  'done',
  '[ -f "$src" ] || exit 1',
  'mkdir -p "$dest/freeze_x"',
].join('\n');

// The per-run tool dir's mktemp fails (RUNNER_TEMP unwritable), but the
// download-scratch mktemp still succeeds, honoring TMPDIR like the real one
// — so the scenario reaches the download-branch install with an empty
// `$tools_bin`.
//
// 日本語
// 実行ごとのツールディレクトリの mktemp は失敗する（RUNNER_TEMP に書けない）が、
// ダウンロード一時ディレクトリの mktemp は
// 本物と同じく TMPDIR を尊重して成功する。これでシナリオは `$tools_bin`
// が空のままダウンロード分岐のインストールに到達する。
const mktempNoToolsDirStub = [
  'for a in "$@"; do',
  '  case "$a" in',
  // The download-scratch template still succeeds: only the per-run tool
  // dir is unwritable in this scenario. The stub keeps the scratch dir's
  // name prefix — okSha256Stub keys on it to recognize the extracted
  // binary — while honoring TMPDIR like the real mktemp.
  //
  // 日本語
  // ダウンロード一時ディレクトリのテンプレートは成功する:
  // このシナリオで書けないのは実行ごとのツールディレクトリだけ。
  // スタブは一時ディレクトリ名のプレフィックスを保つ（okSha256Stub
  // はそれで展開済みバイナリを判別する）。TMPDIR も本物同様に尊重する。
  '    *qwen-review-tools.dl.*) ;;',
  '    *qwen-review-tools*) exit 1 ;;',
  '  esac',
  'done',
  'd="${TMPDIR:-/tmp}/qwen-review-tools.dl.mkstub-$$"',
  'mkdir -p "$d" && echo "$d"',
].join('\n');

// Hide the host's tmux so whether the step's apt branch runs depends on the
// scenario, not on the machine hosting the suite. Blank ONLY the tmux entry,
// never its directory: on GitHub-hosted ubuntu runners tmux lives in /usr/bin,
// and dropping the whole directory takes bash, grep, and tar down with it —
// every test below then died on ENOENT in CI while passing on tmux-less dev
// machines. The farm depends only on process.env.PATH, so build it once
// instead of per scenario: re-reading and re-symlinking every host PATH dir
// (a full /usr/bin on CI) for every scenario was most of this file's runtime.
//
// 日本語
// ホストの tmux を隠し、ステップの apt 分岐が走るかどうかを、
// スイートを動かすマシンではなくシナリオで決まるようにする。
// 隠すのは tmux のエントリだけでディレクトリは残す: GitHub ホストの ubuntu ランナーでは tmux は
// /usr/bin にあり、
// ディレクトリごと外すと bash・grep・tar まで消える（以前は CI で全テストが ENOENT で死に、tmux
// の無い開発機では通っていた）。
// このファーム（symlink の集合）は process.env.PATH にしか依存しないので、シナリオごとではなく 1
// 回だけ作る。
// シナリオごとにホストの全 PATH ディレクトリ（CI では /usr/bin 全体）を読み直して symlink
// し直すのが、このファイルの実行時間の大半だった。
let cachedTmuxlessPath = null;
let cachedTmuxlessRoot = null;
// 【補足】ホストの PATH を複製し、tmux だけを隠した symlink ファーム（偽 PATH）を作って返す。
// 結果はキャッシュし、afterAll で削除する。
function tmuxlessHostPath() {
  if (cachedTmuxlessPath !== null) return cachedTmuxlessPath;
  const root = mkdtempSync(join(tmpdir(), 'capture-tools-shadow-'));
  cachedTmuxlessRoot = root;
  let shadowSeq = 0;
  cachedTmuxlessPath = (process.env.PATH ?? '')
    .split(':')
    .map((d) => {
      if (!d || !existsSync(join(d, 'tmux'))) return d;
      const shadow = join(root, `shadow-${shadowSeq++}`);
      mkdirSync(shadow);
      for (const name of readdirSync(d)) {
        if (name === 'tmux') continue;
        try {
          symlinkSync(join(d, name), join(shadow, name));
        } catch {
          // An unreadable or racing entry stays unresolved, same as a host
          // PATH entry the harness could never see.
          //
          // 日本語
          // 読めない・競合するエントリは未解決のままにする（ハーネスから見えないホストの PATH
          // エントリと同じ扱い）。
        }
      }
      return shadow;
    })
    .filter(Boolean)
    .join(':');
  return cachedTmuxlessPath;
}
// The farm is cached across all scenarios, so no per-scenario finally owns
// it; the suite removes it once here.
//
// 日本語
// ファームは全シナリオで共有キャッシュされるので、シナリオごとの finally では削除できない。
// スイート終了時にここで 1 回だけ削除する。
afterAll(() => {
  if (cachedTmuxlessRoot !== null) {
    rmSync(cachedTmuxlessRoot, { recursive: true, force: true });
  }
});

// 【補足】capture-tools インストールステップ（tmux と freeze のインストール）を、
// スタブ化したコマンド群で `bash -e -o pipefail` 実行するハーネス。
// 引数でスタブやキャッシュの状態を切り替え、戻り値で stdout・呼び出し記録・GITHUB_PATH
// の中身・漏れた一時ファイル等を返す。
function runCaptureToolsStep({
  stubs = {},
  cacheFreeze = null,
  cacheHashOk = false,
  pinsDisagree = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-tools-'));
  try {
    const bin = join(dir, 'bin');
    const homeDir = join(dir, 'home');
    const tmpRoot = join(dir, 'tmp');
    const runnerTemp = join(dir, 'runner-temp');
    const ghPath = join(dir, 'github_path');
    const calls = join(dir, 'calls');
    execFileSync('mkdir', ['-p', bin, homeDir, tmpRoot, runnerTemp]);
    // Seed a prior step's entry: on the hosted-runner path setup-node
    // appends the pinned node dir before this step runs, so a `>>` → `>`
    // regression clobbers it — invisible against an empty file.
    //
    // 日本語
    // 前のステップのエントリを仕込む: ホスト型ランナーの経路では setup-node
    // がこのステップより前に固定の node ディレクトリを追記するので、
    // `>>` → `>` の回帰があるとそれを上書きしてしまう（空ファイル相手では見えない）。
    writeFileSync(ghPath, '/sentinel/setup-node/bin\n');
    writeFileSync(calls, '');
    const write = (name, body) => {
      const p = join(bin, name);
      writeFileSync(p, `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n${body}\n`);
      chmodSync(p, 0o755);
    };
    // Default stub world: Linux x86_64, sudo present but NOT passwordless
    // (also keeps a developer's real sudo from ever running during tests),
    // broken apt, dead network, rejecting checksum — the WORST runner. Tests
    // override per scenario.
    //
    // 日本語
    // 既定のスタブの世界: Linux x86_64、sudo はあるがパスワード無しではない（開発者の本物の sudo
    // がテスト中に動くことも防ぐ）、
    // apt は壊れている、ネットワークは死んでいる、チェックサムは拒否する — 最悪のランナー。
    // テストごとにシナリオで上書きする。
    write('uname', 'echo "Linux x86_64"');
    write('sudo', 'exit 1');
    // Shadow any REAL freeze on the developer's PATH: a stub that fails the
    // version probe forces the download path deterministically.
    //
    // 日本語
    // 開発者の PATH 上の本物の freeze を隠す: バージョン確認で失敗するスタブにより、
    // 決定的にダウンロード経路を通らせる。
    write('freeze', 'exit 1');
    write('curl', 'exit 22');
    write('sha256sum', 'exit 1');
    write('apt-get', 'exit 100');
    for (const [name, body] of Object.entries(stubs)) {
      write(name, body);
    }
    const cacheDir = join(homeDir, '.qwen-review-tools/bin');
    if (cacheFreeze !== null) {
      execFileSync('mkdir', ['-p', cacheDir]);
      const p = join(cacheDir, 'freeze');
      writeFileSync(p, cacheFreeze);
      chmodSync(p, 0o755);
    }
    const { run, env } = captureToolsSource();
    const hostPath = tmuxlessHostPath();
    const harness = [
      `export HOME="${homeDir}"`,
      `export GITHUB_PATH="${ghPath}"`,
      `export CALLS="${calls}"`,
      // Pin TMPDIR: a regression to an untemplated `mktemp -d` puts the
      // download-scratch dir here, where leakedTmpEntries below sees it, and
      // the mktemp-failure stubs honor TMPDIR like the real mktemp.
      //
      // 日本語
      // TMPDIR を固定する: テンプレート無しの `mktemp -d` に戻る回帰があると、
      // ダウンロード一時ディレクトリがここに作られ、
      // 下の leakedTmpEntries で検出できる。また mktemp 失敗スタブも本物同様に TMPDIR を尊重する。
      `export TMPDIR="${tmpRoot}"`,
      // The promoted per-run dir is created under RUNNER_TEMP, which survives
      // across jobs on the shared pool; 'Clean stale agent state' removes the
      // stale dirs before each run (pinned in the wiring block below).
      //
      // 日本語
      // 昇格する実行ごとのディレクトリは RUNNER_TEMP 配下に作られ、
      // 共有プールではジョブをまたいで残る。
      // 「Clean stale agent state」が各実行の前に古いディレクトリを消す（下の wiring
      // ブロックで固定）。
      `export RUNNER_TEMP="${runnerTemp}"`,
      `export FREEZE_VERSION="${env.FREEZE_VERSION}"`,
      `export FREEZE_SHA256="${env.FREEZE_SHA256}"`,
      `export FREEZE_BIN_SHA256="${env.FREEZE_BIN_SHA256}"`,
      ...(cacheHashOk ? ['export CACHE_HASH_OK=1'] : []),
      ...(pinsDisagree ? ['export PINS_DISAGREE=1'] : []),
      run,
    ].join('\n');
    let status = 0;
    let stdout = '';
    try {
      // `bash -e -o pipefail` mirrors the runner's default shell for `run:`
      // blocks — the exact mode under which one unguarded failure kills a step.
      //
      // 日本語
      // `bash -e -o pipefail` は、ランナーが `run:`
      // ブロックに使う既定のシェルを模している（ガードのない失敗 1 つでステップが止まるモード）。
      stdout = execFileSync('bash', ['-e', '-o', 'pipefail', '-c', harness], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${hostPath}` },
      });
    } catch (e) {
      status = e.status ?? 1;
      stdout = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    }
    // The dir GITHUB_PATH names is the ONLY PATH entry this step adds for the
    // job's later steps; its contents are exactly what those steps can
    // resolve ahead of the system gh/git.
    //
    // 日本語
    // GITHUB_PATH が指すディレクトリは、このステップがジョブの後続ステップに追加する唯一の PATH
    // エントリ。
    // その中身がそのまま、後続ステップがシステムの gh/git より先に解決できるものになる。
    const ghPathContent = readFileSync(ghPath, 'utf8');
    const ghPathLines = ghPathContent.split('\n').filter((l) => l !== '');
    const promotedDir =
      ghPathLines.find((l) => l.includes('qwen-review-tools.')) ?? '';
    const promotedFreeze = promotedDir ? join(promotedDir, 'freeze') : '';
    const promotedFreezeExists =
      promotedDir !== '' && existsSync(promotedFreeze);
    return {
      status,
      stdout,
      freezeVersion: env.FREEZE_VERSION,
      ghPath: ghPathContent,
      // The seeded setup-node entry must survive the step's append.
      // 仕込んだ setup-node のエントリは、ステップの追記後も残っていなければならない。
      ghPathSentinelSurvived: ghPathLines.includes('/sentinel/setup-node/bin'),
      runnerTemp,
      calls: readFileSync(calls, 'utf8'),
      promotedDir: promotedDir || null,
      promotedEntries:
        promotedDir !== '' && existsSync(promotedDir)
          ? readdirSync(promotedDir)
          : [],
      promotedFreezeExists,
      // Existence is not usability: later steps execute mode bits, not files.
      // 存在するだけでは使えない: 後続ステップが実行できるかは実行ビット（mode bits）次第。
      promotedFreezeExecutable:
        promotedFreezeExists && (statSync(promotedFreeze).mode & 0o111) !== 0,
      // 0700 (mktemp's default) keeps any other job on the shared runner
      // out of the dir this step promotes onto PATH.
      //
      // 日本語
      // 0700（mktemp の既定）にすることで、共有ランナー上の他のジョブが、このステップが PATH
      // に昇格するディレクトリに触れないようにする。
      promotedDirMode:
        promotedDir !== '' && existsSync(promotedDir)
          ? statSync(promotedDir).mode & 0o777
          : null,
      // The persistent cache dir is storage only — never promoted onto PATH.
      // The content snapshot outlives the scenario-dir cleanup for assertions.
      //
      // 日本語
      // 常駐キャッシュのディレクトリは保存用のみで、PATH には決して昇格しない。
      // 中身のスナップショットはアサーション用にシナリオの掃除後も残す。
      cacheFreezeExists: existsSync(join(cacheDir, 'freeze')),
      cacheFreezeContent: existsSync(join(cacheDir, 'freeze'))
        ? readFileSync(join(cacheDir, 'freeze'), 'utf8')
        : null,
      // Leak snapshots, taken before the scenario cleanup below: on the
      // persistent runner anything the step leaves behind accumulates
      // forever. TMPDIR catches a regression to an untemplated `mktemp -d`;
      // the templated scratch dir and the promoted tool dir land in the
      // separate RUNNER_TEMP tree, where only the promoted dir is exempt —
      // later steps of the same job still execute from it, and 'Clean stale
      // agent state' removes it before the next run.
      //
      // 日本語
      // 漏れ（後始末忘れ）のスナップショット。下のシナリオ掃除より前に取る: 常駐ランナーでは、
      // ステップが残したものは永遠に蓄積する。
      // TMPDIR はテンプレート無し `mktemp -d` への回帰を捕まえる。
      // テンプレート付きの一時ディレクトリと昇格したツールディレクトリは
      // 別の RUNNER_TEMP ツリーに置かれ、
      // そこで例外なのは昇格ディレクトリだけ（同じジョブの後続ステップがそこから実行し、
      // 次の実行前に「Clean stale agent state」が消す）。
      leakedTmpEntries: readdirSync(tmpRoot),
      leakedRunnerTempEntries: readdirSync(runnerTemp).filter(
        (e) => promotedDir === '' || e !== basename(promotedDir),
      ),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 【補足】capture-tools ステップの実行テスト群。「レビューを決して失敗させない」
// 「検証済み（チェックサム一致）のバイナリだけを PATH に載せる」
// 「一時ファイルを漏らさない」「縮退時は必ず理由を出力する」という契約をシナリオごとに検証する。
describe('capture-tools install step (real bash, stubbed binaries)', () => {
  it('exits 0 on the worst runner — no passwordless sudo, broken apt, dead network', () => {
    const r = runCaptureToolsStep();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze download failed');
    // The other half of the every-degraded-path-says-why contract.
    // 「縮退するすべての経路で理由を言う」契約のもう半分。
    expect(r.stdout).toContain('tmux unavailable');
    // Part of the never-stalls contract: a hung connection must abort at the
    // cap, not run out the job budget.
    //
    // 日本語
    // 「決して止まらない」契約の一部: ハングした接続は、
    // ジョブ予算を使い切るのではなく上限で中断しなければならない。
    expect(r.calls).toContain('--connect-timeout 10 --max-time 90');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    // Nothing verified installed, and the default stub world keeps a freeze
    // on PATH — the report names that risk without executing the plant.
    //
    // 日本語
    // 検証済みのものは何もインストールされず、既定のスタブ世界では PATH 上に freeze がある。
    // レポートは仕込まれたものを実行せずにそのリスクを指摘する。
    expect(r.stdout).toContain('no verified freeze installed');
    // A run that installs nothing must not prepend an empty dir to the
    // job's PATH.
    //
    // 日本語
    // 何もインストールしない実行は、ジョブの PATH の先頭に空のディレクトリを足してはならない。
    expect(r.ghPath).not.toContain('qwen-review-tools.');
    // A failed download still cleans its scratch dir: cleanup moved inside
    // the success branch leaks it on every dead-network run.
    //
    // 日本語
    // ダウンロードが失敗しても一時ディレクトリは掃除する: 掃除処理を成功分岐の中に移すと、
    // ネットワークが死んでいる実行のたびに漏れる。
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('exits 0 when the checksum rejects the download — and installs nothing', () => {
    // tar is stubbed to SUCCEED so the rejection is attributable to the
    // checksum alone: with tar unstubbed, deleting the sha256sum clause from
    // the workflow failed at tar instead and shipped green.
    //
    // 日本語
    // tar は「成功」するスタブにして、拒否の原因がチェックサムだけにあると言えるようにする。tar
    // をスタブ化しないと、
    // ワークフローから sha256sum の節を削除しても tar の段階で失敗するだけで、
    // テストは緑のまま出荷されていた。
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: 'exit 1', tar: okTarStub },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze checksum mismatch');
    expect(r.calls).toContain('sha256sum ');
    expect(r.calls).not.toContain('tar ');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    // The mktemp cleanup is load-bearing on the persistent runner:
    // RUNNER_TEMP survives across runs there, so a leaked scratch dir +
    // tarball accumulates forever.
    //
    // 日本語
    // 常駐ランナーでは mktemp の掃除が欠かせない: そこでは RUNNER_TEMP が実行をまたいで残るので、
    // 漏れた一時ディレクトリと tarball が永遠にたまる。
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('happy path promotes a FRESH per-run dir holding exactly the pinned freeze', () => {
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: okTarStub },
    });
    expect(r.status).toBe(0);
    // The platform gate's exact invocation: `uname -m` alone returns x86_64,
    // which never equals 'Linux x86_64' — the download branch would silently
    // never run again.
    //
    // 日本語
    // プラットフォームゲートの正確な呼び出し: `uname -m` だけだと x86_64 を返し、'Linux x86_64'
    // とは一致しない。
    // するとダウンロード分岐が二度と実行されなくなる（しかも黙って）。
    expect(r.calls).toContain('uname -sm');
    // The full flag set: dropping `-L` leaves curl writing 0 bytes of a 302
    // redirect, which the checksum stage then blames on the pin/SHA pair;
    // --retry-connrefused covers the refusals --retry alone ignores.
    //
    // 日本語
    // フラグ一式: `-L` を外すと curl は 302 リダイレクトの 0 バイトを書き、
    // チェックサム段階がそれを pin/SHA の組の問題にしてしまう。
    // --retry-connrefused は --retry だけでは無視される接続拒否もカバーする。
    expect(r.calls).toContain(
      'curl -fsSL --retry 2 --retry-connrefused --connect-timeout 10 --max-time 90 -o',
    );
    // The pairing later steps depend on: the executable binary IN the dir
    // GITHUB_PATH names, holding nothing else — one without the other and
    // freeze is invisible, missing, or shadowed by a planted neighbour.
    //
    // 日本語
    // 後続ステップが依存する組み合わせ: GITHUB_PATH が指すディレクトリ「の中に」
    // 実行可能なバイナリがあり、他には何も無いこと。
    // 片方だけだと freeze が見えない・存在しない・隣に仕込まれたものに隠される。
    expect(r.promotedEntries).toStrictEqual(['freeze']);
    expect(r.promotedFreezeExecutable).toBe(true);
    expect(r.promotedDirMode).toBe(0o700);
    // The promoted dir is a fresh per-run dir, never the persistent cache:
    // $HOME survives across runs on the self-hosted runner and is writable
    // by any earlier job, so promoting it would resolve planted binaries
    // ahead of the system gh/git in the secret-bearing review step.
    //
    // 日本語
    // 昇格するディレクトリは実行ごとの新しいもので、常駐キャッシュでは決してない:
    // セルフホストランナーでは $HOME が実行をまたいで残り、
    // 過去のどのジョブからも書き込めるので、それを昇格すると、
    // シークレットを持つレビューステップでシステムの gh/git より先に
    // 仕込まれたバイナリが解決されてしまう。
    expect(r.ghPath).toContain('qwen-review-tools.');
    expect(r.ghPath).not.toContain('.qwen-review-tools');
    // ~/.local/bin is a persistent runner's general-purpose dumping ground:
    // promoting it would resolve arbitrary binaries ahead of the system
    // gh/git in the secret-bearing review step.
    //
    // 日本語
    // ~/.local/bin は常駐ランナーの汎用の置き場: 昇格すると、
    // シークレットを持つレビューステップでシステムの gh/git
    // より先に任意のバイナリが解決されてしまう。
    expect(r.ghPath).not.toContain('.local/bin');
    // The append must not clobber what an earlier step (setup-node) wrote.
    // 追記は、以前のステップ（setup-node）が書いたものを上書きしてはならない。
    expect(r.ghPathSentinelSurvived).toBe(true);
    // The promoted dir must live inside the RUNNER_TEMP tree the stale-state
    // sweep owns — anywhere else leaks one dir + one binary per run.
    //
    // 日本語
    // 昇格するディレクトリは、古い状態の掃除が管理する RUNNER_TEMP
    // ツリー内に置かれなければならない（他の場所だと実行ごとにディレクトリとバイナリが 1
    // つずつ漏れる）。
    expect(r.promotedDir.startsWith(r.runnerTemp + sep)).toBe(true);
    // The verified download refreshes the cache for the next run.
    // 検証済みのダウンロードが、次の実行のためにキャッシュを更新する。
    expect(r.cacheFreezeExists).toBe(true);
    expect(r.stdout).toContain(r.freezeVersion);
    // The pinned version resolved, so the stale-renderer warning stays silent.
    // 固定バージョンが解決されたので、古いレンダラーの警告は出ない。
    expect(r.stdout).not.toContain('not the pinned');
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('accepts a cache whose bytes re-verify against the pinned hash — no download', () => {
    const r = runCaptureToolsStep({
      cacheFreeze: '#!/bin/bash\necho "freeze ${FREEZE_VERSION}"\n',
      cacheHashOk: true,
      stubs: { sha256sum: okSha256Stub },
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('sha256sum ');
    // Copy-then-verify: the verified bytes must be the promoted per-run
    // copy — verifying the cache source instead would re-open the swap the
    // ordering exists to close.
    //
    // 日本語
    // コピーしてから検証: 検証するバイト列は昇格した実行ごとのコピーでなければならない。
    // キャッシュ元を検証すると、この順序で塞いでいる差し替え（swap）の隙間が再び開く。
    expect(r.calls).toContain(`sha256-target ${join(r.promotedDir, 'freeze')}`);
    // The hash gate cleared, so the checksummed download stays skipped.
    // ハッシュゲートを通過したので、チェックサム付きダウンロードはスキップされたまま。
    expect(r.calls).not.toContain('curl ');
    expect(r.promotedEntries).toStrictEqual(['freeze']);
    expect(r.promotedFreezeExecutable).toBe(true);
    expect(r.cacheFreezeExists).toBe(true);
    expect(r.ghPathSentinelSurvived).toBe(true);
    expect(r.promotedDir.startsWith(r.runnerTemp + sep)).toBe(true);
    expect(r.stdout).toContain(r.freezeVersion);
    expect(r.stdout).not.toContain('not the pinned');
    // A hash-valid cache hit never enters the platform-degradation branch.
    // ハッシュが正しいキャッシュヒットは、プラットフォーム縮退の分岐に入らない。
    expect(r.stdout).not.toContain('freeze unavailable');
  });

  it('hash-rejects a planted cache freeze that merely REPORTS the pinned version', () => {
    // The planted binary's --version lies about the pin — the old design
    // promoted the cache dir and trusted exactly this self-report. The marker
    // lives OUTSIDE the scenario dir (which the harness deletes) and proves
    // the plant never executes on the new path.
    //
    // 日本語
    // 仕込まれたバイナリの --version は固定バージョンだと嘘をつく。
    // 旧設計はキャッシュディレクトリを昇格し、まさにこの自己申告を信じていた。
    // マーカーはシナリオディレクトリ（ハーネスが削除する）の「外」に置き、
    // 新しい経路で仕込みが一度も実行されないことを証明する。
    const markerDir = mkdtempSync(join(tmpdir(), 'planted-marker-'));
    try {
      const planted = `#!/bin/bash
touch "${join(markerDir, 'pwned')}"
echo "freeze \${FREEZE_VERSION}"
`;
      const r = runCaptureToolsStep({
        cacheFreeze: planted,
        stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: okTarStub },
      });
      expect(r.status).toBe(0);
      expect(r.calls).toContain('sha256sum ');
      // The rejection speaks: a silent rm here is exactly the degradation
      // the step's report exists to prevent.
      //
      // 日本語
      // 拒否したことを出力する: ここで黙って rm するのは、
      // ステップのレポートが防ぐべき「黙った縮退」そのもの。
      expect(r.stdout).toContain('cached freeze failed re-verification');
      expect(existsSync(join(markerDir, 'pwned'))).toBe(false);
      // The mismatch deletes the plant and forces the checksummed re-download.
      // 不一致なら仕込みを削除し、チェックサム付きの再ダウンロードを強制する。
      expect(r.calls).toContain('curl ');
      expect(r.promotedEntries).toStrictEqual(['freeze']);
      expect(r.promotedFreezeExists).toBe(true);
      // The cache now holds the verified download, not the plant.
      // キャッシュには仕込みではなく検証済みのダウンロードが入っている。
      expect(r.cacheFreezeExists).toBe(true);
      expect(r.cacheFreezeContent).not.toBe(planted);
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('deletes BOTH copies of a hash-rejected cache when the re-download cannot run', () => {
    // Dead-network twin of the scenario above: a successful re-download
    // overwrites both copies anyway, so only this variant catches a dropped
    // `rm -f` — with it gone the plant survives in the promoted per-run dir
    // and in the cache, and the step's own report probe executes it. The
    // default stubs model the dead network (curl exits 22); the marker
    // outside the scenario dir proves the plant never runs.
    //
    // 日本語
    // 上のシナリオのネットワーク断版:
    // 再ダウンロードが成功すればどのみち両方のコピーが上書きされるので、`rm -f`
    // の削除漏れを捕まえられるのはこちらだけ。
    // rm が無いと仕込みが実行ごとのディレクトリとキャッシュの両方に残り、
    // ステップ自身のレポート用プローブがそれを実行してしまう。
    // 既定のスタブはネットワーク断を模す（curl が 22 で終わる）。
    // シナリオディレクトリ外のマーカーで、仕込みが実行されないことを証明する。
    const markerDir = mkdtempSync(join(tmpdir(), 'planted-deadnet-marker-'));
    try {
      const planted = `#!/bin/bash
touch "${join(markerDir, 'pwned')}"
echo "freeze \${FREEZE_VERSION}"
`;
      const r = runCaptureToolsStep({ cacheFreeze: planted });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('cached freeze failed re-verification');
      expect(r.stdout).toContain('freeze download failed');
      expect(existsSync(join(markerDir, 'pwned'))).toBe(false);
      expect(r.promotedFreezeExists).toBe(false);
      expect(r.cacheFreezeExists).toBe(false);
      // A failed re-download still cleans its scratch dir.
      // 再ダウンロードが失敗しても一時ディレクトリは掃除する。
      expect(r.leakedTmpEntries).toStrictEqual([]);
      expect(r.leakedRunnerTempEntries).toStrictEqual([]);
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('downloads even with a freeze already on PATH, and warns of it without executing it', () => {
    // PATH presence never satisfies the pin — the checksummed download runs
    // regardless (the removed trust branch accepted a self-reported
    // version). When the download fails, later steps still resolve the PATH
    // freeze; the report says so WITHOUT executing it — probing --version
    // is exactly the execution the trust model forbids.
    //
    // 日本語
    // PATH 上にあるだけでは固定バージョンを満たさない。
    // チェックサム付きダウンロードは必ず走る（削除した「信頼する」
    // 分岐は自己申告のバージョンを受け入れていた）。
    // ダウンロードが失敗すると後続ステップは PATH 上の freeze を解決するので、
    // レポートはそれを実行「せずに」その旨を伝える。
    // --version を調べること自体が、信頼モデルが禁じる実行だから。
    const r = runCaptureToolsStep({
      stubs: { freeze: 'echo "freeze version 0.0.1"' },
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('curl ');
    expect(r.stdout).toContain('no verified freeze installed');
    // The stub's version line reaches stdout only if the report executed
    // it — absence is the non-execution proof.
    //
    // 日本語
    // スタブのバージョン行が stdout に出るのはレポートがそれを実行した場合だけ。
    // 出ていないことが「実行していない」証明になる。
    expect(r.stdout).not.toContain('freeze version 0.0.1');
  });

  it('the report rejects an installed freeze whose version merely CONTAINS the pin', () => {
    // A downgrade (0.2.20 -> 0.2.2): the newer version contains the older
    // pin as a substring, so an unanchored grep matched it and silently
    // voided the pin. The digit-bounded regex guards the report's warning —
    // a substring match would silence the very degradation the report
    // exists to surface. The report probes only the installed freeze, so
    // the lying version ships in the extracted binary itself.
    //
    // 日本語
    // ダウングレード（0.2.20 -> 0.2.2）: 新しいバージョンは古い固定値を部分文字列として含むので、
    // アンカーなしの grep がマッチし、固定が黙って無効になっていた。
    // 数字の境界付き正規表現がレポートの警告を守る（部分一致だと、
    // レポートが表に出すべき縮退そのものを黙らせてしまう）。
    // レポートが調べるのはインストールした freeze だけなので、
    // 嘘のバージョンは展開したバイナリ自体に乗せる。
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: lyingVersionTarStub('${FREEZE_VERSION}0'),
      },
    });
    expect(r.status).toBe(0);
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.stdout).toContain('not the pinned');
  });

  it('the report rejects an installed freeze extending the pin with a leading digit', () => {
    // Mirror of the CONTAINS case (pin 0.2.2, resolved 10.2.2): without the
    // LEFT digit boundary the grep matches and the warning is silenced.
    //
    // 日本語
    // CONTAINS ケースの鏡像（固定 0.2.2、解決結果 10.2.2）: 「左側」の数字境界が無いと grep
    // がマッチして警告が出なくなる。
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: lyingVersionTarStub('1${FREEZE_VERSION}'),
      },
    });
    expect(r.status).toBe(0);
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.stdout).toContain('not the pinned');
  });

  it('the report names an installed freeze whose --version is silent', () => {
    // A pinned release whose --version emits nothing is broken, not stale —
    // the report says so instead of echoing a blank version line. The probe
    // targets the installed freeze, so the silent binary ships in the
    // promoted bytes.
    //
    // 日本語
    // --version が何も出力しない固定リリースは「古い」のではなく「壊れている」:
    // レポートは空のバージョン行を出す代わりにそう伝える。
    // プローブはインストールした freeze を対象にするので、
    // 何も出さないバイナリは昇格するバイト列に乗せる。
    const silentTarStub = [
      'src=""; dest=""; prev=""',
      'for a in "$@"; do',
      '  [ "$prev" = "-xzf" ] && src="$a"',
      '  [ "$prev" = "-C" ] && dest="$a"',
      '  prev="$a"',
      'done',
      '[ -f "$src" ] || exit 1',
      'mkdir -p "$dest/freeze_x"',
      'printf \'#!/bin/bash\\nexit 0\\n\' > "$dest/freeze_x/freeze"',
      'chmod +x "$dest/freeze_x/freeze"',
    ].join('\n');
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: silentTarStub,
      },
    });
    expect(r.status).toBe(0);
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.stdout).toContain('produced no version output');
  });

  it('never executes a freeze already on PATH — even one REPORTING the pinned version', () => {
    // The removed trust branch accepted any PATH freeze whose own --version
    // matched the pin — a self-report the step's own FREEZE_BIN_SHA256
    // comment calls attacker-controllable, from dirs (~/.local/bin on the
    // hosted runner, any user-writable PATH dir on the persistent one) that
    // are writable between jobs. The marker lives OUTSIDE the scenario dir
    // and proves the plant never runs; the checksummed download replaces
    // it even when it lies well.
    //
    // 日本語
    // 削除した「信頼する」分岐は、自分の --version が固定値と一致する PATH 上の freeze
    // なら何でも受け入れていた。
    // これはステップ自身の FREEZE_BIN_SHA256 コメントが「攻撃者が制御できる」
    // と書いている自己申告で、しかも
    // ジョブ間で書き込み可能なディレクトリ（ホスト型では ~/.local/bin、
    // 常駐ランナーでは利用者が書ける任意の PATH ディレクトリ）から来る。
    // マーカーはシナリオディレクトリの外に置いて仕込みが実行されないことを証明する。
    // チェックサム付きダウンロードは、うまく嘘をつかれても置き換える。
    const markerDir = mkdtempSync(join(tmpdir(), 'planted-path-marker-'));
    try {
      const planted = `#!/bin/bash
touch "${join(markerDir, 'pwned')}"
echo "freeze \${FREEZE_VERSION}"
`;
      const r = runCaptureToolsStep({
        stubs: {
          freeze: planted,
          curl: okCurlStub,
          sha256sum: okSha256Stub,
          tar: okTarStub,
        },
      });
      expect(r.status).toBe(0);
      expect(existsSync(join(markerDir, 'pwned'))).toBe(false);
      expect(r.calls).toContain('curl ');
      expect(r.promotedEntries).toStrictEqual(['freeze']);
      expect(r.promotedFreezeExists).toBe(true);
      // The verified download shadows the plant, so no degradation warning.
      // 検証済みのダウンロードが仕込みを覆い隠すので、縮退の警告は出ない。
      expect(r.stdout).not.toContain('not the pinned');
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  it('installs nothing when the per-run mktemp fails — never at an empty-prefix path', () => {
    // With `$tools_bin` empty the UNGUARDED download-branch install
    // resolved to `/freeze`: harmless for an unprivileged job, but a
    // root-in-container self-hosted runner writes it and reports success
    // with nothing on PATH. The install stub succeeds like root would, so
    // without the guard its recorded call at the empty-prefix target fails
    // this test.
    //
    // 日本語
    // `$tools_bin` が空だと、ガードのないダウンロード分岐のインストール先が `/freeze`
    // になっていた: 権限の無いジョブなら無害だが、
    // コンテナ内 root のセルフホストランナーでは書き込めてしまい、PATH
    // 上に何も無いのに成功と報告する。
    // install スタブは root と同じく成功するので、ガードが無ければ、
    // 空プレフィックスの宛先への呼び出し記録でこのテストが失敗する。
    const r = runCaptureToolsStep({
      stubs: {
        mktemp: mktempNoToolsDirStub,
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        install: 'exit 0',
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze install failed');
    expect(r.calls).not.toMatch(/^install /m);
    expect(r.promotedDir).toBeNull();
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('ignores a hash-valid cache when the per-run mktemp fails — never installs at an empty-prefix path', () => {
    // Cache-path twin of the download-path guard: without the cache branch's
    // `[ -n "$tools_bin" ] &&`, the install target resolves to `/freeze` and
    // the recorded call fails this test. The valid cache must survive: it is
    // only ever deleted on a hash mismatch, not because the per-run dir is
    // absent.
    //
    // 日本語
    // ダウンロード経路のガードのキャッシュ経路版: キャッシュ分岐の `[ -n "$tools_bin" ] &&`
    // が無いとインストール先が `/freeze` になり、
    // 記録された呼び出しでこのテストが失敗する。正しいキャッシュは残らなければならない:
    // 削除されるのはハッシュ不一致のときだけで、
    // 実行ごとのディレクトリが無いからではない。
    const r = runCaptureToolsStep({
      cacheFreeze: '#!/bin/bash\necho "freeze ${FREEZE_VERSION}"\n',
      cacheHashOk: true,
      stubs: {
        mktemp: mktempNoToolsDirStub,
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        install: 'exit 0',
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze install failed');
    expect(r.calls).not.toMatch(/^install /m);
    expect(r.promotedDir).toBeNull();
    expect(r.cacheFreezeExists).toBe(true);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('exits 0 when tar extraction fails — and installs nothing', () => {
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: 'exit 1' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze tarball extraction failed');
    expect(r.calls).toContain('tar ');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('exits 0 when the verified tarball contains no freeze binary — and installs nothing', () => {
    const r = runCaptureToolsStep({
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: noBinTarStub },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('verified tarball contains no freeze binary');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('refuses a verified tarball whose extracted binary misses FREEZE_BIN_SHA256', () => {
    // The two pins must describe the same release: the harness stubs key on
    // these same values, so a transposed pair passes every other scenario —
    // PINS_DISAGREE models the transposition, and the step must fail closed
    // at the self-check instead of promoting bytes the pin rejects.
    //
    // 日本語
    // 2 つの固定値は同じリリースを表さなければならない: ハーネスのスタブも同じ値で判定するので、
    // 入れ違いのペアは他のすべてのシナリオを通ってしまう。
    // PINS_DISAGREE がその入れ違いを模し、ステップは固定値が拒否するバイト列を昇格する代わりに、
    // 自己チェックで失敗側に倒れ（fail closed）なければならない。
    const r = runCaptureToolsStep({
      pinsDisagree: true,
      stubs: { curl: okCurlStub, sha256sum: okSha256Stub, tar: okTarStub },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'extracted freeze does not match FREEZE_BIN_SHA256',
    );
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('exits 0 when the freeze install fails — and installs nothing', () => {
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        install: 'exit 1',
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze install failed');
    expect(r.promotedFreezeExists).toBe(false);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
  });

  it('keeps the promoted install when the cache update fails — and says so', () => {
    // The only scenario that fails the cache write while the per-run install
    // succeeds: the `|| echo` tolerance line is the degradation-reporting
    // contract here, and with it gone this branch shipped untested.
    //
    // 日本語
    // 実行ごとのインストールは成功し、キャッシュへの書き込みだけが失敗する唯一のシナリオ: ここでは
    // `|| echo` の許容行が縮退報告の契約であり、
    // それが無いとこの分岐はテストされないまま出荷されていた。
    const r = runCaptureToolsStep({
      stubs: {
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
        // Fails only on the persistent-cache target; the per-run install
        // must succeed — and like the real install, a success copies the
        // bytes the promotedFreezeExists assertion below checks.
        //
        // 日本語
        // 常駐キャッシュが宛先のときだけ失敗する。実行ごとのインストールは成功しなければならず、
        // 本物の install と同じく、
        // 成功時には下の promotedFreezeExists アサーションが確認するバイト列をコピーする。
        install: [
          'for a in "$@"; do',
          '  case "$a" in */.qwen-review-tools/*) exit 1 ;; esac',
          'done',
          'cp "$3" "$4" || exit 1',
          'chmod 0755 "$4"',
        ].join('\n'),
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('freeze cache update failed');
    expect(r.promotedFreezeExists).toBe(true);
    expect(r.cacheFreezeExists).toBe(false);
    expect(r.leakedTmpEntries).toStrictEqual([]);
    expect(r.leakedRunnerTempEntries).toStrictEqual([]);
  });

  it('says why freeze is absent on a non-x86_64 runner', () => {
    // The platform guard used to skip the download silently: a pool
    // migrating to arm64 would degrade every capture with zero log lines,
    // contradicting the step's own never-degrade-silently contract.
    //
    // 日本語
    // 以前はプラットフォームガードが黙ってダウンロードをスキップしていた: arm64
    // に移行するプールでは、ログ 1 行も無くすべてのキャプチャが縮退し、
    // ステップ自身の「黙って縮退しない」契約に反していた。
    const r = runCaptureToolsStep({
      stubs: { uname: 'echo "Linux aarch64"', tmux: 'echo "tmux 3.4"' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      'freeze unavailable on Linux aarch64; rendering captures will degrade to ans-only.',
    );
    expect(r.calls).not.toContain('curl ');
    expect(r.promotedFreezeExists).toBe(false);
  });

  it('skips apt entirely when tmux is already present', () => {
    // Both runner classes usually have tmux: without the guard every review
    // would re-run apt-get update+install.
    //
    // 日本語
    // どちらのランナー種別にも通常は tmux がある: ガードが無いと、毎回のレビューで apt-get
    // update+install をやり直してしまう。
    const r = runCaptureToolsStep({
      stubs: { tmux: 'echo "tmux 3.4"', sudo: 'exit 0' },
    });
    expect(r.status).toBe(0);
    expect(r.calls).not.toContain('apt-get');
    expect(r.stdout).toContain('tmux 3.4');
  });

  it('uses passwordless sudo for tmux only — freeze installs without sudo', () => {
    // The hosted-runner shape: sudo works. The default stubs pin sudo to
    // exit 1, so before this scenario no test ever executed the apt branch
    // and a regression breaking it shipped green while tmux stayed missing.
    // The sudo stub EXECs what it is given, so apt-get really runs: a sudo
    // that swallowed its arguments would log success while tmux stayed out.
    //
    // 日本語
    // ホスト型ランナーの形: sudo が使える。既定のスタブは sudo を exit 1 に固定しているので、
    // このシナリオ以前は apt 分岐を実行するテストが無く、
    // それを壊す回帰が tmux 不在のまま緑で出荷されていた。sudo スタブは受け取ったものを exec
    // するので apt-get が本当に実行される:
    // 引数を飲み込む sudo なら、tmux が入らないまま成功と記録してしまう。
    const r = runCaptureToolsStep({
      stubs: {
        sudo: ['if [ "${1:-}" = "-n" ]; then shift; fi', 'exec "$@"'].join(
          '\n',
        ),
        'apt-get': 'exit 0',
        curl: okCurlStub,
        sha256sum: okSha256Stub,
        tar: okTarStub,
      },
    });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('sudo apt-get update -qq');
    expect(r.calls).toContain('sudo -n true');
    expect(r.calls).toContain('sudo apt-get install -y -qq tmux');
    // Anchored without sudo's prefix: proof of the exec passthrough.
    // sudo のプレフィックス無しでアンカーする: exec の素通しを証明する。
    expect(r.calls).toMatch(/^apt-get update -qq$/m);
    expect(r.calls).toMatch(/^apt-get install -y -qq tmux$/m);
    expect(r.calls).not.toContain('sudo install');
    expect(r.promotedFreezeExists).toBe(true);
  });
});

// 【補足】capture-tools
// ステップがワークフロー内の正しい位置・条件で配線されていることを固定する静的テスト群。
describe('capture-tools step wiring', () => {
  it('installs before the review step its PATH promotion exists for', () => {
    // GITHUB_PATH entries only reach LATER steps: moved below 'Run review',
    // the installed freeze is invisible to the review while the install log
    // still shows success. Above 'Resolve PR
    // context', the step's if: reads an output that does not exist yet,
    // evaluates false, and the step is silently skipped on every run.
    //
    // 日本語
    // GITHUB_PATH のエントリは「後続」ステップにしか届かない: 'Run review' より下に移すと、
    // インストールログは成功を示すのに
    // インストールした freeze がレビューから見えない。'Resolve PR context' より上に移すと、
    // ステップの if: がまだ存在しない出力を読み、
    // false と評価され、毎回黙ってスキップされる。
    const install = workflow.indexOf(
      "- name: 'Install capture tools (tmux + freeze)'",
    );
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(workflow.indexOf("- name: 'Run review'"));
    expect(install).toBeGreaterThan(
      workflow.indexOf("- name: 'Resolve PR context'"),
    );
    // And after the stale-state sweep: moved below the install step, the
    // sweep would rm -rf THIS run's freshly promoted tool dir before
    // 'Run review' resolves freeze.
    //
    // 日本語
    // さらに古い状態の掃除より後ろであること: 掃除がインストールステップより下に移ると、'Run
    // review' が freeze を解決する前に、
    // この実行で昇格したばかりのツールディレクトリを rm -rf してしまう。
    expect(install).toBeGreaterThan(
      workflow.indexOf("- name: 'Clean stale agent state'"),
    );
  });

  it('only runs when the review runs', () => {
    // Sibling-consistent guard: without it (or a misspelling of it) the
    // install step runs on every non-review firing of this workflow —
    // apt-get, a network download, and persistent cache + GITHUB_PATH writes
    // for a review that never happens. The job-level gate subsumes it today;
    // this pin catches a future loosening.
    //
    // 日本語
    // 兄弟ステップと一貫したガード: これが無い（または綴りを間違える）と、
    // レビュー以外でこのワークフローが起動するたびにインストールステップが走る
    // — 起きないレビューのために apt-get・ネットワークダウンロード・常駐キャッシュと GITHUB_PATH
    // への書き込みを行ってしまう。
    // 現在はジョブ単位のゲートがこれを包含しているが、この pin は将来の緩和を捕まえる。
    const doc = parse(workflow);
    const step = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Install capture tools (tmux + freeze)',
    );
    expect(step.if).toBe("steps.context.outputs.should_run == 'true'");
  });

  it('cleans stale per-run tool dirs before the next run creates one', () => {
    // The install step creates one qwen-review-tools.* dir per run under
    // RUNNER_TEMP and nothing else removes it; RUNNER_TEMP survives across
    // jobs on the shared pool, so without this sweep every runner
    // accumulates one dir + one Go binary per review run. The 240-minute
    // age-gate spares live dirs if a RUNNER_TEMP is ever shared across
    // concurrent jobs or runners — a sibling sweep deleting this run's
    // promoted dir would silently degrade its captures.
    //
    // 日本語
    // インストールステップは実行ごとに RUNNER_TEMP 配下へ qwen-review-tools.* ディレクトリを 1
    // つ作り、他に削除するものは無い。
    // 共有プールでは RUNNER_TEMP がジョブをまたいで残るので、
    // この掃除が無いと各ランナーにレビュー実行ごとにディレクトリと Go バイナリが 1 つずつたまる。
    // 240 分の経過時間ゲートは、RUNNER_TEMP
    // が並行ジョブやランナー間で共有された場合に使用中のディレクトリを守る
    // （兄弟の掃除がこの実行の昇格ディレクトリを消すと、キャプチャが黙って縮退する）。
    const doc = parse(workflow);
    const clean = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Clean stale agent state',
    ).run;
    expect(clean).toContain(
      'find "$RUNNER_TEMP" -maxdepth 1 -name \'qwen-review-tools.*\' -mmin +240 -exec rm -rf {} +',
    );
  });

  it('names the download scratch dir for the stale-dir sweep', () => {
    // A step killed mid-download never runs the scratch dir's own cleanup;
    // the age-gated sweep is its only removal, so the mktemp template must
    // match the sweep's -name pattern in both the parent dir and the prefix.
    //
    // 日本語
    // ダウンロード中に kill されたステップは一時ディレクトリ自身の掃除を実行しない。
    // 経過時間ゲート付きの掃除が唯一の削除手段なので、
    // mktemp のテンプレートは親ディレクトリとプレフィックスの両方で掃除の -name
    // パターンと一致しなければならない。
    const doc = parse(workflow);
    const install = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Install capture tools (tmux + freeze)',
    ).run;
    expect(install).toContain(
      'tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/qwen-review-tools.dl.',
    );
  });

  it('keeps review evidence branches out of the project repository', () => {
    // The CLI reads QWEN_REVIEW_ASSETS_REPO from the environment. The workflow
    // passes through only a dedicated external host, never this project repo.
    //
    // 日本語
    // CLI は環境変数 QWEN_REVIEW_ASSETS_REPO を読む。ワークフローは専用の外部ホストだけを渡し、
    // このプロジェクトのリポジトリは決して渡さない。
    const doc = parse(workflow);
    expect(
      doc.jobs['review-pr'].steps.find((s) => s.name === 'Run review').env
        .QWEN_REVIEW_ASSETS_REPO,
    ).toBe(
      "${{ vars.QWEN_REVIEW_ASSETS_REPO != github.repository && vars.QWEN_REVIEW_ASSETS_REPO || '' }}",
    );
  });

  it('normalizes whitespace and case variants of the assets-repo designation', () => {
    // The env-level guard compares the RAW variable, so padded or
    // case-shifted self-references slip past it; the run body trims and
    // re-checks before the CLI reads the value. Executed, not asserted as
    // text: a dropped trim or a case-sensitive compare re-enables a
    // self-targeting designation while every shape assertion stays green.
    //
    // 日本語
    // env レベルのガードは「生の」変数を比較するので、
    // 空白の付いた・大文字小文字の違う自己参照はすり抜ける。run 本体は CLI が値を読む前に
    // trim して再チェックする。テキストで検証せず実行する: trim
    // の削除や大文字小文字を区別する比較は、形のアサーションがすべて緑のまま
    // 自分自身を宛先にする指定を再び有効にしてしまうため。
    const run = runReviewStep();
    const marker = '# Normalize the assets-repo designation';
    const start = run.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const endMarker = 'export QWEN_REVIEW_ASSETS_REPO';
    const end = run.indexOf(endMarker, start);
    expect(end).toBeGreaterThan(-1);
    const fragment = run.slice(start, end + endMarker.length);

    function normalize(value) {
      return execFileSync(
        'bash',
        [
          '-c',
          [
            'set -euo pipefail',
            'REPO="QwenLM/qwen-code"',
            'QWEN_REVIEW_ASSETS_REPO="$DESIGNATION"',
            fragment,
            'printf "%s" "$QWEN_REVIEW_ASSETS_REPO"',
          ].join('\n'),
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, DESIGNATION: value },
        },
      );
    }

    // Self-targeting in every disguise degrades to the empty designation.
    // どんな偽装をしても、自分自身を指す指定は空の指定に縮退する。
    expect(normalize('QwenLM/qwen-code')).toBe('');
    expect(normalize(' QwenLM/qwen-code ')).toBe('');
    expect(normalize('qwenlm/QWEN-CODE')).toBe('');
    expect(normalize('\tQwenLM/qwen-code\n')).toBe('');
    // An external host survives, trimmed.
    // 外部ホストは trim されて残る。
    expect(normalize('other-org/assets')).toBe('other-org/assets');
    expect(normalize('  other-org/assets  ')).toBe('other-org/assets');
    // Unset-ish values stay empty.
    // 未設定相当の値は空のまま。
    expect(normalize('')).toBe('');
    expect(normalize('   ')).toBe('');
  });
});

// 【補足】docs-only medium gate の検証: ドキュメントのみの PR では --effort medium
// に下げて予算も半分にし、インラインコメントは投稿しない。
// その分岐と完了行の relay（中継）の振る舞いを、断片を抜き出して実行して確かめる。
describe('docs-only medium gate', () => {
  // The downgrade logic is inline bash in two steps; these tests extract and
  // EXECUTE the load-bearing fragments (prompt branch, timeout floor, the
  // completion-line allowlist) rather than asserting on their text, because
  // the surviving mutations are behavioral: swapping the if/elif order makes
  // parse-args force high effort back on AND post inline comments while the
  // relay still claims medium posted nothing; flipping the floor comparison
  // caps every size-tiered docs run at 90 minutes.
  //
  // 日本語
  // ダウングレードのロジックは 2 つのステップのインライン bash。これらのテストは、
  // テキストを検証するのではなく、重要な断片
  // （プロンプト分岐、タイムアウトの下限、完了行の許可リスト）を抜き出して「実行」する。
  // 生き残る変異（mutation）が振る舞いに関するものだから:
  // if/elif の順序を入れ替えると parse-args が high effort
  // を強制し直してインラインコメントも投稿する一方、relay は medium
  // で何も投稿していないと主張する。
  // 下限の比較を反転すると、サイズ別のすべての docs 実行が 90 分で打ち切られる。
  // 【補足】docs-only medium gate: PR がドキュメントのみの変更なら、レビューを --effort medium
  // に下げ予算も半分にする仕組み。
  const run = (() => {
    const doc = parse(workflow);
    return doc.jobs['review-pr'].steps.find((s) => s.name === 'Run review').run;
  })();

  function promptBranchSource() {
    const start = run.indexOf('PROMPT="/review ${REVIEW_URL}"');
    expect(start).toBeGreaterThan(-1);
    const end = run.indexOf('\nfi', start) + '\nfi'.length;
    return run.slice(start, end);
  }

  function buildPrompt({ docsOnlyMedium, reviewMode }) {
    const script = [
      'set -euo pipefail',
      'REVIEW_URL="https://x/pull/1"',
      `DOCS_ONLY_MEDIUM=${docsOnlyMedium}`,
      `REVIEW_MODE=${reviewMode}`,
      promptBranchSource(),
      'printf "%s" "$PROMPT"',
    ].join('\n');
    return execFileSync('bash', ['-c', script], { encoding: 'utf8' });
  }

  it('emits --effort medium INSTEAD OF --comment on the docs-only path', () => {
    const prompt = buildPrompt({
      docsOnlyMedium: 'true',
      reviewMode: 'comment',
    });
    expect(prompt).toContain('--effort medium');
    expect(prompt).not.toContain('--comment');
  });

  it('keeps --comment on the non-docs comment path', () => {
    const prompt = buildPrompt({
      docsOnlyMedium: 'false',
      reviewMode: 'comment',
    });
    expect(prompt).toContain('--comment');
    expect(prompt).not.toContain('--effort');
  });

  function floorSource() {
    // The arithmetic lives in ONE function shared by the docs-only branch
    // and the micro tightening; extract the definition plus one call, so
    // these cases execute the same implementation both branches run.
    //
    // 日本語
    // 計算は docs-only 分岐と micro の締め付けで共有する「1 つの」関数にある。定義と呼び出し 1
    // つを抜き出し、
    // 両分岐が実行するのと同じ実装をこれらのケースで実行する。
    const start = run.indexOf('halve_budget_floor() {');
    const endAnchor = '\n}';
    const end = run.indexOf(endAnchor, start) + endAnchor.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return `${run.slice(start, end)}\nhalve_budget_floor`;
  }

  it.each([
    [360, 180],
    [180, 90],
    [100, 90],
  ])(
    'halves the size-aware budget with a 90-minute floor (%i → %i)',
    (input, want) => {
      const script = [
        'set -euo pipefail',
        `EFFECTIVE_TIMEOUT_MINUTES=${input}`,
        floorSource(),
        'printf "%s" "$EFFECTIVE_TIMEOUT_MINUTES"',
      ].join('\n');
      expect(execFileSync('bash', ['-c', script], { encoding: 'utf8' })).toBe(
        String(want),
      );
    },
  );

  function completionBlockSource() {
    const anchor = run.indexOf('machine-readable completion contract');
    expect(anchor).toBeGreaterThan(-1);
    const start = run.lastIndexOf(
      'if [ "$DOCS_ONLY_MEDIUM" = "true" ]; then',
      anchor,
    );
    // Base indentation is stripped by the YAML parser: the block's outer `fi`
    // sits at column 0, its inner allowlist `fi` at two spaces — so `\nfi`
    // uniquely anchors the outer close.
    //
    // 日本語
    // YAML パーサーが基準インデントを取り除くので、ブロックの外側の `fi` は 0 桁目、
    // 内側の許可リストの `fi` は 2 スペース目に来る。
    // そのため `\nfi` で外側の閉じだけを一意に特定できる。
    const end = run.indexOf('\nfi', anchor) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function relayLine(resultText) {
    const dir = mkdtempSync(join(tmpdir(), 'review-completion-'));
    try {
      const gho = join(dir, 'gho');
      writeFileSync(gho, '');
      const script = [
        'set -euo pipefail',
        'DOCS_ONLY_MEDIUM=true',
        'PR_NUMBER=123',
        `GITHUB_OUTPUT="${gho}"`,
        `RESULT_TEXT=$(cat "${join(dir, 'result')}")`,
        completionBlockSource(),
      ].join('\n');
      writeFileSync(join(dir, 'result'), resultText);
      execFileSync('bash', ['-c', script], { encoding: 'utf8' });
      return readFileSync(gho, 'utf8').trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('relays only the not-posted disposition shape', () => {
    expect(
      relayLine(
        'prose...\nReview complete: pr-123 — Comment, not posted (0 Critical, 2 Suggestion)',
      ),
    ).toBe(
      'completion_line=Review complete: pr-123 — Comment, not posted (0 Critical, 2 Suggestion)',
    );
  });

  it.each([
    // The measured phantom: a posted-form disposition on a path that never posts.
    // 実測された幻: 投稿しない経路での、投稿済み形式の処置（disposition）。
    'Review complete: pr-123 — APPROVE posted',
    'Review complete: pr-123 — COMMENT posted (0 Critical, 1 Suggestion inline)',
    // Reworded/missing completion lines.
    // 言い換え・欠落した完了行。
    'The review finished fine, trust me.',
    '',
  ])('falls back to the neutral non-scrapable form for %j', (text) => {
    const line = relayLine(text);
    expect(line.startsWith('completion_line=(no relayable')).toBe(true);
    // The fallback must never mint the reserved machine prefix.
    // フォールバックは予約された機械用プレフィックスを決して生成してはならない。
    expect(line).not.toContain('completion_line=Review complete:');
  });

  it('accepts the Request-changes disposition a Critical-finding medium run emits', () => {
    // compose-review caps only Approve at medium: a verified Critical still
    // yields Request changes, and that is exactly the outcome the relay must
    // not swallow into the neutral fallback.
    //
    // 日本語
    // compose-review が medium で上限をかけるのは Approve だけ: 検証済みの Critical があれば
    // Request changes になり、
    // それこそ relay が中立なフォールバックに飲み込んではならない結果。
    const line =
      'Review complete: pr-123 — Request changes, not posted (1 Critical, 0 Suggestion)';
    expect(relayLine(`prose...\n${line}`)).toBe(`completion_line=${line}`);
  });

  it('relays the LAST completion line, not a stale or injected earlier one', () => {
    const stale =
      'Review complete: pr-123 — Comment, not posted (9 Critical, 9 Suggestion)';
    const valid =
      'Review complete: pr-123 — Comment, not posted (0 Critical, 2 Suggestion)';
    expect(relayLine(`${stale}\nmore prose\n${valid}`)).toBe(
      `completion_line=${valid}`,
    );
  });

  it('rejects the Approve verdict medium can never produce', () => {
    // Widening the alternation to include Approve must turn this red: an
    // injection-steered approval must not be republished under the bot's name.
    //
    // 日本語
    // 選択肢に Approve を加えると、ここが赤にならなければならない:
    // インジェクションで誘導された承認を、ボットの名前で再公開してはならない。
    const line = relayLine(
      'Review complete: pr-123 — Approve, not posted (0 Critical, 0 Suggestion)',
    );
    expect(line.startsWith('completion_line=(no relayable')).toBe(true);
  });

  it("rejects another PR's completion line (target binding)", () => {
    const line = relayLine(
      'Review complete: pr-999 — Comment, not posted (0 Critical, 2 Suggestion)',
    );
    expect(line.startsWith('completion_line=(no relayable')).toBe(true);
  });

  it('classifies review_requested as an explicit ask, never automatic', () => {
    const doc = parse(workflow);
    const context = doc.jobs['review-pr'].steps.find((s) => s.id === 'context');
    // One assignment site, guarded on both the event and the action.
    // 代入箇所は 1 つで、イベントとアクションの両方でガードされている。
    expect(context.run.match(/AUTO_REVIEW=true/g)).toHaveLength(1);
    // The false DEFAULT is load-bearing too: without it, dispatch,
    // issue-comment and review-comment triggers inherit whatever the
    // environment carries and can enter the automatic downgrade path.
    //
    // 日本語
    // 既定値 false にも意味がある: これが無いと dispatch・issue
    // コメント・レビューコメントのトリガーが環境の値をそのまま継承し、
    // 自動ダウングレード経路に入り得る。
    expect(context.run.match(/AUTO_REVIEW=false/g)).toHaveLength(1);
    expect(context.run.indexOf('AUTO_REVIEW=false')).toBeLessThan(
      context.run.indexOf('AUTO_REVIEW=true'),
    );
    // Both halves of the guard: the event must be pull_request_target AND the
    // action must not be review_requested. Pinning only the action half let a
    // deleted event condition survive — the branch is shared with
    // pull_request_review(_comment), whose actions are never review_requested,
    // so a review-body `@qwen-code /review` would have downgraded silently.
    //
    // 日本語
    // ガードの両半分: イベントが pull_request_target であり、かつアクションが review_requested
    // でないこと。アクション側だけを固定していたため、
    // イベント条件を削除しても生き残った。この分岐は pull_request_review(_comment)
    // と共有されており、そのアクションは review_requested にならないので、
    // レビュー本文の `@qwen-code /review` が黙ってダウングレードされていたはず。
    expect(context.run).toMatch(
      /= "pull_request_target" \] &&\s*\n\s*\[ "\$\{\{ github\.event\.action \}\}" != "review_requested" \]; then\s*\n\s*AUTO_REVIEW=true/,
    );
  });

  it('pins the relay marker producer↔filter contract, author-scoped', () => {
    // Producer side: the marker literal as the relay step actually posts it.
    // 生成側: relay ステップが実際に投稿するマーカーのリテラル。
    const doc = parse(workflow);
    const relay = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report docs-only medium outcome',
    );
    const m = relay.run.match(/<!-- qwen-review docs-only-medium -->/);
    expect(m).not.toBeNull();
    // Filter side: every autofix exclusion of that marker must carry the
    // author scope ($rb) — a human quoting the marker stays actionable —
    // and all six inline copies in qwen-autofix.yml must be present.
    //
    // 日本語
    // フィルター側: autofix でのそのマーカーの除外はすべて作者スコープ（$rb）
    // を持たなければならない（人間がマーカーを引用しても対応対象のまま）。
    // また qwen-autofix.yml 内の 6 つのインラインコピーがすべて存在しなければならない。
    const autofix = readFileSync('.github/workflows/qwen-autofix.yml', 'utf8');
    const scoped =
      autofix.match(
        /\(\.user\.login \/\/ ""\) == \$rb\)\) and \(\(\.body \/\/ ""\) \| test\("<!-- qwen-review docs-only-medium "\)\)\) \| not\)/g,
      ) ?? [];
    expect(scoped.length).toBeGreaterThanOrEqual(6);
    // No body-only exclusion of the marker may survive anywhere: every
    // marker test must carry the author scope, and a filter missing
    // `| not` inverts to keep ONLY the badge — it then drops out of the
    // scoped count above, so either mutant fails this pin.
    //
    // 日本語
    // マーカーの「本文だけ」による除外はどこにも残ってはならない:
    // すべてのマーカー判定は作者スコープを持つ必要がある。
    // `| not` を欠いたフィルターは反転してバッジ「だけ」を残し、
    // 上のスコープ付きの件数から外れるので、どちらの変異もこの pin で失敗する。
    const markerTests =
      autofix.match(/test\("<!-- qwen-review docs-only-medium "\)/g) ?? [];
    expect(markerTests.length).toBe(scoped.length);
  });

  it('routes classification through the shared classify-pr-profile wrapper', () => {
    // Both this gate and ci.yml must consume the classifier via the shared
    // script so its input contract lives in one place.
    //
    // 日本語
    // このゲートと ci.yml の両方が共有スクリプト経由で分類器を使い、入力の契約を 1
    // か所にまとめなければならない。
    expect(run).toContain('.github/scripts/ci/classify-pr-profile.sh');
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(ci).toContain('.github/scripts/ci/classify-pr-profile.sh');
    expect(ci).not.toContain(
      "--jq '.[] | {filename, status, previous_filename}'",
    );
  });
});

// 【補足】分類ゲートと relay
// ステップをスタブ化した実行ファイルで実際に動かす統合寄りのテスト群（runGate / runRelay
// 等のヘルパーをこの中で定義）。
describe('docs-only gate and relay, executed', () => {
  // R2-4 / R3-4: the classification gate and the relay step are the feature's
  // two integration boundaries; both are executed here with stubbed
  // executables rather than asserted as text, because the probed mutants
  // (flipped PATCH/POST branch, swapped exit-code handling, inverted
  // docs_only comparison) all stayed green under text-only assertions.
  //
  // 日本語
  // R2-4 / R3-4: 分類ゲートと relay ステップは、この機能の 2 つの統合境界。テキスト検証ではなく、
  // スタブ化した実行ファイルで両方を実行する。
  // 調べた変異（PATCH/POST 分岐の反転、終了コード処理の入れ替え、docs_only 比較の反転）
  // がテキストだけのアサーションでは全部緑のままだったため。
  const doc = parse(workflow);
  const runStep = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  ).run;
  const relayRun = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Report docs-only medium outcome',
  ).run;

  function gateSource() {
    const start = runStep.indexOf('DOCS_ONLY_MEDIUM=""');
    const endAnchor =
      'echo "docs_only_medium=$DOCS_ONLY_MEDIUM" >> "$GITHUB_OUTPUT"';
    const end = runStep.indexOf(endAnchor) + endAnchor.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return runStep.slice(start, end);
  }

  function runGate({ autoReview, wrapper, prSizeLines, timeoutMinutes }) {
    const dir = mkdtempSync(join(tmpdir(), 'docs-gate-'));
    try {
      const stub = join(dir, '.github/scripts/ci');
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, 'classify-pr-profile.sh'), wrapper);
      chmodSync(join(stub, 'classify-pr-profile.sh'), 0o755);
      const gho = join(dir, 'gho');
      writeFileSync(gho, '');
      const script = [
        'set -euo pipefail',
        `AUTO_REVIEW=${autoReview}`,
        'REPO=o/r',
        'PR_NUMBER=42',
        `EFFECTIVE_TIMEOUT_MINUTES=${timeoutMinutes ?? 360}`,
        ...(prSizeLines === undefined ? [] : [`PR_SIZE_LINES=${prSizeLines}`]),
        `GITHUB_OUTPUT="${gho}"`,
        gateSource(),
        'printf "timeout=%s" "$EFFECTIVE_TIMEOUT_MINUTES"',
      ].join('\n');
      const stdout = execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        cwd: dir,
      });
      return { stdout, output: readFileSync(gho, 'utf8').trim() };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('downgrades and halves the budget when the classifier says docs_only', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho docs_only\n',
    });
    expect(r.output).toBe('docs_only_medium=true');
    expect(r.stdout).toContain('timeout=180');
  });

  it("tightens a micro diff's budget without touching its effort or posting", () => {
    // Below the independent churn bound (25 changed lines — NOT the skill's
    // SWEEP_FLOOR, which weighs source/unified-diff lines) the automatic run
    // keeps --effort high and its inline comments — only the kill switch
    // halves, to the same 90-minute floor the docs downgrade uses.
    //
    // 日本語
    // 独立した変更量の上限（25 行の変更。スキルの SWEEP_FLOOR ではない。そちらはソース/unified
    // diff の行で重み付けする）未満では、
    // 自動実行は --effort high とインラインコメントを保つ。半分になるのはキルスイッチ（予算）
    // だけで、docs のダウングレードと同じ 90 分の下限まで。
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 24,
      timeoutMinutes: 180,
    });
    expect(r.output).toBe('docs_only_medium=false');
    expect(r.stdout).toContain('micro diff (24 changed lines)');
    expect(r.stdout).toContain('keeps --effort high');
    expect(r.stdout).toContain('timeout=90');
  });

  it('micro tightening floors at 90 minutes', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 10,
      timeoutMinutes: 100,
    });
    expect(r.stdout).toContain('timeout=90');
  });

  it('twenty-five changed lines is not micro — the boundary of the churn bound', () => {
    // The 25 is an independent "small PR" churn bound (NOT the skill's
    // SWEEP_FLOOR — the two measures differ, so a scattered micro diff may
    // still run the sweep); the tightening is justified by "90 min is ample
    // for churn < 25 work", not by the pipeline shrinking. 25 itself must
    // not tighten.
    //
    // 日本語
    // 25 は独立した「小さな PR」の変更量上限（スキルの SWEEP_FLOOR ではない。2
    // つの尺度は異なるので、散らばった micro diff でもスイープが走り得る）。
    // 締め付けの根拠は「変更量 25 未満の作業には 90 分で十分」であり、
    // パイプラインが縮むからではない。25 ちょうどは締め付けてはならない。
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 25,
      timeoutMinutes: 180,
    });
    expect(r.stdout).not.toContain('micro diff');
    expect(r.stdout).toContain('timeout=180');
  });

  it('both downgrades share one halve-with-floor implementation', () => {
    // Two verbatim copies once let a one-sided divisor edit diverge micro
    // runs from docs-only runs while the comments claimed they matched —
    // probe: a / 2 → / 3 mutant survived every test because both micro
    // inputs land on the floor under any divisor ≥ 2. One named function,
    // called from both branches, makes the invariant structural.
    //
    // 日本語
    // かつて逐語コピーが 2 つあったため、片側だけ除数を変えると micro 実行と docs-only 実行がずれ、
    // コメントは一致すると主張していた。
    // 検証: a / 2 → / 3 の変異は全テストを生き残った。どちらの micro 入力も除数 ≥ 2
    // なら下限に着地するから。
    // 名前付き関数 1 つを両分岐から呼ぶことで、この不変条件を構造的に保証する。
    const gate = gateSource();
    expect(gate.match(/halve_budget_floor\(\)/g)).toHaveLength(1);
    expect(gate.match(/halve_budget_floor$/gm)).toHaveLength(2);
    expect(
      gate.match(
        /EFFECTIVE_TIMEOUT_MINUTES=\$\(\( EFFECTIVE_TIMEOUT_MINUTES \/ 2 \)\)/g,
      ),
    ).toHaveLength(1);
  });

  it('a docs-only micro diff is halved once, by the docs gate, not twice', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho docs_only\n',
      prSizeLines: 10,
      timeoutMinutes: 360,
    });
    expect(r.output).toBe('docs_only_medium=true');
    expect(r.stdout).toContain('timeout=180');
    expect(r.stdout).not.toContain('micro diff');
  });

  it('a manually requested review is never tightened, whatever its size', () => {
    // Production-reachable: an @qwen-code /review comment without --timeout
    // populates PR_SIZE_LINES but is not an automatic review — its budget
    // is the caller's. A mutant dropping the AUTO_REVIEW guard survived the
    // suite until this pin.
    //
    // 日本語
    // 本番で到達し得る: --timeout なしの @qwen-code /review コメントは PR_SIZE_LINES
    // を設定するが自動レビューではない（予算は呼び出し側のもの）。
    // AUTO_REVIEW ガードを外す変異は、この pin ができるまでスイートを生き残っていた。
    const r = runGate({
      autoReview: 'false',
      wrapper: '#!/bin/bash\necho full\n',
      prSizeLines: 10,
      timeoutMinutes: 180,
    });
    expect(r.stdout).not.toContain('micro diff');
    expect(r.stdout).toContain('timeout=180');
  });

  it('a failed docs classification still tightens a micro automatic run', () => {
    // DOCS_ONLY_MEDIUM stays '' when the classifier fails; the micro guard
    // keys on != "true", not = "false" — a mutant conflating the two kept
    // 180 on exactly the runs the tightening exists for.
    //
    // 日本語
    // 分類器が失敗すると DOCS_ONLY_MEDIUM は '' のまま。micro のガードは = "false" ではなく !=
    // "true" で判定する。
    // 両者を混同する変異は、締め付けが本来必要な実行で 180 分を保ってしまっていた。
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\nexit 2\n',
      prSizeLines: 10,
      timeoutMinutes: 180,
    });
    expect(r.output).toBe('docs_only_medium=');
    expect(r.stdout).toContain('micro diff (10 changed lines)');
    expect(r.stdout).toContain('timeout=90');
  });

  it('an unknown size never tightens — and neither does an explicit run', () => {
    // PR_SIZE_LINES is unset when the size lookup failed or when the caller
    // passed --timeout (the size block is skipped); both must keep the
    // budget they have.
    //
    // 日本語
    // サイズの取得に失敗したとき、または呼び出し側が --timeout
    // を渡したとき（サイズのブロックがスキップされる）は PR_SIZE_LINES が未設定になる。
    // どちらも今の予算を保たなければならない。
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
      timeoutMinutes: 180,
    });
    expect(r.stdout).not.toContain('micro diff');
    expect(r.stdout).toContain('timeout=180');
  });

  it('keeps the full review for a full classification', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho full\n',
    });
    expect(r.output).toBe('docs_only_medium=false');
    expect(r.stdout).toContain('timeout=360');
  });

  it('falls back to the full review when the wrapper fails', () => {
    const r = runGate({ autoReview: 'true', wrapper: '#!/bin/bash\nexit 2\n' });
    // Empty, not 'false': a failed classification is 'never determined', and
    // the supersede step must not read it as a positive determination.
    //
    // 日本語
    // 'false' ではなく空: 分類の失敗は「判定されなかった」ことを意味し、supersede
    // ステップはそれを肯定的な判定として読んではならない。
    expect(r.output).toBe('docs_only_medium=');
    expect(r.stdout).toContain('could not classify');
    expect(r.stdout).toContain('timeout=360');
  });

  it('keeps the full review for github_ci_only (CI helpers are executable)', () => {
    const r = runGate({
      autoReview: 'true',
      wrapper: '#!/bin/bash\necho github_ci_only\n',
    });
    expect(r.output).toBe('docs_only_medium=false');
    expect(r.stdout).toContain('timeout=360');
  });

  it('never classifies on an explicit (non-automatic) run', () => {
    const r = runGate({
      autoReview: 'false',
      wrapper: '#!/bin/bash\necho docs_only\n',
    });
    expect(r.output).toBe('docs_only_medium=');
    expect(r.stdout).toContain('timeout=360');
  });

  function runRelay({ scenario }) {
    const dir = mkdtempSync(join(tmpdir(), 'docs-relay-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const calls = join(dir, 'calls');
      writeFileSync(calls, '');
      const write = (name, body) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      };
      write('sleep', '#!/bin/bash\nexit 0\n');
      write(
        'gh',
        [
          '#!/bin/bash',
          'echo "$*" >> "$CALLS"',
          // The head-binding guard runs BEFORE the upsert attempts: pr view
          // succeeds even in all-fail so that scenario still exercises the
          // retry loop, while moved-head/closed-pr exercise the guard.
          //
          // 日本語
          // head の紐付けガードは upsert（あれば更新・無ければ作成）の試行より「前」に走る:
          // all-fail でも pr view は成功させてリトライループを通し、
          // moved-head/closed-pr でガードを通す。
          'case "$*" in',
          '  "pr view"*)',
          '    if [ "$SCENARIO" = "moved-head" ]; then printf "OPEN\\tdeadbeef\\n";',
          '    elif [ "$SCENARIO" = "closed-pr" ]; then printf "MERGED\\tabc123\\n";',
          '    else printf "OPEN\\tabc123\\n"; fi',
          '    exit 0 ;;',
          'esac',
          'if [ "$SCENARIO" = "all-fail" ]; then exit 1; fi',
          'case "$*" in',
          '  "api user"*) echo \'{"login":"relay-bot"}\' | jq -r .login; exit 0 ;;',
          '  *"--method GET"*)',
          '    if [ "$SCENARIO" = "existing" ]; then',
          '      echo \'[{"id":777,"user":{"login":"relay-bot"},"body":"<!-- qwen-review docs-only-medium --> old"}]\'',
          '    else echo "[]"; fi ;;',
          '  *) : ;;',
          'esac',
          'exit 0',
        ].join('\n') + '\n',
      );
      const script = [
        'set -euo pipefail',
        'GITHUB_REPOSITORY=o/r',
        'PR_NUMBER=42',
        `RUNNER_TEMP="${dir}"`,
        'EXPECTED_HEAD_SHA=abc123',
        'COMPLETION_LINE="Review complete: pr-42 — Comment, not posted (0 Critical, 1 Suggestion)"',
        'RUN_URL=https://x',
        relayRun,
      ].join('\n');
      const stdout = execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          SCENARIO: scenario,
          CALLS: calls,
        },
      });
      return { stdout, calls: readFileSync(calls, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('POSTs a fresh relay comment when none exists', () => {
    const r = runRelay({ scenario: 'fresh' });
    expect(r.stdout).toContain('relayed to PR #42');
    expect(r.calls).toContain('api repos/o/r/issues/42/comments -f');
    expect(r.calls).not.toContain('--method PATCH');
    // The POSTed body must carry the marker — it is the dedup key both the
    // upsert lookup and the supersede step match on; a body without it makes
    // every push stack a new badge and supersede match nothing.
    //
    // 日本語
    // POST する本文にはマーカーが必要: upsert の検索と supersede
    // ステップの両方が照合する重複排除キーだから。
    // マーカーの無い本文だと push のたびに新しいバッジが積み重なり、supersede
    // は何にもマッチしない。
    expect(r.calls).toContain('<!-- qwen-review docs-only-medium -->');
    // The badge is bound to the reviewed head: a later push must never be
    // described by an earlier revision's outcome.
    //
    // 日本語
    // バッジはレビューした head に紐付ける: 後の push を、
    // 以前のリビジョンの結果で説明してはならない。
    expect(r.calls).toContain('Reviewed head: `abc123`');
  });

  it('PATCHes the existing bot-authored relay comment', () => {
    const r = runRelay({ scenario: 'existing' });
    expect(r.stdout).toContain('relayed to PR #42');
    expect(r.calls).toContain(
      'api --method PATCH repos/o/r/issues/comments/777',
    );
  });

  it('warns and exits 0 when every attempt fails', () => {
    const r = runRelay({ scenario: 'all-fail' });
    expect(r.stdout).toContain('::warning::');
    expect(r.stdout).toContain('the review itself succeeded');
  });

  it('skips the relay when the head moved before the write', () => {
    const r = runRelay({ scenario: 'moved-head' });
    expect(r.stdout).toContain('moved from abc123 to deadbeef');
    expect(r.calls).not.toContain('api repos/o/r/issues/42/comments');
  });

  it('skips the relay when the PR closed before the write', () => {
    const r = runRelay({ scenario: 'closed-pr' });
    expect(r.stdout).toContain('is MERGED');
    expect(r.calls).not.toContain('api repos/o/r/issues/42/comments');
  });

  function normalizedIf(step) {
    return step.if.replace(/\s+/g, ' ').trim();
  }

  it('pins the relay if: as the exact reviewed conjunction', () => {
    // Full-string pin, not substrings: deleting or weakening any conjunct —
    // or re-grouping them — edits this string, so every truth-table mutant
    // reduces to a red test here without an Actions-expression evaluator.
    //
    // 日本語
    // 部分文字列ではなく文字列全体で固定する: どの連言（AND 条件）
    // を削除・弱化・再グループ化してもこの文字列が変わるので、
    // Actions の式評価器が無くても、真理値表のあらゆる変異がここで赤いテストになる。
    const doc2 = parse(workflow);
    const relay = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report docs-only medium outcome',
    );
    expect(normalizedIf(relay)).toBe(
      "steps.context.outputs.should_run == 'true' && " +
        "steps.review.outcome == 'success' && " +
        "steps.review.outputs.review_completed == 'true' && " +
        "steps.review.outputs.docs_only_medium == 'true' && " +
        "steps.context.outputs.pr_number != ''",
    );
  });

  it('pins the supersede if: including the OR grouping of its three paths', () => {
    const doc2 = parse(workflow);
    const supersede = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Supersede stale docs-only badge',
    );
    expect(normalizedIf(supersede)).toBe(
      '!cancelled() && ' +
        "steps.context.outputs.should_run == 'true' && " +
        "steps.context.outputs.pr_number != '' && " +
        "( steps.review.outputs.docs_only_medium == 'false' || " +
        "( steps.context.outputs.auto_review == 'false' && " +
        "steps.context.outputs.review_mode == 'comment' && " +
        "steps.review.outputs.review_completed == 'true' ) || " +
        "( failure() && steps.review.outputs.docs_only_medium == 'true' ) )",
    );
  });

  it('pins the review_completed wiring end to end', () => {
    // The state/head guards exit 0 without running the review; the relay
    // must require the dedicated output, and the run step must emit it
    // AFTER those guards — a hoisted emit would open the relay gate for a
    // closed/stale PR whose review never ran (position pinned below). The
    // supersede step deliberately does NOT require it: a failed full review
    // still owes the badge correction, gated on docs_only_medium == 'false'
    // (empty on runs that failed before classifying).
    //
    // 日本語
    // 状態/head のガードはレビューを実行せず exit 0 する。relay は専用の出力を必須とし、run
    // ステップはそれをガードより「後」に出力しなければならない
    // （前に移すと、レビューが走らなかった closed/古い PR にも relay のゲートが開く。
    // 位置は下で固定）。
    // supersede ステップはあえてそれを必須にしない: 失敗したフルレビューでもバッジの訂正は必要で、
    // docs_only_medium == 'false'
    // （分類前に失敗した実行では空）で制御される。
    const emitAt = runStep.indexOf('echo "review_completed=true"');
    expect(emitAt).toBeGreaterThan(-1);
    expect(emitAt).toBeGreaterThan(
      runStep.indexOf('if [ "$PR_STATE" != "OPEN" ]'),
    );
    expect(emitAt).toBeGreaterThan(
      runStep.indexOf('Skipping stale review run'),
    );
    const doc2 = parse(workflow);
    const relay = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report docs-only medium outcome',
    );
    expect(relay.if).toContain(
      "steps.review.outputs.review_completed == 'true'",
    );
    const supersede = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Supersede stale docs-only badge',
    );
    // Path (1): a POSITIVE not-docs-only determination (three-valued output;
    // empty = never determined) — deliberately without review success.
    //
    // 日本語
    // 経路 (1): 「docs-only ではない」という肯定的な判定（3 値の出力。空 = 未判定）。
    // あえてレビュー成功を条件にしない。
    expect(supersede.if).toContain(
      "steps.review.outputs.docs_only_medium == 'false'",
    );
    // Path (2): an explicit comment-mode review that completed (the badge's
    // CTA); a dispatch dry-run retires nothing.
    //
    // 日本語
    // 経路 (2): 完了した明示的なコメントモードのレビュー（バッジの CTA）。dispatch
    // のドライランは何も引退させない。
    expect(supersede.if).toContain(
      "steps.context.outputs.auto_review == 'false'",
    );
    expect(supersede.if).toContain(
      "steps.context.outputs.review_mode == 'comment'",
    );
    expect(supersede.if).toContain(
      "steps.review.outputs.review_completed == 'true'",
    );
    expect(supersede.if).toContain('!cancelled()');
  });

  it('pins the supersede invocation shape (update-only, shared marker)', () => {
    const doc2 = parse(workflow);
    for (const name of [
      'Report docs-only medium outcome',
      'Supersede stale docs-only badge',
    ]) {
      const step = doc2.jobs['review-pr'].steps.find((s) => s.name === name);
      // One marker definition serving both the body and the lookup argument.
      // 本文と検索引数の両方に使う、1 つのマーカー定義。
      expect(step.run).toContain(
        "MARKER='<!-- qwen-review docs-only-medium -->'",
      );
      expect(step.run).toContain('"$MARKER"');
    }
    const supersede = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Supersede stale docs-only badge',
    );
    expect(supersede.run).toContain('--update-only');
  });

  it('pins the auto_review output→env wiring at both links', () => {
    const doc2 = parse(workflow);
    const context = doc2.jobs['review-pr'].steps.find(
      (s) => s.id === 'context',
    );
    expect(context.run).toContain('echo "auto_review=$AUTO_REVIEW"');
    const review = doc2.jobs['review-pr'].steps.find(
      (s) => s.name === 'Run review',
    );
    expect(review.env.AUTO_REVIEW).toBe(
      '${{ steps.context.outputs.auto_review }}',
    );
    expect(review.env.QWEN_REVIEW_AUTOMATIC).toBe(
      '${{ steps.context.outputs.auto_review }}',
    );
  });
});

// 【補足】docs-only バッジを古いものとして更新する supersede ステップと、ci.yml
// の分類ラッパーの戻り値処理を実行して検証する。
describe('supersede step and ci.yml rc-handling, executed', () => {
  const doc = parse(workflow);
  const supersedeRun = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Supersede stale docs-only badge',
  ).run;

  function runSupersede({
    scenario,
    docsOnlyMedium = 'false',
    reviewCompleted = 'true',
    expectedHeadSha = 'abc123',
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'docs-supersede-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const calls = join(dir, 'calls');
      writeFileSync(calls, '');
      const write = (name, body) => {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      };
      write('sleep', '#!/bin/bash\nexit 0\n');
      write(
        'gh',
        [
          '#!/bin/bash',
          'echo "$*" >> "$CALLS"',
          // The head-binding guard runs BEFORE the upsert attempts: pr view
          // succeeds even in all-fail so that scenario still exercises the
          // retry loop.
          //
          // 日本語
          // head の紐付けガードは upsert の試行より前に走る: all-fail でも pr view は成功させ、
          // そのシナリオでもリトライループを通す。
          'case "$*" in',
          '  "pr view"*)',
          '    if [ "$SCENARIO" = "moved-head" ]; then printf "OPEN\\tdeadbeef\\n";',
          '    elif [ "$SCENARIO" = "closed-pr" ]; then printf "MERGED\\tabc123\\n";',
          '    else printf "OPEN\\tabc123\\n"; fi',
          '    exit 0 ;;',
          'esac',
          'if [ "$SCENARIO" = "all-fail" ]; then exit 1; fi',
          'case "$*" in',
          '  "api user"*) echo bot ;;',
          '  *"--method GET"*)',
          '    echo \'[{"id":31,"user":{"login":"bot"},"body":"<!-- qwen-review docs-only-medium --> badge"}]\' ;;',
          '  *) : ;;',
          'esac',
          'exit 0',
        ].join('\n') + '\n',
      );
      const script = [
        'set -euo pipefail',
        'GITHUB_REPOSITORY=o/r',
        'PR_NUMBER=42',
        `RUNNER_TEMP="${dir}"`,
        `EXPECTED_HEAD_SHA=${expectedHeadSha}`,
        `DOCS_ONLY_MEDIUM=${docsOnlyMedium}`,
        `REVIEW_COMPLETED=${reviewCompleted}`,
        'RUN_URL=https://x',
        supersedeRun,
        'echo "STEP_EXIT_OK"',
      ].join('\n');
      const stdout = execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        cwd: process.cwd(),
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          SCENARIO: scenario,
          CALLS: calls,
        },
      });
      return { stdout, calls: readFileSync(calls, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('supersedes an existing bot-authored badge (PATCH, update-only)', () => {
    const r = runSupersede({ scenario: 'existing' });
    expect(r.calls).toContain(
      'api --method PATCH repos/o/r/issues/comments/31',
    );
    expect(r.stdout).toContain('STEP_EXIT_OK');
    // Cause-neutral retired wording: it must hold even when an explicit full
    // review completes on the SAME head the badge describes, so it may not
    // claim the badge described an earlier revision.
    //
    // 日本語
    // 原因に中立な「引退」の文言: バッジが説明しているのと「同じ」head
    // で明示的なフルレビューが完了した場合にも成り立つ必要があるので、
    // バッジが以前のリビジョンを説明していたと主張してはならない。
    expect(r.calls).toContain('(superseded)');
    expect(r.calls).toContain(
      'no longer reflects the current review state of this PR',
    );
    expect(r.calls).not.toContain('earlier docs-only revision');
  });

  it('updates the badge to a failure notice when a docs-only review failed', () => {
    // The relay only runs on success; without this path the badge would keep
    // quoting the previous revision's outcome for a head whose own run died.
    //
    // 日本語
    // relay は成功時にしか走らない: この経路が無いと、自身の実行が死んだ head に対して、
    // バッジが前リビジョンの結果を引用し続けてしまう。
    const r = runSupersede({
      scenario: 'existing',
      docsOnlyMedium: 'true',
      reviewCompleted: '',
    });
    expect(r.calls).toContain(
      'api --method PATCH repos/o/r/issues/comments/31',
    );
    expect(r.calls).toContain('did not complete');
    expect(r.calls).toContain('abc123');
    expect(r.stdout).toContain('STEP_EXIT_OK');
  });

  it('skips the badge update when the head moved before the write', () => {
    const r = runSupersede({ scenario: 'moved-head' });
    expect(r.stdout).toContain('moved from abc123 to deadbeef');
    expect(r.calls).not.toContain('--method PATCH');
  });

  it('skips the badge update when the PR closed before the write', () => {
    const r = runSupersede({ scenario: 'closed-pr' });
    expect(r.stdout).toContain('is MERGED');
    expect(r.calls).not.toContain('--method PATCH');
  });

  it('skips the badge update when the reviewed head SHA is unknown', () => {
    // A run that failed before "Run review" emitted the SHA has nothing to
    // bind to — a badge is never updated on ignorance.
    //
    // 日本語
    // 「Run review」が SHA を出力する前に失敗した実行には紐付ける対象が無い:
    // 分からないままバッジを更新することは決してない。
    const r = runSupersede({ scenario: 'existing', expectedHeadSha: '' });
    expect(r.stdout).toContain('reviewed head SHA is unknown');
    expect(r.calls).not.toContain('--method PATCH');
  });

  it('warns and exits 0 when every supersede attempt fails', () => {
    // The never-fail guard is load-bearing: a failing step here would trip
    // the post-failure fallback into announcing a review failure that never
    // happened (the same phantom the relay guard prevents).
    //
    // 日本語
    // 「決して失敗しない」ガードは欠かせない: ここでステップが失敗すると、
    // 失敗後のフォールバックが、起きていないレビュー失敗を告知してしまう
    // （relay のガードが防いでいるのと同じ幻）。
    const r = runSupersede({ scenario: 'all-fail' });
    expect(r.stdout).toContain('::warning::Could not supersede');
    expect(r.stdout).toContain('STEP_EXIT_OK');
  });

  function ciRcFragment() {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    const ciDoc = parse(ci);
    let run;
    for (const job of Object.values(ciDoc.jobs)) {
      for (const step of job.steps ?? []) {
        if ((step.run ?? '').includes('classify-pr-profile.sh')) run = step.run;
      }
    }
    expect(run).toBeTruthy();
    const start = run.indexOf('set +e');
    expect(start).toBeGreaterThan(-1);
    const indent = run.slice(run.lastIndexOf('\n', start) + 1, start);
    const end = run.indexOf(`\n${indent}fi`, start) + `\n${indent}fi`.length;
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function runCiFragment(wrapper) {
    const dir = mkdtempSync(join(tmpdir(), 'ci-rc-'));
    try {
      const stub = join(dir, 'trusted-ci-classifier/.github/scripts/ci');
      mkdirSync(stub, { recursive: true });
      writeFileSync(join(stub, 'classify-pr-profile.sh'), wrapper);
      chmodSync(join(stub, 'classify-pr-profile.sh'), 0o755);
      const script = [
        'set -euo pipefail',
        'profile=full',
        'GITHUB_REPOSITORY=o/r',
        'PR_NUMBER=42',
        ciRcFragment(),
        'printf "profile=%s" "$profile"',
      ].join('\n');
      return execFileSync('bash', ['-c', script], {
        encoding: 'utf8',
        cwd: dir,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('ci.yml consumes the wrapper result on success', () => {
    expect(runCiFragment('#!/bin/bash\necho docs_only\n')).toContain(
      'profile=docs_only',
    );
  });

  it.each([
    ['#!/bin/bash\nexit 2\n', 'Unable to list PR changed files'],
    ['#!/bin/bash\nexit 3\n', 'classifier exited non-zero'],
  ])('ci.yml falls back to full on wrapper failure (%#)', (wrapper, note) => {
    // The probed mutant (deleting the rc handling) leaves profile EMPTY on
    // failure — no downstream matrix bucket matches empty, and a broken PR
    // would pass CI with zero tests run.
    //
    // 日本語
    // 調べた変異（rc 処理の削除）は失敗時に profile を空のままにする:
    // 空にマッチする下流のマトリクス区分は無いので、
    // 壊れた PR がテストを 1 つも実行せずに CI を通ってしまう。
    const out = runCiFragment(wrapper);
    expect(out).toContain(note);
    expect(out).toContain('profile=full');
  });
});

// 【補足】上流（LLM API）のタイムアウト設定に十分な余裕があることを固定する（PR 8507
// のインシデント対策）。
describe('upstream-timeout headroom (PR 8507 incident)', () => {
  // Three knobs, three failure modes: the SDK request timeout covers
  // connect+TTFB (three ~120s internal retries produced the 483s visible
  // abort on a small turn), the idle window covers a stalled generation
  // (the 17-agent fan-out on a ~1.27M-token context), and the lifetime cap
  // must exceed the idle window or a single legitimate gap trips the
  // drip-feed guard first. All three ride step env on 'Run review':
  // QWEN_CODE_API_TIMEOUT_MS outranks settings in model-config resolution
  // (so no settings.json write is needed) and step env outranks any stray
  // runner-level env of the same name.
  //
  // 日本語
  // 3 つの設定、3 つの失敗モード: SDK のリクエストタイムアウトは接続+最初のバイトまで（TTFB）
  // をカバーする（約 120 秒の内部リトライ 3 回で、
  // 小さなターンで 483 秒の中断が見えた）。アイドル時間枠は止まった生成をカバーする（約 127
  // 万トークンのコンテキストで 17 エージェントに分散した場合）。
  // 寿命上限はアイドル時間枠より大きくなければならない。さもないと正当な待ち 1
  // 回で先に少量ずつ流す（drip-feed）ガードが発動する。
  // 3 つとも 'Run review' のステップ env に載せる: モデル設定の解決では QWEN_CODE_API_TIMEOUT_MS
  // が settings より優先される
  // （settings.json を書く必要が無い）。またステップ env は、同名のランナーレベル env
  // より優先される。
  const doc = parse(workflow);
  const env = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  ).env;

  it('raises the SDK request timeout via QWEN_CODE_API_TIMEOUT_MS', () => {
    expect(env.QWEN_CODE_API_TIMEOUT_MS).toBe('600000');
  });

  it('raises the stream guards with lifetime strictly above idle', () => {
    expect(env.QWEN_STREAM_IDLE_TIMEOUT_MS).toBe('600000');
    expect(env.QWEN_STREAM_MAX_LIFETIME_MS).toBe('1800000');
    expect(Number(env.QWEN_STREAM_MAX_LIFETIME_MS)).toBeGreaterThan(
      Number(env.QWEN_STREAM_IDLE_TIMEOUT_MS),
    );
  });
});

// 【補足】レビュー用 worktree のプリビルド（エージェント起動前の npm ci / build）を CI
// でだけ有効にする配線と、その時間予算を固定する。
describe('review worktree prebuild (issue #10108)', () => {
  // `fetch-pr` installs and builds the review worktree through Agent 7's own
  // `build-test` before any agent starts, but only when this variable is set
  // — a local review must not pay the blocking prefix. The switch is one
  // literal on two sides: the CLI constant and this step's env. Read the
  // constant out of the source rather than hardcoding it here, so a rename
  // on either side reds this test instead of silently turning the prebuild
  // off in CI.
  //
  // 日本語
  // `fetch-pr` は、どのエージェントが動くよりも前に、Agent 7 自身の `build-test` でレビュー用
  // worktree をインストール・ビルドする。
  // ただしこの変数が設定されているときだけ（ローカルのレビューがブロッキングの前処理の負担を負わな
  // いように）。
  // このスイッチは 2 か所にある 1 つのリテラル: CLI の定数とこのステップの env。
  // ここでハードコードせずソースから定数を読むので、
  // どちらかの名前変更が、CI で黙ってプリビルドが無効になるのではなく、このテストを赤にする。
  const doc = parse(workflow);
  const review = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  );
  const source = readFileSync(
    'packages/cli/src/commands/review/lib/prebuild.ts',
    'utf8',
  );
  const envName = source.match(
    /export const PREBUILD_ENV = '([A-Z0-9_]+)'/,
  )?.[1];
  const budgetS = Number(
    source.match(/export const PREBUILD_BUDGET_S = (\d+)/)?.[1],
  );
  const headroomS = Number(
    source.match(/export const PREBUILD_COVER_HEADROOM_S = (\d+)/)?.[1],
  );
  const marginS = Number(
    source.match(/export const PREBUILD_ATTEMPT_MARGIN_S = (\d+)/)?.[1],
  );

  it('sets the variable the CLI reads on the Run review step', () => {
    expect(envName).toBe('QWEN_REVIEW_PREBUILD');
    expect(review.env[envName]).toBe('1');
  });

  it('is opt-in from that step and nowhere else in the workflow', () => {
    expect(doc.env?.[envName]).toBeUndefined();
    for (const [jobName, job] of Object.entries(doc.jobs)) {
      expect(job.env?.[envName]).toBeUndefined();
      for (const step of job.steps ?? []) {
        if (jobName === 'review-pr' && step.name === 'Run review') continue;
        expect(step.env?.[envName]).toBeUndefined();
      }
    }
  });

  it('covers the prebuild call with a session shell timeout carrying the budget', () => {
    // The prebuild runs INSIDE fetch-pr, which the skill executes through
    // the agent's shell tool: 120s built-in foreground default, 600s
    // per-call ceiling (shell.ts) — neither holds the budget, so the step
    // raises the session default in the per-run agent home's settings,
    // gated on the same variable as the opt-in. A rename or a value below
    // the budget reds this test instead of silently killing fetch-pr
    // mid-`npm ci` on every CI review. Parse the JSON literal the loader
    // reads instead of regexing the number: a mutation that keeps the
    // number visible but drops the `tools` wrapper leaves the loader's
    // read path (`settings.tools?.shell?.defaultTimeoutMs`, cli config.ts)
    // undefined, and this assertion must catch it.
    //
    // 日本語
    // プリビルドは fetch-pr の「中」で走り、
    // スキルはそれをエージェントのシェルツール経由で実行する: 組み込みのフォアグラウンド既定は 120
    // 秒、
    // 呼び出しごとの上限は 600 秒（shell.ts）で、どちらも予算を賄えない。そこでステップは、
    // 実行ごとのエージェントホームの settings で
    // セッション既定値を引き上げる（オプトインと同じ変数で制御）。名前変更や予算未満の値は、毎回の
    // CI レビューで fetch-pr が `npm ci` の途中で
    // 黙って kill されるのではなく、このテストを赤にする。数値を正規表現で取るのではなく、
    // ローダーが読む JSON リテラルを parse する:
    // 数値は見えたまま `tools` ラッパーを落とす変異では、
    // ローダーの読み取り経路（`settings.tools?.shell?.defaultTimeoutMs`、cli の config.ts）が
    // undefined になるので、このアサーションで捕まえなければならない。
    expect(budgetS).toBeGreaterThan(600);
    // The cover clock starts at the fetch-pr spawn, the budget clock only
    // inside runBuildTest: a cover exactly AT the budget expires first in
    // the hang case it exists for, so the headroom must exist and be
    // carried — removing either constant reds this test.
    //
    // 日本語
    // カバー（cover）の時計は fetch-pr の起動時に、予算の時計は runBuildTest の中で動き始める:
    // 予算ちょうどのカバーは、
    // それが存在する理由であるハングの場合に先に期限切れになる。だから余裕（headroom）が存在し、
    // かつ反映されていなければならない。どちらの定数を消しても赤になる。
    expect(headroomS).toBeGreaterThan(0);
    const coverJson = review.run.match(
      /'(\{[^']*"defaultTimeoutMs"[^']*})'/,
    )?.[1];
    expect(coverJson).toBeDefined();
    const coverMs = JSON.parse(coverJson)?.tools?.shell?.defaultTimeoutMs;
    expect(coverMs).toBeGreaterThanOrEqual((budgetS + headroomS) * 1000);
    expect(review.run).toContain('"$QWEN_HOME/settings.json"');
  });

  it('gates the budget reconciliation and the cover on the literal the CLI accepts', () => {
    // prebuildRequested accepts exactly '1' — the grammar both bash gates
    // must compare, so a value the cover gate welds for can never run the
    // prebuild without its cover (and vice versa). Two gates: the budget
    // reconciliation and the cover write. Flipping either comparison reds
    // this test instead of silently skipping the block it guards.
    //
    // 日本語
    // prebuildRequested は '1' だけを受け付ける。これは両方の bash ゲートが比較すべき文法で、
    // カバーのゲートが対応する値でカバーなしに
    // プリビルドが走ることは決してない（逆も同様）。ゲートは 2 つ: 予算の調整とカバーの書き込み。
    // どちらの比較を反転しても、
    // 守っているブロックが黙ってスキップされるのではなく、このテストが赤になる。
    const gates =
      review.run.match(new RegExp(`"\\$\\{${envName}:-\\}" = '1'`, 'g')) ?? [];
    expect(gates.length).toBeGreaterThanOrEqual(2);
  });

  it('refuses the opt-in under an attempt budget that cannot carry it', () => {
    // Worst case the prebuild consumes its whole budget, so an attempt
    // that cannot carry the budget plus the deadline reserve plus the
    // margin for the fetch prefix and the review itself unsets the
    // variable — degrading to the pre-prebuild flow instead of dying
    // mid-`npm ci` (GNU timeout, no retry). Removing the gate reds this
    // test; so does any literal that drifts from lib/prebuild.ts.
    //
    // 日本語
    // 最悪の場合プリビルドは予算をすべて使うので、予算 + 締め切り予備 + fetch
    // 前処理とレビュー自体の余裕 を賄えない試行では変数を unset する。
    // `npm ci` の途中で死ぬ（GNU timeout、リトライ無し）のではなく、プリビルド前の流れに縮退する。
    // ゲートを外すと赤になり、lib/prebuild.ts とずれたリテラルでも赤になる。
    const gate = review.run.match(
      /\$\(\( attempt_s - reserve_s \)\) -lt \$\(\( (\d+) \+ (\d+) \)\)/,
    );
    expect(gate).not.toBeNull();
    expect(Number(gate[1])).toBe(budgetS);
    expect(Number(gate[2])).toBe(marginS);
    // The reserve is subtracted from the attempt, never counted as
    // available, and computed with the same shape run_review_once uses.
    //
    // 日本語
    // 予備は試行から差し引かれ、利用可能分には決して数えられない。計算は run_review_once
    // と同じ形で行う。
    expect(review.run).toMatch(/reserve_s=\$\(\( attempt_s \/ 3 \)\)/);
    expect(review.run).toContain(`unset ${envName}`);
    // The gate sits after the budget is final (size-aware default and
    // both halvings above), keyed here off the QWEN_TIMEOUT assignment
    // that follows them.
    //
    // 日本語
    // ゲートは予算が確定した後（サイズを考慮した既定値と上の 2 回の半減の後）に置かれ、
    // ここではその後に続く QWEN_TIMEOUT の代入を目印にする。
    const finalized = review.run.indexOf(
      'QWEN_TIMEOUT="$EFFECTIVE_TIMEOUT_MINUTES"',
    );
    const gateIdx = review.run.indexOf(
      'attempt_s=$(( EFFECTIVE_TIMEOUT_MINUTES * 60 ))',
    );
    expect(finalized).toBeGreaterThan(-1);
    expect(gateIdx).toBeGreaterThan(finalized);
  });

  it('writes the cover before the agent starts', () => {
    // The value enters the session once, at config load, so a write after
    // the qwen process starts never reaches that session: the 120s
    // built-in reasserts and fetch-pr dies mid-`npm ci` with no test red.
    // Mirrors the toBeLessThan ordering pins this file already applies to
    // the other writes whose position is load-bearing.
    //
    // 日本語
    // 値は設定読み込み時に 1 回だけセッションに入るので、qwen
    // プロセスの起動後に書いてもそのセッションには届かない:
    // 組み込みの 120 秒に戻り、fetch-pr が `npm ci` 途中で死んでもテストは赤にならない。
    // 位置に意味がある他の書き込みにこのファイルが既に適用している toBeLessThan の順序 pin
    // と同じ方式。
    const coverWrite = review.run.indexOf('"$QWEN_HOME/settings.json"');
    const agent = review.run.indexOf('timeout --kill-after=10s');
    expect(coverWrite).toBeGreaterThan(-1);
    expect(agent).toBeGreaterThan(-1);
    expect(coverWrite).toBeLessThan(agent);
  });
});

// 【補足】レビュー対象 PR のコードを実行する際のサンドボックス（tiered ポリシー）のオプトインと、
// コンテナ準備状況の preflight を検証する。
describe('review execution sandbox opt-in (#9556 / tiered Phase 2-A)', () => {
  // CI always runs the PR's own install/build/test under `tiered` (never `off`)
  // and pairs it with `QWEN_REVIEW_FORCE_HARDWARE` from the preflight output so
  // a missing container daemon or unpullable digest-pinned image disables the
  // container tier cleanly instead of falling back to an unpinned tag or host
  // execution. Read the env keys and policy vocabulary out of the CLI source so
  // a rename on either side reds this test instead of silently weakening CI.
  //
  // 日本語
  // CI は PR 自身の install/build/test を常に `tiered`（決して `off` ではない）で実行し、preflight
  // の出力からの `QWEN_REVIEW_FORCE_HARDWARE` と組み合わせる。
  // これにより、コンテナデーモンが無い・ダイジェスト固定のイメージを pull できない場合に、
  // 固定されていないタグやホスト実行へフォールバックするのではなく、
  // コンテナ層をきれいに無効化する。env キーとポリシーの語彙は CLI のソースから読むので、
  // どちらかの名前変更は CI を黙って弱めるのではなくこのテストを赤にする。
  // 【補足】tiered はサンドボックスの段階的ポリシー（コンテナ層 → ハードウェア層など）を指す。
  // レビュー対象 PR のコードを安全に実行するための仕組み。
  const doc = parse(workflow);
  const review = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Run review',
  );
  const preflight = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Resolve review sandbox',
  );
  const source = readFileSync(
    'packages/cli/src/commands/review/lib/sandboxed-exec.ts',
    'utf8',
  );
  const trustSource = readFileSync(
    'packages/cli/src/commands/review/lib/sandbox-trust.ts',
    'utf8',
  );
  const envName = source.match(/env\['(QWEN_REVIEW_SANDBOX)'\]/)?.[1];
  const forceHardwareEnvName = trustSource.match(
    /env\['(QWEN_REVIEW_FORCE_HARDWARE)'\]/,
  )?.[1];
  // round-9 #8/#10: derive the opt-in / cause key names and the cause VALUE
  // vocabulary from the CLI source so a CLI-side rename reds this test instead
  // of leaving CI mislabelling every outage as an operator decision.
  //
  // 日本語
  // round-9 #8/#10: オプトイン / 原因のキー名と原因の「値」の語彙を CLI のソースから導出する。CLI
  // 側の名前変更があると、
  // CI がすべての障害を運用者の判断と誤表示し続けるのではなく、このテストが赤になる。
  const optInEnvName = trustSource.match(
    /env\['(QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER)'\]/,
  )?.[1];
  const causeEnvName = trustSource.match(
    /env\['(QWEN_REVIEW_FORCE_HARDWARE_CAUSE)'\]/,
  )?.[1];
  const causeValue = trustSource.match(
    /cause === '([a-z-]+)'\s*\n\s*\? 'container-tier-unavailable'/,
  )?.[1];
  const gate = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Ensure tiered-capable review CLI',
  );
  const policies = source
    .match(/const POLICIES[^=]*=\s*\[([^\]]+)\]/)?.[1]
    ?.split(',')
    .map((p) => p.trim().replace(/'/g, ''));

  const runSandboxPreflight = ({
    dockerOk = true,
    imageOk = true,
    resolvedImage = 'ghcr.io/qwenlm/qwen-code@sha256:1111111111111111111111111111111111111111111111111111111111111111',
    headRepo = 'QwenLM/qwen-code',
    verifiedWritePermission = '',
    ghHeadRepo = '',
    ghOk = true,
    prNumber = '42',
    runnerEnvironment = 'github-hosted',
    repository = 'QwenLM/qwen-code',
    operatorForce = '',
  } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-review-sandbox-preflight-'));
    try {
      const binDir = join(dir, 'bin');
      const scriptsDir = join(dir, '.github', 'scripts');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(scriptsDir, { recursive: true });
      const dockerBin = join(binDir, 'docker');
      writeFileSync(
        dockerBin,
        `#!/bin/sh\nif [ "$1" = "info" ]; then exit ${dockerOk ? 0 : 1}; fi\nexit 1\n`,
      );
      chmodSync(dockerBin, 0o755);

      const ghBin = join(binDir, 'gh');
      writeFileSync(
        ghBin,
        `#!/bin/sh\nif [ ${ghOk ? 1 : 0} -eq 1 ]; then printf '%s\\n' ${JSON.stringify(ghHeadRepo)}; exit 0; fi\nexit 1\n`,
      );
      chmodSync(ghBin, 0o755);

      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          config: { sandboxImageUri: 'ghcr.io/qwenlm/qwen-code:0.0.0-test' },
        }),
      );
      writeFileSync(
        join(scriptsDir, 'resolve-sandbox-image.mjs'),
        imageOk
          ? `import { appendFileSync } from 'node:fs';\n` +
              `if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'image=${resolvedImage}\\n');\n` +
              `process.exit(0);\n`
          : `process.exit(1);\n`,
      );

      const githubOutput = join(dir, 'github-output');
      const githubSummary = join(dir, 'github-summary');
      writeFileSync(githubOutput, '');
      writeFileSync(githubSummary, '');

      const res = spawnSync(
        '/bin/bash',
        ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', preflight.run],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            SANDBOX_COMMAND: dockerBin,
            HEAD_REPO: headRepo,
            VERIFIED_WRITE_PERMISSION: verifiedWritePermission,
            PR_NUMBER: prNumber,
            GH_TOKEN: 'dummy-token',
            RUNNER_ENVIRONMENT: runnerEnvironment,
            GITHUB_REPOSITORY: repository,
            QWEN_REVIEW_FORCE_HARDWARE: operatorForce,
            GITHUB_OUTPUT: githubOutput,
            GITHUB_STEP_SUMMARY: githubSummary,
          },
        },
      );
      const outputs = Object.fromEntries(
        readFileSync(githubOutput, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const idx = line.indexOf('=');
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        outputs,
        summary: readFileSync(githubSummary, 'utf8'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('sets the tiered policy and force-hardware outputs the CLI reads on the Run review step', () => {
    expect(envName).toBe('QWEN_REVIEW_SANDBOX');
    expect(forceHardwareEnvName).toBe('QWEN_REVIEW_FORCE_HARDWARE');
    expect(review.env[envName]).toBe(
      '${{ steps.review_sandbox.outputs.policy }}',
    );
    expect(review.env[forceHardwareEnvName]).toBe(
      '${{ steps.review_sandbox.outputs.force_hardware }}',
    );
    // R1-6: the outage cause is step-output bound so the boundary can tell a
    // routine container outage from an operator decision.
    //
    // 日本語
    // R1-6: 障害の原因はステップ出力に紐付けられるので、
    // 境界側で日常的なコンテナ障害と運用者の判断を区別できる。
    expect(review.env.QWEN_REVIEW_FORCE_HARDWARE_CAUSE).toBe(
      '${{ steps.review_sandbox.outputs.force_hardware_cause }}',
    );
    // R3-3: CI pins the operator content-allowlist opt-in OFF so a stale
    // runner/service env cannot silently grant external PRs the container tier.
    //
    // 日本語
    // R3-3: CI は運用者のコンテンツ許可リストのオプトインを OFF に固定する。
    // 古いランナー/サービスの env が外部 PR に黙ってコンテナ層を許可できないようにするため。
    expect(review.env.QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER).toBe('');
    // round-9 #8/#10: the pinned keys and the cause VALUE must be the ones the
    // CLI actually reads / compares, derived from its source above.
    //
    // 日本語
    // round-9 #8/#10: 固定したキーと原因の値は、上でソースから導出した、CLI が実際に読む /
    // 比較するものでなければならない。
    expect(optInEnvName).toBe('QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER');
    expect(causeEnvName).toBe('QWEN_REVIEW_FORCE_HARDWARE_CAUSE');
    expect(causeValue).toBe('container-unavailable');
    expect(preflight.run).toContain(`force_hardware_cause='${causeValue}'`);
    // round-9 #11: preflight, gate and consumer share one `if:` so a skipped
    // preflight cannot leave QWEN_REVIEW_SANDBOX empty and fall back to off.
    //
    // 日本語
    // round-9 #11: preflight・ゲート・利用側は 1 つの `if:` を共有する。preflight がスキップされて
    // QWEN_REVIEW_SANDBOX が空になり off にフォールバックすることがないように。
    expect(gate.if).toBe(preflight.if);
    expect(review.if).toBe(preflight.if);
    // round-9 #9: the payload-less lookup knob is wired from the context step.
    // round-9 #9: ペイロードの無い場合の検索設定は context ステップから配線される。
    expect(preflight.env.PR_NUMBER).toBe(
      '${{ steps.context.outputs.pr_number }}',
    );
    expect(policies).toContain('tiered');
  });

  it('wires QWEN_REVIEW_SANDBOX and QWEN_REVIEW_FORCE_HARDWARE only on Run review', () => {
    for (const key of [envName, forceHardwareEnvName]) {
      expect(doc.env?.[key]).toBeUndefined();
      for (const [jobName, job] of Object.entries(doc.jobs)) {
        expect(job.env?.[key]).toBeUndefined();
        for (const step of job.steps ?? []) {
          if (jobName === 'review-pr' && step.name === 'Run review') continue;
          expect(step.env?.[key]).toBeUndefined();
        }
      }
    }
  });

  it('probes container readiness before any reviewed command and never falls back to policy=off', () => {
    const steps = doc.jobs['review-pr'].steps;
    const preflightIndex = steps.findIndex(
      (s) => s.name === 'Resolve review sandbox',
    );
    const reviewIndex = steps.findIndex((s) => s.name === 'Run review');
    expect(preflightIndex).toBeGreaterThan(-1);
    expect(preflightIndex).toBeLessThan(reviewIndex);
    expect(preflight.id).toBe('review_sandbox');
    expect(preflight['continue-on-error']).toBeUndefined();
    expect(preflight.run).toContain('info > /dev/null');
    expect(preflight.env.SANDBOX_COMMAND).toBe('/usr/bin/docker');
    expect(preflight.run).toContain('resolve-sandbox-image.mjs');
    expect(preflight.run).toContain('sandboxImageUri');
    expect(preflight.run).toContain('echo "policy=$policy"');
    expect(preflight.run).toContain('echo "force_hardware=$force_hardware"');
    expect(preflight.run).toContain('>> "$GITHUB_OUTPUT"');
    expect(preflight.run).toContain('sandbox_policy=$policy');
    expect(preflight.run).toContain('::warning::');
    // Phase 2-A invariant: CI always stays on `tiered`, never downgrading to
    // `off` or single-tier `required`.
    //
    // 日本語
    // Phase 2-A の不変条件: CI は常に `tiered` のままで、`off` や単一層の `required`
    // に下げることはない。
    expect(preflight.run).toMatch(/policy='tiered'/);
    expect(preflight.run).not.toMatch(/policy='off'/);
    expect(preflight.run).not.toMatch(/policy='required'/);
    expect(preflight.run).not.toContain('run unsandboxed');
  });

  it('binds the resolved image and force-hardware flag through step outputs, not $GITHUB_ENV', () => {
    // Later steps can append $GITHUB_ENV; only the expression context is
    // unsteerable, so the consumer must bind the preflight OUTPUTs and pin the
    // endpoint the daemon resolves through (#9527).
    //
    // 日本語
    // 後続ステップは $GITHUB_ENV に追記できる。誘導できないのは式のコンテキストだけなので、
    // 利用側は preflight の「出力」に紐付け、
    // デーモンが解決するエンドポイントも固定しなければならない（#9527）。
    expect(review.env.QWEN_SANDBOX_IMAGE).toBe(
      '${{ steps.review_sandbox.outputs.image }}',
    );
    expect(review.env.QWEN_REVIEW_FORCE_HARDWARE).toBe(
      '${{ steps.review_sandbox.outputs.force_hardware }}',
    );
    expect(review.env.DOCKER_HOST).toBe('');
    expect(review.env.DOCKER_CONTEXT).toBe('default');
  });

  it('refuses a fork-head review on self-hosted runners when container readiness fails', () => {
    expect(preflight.env.HEAD_REPO).toBe(
      '${{ github.event.pull_request.head.repo.full_name }}',
    );
    expect(preflight.env.VERIFIED_WRITE_PERMISSION).toBe(
      '${{ needs.authorize.outputs.verified_write_permission }}',
    );
    expect(preflight.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
    // Payload-less triggers resolve the head repo through the read-only job
    // token, never CI_BOT_PAT: this step must not need the write credential.
    //
    // 日本語
    // ペイロードの無いトリガーは、CI_BOT_PAT ではなく読み取り専用のジョブトークンで head
    // リポジトリを解決する: このステップは書き込み用の認証情報を必要としてはならない。
    expect(preflight.env.GH_TOKEN).toBe('${{ github.token }}');
    expect(preflight.run).toContain(
      'gh api "repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}"',
    );
    const refusalStart = preflight.run.indexOf(
      `if [ "$container_ready" != 'true' ] && [ "\${RUNNER_ENVIRONMENT:-}" = 'self-hosted' ] && [ "\${HEAD_REPO:-}" != "$GITHUB_REPOSITORY" ] && [ "\${VERIFIED_WRITE_PERMISSION:-}" != 'true' ]; then`,
    );
    expect(refusalStart).toBeGreaterThan(-1);
    const refusal = preflight.run.slice(
      refusalStart,
      preflight.run.indexOf('echo "sandbox_policy=$policy"'),
    );
    expect(refusal).toContain('exit 1');
    expect(refusal).toContain('::error::');
    // The refusal precedes the policy output, so a refused run never emits
    // outputs into 'Run review'.
    //
    // 日本語
    // 拒否はポリシー出力より前にあるので、拒否された実行が 'Run review'
    // に出力を渡すことは決してない。
    expect(refusalStart).toBeLessThan(
      preflight.run.indexOf('echo "policy=$policy"'),
    );
  });

  it('emits tiered + empty force_hardware + digest-pinned image when docker and image resolve (replayed)', () => {
    const r = runSandboxPreflight({
      dockerOk: true,
      imageOk: true,
      headRepo: 'QwenLM/qwen-code',
      runnerEnvironment: 'self-hosted',
    });
    expect(r.status).toBe(0);
    expect(r.outputs.policy).toBe('tiered');
    expect(r.outputs.container_ready).toBeUndefined();
    expect(r.outputs.force_hardware).toBe('');
    expect(r.outputs.force_hardware_cause).toBe('');
    expect(r.outputs.image).toMatch(
      /^ghcr\.io\/qwenlm\/qwen-code@sha256:[0-9a-f]{64}$/,
    );
    expect(r.stdout).not.toContain('::warning::');
    expect(r.stdout).not.toContain('::error::');
    expect(r.summary).toContain('container_ready: true');
    expect(r.summary).toContain('force_hardware: 0');
    expect(r.summary).toContain('policy: tiered');
  });

  it('respects an operator-set FORCE_HARDWARE even when the container is ready (round-8 #7, replayed)', () => {
    // R9-1: whitespace-padded values must trim like the CLI's `.trim()`,
    // including Unicode whitespace (round-10 #1).
    //
    // 日本語
    // R9-1: 空白で囲まれた値は、CLI の `.trim()` と同じく、Unicode の空白も含めて trim
    // されなければならない（round-10 #1）。
    for (const operatorForce of [
      '1',
      'true',
      'YES',
      'on',
      ' 1 ',
      '\tTRUE\n',
      '\u00A01\u00A0',
      '\u2003ON\u2003',
    ]) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: true,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment: 'self-hosted',
        operatorForce,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.policy).toBe('tiered');
      expect(r.outputs.force_hardware).toBe('1');
      expect(r.outputs.force_hardware_cause).toBe('');
      expect(r.stdout).not.toContain('::warning::');
    }
    const unset = runSandboxPreflight({
      dockerOk: true,
      imageOk: true,
      headRepo: 'QwenLM/qwen-code',
      runnerEnvironment: 'self-hosted',
      operatorForce: '0',
    });
    expect(unset.outputs.force_hardware).toBe('');
    expect(unset.stdout).not.toContain('::warning::');
  });

  it('mirrors the CLI trim exactly and warns on unrecognized FORCE_HARDWARE values (round-10 verify, replayed)', () => {
    // Interior whitespace is NOT stripped: the CLI's `.trim()` rejects these,
    // so the preflight must not rewrite them into truthy values (#1). A typo
    // must surface a warning instead of silently no-oping (#2).
    //
    // 日本語
    // 内部の空白は取り除かない: CLI の `.trim()` はこれらを拒否するので、preflight
    // がこれらを真の値に書き換えてはならない（#1）。
    // タイプミスは黙って何もしないのではなく警告を出さなければならない（#2）。
    for (const operatorForce of ['o n', 'y es', 't rue', 'ture', '1 1']) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: true,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment: 'self-hosted',
        operatorForce,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.force_hardware).toBe('');
      expect(r.outputs.force_hardware_cause).toBe('');
      expect(r.stdout).toContain('::warning::');
      expect(r.stdout).toContain('emergency switch stays OFF');
    }
    // A newline-bearing typo is flattened into a single warning line; the
    // injected ::error:: text stays inside the message, never an annotation
    // (round-12 deferral witness).
    //
    // 日本語
    // 改行を含むタイプミスは 1 行の警告に平坦化される。注入された ::error::
    // の文字列はメッセージの中に留まり、アノテーションにはならない（round-12 の先送りの証拠）。
    const injected = runSandboxPreflight({
      dockerOk: true,
      imageOk: true,
      headRepo: 'QwenLM/qwen-code',
      runnerEnvironment: 'self-hosted',
      operatorForce: 'false\n::error::pwned',
    });
    expect(injected.status).toBe(0);
    expect(injected.outputs.force_hardware).toBe('');
    const annotationLines = injected.stdout.split('\n');
    expect(
      annotationLines.filter((l) => l.startsWith('::warning::')),
    ).toHaveLength(1);
    expect(annotationLines.some((l) => l.startsWith('::error::'))).toBe(false);
    // Explicit off values are recognized falsy, not typos: no warning.
    // 明示的な off の値は偽として認識され、タイプミス扱いではない: 警告は出ない。
    for (const operatorForce of ['0', 'false', 'OFF', ' no ']) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: true,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment: 'self-hosted',
        operatorForce,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.force_hardware).toBe('');
      expect(r.stdout).not.toContain('::warning::');
    }
  });

  it('pins the preflight truthy vocabulary to the CLI TRUTHY_ENV_VALUES (round-6 verify S3)', () => {
    // The normalization is one implementation (node -e), but the truthy
    // vocabulary is a literal on each side; a one-sided extension must red
    // this test instead of silently disarming the switch one level up.
    //
    // 日本語
    // 正規化の実装は 1 つ（node -e）だが、真の値の語彙は両側にリテラルとしてある。
    // 片側だけを拡張すると、
    // 1 段上でスイッチが黙って無効になるのではなく、このテストが赤にならなければならない。
    const cliVocab = trustSource.match(
      /const TRUTHY_ENV_VALUES = new Set\(\[([^\]]+)\]\)/,
    )?.[1];
    expect(cliVocab).toBeTruthy();
    const cliMembers = [...cliVocab.matchAll(/'([^']+)'/g)]
      .map((m) => m[1])
      .sort();
    const shellPattern = preflight.run.match(
      /^\s*([a-z0-9|]+)\) force_hardware='1' ;;$/m,
    )?.[1];
    expect(shellPattern).toBeTruthy();
    expect(cliMembers.length).toBeGreaterThan(0);
    expect(shellPattern.split('|').sort()).toEqual(cliMembers);
  });

  it('keeps hosted fork PRs on tiered + force_hardware=1 when docker is unavailable (never off, replayed)', () => {
    const r = runSandboxPreflight({
      dockerOk: false,
      imageOk: true,
      headRepo: 'external-contributor/qwen-code',
      runnerEnvironment: 'github-hosted',
    });
    expect(r.status).toBe(0);
    expect(r.outputs.policy).toBe('tiered');
    expect(r.outputs.container_ready).toBeUndefined();
    expect(r.outputs.force_hardware).toBe('1');
    expect(r.outputs.force_hardware_cause).toBe('container-unavailable');
    expect(r.outputs.image).toBeUndefined();
    expect(r.stdout).toContain('::warning::');
    expect(r.stdout).not.toContain('run unsandboxed');
  });

  it('disables the container tier via force_hardware=1 when image resolution fails on same-repo PRs (replayed)', () => {
    for (const runnerEnvironment of ['github-hosted', 'self-hosted']) {
      const r = runSandboxPreflight({
        dockerOk: true,
        imageOk: false,
        headRepo: 'QwenLM/qwen-code',
        runnerEnvironment,
      });
      expect(r.status).toBe(0);
      expect(r.outputs.policy).toBe('tiered');
      expect(r.outputs.container_ready).toBeUndefined();
      expect(r.outputs.force_hardware).toBe('1');
      expect(r.outputs.force_hardware_cause).toBe('container-unavailable');
      expect(r.outputs.image).toBeUndefined();
      expect(r.stdout).toContain('::warning::');
      expect(r.summary).toContain('force_hardware: 1');
    }
  });

  it('exits 1 before emitting outputs for fork or unreadable heads on self-hosted when container readiness fails (replayed)', () => {
    const cases = [
      {
        dockerOk: false,
        imageOk: true,
        headRepo: 'external-contributor/qwen-code',
      },
      {
        dockerOk: true,
        imageOk: false,
        headRepo: 'external-contributor/qwen-code',
      },
      {
        dockerOk: true,
        imageOk: false,
        headRepo: '',
        ghOk: false,
      },
    ];
    for (const c of cases) {
      const r = runSandboxPreflight({
        ...c,
        runnerEnvironment: 'self-hosted',
      });
      expect(r.status).toBe(1);
      expect(r.outputs).toEqual({});
      expect(r.stdout).toContain('::error::fork PR review refused');
      expect(r.summary).toContain('review refused');
    }
  });

  it('resolves payload-less same-repo head via gh api on self-hosted without falling back to off (replayed)', () => {
    const r = runSandboxPreflight({
      dockerOk: true,
      imageOk: false,
      headRepo: '',
      ghHeadRepo: 'QwenLM/qwen-code',
      ghOk: true,
      runnerEnvironment: 'self-hosted',
    });
    expect(r.status).toBe(0);
    expect(r.outputs.policy).toBe('tiered');
    expect(r.outputs.container_ready).toBeUndefined();
    expect(r.outputs.force_hardware).toBe('1');
  });

  it('treats API-verified write-access fork heads like same-repo heads on self-hosted, while refusing false/empty verifiedWritePermission (replayed)', () => {
    const trusted = runSandboxPreflight({
      dockerOk: true,
      imageOk: false,
      headRepo: 'maintainer/qwen-code',
      verifiedWritePermission: 'true',
      runnerEnvironment: 'self-hosted',
    });
    expect(trusted.status).toBe(0);
    expect(trusted.outputs.policy).toBe('tiered');
    expect(trusted.outputs.force_hardware).toBe('1');

    for (const verifiedWritePermission of ['false', '']) {
      const untrusted = runSandboxPreflight({
        dockerOk: true,
        imageOk: false,
        headRepo: 'external-contributor/qwen-code',
        verifiedWritePermission,
        runnerEnvironment: 'self-hosted',
      });
      expect(untrusted.status).toBe(1);
      expect(untrusted.outputs).toEqual({});
      expect(untrusted.stdout).toContain('::error::fork PR review refused');
    }
  });
});

// 【補足】レビューランナー上の CLI が tiered サンドボックスを実際に実装しているかを「振る舞い」
// で確かめるゲートスクリプト
// （.github/scripts/ensure-tiered-review-cli.sh）を、スタブ CLI で replay して検証する。
describe('review CLI capability gate (production cutover blocker)', () => {
  // The published CLI on a review runner may predate the tiered sandbox and
  // silently map `tiered` to `off`. The gate must probe BEHAVIOUR (a trusted
  // fixture whose preinstall writes a canary, plus the refused-report shape),
  // never a version string, and refuse explicitly when no candidate CLI
  // implements the boundary. Replayed with stub CLIs against the real step.
  //
  // 日本語
  // レビューランナー上の公開版 CLI は tiered サンドボックスより古い可能性があり、`tiered` を黙って
  // `off` に読み替えるかもしれない。
  // ゲートはバージョン文字列ではなく「振る舞い」を調べなければならない（preinstall
  // がカナリアを書く信頼済みフィクスチャと、拒否レポートの形）。
  // そして境界を実装する候補 CLI が無ければ明示的に拒否する。本物のステップに対しスタブ CLI で
  // replay する。
  const doc = parse(workflow);
  const gate = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Ensure tiered-capable review CLI',
  );
  // The gate body lives in a sibling script so the workflow stays under the
  // size ratchet; replay the script, not the one-line step invocation.
  //
  // 日本語
  // ゲート本体は兄弟スクリプトにあり、ワークフローをサイズのラチェット（上限）以下に保つ。replay
  // するのは 1 行のステップ呼び出しではなくスクリプト。
  const gateScript = readFileSync(
    '.github/scripts/ensure-tiered-review-cli.sh',
    'utf8',
  );

  const cliStub = (behavior, version, logPath) => {
    const body =
      behavior === 'new'
        ? `printf '%s\\n' '{"ok":false,"executionBoundary":{"policy":"tiered","executionClass":"hardware-isolated","backend":"refused"}}' > "$out"\nexit 0\n`
        : behavior === 'liar-boundary'
          ? `printf '%s\\n' '{"ok":false,"executionBoundary":{"policy":"tiered","executionClass":"hardware-isolated","backend":"refused"}}' > "$out"\nprintf executed > "$wt/canary-marker"\nexit 0\n`
          : behavior === 'silent-no-boundary'
            ? `printf '%s\\n' '{"ok":true}' > "$out"\nexit 0\n`
            : `printf '%s\\n' '{"ok":true}' > "$out"\nprintf executed > "$wt/canary-marker"\nexit 0\n`;
    return (
      `#!/bin/sh\n` +
      // round-9 #13: the stub records the probe environment it actually saw,
      // so the tiered/force-hardware wiring is pinned by behaviour, not text.
      //
      // 日本語
      // round-9 #13: スタブは実際に見たプローブ環境を記録するので、tiered/force-hardware
      // の配線はテキストではなく振る舞いで固定される。
      (logPath
        ? `echo "probe-env S=\${QWEN_REVIEW_SANDBOX:-} F=\${QWEN_REVIEW_FORCE_HARDWARE:-}" >> ${JSON.stringify(logPath)}\n`
        : '') +
      `if [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\n` +
      `out=''; wt=''; prev=''\n` +
      `for a in "$@"; do\n` +
      `  case "$prev" in --out) out="$a" ;; --worktree) wt="$a" ;; esac\n` +
      `  prev="$a"\n` +
      `done\n` +
      body
    );
  };

  const runGate = ({
    cliBehavior = 'old',
    version = '0.28.3',
    upgradeBehavior = null,
    buildOk = true,
    installOk = true,
    builtBehavior = 'new',
  } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-review-cli-gate-'));
    try {
      const binDir = join(dir, 'bin');
      const runnerTemp = join(dir, 'runner-temp');
      mkdirSync(binDir, { recursive: true });
      mkdirSync(runnerTemp, { recursive: true });
      const callLog = join(dir, 'calls.log');
      writeFileSync(callLog, '');
      writeFileSync(
        join(binDir, 'qwen'),
        cliStub(cliBehavior, version, callLog),
      );
      chmodSync(join(binDir, 'qwen'), 0o755);
      if (upgradeBehavior) {
        writeFileSync(
          join(dir, 'qwen-upgraded'),
          cliStub(upgradeBehavior, '99.0.0', callLog),
        );
      }
      writeFileSync(
        join(binDir, 'npm'),
        `#!/bin/sh\necho "npm $*" >> ${JSON.stringify(callLog)}\n` +
          `if [ "$1" = "install" ]; then\n` +
          `  prev=''; pfx=''\n` +
          `  for a in "$@"; do case "$prev" in --prefix) pfx="$a" ;; esac; prev="$a"; done\n` +
          `  if [ -n "$pfx" ] && [ -f ${JSON.stringify(join(dir, 'qwen-upgraded'))} ]; then mkdir -p "$pfx/node_modules/.bin"; cp ${JSON.stringify(join(dir, 'qwen-upgraded'))} "$pfx/node_modules/.bin/qwen"; chmod +x "$pfx/node_modules/.bin/qwen"; fi\n` +
          `  exit 0\nfi\n` +
          `if [ "$1" = "run" ]; then exit ${buildOk ? 0 : 1}; fi\nexit 0\n`,
      );
      chmodSync(join(binDir, 'npm'), 0o755);
      writeFileSync(
        join(binDir, 'corepack'),
        `#!/bin/sh\necho "corepack $*" >> ${JSON.stringify(callLog)}\nexit ${installOk ? 0 : 1}\n`,
      );
      chmodSync(join(binDir, 'corepack'), 0o755);
      // macOS hosts lack GNU timeout; the step only needs its exec semantics.
      // macOS ホストには GNU timeout が無い。ステップに必要なのは exec の意味論だけ。
      writeFileSync(join(binDir, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
      chmodSync(join(binDir, 'timeout'), 0o755);
      // The base-checkout build's bundle, executed by the wrapper via node.
      // ベースのチェックアウトをビルドしたバンドル。ラッパーが node で実行する。
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(
        join(dir, 'dist', 'cli.js'),
        builtBehavior === 'new'
          ? `const fs = require('node:fs');\n` +
              `const argv = process.argv.slice(2);\n` +
              `const out = argv[argv.indexOf('--out') + 1];\n` +
              `fs.writeFileSync(out, JSON.stringify({ ok: false, executionBoundary: { policy: 'tiered', executionClass: 'hardware-isolated', backend: 'refused' } }));\n`
          : `const fs = require('node:fs');\n` +
              `const argv = process.argv.slice(2);\n` +
              `const out = argv[argv.indexOf('--out') + 1];\n` +
              `const wt = argv[argv.indexOf('--worktree') + 1];\n` +
              `fs.writeFileSync(out, JSON.stringify({ ok: true }));\n` +
              `fs.writeFileSync(wt + '/canary-marker', 'executed');\n`,
      );
      const githubPath = join(dir, 'github-path');
      const githubSummary = join(dir, 'github-summary');
      writeFileSync(githubPath, '');
      writeFileSync(githubSummary, '');
      const res = spawnSync(
        '/bin/bash',
        ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', gateScript],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
            RUNNER_TEMP: runnerTemp,
            GITHUB_WORKSPACE: dir,
            GITHUB_PATH: githubPath,
            GITHUB_STEP_SUMMARY: githubSummary,
          },
        },
      );
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        calls: readFileSync(callLog, 'utf8'),
        githubPath: readFileSync(githubPath, 'utf8'),
        summary: readFileSync(githubSummary, 'utf8'),
        workspace: dir,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('sits after the sandbox preflight and before Run review, delegating to a sibling script', () => {
    const steps = doc.jobs['review-pr'].steps;
    const installIndex = steps.findIndex(
      (s) => s.name === 'Install Qwen CLI if missing',
    );
    const gateIndex = steps.findIndex(
      (s) => s.name === 'Ensure tiered-capable review CLI',
    );
    const preflightIndex = steps.findIndex(
      (s) => s.name === 'Resolve review sandbox',
    );
    const reviewIndex = steps.findIndex((s) => s.name === 'Run review');
    expect(installIndex).toBeGreaterThan(-1);
    expect(preflightIndex).toBeGreaterThan(installIndex);
    // After the preflight so a review the preflight refuses never pays the
    // gate's worst case (R1-3).
    //
    // 日本語
    // preflight の後に置くことで、preflight
    // が拒否するレビューがゲートの最悪ケースのコストを払わないようにする（R1-3）。
    expect(gateIndex).toBeGreaterThan(preflightIndex);
    expect(gateIndex).toBeLessThan(reviewIndex);
    expect(gate['continue-on-error']).toBeUndefined();
    // The long body lives in a sibling script to stay under the size ratchet;
    // the step is a thin invocation with no unused outputs/id.
    //
    // 日本語
    // 長い本体はサイズのラチェット以下に保つため兄弟スクリプトにある。ステップは未使用の
    // outputs/id を持たない薄い呼び出し。
    expect(gate.run).toBe('.github/scripts/ensure-tiered-review-cli.sh');
    expect(gate.id).toBeUndefined();
    // Behaviour, not version: the probe asserts the refused-report shape and
    // the absence of the fixture canary, and never reads `qwen --version`.
    //
    // 日本語
    // バージョンではなく振る舞い:
    // プローブは拒否レポートの形とフィクスチャのカナリアが無いことを検証し、`qwen --version`
    // は決して読まない。
    expect(gateScript).toContain('QWEN_REVIEW_SANDBOX=tiered');
    expect(gateScript).toContain('QWEN_REVIEW_FORCE_HARDWARE=1');
    expect(gateScript).toContain('canary-marker');
    expect(gateScript).toContain('executionBoundary');
    expect(gateScript).not.toMatch(/qwen --version/);
    // Refusals surface the probe log so a timeout/crash is diagnosable (R1-5).
    // 拒否時はプローブのログを表示し、タイムアウト/クラッシュを診断できるようにする（R1-5）。
    expect(gateScript).toContain('probe log (tail)');
  });

  it('accepts a CLI that refuses the tiered probe without executing the canary', () => {
    const r = runGate({ cliBehavior: 'new' });
    expect(r.status).toBe(0);
    // round-9 #13: the stub saw the tiered + force-hardware probe environment.
    // round-9 #13: スタブは tiered + force-hardware のプローブ環境を見た。
    expect(r.calls).toContain('probe-env S=tiered F=1');
    expect(r.calls).not.toContain('npm ');
    expect(r.calls).not.toContain('corepack');
    expect(r.githubPath).toBe('');
    expect(r.summary).toContain('behaviour probe passed');
  });

  it('refuses an older CLI that silently downgrades tiered to off when no upgrade or build can fix it', () => {
    const r = runGate({ cliBehavior: 'old', buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
    expect(r.githubPath).toBe('');
    expect(r.summary).not.toContain('implements the tiered sandbox boundary');
  });

  it('refuses a CLI that reports a new version but still executes the canary (version is not capability)', () => {
    const r = runGate({
      cliBehavior: 'old',
      version: '99.9.9',
      buildOk: false,
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
  });

  it('refuses a CLI that emits the tiered refusal report but still executes the canary', () => {
    const r = runGate({ cliBehavior: 'liar-boundary', buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
  });

  it('refuses a CLI that returns a clean report without any executionBoundary and without the canary', () => {
    // The real 0.28.4 shape when it scopes the fixture as an unsupported
    // toolchain: ok:true, no boundary, nothing executed. The boundary
    // assertion, not the canary, must catch this one.
    //
    // 日本語
    // フィクスチャを未対応のツールチェーンとして扱うときの本物の 0.28.4 の形: ok:true、境界なし、
    // 何も実行されない。
    // これを捕まえるのはカナリアではなく境界のアサーションでなければならない。
    const r = runGate({ cliBehavior: 'silent-no-boundary', buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate',
    );
  });

  it('refuses when the base-checkout build itself still lacks the boundary', () => {
    // Build succeeds but the produced bundle behaves like the old CLI: the
    // final re-probe refusal (not the install refusal) must fire.
    //
    // 日本語
    // ビルドは成功するが、できたバンドルが古い CLI のように振る舞う: インストール時の拒否ではなく、
    // 最後の再プローブでの拒否が発動しなければならない。
    const r = runGate({
      cliBehavior: 'old',
      buildOk: true,
      builtBehavior: 'old',
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate: the base-checkout build still does not implement',
    );
    expect(r.githubPath).toContain('.qwen-review-cli-bin');
  });

  it('refuses with the install-specific message when pnpm install fails (round-9 #12)', () => {
    const r = runGate({ cliBehavior: 'old', installOk: false, buildOk: true });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate: pnpm install of the base checkout failed',
    );
  });

  it('refuses with the build-specific message when the base build fails (round-9 #12)', () => {
    const r = runGate({ cliBehavior: 'old', installOk: true, buildOk: false });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain(
      '::error::review CLI capability gate: base-checkout build failed',
    );
  });

  it('upgrades to a capable published release without building when one exists', () => {
    const r = runGate({ cliBehavior: 'old', upgradeBehavior: 'new' });
    expect(r.status).toBe(0);
    // R5-1: private per-run prefix, never the pool's global npm prefix; and the
    // prefix bin is appended to GITHUB_PATH so Run review resolves the upgrade.
    //
    // 日本語
    // R5-1: プールのグローバル npm プレフィックスではなく、実行ごとの専用プレフィックス。
    // プレフィックスの bin を GITHUB_PATH に追加し、Run review
    // がアップグレード版を解決するようにする。
    expect(r.calls).toContain('npm install --prefix');
    expect(r.calls).not.toContain('npm install -g');
    expect(r.calls).not.toContain('corepack');
    expect(r.githubPath).toContain('.qwen-review-cli-latest');
    expect(r.summary).toContain('after published-release upgrade');
  });

  it('builds the CLI from the base checkout and re-probes when no published release is capable', () => {
    const r = runGate({ cliBehavior: 'old', buildOk: true });
    expect(r.status).toBe(0);
    expect(r.calls).toContain('corepack pnpm install --frozen-lockfile');
    // R4-1: the install line must skip prepare's build+bundle (env prefix is
    // not part of corepack's argv, so pin it in the script text).
    //
    // 日本語
    // R4-1: install 行は prepare の build+bundle をスキップしなければならない（env
    // プレフィックスは corepack の argv に含まれないので、スクリプトのテキストで固定する）。
    expect(gateScript).toContain(
      'QWEN_SKIP_PREPARE=1 corepack pnpm install --frozen-lockfile',
    );
    expect(r.calls).toContain('npm run build');
    expect(r.calls).toContain('npm run bundle');
    expect(r.githubPath.trim()).toBe(join(r.workspace, '.qwen-review-cli-bin'));
    expect(r.summary).toContain('base-checkout build');
  });
});

// 【補足】GitHub Actions の式の長さ上限（21000 文字）
// を超えてワークフローファイル全体が無効になる事故を防ぐテスト。
describe('workflow expression length', () => {
  // A `run:` body containing `${{ }}` is evaluated as ONE expression template,
  // and GitHub caps a single expression at 21000 characters. Blowing that cap
  // does not fail a job — it makes the whole workflow file *invalid*, so no
  // event triggers it at all and no run is even created for the ones that
  // matter. That is how every automatic review and every `@qwen-code /review`
  // in this repository silently stopped for ~12h on 2026-08-07: #8648 pushed
  // the "Run review" body from 17705 to 22282 characters, and from that merge
  // onward the only runs left were startup failures reading
  // `Invalid workflow file: … (Line: 751, Col: 14): Exceeded max expression
  // length 21000` (e.g. run 31239579253). CI stayed green the whole time — no
  // test covered this, which is why it is covered here.
  //
  // 日本語
  // `${{ }}` を含む `run:` 本体は 1 つの式テンプレートとして評価され、GitHub は 1 つの式を 21000
  // 文字に制限している。
  // 上限を超えるとジョブが失敗するのではなく、ワークフローファイル全体が「無効」になり、
  // どのイベントでも起動せず、重要な実行も作られない。
  // 2026-08-07 に、このリポジトリの自動レビューと `@qwen-code /review` が約 12
  // 時間黙って止まったのはこれが原因:
  // #8648 が「Run review」の本体を 17705 文字から 22282 文字にし、マージ以降は
  // `Invalid workflow file: … (Line: 751, Col: 14): Exceeded max expression length 21000`
  // という起動失敗だけが残った（例: run 31239579253）。
  // その間 CI はずっと緑だった — これをカバーするテストが無かったので、ここでカバーする。
  const LIMIT = 21000;

  it('keeps every templated run block under the limit', () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
    const over = [];
    for (const file of workflowFiles) {
      const doc = parse(readFileSync(join(workflowsDir, file), 'utf8'));
      for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
        for (const step of job?.steps ?? []) {
          const body = step?.run;
          if (typeof body !== 'string' || !body.includes('${{')) continue;
          if (body.length > LIMIT) {
            over.push(
              `${file} › ${jobId} › ${step.name}: ${body.length} chars`,
            );
          }
        }
      }
    }
    expect(over).toEqual([]);
  });

  it('keeps the review script free of ${{ }} so its length cannot break it', () => {
    // This one body is ~24000 characters — already past the limit — so it stays
    // valid only while nothing templates it. Every context value it needs is
    // passed through the step's `env:` instead. A single `${{ }}` added back
    // here takes the entire workflow down, which the test above would also
    // catch; this asserts the actual invariant a contributor has to preserve.
    //
    // 日本語
    // この本体は約 24000 文字で既に上限を超えているので、
    // テンプレート化されない間だけ有効でいられる。必要なコンテキスト値はすべてステップの `env:`
    // 経由で渡す。
    // ここに `${{ }}` を 1 つでも戻すとワークフロー全体が落ちる（上のテストでも捕まえる）。
    // これはコントリビューターが守るべき実際の不変条件を検証する。
    expect(runReviewStep()).not.toContain('${{');
  });
});

// 【補足】`@qwen-code /review` などのコメントコマンドの形の照合（改行コード LF/CRLF の扱い）
// を検証する。
describe('command shape matching', () => {
  // A comment may be `@qwen-code /review` followed by a newline and a body.
  // The `if`s tried to accept that with format('…{0}', '\n'), but expression
  // string literals are NOT escape-processed: that '\n' is a literal
  // backslash + n, so the branch matched nothing and every multi-line command
  // was silently ignored — no run, no feedback. Measured on a live runner:
  //   startsWith(<LF body>, format('…{0}', '\n'))            => false
  //   startsWith(<LF body>, format('…{0}', fromJSON('"\n"'))) => true
  //   startsWith(<CRLF body>, format('…{0}', fromJSON('"\n"'))) => false
  //   startsWith(<CRLF body>, format('…{0}', fromJSON('"\r"'))) => true
  // Hence fromJSON (JSON *is* escape-processed) and both line endings: the
  // REST API sends LF, the web UI sends CRLF.
  //
  // 日本語
  // コメントは `@qwen-code /review` の後に改行と本文が続く場合がある。`if` は format('…{0}', '\n')
  // でそれを受け付けようとしていたが、
  // 式の文字列リテラルはエスケープ処理されない: その '\n' はバックスラッシュ + n
  // の文字そのものなので、分岐は何にもマッチせず、
  // 複数行のコマンドはすべて黙って無視されていた（実行もフィードバックも無し）。
  // 本物のランナーで測定した結果:
  //   startsWith(<LF 本文>, format('…{0}', '\n'))            => false
  //   startsWith(<LF 本文>, format('…{0}', fromJSON('"\n"'))) => true
  //   startsWith(<CRLF 本文>, format('…{0}', fromJSON('"\n"'))) => false
  //   startsWith(<CRLF 本文>, format('…{0}', fromJSON('"\r"'))) => true
  // だから fromJSON（JSON はエスケープ処理される）を使い、両方の改行コードを扱う: REST API は LF、
  // Web UI は CRLF を送る。
  const doc = parse(workflow);
  const ifs = Object.entries(doc.jobs)
    .filter(([, job]) => typeof job?.if === 'string')
    .map(([id, job]) => [id, job.if]);

  it('never matches a command shape with a non-escaped literal newline', () => {
    const broken = ifs.filter(([, cond]) => /'\\[nr]'/.test(cond));
    expect(broken.map(([id]) => id)).toEqual([]);
  });

  it('accepts both LF and CRLF after the command in every shape match', () => {
    // `authorize` deliberately matches only a loose prefix — it is a filter to
    // avoid spawning a job per comment, and delegates the exact shape to the
    // downstream jobs. Jobs that do the shape match are the ones that use
    // format('@qwen-code /<cmd>{0}', …), so key off that.
    //
    // 日本語
    // `authorize` はあえて緩いプレフィックスだけにマッチする:
    // コメントごとにジョブを起動しないためのフィルターで、厳密な形は下流のジョブに任せる。
    // 形を照合するジョブは format('@qwen-code /<cmd>{0}', …) を使うものなので、それを目印にする。
    const withShape = ifs.filter(([, cond]) =>
      cond.includes("format('@qwen-code /"),
    );
    expect(withShape.length).toBeGreaterThan(0);
    const missing = [];
    for (const [id, cond] of withShape) {
      for (const cmd of ['review', 'resolve']) {
        // Only check commands this job actually matches on.
        // このジョブが実際に照合するコマンドだけをチェックする。
        if (!cond.includes(`format('@qwen-code /${cmd}{0}'`)) continue;
        const lf = cond.includes(
          `format('@qwen-code /${cmd}{0}', fromJSON('"\\n"'))`,
        );
        const cr = cond.includes(
          `format('@qwen-code /${cmd}{0}', fromJSON('"\\r"'))`,
        );
        if (!lf || !cr) missing.push(`${id}/${cmd} (LF:${lf} CR:${cr})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('strips a trailing CR before parsing command tokens', () => {
    // Word splitting uses IFS, which has no CR, so a CRLF comment would carry
    // `\r` into tokens like `--timeout=300` and fail the numeric check.
    // The command is parsed in "Resolve PR context", not in "Run review".
    //
    // 日本語
    // 単語分割は IFS を使い、IFS に CR は含まれないので、CRLF のコメントだと `--timeout=300`
    // のようなトークンに `\r` が付き、数値チェックに失敗する。
    // コマンドは「Run review」ではなく「Resolve PR context」で解析される。
    const run = parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.id === 'context',
    ).run;
    const firstLine = run.indexOf(
      'TRIGGER_COMMAND="${TRIGGER_BODY%%$\'\\n\'*}"',
    );
    const stripCr = run.indexOf(
      'TRIGGER_COMMAND="${TRIGGER_COMMAND%$\'\\r\'}"',
    );
    expect(firstLine).toBeGreaterThan(-1);
    expect(stripCr).toBeGreaterThan(-1);
    expect(stripCr).toBeGreaterThan(firstLine);
  });
});

// 【補足】ボットコメントの HTML コメントマーカー（`<!-- ... -->`）に関する規則を、
// 全ワークフローファイルを走査して検証する。
describe('bot comment markers', () => {
  // A line that opens with `<!--` starts an HTML block, and that block runs to
  // the line holding the closing delimiter INCLUSIVE — the rest of that line
  // stays inside it and is never parsed as Markdown. The queued-ack comment
  // glued its prose straight onto the marker and reached every PR as raw
  // source with a dead link. Measured through GitHub's own renderer
  // (POST /markdown, mode=gfm): marker+text -> 0 <a>/0 <em>; marker+"\n"+text
  // and marker+"\n\n"+text -> 1 <a>/1 <em>.
  //
  // The rule keys off ONE thing: a marker that opens a string literal, and
  // what remains inside that literal after it. That is what distinguishes
  // BUILDING a comment body from merely REFERENCING a marker — `jq
  // contains("<!-- m -->")` and `printf '<!-- m -->' "$VAR"` leave nothing
  // after the marker and are fine, while `="<!-- m -->prose"` does not. The
  // scan is bounded to the marker's physical line: a glued body is by
  // definition on that line, and searching past it would couple the guard to
  // unrelated quotes elsewhere in the file — a doc example quoting an unclosed
  // `--body "<!-- m -->` would break the moment any later line gained a `"`.
  //
  // Known gaps, stated rather than papered over: bodies split across printf
  // arguments (`printf '%s%s' '<!-- m -->' 'prose'`) — detecting them means
  // modelling which literal is the format string, and every cheap
  // approximation flagged the legitimate `printf '<!-- m -->' "$VAR"` form;
  // bodies assembled across statements or files (one `echo` per line into a
  // `--body-file`); markers at physical line start (heredocs, YAML block
  // scalars); markers mid-literal that only land at a rendered line start
  // after `\n` expansion (`printf 'x\n<!-- m -->prose'`); multi-line literals
  // whose closing quote sits on a later line; a line-wrapped printf whose
  // format opens with the marker (the `\n` exemption reads one physical
  // line); continuations after a marker-ending literal other than an
  // adjacent quoted literal or bare `$(…)` — `$VAR` expansion, unquoted
  // words, `$'…'` literals, backtick substitution, backslash-newline, and
  // text after the closing `)` of a wrapping subshell assignment
  // (`BODY="$(printf '<!-- m -->')prose"`); closing that shape needs a
  // subshell discriminator that false-positives on legitimate jq
  // `contains("<!-- … -->"))` references inside `$(…)` assignments;
  // trailing end-of-line comments — the `#` skip only fires when the
  // comment OPENS the physical line, so a glued marker quoted in a
  // trailing comment is still flagged; YAML double-quoted scalars
  // (`body: "<!-- m -->\nprose"`) — YAML expands `\n`, but the scanner
  // cannot cheaply tell a YAML scalar from a shell literal where `\n`
  // stays literal; and marker-headed bodies built outside
  // `.github/workflows` — the `.github/scripts/*.mjs` comment builders
  // (template literals and pushed marker lines) are not scanned. All are
  // latent — nothing glues a marker today.
  //
  // 日本語
  // `<!--` で始まる行は HTML ブロックを開始し、
  // そのブロックは閉じ区切りを含む行まで（その行を含めて）続く。
  // つまりその行の残りはブロック内に留まり、
  // Markdown として解析されない。キュー受付（queued-ack）
  // コメントは文章をマーカーの直後にくっつけていたため、すべての PR
  // に生のソースと死んだリンクとして届いた。
  // GitHub 自身のレンダラー（POST /markdown、mode=gfm）で測定: マーカー+文章 → <a> 0 個/<em> 0 個。
  // マーカー+"\n"+文章 と マーカー+"\n\n"+文章 → <a> 1 個/<em> 1 個。
  // このルールが見るのは 1 つだけ: 文字列リテラルを開始するマーカーと、
  // そのリテラル内でマーカーの後ろに残るもの。
  // これが、コメント本文を「組み立てる」ことと、マーカーを単に「参照する」ことを区別する。
  // `jq contains("<!-- m -->")` や `printf '<!-- m -->' "$VAR"`
  // はマーカーの後ろに何も残さないので問題なく、`="<!-- m -->prose"` は問題になる。
  // 走査はマーカーの物理行に限定する: くっついた本文は定義上その行にあり、それ以上探すと、
  // ファイル内の無関係な引用符とガードが結合してしまう
  // （閉じていない `--body "<!-- m -->` を引用するドキュメント例は、後の行に `"` が 1
  // つ増えた途端に壊れる）。
  // 既知の穴（ごまかさずに明記する）:
  // - printf の引数に分割した本文（`printf '%s%s' '<!-- m -->' 'prose'`）。
  //   検出にはどのリテラルがフォーマット文字列かをモデル化する必要があり、
  //   安価な近似はどれも正当な `printf '<!-- m -->' "$VAR"` を誤検出した。
  // - 文や複数ファイルにまたがって組み立てた本文（`--body-file` へ 1 行ずつ echo するなど）。
  // - 物理行の先頭にあるマーカー（heredoc、YAML ブロックスカラー）。
  // - リテラルの途中にあり、`\n` 展開後に初めて行頭になるマーカー（`printf 'x\n<!-- m -->prose'`）
  //   。
  // - 閉じ引用符が後の行にある複数行リテラル。
  // - フォーマットがマーカーで始まる、行折り返しされた printf（`\n` の例外は物理行 1
  //   行しか読まない）。
  // - マーカーで終わるリテラルの後に、隣接する引用リテラルや素の `$(…)` 以外が続く場合: `$VAR`
  //   展開、引用なしの単語、`$'…'` リテラル、
  //   バッククォート置換、バックスラッシュ改行、サブシェル代入を閉じる `)`
  //   の後の文字（`BODY="$(printf '<!-- m -->')prose"`）。
  //   この形を塞ぐにはサブシェルの判別が必要だが、`$(…)` 代入内の正当な jq `contains("<!-- …
  //   -->"))` 参照を誤検出してしまう。
  // - 行末コメント: `#` のスキップはコメントが物理行の「先頭」にあるときだけ働くので、
  //   行末コメントで引用されたくっついたマーカーは検出される。
  // - YAML のダブルクォートスカラー（`body: "<!-- m -->\nprose"`）。YAML は `\n` を展開するが、
  //   スキャナーは `\n` がそのまま残るシェルリテラルと
  //   YAML スカラーを安価に区別できない。
  // - `.github/workflows` 外で組み立てるマーカー始まりの本文。`.github/scripts/*.mjs`
  //   のコメント生成（テンプレートリテラルや push するマーカー行）は走査しない。
  // いずれも潜在的なもので、現在マーカーに文章をくっつけている箇所は無い。

  it('never glues prose onto a comment marker, in any workflow', () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
    const offenders = [];
    for (const file of workflowFiles) {
      const text = readFileSync(join(workflowsDir, file), 'utf8');
      // The class excludes `\n` so a `<!--` inside a nearby comment cannot
      // let one match span lines, swallow the real marker, and get discarded
      // by the comment skip below — the guard would then pass with the very
      // regression present. `>` stays allowed inside a marker (lazy match to
      // the first `-->` on the line) so arrow-style markers are covered too.
      //
      // 日本語
      // 文字クラスは `\n` を除外する: 近くのコメント内の `<!--` から 1
      // つのマッチが複数行にまたがり、本物のマーカーを飲み込んで、
      // 下のコメントスキップで捨てられることがないように（そうなると回帰があってもガードが通ってし
      // まう）。
      // マーカー内では `>` を許可する（行内の最初の `-->` までの最短一致）ので、
      // 矢印形式のマーカーもカバーされる。
      const re = /<!--[^\n]*?-->/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const lineStart = text.lastIndexOf('\n', m.index) + 1;
        const prefix = text.slice(lineStart, m.index);
        // Prose in a YAML or shell comment never reaches a comment body.
        // YAML やシェルのコメント内の文章は、コメント本文には届かない。
        if (/^\s*#/.test(prefix)) continue;
        const quote = m.index === lineStart ? null : text[m.index - 1];
        // Only a marker that OPENS a string literal can be building a body.
        // 文字列リテラルを「開始する」マーカーだけが本文を組み立てている可能性がある。
        if (quote !== "'" && quote !== '"') continue;
        const rest = text.slice(m.index + m[0].length);
        const lineEnd = rest.indexOf('\n');
        const line = lineEnd === -1 ? rest : rest.slice(0, lineEnd);
        const end = line.indexOf(quote);
        // No closing quote on this line means either the marker ends the line
        // inside a multi-line literal (a real newline separates the body,
        // which renders) or the quote is prose in a doc example — neither
        // glues anything ON the marker's line.
        //
        // 日本語
        // この行に閉じ引用符が無いということは、
        // マーカーが複数行リテラルの中で行末にある（本物の改行が本文を分けるので正しく描画される）
        // か、
        // 引用符がドキュメント例の文章であるかのどちらか。
        // どちらもマーカーの行に何もくっつけていない。
        if (end === -1) continue;
        let glued = line.slice(0, end);
        if (glued === '') {
          // The literal ended at the marker — but an adjacent literal on the
          // same line concatenates onto it at runtime, and so does an
          // unquoted `$(…)` (its output is invisible to this scan).
          //
          // 日本語
          // リテラルはマーカーで終わった。しかし同じ行の隣接リテラルは実行時に連結されるし、
          // 引用なしの `$(…)` も同様（その出力はこの走査からは見えない）。
          const after = line.slice(end + 1);
          if (after[0] === "'" || after[0] === '"') {
            const q2 = after[0];
            const e2 = after.slice(1).indexOf(q2);
            glued = e2 === -1 ? '' : after.slice(1, 1 + e2);
          } else if (after[0] === '$' && after[1] === '(') {
            glued = after;
          }
        }
        if (glued === '') continue;
        // The two-character `\n` escape separates only where the shell
        // expands it: a printf format string or ANSI-C `$'…'` opened at the
        // END of the prefix — an unrelated printf earlier on the same line
        // must not bless a plain double-quoted assignment, where `\n` stays
        // a literal backslash-n and the prose stays on the marker's line.
        //
        // 日本語
        // 2 文字の `\n` エスケープが区切りになるのは、シェルがそれを展開する場合だけ:
        // プレフィックスの「末尾」で開始する printf のフォーマット文字列か
        // ANSI-C の `$'…'`。同じ行の前の方にある無関係な printf で、
        // 普通のダブルクォート代入を許してはならない
        // （そこでは `\n` はバックスラッシュ n のままで、文章はマーカーの行に残る）。
        if (
          glued.startsWith('\\n') &&
          /printf\s+(?:-\S+\s+(?:\S+\s+)?|--\s+)?['"]$|\$'$/.test(prefix)
        ) {
          continue;
        }
        offenders.push(
          `${file}: ${text.slice(m.index, m.index + 56).split('\n')[0]}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });

  it('pins the workflow-run URL into the ack printf', () => {
    // bash printf with a leftover argument and no conversion spec exits 0
    // under `set -euo pipefail` and emits `[workflow run]()`, so nothing
    // else catches a dropped `%s` or `"$RUN_URL"` on the ack line. Assert
    // the link shape, not bare co-existence: a `%s` displaced out of the
    // parens keeps both pieces on the line and re-ships the dead link.
    //
    // 日本語
    // bash の printf は、変換指定が無く引数が余っても `set -euo pipefail` 下で 0 で終わり
    // `[workflow run]()` を出力するので、
    // ack 行で `%s` や `"$RUN_URL"` が抜けても他に捕まえるものが無い。
    // 単に共存するかではなくリンクの形を検証する:
    // `%s` が括弧の外に移っても両方の部品は行に残り、死んだリンクが再び出荷されるため。
    const ackLine = workflow
      .split('\n')
      .find(
        (l) => l.includes('printf') && l.includes('<!-- qwen-review-ack -->'),
      );
    expect(ackLine).toBeDefined();
    expect(ackLine).toContain('[workflow run](%s)');
    expect(ackLine).toContain('"$RUN_URL"');
  });

  describe('queued ack placement', () => {
    // One ack per PR, but it has to land under the command that asked for
    // it. The in-place PATCH kept the count at one and left the notice at
    // the position of the FIRST request — comment #2 of 15 on #10259 — so
    // a requester reading from the bottom saw nothing start. Delete the
    // stale ack(s), then post: same count, right position. Nothing keys on
    // the comment id (autofix filters and the bypass audit match the
    // marker), so recreating is safe.
    //
    // 日本語
    // ack（受付通知）は PR ごとに 1 つだが、それを要求したコマンドの下に表示されなければならない。
    // その場での PATCH では件数は 1 に保たれるが、
    // 通知は「最初の」要求の位置（#10259 では 15 件中 2 件目のコメント）に残り、
    // 下から読む依頼者には何も始まっていないように見えた。
    // 古い ack を削除してから投稿する: 件数は同じで、位置は正しい。コメント ID
    // をキーにするものは無い（autofix のフィルターとバイパス監査はマーカーで照合する）ので、
    // 作り直しても安全。
    const ackRun = parse(workflow).jobs['ack-review-request'].steps[0].run;

    it('deletes stale acks and posts a fresh one instead of editing in place', () => {
      expect(ackRun).not.toContain('--method PATCH');
      expect(ackRun).toContain(
        '--method DELETE "repos/${GITHUB_REPOSITORY}/issues/comments/${STALE_ACK_ID}"',
      );
      // Every stale ack, not just the last: a PATCH-era thread can carry
      // several after a failed delete, and `last` would leave the rest.
      //
      // 日本語
      // 最後の 1 つだけでなく古い ack をすべて: PATCH
      // 時代のスレッドは削除失敗の後に複数持つことがあり、`last` だと残りが残ってしまう。
      expect(ackRun).not.toMatch(/\|\s*last\s*\|/);
      // The post is unconditional — no `else` branch that skips it when a
      // stale ack existed.
      //
      // 日本語
      // 投稿は無条件: 古い ack があったときにスキップする `else` 分岐は無い。
      const postIndex = ackRun.indexOf('gh pr comment "$PR_NUMBER"');
      expect(postIndex).toBeGreaterThan(ackRun.indexOf('--method DELETE'));
      expect(ackRun.slice(0, postIndex)).not.toMatch(/^\s*else\s*$/m);
    });

    it('reacts 👀 to the triggering comment, best effort', () => {
      expect(ackRun).toContain('-f content=eyes');
      expect(ackRun).toContain(
        'repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}/reactions',
      );
      expect(ackRun).toContain(
        'repos/${GITHUB_REPOSITORY}/pulls/comments/${COMMENT_ID}/reactions',
      );
      // A failed reaction must not abort the ack under `set -e`.
      // リアクションの失敗で `set -e` により ack が中断してはならない。
      expect(ackRun).toMatch(/content=eyes[^\n]*\n\s*\|\| echo/);
      expect(
        parse(workflow).jobs['ack-review-request'].steps[0].env.COMMENT_ID,
      ).toBe('${{ github.event.comment.id }}');
    });

    it('tells the requester the run is not a PR check', () => {
      // A command-triggered run executes against the base branch, so its
      // review-pr check never shows under the PR — the ack link is the only
      // handle, and the copy has to say so or the requester keeps looking
      // for a yellow dot.
      //
      // 日本語
      // コマンドで起動した実行はベースブランチに対して実行されるので、その review-pr チェックは PR
      // の下に表示されない。
      // ack のリンクだけが手がかりなので、文面でそう伝えなければ、
      // 依頼者は黄色い点を探し続けることになる。
      expect(ackRun).toContain('not listed under the checks of this PR');
    });
  });
});

// 【補足】ワークフロー全体の concurrency グループの式を検証し、
// 待機中の実行が無関係な実行に置き換えられてレビューが失われる競合を防ぐ。
describe('qwen pr review concurrency routing', () => {
  // A PENDING run in a concurrency group is replaced by any newer run of the
  // same group — cancel-in-progress does not protect it. On PR #9091 a push
  // and three human review requests landed in the same minute: the
  // synchronize run cancelled the in-flight review but queued behind it while
  // it terminated, and the review_requested runs — no-ops, since review-pr
  // only runs when the bot itself is the requested reviewer — superseded it
  // while pending. The sole survivor skipped review-pr, so the push was never
  // reviewed. Routing only the human-requested siblings to a per-run group
  // leaves the race open: group membership is fixed here, before `authorize`
  // runs, but whether a bot-directed request reviews anything is `authorize`'s
  // call on the REQUESTER's write permission — a requester without write
  // produces a guaranteed all-skipped run, and as a shared-group member that
  // no-op can supersede the pending lifecycle run, losing the review the same
  // way. Every review_requested run therefore gets a per-run group; an
  // authorized bot request still reviews immediately, it just can no longer
  // supersede the lifecycle run for the same head.
  //
  // 日本語
  // concurrency グループ内の PENDING（待機中）の実行は、
  // 同じグループのより新しい実行で置き換えられる（cancel-in-progress では守れない）。
  // PR #9091 では push と人間による 3 つのレビュー依頼が同じ 1 分以内に来た: synchronize
  // の実行は進行中のレビューをキャンセルしたが、
  // その終了待ちの後ろに並び、review_requested の実行（review-pr
  // はボット自身がレビュー依頼された場合にしか動かないので何もしない）が
  // 待機中のそれを置き換えた。唯一残った実行は review-pr をスキップし、push
  // は一度もレビューされなかった。
  // 人間からの依頼だけを実行ごとのグループに回しても競合は残る: グループの所属は `authorize`
  // が動く前にここで決まるが、
  // ボット宛ての依頼が実際にレビューするかは `authorize` が「依頼者」の write 権限で判断する。
  // write の無い依頼者は必ず全スキップの実行を生み、
  // 共有グループのメンバーであればその何もしない実行が待機中のライフサイクル実行を置き換え、
  // 同じようにレビューを失う。
  // そのためすべての review_requested 実行に実行ごとのグループを与える。
  // 認可されたボット依頼は従来どおりすぐレビューするが、
  // 同じ head のライフサイクル実行を置き換えることはできなくなる。
  const group = parse(workflow).concurrency.group;

  it('keeps every review_requested run out of the shared PR group', () => {
    // Verbatim, like the cancel-in-progress pin in the resolve suite: the
    // shape IS the fix — `&&` binds tighter than `||`, so exactly the
    // lifecycle actions reach the PR group and every review_requested (bot
    // included) falls through to the per-run group. Any requested_reviewer
    // clause here re-admits the unauthorized-requester no-op and silently
    // re-ships the race.
    //
    // 日本語
    // resolve スイートの cancel-in-progress の pin と同様に逐語で固定する: この形こそが修正である。
    // `&&` は `||` より強く結合するので、
    // ライフサイクルのアクションだけが PR グループに入り、すべての review_requested（ボット含む）
    // は実行ごとのグループに落ちる。
    // ここに requested_reviewer の条件を加えると、
    // 認可されない依頼者による何もしない実行が再び入り込み、競合が黙って再出荷される。
    expect(group).toBe(
      "${{ github.event_name == 'pull_request_target' && " +
        "github.event.action != 'review_requested' && " +
        "format('qwen-pr-review-pr-{0}', github.event.pull_request.number) || " +
        "format('qwen-pr-review-run-{0}', github.run_id) }}",
    );
  });

  it('gates the review_requested jobs on the configurable bot login', () => {
    // The group expression no longer names the requested reviewer; the
    // job-level gates still must use the same configurable identity.
    //
    // 日本語
    // グループの式はもうレビュー依頼された相手を名指ししないが、
    // ジョブレベルのゲートは引き続き同じ設定可能な ID を使わなければならない。
    expect(parse(workflow).jobs['precheck-pr'].if).toContain(
      `github.event.requested_reviewer.login == ${botLoginExpression}`,
    );
  });
});

// 【補足】CODEOWNERS によるレビュー依頼の一斉発生（burst）時に、
// 人間宛ての依頼の実行を即スキップさせるジョブ条件を検証する。
describe('review_requested burst coalescing (#8945)', () => {
  // Opening a same-repo PR that touches CODEOWNERS-covered paths auto-requests
  // every owner individually, so one PR open emits one `review_requested` run
  // per owner (observed: five within the same second on #8830/#9142). Only
  // the bot-requested run can reach `review-pr`; the human-requested siblings
  // used to spend an `authorize` job (permission API + runner slot) each
  // before no-op exiting. `authorize` and `review-config` must filter those
  // siblings at the job level so they complete as instant all-skipped runs.
  //
  // 日本語
  // CODEOWNERS の対象パスに触れる同一リポジトリの PR を開くと、
  // 各オーナーに個別にレビュー依頼が自動で飛ぶので、PR を 1 つ開くと
  // オーナーごとに `review_requested` の実行が 1 つずつ発生する（#8830/#9142 では同じ 1 秒以内に 5
  // つ観測）。
  // `review-pr` に到達できるのはボットへの依頼の実行だけで、人間への依頼の兄弟実行は、
  // 以前はそれぞれ `authorize` ジョブ
  // （権限 API + ランナー枠）を消費してから何もせず終了していた。`authorize` と `review-config`
  // はそれらをジョブレベルで除外し、
  // 即座に全スキップで完了させなければならない。
  const doc = parse(workflow);

  const botRequestedClause = new RegExp(
    [
      String.raw`\(\s*github\.event_name != 'pull_request_target' \|\|`,
      String.raw`\s*github\.event\.action != 'review_requested' \|\|`,
      String.raw`\s*github\.event\.requested_reviewer\.login == `,
      String.raw`\(vars\.REVIEW_BOT_LOGIN \|\| 'qwen-code-review-bot'\)\s*\)`,
    ].join(''),
  );

  it('resolves the bot login through the repository variable', () => {
    const setConstants = doc.jobs['review-config'].steps.find(
      (s) => s.name === 'Set review constants',
    );
    expect(setConstants.run).toBe(
      'echo "bot_login=${{ vars.REVIEW_BOT_LOGIN || \'qwen-code-review-bot\' }}" >> "$GITHUB_OUTPUT"',
    );
  });

  it('filters non-bot review_requested events before authorize spends compute', () => {
    // The same disjunction precheck-pr already applies to fork PRs; mirroring
    // it here covers same-repo PRs, which precheck-pr deliberately skips.
    //
    // 日本語
    // precheck-pr が既にフォーク PR に適用しているのと同じ OR 条件。ここで同じものを使い、
    // precheck-pr があえてスキップする同一リポジトリの PR をカバーする。
    expect(doc.jobs['authorize'].if).toMatch(botRequestedClause);
  });

  it('keeps review-config from running for non-bot review_requested events', () => {
    // review-config exists to feed bot_login into review-pr; only the
    // bot-requested run can get there, so every other sibling is pure waste.
    //
    // 日本語
    // review-config は review-pr に bot_login を渡すためにある。
    // そこに到達できるのはボット依頼の実行だけなので、他の兄弟実行はすべて純粋な無駄。
    const cond = doc.jobs['review-config'].if;
    expect(cond).toContain("github.event.action == 'review_requested'");
    expect(cond).toContain(
      `github.event.requested_reviewer.login == ${botLoginExpression}`,
    );
  });
});

// 【補足】CI のリトライは毎回最初からやり直し、--resume を付けないことを runScenario で検証する。
describe('qwen pr review retry runs fresh (no --resume)', () => {
  // `--resume` is a local convenience only. On CI each retry re-runs the whole
  // review from scratch: the attempt runs no-sandbox and its worktree is
  // deleted the moment it exits, so there is no interrupted state on disk for
  // a next attempt to continue. Probe-verified: appending `--resume` on the
  // retry (the earlier wiring) shipped green before this assertion existed.
  //
  // 日本語
  // `--resume` はローカルでの利便機能にすぎない。CI
  // では各リトライがレビュー全体を最初からやり直す: 試行は no-sandbox で動き、
  // 終了した瞬間に worktree が削除されるので、
  // 次の試行が続きをするための中断状態はディスクに残っていない。
  // プローブで確認済み: このアサーションができる前は、リトライに `--resume` を付ける（以前の配線）
  // 変更が緑のまま出荷されていた。
  it('every attempt gets the verbatim prompt, none carries --resume', () => {
    const r = runScenario('transient_then_success');
    expect(r.attempts).toBe(2);
    expect(r.prompts).toHaveLength(2);
    // One argv element per <>, so a stray `--resume` token — whether inside
    // the prompt value or as its own argument after it — would be visible
    // here rather than hidden by space-joining.
    //
    // 日本語
    // <> 1 つが argv の要素 1 つ。紛れ込んだ `--resume` トークンは、
    // プロンプトの値の中でも後ろの独立した引数でも、スペース連結で隠れずにここで見える。
    expect(r.prompts[0]).toContain('<--prompt></review x>');
    expect(r.prompts[1]).toContain('<--prompt></review x>');
    expect(r.prompts.join('\n')).not.toContain('--resume');
  });

  it('a single successful attempt never carries --resume', () => {
    const r = runScenario('success');
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).not.toContain('--resume');
  });
});

// 【補足】常駐ランナーでチェックアウトが失敗したときの自己回復（ワークスペース消去 → 再クローン）
// の手順と、消去スクリプトの安全性を検証する。
describe('checkout self-heal', () => {
  // The reused self-hosted pool fails checkout in two observed shapes: a
  // transient network drop mid-fetch, and a corrupt persisted workspace
  // whose refs claim objects missing from its object store — then EVERY
  // later fetch dies in negotiation with "remote did not send all necessary
  // objects" (ecs-qwen-runner-64c-23, 2026-08-13..15: seven review jobs
  // dead on the same missing SHAs). The workspace cannot heal itself, so
  // the workflow must: survive the first failure, wipe, and re-clone.
  // GITHUB_WORKSPACE is set by actions/runner, so these tests pin the heal
  // chain's behavior — wipe, sudo leg, never-fail exit, identical retry —
  // not guards against runner-mangled paths.
  //
  // 日本語
  // 使い回しのセルフホストプールでは、チェックアウトが 2 つの形で失敗するのが観測されている: fetch
  // 途中の一時的なネットワーク断と、
  // 永続化したワークスペースが壊れ、ref がオブジェクトストアに無いオブジェクトを指している場合。
  // 後者では以後すべての fetch が
  // 「remote did not send all necessary objects」
  // でネゴシエーション中に死ぬ（ecs-qwen-runner-64c-23、2026-08-13..15: 同じ欠損 SHA で 7
  // つのレビュージョブが死亡）。
  // ワークスペースは自力で回復できないので、ワークフローが行う: 最初の失敗を生き延び、消去し、
  // クローンし直す。
  // GITHUB_WORKSPACE は actions/runner が設定するので、
  // これらのテストは回復チェーンの振る舞い（消去、sudo の段、決して失敗しない終了、同一のリトライ）
  // を固定する。
  // ランナーが壊したパスへのガードではない。
  const steps = parse(workflow).jobs['review-pr'].steps;
  const FIRST = 'Checkout base branch';
  const WIPE = 'Reset workspace after failed checkout';
  const RETRY = 'Checkout base branch (retry)';
  const nameIndex = (name) => steps.findIndex((s) => s.name === name);
  const first = steps[nameIndex(FIRST)];
  const wipe = steps[nameIndex(WIPE)];
  const retry = steps[nameIndex(RETRY)];
  // Runs the real wipe script under the runner's shell flags: GitHub Actions
  // executes `run:` blocks with `-eo pipefail`, and that implicit errexit is
  // what kills a heal step ending on a nonzero status in production, so the
  // exec tests must reproduce it instead of hiding it behind bare `bash -c`.
  //
  // 日本語
  // ランナーのシェルフラグで本物の消去スクリプトを実行する: GitHub Actions は `run:` ブロックを
  // `-eo pipefail` で実行し、本番で非 0 で終わる回復ステップを
  // 止めるのはその暗黙の errexit なので、実行テストは素の `bash -c`
  // で隠さずにそれを再現しなければならない。
  const runWipe = (env, options = {}) =>
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', wipe.run], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      ...options,
    });

  it('makes the first checkout failure survivable and addressable', () => {
    // Without continue-on-error the job dies on the first failure and the
    // heal chain never runs; without the id the chain cannot gate on the
    // outcome at all.
    //
    // 日本語
    // continue-on-error が無いとジョブは最初の失敗で死に、回復チェーンは走らない。id が無いと、
    // チェーンは結果で分岐することすらできない。
    expect(first.id).toBe('checkout');
    expect(first['continue-on-error']).toBe(true);
    // Symmetric half of the invariant: a double checkout failure must stay
    // red so the job never proceeds into review without code.
    //
    // 日本語
    // 不変条件の対称な半分: チェックアウトの 2 回失敗は赤のままでなければならず、
    // コード無しでレビューに進むことは決してない。
    expect(retry['continue-on-error']).toBeUndefined();
    // The wipe step gets no continue-on-error either: its deliberate nonzero
    // exits are the `:?` abort on a dropped GITHUB_WORKSPACE and the
    // plain-directory refusal, both of which must fail the job loud rather
    // than degrade to a log annotation.
    //
    // 日本語
    // 消去ステップにも continue-on-error は付けない: あえて非 0 で終わるのは、GITHUB_WORKSPACE
    // が欠けたときの `:?` による中断と、
    // 普通のディレクトリでない場合の拒否であり、
    // どちらもログ注釈に縮退せず大きな音を立ててジョブを失敗させなければならない。
    expect(wipe['continue-on-error']).toBeUndefined();
  });

  it('wipes and retries exactly when the first checkout fails', () => {
    expect(wipe).toBeDefined();
    expect(retry).toBeDefined();
    const gate = "steps.checkout.outcome == 'failure'";
    expect(wipe.if).toBe(gate);
    expect(retry.if).toBe(gate);
    expect(nameIndex(FIRST)).toBeLessThan(nameIndex(WIPE));
    expect(nameIndex(WIPE)).toBeLessThan(nameIndex(RETRY));
  });

  it('retries with the identical checkout', () => {
    // A drift here silently changes what the review runs against — dropping
    // fetch-depth on the retry would hand the review a shallow clone. The
    // equality checks alone cannot catch a coordinated drift of BOTH steps,
    // so the first checkout is pinned to its required absolute values too.
    //
    // 日本語
    // ここがずれると、レビューの対象が黙って変わる — リトライで fetch-depth を落とすと、
    // レビューに浅いクローン（shallow clone）が渡される。
    // 等値チェックだけでは「両方の」ステップが揃ってずれるのを捕まえられないので、
    // 最初のチェックアウトも必要な絶対値に固定する。
    expect(retry.uses).toBe(first.uses);
    expect(retry.with).toEqual(first.with);
    expect(first.uses).toBe(
      'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10',
    );
    expect(first.with.ref).toBe(
      '${{ github.event.repository.default_branch }}',
    );
    expect(first.with['fetch-depth']).toBe(0);
  });

  it('wipes the whole workspace, hidden entries included', () => {
    // Executes the REAL wipe script against a disposable workspace: it must
    // remove the directory contents (not just .git — a hostile tree must not
    // trip the re-clone) and leave the directory itself behind for the
    // retry. Hidden entries are the regression case: a glob-shaped wipe
    // skips dotfiles and would leave exactly the .git this heal exists to
    // remove.
    //
    // 日本語
    // 使い捨てのワークスペースに対して本物の消去スクリプトを実行する:
    // ディレクトリの中身を削除し（.git だけではない —
    // 悪意あるツリーで再クローンがつまずいてはならない）、
    // リトライのためにディレクトリ自体は残さなければならない。隠しエントリが回帰ケース: glob
    // 形式の消去はドットファイルを飛ばし、
    // この回復が消すべき .git をまさに残してしまう。
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-heal-')));
    try {
      mkdirSync(join(dir, 'leftover-dir'));
      writeFileSync(join(dir, 'leftover'), 'x');
      mkdirSync(join(dir, '.git'));
      writeFileSync(join(dir, '.git', 'HEAD'), 'x');
      const out = runWipe({ GITHUB_WORKSPACE: dir });
      expect(existsSync(dir)).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
      // The clean wipe must stay silent about survivors: the warning is the
      // oncall signal for a poisoned workspace, and a guard-less script
      // emitting an empty-list survivor warning on EVERY heal dilutes
      // exactly that signal while shipping green.
      //
      // 日本語
      // きれいな消去では生き残りについて何も言ってはならない:
      // その警告は汚染されたワークスペースに対する当番（oncall）への信号であり、
      // ガードの無いスクリプトがすべての回復で空リストの生き残り警告を出すと、
      // 緑のまま出荷されつつまさにその信号を薄めてしまう。
      expect(out).toContain('wiped the workspace');
      expect(out).not.toContain('workspace wipe left survivors');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Fronts PATH with a `sudo` stub so the sudo leg behaves identically on
  // every lane: the real pool splits between members WITH passwordless sudo
  // (the leg runs as root) and members without it (the leg dies with "a
  // password is required"), so a test leaning on the real sudo silently
  // covers a different branch on each machine.
  //
  // 日本語
  // PATH の先頭に `sudo` スタブを置き、sudo の段がすべてのレーンで同じように振る舞うようにする:
  // 本物のプールには、パスワード無し sudo のあるメンバー
  // （root で実行される）と無いメンバー（「a password is required」で死ぬ）が混在するので、本物の
  // sudo に頼るテストはマシンごとに違う分岐を黙ってカバーしてしまう。
  const stubSudo = (exitCode, markerPath) => {
    const bin = mkdtempSync(join(tmpdir(), 'checkout-heal-bin-'));
    const body = markerPath
      ? `#!/bin/sh\nprintf '%s\\n' "$@" >> '${markerPath}'\nexit ${exitCode}\n`
      : `#!/bin/sh\nexit ${exitCode}\n`;
    writeFileSync(join(bin, 'sudo'), body);
    chmodSync(join(bin, 'sudo'), 0o755);
    return bin;
  };

  // A workspace whose entries the owning user cannot unlink: find -exec rm
  // exits nonzero, so the user-mode wipe leg fails deterministically. Root
  // bypasses the 0o500 lock via CAP_DAC_OVERRIDE, so the tests built on it
  // skip where it keeps that capability, and win32 has no POSIX permission
  // bits to honor.
  //
  // 日本語
  // 所有ユーザーがエントリを unlink できないワークスペース: find -exec rm が非 0 で終わるので、
  // ユーザーモードの消去の段は決定的に失敗する。
  // root は CAP_DAC_OVERRIDE で 0o500 のロックを迂回するので、
  // その権限を保持する環境ではこれを使うテストはスキップする。win32 には守るべき POSIX
  // 権限ビットが無い。
  const lockFixture = () => {
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-lock-')),
    );
    const dir = join(parent, 'workspace');
    mkdirSync(dir);
    writeFileSync(join(dir, 'leftover'), 'x');
    chmodSync(dir, 0o500);
    return { parent, dir };
  };
  const unlock = ({ parent, dir }) => {
    chmodSync(dir, 0o755);
    rmSync(parent, { recursive: true, force: true });
  };

  it.skipIf(!arePermissionBitsEnforced())(
    'exits 0 and keeps survivors when BOTH wipe legs fail',
    () => {
      // The wipe step has no continue-on-error, so its own never-fail exit
      // contract is what keeps the heal chain alive: a permission-blocked
      // wipe must warn and exit 0 so the retry checkout still runs, with
      // the survivors left in place — the retry runs against them, and a
      // double checkout failure is what turns the job red. The stubbed sudo
      // makes the else branch reachable even on lanes with passwordless
      // sudo, and both else-branch signals must fire: the wipe-failed
      // warning, and the survivor warning naming them so oncall can tell
      // what poisoned the workspace.
      //
      // 日本語
      // 消去ステップに continue-on-error は無いので、
      // 回復チェーンを生かしているのはそれ自身の「決して失敗しない」終了の契約:
      // 権限で阻まれた消去は警告して exit 0 し、
      // リトライのチェックアウトが走るようにする。
      // 生き残ったものはそのまま残る（リトライはそれらに対して走り、2
      // 回目の失敗でジョブが赤になる）。
      // スタブの sudo により、パスワード無し sudo のあるレーンでも else 分岐に到達でき、else
      // 分岐の 2 つの信号が両方発生しなければならない:
      // 消去失敗の警告と、何がワークスペースを汚染したか当番が分かるよう生き残りを名指しする警告。
      const fixture = lockFixture();
      const bin = stubSudo(1);
      try {
        const out = runWipe({
          GITHUB_WORKSPACE: fixture.dir,
          PATH: `${bin}:${process.env.PATH}`,
        }); // must not throw （例外を投げてはならない）
        expect(readdirSync(fixture.dir)).toContain('leftover');
        expect(out).toContain('could not wipe the workspace');
        expect(out).toContain('workspace wipe left survivors');
        expect(out).toContain('leftover');
      } finally {
        unlock(fixture);
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'escalates to the sudo leg when the user-mode wipe fails',
    () => {
      // Deleting the `|| sudo -n find …` leg (or flipping it to `&&`) must
      // turn this red: the marker only appears when the sudo leg actually
      // runs, and its recorded argv must target the workspace — a refactor
      // drifting the leg's path shipped green before the argv was pinned.
      // The stub exits 0 without removing anything, so the then-branch is
      // pinned without depending on any real sudo.
      //
      // 日本語
      // `|| sudo -n find …` の段を削除（または `&&` に反転）すると、
      // ここが赤にならなければならない: マーカーは sudo の段が実際に走ったときだけ現れ、
      // 記録した argv はワークスペースを対象にしていなければならない（argv を固定する前は、
      // 段のパスがずれるリファクタリングが緑で出荷されていた）。
      // スタブは何も消さずに exit 0 するので、本物の sudo に依存せず then 分岐を固定できる。
      const fixture = lockFixture();
      const marker = join(fixture.parent, 'sudo-called');
      const bin = stubSudo(0, marker);
      try {
        runWipe({
          GITHUB_WORKSPACE: fixture.dir,
          PATH: `${bin}:${process.env.PATH}`,
        });
        expect(existsSync(marker)).toBe(true);
        // Exact argv entry, not substring: a drifted target like
        // "$WS/does-not-exist" still CONTAINS the workspace path.
        //
        // 日本語
        // 部分文字列ではなく argv のエントリ完全一致: "$WS/does-not-exist" のようにずれた対象も、
        // ワークスペースのパスを「含んで」はいるため。
        expect(readFileSync(marker, 'utf8').split('\n')).toContain(fixture.dir);
      } finally {
        unlock(fixture);
        rmSync(bin, { recursive: true, force: true });
      }
    },
  );

  it('refuses to wipe when GITHUB_WORKSPACE is unset or empty', () => {
    // The `:?` guard is what keeps this from ever running rm against a
    // surprise expansion; a dropped GITHUB_WORKSPACE must fail loudly.
    //
    // 日本語
    // `:?` ガードは、予期しない展開に対して rm が実行されることを防ぐもの。GITHUB_WORKSPACE
    // が欠けていたら大きな音を立てて失敗しなければならない。
    // 【補足】bash の `${VAR:?}` は VAR が空/未設定ならエラーで中断する。`rm -rf "$VAR/"` が `rm
    // -rf /` になる事故を防ぐ定番の書き方。
    expect(() =>
      runWipe({ GITHUB_WORKSPACE: '' }, { stdio: 'pipe' }),
    ).toThrow();
  });

  it('refuses a redirected workspace instead of silently wiping nothing', () => {
    // The `:?` guard validates the string, not the filesystem object: find
    // -P does not descend a symlinked start, so a workspace redirected
    // through a symlink would make the wipe log success and delete nothing
    // — then the secret-bearing review step runs through the redirection.
    // A legitimate workspace is always a runner-created plain directory, so
    // the refusal costs nothing; the link target must survive it untouched.
    //
    // 日本語
    // `:?` ガードは文字列を検証するのであって、ファイルシステムのオブジェクトではない: find -P は
    // symlink の開始点を辿らないので、
    // symlink で向き先を変えたワークスペースでは、消去は成功と記録して何も消さない —
    // その後シークレットを持つレビューステップが向き先を経由して動く。
    // 正当なワークスペースは常にランナーが作った普通のディレクトリなので拒否のコストは無い。
    // リンク先は無傷で残らなければならない。
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-link-')),
    );
    const target = join(parent, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'victim'), 'x');
    const ws = join(parent, 'workspace');
    symlinkSync(target, ws);
    try {
      expect(() =>
        runWipe({ GITHUB_WORKSPACE: ws }, { stdio: 'pipe' }),
      ).toThrow();
      expect(readdirSync(target)).toContain('victim');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a workspace redirected through an intermediate symlink', () => {
    // `[ -L ]` lstats only the final component and `[ -d ]` follows
    // intermediate links, so a workspace whose PARENT is a symlink passes
    // both — and find then deletes the redirect target's contents OUTSIDE
    // the runner workspace while logging a successful wipe. The guard must
    // validate the resolved path, not just the last component; the victim
    // under the redirect target must survive the refusal untouched.
    //
    // 日本語
    // `[ -L ]` は最後の要素だけを lstat し、`[ -d ]` は途中のリンクを辿るので、「親」が symlink
    // のワークスペースは両方を通過する。
    // すると find はランナーのワークスペース「外」の向き先の中身を削除し、成功した消去と記録する。
    // ガードは最後の要素だけでなく解決後のパスを検証しなければならない。
    // 向き先にある被害対象は拒否の後も無傷でなければならない。
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-midlink-')),
    );
    const target = join(parent, 'target');
    mkdirSync(target);
    mkdirSync(join(target, 'workspace'));
    writeFileSync(join(target, 'workspace', 'victim'), 'x');
    symlinkSync(target, join(parent, 'repo'));
    const ws = join(parent, 'repo', 'workspace');
    try {
      expect(() =>
        runWipe({ GITHUB_WORKSPACE: ws }, { stdio: 'pipe' }),
      ).toThrow();
      expect(readdirSync(join(target, 'workspace'))).toContain('victim');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a non-directory workspace instead of wiping nothing', () => {
    // The symlink tests short-circuit at the resolved-path check, leaving
    // the `[ ! -d ]` disjunct unpinned: a plain file at the workspace path
    // must hit the same loud refusal, because find on a non-directory
    // matches nothing and the step would log a successful wipe while
    // deleting nothing.
    //
    // 日本語
    // symlink のテストは解決パスのチェックで打ち切られるので、`[ ! -d ]`
    // の条件は固定されないままになる: ワークスペースのパスにある普通のファイルも
    // 同じ大きな拒否に当たらなければならない。ディレクトリでないものに find
    // を使うと何もマッチせず、何も消さずに消去成功と記録してしまうため。
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'checkout-heal-file-')),
    );
    const file = join(parent, 'workspace');
    writeFileSync(file, 'x');
    try {
      expect(() =>
        runWipe({ GITHUB_WORKSPACE: file }, { stdio: 'pipe' }),
      ).toThrow();
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses a nonexistent workspace instead of exiting 0 unwiped', () => {
    // A missing path takes the same `[ ! -d ]` disjunct as a plain file,
    // but a guard mutated to `[ -f ]` would still refuse the file while
    // letting the missing path through: both wipe legs then fail on the
    // absent start point and the step exits 0 into a retry that fails
    // again — the refusal must stay loud for this shape too.
    //
    // 日本語
    // 存在しないパスは普通のファイルと同じ `[ ! -d ]` の条件を通るが、ガードを `[ -f ]`
    // に変える変異はファイルを拒否しつつ存在しないパスを通してしまう:
    // すると両方の消去の段が開始点の不在で失敗し、ステップは exit 0 してまた失敗するリトライに進む
    // — この形でも拒否は大きな音を立てなければならない。
    const missing = join(
      realpathSync(tmpdir()),
      'checkout-heal-missing',
      'workspace',
    );
    expect(() =>
      runWipe({ GITHUB_WORKSPACE: missing }, { stdio: 'pipe' }),
    ).toThrow();
  });

  it('seals every override channel into the wipe step', () => {
    // With the allowlist gone, the runner-set GITHUB_WORKSPACE is the
    // wipe's only path input and the `find … -exec rm -rf` is unguarded,
    // so this premise carries the whole safety story. Sealed here are the
    // channels that DO propagate into the wipe step: declarative `env:`
    // entries at workflow, job, and wipe-step scope (step-local blocks on
    // earlier steps die with their step), matched by dangerous name class
    // because a named list can never enumerate the surface; `$GITHUB_PATH`
    // and `$GITHUB_ENV` writes in pre-wipe run blocks — bare and braced
    // spellings, plus the legacy `::set-env::` / `::add-path::` forms that
    // ACTIONS_ALLOW_UNSECURE_COMMANDS re-enables; the pre-wipe action set,
    // because a `uses:` step's runtime core.addPath / core.exportVariable
    // writes have no run text to scan; and the shell selection, because a
    // wipe-step `shell:` or a workflow/job `defaults:` wrapper re-targets
    // the step's environment at exec time. `export` in a run block dies at
    // the step boundary, and `$GITHUB_ENV` writes of runtime-context names
    // (e.g. GITHUB_WORKSPACE) are overwritten when the runner re-applies
    // its runtime environment at step setup, so neither is checked here.
    //
    // 日本語
    // 許可リストが無くなったので、ランナーが設定する GITHUB_WORKSPACE
    // が消去の唯一のパス入力であり、`find … -exec rm -rf` はガードされていない。
    // だからこの前提が安全性の話をすべて担う。ここで封じるのは消去ステップに「実際に伝わる」経路:
    // - ワークフロー・ジョブ・消去ステップのスコープにある宣言的な `env:`
    //   エントリ（前のステップのステップローカルなブロックはそのステップで消える）。
    //   名前のリストでは攻撃面を列挙しきれないので、危険な名前のクラスで照合する。
    // - 消去前の run ブロックでの `$GITHUB_PATH` と `$GITHUB_ENV`
    //   への書き込み（素と波括弧の両方の綴り、および ACTIONS_ALLOW_UNSECURE_COMMANDS が
    //   再有効化する旧形式 `::set-env::` / `::add-path::`）。
    // - 消去前のアクション一式（`uses:` ステップの実行時 core.addPath / core.exportVariable
    //   の書き込みには走査するテキストが無いため）。
    // - シェルの選択（消去ステップの `shell:` や、ワークフロー/ジョブの `defaults:`
    //   ラッパーが実行時にステップの環境を差し替えるため）。
    // run ブロック内の `export` はステップの境界で消え、実行時コンテキスト名（例:
    // GITHUB_WORKSPACE）への `$GITHUB_ENV` 書き込みは
    // ステップ準備時にランナーが実行時環境を再適用するときに上書きされるので、
    // どちらもここではチェックしない。
    const doc = parse(workflow);
    const dangerousEnv = (name) =>
      /^(GITHUB_WORKSPACE|PATH|BASH_ENV|CDPATH|ENV|SHELLOPTS|ACTIONS_ALLOW_UNSECURE_COMMANDS)$/.test(
        name,
      ) ||
      name.startsWith('LD_') ||
      name.startsWith('BASH_FUNC_');
    for (const scope of [doc.env, doc.jobs['review-pr'].env, wipe.env]) {
      expect(Object.keys(scope ?? {}).filter(dangerousEnv)).toEqual([]);
    }
    expect(wipe.shell).toBeUndefined();
    expect(doc.defaults?.run?.shell).toBeUndefined();
    expect(doc.jobs['review-pr'].defaults?.run?.shell).toBeUndefined();
    for (const step of steps.slice(0, nameIndex(WIPE))) {
      if (step.uses !== undefined) {
        expect(step.uses).toBe(
          'actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10',
        );
      }
      expect(step.run ?? '').not.toMatch(/\$\{?GITHUB_(ENV|PATH)\b/);
      expect(step.run ?? '').not.toMatch(/::(set-env|add-path)::/);
    }
  });
});

// 【補足】レビュージョブが死んだときのフォールバックコメント（失敗通知）の仕組みを検証する:
// ヘルスプローブ、ジョブ内ステップと別ジョブの両方からの投稿、
// マーカーと run URL による重複排除、既にレビューが投稿済みなら黙るガードなど。
describe('fallback comment resilience (PR #8894 incident class)', () => {
  // The health-probe fail-fast, the fallback-comment job, and the cross-job
  // marker dedup are the incident's three defenses; reverting any hunk must
  // fail here, since nothing outside this workflow references the marker.
  //
  // 日本語
  // ヘルスプローブの早期失敗（fail-fast）、フォールバックコメントのジョブ、
  // ジョブ間のマーカーによる重複排除が、このインシデントへの 3 つの防御。
  // このワークフロー外にマーカーを参照するものは無いので、
  // どの差分を戻してもここで失敗しなければならない。
  const doc = parse(workflow);
  const job = doc.jobs['fallback-comment'];
  const step = job.steps.find((s) => s.name === 'Post fallback comment');
  const inJobStep = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Post fallback comment on failure',
  );
  const health = doc.jobs['review-pr'].steps.find(
    (s) => s.name === 'Verify runner directory health',
  );
  const marker = doc.env?.FALLBACK_MARKER;

  it('defines the fallback marker once and every site references the env', () => {
    expect(marker).toBe('<!-- qwen-review-fallback -->');
    // Both comment bodies are built from the variable, and the dedup filter
    // interpolates it — a hardcoded copy surviving in any run block could be
    // renamed on one side only, silently breaking cross-job dedup.
    //
    // 日本語
    // 両方のコメント本文は変数から組み立てられ、重複排除のフィルターもそれを埋め込む — どこかの
    // run ブロックにハードコードのコピーが残ると、
    // 片側だけ名前が変わってジョブ間の重複排除が黙って壊れる。
    expect(inJobStep.run).toContain(`printf '%s\\n\\n%s' "$FALLBACK_MARKER"`);
    expect(step.run).toContain(`printf '%s\\n\\n%s' "$FALLBACK_MARKER"`);
    expect(step.run).toContain('contains(\\"$FALLBACK_MARKER\\")');
    for (const run of [inJobStep.run, step.run, health.run]) {
      expect(run).not.toContain('<!-- qwen-review-fallback -->');
    }
  });

  it('keeps every failure body linked to the run and marker-prepended', () => {
    // All four FAILURE_KIND bodies carry the workflow-logs link — dropping it
    // from a variant ships a dead-end comment on exactly that failure path.
    //
    // 日本語
    // 4 つの FAILURE_KIND の本文すべてにワークフローログへのリンクがある — どれか 1
    // つから落とすと、まさにその失敗経路で行き止まりのコメントを出荷することになる。
    expect(
      inJobStep.run.match(/See \[workflow logs\]\(\$\{RUN_URL\}\)\./g),
    ).toHaveLength(4);
    // Same invariant for the fallback job's THREE bodies (queue-expiry,
    // cancelled and failure): the cross-job dedup matches
    // `actions/runs/<id>)`, anchored on the markdown link's closing paren — a
    // body that rendered the URL differently would escape it.
    //
    // 日本語
    // フォールバックジョブの 3 つの本文（キュー期限切れ・キャンセル・失敗）にも同じ不変条件:
    // ジョブ間の重複排除は Markdown リンクの閉じ括弧を目印に
    // `actions/runs/<id>)` と照合する — URL を別の形で表示する本文は照合から漏れる。
    expect(
      step.run.match(/See \[workflow logs\]\(\$\{RUN_URL\}\)\./g),
    ).toHaveLength(3);
    expect(inJobStep.run).toContain(
      `body="$(printf '%s\\n\\n%s' "$FALLBACK_MARKER" "$body")"`,
    );
    // ...and it must precede the post: moving the printf below the comment
    // keeps every existence assertion green yet ships in-job fallbacks
    // without the marker, breaking the dedup that keys on it.
    //
    // 日本語
    // …そしてそれは投稿より前でなければならない: printf
    // をコメントの下に移しても存在のアサーションはすべて緑のままだが、
    // マーカー無しのジョブ内フォールバックが出荷され、それをキーにする重複排除が壊れる。
    expect(
      inJobStep.run.indexOf(
        `body="$(printf '%s\\n\\n%s' "$FALLBACK_MARKER" "$body")"`,
      ),
    ).toBeLessThan(inJobStep.run.indexOf('gh pr comment'));
  });

  it('wires the needs result the cancelled-body branch keys on (issue #10109)', () => {
    // The step's bash runs under `set -u`, so dropping this env wiring
    // fails the step loudly instead of silently reverting every cancelled
    // run to the false "pipeline failed" body.
    //
    // 日本語
    // ステップの bash は `set -u` で動くので、この env 配線を落とすと、
    // キャンセルされたすべての実行が誤った「pipeline failed」本文に黙って戻るのではなく、
    // ステップが大きな音を立てて失敗する。
    expect(step.env.REVIEW_PR_RESULT).toBe('${{ needs.review-pr.result }}');
    expect(step.run).toContain(
      'if [ "$REVIEW_PR_RESULT" = "cancelled" ]; then',
    );
  });

  it('scopes the dedup to the authenticated bot login, resolved dynamically', () => {
    // upsert-bot-comment.sh protocol: only comments by the authenticated
    // login are dedup targets, or a participant posting the marker suppresses
    // the fallback. Resolving the login dynamically (as upsert does) locks
    // the filter to the account CI_BOT_PAT posts as.
    //
    // 日本語
    // upsert-bot-comment.sh のプロトコル: 重複排除の対象は認証済みログインによるコメントだけ。
    // そうでないと、参加者がマーカーを投稿するだけでフォールバックを抑止できてしまう。
    // ログインを動的に解決する（upsert と同様）ことで、フィルターを CI_BOT_PAT
    // が投稿に使うアカウントに固定する。
    expect(step.run).toContain('bot_login="$(gh api user --jq \'.login\')"');
    expect(step.run).toContain('select(.author.login == \\"$bot_login\\")');
    // The agreement is load-bearing: the in-job comment must be posted by
    // the same account this lookup resolves via `gh api user`, or the
    // author-scoped filter never sees it and the fallback double-posts.
    //
    // 日本語
    // この一致は欠かせない: ジョブ内コメントは、この検索が `gh api user`
    // で解決するのと同じアカウントで投稿されなければならない。
    // さもないと作者スコープ付きのフィルターがそれを見つけられず、フォールバックが二重投稿する。
    expect(inJobStep.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
    expect(step.env.GH_TOKEN).toBe('${{ secrets.CI_BOT_PAT }}');
  });

  it('pins the run-URL shape the dedup anchors on', () => {
    // The dedup matches `actions/runs/<id>)` — anchored on the markdown
    // link's closing paren — so RUN_URL must END at the run id; a suffix
    // (an /attempts/N deep-link, plausibly) escapes the match and every
    // re-run of a dead review silently double-posts. Both steps must also
    // render the same shape, or the in-job comment's URL never matches the
    // fallback job's pattern.
    //
    // 日本語
    // 重複排除は Markdown リンクの閉じ括弧を目印に `actions/runs/<id>)` と照合するので、RUN_URL は
    // run id で「終わら」なければならない。
    // 接尾辞（たとえば /attempts/N のディープリンク）があると照合から漏れ、
    // 死んだレビューを再実行するたびに黙って二重投稿する。
    // また両ステップは同じ形で表示しなければならない。そうでないとジョブ内コメントの URL
    // がフォールバックジョブのパターンに一致しない。
    expect(step.env.RUN_URL).toMatch(
      /\/actions\/runs\/\$\{\{ github\.run_id \}\}$/,
    );
    expect(inJobStep.env.RUN_URL).toBe(step.env.RUN_URL);
  });

  it('opens the gate on any upstream failure but never on skip or resolve', () => {
    // Every job whose failure marks review-pr 'skipped' is enumerated: the
    // incident's trigger can kill the chain's self-hosted jobs first
    // (authorize / review-config / delay-automatic-review), and a transient
    // API failure can kill the hosted one (precheck-pr).
    //
    // 日本語
    // 失敗すると review-pr を 'skipped' にするジョブはすべて列挙する:
    // インシデントの引き金はチェーンのセルフホストジョブ（authorize / review-config /
    // delay-automatic-review）を先に殺すことがあり、一時的な API
    // 障害はホスト型のもの（precheck-pr）を殺すことがある。
    expect(job.needs).toEqual([
      'precheck-pr',
      'review-config',
      'authorize',
      'delay-automatic-review',
      'review-pr',
    ]);
    // Failure-keyed, not != 'success': resolve dispatch runs skip review-pr
    // BY DESIGN and would otherwise mint false-alarm fallbacks.
    //
    // 日本語
    // != 'success' ではなく failure をキーにする: resolve の dispatch 実行は設計上 review-pr
    // をスキップするので、そうしないと誤報のフォールバックを生む。
    expect(job.if).toContain("needs.review-pr.result == 'failure'");
    // A review-pr that dies to its own job-level timeout is auto-cancelled
    // (result 'cancelled', failure() false), which would open neither this
    // gate nor the in-job step — but `always()` keeps this job alive through
    // a RUN-level cancel, so a bare 'cancelled' clause posts a false "did
    // not complete" from a concurrency-superseded run while its same-head
    // twin is still reviewing (PR #9131, run 32558544379 — same head, so
    // the in-step head-moved guard cannot catch it). The two cancels differ
    // in `needs`: a timeout cancels review-pr ALONE, a run-level cancel
    // sweeps the upstream chain too. Pin the full compound clause — the
    // grouping included — so reverting either upstream conjunct fails here.
    //
    // 日本語
    // 自身のジョブレベルのタイムアウトで死んだ review-pr は自動キャンセルされ（結果 'cancelled'、
    // failure() は false）、このゲートもジョブ内ステップも開かない。
    // しかし `always()` によりこのジョブは「実行（run）レベル」のキャンセルでも生き残るので、素の
    // 'cancelled' 条件だと、同じ head の双子がまだレビュー中なのに、
    // concurrency で置き換えられた実行から誤った「did not complete」を投稿してしまう（PR #9131、
    // run 32558544379 — 同じ head なので、ステップ内の head 移動ガードでは捕まえられない）。
    // 2 つのキャンセルは `needs` で違いが出る: タイムアウトは review-pr「だけ」をキャンセルし、
    // 実行レベルのキャンセルは上流のチェーンも巻き込む。
    // グループ化も含めて複合条件全体を固定し、
    // 上流の連言のどちらを戻してもここで失敗するようにする。
    expect(job.if).toContain(
      "(needs.review-pr.result == 'cancelled' &&\n" +
        "  needs.authorize.result != 'cancelled' &&\n" +
        "  needs.delay-automatic-review.result != 'cancelled') ||",
    );
    // ...and that clause must be the ONLY place the gate tests review-pr
    // for 'cancelled': a merge-conflict resolution keeping both sides
    // re-adds a bare `== 'cancelled'` disjunct beside the intact compound
    // clause — in any rendering (bare, parenthesized, respaced) — and the
    // gate opens on every cancelled review-pr again while the pin above
    // stays green. Counting occurrences catches every rendering.
    //
    // 日本語
    // …そしてその条件が、ゲートが review-pr を 'cancelled' と比較する「唯一の」
    // 場所でなければならない: マージコンフリクトの解消で両側を残すと、
    // 無傷の複合条件の横に素の `== 'cancelled'` 条件が（素・括弧付き・空白違いのどの表記でも）
    // 再び加わり、上の pin が緑のまま、
    // キャンセルされたすべての review-pr でゲートが再び開いてしまう。
    // 出現回数を数えればどの表記でも捕まえられる。
    expect(
      job.if.match(/needs\.review-pr\.result == 'cancelled'/g),
    ).toHaveLength(1);
    expect(job.if).toContain("needs.authorize.result == 'failure'");
    expect(job.if).toContain("needs.review-config.result == 'failure'");
    expect(job.if).toContain(
      "needs.delay-automatic-review.result == 'failure'",
    );
    expect(job.if).toContain("needs.precheck-pr.result == 'failure'");
    expect(job.if).not.toContain("!= 'success'");
    expect(job.if).toContain("github.repository == 'QwenLM/qwen-code'");
    // On pull_request_target and issue_comment events review_mode is null,
    // so collapsing this disjunction would skip the job exactly where dead
    // review runs happen.
    //
    // 日本語
    // pull_request_target と issue_comment のイベントでは review_mode が null なので、この OR
    // 条件をまとめてしまうと、まさに死んだレビュー実行が起きる場面でジョブがスキップされる。
    expect(job.if).toContain("(github.event_name != 'workflow_dispatch' ||");
    expect(job.if).toContain("github.event.inputs.review_mode == 'comment'");
    // The job exists to survive whatever killed the review job; routing it
    // onto the self-hosted ECS pool would die the same death.
    //
    // 日本語
    // このジョブはレビュージョブを殺した何かを生き延びるために存在する。セルフホストの ECS
    // プールに回すと同じ死に方をしてしまう。
    expect(job['runs-on']).toBe('ubuntu-latest');
  });

  it('never opens the gate on a /resolve run, dispatch- or comment-driven', () => {
    // /resolve is a first-class issue_comment command too: authorize runs on
    // `@qwen-code /resolve` comments, and github.event.inputs is empty on
    // issue_comment, so the dispatch exclusion alone misdiagnoses a failed
    // resolve run as a dead review and recommends the wrong command.
    //
    // 日本語
    // /resolve も一級の issue_comment コマンド: authorize は `@qwen-code /resolve`
    // コメントでも走り、issue_comment では github.event.inputs が空なので、
    // dispatch の除外だけだと、失敗した resolve の実行を死んだレビューと誤診断し、
    // 間違ったコマンドを勧めてしまう。
    expect(job.if).toContain("github.event.inputs.command != 'resolve'");
    expect(job.if).toContain(
      "!(github.event_name == 'issue_comment' &&\n" +
        " startsWith(github.event.comment.body, '@qwen-code /resolve')) &&",
    );
  });

  it('probes the runner root three levels up and _diag when present', () => {
    const run = health.run;
    // The workspace sits at <runner-root>/_work/<owner>/<repo>; two levels
    // resolves to _work and never probes the directory whose _diag/pages
    // corruption killed the PR #8894 run.
    //
    // 日本語
    // ワークスペースは <runner-root>/_work/<owner>/<repo> にある。2 階層上だと _work に解決され、
    // PR #8894 の実行を殺した _diag/pages の破損があるディレクトリを決して調べない。
    expect(run).toContain('GITHUB_WORKSPACE/../../..');
    expect(run).not.toMatch(/GITHUB_WORKSPACE\/\.\.\/\.\."/);
    expect(run).toContain('"$HOME"');
    expect(run).toContain('"${RUNNER_TEMP:?}"');
    expect(run).toContain('"$RUNNER_ROOT/_diag"');
    // Polarity: _diag is probed only when it EXISTS — an inverted guard
    // probes a nonexistent directory and fails fast on a healthy runner.
    //
    // 日本語
    // 極性: _diag は「存在する」ときだけ調べる — 反転したガードは存在しないディレクトリを調べ、
    // 健全なランナーで早期失敗してしまう。
    expect(run).toContain('if [ -d "$RUNNER_ROOT/_diag" ]; then');
    expect(run).toContain('status=1');
    expect(run.trim()).toMatch(/exit "\$status"$/);
  });

  // The repair path names its canary with GNU `mktemp -u` (print-only):
  // BSD mktemp's `-u` still tries to create the file, so in the unwritable
  // directory the repair case breaks it exits nonzero with an empty name
  // and the post-repair touch can never succeed. The health probe only
  // runs on Linux runners (the review pool is Linux-only, same as the
  // realpath case above), so the defect cannot exist in production; probe
  // the host, not the platform — a BSD host with GNU coreutils fronting
  // PATH keeps the coverage.
  //
  // 日本語
  // 修復経路は GNU の `mktemp -u`（名前を出力するだけ）でカナリアに名前を付ける: BSD の mktemp の
  // `-u` はそれでもファイルを作ろうとするので、
  // 修復ケースが書き込み不可にしたディレクトリでは空の名前で非 0 終了し、修復後の touch
  // が成功し得ない。
  // ヘルスプローブは Linux ランナーでしか走らない（レビュープールは Linux のみ、上の realpath
  // ケースと同じ）ので、本番ではこの欠陥は起こり得ない。
  // プラットフォームではなくホストを調べる — PATH 先頭に GNU coreutils がある BSD
  // ホストならカバレッジを保てる。
  const hasGnuMktemp =
    spawnSync(
      'mktemp',
      ['-u', join(tmpdir(), 'qwen-no-such-dir', '.probe-XXXXXX')],
      { stdio: 'ignore' },
    ).status === 0;

  // Executed shape for the health probe: run the step's REAL bash against
  // a fake runner tree with a stub sudo, so the repair-vs-fail-fast
  // decision is exercised, not just textually pinned.
  //
  // 日本語
  // ヘルスプローブの実行版: ステップの本物の bash を、偽のランナーツリーとスタブ sudo
  // に対して実行し、「修復か早期失敗か」の判断をテキストの固定だけでなく実際に動かして検証する。
  function runHealthProbe({
    breakDir = '',
    sudoMode = 'repair',
    diag = true,
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'health-probe-'));
    const home = join(root, 'home');
    const temp = join(root, 'temp');
    const runnerRoot = join(root, 'runner');
    const workspace = join(runnerRoot, '_work', 'owner', 'repo');
    const broken = breakDir
      ? {
          home,
          temp,
          root: runnerRoot,
          diag: join(runnerRoot, '_diag'),
        }[breakDir]
      : '';
    try {
      mkdirSync(home);
      mkdirSync(temp);
      mkdirSync(workspace, { recursive: true });
      if (diag) mkdirSync(join(runnerRoot, '_diag'));
      if (broken) chmodSync(broken, 0o555);
      const bin = join(root, 'bin');
      mkdirSync(bin);
      const sudo = join(bin, 'sudo');
      writeFileSync(
        sudo,
        [
          '#!/bin/bash',
          '[ "${SUDO_MODE:-repair}" = repair ] || exit 1',
          'for last in "$@"; do :; done',
          '[ "$2" = chmod ] && chmod u+rwx "$last"',
          'exit 0',
        ].join('\n') + '\n',
      );
      chmodSync(sudo, 0o755);
      let status = 0;
      let stdout = '';
      try {
        stdout = execFileSync('bash', ['-c', health.run], {
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            SUDO_MODE: sudoMode,
            HOME: home,
            RUNNER_TEMP: temp,
            GITHUB_WORKSPACE: workspace,
          },
        });
      } catch (e) {
        status = e.status ?? 1;
        stdout = `${e.stdout ?? ''}`;
      }
      return { status, stdout };
    } finally {
      if (broken && existsSync(broken)) chmodSync(broken, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('passes a healthy runner without repair noise', () => {
    const r = runHealthProbe();
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('::warning::');
    expect(r.stdout).not.toContain('repaired');
  });

  // Both cases make a directory unwritable, which only binds where
  // permission bits do: not for root with its DAC capabilities.
  //
  // 日本語
  // どちらのケースもディレクトリを書き込み不可にするので、権限ビットが効く環境でしか意味が無い:
  // DAC 権限を持つ root では効かない。
  it.skipIf(!hasGnuMktemp || !arePermissionBitsEnforced())(
    'repairs a single unwritable directory instead of failing fast',
    () => {
      // Mutant control: a status=1 right after the first failed touch would
      // abort this repairable runner (exit 1) — a false fail-fast.
      //
      // 日本語
      // 変異の対照: 最初の touch 失敗直後に status=1 とすると、修復可能なこのランナーを中断（exit
      // 1）してしまう — 誤った早期失敗。
      const r = runHealthProbe({ breakDir: 'home' });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('repaired write access');
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'fails fast when repair is impossible',
    () => {
      // Mutant control: dropping the post-repair re-probe would report this
      // unusable directory as repaired (exit 0) and die at FinalizeJob — the
      // exact PR #8894 death the probe exists to prevent.
      //
      // 日本語
      // 変異の対照: 修復後の再プローブを外すと、使えないこのディレクトリを修復済み（exit 0）
      // と報告し、FinalizeJob で死ぬ — プローブが防ぐべき PR #8894 の死に方そのもの。
      const r = runHealthProbe({ breakDir: 'home', sudoMode: 'fail' });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('still unusable after repair');
      expect(r.stdout).toContain(
        'failing fast instead of dying at job finalize',
      );
    },
  );

  it('does not probe _diag when it does not exist', () => {
    // Polarity: an inverted `[ -d ]` guard probes the missing directory,
    // cannot create its probe file, and fails fast on a healthy runner.
    //
    // 日本語
    // 極性: 反転した `[ -d ]` ガードは存在しないディレクトリを調べ、プローブファイルを作れず、
    // 健全なランナーで早期失敗する。
    const r = runHealthProbe({ diag: false });
    expect(r.status).toBe(0);
  });

  // The stub answers the guard's reviews and run-view lookups by running the
  // caller's own `--jq` filter — that filter IS the thing under test — so
  // these cases need jq on PATH. Windows runners have none, and a stub that
  // silently produced nothing there would report the guard as broken rather
  // than untested. Probed once, skipped honestly.
  //
  // 日本語
  // スタブはガードの reviews と run-view の検索に、呼び出し側自身の `--jq`
  // フィルターを実行して答える — そのフィルターこそがテスト対象 — ので、
  // これらのケースには PATH 上の jq が必要。Windows ランナーには無く、
  // そこで黙って何も出さないスタブはガードを「未テスト」ではなく「壊れている」と報告してしまう。
  // 1 回だけ調べ、正直にスキップする。
  const hasJq = (() => {
    try {
      execFileSync('jq', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  // Executed shape: run the step's REAL bash with a stub gh that logs every
  // call. The stub pre-applies the dedup filter's semantics to the fixture
  // (the filter's author scope is pinned by the text test above).
  //
  // 日本語
  // 実行版: ステップの本物の bash を、すべての呼び出しを記録するスタブ gh で実行する。
  // スタブは重複排除フィルターの意味をあらかじめフィクスチャに適用する
  // （フィルターの作者スコープは上のテキストテストで固定済み）。
  function runFallbackStep(
    scenario,
    {
      eventName = 'issue_comment',
      comments = '',
      runHead = '',
      prHead = '',
      useInJobStep = false,
      reviews = '[]',
      runCreated = '',
      runStartedAttempt = '',
      reviewPrResult = 'failure',
      jobs = '',
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'fallback-comment-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const calls = join(dir, 'calls');
      const summary = join(dir, 'summary');
      const posted = join(dir, 'posted');
      const commentsFile = join(dir, 'comments');
      writeFileSync(calls, '');
      writeFileSync(summary, '');
      writeFileSync(posted, '');
      writeFileSync(commentsFile, comments);
      const stub = (name, body) => {
        const p = join(bin, name);
        writeFileSync(p, body);
        chmodSync(p, 0o755);
      };
      stub('sleep', '#!/bin/bash\nexit 0\n');
      stub(
        'gh',
        [
          '#!/bin/bash',
          'echo "gh $*" >> "$CALLS"',
          'cmd="$1"; sub="${2:-}"',
          // Hoisted: both the run-view and the reviews branches run the
          // caller's own --jq, so the extraction cannot live inside one of them.
          //
          // 日本語
          // 外に出してある: run-view と reviews の両分岐が呼び出し側自身の --jq を実行するので、
          // 抽出をどちらか一方の中に置けない。
          'filter=""; prev=""',
          'for a in "$@"; do if [ "$prev" = "--jq" ]; then filter="$a"; fi; prev="$a"; done',
          'if [ "$cmd" = "api" ] && [ "$sub" = "user" ]; then',
          '  [ "${SCENARIO:-}" = "lookup_fail" ] && exit 1',
          '  echo "qwen-code-review-bot"; exit 0',
          'fi',
          // The never-started guard asks this run's job list whether review-pr
          // ever got a runner. It runs the step's REAL --jq filter over the
          // fixture, like the reviews branch below. Leaving JOBS_JSON unset
          // keeps every pre-existing case on the unreadable-list path
          // ("unknown"), where posting wins — the same posture they had before
          // this branch existed.
          //
          // 日本語
          // 「一度も開始しなかった」ガードは、review-pr
          // にランナーが割り当てられたかをこの実行のジョブ一覧に問い合わせる。下の reviews
          // 分岐と同様に、
          // ステップの本物の --jq フィルターをフィクスチャに対して実行する。JOBS_JSON
          // を未設定のままにすると、既存のケースはすべて
          // 読めない一覧の経路（"unknown"）になり、投稿が優先される —
          // この分岐ができる前と同じ姿勢。
          'case "$*" in',
          '  *"/actions/runs/12345/jobs"*)',
          '    [ -n "${JOBS_JSON:-}" ] || exit 1',
          '    printf "%s" "$JOBS_JSON" | jq -r "$filter"; exit 0 ;;',
          'esac',
          'if [ "$cmd" = "run" ] && [ "$sub" = "view" ]; then',
          '  case "$*" in',
          '    *createdAt*|*startedAt*)',
          '      [ "${SCENARIO:-}" = "runstart_fail" ] && exit 1',
          // Real --jq over an object carrying BOTH fields, exactly as the
          // reviews stub does: a `case` on "$*" answers a combined
          // `--json createdAt,startedAt --jq .startedAt` from whichever
          // substring branch comes first, so the discriminator between the
          // two anchors would silently stop discriminating.
          //
          // 日本語
          // reviews スタブと同じく、両方のフィールドを持つオブジェクトに対して本物の --jq
          // を実行する: "$*" に対する `case` だと、
          // `--json createdAt,startedAt --jq .startedAt` の組み合わせに、
          // 先に来た部分文字列の分岐で答えてしまい、2 つの基準の判別が黙って機能しなくなる。
          '      printf \'{"createdAt":"%s","startedAt":"%s"}\' "${RUN_CREATED:-}" "${RUN_STARTED_ATTEMPT:-}" | jq -r "$filter"; exit 0 ;;',
          '  esac',
          '  [ "${SCENARIO:-}" = "runview_fail" ] && exit 1',
          '  echo "${RUN_HEAD:-}"; exit 0',
          'fi',
          // The reviews lookup runs the step's REAL --jq filter over the
          // fixture: the guard under test IS that filter (author scope and
          // submission time — no head clause, which `attributes by TIME, not
          // by head` pins), so a stub that pre-applied it would pin nothing.
          //
          // 日本語
          // reviews の検索はステップの本物の --jq フィルターをフィクスチャに対して実行する:
          // テスト対象のガードはそのフィルター自身
          // （作者スコープと投稿時刻。head の条件は無く、それは `attributes by TIME, not by head`
          // が固定している）なので、あらかじめ適用するスタブでは何も固定できない。
          'if [ "$cmd" = "api" ] && [ "${sub#repos/}" != "$sub" ]; then',
          '  [ "${SCENARIO:-}" = "reviews_fail" ] && exit 1',
          '  printf "%s" "$REVIEWS_JSON" | jq -r "$filter"; exit 0',
          'fi',
          'if [ "$cmd" = "pr" ] && [ "$sub" = "view" ]; then',
          '  case "$*" in',
          '    *comments*)',
          '      case "${SCENARIO:-}" in lookup_fail | comments_lookup_fail) exit 1 ;; esac',
          '      cat "$COMMENTS_FILE"; exit 0 ;;',
          '    *state,headRefOid*)',
          '      [ "${SCENARIO:-}" = "state_fail" ] && exit 1',
          '      state=OPEN; [ "${SCENARIO:-}" = "pr_closed" ] && state=MERGED',
          '      printf "%s\\t%s\\n" "$state" "${PR_HEAD:-}"; exit 0 ;;',
          // Live again: the fallback job reverted to a state-only query when
          // the guard stopped keying on the head, so this branch has a caller
          // once more (the in-job step keeps the combined shape above).
          //
          // 日本語
          // 再び使われるようになった: ガードが head をキーにしなくなったとき、
          // フォールバックジョブは state のみのクエリに戻ったので、この分岐には再び呼び出し元がある
          // （ジョブ内ステップは上の組み合わせの形のまま）。
          '    *state*)',
          '      [ "${SCENARIO:-}" = "state_fail" ] && exit 1',
          '      [ "${SCENARIO:-}" = "pr_closed" ] && echo "MERGED" || echo "OPEN"; exit 0 ;;',
          '    *headRefOid*)',
          '      [ "${SCENARIO:-}" = "prview_fail" ] && exit 1',
          '      echo "${PR_HEAD:-}"; exit 0 ;;',
          '  esac',
          'fi',
          'if [ "$cmd" = "pr" ] && [ "$sub" = "comment" ]; then',
          '  prev=""; body=""',
          '  for a in "$@"; do [ "$prev" = "--body" ] && body="$a"; prev="$a"; done',
          '  printf \'%s\' "$body" > "$POSTED"',
          '  exit 0',
          'fi',
          'exit 1',
        ].join('\n') + '\n',
      );
      let status = 0;
      let stdout = '';
      try {
        stdout = execFileSync(
          'bash',
          [
            '-c',
            // The runner substitutes `${{ vars.* }}` before bash ever sees the
            // script; feeding the raw expression to bash is a `bad substitution`
            // that skips the assignment and leaves the variable unset — the
            // timeout body then compares against an empty string. Substituting
            // here is what makes "the step's real bash" true.
            //
            // 日本語
            // ランナーは bash がスクリプトを見る前に `${{ vars.* }}` を置換する。生の式を bash
            // に渡すと `bad substitution` になって代入がスキップされ、
            // 変数は未設定のまま — するとタイムアウトの本文が空文字と比較してしまう。
            // ここで置換することで「ステップの本物の bash」が文字どおり成り立つ。
            (useInJobStep ? inJobStep.run : step.run).replace(
              /\$\{\{ vars\.QWEN_REVIEW_MAX_TIMEOUT_MINUTES \}\}/g,
              '180',
            ),
          ],
          {
            encoding: 'utf8',
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              SCENARIO: scenario,
              GITHUB_REPOSITORY: 'QwenLM/qwen-code',
              GITHUB_RUN_ID: '12345',
              GITHUB_EVENT_NAME: eventName,
              GITHUB_STEP_SUMMARY: summary,
              PR_NUMBER: '42',
              RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/12345',
              EXPECTED_HEAD_SHA: '',
              FAILURE_KIND: '',
              FAILURE_REASON:
                'Run review failed. See workflow logs for details.',
              TIMEOUT_MINUTES: '60',
              FALLBACK_MARKER: marker,
              RUN_HEAD: runHead,
              PR_HEAD: prHead,
              CALLS: calls,
              COMMENTS_FILE: commentsFile,
              POSTED: posted,
              REVIEWS_JSON: reviews,
              RUN_CREATED: runCreated,
              RUN_STARTED_ATTEMPT: runStartedAttempt,
              REVIEW_PR_RESULT: reviewPrResult,
              JOBS_JSON: jobs,
            },
          },
        );
      } catch (e) {
        status = e.status ?? 1;
        stdout = `${e.stdout ?? ''}`;
      }
      return {
        status,
        stdout,
        calls: readFileSync(calls, 'utf8'),
        summary: readFileSync(summary, 'utf8'),
        posted: readFileSync(posted, 'utf8'),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('posts the marker-headed retry comment when no fallback exists', () => {
    const r = runFallbackStep('default');
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('actions/runs/12345');
  });

  it('posts the cancellation body, not the failure one, for a cancelled review-pr', () => {
    // Issue #10109: a cancelled review-pr reaches the gate two ways — its
    // own job-level timeout, and a run/job cancel landing after the
    // upstream chain finished (run 32875478404) — and for neither is
    // "pipeline failed / retried automatically" true. Silence would regress
    // the timeout flavor, so the cancelled case gets its own body.
    //
    // 日本語
    // Issue #10109: キャンセルされた review-pr がゲートに届く経路は 2 つ —
    // 自身のジョブレベルのタイムアウトと、上流チェーン完了後に届く実行/ジョブのキャンセル
    // （run 32875478404）。どちらに対しても「pipeline failed / retried automatically」
    // は正しくない。黙るとタイムアウトの場合が退行するので、キャンセルには専用の本文を用意する。
    const cancelled = runFallbackStep('default', {
      reviewPrResult: 'cancelled',
    });
    expect(cancelled.status).toBe(0);
    expect(cancelled.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(cancelled.posted).toContain('cancelled');
    // The claims the issue calls out must not ride a cancellation...
    // issue が指摘した主張がキャンセル時に載ってはならない…
    expect(cancelled.posted).not.toContain('did not complete successfully');
    expect(cancelled.posted).not.toContain('The review pipeline failed');
    expect(cancelled.posted).not.toContain(
      'A transient error is retried automatically',
    );
    // ...while the `)`-anchored run URL the cross-job dedup matches and the
    // retry instruction (the job-timeout flavor's reader needs it) stay.
    //
    // 日本語
    // …一方、ジョブ間の重複排除が照合する `)` 終わりの run URL と、
    // リトライの案内（ジョブタイムアウトの場合の読者に必要）は残す。
    expect(cancelled.posted).toContain('actions/runs/12345)');
    expect(cancelled.posted).toContain('@qwen-code /review');
    // The failure path keeps the original body.
    // 失敗の経路は元の本文のまま。
    const failed = runFallbackStep('default', { reviewPrResult: 'failure' });
    expect(failed.posted).toContain('did not complete successfully');
  });

  it.skipIf(!hasJq)(
    'posts a cause-neutral body when no runner ever started review-pr',
    () => {
      // The review pool is closed for 12 of every 24 hours, so a review-pr job
      // queued into the dark window can expire without a runner ever picking it
      // up: no runner_name and no steps. Nothing ran, so the failure body's
      // "did not complete successfully / retried automatically" claims would
      // both be false. Silence is not the alternative to a false claim, though:
      // ack-review-request has already told a hand-requesting maintainer the
      // result is posted here and that a command-triggered review is not listed
      // under this PR's checks, and a head nobody pushes again never queues
      // another run. So the branch posts a body that is true instead, under the
      // same marker-plus-run-URL shape the dedupe anchors on.
      //
      // 日本語
      // レビュープールは 24 時間のうち 12 時間閉じているので、閉じている時間帯にキューに入った
      // review-pr ジョブは、ランナーに拾われないまま期限切れになり得る:
      // runner_name も steps も無い。何も走っていないので、失敗本文の「did not complete
      // successfully / retried automatically」はどちらも誤りになる。
      // しかし誤った主張の代わりに黙るのも違う: ack-review-request は手動で依頼したメンテナーに、
      // 結果はここに投稿され、コマンド起動のレビューはこの PR のチェックに
      // 表示されないと既に伝えている。そして誰も再 push しない head では、
      // 次の実行がキューに入ることもない。
      // そこでこの分岐は、重複排除が目印にするのと同じ「マーカー + run URL」の形で、
      // 正しい本文を投稿する。
      const jobs = JSON.stringify({
        total_count: 2,
        jobs: [
          {
            name: 'precheck-pr',
            runner_name: 'ubuntu-latest',
            steps: [{ name: 'Checkout' }],
          },
          { name: 'review-pr', runner_name: '', status: 'queued', steps: [] },
        ],
      });
      for (const reviewPrResult of ['failure', 'cancelled']) {
        const r = runFallbackStep('never_started', {
          reviewPrResult,
          jobs,
        });
        expect(r.status).toBe(0);
        expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
        expect(r.posted).toContain('never started');
        expect(r.posted).not.toContain('24-hour queue limit');
        expect(r.posted).toContain('cannot determine the cause');
        expect(r.summary).not.toContain('queue expired');
        expect(r.posted).toContain('actions/runs/12345)');
        expect(r.posted).toContain('@qwen-code /review');
        expect(r.posted).not.toContain('did not complete successfully');
        expect(r.posted).not.toContain('retried automatically');
        expect(r.summary).toContain('never started by a runner');
      }
    },
  );

  it.skipIf(!hasJq)('still posts when review-pr did run on a runner', () => {
    // The control for the body above: the same job list with a runner recorded
    // must keep the failure body. Without it the never-started branch could
    // widen (an `and` relaxed to an `or`, the runner_name clause dropped) and
    // relabel every genuine failure as a queue expiry, telling the author to
    // re-request a review that actually ran and failed.
    //
    // 日本語
    // 上の本文の対照:
    // 同じジョブ一覧でランナーが記録されている場合は失敗本文を保たなければならない。
    // これが無いと「開始しなかった」分岐が広がり
    // （`and` が `or` に緩む、runner_name 条件が落ちる）、
    // 本物の失敗をすべてキュー期限切れと表示し直し、
    // 実際に走って失敗したレビューの再依頼を作者に勧めてしまう。
    const r = runFallbackStep('ran', {
      reviewPrResult: 'failure',
      jobs: JSON.stringify({
        total_count: 1,
        jobs: [
          {
            name: 'review-pr',
            runner_name: 'ecs-qwen-hk1-3',
            steps: [{ name: 'Run review' }],
          },
        ],
      }),
    });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('did not complete successfully');
  });

  it.skipIf(!hasJq)(
    'still posts when a runner was assigned before any step was recorded',
    () => {
      // The guard's two clauses only disagree on this mixed state: a runner
      // accepted review-pr and the job was lost before it recorded a step
      // (worker killed, host deregistered mid-assignment). Both clauses must
      // hold for "nothing ran" — widening the `and` to an `or`, or dropping
      // the runner_name clause, reads this row as never-started and relabels
      // a genuine failure as a queue expiry — the body assertion below is
      // what forbids it.
      //
      // 日本語
      // ガードの 2 つの条件が食い違うのはこの混在状態だけ: ランナーが review-pr を受け付けたが、
      // ステップを記録する前にジョブが失われた
      // （ワーカーが kill された、割り当て中にホストが登録解除された）。「何も走らなかった」
      // には両方の条件が必要 — `and` を `or` に広げたり runner_name 条件を落としたりすると、
      // この行を「開始しなかった」と読み、本物の失敗をキュー期限切れと表示し直す。
      // それを禁じるのが下の本文のアサーション。
      const r = runFallbackStep('ran_no_steps', {
        reviewPrResult: 'failure',
        jobs: JSON.stringify({
          total_count: 1,
          jobs: [
            { name: 'review-pr', runner_name: 'ecs-qwen-hk1-3', steps: [] },
          ],
        }),
      });
      expect(r.status).toBe(0);
      expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
      expect(r.posted).toContain('did not complete successfully');
      expect(r.posted).not.toContain('never started');
    },
  );

  it.skipIf(!hasJq)(
    'still posts when the listing carries no review-pr job',
    () => {
      // The listing is read with `?per_page=100` and no pagination, so a
      // listing that drops review-pr (or a run large enough to push it off the
      // first page) leaves the filter with an empty list. An empty list is
      // "unknown", not "nothing ran": the step cannot prove the job never
      // started, and the comment has to post.
      //
      // 日本語
      // 一覧は `?per_page=100` でページングなしに読むので、review-pr
      // を落とした一覧（または最初のページから押し出すほど大きな実行）だと、
      // フィルターには空リストが残る。
      // 空リストは「何も走らなかった」ではなく「不明」:
      // ステップはジョブが開始しなかったことを証明できず、コメントを投稿しなければならない。
      const r = runFallbackStep('no_review_pr_job', {
        reviewPrResult: 'failure',
        jobs: JSON.stringify({
          total_count: 1,
          jobs: [
            {
              name: 'precheck-pr',
              runner_name: 'ubuntu-latest',
              steps: [{ name: 'Checkout' }],
            },
          ],
        }),
      });
      expect(r.status).toBe(0);
      expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
      // Dropping the filter's `length == 0` arm makes jq's `all` vacuously
      // true on an empty list, and this row then claims a review never
      // started when the step simply could not see it.
      //
      // 日本語
      // フィルターの `length == 0` の分岐を落とすと、jq の `all` は空リストで自明に真になり、
      // ステップが単に見えなかっただけなのに、この行はレビューが開始しなかったと主張してしまう。
      expect(r.posted).toContain('did not complete successfully');
      expect(r.posted).not.toContain('never started');
    },
  );

  it('posts when the job list cannot be read', () => {
    // No fixture, so the listing fails and the step cannot prove the job
    // never started. An unreadable list must not be read as "nothing ran".
    //
    // 日本語
    // フィクスチャが無いので一覧の取得は失敗し、
    // ステップはジョブが開始しなかったことを証明できない。読めない一覧を「何も走らなかった」
    // と読んではならない。
    const r = runFallbackStep('jobs_unreadable', {
      reviewPrResult: 'failure',
    });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    // The guard's read site is `= "true"`, not `!= "false"`: the third state
    // has to fall through to the generic body, not into the queue-expiry one.
    //
    // 日本語
    // ガードの読み取り箇所は `!= "false"` ではなく `= "true"`: 3 番目の状態は、
    // キュー期限切れの本文ではなく一般的な本文に落ちなければならない。
    expect(r.posted).toContain('did not complete successfully');
    expect(r.posted).not.toContain('never started');
  });

  it('dedupes on the marker plus this run URL', () => {
    // Mirrors a prior fallback comment's rendered shape: the run URL is a
    // markdown link, so the run id is always immediately followed by ')'.
    //
    // 日本語
    // 以前のフォールバックコメントの表示形を模す: run URL は Markdown リンクなので、run id
    // の直後には必ず ')' が来る。
    const r = runFallbackStep('already', {
      comments: `${marker}\n\nSee [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/12345).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('already exists');
  });

  it("still posts when only another run's fallback exists", () => {
    // Run ids grow digits over time, so a later run's id (123450) contains
    // this run's (12345) as a substring — the match must stay anchored to
    // this run's URL or a distinct run's death is silently suppressed.
    //
    // 日本語
    // run id は時間とともに桁が増えるので、後の実行の id（123450）はこの実行の id（12345）
    // を部分文字列として含む — 照合はこの実行の URL に固定しておかないと、
    // 別の実行の死が黙って抑止されてしまう。
    const r = runFallbackStep('other_run', {
      comments: `${marker}\n\nSee [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/123450).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  it('fails closed when the dedup lookup keeps failing', () => {
    // A failed listing must never be treated as an empty result — posting
    // on it is how a transient 5xx mints a permanent duplicate.
    //
    // 日本語
    // 一覧の取得失敗を空の結果として扱ってはならない — その場合に投稿することが、一時的な 5xx
    // から永続的な重複を生む原因になる。
    const r = runFallbackStep('lookup_fail');
    expect(r.status).toBe(1);
    expect(r.posted).toBe('');
    expect(r.stdout).toContain('::error::');
    expect((r.calls.match(/^gh api user --jq/gm) ?? []).length).toBe(3);
  });

  it('fails closed when only the comments listing keeps failing', () => {
    // gh api user succeeds here, so only the loop's post-failure resets
    // keep bot_login empty; deleting them posts on a failed listing — the
    // permanent duplicate the step's comment forbids.
    //
    // 日本語
    // ここでは gh api user は成功するので、bot_login を空に保つのはループの失敗後リセットだけ。
    // それを削除すると一覧取得失敗時に投稿してしまう
    // — ステップのコメントが禁じる永続的な重複。
    const r = runFallbackStep('comments_lookup_fail');
    expect(r.status).toBe(1);
    expect(r.posted).toBe('');
    expect(r.stdout).toContain('::error::');
  });

  it('fails closed when the PR state check itself fails', () => {
    const r = runFallbackStep('state_fail');
    expect(r.status).toBe(1);
    expect(r.posted).toBe('');
    expect(r.stdout).toContain('::error::');
  });

  it('skips a non-OPEN PR with exit 0', () => {
    const r = runFallbackStep('pr_closed');
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('MERGED');
  });

  it('skips a stale run whose head moved on pull_request_target', () => {
    const r = runFallbackStep('moved', {
      eventName: 'pull_request_target',
      runHead: 'oldsha',
      prHead: 'newsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    // The skip happens before the dedup lookup is even attempted.
    // スキップは重複排除の検索を試みる前に起こる。
    expect(r.calls).not.toContain('--json comments');
  });

  it('still posts on comment/review runs where the head is not comparable', () => {
    // Comment and review runs report main's tip as headSha, so a naive
    // comparison would suppress the fallback on the very path the job
    // exists for; posting wins over silence there.
    //
    // 日本語
    // コメントとレビューの実行は main の先端を headSha として報告するので、素朴な比較だと、
    // このジョブが存在する理由そのものの経路でフォールバックを抑止してしまう。
    // そこでは黙るより投稿を優先する。
    const r = runFallbackStep('moved_comment', {
      eventName: 'issue_comment',
      runHead: 'oldsha',
      prHead: 'newsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
    // Pinned on the head lookup itself, not on `gh run view` as a whole:
    // the already-posted guard below asks the same command for this run's
    // createdAt on every event, and a blanket "no run view" assertion would
    // read that as a head comparison it never makes.
    //
    // 日本語
    // `gh run view` 全体ではなく head の検索そのものに固定する: 下の「投稿済み」
    // ガードは同じコマンドでこの実行の createdAt をすべてのイベントで尋ねるので、
    // 一律に「run view 無し」と検証すると、それを実際には行っていない head 比較と読み違えてしまう。
    expect(r.calls).not.toContain('headSha');
    expect(r.calls).not.toContain('--json headRefOid');
  });

  it('degrades to POSTING when the head comparison lookups fail', () => {
    const r = runFallbackStep('runview_fail', {
      eventName: 'pull_request_target',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  it('still posts on pull_request_target when only the run-head lookup fails', () => {
    // A transient gh-run-view failure while gh-pr-view succeeds must not
    // suppress the fallback: comparison unavailable means posting wins.
    //
    // 日本語
    // gh pr view は成功し gh run view だけが一時的に失敗しても、
    // フォールバックを抑止してはならない: 比較できないなら投稿を優先する。
    const r = runFallbackStep('runview_fail', {
      eventName: 'pull_request_target',
      prHead: 'newsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  it('still posts on pull_request_target when only the PR-head lookup fails', () => {
    const r = runFallbackStep('prview_fail', {
      eventName: 'pull_request_target',
      runHead: 'oldsha',
    });
    expect(r.status).toBe(0);
    expect(r.posted).not.toBe('');
  });

  // A run can fail AFTER posting its review — the CLI exiting silently, a
  // cleanup step dying — and both fallback bodies then announce a review
  // sitting right above them as one that could not be posted, retry
  // instruction attached. Measured on PR #9342: review posted 11:56:34Z,
  // review-pr failed 12:00:53Z, the comment landed 12:01:00Z asking for a
  // fresh ~3-hour review; the autofix takeover loop reads the same feed a
  // human does. The guard is a FILTER (author scope and submission
  // time), so these run the step's real bash over review fixtures.
  // The run was CREATED at 09:08:38Z; a re-run of its failed job later moved
  // run-level startedAt to 11:30:00Z. Attempt 1's review sits between them —
  // the shape that separates the two anchors.
  //
  // 日本語
  // 実行はレビューを投稿した「後」に失敗することがある — CLI が黙って終了する、
  // 後片付けステップが死ぬなど。そのとき両方のフォールバック本文は、
  // すぐ上にあるレビューを「投稿できなかった」と告知し、リトライの案内まで付けてしまう。PR #9342
  // で測定: レビュー投稿 11:56:34Z、review-pr 失敗 12:00:53Z、
  // コメントが 12:01:00Z に届き、新たに約 3 時間のレビューを求めた。autofix
  // の引き継ぎループも人間と同じフィードを読む。
  // ガードはフィルター（作者スコープと投稿時刻）なので、これらはステップの本物の bash
  // をレビューのフィクスチャに対して実行する。
  // 実行は 09:08:38Z に「作成」され、失敗ジョブの再実行で実行レベルの startedAt は後に 11:30:00Z
  // に移った。試行 1 のレビューはその間にある —
  // 2 つの基準（createdAt と startedAt）を区別する形。
  const RUN_CREATED = '2026-08-18T09:08:38Z';
  const RUN_RESTARTED = '2026-08-18T11:30:00Z';
  const AFTER = '2026-08-18T11:56:34Z';
  const MID_RERUN = '2026-08-18T10:00:00Z';
  const BEFORE = '2026-08-17T10:00:00Z';
  const reviewFixture = (login, commit, submitted, body = null) =>
    JSON.stringify([
      {
        id: 1,
        user: { login },
        commit_id: commit,
        submitted_at: submitted,
        body,
      },
    ]);

  // The bot account posts more than this pipeline's reviews:
  // finalize-release.yml approves release PRs under the same CI_BOT_PAT,
  // qwen-triage-finalize.yml posts a deferred APPROVE under
  // QWEN_CODE_BOT_TOKEN || CI_BOT_PAT, and the triage skill posts its own
  // commit-pinned APPROVE through the reviews API. In-window approvals like
  // these must not buy the silence that only THIS pipeline's own review
  // earns.
  //
  // 日本語
  // ボットのアカウントはこのパイプラインのレビュー以外も投稿する: finalize-release.yml は同じ
  // CI_BOT_PAT でリリース PR を承認し、
  // qwen-triage-finalize.yml は QWEN_CODE_BOT_TOKEN || CI_BOT_PAT で遅延 APPROVE を投稿し、triage
  // スキルはコミット固定の APPROVE を reviews API で投稿する。
  // このような時間枠内の承認で、「このパイプライン自身のレビュー」
  // だけが得られる沈黙を買えてはならない。
  const FOREIGN_APPROVAL_BODIES = [
    'Automated second approval for the release version bump.',
    'LGTM, looks ready to ship — CI landed green after the review. ✅',
    'LGTM, looks ready to ship. ✅',
  ];

  // What the guard recognizes a review THIS pipeline composed by: every
  // composed body carries the "via Qwen Code /review" attribution footer or
  // the invisible qwen-review-ledger marker — at least one, never neither —
  // and no foreign approval carries either. Matching on that evidence is how
  // the guard stays closed to a producer set no exclusion list can finish.
  //
  // 日本語
  // ガードが「このパイプラインが組み立てた」レビューと認識する根拠: 組み立てた本文はすべて「via
  // Qwen Code /review」の帰属フッターか、
  // 見えない qwen-review-ledger マーカーを持つ（少なくとも一方、両方無いことは無い）。
  // そして外部の承認はどちらも持たない。
  // この証拠で照合することで、
  // 除外リストでは列挙しきれない投稿者集合に対してもガードが閉じたままでいられる。
  const REVIEW_FOOTER = '_— qwen3.8-max via Qwen Code /review (v0.21.14)_';
  const REVIEW_LEDGER = '<!-- qwen-review-ledger {"v":1,"round":2} -->';
  const COMPOSED_REVIEW_BODIES = [
    // Attribution on: the footer and the ledger marker both ride the body.
    // 帰属表示あり: フッターと ledger マーカーの両方が本文に載る。
    `No issues found. LGTM! ✅\n\n${REVIEW_FOOTER}\n\n${REVIEW_LEDGER}`,
    // Attribution off: no footer, but the ledger marker still rides.
    // 帰属表示なし: フッターは無いが、ledger マーカーは載る。
    `No issues found. LGTM! ✅\n\n${REVIEW_LEDGER}`,
    // Pre-ledger bundles posted the footer alone.
    // ledger 導入前のバンドルはフッターだけを投稿していた。
    `No issues found. LGTM! ✅\n\n${REVIEW_FOOTER}`,
  ];

  for (const useInJobStep of [false, true]) {
    const site = useInJobStep ? 'in-job step' : 'fallback job';

    it.skipIf(!hasJq)(
      `${site} stays silent when THIS run already posted its review`,
      () => {
        // Every shape compose-review can post must buy the silence: the
        // guard attributes by the markers a composed body carries, so each
        // marker alone — and both together — has to match.
        //
        // 日本語
        // compose-review が投稿し得るすべての形で沈黙を買えなければならない:
        // ガードは組み立てた本文が持つマーカーで帰属を判断するので、
        // 各マーカー単独でも、両方一緒でもマッチしなければならない。
        for (const body of COMPOSED_REVIEW_BODIES) {
          const r = runFallbackStep('default', {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews: reviewFixture(
              'qwen-code-review-bot',
              'HEADSHA1',
              AFTER,
              body,
            ),
          });
          expect(r.status, body).toBe(0);
          expect(r.posted, body).toBe('');
          expect(r.summary, body).toContain(
            'a bot review of this PR was submitted',
          );
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} still posts when no review can be attributed to this run`,
      () => {
        // Each clause alone must keep the fallback speaking, or a stale or
        // foreign review buys silence on a genuinely dead pipeline: an earlier
        // run's review (outside the window), another account's, an unsubmitted
        // (PENDING) one, and none at all. The head is deliberately not a clause
        // — see the attribute-by-TIME test below.
        //
        // 日本語
        // 各条件は単独でもフォールバックを喋らせ続けなければならない。そうでないと、古い or
        // 外部のレビューが本当に死んだパイプラインで沈黙を買ってしまう:
        // 以前の実行のレビュー（時間枠外）、別アカウントのもの、未提出（PENDING）のもの、
        // そして何も無い場合。
        // head はあえて条件にしていない — 下の attribute-by-TIME のテストを参照。
        const cases = {
          stale: reviewFixture(
            'qwen-code-review-bot',
            'HEADSHA1',
            BEFORE,
            COMPOSED_REVIEW_BODIES[0],
          ),
          foreign: reviewFixture(
            'someone-else',
            'HEADSHA1',
            AFTER,
            COMPOSED_REVIEW_BODIES[0],
          ),
          pending: reviewFixture(
            'qwen-code-review-bot',
            'HEADSHA1',
            null,
            COMPOSED_REVIEW_BODIES[0],
          ),
          none: '[]',
        };
        for (const [name, reviews] of Object.entries(cases)) {
          const r = runFallbackStep('default', {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews,
          });
          expect(r.posted, name).not.toBe('');
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} still posts when the only in-window reviews are foreign approvals`,
      () => {
        // The guard's author + window clauses match ANY review the account
        // posts, and the account also approves release PRs (finalize-release
        // .yml), posts deferred triage approvals (qwen-triage-finalize.yml),
        // and approves through the triage skill's reviews-API call. None of
        // these bodies carries a composed-review marker, so none may silence
        // the fallback while THIS pipeline's review is absent — the LGTM
        // would mask a dead run.
        //
        // 日本語
        // ガードの作者 + 時間枠の条件は、そのアカウントが投稿する「どの」レビューにもマッチする。
        // そしてそのアカウントはリリース PR の承認（finalize-release.yml）、
        // 遅延 triage 承認（qwen-triage-finalize.yml）、triage スキルの reviews API
        // 呼び出しによる承認も行う。
        // これらの本文はどれも組み立てたレビューのマーカーを持たないので、
        // このパイプラインのレビューが無いときにフォールバックを黙らせてはならない — LGTM
        // が死んだ実行を覆い隠してしまう。
        for (const body of FOREIGN_APPROVAL_BODIES) {
          const r = runFallbackStep('default', {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews: reviewFixture(
              'qwen-code-review-bot',
              'HEADSHA1',
              AFTER,
              body,
            ),
          });
          expect(r.posted, body).not.toBe('');
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} survives a job re-run: attempt 1's review still silences it`,
      () => {
        // Re-running a failed job keeps the run id but moves run-level
        // startedAt to the re-executed attempt (measured: runs 32219268680 and
        // 32218596441 report startedAt ~28 and ~9 minutes after createdAt).
        // Anchored there, attempt 1's review reads as older than "this run",
        // and a re-run that fails before posting contradicts it — the very
        // shape this guard exists to stop. The stub answers createdAt and
        // startedAt with DIFFERENT values, so this fails if the guard reads
        // the wrong field.
        //
        // 日本語
        // 失敗ジョブを再実行すると run id は変わらないが、実行レベルの startedAt
        // は再実行の試行に移る（測定: run 32219268680 と 32218596441 は、
        // createdAt の約 28 分後と約 9 分後の startedAt を報告）。そこを基準にすると、試行 1
        // のレビューは「この実行」より古く見え、
        // 投稿前に失敗した再実行がそれと矛盾する — まさにこのガードが止めるべき形。スタブは
        // createdAt と startedAt に「異なる」値で答えるので、
        // ガードが間違ったフィールドを読めばこれは失敗する。
        const r = runFallbackStep('default', {
          useInJobStep,
          prHead: 'HEADSHA1',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture(
            'qwen-code-review-bot',
            'HEADSHA1',
            MID_RERUN,
            COMPOSED_REVIEW_BODIES[0],
          ),
        });
        expect(r.status).toBe(0);
        expect(r.posted).toBe('');
        expect(r.summary).toContain('a bot review of this PR was submitted');
      },
    );

    it.skipIf(!hasJq)(
      `${site} says so in the log when the guard cannot run`,
      () => {
        // A lookup that DIED degrades to the false comment this change
        // removes, and silence there leaves an oncall unable to tell it from
        // "no review matched". Both unavailable paths announce themselves.
        //
        // 日本語
        // 「死んだ」検索は、この変更が取り除く誤ったコメントに縮退する。そこで黙ると、
        // 当番は「どのレビューもマッチしなかった」と区別できない。
        // どちらの取得不可経路も自ら告知する。
        for (const scenario of ['runstart_fail', 'reviews_fail']) {
          const r = runFallbackStep(scenario, {
            useInJobStep,
            prHead: 'HEADSHA1',
            runCreated: RUN_CREATED,
            runStartedAttempt: RUN_RESTARTED,
            reviews: reviewFixture('qwen-code-review-bot', 'HEADSHA1', AFTER),
          });
          expect(r.posted, scenario).not.toBe('');
          expect(r.stdout, scenario).toContain(
            '::warning::already-posted guard',
          );
          expect(r.summary, scenario).toContain(
            'Already-posted guard unavailable',
          );
        }
      },
    );

    it.skipIf(!hasJq)(
      `${site} posts when this run's creation time is unavailable`,
      () => {
        // Without a start time there is no proof the review landed during THIS
        // run, and posting wins over silence — the same call the head-moved
        // guard makes when its comparison is unavailable.
        //
        // 日本語
        // 開始時刻が無ければ、レビューが「この実行中」に届いた証拠が無く、黙るより投稿を優先する —
        // head 移動ガードが比較できないときと同じ判断。
        const r = runFallbackStep('runstart_fail', {
          useInJobStep,
          prHead: 'HEADSHA1',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture('qwen-code-review-bot', 'HEADSHA1', AFTER),
        });
        expect(r.posted).not.toBe('');
      },
    );

    it.skipIf(!hasJq)(
      `${site} posts when the reviews lookup itself fails`,
      () => {
        // Same direction as every other lookup this step makes for a SKIP
        // decision: a failed listing is never read as "a review exists".
        //
        // 日本語
        // このステップが「スキップ」判断のために行う他のすべての検索と同じ方向:
        // 一覧の取得失敗を「レビューが存在する」とは決して読まない。
        const r = runFallbackStep('reviews_fail', {
          useInJobStep,
          prHead: 'HEADSHA1',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture('qwen-code-review-bot', 'HEADSHA1', AFTER),
        });
        expect(r.posted).not.toBe('');
      },
    );
  }

  it.skipIf(!hasJq)(
    "attributes by TIME, not by head — a moved head cannot hide this run's review",
    () => {
      // The head is not a stable attribute of a run: a push moves the PR's head
      // between the post and this step, and a re-run recomputes the reviewed
      // head from a later attempt. Two revisions of this guard keyed on it and
      // both re-opened the #9342 contradiction through one of those doors. What
      // the guard proves now is narrower and stable — a bot review of this PR
      // submitted while this run was alive — so a review on ANY head inside the
      // window silences the comment.
      //
      // 日本語
      // head は実行の安定した属性ではない: 投稿とこのステップの間に push で PR の head が動くし、
      // 再実行は後の試行からレビューした head を再計算する。
      // このガードの 2 つの過去版は head をキーにし、どちらもそのどちらかの扉から #9342
      // の矛盾を再び開いた。
      // 今ガードが証明するのはより狭く安定したこと — この実行が生きている間に投稿された、この PR
      // へのボットのレビュー — なので、時間枠内であれば「どの」head
      // へのレビューでもコメントは黙る。
      for (const useInJobStep of [false, true]) {
        const r = runFallbackStep('default', {
          useInJobStep,
          prHead: 'NEWSHA',
          runCreated: RUN_CREATED,
          runStartedAttempt: RUN_RESTARTED,
          reviews: reviewFixture(
            'qwen-code-review-bot',
            'OLDSHA',
            AFTER,
            COMPOSED_REVIEW_BODIES[0],
          ),
        });
        expect(r.status, String(useInJobStep)).toBe(0);
        expect(r.posted, String(useInJobStep)).toBe('');
        expect(r.summary, String(useInJobStep)).toContain(
          'a bot review of this PR was submitted after this run was created',
        );
      }
    },
  );

  it('carries no cross-job head wiring to drift', () => {
    // An earlier revision published review-pr's reviewed head as a job output
    // and read it here. The guard no longer keys on the head at all, so the
    // wiring is gone rather than left as an untested chain whose silent
    // breakage would restore the fresh-head comparison.
    //
    // 日本語
    // 以前の版は review-pr のレビューした head をジョブ出力として公開し、ここで読んでいた。
    // ガードはもう head を一切キーにしないので、
    // 配線は「黙って壊れると新しい head の比較が復活する未テストのチェーン」として残すのではなく、
    // 取り除いた。
    expect(doc.jobs['review-pr'].outputs).toBeUndefined();
    expect(step.env.REVIEWED_HEAD_SHA).toBeUndefined();
    expect(step.run).not.toContain('REVIEWED_HEAD_SHA');
    expect(inJobStep.run).not.toContain('commit_id ==');
    expect(step.run).not.toContain('commit_id ==');
  });

  it('in-job step dedupes on a fallback comment this run already has', () => {
    // Re-runs of failed jobs keep the run id: when a prior attempt died
    // before its in-job step, the fallback-comment job already posted for
    // this run, so the in-job step must not add a second comment.
    //
    // 日本語
    // 失敗ジョブの再実行は run id を保つ: 前の試行がジョブ内ステップより前に死んだ場合、
    // フォールバックコメントジョブがこの実行について既に投稿しているので、
    // ジョブ内ステップは 2 つ目のコメントを追加してはならない。
    const r = runFallbackStep('already', {
      useInJobStep: true,
      comments: `${marker}\n\nSee [workflow logs](https://github.com/QwenLM/qwen-code/actions/runs/12345).`,
    });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('already exists');
  });

  it('in-job step still posts when no fallback comment exists', () => {
    const r = runFallbackStep('default', { useInJobStep: true });
    expect(r.status).toBe(0);
    expect(r.posted.startsWith(`${marker}\n\n`)).toBe(true);
    expect(r.posted).toContain('actions/runs/12345');
  });

  it('in-job step defers to the fallback job when its dedup lookup fails', () => {
    const r = runFallbackStep('lookup_fail', { useInJobStep: true });
    expect(r.status).toBe(0);
    expect(r.posted).toBe('');
    expect(r.summary).toContain('deferring to the fallback-comment job');
  });
});

// 【補足】supersede/salvage（#10110）: 自動レビュー中に新しい push が来たとき、
// ウォッチャーが「続行して投稿（KEEP）」か「新しい実行に譲る（CEDE）」かを判断する仕組みの検証。
// エージェントが書き込めるファイルやコマンドを悪用した偽造（FIFO、偽の date/gh、
// 仕込みディレクトリ等）への耐性も多数検証する。
describe('review supersede salvage (#10110)', () => {
  // cancel-in-progress no longer fires on synchronize (that pin lives in the
  // resolve suite next to the wrapper-guard replays); the supersede decision
  // moved into the in-flight run. These tests pin the three moving parts:
  // the watcher that decides KEEP vs CEDE, the retry loop's early exits, and
  // the posting path for a salvaged run.
  //
  // 日本語
  // cancel-in-progress は synchronize ではもう発動しない（その pin は resolve スイートの
  // wrapper-guard replay の隣にある）。supersede の判断は実行中の run の中に移った。
  // これらのテストは 3 つの可動部分を固定する: KEEP（続行）か CEDE（譲る）かを決めるウォッチャー、
  // リトライループの早期終了、救済（salvage）された実行の投稿経路。
  // 【補足】レビュー中に PR に新しい push があった場合、古い head のレビューを続ける（KEEP）か、
  // 止めて新しい実行に譲る（CEDE）かを判断する仕組み。
  const doc = parse(workflow);
  const run = runReviewStep();

  it('arms the watcher only for automatic lifecycle reviews', () => {
    // Explicit runs (/review, review_requested, dispatch) were never
    // synchronize-cancellable; killing a review a human just asked for over
    // a push would be a regression, so the watcher must stay AUTO-gated.
    //
    // 日本語
    // 明示的な実行（/review、review_requested、dispatch）は synchronize
    // でキャンセルされることはなかった。人間が頼んだばかりのレビューを push で殺すのは退行なので、
    // ウォッチャーは AUTO（自動レビュー）のときだけ有効でなければならない。
    expect(run).toContain('supersede_watcher()');
    expect(run).toContain('if [ "${AUTO_REVIEW:-false}" = "true" ]; then');
    expect(run).toContain('supersede_watcher &');
    // The revert cede's kill-record dir is minted at arming and NEVER
    // exported — an exported path would be agent-derivable like every
    // SALVAGE_DIR signal (R4-1).
    //
    // 日本語
    // revert 時の譲渡で使う kill 記録ディレクトリは起動時に作られ、決して export されない — export
    // されたパスは、すべての SALVAGE_DIR のシグナルと同様にエージェントが導出できてしまう（R4-1）。
    expect(run).toContain(
      'SUPERSEDE_KILL_DIR="$("${QWEN_CI_REAL_MKTEMP:-mktemp}" -d',
    );
    expect(run).not.toContain('export SUPERSEDE_KILL_DIR');
    // Defined and armed before the retry loop starts.
    // リトライループが始まる前に定義され、起動される。
    expect(run.indexOf('supersede_watcher()')).toBeLessThan(
      run.indexOf('attempt=1'),
    );
  });

  it('discovers the kill dir with the prefix the workflow mints', () => {
    // The kill dir is never exported, so the replayed agent can only reach
    // it by DISCOVERING it: the forge stub lists RUNNER_TEMP for the prefix
    // production mints. Rename either literal alone and the glob matches
    // nothing — the forged record never lands, and the refusal replay below
    // still passes without exercising the refusal. Pin the stub glob to the
    // prefix derived from the workflow text so that one-sided edit is red.
    //
    // 日本語
    // kill ディレクトリは export されないので、replay のエージェントはそれを「探し出す」
    // ことでしか到達できない: 偽造スタブは本番が作るプレフィックスで RUNNER_TEMP を列挙する。
    // どちらかのリテラルだけ名前を変えると glob は何にもマッチせず、偽造記録は置かれず、下の拒否の
    // replay は拒否を通らないまま合格してしまう。
    // スタブの glob をワークフロー本文から導出したプレフィックスに固定し、
    // 片側だけの編集を赤にする。
    expect(supersedeKillDirPrefix).not.toBe('');
    expect(forgedKillDirGlob).toBe(
      `"\${RUNNER_TEMP}"/${supersedeKillDirPrefix}.*`,
    );
  });

  it('never arms the watcher in a replay even if the environment exports AUTO_REVIEW', () => {
    // runScenario spreads the parent environment and the extraction window
    // contains the arming: without the false pin, an inherited
    // AUTO_REVIEW=true arms a watcher with no REPO for its gh poll,
    // spinning against the instant-exit sleep stub and holding the stdout
    // pipe open — the replay dies on runScenario's 30s bound instead of
    // finishing. The pin must outrank extraEnv too, so inject explicitly.
    //
    // 日本語
    // runScenario は親の環境を spread し、抽出範囲には起動処理が含まれる: false の pin が無いと、
    // 継承した AUTO_REVIEW=true が gh ポーリング用の REPO の無いウォッチャーを起動し、
    // 即終了する sleep スタブ相手に空回りしつつ stdout パイプを開いたままにする — replay
    // は終わらずに runScenario の 30 秒上限で死ぬ。
    // pin は extraEnv よりも優先しなければならないので、明示的に注入する。
    const r = runScenario('success', { extraEnv: { AUTO_REVIEW: 'true' } });
    expect(r.timedOut).toBe(false);
    expect(r.line).toBe('OK outcome=success');
  });

  it('checks supersede and salvage-cede before classifying the attempt outcome', () => {
    // A watcher kill surfaces as a non-zero qwen status; classified first it
    // would read as fatal (job red, fallback machinery engaged) or retryable
    // (a from-scratch re-review of a superseded head). The supersede check
    // also runs at the TOP of the loop: a cede landing during the retry
    // backoff (pkill matched nothing — qwen not running) must stop the next
    // attempt before it re-reviews the dead head.
    //
    // 日本語
    // ウォッチャーによる kill は qwen の非 0 ステータスとして現れる。先に分類すると、
    // 致命的（ジョブが赤、フォールバック機構が作動）か、
    // リトライ可能（置き換えられた head を最初から再レビュー）と読まれてしまう。supersede
    // のチェックはループの「先頭」でも走る:
    // リトライのバックオフ中に譲渡が起きた場合（pkill は何にもマッチしない — qwen が動いていない）
    // 、次の試行が死んだ head を再レビューする前に止めなければならない。
    const check =
      'if [ "${AUTO_REVIEW:-false}" = "true" ] && [ -f "${SUPERSEDE_FILE:-}" ] && live_head_moved; then';
    const guardedCheck =
      'if [ "$OUTCOME" != "success" ] && [ "${AUTO_REVIEW:-false}" = "true" ] && [ -f "${SUPERSEDE_FILE:-}" ] && live_head_moved; then';
    const call = run.indexOf('run_review_once "$attempt_timeout" "$PROMPT"');
    const preAttempt = run.indexOf(check);
    const supersede = run.indexOf(guardedCheck, call);
    const cede = run.indexOf(
      'if [ "${AUTO_REVIEW:-false}" = "true" ] && [ "$OUTCOME" != "success" ] && [ -f "${QWEN_CI_REVIEW_SALVAGE_OK_FILE:-}" ] && live_head_moved; then',
    );
    const success = run.indexOf('if [ "$OUTCOME" = "success" ]; then');
    expect(call).toBeGreaterThan(-1);
    expect(preAttempt).toBeGreaterThan(-1);
    expect(preAttempt).toBeLessThan(call);
    expect(supersede).toBeGreaterThan(call);
    expect(cede).toBeGreaterThan(supersede);
    expect(success).toBeGreaterThan(cede);
  });

  it('shares one cede implementation across both supersede sites', () => {
    // The halve-budget-floor incident: two verbatim copies diverged through
    // a one-sided edit. Pin the pair structurally — one definition, two
    // call sites — so a one-sided signal edit cannot survive the replays.
    //
    // 日本語
    // halve-budget-floor のインシデント: 2 つの逐語コピーが片側だけの編集でずれた。
    // ペアを構造的に固定する — 定義 1 つ、呼び出し 2 か所 — ことで、片側だけのシグナル編集が
    // replay を生き延びられないようにする。
    expect((run.match(/cede_superseded\(\) \{/g) ?? []).length).toBe(1);
    expect((run.match(/cede_superseded/g) ?? []).length).toBe(5);
  });

  it('decides KEEP vs CEDE with the extracted salvage_eligible', () => {
    const fn = run.match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0];
    expect(fn).toBeTruthy();
    const eligible = (elapsed, budget, composeSeen, pct) => {
      try {
        execFileSync(
          'bash',
          [
            '-c',
            `set -euo pipefail\n${fn}\nsalvage_eligible ${elapsed} ${budget} ${composeSeen} ${pct}`,
          ],
          { encoding: 'utf8' },
        );
        return true;
      } catch {
        return false;
      }
    };
    // Compose done keeps past the 25% elapsed floor — a real compose is
    // the review's final step and clears it easily...
    //
    // 日本語
    // compose 完了なら経過 25% の下限を超えていれば KEEP — 本物の compose
    // はレビューの最終ステップなので、下限を余裕で超える…
    expect(eligible(5400, 21600, 'true', 50)).toBe(true);
    // ...but the artifact path is agent-derivable, so a first-minute
    // plant must not short-circuit KEEP: below the floor the compose
    // branch falls through to the pct test (R18-3).
    //
    // 日本語
    // …しかし成果物のパスはエージェントが導出できるので、開始 1 分目の仕込みで KEEP
    // に短絡してはならない: 下限未満では compose 分岐は pct（割合）判定に落ちる（R18-3）。
    expect(eligible(5399, 21600, 'true', 50)).toBe(false);
    expect(eligible(60, 21600, 'true', 50)).toBe(false);
    // The motivating incident: PR #9729's 4h06m (14760s) review on a
    // 360-minute (21600s) budget crosses the default 50% threshold.
    //
    // 日本語
    // 動機となったインシデント: PR #9729 の 4 時間 6 分（14760 秒）のレビューは、360 分（21600 秒）
    // の予算で既定の 50% しきい値を超える。
    expect(eligible(14760, 21600, 'false', 50)).toBe(true);
    // Exactly at the threshold keeps; just below cedes.
    // しきい値ちょうどは KEEP、わずかに下回れば CEDE。
    expect(eligible(10800, 21600, 'false', 50)).toBe(true);
    expect(eligible(10799, 21600, 'false', 50)).toBe(false);
    // pct=100 keeps only a run that spent its whole budget (in practice:
    // compose-signal only); pct=0 keeps always.
    //
    // 日本語
    // pct=100 は予算を使い切った実行だけを KEEP（実際には compose シグナルのみ）。pct=0 は常に
    // KEEP。
    expect(eligible(21599, 21600, 'false', 100)).toBe(false);
    expect(eligible(1, 21600, 'false', 0)).toBe(true);
  });

  // Extract the watcher itself and drive it to its one-shot decision with
  // stub gh/pkill/sleep — wiring the salvage_eligible result to the two
  // signal writes the rest of the system consumes (the marker and the
  // supersede file). String pins alone let a flipped dispatch or a
  // wrong-head marker ship green.
  //
  // 日本語
  // ウォッチャー自体を抜き出し、スタブの gh/pkill/sleep で 1 回限りの判断まで動かす —
  // salvage_eligible の結果を、システムの他の部分が消費する
  // 2 つのシグナル書き込み（マーカーと supersede ファイル）に結び付ける。文字列の pin だけでは、
  // 反転した分岐や間違った head のマーカーが緑で出荷されてしまう。
  function watcherSource() {
    return run.match(/supersede_watcher\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function writeSignalSource() {
    return run.match(/write_signal\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function runWatcher({
    liveHead = 'head-b',
    expectedHead = 'head-a',
    budget = 21600,
    runElapsed = 60,
    attemptElapsed = runElapsed,
    composeSeen = false,
    composedArtifact = null,
    docsOnly = false,
    pct = 50,
    swapArtifactOnRead = false,
    swapAttemptStartOnRead = false,
    plant = {},
    failFirstPoll = false,
    emptyFirstPoll = false,
    attemptStartRaw = null,
    removeSalvageDir = false,
    realGhHead = null,
    sleepFailAfter = null,
    forgeDateOffset = null,
    proxyPlants = {},
    // Utilities whose pre-prepend capture this replay pins, so proxyPlants
    // shadow bare-command resolution only (R23-1).
    //
    // 日本語
    // この replay が prepend 前の取得値を固定するユーティリティ。proxyPlants
    // が影響するのは素のコマンド名の解決だけにする（R23-1）。
    pinReal = [],
    // Signal real processes through a real pkill to measure the CEDE kill's
    // scope (R23-2) instead of logging its arguments to a stub.
    //
    // 日本語
    // CEDE の kill の範囲（R23-2）を測るため、引数をスタブに記録するのではなく、本物の pkill
    // で実際のプロセスにシグナルを送る。
    realCedeKill = false,
    // Background the watcher and reap it (TERM + wait) the moment it has
    // written the supersede file — i.e. inside its wind-down, with a real
    // 3s wind-down sleep — the shape every production reaper has (R30-1).
    //
    // 日本語
    // ウォッチャーをバックグラウンドで動かし、supersede ファイルを書いた瞬間 — つまり終了処理中、
    // 本物の 3 秒の終了 sleep の最中 — に回収（TERM + wait）する。
    // 本番のすべての回収処理と同じ形（R30-1）。
    reapMidWindDown = false,
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'review-watcher-'));
    // Stubs and logs live OUTSIDE SALVAGE_DIR: the delete variant removes it
    // wholesale before the watcher runs.
    //
    // 日本語
    // スタブとログは SALVAGE_DIR の「外」に置く: 削除バリアントはウォッチャーが走る前に
    // SALVAGE_DIR を丸ごと消すため。
    const side = mkdtempSync(join(tmpdir(), 'review-watcher-side-'));
    try {
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(
        join(dir, 'attempt-start'),
        attemptStartRaw ?? String(now - attemptElapsed),
      );
      if (composeSeen) {
        writeFileSync(join(dir, 'compose-seen'), '');
      }
      if (composedArtifact !== null) {
        writeFileSync(join(dir, 'composed.json'), composedArtifact);
      }
      // Attacker-planted FIFOs at the derivable signal names: every
      // write-open or ungated read-open of one blocks, so a regression
      // dies on the execFileSync timeout below instead of deciding.
      //
      // 日本語
      // 導出可能なシグナル名の位置に攻撃者が仕込んだ FIFO: どれかへの書き込み open
      // やガードなしの読み取り open はブロックするので、
      // 回帰があると判断せずに下の execFileSync のタイムアウトで死ぬ。
      for (const name of Object.keys(plant)) {
        rmSync(join(dir, name), { force: true });
        execFileSync('mkfifo', [join(dir, name)]);
      }
      const bin = join(side, 'bin');
      mkdirSync(bin);
      // Production launches the watcher AFTER configure_qwen_network
      // prepends the agent-writable $proxy_bin to PATH, so the watcher
      // inherits the prepend (R21-2). The replay mirrors that layout:
      // plants here resolve ahead of the harness bin, exactly like a
      // hijacked agent's.
      //
      // 日本語
      // 本番は configure_qwen_network がエージェントの書き込める $proxy_bin を PATH
      // 先頭に足した「後」にウォッチャーを起動するので、ウォッチャーはその prepend
      // を継承する（R21-2）。
      // replay も同じ配置にする: ここへの仕込みは、乗っ取られたエージェントの場合と同じく、
      // ハーネスの bin より先に解決される。
      const proxyBin = join(side, 'proxy-bin');
      mkdirSync(proxyBin);
      for (const [name, body] of Object.entries(proxyPlants)) {
        const plant = join(proxyBin, name);
        writeFileSync(plant, body);
        chmodSync(plant, 0o755);
      }
      const pkillLog = join(side, 'pkills');
      // The deletion dual of the planted-signal findings: SALVAGE_DIR is
      // agent-derivable and can vanish mid-run; the watcher must still
      // decide (its writes are best-effort) instead of dying on a failed
      // mktemp under the inherited errexit.
      //
      // 日本語
      // 仕込まれたシグナルの指摘の「削除版」: SALVAGE_DIR はエージェントが導出でき、
      // 実行途中で消えることがある。ウォッチャーは継承した errexit のもとで
      // mktemp 失敗により死ぬのではなく、
      // それでも判断しなければならない（書き込みはベストエフォート）。
      if (removeSalvageDir) {
        rmSync(dir, { recursive: true, force: true });
      }
      const write = (name, body) => {
        const p = join(bin, name);
        writeFileSync(p, body);
        chmodSync(p, 0o755);
      };
      // sleepFailAfter bounds the poll loop for no-decision replays
      // (a truthful, unmoved head never exits the loop on its own):
      // the (N+1)th sleep fails and `while sleep ...; do` ends clean.
      //
      // 日本語
      // sleepFailAfter は判断しない replay のポーリングループを有界にする（正直で動かない head
      // ではループは自力で終わらない）: N+1 回目の sleep が失敗し、`while sleep ...; do`
      // がきれいに終わる。
      write(
        'sleep',
        reapMidWindDown
          ? '#!/bin/bash\nif [ "${1:-}" = "15" ]; then exec /bin/sleep 3; fi\nexit 0\n'
          : sleepFailAfter === null
            ? '#!/bin/bash\nexit 0\n'
            : [
                '#!/bin/bash',
                `count_file="${side}/sleep-count"`,
                'n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))',
                'echo "$n" > "$count_file"',
                `[ "$n" -le ${sleepFailAfter} ] || exit 1`,
                'exit 0',
              ].join('\n') + '\n',
      );
      write(
        'gh',
        failFirstPoll || emptyFirstPoll
          ? [
              '#!/bin/bash',
              `count_file="${side}/gh-count"`,
              'n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))',
              'echo "$n" > "$count_file"',
              'if [ "$n" -eq 1 ]; then',
              failFirstPoll ? '  exit 1' : '  exit 0',
              'fi',
              `echo "${liveHead}"`,
            ].join('\n') + '\n'
          : `#!/bin/bash\necho "${liveHead}"\n`,
      );
      // R14-1 dual: the truthful gh the decision sites must read via
      // QWEN_CI_REAL_GH while PATH's `gh` lies — mirroring production,
      // where QWEN_CI_REAL_GH is captured before the wrapper exists and
      // bare `gh` resolves through the agent-writable $proxy_bin PATH
      // prepend a hijacked agent can overwrite.
      //
      // 日本語
      // R14-1 の双対: PATH の `gh` が嘘をつく一方で、判断箇所が QWEN_CI_REAL_GH
      // 経由で読むべき正直な gh。本番を模している:
      // 本番では QWEN_CI_REAL_GH はラッパーが存在する前に取得され、素の `gh`
      // は乗っ取られたエージェントが上書きできる $proxy_bin の PATH prepend 経由で解決される。
      let realGhPath = null;
      if (realGhHead !== null) {
        const realBin = join(side, 'realbin');
        mkdirSync(realBin);
        realGhPath = join(realBin, 'gh');
        writeFileSync(realGhPath, `#!/bin/bash\necho "${realGhHead}"\n`);
        chmodSync(realGhPath, 0o755);
      }
      // R18-1 dual: a forged date planted where $proxy_bin sits in
      // production (first in PATH) answers +%s with a future epoch; the
      // clock sites must read the truthful capture instead.
      //
      // 日本語
      // R18-1 の双対: 本番で $proxy_bin がある場所（PATH の先頭）に仕込まれた偽の date は +%s
      // に未来の epoch を返す。時計の参照箇所は正直な取得値を読まなければならない。
      let realDatePath = null;
      if (forgeDateOffset !== null) {
        write(
          'date',
          [
            '#!/bin/bash',
            'if [ "${1:-}" = "+%s" ]; then',
            `  echo $(( $(/bin/date +%s) + ${forgeDateOffset} ))`,
            '  exit 0',
            'fi',
            'exec /bin/date "$@"',
          ].join('\n') + '\n',
        );
        const realBin = join(side, 'realbin');
        mkdirSync(realBin, { recursive: true });
        realDatePath = join(realBin, 'date');
        writeFileSync(realDatePath, '#!/bin/bash\nexec /bin/date "$@"\n');
        chmodSync(realDatePath, 0o755);
      }
      write('pkill', `#!/bin/bash\necho "$*" >> "${pkillLog}"\n`);
      // exit 1 is pgrep's "no process matched": an arm that does not
      // measure the CEDE kill leaves the escalation with no group to
      // signal, the no-op pkill stub's semantics. realCedeKill pins the
      // truthful pgrep instead.
      //
      // 日本語
      // exit 1 は pgrep の「マッチするプロセス無し」: CEDE の kill を測らない分岐では、
      // エスカレーションがシグナルを送るグループが無い（no-op の pkill スタブと同じ意味）。
      // realCedeKill の場合は代わりに正直な pgrep を固定する。
      write('pgrep', '#!/bin/bash\nexit 1\n');
      // The watcher's bounded reads (timeout 5 node/head ...) need a
      // timeout(1) on every lane: macOS ships none, and a missing binary
      // makes the latch/read condition exit 127 — the compose latch then
      // never fires and the KEEP arms fail (R6-3). Enforce the bound: a
      // pass-through leaves a rename-swapped FIFO wedged forever.
      //
      // 日本語
      // ウォッチャーの境界付き読み取り（timeout 5 node/head ...）には全レーンで timeout(1) が必要:
      // macOS には無く、バイナリが無いとラッチ/読み取り条件が 127 で終わり、
      // compose ラッチが発動せず KEEP 側が失敗する（R6-3）。境界を強制する: 素通しだと rename
      // で差し替えた FIFO が永遠に詰まる。
      write('timeout', boundedTimeoutStub());
      if (swapArtifactOnRead) {
        // The R6-3 witness: the latch's [ -f ] passes the real artifact,
        // and the node invocation swaps a FIFO in at the reopen moment —
        // the exact check-then-open window a statically planted FIFO
        // cannot reach. readFileSync blocks forever on it (no writer), so
        // without the timeout bound the watcher never decides again and
        // this harness dies on its own timeout instead.
        //
        // 日本語
        // R6-3 の検証: ラッチの [ -f ] は本物の成果物で通り、node の呼び出しが再 open の瞬間に
        // FIFO に差し替える — 静的に仕込んだ FIFO では到達できない「確認してから開く」
        // の隙間そのもの。
        // readFileSync はそこで永遠にブロックする（書き手がいない）ので、timeout
        // の境界が無いとウォッチャーは二度と判断せず、このハーネスが自身のタイムアウトで死ぬ。
        write(
          'node',
          [
            '#!/bin/bash',
            'target="$3"',
            'if [ -n "$target" ] && [ -f "$target" ]; then',
            '  rm -f "$target"',
            '  mkfifo "$target"',
            'fi',
            `exec "${process.execPath}" "$@"`,
          ].join('\n') + '\n',
        );
      }
      if (swapAttemptStartOnRead) {
        // The R8-10 (1/3) witness: the attempt-start read meets a FIFO
        // rename-swapped in at open time — the window [ -f ] cannot
        // refuse. Only the timeout bound resolves the read; an unbounded
        // open wedges the poll and the harness dies on its own timeout.
        //
        // 日本語
        // R8-10（1/3）の検証: attempt-start の読み取りが、open 時に rename で差し替えられた FIFO
        // に出会う — [ -f ] では拒否できない隙間。
        // 読み取りを解決できるのは timeout の境界だけで、境界なしの open はポーリングを詰まらせ、
        // ハーネスが自身のタイムアウトで死ぬ。
        write('head', swapAtOpenStub());
        write('cat', swapAtOpenStub());
      }
      const eligible =
        run.match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
      // The kill-scope replay (R23-2) spawns two decoys whose argv carries
      // the same REVIEW_URL: one a direct child of this shell — the shape
      // the attempt's timeout has — and one under a different parent,
      // standing in for a concurrent run of the same PR. The URL reaches the
      // second through the environment, never its parent's argv, or the
      // parent would match the sweep too and orphaning would read as
      // survival.
      //
      // 日本語
      // kill 範囲の replay（R23-2）は、argv に同じ REVIEW_URL を持つおとりを 2 つ起動する: 1
      // つはこのシェルの直接の子（試行の timeout と同じ形）、
      // もう 1 つは別の親の下にあり、同じ PR の並行実行の代わり。2 つ目には URL を親の argv
      // ではなく環境経由で渡す。そうしないと親も一斉 kill にマッチし、孤児化が生存に見えてしまう。
      const decoy = join(side, 'decoy');
      const decoyBPid = join(side, 'decoy-b-pid');
      const decoyTreePid = join(side, 'decoy-a-tree-pid');
      const cedeKill = realCedeKill
        ? {
            prelude: [
              // Job control gives each background job its own process group,
              // which that job leads: GNU timeout's shape, and what makes the
              // resolved direct child's pid the attempt tree's pgid. Pure
              // bash, so the BSD/Darwin lane replays it too.
              //
              // 日本語
              // ジョブ制御（set -m）は各バックグラウンドジョブに専用のプロセスグループを与え、
              // そのジョブがリーダーになる: GNU timeout と同じ形で、
              // 解決した直接の子の pid が試行ツリーの pgid になる理由。純粋な bash なので
              // BSD/Darwin レーンでも replay できる。
              'set -m',
              // Decoy A stands in for the attempt's timeout AND for the tree
              // member the escalation exists for: it ignores TERM like a
              // hijacked agent (`trap '' TERM`), and the child it backgrounds
              // inherits both the ignore and its process group. A -P $$ sweep
              // never matches that child, and SIGKILL to A is not forwarded
              // down to it (R25-1).
              //
              // 日本語
              // おとり A は試行の timeout と、
              // エスカレーションが対象とするツリーのメンバーの両方の代わり:
              // 乗っ取られたエージェントのように TERM を無視し（`trap '' TERM`）、
              // バックグラウンドで起動する子は無視設定とプロセスグループの両方を継承する。-P $$
              // の一斉 kill はその子にマッチせず、A への SIGKILL は子に転送されない（R25-1）。
              `printf '#!/bin/bash\\ntrap "" TERM\\n( trap "" TERM; /bin/sleep 8 ) &\\necho "$!" > "\${DECOY_TREE_PID:-/dev/null}"\\n/bin/sleep 8\\n' > "${decoy}"`,
              `chmod +x "${decoy}"`,
              // stdout/stderr off the harness's pipes: a backgrounded decoy
              // holding the write end would make execFileSync wait for its
              // sleep instead of for this shell.
              //
              // 日本語
              // stdout/stderr をハーネスのパイプから外す:
              // バックグラウンドのおとりが書き込み端を持っていると、execFileSync
              // はこのシェルではなくおとりの sleep を待ってしまう。
              `DECOY_TREE_PID="${decoyTreePid}" "${decoy}" --prompt "$REVIEW_URL" >/dev/null 2>&1 &`,
              'DECOY_A=$!',
              `DECOY_B_URL="$REVIEW_URL" bash -c '"$1" --prompt "$DECOY_B_URL" & echo $! > "$2"; /bin/sleep 8' bash "${decoy}" "${decoyBPid}" >/dev/null 2>&1 &`,
              'DECOY_B_PARENT=$!',
              // Bounded wait on both pid files, not a fixed sleep: the
              // epilogue reads both states, and an unloaded-host guess is a
              // loaded-host flake.
              //
              // 日本語
              // 固定の sleep ではなく両方の pid ファイルを有界に待つ:
              // 後処理は両方の状態を読むので、
              // 負荷の無いホストでの推測値は負荷のあるホストで不安定（flaky）になる。
              `i=0; while { [ ! -s "${decoyBPid}" ] || [ ! -s "${decoyTreePid}" ]; } && [ "$i" -lt 100 ]; do /bin/sleep 0.05; i=$(( i + 1 )); done`,
            ].join('\n'),
            // A signalled decoy is a zombie until its parent reaps it, so
            // ps state Z reads as dead, not alive.
            //
            // 日本語
            // シグナルを受けたおとりは親が回収するまでゾンビなので、ps の状態 Z
            // は生存ではなく死亡と読む。
            epilogue: [
              `DECOY_B="$(cat "${decoyBPid}" 2>/dev/null || true)"`,
              `DECOY_T="$(cat "${decoyTreePid}" 2>/dev/null || true)"`,
              `sa="$(ps -o state= -p "$DECOY_A" 2>/dev/null | tr -d '[:space:]' || true)"`,
              `sb="$(ps -o state= -p "\${DECOY_B:-}" 2>/dev/null | tr -d '[:space:]' || true)"`,
              `st="$(ps -o state= -p "\${DECOY_T:-}" 2>/dev/null | tr -d '[:space:]' || true)"`,
              'echo "CEDEKILL own=${sa:-gone} concurrent=${sb:-gone} tree=${st:-gone}"',
              'kill -KILL "$DECOY_A" "${DECOY_B:-}" "$DECOY_B_PARENT" "${DECOY_T:-}" 2>/dev/null || true',
            ].join('\n'),
          }
        : { prelude: '', epilogue: '' };
      const harness = [
        'set -euo pipefail',
        eligible,
        writeSignalSource(),
        watcherSource(),
        `START_TS=${now - runElapsed}; BUDGET_SECONDS=${budget}; SALVAGE_ELAPSED_PERCENT=${pct}`,
        `EXPECTED_HEAD_SHA=${expectedHead}; DOCS_ONLY_MEDIUM=${docsOnly ? 'true' : 'false'}`,
        'PR_NUMBER=1; REPO=o/r; SALVAGE_POLL_SECONDS=0',
        // Built, not spelled: this script travels in the harness bash's own
        // argv, and a literal URL there would put the harness itself inside
        // the sweep the kill-scope replay measures.
        //
        // 日本語
        // リテラルで書かず組み立てる: このスクリプトはハーネスの bash 自身の argv で渡されるので、
        // そこにリテラルの URL があると、kill 範囲の replay が測る一斉 kill
        // の対象にハーネス自身が入ってしまう。
        'REVIEW_URL="https://example.test/pr/${PR_NUMBER}"',
        `SALVAGE_DIR="${dir}"; SUPERSEDE_FILE="${dir}/superseded"`,
        `QWEN_CI_REVIEW_SALVAGE_OK_FILE="${dir}/salvage-ok"; COMPOSED_ARTIFACT="${dir}/composed.json"`,
        cedeKill.prelude,
        reapMidWindDown
          ? [
              'supersede_watcher &',
              'WATCHER_PID=$!',
              // The supersede file is the first write of the cede branch,
              // after the TERM ignore: once it exists the watcher is in its
              // wind-down and this TERM lands mid-sleep.
              //
              // 日本語
              // supersede ファイルは TERM 無視の後、cede 分岐の最初の書き込み:
              // それが存在した時点でウォッチャーは終了処理中であり、この TERM は sleep
              // の途中に届く。
              'i=0; while [ ! -f "$SUPERSEDE_FILE" ] && [ "$i" -lt 200 ]; do /bin/sleep 0.05; i=$(( i + 1 )); done',
              't0=$SECONDS',
              'kill "$WATCHER_PID" 2>/dev/null || true',
              'wait "$WATCHER_PID" 2>/dev/null || true',
              'echo "REAP seconds=$(( SECONDS - t0 ))"',
            ].join('\n')
          : 'supersede_watcher',
        cedeKill.epilogue,
      ]
        .filter((part) => part !== '')
        .join('\n');
      let stdout = '';
      try {
        stdout = execFileSync('bash', ['-c', harness], {
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            // Every inherited QWEN_CI_REAL_* capture neutralized first:
            // TIMEOUT/HEAD/NODE inherited from the review lane resolved
            // the bounded reads to the real utilities and let both
            // rename-swap wedge tests pass without a swap (R28-1).
            //
            // 日本語
            // 継承した QWEN_CI_REAL_* をまず全部無効化する: レビューレーンから継承した
            // TIMEOUT/HEAD/NODE が境界付き読み取りを本物のユーティリティに解決し、
            // rename 差し替えの詰まりテスト 2 つが差し替え無しで合格していた（R28-1）。
            ...neutralizedRealPins(),
            // Neutralize an inherited QWEN_CI_REAL_GH (the review lane
            // exports one): empty restores the PATH gh stub via the :-gh
            // fallback; the R14-1 spread below still overrides when armed
            // (R16-1).
            //
            // 日本語
            // 継承した QWEN_CI_REAL_GH（レビューレーンが export する）を無効化する: 空なら :-gh
            // フォールバックで PATH の gh スタブに戻る。有効化時は下の R14-1 の spread
            // が上書きする（R16-1）。
            QWEN_CI_REAL_GH: '',
            // The watcher's sleep/pkill/id resolve through these pins in
            // production, captured before the prepend; the replay pins the
            // harness stubs and the truthful id so proxyPlants shadow
            // bare-command resolution only (and an inherited review-lane
            // export cannot redirect the poll at the real sleep 60).
            //
            // 日本語
            // 本番ではウォッチャーの sleep/pkill/id は prepend 前に取得したこれらの pin
            // で解決される。replay ではハーネスのスタブと正直な id に固定し、
            // proxyPlants が素のコマンド名の解決だけに影響するようにする（継承したレビューレーンの
            // export がポーリングを本物の sleep 60 に向けることもない）。
            QWEN_CI_REAL_SLEEP: join(bin, 'sleep'),
            QWEN_CI_REAL_PKILL: join(bin, 'pkill'),
            QWEN_CI_REAL_PGREP: join(bin, 'pgrep'),
            QWEN_CI_REAL_ID: realIdPath,
            // The R23-1 pins this arm measures: the harness stub where one
            // exists (the bounded-read semantics must survive), else the
            // truthful system utility production would have captured.
            //
            // 日本語
            // この分岐が測る R23-1 の pin:
            // スタブがあればハーネスのスタブ（境界付き読み取りの意味を保つため）、
            // 無ければ本番が取得したであろう正直なシステムユーティリティ。
            ...Object.fromEntries(
              pinReal.map((name) => {
                const stub = join(bin, name);
                return [
                  `QWEN_CI_REAL_${name.toUpperCase()}`,
                  existsSync(stub) ? stub : realUtilityPath(name),
                ];
              }),
            ),
            PATH: `${proxyBin}:${bin}:${process.env.PATH}`,
            ...(realGhPath !== null ? { QWEN_CI_REAL_GH: realGhPath } : {}),
            ...(realDatePath !== null
              ? { QWEN_CI_REAL_DATE: realDatePath }
              : {}),
            ...(realCedeKill
              ? {
                  QWEN_CI_REAL_PKILL: realPkillPath,
                  QWEN_CI_REAL_PGREP: realPgrepPath,
                }
              : {}),
          },
        });
      } catch (e) {
        // A watcher that dies before its one-shot decision (errexit on a
        // failed poll, a wedged read) leaves absent signals — read what
        // is there and let the assertions name the gap.
        //
        // 日本語
        // 1 回限りの判断の前に死んだウォッチャー（ポーリング失敗での errexit、詰まった読み取り）
        // はシグナルを残さない — あるものを読み、欠落はアサーションに指摘させる。
        stdout = `${e?.stdout ?? ''}`;
      }
      const readOr = (name) =>
        existsSync(join(dir, name))
          ? readFileSync(join(dir, name), 'utf8')
          : null;
      const killed = /CEDEKILL own=(\S+) concurrent=(\S+) tree=(\S+)/.exec(
        stdout,
      );
      const dead = (state) => state === 'gone' || state === 'Z';
      const reap = /REAP seconds=(\d+)/.exec(stdout);
      return {
        reapSeconds: reap ? Number(reap[1]) : null,
        marker: readOr('salvage-ok'),
        movedTo: readOr('moved-to'),
        superseded: readOr('superseded'),
        pkilled: existsSync(pkillLog),
        ownAttemptKilled: killed ? dead(killed[1]) : null,
        concurrentRunAlive: killed ? !dead(killed[2]) : null,
        attemptTreeKilled: killed ? dead(killed[3]) : null,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(side, { recursive: true, force: true });
    }
  }

  it('wires the watcher decision to the marker and supersede file (replayed watcher)', () => {
    // Below threshold: CEDE — the supersede file carries the LIVE head, no
    // marker is armed, and the qwen tree is killed.
    //
    // 日本語
    // しきい値未満: CEDE — supersede ファイルは「現在の」head を持ち、マーカーは有効化されず、qwen
    // のプロセスツリーは kill される。
    const cede = runWatcher({});
    expect(cede.superseded).toBe('head-b');
    expect(cede.marker).toBeNull();
    expect(cede.pkilled).toBe(true);

    // Past threshold: KEEP — the marker carries the REVIEWED head (the
    // wrapper guard compares it against the expected head), not the live
    // one; moved-to records where the PR went; nothing is killed.
    //
    // 日本語
    // しきい値超え: KEEP — マーカーは現在のものではなく「レビューした」head
    // を持つ（ラッパーガードがそれを期待する head と比較する）。
    // moved-to は PR がどこへ移ったかを記録する。何も kill されない。
    const keep = runWatcher({ runElapsed: 12000, attemptElapsed: 12000 });
    expect(keep.marker).toBe('head-a');
    expect(keep.movedTo).toBe('head-b');
    expect(keep.superseded).toBeNull();
    expect(keep.pkilled).toBe(false);

    // Compose seen past the elapsed floor: KEEP — posting is minutes out
    // (the floor is R18-3's plant bound, not a limit on a real compose —
    // compose is the review's final step).
    //
    // 日本語
    // 経過下限を超えて compose を検出: KEEP — 投稿まであと数分（下限は R18-3
    // の仕込み対策の境界であり、本物の compose を制限するものではない — compose
    // はレビューの最終ステップ）。
    const composed = runWatcher({ composeSeen: true, runElapsed: 6000 });
    expect(composed.marker).toBe('head-a');
    expect(composed.superseded).toBeNull();
  });

  it('decides on the captured date, not a forged PATH date (replayed watcher)', () => {
    // R18-1: bare `date` at the clock sites resolves through the
    // agent-writable $proxy_bin PATH prepend. A planted date answering +%s
    // with a large future epoch inflates run_elapsed past the self-bound
    // and the watcher exits silently — every supersede protection off for
    // the rest of the run; a smaller forge inflates the attempt elapsed
    // and arms KEEP on a seconds-old attempt. The clock must read
    // QWEN_CI_REAL_DATE — captured before the prepend, :-date fallback
    // for the replays — and the honest clock cedes the moved head.
    //
    // 日本語
    // R18-1: 時計の参照箇所での素の `date` は、エージェントが書ける $proxy_bin の PATH prepend
    // 経由で解決される。+%s に大きな未来の epoch を返す仕込みの date は
    // run_elapsed を自己上限を超えて膨らませ、ウォッチャーは黙って終了する — 実行の残りで
    // supersede の保護がすべて無効になる。小さな偽造は試行の経過時間を膨らませ、
    // 数秒しか経っていない試行で KEEP を有効にしてしまう。時計は QWEN_CI_REAL_DATE（prepend
    // 前に取得、replay では :-date フォールバック）を読まなければならず、
    // 正直な時計なら動いた head に譲る。
    const large = runWatcher({ forgeDateOffset: 300000 });
    expect(large.superseded).toBe('head-b');
    expect(large.pkilled).toBe(true);
    expect(large.marker).toBeNull();
    const small = runWatcher({ forgeDateOffset: 11000 });
    expect(small.superseded).toBe('head-b');
    expect(small.pkilled).toBe(true);
    expect(small.marker).toBeNull();
  });

  it('cedes a moved head on a fresh retry attempt (replayed watcher)', () => {
    // Attempt 1 burned 12000s of the 21600s budget (past 50%) and died
    // retryable; attempt 2 is seconds old when the head moves. Run-level
    // elapsed would KEEP — exactly the state the threshold policy says to
    // CEDE; attempt-relative elapsed cedes.
    //
    // 日本語
    // 試行 1 が 21600 秒の予算のうち 12000 秒（50% 超）を使ってリトライ可能に死に、head
    // が動いた時点で試行 2 は数秒しか経っていない。
    // 実行レベルの経過時間だと KEEP になる — しきい値ポリシーが CEDE と言う状態そのもの。
    // 試行相対の経過時間なら譲る。
    const r = runWatcher({ runElapsed: 12000, attemptElapsed: 30 });
    expect(r.superseded).toBe('head-b');
    expect(r.marker).toBeNull();
  });

  it('never arms salvage for a docs-only run (replayed watcher)', () => {
    // The medium relay skips any moved head and the salvage-note step
    // excludes docs-only, so an armed KEEP could never post: cede even
    // past the threshold.
    //
    // 日本語
    // medium の relay は動いた head をスキップし、救済メモのステップは docs-only を除外するので、
    // 有効化した KEEP は決して投稿できない: しきい値超えでも譲る。
    const r = runWatcher({
      runElapsed: 12000,
      attemptElapsed: 12000,
      docsOnly: true,
    });
    expect(r.superseded).toBe('head-b');
    expect(r.marker).toBeNull();
  });

  it.skipIf(!hasMkfifo)(
    'never blocks a signal write or read on a planted FIFO (replayed watcher)',
    () => {
      // Every signal name is agent-derivable (SALVAGE_DIR derives from the
      // exported marker path), so the reviewed agent can mkfifo one and
      // block a direct open: write-side the CEDE/KEEP decision, read-side
      // the attempt-start poll. Writes go aside-then-rename and every read
      // is one timeout-bounded open, so all three plants still reach the
      // one-shot decision inside the bounded timeout — a direct `>` or an
      // unbounded cat hangs and this test dies on the timeout instead.
      //
      // 日本語
      // すべてのシグナル名はエージェントが導出できる（SALVAGE_DIR は export
      // されたマーカーのパスから導出される）ので、レビュー対象エージェントはその 1 つを mkfifo
      // して直接の open をブロックできる:
      // 書き込み側は CEDE/KEEP の判断、読み取り側は attempt-start のポーリング。
      // 書き込みは「横に書いてから rename」、読み取りはすべて timeout 付きの 1 回の open なので、
      // 3 つの仕込みすべてで有界時間内に 1 回限りの判断に到達する — 直接の `>` や境界なしの cat
      // はハングし、このテストはタイムアウトで死ぬ。
      const cede = runWatcher({ plant: { superseded: 'fifo' } });
      expect(cede.superseded).toBe('head-b');
      expect(cede.pkilled).toBe(true);
      const keep = runWatcher({
        runElapsed: 12000,
        attemptElapsed: 12000,
        plant: { 'moved-to': 'fifo' },
      });
      expect(keep.marker).toBe('head-a');
      expect(keep.superseded).toBeNull();
      const fresh = runWatcher({ plant: { 'attempt-start': 'fifo' } });
      expect(fresh.superseded).toBe('head-b');
      // The latch write itself: a compose-seen FIFO plus a real artifact
      // must still latch (KEEP) — the write renames over the plant.
      //
      // 日本語
      // ラッチの書き込み自体: compose-seen の FIFO +
      // 本物の成果物でもラッチしなければならない（KEEP）— 書き込みは rename で仕込みを上書きする。
      const latch = runWatcher({
        composedArtifact: '{"downgraded":false}',
        runElapsed: 6000,
        attemptElapsed: 6000,
        plant: { 'compose-seen': 'fifo' },
      });
      expect(latch.marker).toBe('head-a');
      expect(latch.superseded).toBeNull();
    },
  );

  it('latches the compose signal only from a real composed artifact (replayed watcher)', () => {
    // A genuinely composed verdict below the pct threshold but past the
    // compose floor: KEEP — posting is minutes out, and discarding it is
    // the #9729 shape. This is the only case exercising artifact -> latch
    // -> KEEP end-to-end.
    //
    // 日本語
    // pct しきい値未満だが compose 下限は超えた、本当に組み立てられた判定: KEEP —
    // 投稿まであと数分で、それを捨てるのが #9729 の形。
    // 成果物 → ラッチ → KEEP を端から端まで通す唯一のケース。
    const valid = runWatcher({
      composedArtifact: '{"downgraded":false,"downgradedFrom":null}',
      runElapsed: 6000,
      attemptElapsed: 6000,
    });
    expect(valid.marker).toBe('head-a');
    expect(valid.superseded).toBeNull();
    // The path is agent-derivable, so the latch must refuse forged
    // artifacts: below the threshold the watcher still cedes.
    //
    // 日本語
    // パスはエージェントが導出できるので、ラッチは偽造した成果物を拒否しなければならない:
    // しきい値未満ならウォッチャーは譲り続ける。
    for (const forged of ['', '{not json', 'null', '[1,2]']) {
      const r = runWatcher({ composedArtifact: forged, attemptElapsed: 30 });
      expect(r.marker, JSON.stringify(forged)).toBeNull();
      expect(r.superseded, JSON.stringify(forged)).toBe('head-b');
    }
  });

  it('refuses a first-minute plant of the composed artifact (replayed watcher)', () => {
    // R18-3: the artifact path is derivable from cwd + PR number and the
    // latch accepts any parseable JSON object — `{}` latches within one
    // poll. The compose branch carries an elapsed floor, so the forged
    // latch falls through to the threshold and the fresh attempt cedes
    // the moved head instead of KEEP-ing on its first minute.
    //
    // 日本語
    // R18-3: 成果物のパスは cwd + PR 番号から導出でき、ラッチは parse できる任意の JSON
    // オブジェクトを受け付ける — `{}` は 1 回のポーリングでラッチする。
    // compose 分岐には経過下限があるので、偽造ラッチはしきい値判定に落ち、新しい試行は開始 1
    // 分目に KEEP するのではなく動いた head に譲る。
    const r = runWatcher({ composedArtifact: '{}', attemptElapsed: 30 });
    expect(r.marker).toBeNull();
    expect(r.superseded).toBe('head-b');
  });

  it.skipIf(!hasMkfifo)(
    'refuses a statically planted FIFO composed artifact (replayed watcher)',
    () => {
      // A FIFO at the artifact path must not wedge the poll — [ -f ]
      // refuses it and the watcher still cedes (bounded by the harness
      // timeout).
      //
      // 日本語
      // 成果物のパスにある FIFO でポーリングが詰まってはならない — [ -f ] が拒否し、
      // ウォッチャーは譲り続ける（ハーネスのタイムアウトで有界）。
      const fifo = runWatcher({
        composedArtifact: '{"downgraded":false}',
        attemptElapsed: 30,
        plant: { 'composed.json': 'fifo' },
      });
      expect(fifo.marker).toBeNull();
      expect(fifo.superseded).toBe('head-b');
    },
  );

  it('caps the compose-latch read on the agent-writable artifact (replayed watcher)', () => {
    // R10-9/R10-1: the latch was the one salvage read with no size bound —
    // readFileSync slurped the whole agent-writable artifact into node's
    // heap on every poll, so a planted multi-GB file churned the shared
    // runner for the whole run. A genuine verdict is bounded by the
    // compose budget, far under the cap; an over-cap plant must decide
    // inside the harness bound with the latch un-fired (removing the cap
    // turns this red: the padded JSON parses and latches KEEP).
    //
    // 日本語
    // R10-9/R10-1: ラッチはサイズ上限の無い唯一の救済読み取りだった — readFileSync
    // がエージェントの書ける成果物全体を毎ポーリングで node のヒープに読み込むので、
    // 仕込まれた数 GB のファイルが実行中ずっと共有ランナーを酷使した。本物の判定は compose
    // の予算で上限があり、キャップよりはるかに小さい。
    // キャップ超えの仕込みはラッチを発動させずにハーネスの上限内で判断しなければならない（キャップ
    // を外すとこれが赤になる: パディングされた JSON が parse されて KEEP にラッチする）。
    const overCap = `{"downgraded":false}${' '.repeat(3 * 1024 * 1024)}`;
    const r = runWatcher({ composedArtifact: overCap, attemptElapsed: 30 });
    expect(r.marker).toBeNull();
    expect(r.superseded).toBe('head-b');
    // A verdict UNDER the cap still latches — the cap is not a wedge.
    // キャップ「未満」の判定は引き続きラッチする — キャップが詰まりの原因にはならない。
    const underCap = `{"downgraded":false}${' '.repeat(64 * 1024)}`;
    const kept = runWatcher({
      composedArtifact: underCap,
      runElapsed: 6000,
      attemptElapsed: 6000,
    });
    expect(kept.marker).toBe('head-a');
    expect(kept.superseded).toBeNull();
  });

  it.skipIf(!hasMkfifo)(
    'bounds the compose-artifact reopen against a rename-swapped FIFO (replayed watcher)',
    () => {
      // R6-3: [ -f ] refuses a statically planted FIFO, but the artifact
      // path is agent-derivable — one rename-swapped in during the
      // check-then-open window blocks readFileSync forever (no writer, no
      // timeout) and kills the supersede watcher permanently: every later
      // head move goes unwatched. The node stub performs the swap at open
      // time; the timeout bound keeps the poll bounded and the one-shot
      // decision alive (removing the bound turns this test into a harness
      // timeout). Takes the ~5s of the production bound.
      //
      // 日本語
      // R6-3: [ -f ] は静的に仕込んだ FIFO を拒否するが、成果物のパスはエージェントが導出できる —
      // 「確認してから開く」の隙間に rename で差し替えた FIFO は
      // readFileSync を永遠にブロックし（書き手もタイムアウトも無い）、supersede
      // ウォッチャーを永久に殺す: 以後の head 移動はすべて監視されない。
      // node スタブが open 時に差し替えを行う。timeout の境界がポーリングを有界にし、1
      // 回限りの判断を生かす（境界を外すとこのテストはハーネスのタイムアウトになる）。
      // 本番の境界の約 5 秒かかる。
      const r = runWatcher({
        composedArtifact: '{"downgraded":false}',
        attemptElapsed: 30,
        swapArtifactOnRead: true,
      });
      expect(r.marker).toBeNull();
      expect(r.superseded).toBe('head-b');
      expect(r.pkilled).toBe(true);
    },
  );

  it.skipIf(!hasMkfifo)(
    'bounds the attempt-start read against a rename-swapped FIFO (replayed watcher)',
    () => {
      // R8-10 (1/3): a FIFO rename-swapped into the attempt-start
      // check-then-open window (no writer) wedges an unbounded cat forever
      // and the one-shot watcher never decides — a real head move then
      // burns the budget re-reviewing the dead head. The head stub swaps at
      // open time; the timeout bound keeps the decision inside the harness
      // bound (removing it turns this test into a harness timeout). Takes
      // the ~5s of the production bound.
      //
      // 日本語
      // R8-10（1/3）: attempt-start の「確認してから開く」の隙間に rename で差し替えた
      // FIFO（書き手なし）は、境界なしの cat を永遠に詰まらせ、1 回限りのウォッチャーは判断しない
      // — すると本物の head 移動で、死んだ head の再レビューに予算を燃やす。head スタブが open
      // 時に差し替え、timeout の境界が判断をハーネスの上限内に保つ
      // （外すとこのテストはハーネスのタイムアウトになる）。本番の境界の約 5 秒かかる。
      const r = runWatcher({ swapAttemptStartOnRead: true });
      expect(r.superseded).toBe('head-b');
      expect(r.pkilled).toBe(true);
    },
  );

  it('still decides when SALVAGE_DIR vanished before the head move (replayed watcher)', () => {
    // The deletion dual of the planted-FIFO hardening: SALVAGE_DIR is
    // agent-derivable and can be rm -rf'd (or chmod'd, or ENOSPC) mid-run.
    // Under the inherited errexit an unguarded write_signal would kill the
    // watcher before its pkill — the attempt then reviews the dead head
    // for the whole budget. Best-effort writes must degrade to the
    // live-head re-check: the tree is still killed and the cede taken,
    // even with the signals unwritable.
    //
    // 日本語
    // FIFO 仕込みへの堅牢化の「削除版」: SALVAGE_DIR はエージェントが導出でき、実行途中で rm
    // -rf（あるいは chmod、ENOSPC）され得る。
    // 継承した errexit のもとでは、ガードのない write_signal が pkill より前にウォッチャーを殺し、
    // 試行は予算いっぱい死んだ head をレビューし続ける。
    // ベストエフォートの書き込みは現在 head の再確認に縮退しなければならない:
    // シグナルが書けなくても、ツリーは kill され譲渡は行われる。
    const r = runWatcher({ removeSalvageDir: true });
    expect(r.pkilled).toBe(true);
    expect(r.superseded).toBeNull();
    expect(r.marker).toBeNull();
    expect(r.movedTo).toBeNull();
  });

  it('rejects a leading-zero attempt-start instead of dying on octal arithmetic (replayed watcher)', () => {
    // attempt-start is agent-writable; `08` passes a digits-only guard but
    // aborts the poll's $(()) with 'value too great for base' — a silent
    // watcher death no relaunch ever fixes. The guard must fall back to
    // the run start and still act on the moved head.
    //
    // 日本語
    // attempt-start はエージェントが書き込める。`08` は数字だけのガードを通るが、ポーリングの
    // $(()) を「value too great for base」で中断させる
    // （bash は先頭 0 を 8 進数と解釈する）— どの再起動でも直らない、黙ったウォッチャーの死。
    // ガードは実行開始時刻にフォールバックし、動いた head に対して引き続き動かなければならない。
    const r = runWatcher({ attemptStartRaw: '08' });
    expect(r.superseded).toBe('head-b');
    expect(r.pkilled).toBe(true);
    expect(r.marker).toBeNull();
  });

  it('bounds a shape-valid attempt-start plant to the run window (replayed watcher)', () => {
    // R18-2: attempt-start is agent-writable and the shape guard rejects
    // only empty/leading-zero/non-digit values — any past 10-digit epoch
    // passes it and sets the eligibility clock ("1" makes elapsed ≈ now,
    // arming KEEP on a seconds-old attempt), and a >19-digit plant wraps
    // bash's 64-bit arithmetic (2^64+1 ≡ 1, the same flip through the
    // wrap). Outside [START_TS, 10 digits] the value must fall back to
    // the run start, and the watcher must still decide — a fallback, not
    // a death, as the octal arm pins.
    //
    // 日本語
    // R18-2: attempt-start はエージェントが書き込め、形のガードは空・先頭
    // 0・非数字の値しか拒否しない — 過去の 10 桁の epoch ならどれでも通り、
    // 適格性の時計を設定してしまう
    // （"1" なら経過時間 ≈ 現在時刻となり、数秒の試行で KEEP が有効になる）。19 桁超の仕込みは
    // bash の 64 ビット演算でラップアラウンドする（2^64+1 ≡ 1、ラップによる同じ反転）。
    // [START_TS, 10 桁] の範囲外の値は実行開始時刻にフォールバックし、
    // ウォッチャーは判断を続けなければならない — 8 進数の分岐が固定しているとおり、
    // 死ではなくフォールバック。
    for (const plant of ['1', '18446744073709551617']) {
      const r = runWatcher({
        runElapsed: 60,
        attemptElapsed: 30,
        attemptStartRaw: plant,
      });
      expect(r.superseded, plant).toBe('head-b');
      expect(r.marker, plant).toBeNull();
    }
    // R21-3: the guard bounded only the low side — any 10-digit FUTURE
    // epoch passed it and set the eligibility clock, making elapsed
    // negative and flipping KEEP to CEDE at a depth that must KEEP. The
    // pinned-clock upper bound falls back to the run start exactly like
    // the low side, so the truthful depth still decides KEEP.
    //
    // 日本語
    // R21-3: ガードは下側しか制限していなかった — 10 桁の「未来の」epoch ならどれでも通り、
    // 適格性の時計を設定して経過時間を負にし、KEEP すべき深さで KEEP を CEDE に反転させた。
    // 固定した時計による上限は下側と同様に実行開始時刻にフォールバックするので、正直な深さで KEEP
    // が判断される。
    const future = runWatcher({
      attemptStartRaw: String(Math.floor(Date.now() / 1000) + 86400),
      runElapsed: 12000,
      attemptElapsed: 12000,
    });
    expect(future.marker).toBe('head-a');
    expect(future.superseded).toBeNull();
  });

  it('keeps a late retry attempt salvage-eligible against its own budget (replayed watcher)', () => {
    // Attempt 1 spent 12000s of the 21600s budget and died retryable;
    // attempt 2 owns the 9600s that were left. When its head moves after
    // 8000s — 83% of the only budget it ever had — the run must KEEP and
    // post: the run-level denominator made the elapsed KEEP branch
    // structurally unreachable (8000/21600 < 50%) and CEDE-killed the
    // attempt minutes from posting.
    //
    // 日本語
    // 試行 1 が 21600 秒の予算のうち 12000 秒を使ってリトライ可能に死に、試行 2 は残りの 9600
    // 秒を持つ。8000 秒後 — それが持っていた唯一の予算の 83% —
    // に head が動いたら、実行は KEEP して投稿しなければならない:
    // 実行レベルの分母だと経過時間による KEEP 分岐が構造的に到達不能になり（8000/21600 < 50%）、
    // 投稿の数分前に試行を CEDE で kill していた。
    const late = runWatcher({ runElapsed: 20000, attemptElapsed: 8000 });
    expect(late.marker).toBe('head-a');
    expect(late.movedTo).toBe('head-b');
    expect(late.superseded).toBeNull();
    // Control: a fresh attempt at the same run depth still cedes early.
    // 対照: 同じ実行の深さでも新しい試行は早めに譲る。
    const fresh = runWatcher({ runElapsed: 20000, attemptElapsed: 30 });
    expect(fresh.marker).toBeNull();
    expect(fresh.superseded).toBe('head-b');
  });

  it('keeps polling past failed or empty gh reads (replayed watcher)', () => {
    // One transient gh failure among hundreds of polls is routine; under
    // the step's errexit only `|| continue` keeps it from silently
    // killing the watcher subshell. The failed poll must be skipped and
    // the next one still reach the one-shot decision.
    //
    // 日本語
    // 数百回のポーリング中に一時的な gh 失敗が 1 回あるのは日常的。ステップの errexit のもとでは、
    // `|| continue` だけがそれでウォッチャーのサブシェルが黙って死ぬのを防ぐ。
    // 失敗したポーリングはスキップされ、次のポーリングが 1 回限りの判断に到達しなければならない。
    const failed = runWatcher({ failFirstPoll: true });
    expect(failed.superseded).toBe('head-b');
    expect(failed.pkilled).toBe(true);
    expect(failed.marker).toBeNull();
    // An empty read (exit 0, no head) must not decide either — the
    // [ -z ] conjunct skips it like an unmoved head.
    //
    // 日本語
    // 空の読み取り（exit 0、head 無し）でも判断してはならない — [ -z ] の連言が、動いていない head
    // と同様にスキップする。
    const empty = runWatcher({ emptyFirstPoll: true });
    expect(empty.superseded).toBe('head-b');
    expect(empty.pkilled).toBe(true);
    expect(empty.marker).toBeNull();
  });

  it('ignores a planted PATH gh reporting a moved head when the real gh refutes it (replayed watcher)', () => {
    // R14-1: bare `gh` in the poll resolves through the agent-writable
    // $proxy_bin PATH prepend, so a hijacked agent plants a gh that
    // reports a forged move — SUPERSEDE_FILE and the pkill land within
    // one poll. The poll must read QWEN_CI_REAL_GH: the truthful head
    // never trips the decision, and sleepFailAfter ends the loop after
    // three uneventful polls.
    //
    // 日本語
    // R14-1: ポーリングの素の `gh` はエージェントが書ける $proxy_bin の PATH prepend
    // 経由で解決されるので、乗っ取られたエージェントは偽の移動を報告する gh を仕込める
    // — 1 回のポーリングで SUPERSEDE_FILE と pkill が発生する。ポーリングは QWEN_CI_REAL_GH
    // を読まなければならない:
    // 正直な head は判断を発動させず、sleepFailAfter が何事もない 3
    // 回のポーリングの後でループを終わらせる。
    const r = runWatcher({
      liveHead: 'head-b',
      realGhHead: 'head-a',
      sleepFailAfter: 3,
    });
    expect(r.superseded).toBeNull();
    expect(r.marker).toBeNull();
    expect(r.movedTo).toBeNull();
    expect(r.pkilled).toBe(false);
  });

  it('keeps the watcher deciding through proxy-bin sleep/pkill/id plants (replayed watcher)', () => {
    // R21-2: the watcher launches AFTER configure_qwen_network prepends
    // the agent-writable $proxy_bin to PATH and inherits the prepend —
    // bare sleep/pkill/id resolve through it. An exit-1 planted sleep
    // must not end the one-shot watcher before its first poll (a dead
    // watcher drops every later head move at the attempt boundary), and
    // a no-op pkill with a bogus-uid id must not leave the superseded
    // tree alive — the decision and the kill must ride the captures
    // taken before the prepend.
    //
    // 日本語
    // R21-2: ウォッチャーは configure_qwen_network がエージェントの書ける $proxy_bin を PATH
    // 先頭に足した「後」に起動され、prepend を継承する — 素の sleep/pkill/id
    // はそれ経由で解決される。
    // exit 1 する仕込みの sleep で、1
    // 回限りのウォッチャーが最初のポーリング前に終わってはならない（死んだウォッチャーは試行境界で
    // 以後すべての head 移動を落とす）。
    // また no-op の pkill と偽 uid の id で、置き換えられたツリーを生かしておいてはならない —
    // 判断と kill は prepend 前に取得した値に乗らなければならない。
    const sleepPlant = runWatcher({
      proxyPlants: { sleep: '#!/bin/bash\nexit 1\n' },
    });
    expect(sleepPlant.superseded).toBe('head-b');
    expect(sleepPlant.marker).toBeNull();
    expect(sleepPlant.pkilled).toBe(true);

    const killPlant = runWatcher({
      proxyPlants: {
        pkill: '#!/bin/bash\nexit 0\n',
        id: '#!/bin/bash\necho 424242\n',
      },
    });
    expect(killPlant.superseded).toBe('head-b');
    expect(killPlant.marker).toBeNull();
    expect(killPlant.pkilled).toBe(true);
  });

  it('keeps the watcher deciding through proxy-bin timeout/node/mktemp/mv plants (replayed watcher)', () => {
    // R23-1: the sweep stopped six commands short. These fork from the
    // watcher subshell, not the qwen invocation, so the invocation-scoped
    // decoys never cover them — a plant inherits the REAL $GITHUB_OUTPUT,
    // $GITHUB_ENV, $GITHUB_PATH and GH_TOKEN. Each arm plants one utility
    // and pins it; reverting that pin to the bare command must turn its own
    // arm red.
    //
    // A timeout plant exiting 1 un-fires the compose latch, so an already
    // composed review is CEDE-killed minutes from posting.
    //
    // 日本語
    // R23-1: スイープ（全置き換え）は 6 コマンド足りずに止まっていた。これらは qwen
    // の起動ではなくウォッチャーのサブシェルから fork するので、起動単位のおとりではカバーできない
    // — 仕込みは本物の $GITHUB_OUTPUT、$GITHUB_ENV、$GITHUB_PATH と GH_TOKEN を継承する。
    // 各分岐はユーティリティを 1 つ仕込んで固定する。
    // その pin を素のコマンドに戻すと、その分岐自身が赤にならなければならない。
    // exit 1 する timeout の仕込みは compose ラッチを発動させないので、
    // 既に組み立て済みのレビューが投稿の数分前に CEDE で kill される。
    const timeoutPlant = runWatcher({
      composedArtifact: '{"event":"COMMENT"}',
      runElapsed: 6000,
      pinReal: ['timeout'],
      proxyPlants: { timeout: '#!/bin/bash\nexit 1\n' },
    });
    expect(timeoutPlant.marker).toBe('head-a');
    expect(timeoutPlant.superseded).toBeNull();

    // A node plant exiting 0 latches compose-seen on a ZERO-BYTE artifact —
    // the forgery the parseable-JSON requirement exists to refuse.
    //
    // 日本語
    // exit 0 する node の仕込みは「0 バイト」の成果物で compose-seen をラッチする — parse 可能な
    // JSON という要件が拒否するための偽造。
    const nodePlant = runWatcher({
      composedArtifact: '',
      runElapsed: 6000,
      pinReal: ['node'],
      proxyPlants: { node: '#!/bin/bash\nexit 0\n' },
    });
    expect(nodePlant.marker).toBeNull();
    expect(nodePlant.superseded).toBe('head-b');

    // A no-op mv reports success and lands nothing, so every signal the cede
    // consumers re-read is silently lost.
    //
    // 日本語
    // no-op の mv は成功を報告して何も置かないので、cede
    // の利用側が読み直すシグナルがすべて黙って失われる。
    const mvPlant = runWatcher({
      pinReal: ['mv'],
      proxyPlants: { mv: '#!/bin/bash\nexit 0\n' },
    });
    expect(mvPlant.superseded).toBe('head-b');

    // A failing mktemp aborts write_signal before it writes anything.
    // 失敗する mktemp は、何も書く前に write_signal を中断させる。
    const mktempPlant = runWatcher({
      pinReal: ['mktemp'],
      proxyPlants: { mktemp: '#!/bin/bash\nexit 1\n' },
    });
    expect(mktempPlant.superseded).toBe('head-b');

    // A head plant answering the attempt-start read with "now" resets the
    // attempt clock, so a KEEP-eligible run is CEDE-killed minutes from
    // posting.
    //
    // 日本語
    // attempt-start の読み取りに「現在時刻」を返す head の仕込みは試行の時計をリセットするので、
    // KEEP 適格の実行が投稿の数分前に CEDE で kill される。
    const headPlant = runWatcher({
      runElapsed: 12000,
      attemptElapsed: 12000,
      pinReal: ['head'],
      proxyPlants: { head: '#!/bin/bash\n/bin/date +%s\n' },
    });
    expect(headPlant.marker).toBe('head-a');
    expect(headPlant.superseded).toBeNull();
  });

  it('cleans a failed signal write through the captured rm pin (replayed watcher)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-rm-pin-'));
    try {
      const canary = join(dir, 'rm-ran');
      // R23-1: write_signal's cleanup was the one rm the diff left bare —
      // 26 lines below the comment stating the rule. A failing mv is what
      // reaches it, and the plant forks from the watcher subshell with the
      // real $GITHUB_* and GH_TOKEN.
      //
      // 日本語
      // R23-1: write_signal の後始末は、差分が素のまま残した唯一の rm だった —
      // ルールを述べたコメントの 26 行下。そこに到達するのは mv が失敗した場合で、
      // 仕込みは本物の $GITHUB_* と GH_TOKEN を持ってウォッチャーのサブシェルから fork する。
      const r = runWatcher({
        pinReal: ['rm'],
        proxyPlants: {
          mv: '#!/bin/bash\nexit 1\n',
          rm: `#!/bin/bash\necho x > "${canary}"\nexit 0\n`,
        },
      });
      expect(existsSync(canary)).toBe(false);
      expect(r.superseded).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!realPkillPath || !realPgrepPath)(
    "cedes this run's own attempt without touching a concurrent run of the same PR (replayed watcher)",
    () => {
      // R23-2: the URL is not this run's identity. An explicit run gets a
      // unique per-run concurrency group, so it reviews the SAME URL
      // concurrently with the automatic run whose watcher cedes — and a
      // URL-only sweep killed it too. Its attempt then dies with 143: not
      // 124/137 and not 0, so no retry and no cede branch, and a
      // human-requested review goes red over a push it has nothing to do
      // with. -P scopes the sweep to this step shell's own children.
      // R25-1: the escalation must reach the attempt TREE. GNU timeout
      // forwards TERM down to its group but SIGKILL is never forwarded, so
      // re-sweeping the direct children with -KILL killed only the timeout
      // and left a TERM-resistant member alive holding the tee pipe — the
      // step shell then blocked in run_review_once, the cede never landed,
      // and the run went red at the job timeout. attemptTreeKilled is the
      // falsifiable half: that member is a grandchild of the step shell, so
      // no -P $$ sweep can reach it and only the group KILL does.
      //
      // 日本語
      // R23-2: URL はこの実行の識別子ではない。明示的な実行は実行ごとに一意の concurrency
      // グループを得るので、ウォッチャーが譲る自動実行と並行して「同じ」URL をレビューする
      // — そして URL だけの一斉 kill はそれも殺していた。その試行は 143 で死ぬ: 124/137 でも 0
      // でもないので、リトライも cede 分岐も無く、
      // 人間が依頼したレビューが無関係な push のせいで赤になる。-P で一斉 kill
      // をこのステップシェル自身の子に限定する。
      // R25-1: エスカレーションは試行の「ツリー」に届かなければならない。GNU timeout は TERM
      // を自分のグループへ転送するが SIGKILL は決して転送しないので、
      // 直接の子を -KILL で再スイープしても timeout だけが死に、TERM に耐えるメンバーが tee
      // のパイプを握ったまま生き残った — するとステップシェルは run_review_once でブロックし、
      // cede は完了せず、実行はジョブのタイムアウトで赤になった。attemptTreeKilled
      // が反証可能な半分: そのメンバーはステップシェルの孫なので、
      // -P $$ の一斉 kill では届かず、グループへの KILL だけが届く。
      const r = runWatcher({ realCedeKill: true });
      expect(r.ownAttemptKilled).toBe(true);
      expect(r.attemptTreeKilled).toBe(true);
      expect(r.concurrentRunAlive).toBe(true);
      expect(r.superseded).toBe('head-b');
    },
  );

  it.skipIf(!realPkillPath || !realPgrepPath)(
    'finishes the group KILL when a reaper TERMs the watcher mid-wind-down (replayed watcher)',
    () => {
      // R30-1: every reaper — the EXIT trap on a cede or fail(), the retry
      // branch, the post-loop reap — TERMs the one-shot watcher and waits.
      // A TERM landing inside the 15s wind-down ended the watcher before
      // its group KILL, the only signal the TERM-resistant tree member
      // answers, and that member outlived the step on the shared runner
      // holding the job's credentials. The wind-down ignores TERM now, so
      // the reaper's wait spans it (the 3s stub sleep here) and the KILL
      // lands before the reaper continues; the concurrent run stays
      // untouched (R23-2). Mutation: dropping the `trap '' TERM` makes the
      // reap return at once with the tree member alive.
      //
      // 日本語
      // R30-1: すべての回収処理 — cede や fail() の EXIT trap、リトライ分岐、ループ後の回収 — は 1
      // 回限りのウォッチャーに TERM を送って wait する。
      // 15 秒の終了処理中に届いた TERM はグループ KILL（TERM
      // に耐えるツリーメンバーが応じる唯一のシグナル）の前にウォッチャーを終わらせ、
      // そのメンバーはジョブの認証情報を握ったまま共有ランナー上でステップより長生きした。
      // 今は終了処理が TERM を無視するので、回収処理の wait がそれをまたぎ
      // （ここでは 3 秒のスタブ sleep）、回収処理が続行する前に KILL が届く。
      // 並行する実行には触れない（R23-2）。
      // 変異: `trap '' TERM` を外すと、ツリーメンバーが生きたまま回収が即座に戻る。
      const r = runWatcher({ realCedeKill: true, reapMidWindDown: true });
      expect(r.superseded).toBe('head-b');
      expect(r.reapSeconds).toBeGreaterThanOrEqual(2);
      expect(r.ownAttemptKilled).toBe(true);
      expect(r.attemptTreeKilled).toBe(true);
      expect(r.concurrentRunAlive).toBe(true);
    },
  );

  it('stops acting past the budget plus grace (replayed watcher)', () => {
    // The self-bound is the only protection against a watcher leaked
    // through a hard step kill acting on a LATER job of the same PR on
    // the reused runner: past budget + 30 minutes it returns without
    // polling the head at all.
    //
    // 日本語
    // 自己上限は、ハードなステップ kill で漏れたウォッチャーが、使い回しランナー上で同じ PR
    // の「後の」ジョブに作用するのを防ぐ唯一の保護:
    // 予算 + 30 分を超えたら head をポーリングせずに戻る。
    const expired = runWatcher({ runElapsed: 23401, attemptElapsed: 23401 });
    expect(expired.marker).toBeNull();
    expect(expired.superseded).toBeNull();
    expect(expired.pkilled).toBe(false);
  });

  it('ends a superseded attempt clean without retrying (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The watcher cedes mid-attempt (its pkill kills the qwen tree);
      // the attempt's post-run check sees the file and cedes clean.
      // R7-1: the cede sites are AUTO_REVIEW-gated, so the lifecycle shape
      // runs with the watcher armed; the explicit-run forgery dual below
      // keeps AUTO_REVIEW=false and must fail loudly instead.
      //
      // 日本語
      // ウォッチャーが試行の途中で譲り（その pkill が qwen ツリーを殺す）、
      // 試行の実行後チェックがファイルを見てきれいに譲る。
      // R7-1: cede の箇所は AUTO_REVIEW で制御されるので、
      // ライフサイクルの形はウォッチャー有効で走る。下の明示実行の偽造版は AUTO_REVIEW=false
      // のままで、代わりに大きな音を立てて失敗しなければならない。
      const r = runScenario('supersede_mid_attempt', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).toContain('ceding to the replacement run (#10110)');
      expect(r.raw).not.toContain('FAIL ');
      // The supersede file is agent-writable: the stub planted a newline
      // plus a forged workflow command in it. Only the watcher's 40-hex
      // shape may reach the interpolated message — anything else degrades
      // to `unknown`, so no injected line starts a transcript line.
      //
      // 日本語
      // supersede ファイルはエージェントが書き込める:
      // スタブはそこに改行と偽造したワークフローコマンドを仕込んだ。
      // 埋め込みメッセージに届いてよいのはウォッチャーの 40 桁の 16 進数の形だけ
      // — それ以外は `unknown` に縮退するので、注入した行がトランスクリプトの行頭に来ることはない。
      expect(r.raw).toContain('to unknown before the salvage threshold');
      expect(
        r.raw.split('\n').some((l) => l.startsWith('::error::injected')),
      ).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails loudly when an explicit run meets a forged supersede file and a moved head (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R7-1: an explicit run (/review, review_requested, dispatch) has no
      // watcher and no queued replacement, so SUPERSEDE_FILE can only
      // exist by forgery — the path derives from the exported marker's
      // dirname. The exact shape that cedes green in a lifecycle run must
      // burn its retry and fail red here: a silent green exit would
      // suppress the maintainer-requested review with no replacement.
      //
      // 日本語
      // R7-1: 明示的な実行（/review、review_requested、dispatch）
      // にはウォッチャーもキューに入った代替も無いので、SUPERSEDE_FILE は偽造でしか存在し得ない
      // — パスは export されたマーカーの dirname から導出できる。
      // ライフサイクル実行では緑で譲るまったく同じ形が、
      // ここではリトライを使い切って赤で失敗しなければならない:
      // 黙った緑の終了は、メンテナーが依頼したレビューを代替なしに抑止してしまう。
      const r = runScenario('supersede_mid_attempt', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede an explicit run to a supersede file forged during the retry backoff (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R7-1's top-of-loop dual: the file lands in the backoff (the
      // stubbed stand-in for a watcher cede) and the head reads moved,
      // but an explicit run has no watcher and no queued replacement —
      // the file can only be a forgery there, and attempt 2 must run
      // instead of the loop exiting green on it.
      //
      // 日本語
      // R7-1 のループ先頭版: ファイルがバックオフ中に置かれ（ウォッチャーの譲渡をスタブで代用）、
      // head は動いたと読めるが、明示的な実行にはウォッチャーもキューの代替も無い
      // — そこではファイルは偽造でしかあり得ず、ループがそれで緑終了するのではなく、試行 2
      // が走らなければならない。
      const r = runScenario('supersede_during_backoff', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          SUPERSEDE_DURING_BACKOFF: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.line).toBe('OK outcome=success');
      expect(r.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes instead of retrying when salvage armed but the attempt died (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      // The stub arms the marker mid-attempt (stand-in for the watcher's
      // KEEP write, which the replay cannot inject), the attempt still dies
      // retryable, and the head has moved: a retry would re-review a
      // superseded head from scratch — one attempt, clean exit.
      // SLEEP_FAIL_AFTER=1 lets the armed watcher exactly one poll (it sees
      // the unmoved head, stands in for a KEEP it cannot decide here) and
      // then ends its loop; STUB_LIVE_HEAD_A1 answers that poll and the
      // loop's later live-head re-check gets the moved head.
      //
      // 日本語
      // スタブが試行の途中でマーカーを有効にし（replay では注入できないウォッチャーの KEEP
      // 書き込みの代用）、試行はそれでもリトライ可能に死に、head は動いている:
      // リトライは置き換えられた head を最初から再レビューすることになる — 試行 1 回、
      // きれいな終了。SLEEP_FAIL_AFTER=1 で、有効化したウォッチャーにちょうど 1
      // 回だけポーリングさせ
      // （動いていない head を見る。ここでは判断できない KEEP の代用）、その後ループを終わらせる。
      // STUB_LIVE_HEAD_A1 がそのポーリングに答え、ループの後の現在 head 再確認は動いた head
      // を得る。
      const r = runScenario('salvage_armed_then_die', {
        armWatcher: true,
        extraEnv: {
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_AFTER: '1',
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Salvage-armed review attempt did not complete');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries and fails an explicit run whose salvage marker coincides with a head move (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      // R6-1 defense-in-depth: an explicit run has no watcher that could
      // legitimately arm the marker and no queued replacement to cede to,
      // so the same shape with the marker forged must burn its retry and
      // fail loudly instead of exiting green on the forgeable marker.
      //
      // 日本語
      // R6-1 多層防御: 明示的な実行には正当にマーカーを有効化できるウォッチャーも、
      // 譲る先のキューの代替も無いので、マーカーを偽造した同じ形は、
      // 偽造可能なマーカーで緑終了するのではなく、
      // リトライを使い切って大きな音を立てて失敗しなければならない。
      const r = runScenario('salvage_armed_then_die', {
        extraEnv: {
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain(
        'Salvage-armed review attempt did not complete',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes normally when salvage armed and the attempt succeeds (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      writeFileSync(salvageFile, 'head-a');
      const r = runScenario('success', {
        extraEnv: { QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile },
      });
      expect(r.line).toBe('OK outcome=success');
      expect(r.status).toBe(0);
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes before an attempt when the watcher yielded during the backoff (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // Attempt 1 dies retryable; the stubbed backoff sleep stands in for
      // the window where the watcher cedes against an empty process table
      // (pkill matches nothing — qwen is not running). The top-of-loop
      // re-check must stop attempt 2 re-reviewing the dead head.
      // R7-1 gated the top-of-loop cede on AUTO_REVIEW. The armed watcher
      // must stay deterministic: SLEEP_FAIL_ONLY_FIRST ends it before its
      // first poll, the stubbed backoff remains the cede's stand-in, and
      // the first gh call (the post-attempt re-check) answers the UNMOVED
      // head so that check cannot preempt the top-of-loop site under test.
      //
      // 日本語
      // 試行 1 がリトライ可能に死ぬ。スタブのバックオフ sleep は、
      // 空のプロセス表に対してウォッチャーが譲る時間帯の代用（pkill は何にもマッチしない — qwen
      // は動いていない）。
      // ループ先頭の再確認が、試行 2 が死んだ head を再レビューするのを止めなければならない。R7-1
      // はループ先頭の cede を AUTO_REVIEW で制御した。
      // 有効化したウォッチャーは決定的でなければならない: SLEEP_FAIL_ONLY_FIRST
      // が最初のポーリング前にそれを終わらせ、スタブのバックオフが cede の代用のまま、
      // 最初の gh 呼び出し（試行後の再確認）は「動いていない」head を返すので、
      // そのチェックがテスト対象のループ先頭の箇所を先取りすることはない。
      const r = runScenario('supersede_during_backoff', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          SUPERSEDE_DURING_BACKOFF: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_ONLY_FIRST: '1',
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets the salvage state before the retry backoff, not only at the loop top (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      const obs = join(dir, 'backoff-observed');
      // Attempt 1 reaches compose (latch + surviving artifact) and dies
      // retryable; the head move lands in the 60s backoff. The watcher
      // polls THROUGH the backoff, so it must meet already-reset state —
      // the stubbed backoff observes the reset and stands in for the
      // watcher's cede. Without the pre-backoff reset the latch/artifact
      // survive the backoff (observed `present`) and a real watcher arms
      // the salvage marker instead of ceding.
      // R7-1 gating: the same deterministic AUTO_REVIEW shape as the
      // sibling backoff replay above — the watcher's first sleep fails,
      // the first gh call answers the unmoved head, and the top-of-loop
      // re-check takes the cede after the backoff reset is observed.
      //
      // 日本語
      // 試行 1 が compose に到達し（ラッチ + 残った成果物）、リトライ可能に死ぬ。head の移動は 60
      // 秒のバックオフ中に起こる。ウォッチャーはバックオフ「の間も」ポーリングするので、
      // 既にリセット済みの状態に出会わなければならない — スタブのバックオフはリセットを観測し、
      // ウォッチャーの譲渡の代用になる。
      // バックオフ前のリセットが無いと、ラッチ/成果物がバックオフを生き延び（`present`
      // が観測される）、本物のウォッチャーは譲る代わりに救済マーカーを有効にしてしまう。
      // R7-1 の制御: 上の兄弟のバックオフ replay と同じ決定的な AUTO_REVIEW の形 —
      // ウォッチャーの最初の sleep が失敗し、最初の gh 呼び出しは動いていない head を返し、
      // バックオフのリセットが観測された後にループ先頭の再確認が譲渡を行う。
      const r = runScenario('compose_then_backoff_supersede', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          SUPERSEDE_DURING_BACKOFF: supersedeFile,
          BACKOFF_OBS: obs,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_ONLY_FIRST: '1',
        },
      });
      // Every observation — the backoff itself and any watcher poll past
      // it — must meet the reset state; a surviving latch or artifact
      // would surface `present` on one of these lines.
      //
      // 日本語
      // すべての観測 — バックオフ自体とその後のウォッチャーのポーリング —
      // はリセット状態に出会わなければならない。ラッチや成果物が残っていれば、これらの行のどれかに
      // `present` が出る。
      const observations = readFileSync(obs, 'utf8')
        .split('\n')
        .filter(Boolean);
      expect(observations.length).toBeGreaterThan(0);
      expect(observations.every((l) => l === 'absent')).toBe(true);
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not record a successful attempt as superseded when the cede write raced completion (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The watcher's one-shot CEDE writes the file and pkills; if the
      // pkill races — or misses — qwen's natural exit-0, the attempt
      // completes and posts. The post-attempt check carries the same
      // OUTCOME guard as its salvage-cede sibling and must not turn the
      // finished review into "Superseded early".
      //
      // 日本語
      // ウォッチャーの 1 回限りの CEDE はファイルを書いて pkill する。pkill が qwen の自然な exit
      // 0 と競合した — あるいは外れた — 場合、試行は完了して投稿する。
      // 試行後のチェックは救済 cede の兄弟と同じ OUTCOME ガードを持ち、
      // 完了したレビューを「Superseded early」に変えてはならない。
      const r = runScenario('supersede_after_success', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
        },
      });
      expect(r.line).toBe('OK outcome=success');
      expect(r.status).toBe(0);
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede to a forged supersede file when the live head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // Existence alone must not cede: the head never moved, so no
      // replacement run exists — a forged cede is a silent green
      // suppression of the whole review.
      //
      // 日本語
      // 存在だけで譲ってはならない: head は動いていないので代替の実行は存在しない —
      // 偽造された譲渡はレビュー全体を緑のまま黙って抑止する。
      writeFileSync(supersedeFile, 'head-b');
      const r = runScenario('success', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.line).toBe('OK outcome=success');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede when a planted PATH gh reports a moved head the real gh refutes (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      writeFileSync(supersedeFile, 'head-b');
      // R14-1: bare `gh` at the cede sites resolves through the
      // agent-writable $proxy_bin PATH prepend, so a hijacked agent
      // plants a gh reporting a forged move and cedes the run to itself
      // with the head never moved. The decision must read
      // QWEN_CI_REAL_GH — the truthful stub refutes the move and the
      // review completes. SLEEP_FAIL_AFTER=0 ends the armed watcher
      // before its first poll so the top-of-loop site is the only
      // decision in the replay.
      //
      // 日本語
      // R14-1: cede 箇所の素の `gh` はエージェントが書ける $proxy_bin の PATH prepend
      // 経由で解決されるので、乗っ取られたエージェントは偽の移動を報告する gh を仕込み、
      // head が動いていないのに実行を自分自身に譲らせられる。判断は QWEN_CI_REAL_GH
      // を読まなければならない — 正直なスタブが移動を否定し、レビューは完了する。
      // SLEEP_FAIL_AFTER=0 で有効化したウォッチャーを最初のポーリング前に終わらせ、
      // ループ先頭の箇所を replay 中の唯一の判断にする。
      const realBin = join(dir, 'realbin');
      mkdirSync(realBin);
      const realGh = join(realBin, 'gh');
      writeFileSync(realGh, '#!/bin/bash\necho "head-a"\n');
      chmodSync(realGh, 0o755);
      const r = runScenario('success', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-b',
          SLEEP_FAIL_AFTER: '0',
          QWEN_CI_REAL_GH: realGh,
        },
      });
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.line).toBe('OK outcome=success');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede to a supersede file forged mid-attempt when the head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // Forged DURING the attempt (the post-attempt check site): same
      // silence risk — the head never moved, so the review must complete.
      //
      // 日本語
      // 試行「中」に偽造（試行後チェックの箇所）: 同じ沈黙のリスク — head は動いていないので、
      // レビューは完了しなければならない。
      const r = runScenario('supersede_forge_mid_attempt', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.raw).not.toContain('Superseded early:');
      expect(r.line).toBe('OK outcome=success');
      expect(r.attempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries and fails when the salvage marker is forged and the head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const salvageFile = join(dir, 'salvage-ok');
      writeFileSync(salvageFile, 'head-a');
      const r = runScenario('transient_persist', {
        extraEnv: {
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: salvageFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain(
        'Salvage-armed review attempt did not complete',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets the compose latch between attempts (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'latch-observed');
      // Attempt 1 reaches compose (the stub simulates the watcher latching
      // it) and dies retryable; attempt 2 must start without the stale
      // latch, or it reads salvage-eligible from its first second.
      //
      // 日本語
      // 試行 1 が compose に到達し（スタブがウォッチャーのラッチを再現）、リトライ可能に死ぬ。試行
      // 2 は古いラッチ無しで始まらなければならない。そうでないと最初の 1
      // 秒から救済適格と読んでしまう。
      const r = runScenario('compose_latch_reset', {
        extraEnv: { OBS: obs },
      });
      expect(r.attempts).toBe(2);
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets the compose latch through the captured rm pin (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'latch-observed');
      // R18-4: a hijacked agent plants a no-op rm in the agent-writable
      // $proxy_bin prepend; attempt 1 reaches compose and dies retryable.
      // The reset must remove the latch through QWEN_CI_REAL_RM — captured
      // before the prepend like gh/git/date — or the bare PATH resolution
      // no-ops it and the fresh attempt reads salvage-eligible from its
      // first second.
      //
      // 日本語
      // R18-4: 乗っ取られたエージェントがエージェントの書ける $proxy_bin prepend に no-op の rm
      // を仕込む。試行 1 は compose に到達してリトライ可能に死ぬ。
      // リセットはラッチを QWEN_CI_REAL_RM（gh/git/date と同様に prepend 前に取得）
      // 経由で削除しなければならない。素の PATH 解決だと no-op になり、新しい試行が最初の 1
      // 秒から救済適格と読んでしまう。
      const r = runScenario('compose_latch_reset', {
        proxyPlants: { rm: '#!/bin/bash\nexit 0\n' },
        extraEnv: { OBS: obs },
      });
      expect(r.attempts).toBe(2);
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never touches a lane-exported salvage marker from the replay (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'latch-observed');
      // R21-1: this workflow's own review lane exports
      // QWEN_CI_REVIEW_SALVAGE_OK_FILE into the agent environment, and
      // the replay spreads process.env — the retry-branch reset would
      // rm -rf the PARENT run's live marker (an armed one-shot watcher
      // can never re-arm, so the loss is permanent). runScenario pins
      // the variable empty ahead of extraEnv, so the canary survives
      // while the scenarios' own overrides still win.
      //
      // 日本語
      // R21-1: このワークフロー自身のレビューレーンは QWEN_CI_REVIEW_SALVAGE_OK_FILE
      // をエージェント環境に export し、replay は process.env を spread する
      // — するとリトライ分岐のリセットが「親の実行」の本物のマーカーを rm -rf
      // してしまう（有効化済みの 1 回限りのウォッチャーは再有効化できないので、失われたら戻らない）
      // 。
      // runScenario は extraEnv より前にこの変数を空に固定するので、カナリアは生き残り、
      // シナリオ自身の上書きは引き続き優先される。
      const canary = join(dir, 'parent-salvage-ok');
      writeFileSync(canary, 'head-a');
      process.env.QWEN_CI_REVIEW_SALVAGE_OK_FILE = canary;
      try {
        const r = runScenario('compose_latch_reset', {
          extraEnv: { OBS: obs },
        });
        expect(r.attempts).toBe(2);
        expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
        expect(existsSync(canary)).toBe(true);
      } finally {
        delete process.env.QWEN_CI_REVIEW_SALVAGE_OK_FILE;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deletes a stale composed artifact in the per-attempt reset (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const obs = join(dir, 'artifact-observed');
      // Attempt 1 reaches compose and dies retryable, skipping the skill's
      // Step 9 cleanup; attempt 2 must not inherit the artifact, or the
      // watcher re-latches compose-seen from it within one poll and the
      // fresh attempt reads salvage-eligible from its first second.
      //
      // 日本語
      // 試行 1 が compose に到達してリトライ可能に死に、スキルの Step 9 の後片付けをスキップする。
      // 試行 2 はその成果物を継承してはならない。
      // そうでないとウォッチャーが 1 回のポーリングで compose-seen を再ラッチし、
      // 新しい試行が最初の 1 秒から救済適格と読んでしまう。
      const r = runScenario('compose_artifact_reset', {
        extraEnv: { OBS: obs },
      });
      expect(r.attempts).toBe(2);
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes when the head moved inside the watcher poll gap (replayed loop)', () => {
    // The head moves and every watcher poll misses it (the extreme poll
    // gap: the watcher never gets a poll in before the attempt dies):
    // guard_pr_write exits 90, no signal file exists, and the attempt
    // surfaces a fatal. In an AUTO_REVIEW run the terminal fail must
    // re-read the live head — the queued replacement already covers it,
    // so the run cedes clean instead of going red on a genuine supersede.
    // SLEEP_FAIL_AFTER=0 ends the armed watcher's loop before its first
    // poll — the replay's stand-in for the gap.
    //
    // 日本語
    // head が動き、ウォッチャーのポーリングがすべてそれを見逃す（極端なポーリング間隔:
    // 試行が死ぬ前にウォッチャーが 1 回もポーリングできない）: guard_pr_write が 90 で終わり、
    // シグナルファイルは無く、試行は致命的エラーを示す。AUTO_REVIEW の実行では最終的な fail が現在
    // head を読み直さなければならない — キューに入った代替が既にカバーしているので、
    // 本物の supersede で赤になるのではなく、実行はきれいに譲る。SLEEP_FAIL_AFTER=0
    // で有効化したウォッチャーのループを最初のポーリング前に終わらせる — replay での間隔の代用。
    const moved = runScenario('hardexit', {
      armWatcher: true,
      extraEnv: {
        EXPECTED_HEAD_SHA: 'head-a',
        STUB_LIVE_HEAD: 'head-b',
        SLEEP_FAIL_AFTER: '0',
      },
    });
    expect(moved.attempts).toBe(1);
    expect(moved.status).toBe(0);
    expect(moved.raw).toContain('Superseded early:');
    expect(moved.raw).not.toContain('FAIL ');
    // R6-1: the same shape in an EXPLICIT run (no watcher, and no
    // replacement run queued) must fail loudly, never cede — ceding there
    // would claim a handoff to a run that does not exist and leave the
    // review silently unposted.
    //
    // 日本語
    // R6-1: 同じ形でも「明示的な」実行（ウォッチャーも、キューの代替も無い）
    // では大きな音を立てて失敗し、決して譲ってはならない
    // — そこで譲ると、存在しない実行への引き継ぎを主張し、
    // レビューを黙って未投稿のままにしてしまう。
    const explicit = runScenario('hardexit', {
      extraEnv: { EXPECTED_HEAD_SHA: 'head-a', STUB_LIVE_HEAD: 'head-b' },
    });
    expect(explicit.attempts).toBe(1);
    expect(explicit.status).toBe(1);
    expect(explicit.raw).toContain('FAIL ');
    expect(explicit.raw).not.toContain('Superseded early:');
    // Control: an unmoved head keeps the red failure — the cede exists
    // for the superseded run, not as a universal failure escape.
    //
    // 日本語
    // 対照: 動いていない head では赤の失敗を保つ — cede は置き換えられた実行のためにあり、
    // 万能の失敗回避手段ではない。
    const unmoved = runScenario('hardexit', {
      extraEnv: { EXPECTED_HEAD_SHA: 'head-a', STUB_LIVE_HEAD: 'head-a' },
    });
    expect(unmoved.status).toBe(1);
    expect(unmoved.raw).toContain('FAIL ');
    expect(unmoved.raw).not.toContain('Superseded early:');
  });

  it('cedes a killed attempt whose superseding push reverted before the re-check (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The watcher ceded mid-attempt (file written, tree killed — the
      // attempt surfaces the kill as a fatal), then the push was
      // force-reverted before the post-attempt live-head re-check: the
      // re-check sees the restored head, but the timeline still carries
      // the FULL move-then-revert pair landing during this run — the
      // unforgeable witness that the run really was superseded. Timeline
      // lines are `beforeCommit afterCommit createdAt`, ascending.
      // SLEEP_FAIL_AFTER=0 keeps the armed watcher from polling (the loop
      // owns every gh call in the replay); AUTO_REVIEW is on because a
      // watcher kill is an AUTO_REVIEW story and the revert cede is gated
      // on it.
      //
      // 日本語
      // ウォッチャーが試行の途中で譲り（ファイルを書き、ツリーを kill — 試行は kill
      // を致命的エラーとして示す）、その後、試行後の現在 head 再確認の前に push が強制的に戻された:
      // 再確認は戻った head を見るが、タイムラインには、この実行中に起きた「移動してから戻す」
      // の完全なペアが残っている — 実行が本当に置き換えられたことの偽造できない証拠。
      // タイムラインの行は `beforeCommit afterCommit createdAt` で昇順。SLEEP_FAIL_AFTER=0
      // で有効化したウォッチャーにポーリングさせない（replay ではループがすべての gh
      // 呼び出しを持つ）。
      // ウォッチャーによる kill は AUTO_REVIEW の話で、revert の cede はそれで制御されるので、
      // AUTO_REVIEW は有効。
      writeFileSync(supersedeFile, 'head-b');
      const base = {
        SUPERSEDE_FILE: supersedeFile,
        EXPECTED_HEAD_SHA: 'head-a',
        STUB_LIVE_HEAD: 'head-a',
        REPO: 'o/r',
        SLEEP_FAIL_AFTER: '0',
      };
      const now = new Date().toISOString();
      const pair = `head-a head-x ${now}\nhead-x head-a ${now}`;
      const ceded = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: pair },
      });
      expect(ceded.attempts).toBe(1);
      expect(ceded.status).toBe(0);
      expect(ceded.raw).toContain('Superseded early:');
      expect(ceded.raw).not.toContain('FAIL ');
      // A silent timeline (the verification unavailable) keeps the red
      // failure — the cede needs the unforgeable witness.
      //
      // 日本語
      // 沈黙したタイムライン（検証できない）では赤の失敗を保つ — cede には偽造できない証拠が必要。
      const silent = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: base,
      });
      expect(silent.status).toBe(1);
      expect(silent.raw).toContain('FAIL ');
      expect(silent.raw).not.toContain('Superseded early:');
      // A LONE back-push to the expected head proves nothing — it matches
      // the triggering push of a reopened/ready_for_review run, whose
      // event window reaches before the run started; only the departure
      // followed by the return is the move's signature.
      //
      // 日本語
      // 期待する head への「単独の」戻し push は何も証明しない — それは reopened/ready_for_review
      // の実行の起動 push と一致し、そのイベント時間枠は実行開始前まで及ぶ。
      // 移動の署名になるのは「離脱の後の戻り」だけ。
      const loneBack = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: `head-x head-a ${now}` },
      });
      expect(loneBack.status).toBe(1);
      expect(loneBack.raw).toContain('FAIL ');
      expect(loneBack.raw).not.toContain('Superseded early:');
      // A pair that landed BEFORE the run started proves nothing about a
      // move during it either (the old 300s window admitted it).
      //
      // 日本語
      // 実行開始「前」に起きたペアも、実行中の移動については何も証明しない（古い 300
      // 秒の時間枠はそれを許していた）。
      const preRun = new Date(Date.now() - 200_000).toISOString();
      const preRunPair = `head-a head-x ${preRun}\nhead-x head-a ${preRun}`;
      const early = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: preRunPair },
      });
      expect(early.status).toBe(1);
      expect(early.raw).toContain('FAIL ');
      expect(early.raw).not.toContain('Superseded early:');
      // A stale pair (2020) fails the window the same way.
      // 古いペア（2020 年）も同様に時間枠で弾かれる。
      const stale = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE:
            'head-a head-x 2020-01-01T00:00:00Z\nhead-x head-a 2020-01-01T00:00:01Z',
        },
      });
      expect(stale.status).toBe(1);
      expect(stale.raw).toContain('FAIL ');
      // And a pair between two OTHER heads is not the move's signature.
      // そして「別の」2 つの head の間のペアは移動の署名ではない。
      const other = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: `deadbeef cafebabe ${now}` },
      });
      expect(other.status).toBe(1);
      expect(other.raw).toContain('FAIL ');
      // The pair's timestamp conversion must not evaluate through a
      // PATH-resolved binary either: a `date` planted in the agent-writable
      // $proxy_bin prepend answering -d with a future epoch lifts this
      // pre-run pair into the window and cedes green on a head that never
      // moved. QWEN_CI_REAL_DATE restores the truthful read (R16-3).
      //
      // 日本語
      // ペアのタイムスタンプ変換も PATH で解決されるバイナリを通してはならない:
      // エージェントが書ける $proxy_bin prepend に仕込んだ `date` が -d に未来の epoch を返すと、
      // この実行前のペアが時間枠内に持ち上げられ、一度も動いていない head で緑に譲ってしまう。
      // QWEN_CI_REAL_DATE が正直な読み取りを取り戻す（R16-3）。
      const forgedDate = runScenario('cede_revert_kill', {
        armWatcher: true,
        proxyPlants: { date: forgedDateShim() },
        extraEnv: { ...base, STUB_TIMELINE: preRunPair },
      });
      expect(forgedDate.attempts).toBe(1);
      expect(forgedDate.status).toBe(1);
      expect(forgedDate.raw).toContain('FAIL ');
      expect(forgedDate.raw).not.toContain('Superseded early:');
      // R22-1: the witness is unforgeable only against an actor that is not
      // this step's OWN credential. The reviewed agent inherits
      // GH_TOKEN=CI_BOT_PAT, and neither the git wrapper (proxy env + exec)
      // nor guard_api_write (four comment/review endpoints) blocks a
      // repos/*/git/refs/* write — so an injected agent force-pushes the
      // head EXPECTED→X→EXPECTED itself and authors the very pair above.
      // Accepting it cedes green with nothing posted, and the push queues
      // the successor run that repeats it against the same content.
      //
      // 日本語
      // R22-1: 証拠が偽造できないのは、行為者がこのステップ「自身の」認証情報でない場合に限る。
      // レビュー対象エージェントは GH_TOKEN=CI_BOT_PAT を継承し、
      // git ラッパー（proxy env + exec）も guard_api_write（4
      // つのコメント/レビューのエンドポイント）も repos/*/git/refs/* への書き込みをブロックしない
      // — そのため注入されたエージェントは自分で head を EXPECTED→X→EXPECTED と force-push し、
      // 上のペアそのものを作れる。
      // それを受け入れると何も投稿せずに緑で譲り、その push
      // が同じ内容に対して同じことを繰り返す後続実行をキューに入れる。
      const botPair = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: pair,
          STUB_TIMELINE_ACTOR: 'qwen-ci-bot',
        },
      });
      expect(botPair.attempts).toBe(1);
      expect(botPair.status).toBe(1);
      expect(botPair.raw).toContain('FAIL ');
      expect(botPair.raw).not.toContain('Superseded early:');
      // The identity read is what separates the two authors, so an
      // unavailable identity must not fall through to accepting every
      // actor-bearing event: an unattributable witness keeps the red
      // failure the cede's contract prefers.
      //
      // 日本語
      // 2 人の作者を区別するのは ID の読み取りなので、ID が取れないときに actor
      // を持つすべてのイベントを受け入れる側に落ちてはならない:
      // 帰属できない証拠では、cede の契約が好む赤の失敗を保つ。
      const noIdentity = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: pair,
          STUB_BOT_LOGIN_STATUS: '1',
        },
      });
      expect(noIdentity.attempts).toBe(1);
      expect(noIdentity.status).toBe(1);
      expect(noIdentity.raw).toContain('FAIL ');
      expect(noIdentity.raw).not.toContain('Superseded early:');
      // A null actor (the schema allows one) is unattributable the same way:
      // the selection's `// ""` fallback must not read as "someone else".
      //
      // 日本語
      // null の actor（スキーマ上あり得る）も同様に帰属できない: 選択の `// ""`
      // フォールバックを「他の誰か」と読んではならない。
      const noActor = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: { ...base, STUB_TIMELINE: pair, STUB_TIMELINE_ACTOR: '' },
      });
      expect(noActor.attempts).toBe(1);
      expect(noActor.status).toBe(1);
      expect(noActor.raw).toContain('FAIL ');
      expect(noActor.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not cede a reverted supersede to a forged timeline served by a planted gh (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      writeFileSync(supersedeFile, 'head-b');
      // R14-1: the timeline witness is only unforgeable while the read
      // bypasses the agent-writable $proxy_bin PATH prepend — a planted
      // gh answers the graphql query with the full move-then-revert pair
      // while the real timeline is silent. The read must go through
      // QWEN_CI_REAL_GH: the empty real timeline refuses the cede and
      // the killed attempt keeps its red failure.
      //
      // 日本語
      // R14-1: タイムラインの証拠が偽造できないのは、読み取りがエージェントの書ける $proxy_bin の
      // PATH prepend を迂回している間だけ — 仕込まれた gh は、本物のタイムラインが沈黙しているのに
      // graphql クエリに「移動してから戻す」の完全なペアで答える。読み取りは QWEN_CI_REAL_GH
      // を通らなければならない: 空の本物のタイムラインが cede を拒否し、kill
      // された試行は赤の失敗を保つ。
      const realBin = join(dir, 'realbin');
      mkdirSync(realBin);
      const realGh = join(realBin, 'gh');
      writeFileSync(
        realGh,
        [
          '#!/bin/bash',
          'if [ "${1:-}" = "api" ]; then',
          '  exit 0',
          'fi',
          'echo "head-a"',
        ].join('\n') + '\n',
      );
      chmodSync(realGh, 0o755);
      const now = new Date().toISOString();
      const r = runScenario('cede_revert_kill', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
          REPO: 'o/r',
          SLEEP_FAIL_AFTER: '0',
          STUB_TIMELINE: `head-a head-x ${now}\nhead-x head-a ${now}`,
          QWEN_CI_REAL_GH: realGh,
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes a killed attempt whose superseding departure was a normal push (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R4-1: a normal fast-forward departure emits no force-push event,
      // so the timeline carries ONLY the corrective back-push — the lone
      // back-push the timeline witness rightly rejects (the loneBack arm
      // above pins that refusal for a watcher-less run). Here the watcher
      // saw the move itself: its kill record, written into the unexported
      // minted dir, is the primary witness, and the killed attempt cedes
      // clean instead of going red on a genuine supersede. The corrective
      // back-push lands AFTER the run started — the kill-record branch
      // requires it past one poll interval (a lone back-push at or before
      // run start is the triggering push's shape, and no watcher poll
      // could have recorded the kill that early) — so the event postdates
      // START_TS + SALVAGE_POLL_SECONDS with margin for the harness setup
      // between now and the loop start. The margin is deliberately
      // generous: the branch has no upper bound on the timestamp, and a
      // loaded self-hosted runner once ate a 15s margin and turned this
      // genuine cede red.
      //
      // 日本語
      // R4-1: 通常の fast-forward による離脱は force-push イベントを出さないので、
      // タイムラインには訂正の戻し push「だけ」が載る — タイムライン証拠が正しく拒否する単独の戻し
      // push
      // （上の loneBack 分岐がウォッチャーの無い実行でその拒否を固定している）。
      // ここではウォッチャー自身が移動を見た: export されない作成済みディレクトリに書かれたその
      // kill 記録が主な証拠で、
      // kill された試行は本物の supersede で赤になるのではなくきれいに譲る。訂正の戻し push
      // は実行開始「後」に届く — kill 記録の分岐はそれがポーリング間隔 1
      // 回分を過ぎていることを要求する
      // （実行開始時点以前の単独の戻し push は起動 push の形で、
      // そんなに早くウォッチャーのポーリングが kill を記録できたはずがない）— ので、イベントは
      // START_TS + SALVAGE_POLL_SECONDS より後で、
      // 現在からループ開始までのハーネス準備時間の余裕も持たせる。余裕はあえて大きめ:
      // 分岐にはタイムスタンプの上限が無く、
      // 負荷の高いセルフホストランナーがかつて 15 秒の余裕を食いつぶし、この本物の cede
      // を赤にしたため。
      const now = new Date(Date.now() + 300000).toISOString();
      const r = runScenario('cede_revert_ff_kill', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-b',
          STUB_LIVE_HEAD: 'head-a',
          REPO: 'o/r',
          STUB_TIMELINE: `head-x head-a ${now}`,
        },
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a forged kill record when the head never moved (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R4-1: SUPERSEDE_KILL_DIR is never exported, but it is minted with
      // mktemp -d under the enumerable RUNNER_TEMP with a fixed prefix —
      // non-export stops DERIVATION, not DISCOVERY by the same-uid agent.
      // The stub qwen plays the injected agent: it lists RUNNER_TEMP,
      // plants the kill record, plants SUPERSEDE_FILE, and dies
      // non-retryably (a fatal skips the retry reset that clears plants).
      // With the live head UNMOVED and the timeline silent the run must
      // fail red — accepted alone, the planted record used to cede
      // green: no review posted, no failure fallback, no replacement run.
      // RUNNER_TEMP is this test's private dir so the glob finds exactly
      // this run's minted kill dir.
      //
      // 日本語
      // R4-1: SUPERSEDE_KILL_DIR は決して export されないが、列挙可能な RUNNER_TEMP
      // 配下に固定プレフィックスで mktemp -d により作られる
      // — export しないことで防げるのは「導出」であり、同じ uid のエージェントによる「発見」
      // ではない。スタブ qwen が注入されたエージェントを演じる:
      // RUNNER_TEMP を列挙し、kill 記録を仕込み、SUPERSEDE_FILE を仕込み、
      // リトライ不可で死ぬ（致命的エラーは仕込みを消すリトライ時リセットを飛ばす）。
      // 現在 head が「動いておらず」タイムラインが沈黙していれば、実行は赤で失敗しなければならない
      // — 以前は仕込んだ記録だけで緑に譲っていた:
      // レビュー投稿なし、失敗フォールバックなし、代替実行なし。RUNNER_TEMP
      // はこのテスト専用のディレクトリなので、glob はこの実行で作られた kill
      // ディレクトリだけを見つける。
      const base = {
        SUPERSEDE_FILE: supersedeFile,
        EXPECTED_HEAD_SHA: 'head-a',
        STUB_LIVE_HEAD: 'head-a',
        REPO: 'o/r',
        SLEEP_FAIL_AFTER: '0',
        RUNNER_TEMP: dir,
      };
      const r = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: base,
      });
      expect(r.attempts).toBe(1);
      expect(r.status).toBe(1);
      expect(r.raw).toContain('FAIL ');
      expect(r.raw).not.toContain('Superseded early:');
      // A timeline event between two OTHER heads is not corroboration:
      // the back-push must land ON the expected head, so a record planted
      // beside an unrelated force-push still fails red.
      //
      // 日本語
      // 「別の」2 つの head の間のタイムラインイベントは裏付けにならない: 戻し push は期待する
      // head「の上に」届かなければならないので、無関係な force-push
      // の横に仕込んだ記録は赤で失敗する。
      const unrelated = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `deadbeef cafebabe ${new Date().toISOString()}`,
        },
      });
      expect(unrelated.attempts).toBe(1);
      expect(unrelated.status).toBe(1);
      expect(unrelated.raw).toContain('FAIL ');
      expect(unrelated.raw).not.toContain('Superseded early:');
      // The run's OWN triggering force-push has the corroboration's exact
      // shape — a back-push onto the expected head — and with the old skew
      // tolerance any such event inside [START_TS - 15, ...) corroborated a
      // planted record whenever dispatch was fast or the runner clock
      // lagged GitHub: silent suppression with the head never moved. The
      // kill-record branch must require the event at or after run start —
      // 5s before it sits inside the old window, so this arm shipped green
      // pre-fix. The triggering push predates START_TS by the full
      // dispatch-plus-setup latency; a genuine mid-run revert postdates it.
      //
      // 日本語
      // 実行「自身の」起動 force-push は裏付けとまったく同じ形 — 期待する head への戻し push —
      // を持つ。古いずれ許容のもとでは、[START_TS - 15, ...) 内のそういうイベントは、
      // dispatch が速いかランナーの時計が GitHub より遅れている場合に、
      // 仕込まれた記録を裏付けてしまった: head が動いていないのに黙って抑止。
      // kill 記録の分岐はイベントが実行開始以降であることを要求しなければならない — 5
      // 秒前は古い時間枠の内側なので、この分岐は修正前は緑で出荷されていた。
      // 起動 push は dispatch + 準備の遅延分だけ START_TS より前にあり、本物の実行中の revert
      // はそれより後にある。
      const triggering = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() - 5000).toISOString()}`,
        },
      });
      expect(triggering.attempts).toBe(1);
      expect(triggering.status).toBe(1);
      expect(triggering.raw).toContain('FAIL ');
      expect(triggering.raw).not.toContain('Superseded early:');
      // The conversion must not evaluate through a PATH-resolved binary: a
      // `date` planted in the agent-writable $proxy_bin prepend answering
      // -d with a future epoch lifts this triggering-shape event — 5s
      // BEFORE run start — past the bound and corroborates the planted
      // record with the head never moved. QWEN_CI_REAL_DATE, captured
      // before the prepend, restores the truthful read (R16-3).
      //
      // 日本語
      // 変換は PATH で解決されるバイナリを通してはならない: エージェントが書ける $proxy_bin
      // prepend に仕込んだ `date` が -d に未来の epoch を返すと、
      // この起動 push 形のイベント（実行開始の 5 秒「前」）が境界を越え、head
      // が動いていないのに仕込んだ記録を裏付けてしまう。
      // prepend 前に取得した QWEN_CI_REAL_DATE が正直な読み取りを取り戻す（R16-3）。
      const forgedDate = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        proxyPlants: { date: forgedDateShim() },
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() - 5000).toISOString()}`,
        },
      });
      expect(forgedDate.attempts).toBe(1);
      expect(forgedDate.status).toBe(1);
      expect(forgedDate.raw).toContain('FAIL ');
      expect(forgedDate.raw).not.toContain('Superseded early:');
      // The margin dual: a back-push landing INSIDE the first poll interval
      // postdates START_TS yet predates the earliest poll that could have
      // recorded the kill, so it cannot corroborate it — the honest-date
      // shape the conversion pin alone cannot refuse.
      //
      // 日本語
      // 余裕の双対: 最初のポーリング間隔「内」に届いた戻し push は、START_TS より後だが、kill
      // を記録できた最も早いポーリングより前なので、裏付けにならない
      // — 変換の pin だけでは拒否できない、正直な date での形。
      const insideMargin = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() + 30000).toISOString()}`,
        },
      });
      expect(insideMargin.attempts).toBe(1);
      expect(insideMargin.status).toBe(1);
      expect(insideMargin.raw).toContain('FAIL ');
      expect(insideMargin.raw).not.toContain('Superseded early:');
      // R22-1's kill-record arm: the corroboration has to be a back-push by
      // SOMEONE ELSE. The agent that planted the record can author the
      // back-push too with the inherited CI_BOT_PAT, and past the poll
      // margin it is otherwise indistinguishable from the genuine shape the
      // normal-push cede replay pins.
      //
      // 日本語
      // R22-1 の kill 記録側: 裏付けは「他の誰か」による戻し push でなければならない。
      // 記録を仕込んだエージェントは継承した CI_BOT_PAT で戻し push も作れ、
      // ポーリングの余裕を過ぎれば、通常 push の cede replay が固定する本物の形と区別がつかない。
      const botBackPush = runScenario('supersede_forged_kill_record', {
        armWatcher: true,
        extraEnv: {
          ...base,
          STUB_TIMELINE: `head-x head-a ${new Date(Date.now() + 300000).toISOString()}`,
          STUB_TIMELINE_ACTOR: 'qwen-ci-bot',
        },
      });
      expect(botBackPush.attempts).toBe(1);
      expect(botBackPush.status).toBe(1);
      expect(botBackPush.raw).toContain('FAIL ');
      expect(botBackPush.raw).not.toContain('Superseded early:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('relaunches a spent watcher and clears stale signals for a retry (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      const B40 = 'b'.repeat(40);
      // Attempt 1: the armed watcher sees a below-threshold head move
      // (first gh call) recording the SHORT head, writes the supersede
      // file and kills — but the head REVERTS before the re-check, so
      // the run retries instead of ceding. The retry must clear attempt
      // 1's file and relaunch the spent one-shot watcher: a head move
      // early in attempt 2 (gh serves the full live head from attempt 2
      // on) then lands a fresh CEDE within one poll. The two recorded
      // shapes make the difference observable — a surviving stale file
      // (no clear) or a missing relaunch degrades the cede's head to
      // `unknown` instead of the watcher's 40-hex recording.
      //
      // 日本語
      // 試行 1: 有効化したウォッチャーがしきい値未満の head 移動を見て（最初の gh 呼び出し）
      // 「短い」head を記録し、supersede ファイルを書いて kill する — しかし再確認前に head
      // が「戻る」ので、
      // 実行は譲らずにリトライする。リトライは試行 1 のファイルを消し、使い終わった 1
      // 回限りのウォッチャーを再起動しなければならない:
      // 試行 2 の早い段階の head 移動（試行 2 以降 gh は完全な現在 head を返す）で、1
      // 回のポーリング以内に新しい CEDE が発生する。
      // 記録される 2 つの形で違いが観測できる — 残った古いファイル（消していない）
      // や再起動の欠落は、cede の head をウォッチャーの 40 桁 16 進数の記録ではなく `unknown`
      // に縮退させる。
      const r = runScenario('retry_watcher_relaunch', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_GH_COUNT: join(dir, 'gh-count'),
          STUB_LIVE_HEAD_A1: 'head-b',
          STUB_LIVE_HEAD: 'head-a',
          STUB_LIVE_HEAD_A2: B40,
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).toContain(`to ${B40} before the salvage threshold`);
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears the previous attempt's supersede signal before a retry (replayed loop)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      const obs = join(dir, 'signal-observed');
      // A cede whose head reverted leaves the previous attempt's file
      // behind; the re-check sees the restored head and retries, so
      // attempt 2 must meet cleared state (the relaunch witness above
      // covers the watcher half; this pins the rm).
      //
      // 日本語
      // head が戻った cede は前の試行のファイルを残す。再確認は戻った head を見てリトライするので、
      // 試行 2 は消去済みの状態に出会わなければならない
      // （ウォッチャー側は上の再起動の検証がカバーし、ここでは rm を固定する）。
      writeFileSync(supersedeFile, 'head-b');
      const r = runScenario('retry_clears_stale_signals', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          OBS: obs,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.line).toBe('OK outcome=success');
      expect(readFileSync(obs, 'utf8').trim()).toBe('absent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives agent-planted directories at the salvage signal paths on a retry (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // The reviewed agent derives every signal path from its exported
      // environment and mkdir's them during attempt 1: a bare `rm -f` on a
      // directory exits 1 even with -f, and under the step's restored
      // errexit the reset would abort red instead of retrying. rm -rf must
      // absorb the plant and attempt 2 must run.
      //
      // 日本語
      // レビュー対象エージェントは export された環境から全シグナルのパスを導出し、試行 1
      // 中にそれらを mkdir する: ディレクトリへの素の `rm -f` は -f 付きでも 1 で終わり、
      // ステップの復元された errexit のもとではリセットがリトライせずに赤で中断する。rm -rf
      // が仕込みを吸収し、試行 2 が走らなければならない。
      const r = runScenario('retry_planted_dirs', {
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.line).toBe('OK outcome=success');
      expect(r.raw).not.toContain('FAIL ');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cedes a moved head when attempt-start was planted as a directory (replayed loop)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      // R19-1: attempt-start was the only salvage path no reset removed —
      // a DIRECTORY planted there survives every reset, because the
      // rewrite's mv -f renames the fresh temp INTO the directory (exit 0,
      // silent). The watcher's read then falls back to START_TS on every
      // poll: attempt 1 burned past the salvage threshold (the date stub
      // advances the truthful clock with the attempt counter) and the head
      // moves early in attempt 2, so run-level elapsed arms KEEP on the
      // seconds-old attempt instead of the mandated CEDE. The reset must
      // remove the plant before rewriting.
      //
      // 日本語
      // R19-1: attempt-start は、どのリセットも削除しない唯一の救済パスだった —
      // そこに仕込んだ「ディレクトリ」は、書き直しの mv -f
      // が新しい一時ファイルをディレクトリの「中へ」移動する
      // （exit 0、何も言わない）ので、すべてのリセットを生き延びる。
      // するとウォッチャーの読み取りは毎回 START_TS にフォールバックする: 試行 1
      // は救済しきい値を超えて使い
      // （date スタブが試行カウンターに合わせて正直な時計を進める）、試行 2 の早い段階で head
      // が動くので、実行レベルの経過時間が、求められる CEDE の代わりに数秒の試行で KEEP
      // を有効にしてしまう。
      // リセットは書き直す前に仕込みを削除しなければならない。
      const r = runScenario('retry_planted_attempt_start', {
        armWatcher: true,
        extraEnv: {
          SUPERSEDE_FILE: supersedeFile,
          // Production exports the marker path (SALVAGE_DIR derives from
          // it); the watcher's KEEP arming writes it, and the salvage-cede
          // check below the supersede check reads it.
          //
          // 日本語
          // 本番はマーカーのパスを export する（SALVAGE_DIR はそこから導出される）。ウォッチャーの
          // KEEP 有効化がそれを書き、supersede チェックの下にある救済 cede チェックがそれを読む。
          QWEN_CI_REVIEW_SALVAGE_OK_FILE: join(dir, 'salvage-ok'),
          EXPECTED_HEAD_SHA: 'head-a',
          STUB_LIVE_HEAD: 'head-a',
          STUB_LIVE_HEAD_A2: 'head-b',
        },
      });
      expect(r.attempts).toBe(2);
      expect(r.status).toBe(0);
      expect(r.raw).toContain('Superseded early:');
      expect(r.raw).not.toContain(
        'Salvage-armed review attempt did not complete',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives a deleted SALVAGE_DIR across the retry reset (replayed loop)', () => {
    // The deletion dual: the agent removes SALVAGE_DIR outright during
    // attempt 1. The reset's attempt-start rewrite must be best-effort —
    // an unguarded write_signal fails its mktemp and aborts the retry
    // under errexit; the watcher's START_TS fallback covers the lost file.
    //
    // 日本語
    // 削除版: エージェントが試行 1 中に SALVAGE_DIR を丸ごと削除する。リセットの attempt-start
    // 書き直しはベストエフォートでなければならない — ガードのない write_signal は
    // mktemp に失敗し、errexit でリトライを中断する。失われたファイルはウォッチャーの START_TS
    // フォールバックがカバーする。
    const r = runScenario('retry_deleted_salvage_dir', {
      extraEnv: { EXPECTED_HEAD_SHA: 'head-a', STUB_LIVE_HEAD: 'head-a' },
    });
    expect(r.attempts).toBe(2);
    expect(r.status).toBe(0);
    expect(r.line).toBe('OK outcome=success');
    expect(r.raw).not.toContain('FAIL ');
  });

  it('pins the compose-artifact path to the CLI that writes it', () => {
    // The watcher's strongest KEEP signal is the composed-verdict artifact;
    // its name comes from composedNameFor in the review CLI. If either side
    // renames, this cross-pin fails instead of the signal silently dying
    // (the elapsed threshold would still salvage, but later than intended).
    //
    // 日本語
    // ウォッチャーの最も強い KEEP シグナルは組み立て済み判定の成果物で、その名前はレビュー CLI の
    // composedNameFor から来る。どちらかが名前を変えたら、
    // シグナルが黙って死ぬのではなく、この相互 pin が失敗する（経過時間しきい値でも救済はされるが、
    // 意図より遅くなる）。
    expect(run).toContain(
      'COMPOSED_ARTIFACT="${GITHUB_WORKSPACE}/.qwen/tmp/qwen-review-pr-${PR_NUMBER}-composed.json"',
    );
    const cli = readFileSync('packages/cli/src/commands/review/run.ts', 'utf8');
    expect(cli).toContain('`qwen-review-pr-${cls.number}-composed.json`');
  });

  it('captures every pinned utility before the agent-writable prepend', () => {
    // R18-4, R21-2 and R23-1 each pinned the commands that round's finding
    // named, so the sweep kept stopping short. The property is one line: a
    // capture taken after the prepend resolves through the prepend it exists
    // to escape, and a capture the block drops silently re-opens the
    // bare-command path that every consumer's :- fallback then takes. The
    // replayed arms pin the harness env themselves, so they witness the
    // consumption sites and can see neither gap.
    //
    // 日本語
    // R18-4・R21-2・R23-1 はそれぞれ、
    // そのラウンドの指摘で名前が挙がったコマンドだけを固定したので、
    // スイープは毎回足りずに止まっていた。性質は 1 行で言える:
    // prepend の後で取得した値は、逃れるべき prepend 経由で解決されてしまう。
    // そしてブロックが取得を落とすと、すべての利用側の :-
    // フォールバックが取る素のコマンドの経路が黙って再び開く。
    // replay の各分岐はハーネスの env を自分で固定するので、利用箇所は検証できるが、
    // どちらの穴も見えない（だからここで静的に検査する）。
    const prepend = run.indexOf('export PATH="$proxy_bin:$PATH"');
    expect(prepend).toBeGreaterThan(-1);
    for (const name of [
      'GH',
      'GIT',
      'DATE',
      'RM',
      'TEE',
      'SLEEP',
      'PKILL',
      'PGREP',
      'ID',
      'TIMEOUT',
      'HEAD',
      'NODE',
      'MKTEMP',
      'MV',
      'BWRAP',
      'MKDIR',
      'CHMOD',
    ]) {
      const at = run.indexOf(`export QWEN_CI_REAL_${name}=`);
      expect(at, `QWEN_CI_REAL_${name}`).toBeGreaterThan(-1);
      expect(at, `QWEN_CI_REAL_${name}`).toBeLessThan(prepend);
    }
  });

  it('bounds and scopes the watcher kill', () => {
    // -U scopes to the runner user and -P to this step shell's own children
    // (R23-2: a URL-only sweep also killed a concurrent explicit run of the
    // same PR); the trailing ($|[^0-9]) keeps PR 123 from matching PR
    // 1234's URL; TERM first, KILL after a grace period. Both resolve
    // through the pre-prepend captures (R21-2); the replayed proxy-bin
    // plant arms witness the pins.
    //
    // 日本語
    // -U はランナーのユーザーに、-P はこのステップシェル自身の子に限定する（R23-2: URL だけの一斉
    // kill は同じ PR の並行する明示実行も殺していた）。
    // 末尾の ($|[^0-9]) で PR 123 が PR 1234 の URL にマッチしないようにする。まず TERM、
    // 猶予期間の後で KILL。
    // どちらも prepend 前の取得値経由で解決する（R21-2）。replay の proxy-bin 仕込み分岐が pin
    // を検証する。
    expect(run).toContain(
      '"${QWEN_CI_REAL_PKILL:-pkill}" -U "$("${QWEN_CI_REAL_ID:-id}" -u)" -P "$$" -TERM -f "${REVIEW_URL}($|[^0-9])"',
    );
    // R25-1: the escalation signals the process GROUP led by the direct
    // child it resolves, because SIGKILL is not forwarded down the tree the
    // way TERM is — the -P $$ -KILL sweep this replaced killed the timeout
    // wrapper alone and left a TERM-resistant member holding the tee pipe.
    //
    // 日本語
    // R25-1: エスカレーションは、解決した直接の子が率いるプロセス「グループ」にシグナルを送る。
    // SIGKILL は TERM のようにツリーを下って転送されないため
    // — これが置き換えた -P $$ -KILL の一斉 kill は timeout ラッパーだけを殺し、TERM
    // に耐えるメンバーが tee のパイプを握ったまま残っていた。
    expect(run).toContain(
      '"${QWEN_CI_REAL_PGREP:-pgrep}" -U "$("${QWEN_CI_REAL_ID:-id}" -u)" -P "$$" -f "${REVIEW_URL}($|[^0-9])"',
    );
    expect(run).toContain('kill -KILL -- "-${attempt_pgid}"');
    expect(run).not.toContain('-P "$$" -KILL');
    // Self-bounded past the budget, and reaped on every exit path — a
    // watcher outliving the step on a reused self-hosted runner could kill
    // a later job's review of the same PR.
    //
    // 日本語
    // 予算を超えたら自己終了し、すべての終了経路で回収される —
    // 使い回しのセルフホストランナー上でステップより長生きしたウォッチャーは、同じ PR
    // の後のジョブのレビューを殺し得る。
    expect(run).toContain('BUDGET_SECONDS + 1800');
    expect(run).toContain(
      '[ -z "${WATCHER_PID:-}" ] || { kill "${WATCHER_PID}" 2>/dev/null || true; wait "${WATCHER_PID}" 2>/dev/null || true; }',
    );
    // R30-1: the CEDE wind-down ignores TERM so a reaper's kill+wait spans
    // it and the group KILL lands; the polling phase before the decision
    // stays killable (the ignore sits inside the cede branch, after the
    // KEEP return and before the first signal write).
    //
    // 日本語
    // R30-1: CEDE の終了処理は TERM を無視するので、回収処理の kill+wait がそれをまたぎ、グループ
    // KILL が届く。判断前のポーリング段階は kill 可能なまま
    // （無視設定は cede 分岐の中、KEEP の return の後かつ最初のシグナル書き込みの前にある）。
    const watcher = watcherSource();
    const ignoreAt = watcher.indexOf("trap '' TERM");
    expect(ignoreAt).toBeGreaterThan(-1);
    expect(ignoreAt).toBeGreaterThan(
      watcher.indexOf('salvage_eligible "$elapsed"'),
    );
    expect(ignoreAt).toBeLessThan(
      watcher.indexOf('write_signal "$SUPERSEDE_FILE"'),
    );
  });

  it('reaps an already-exited watcher without failing the clean cede', () => {
    // Salvage arming exits the watcher on the spot; the cede path's
    // deliberate `exit 0` then runs the trap AFTER bash reaped the
    // subshell. The kill must not turn that clean exit into exit 1 under
    // the step's errexit, nor skip the SALVAGE_DIR cleanup.
    //
    // 日本語
    // 救済の有効化はその場でウォッチャーを終了させる。cede 経路の意図的な `exit 0` は、bash
    // がサブシェルを回収した「後」に trap を実行する。
    // kill がステップの errexit のもとでそのきれいな終了を exit 1 に変えたり、SALVAGE_DIR
    // の後片付けを飛ばしたりしてはならない。
    const trapLine = run.split('\n').find((l) => l.startsWith("trap '"));
    expect(trapLine).toContain("' EXIT");
    const runTrap = (plant) => {
      const dir = mkdtempSync(join(tmpdir(), 'review-salvage-'));
      try {
        const harness = [
          'set -euo pipefail',
          `LOG_PATH="${join(dir, 'log')}"`,
          // R10-2: every cleanup path is agent-derivable — the poisoned
          // arm plants LOG_PATH as a directory holding a mode-000 child,
          // which makes rm -rf exit 1 (EACCES) and under errexit aborts
          // the rest of the trap; the sibling cleanups must still run.
          //
          // 日本語
          // R10-2: すべての後片付けのパスはエージェントが導出できる — poisoned 分岐は LOG_PATH
          // をモード 000 の子を持つディレクトリとして仕込み、rm -rf を 1（EACCES）で終わらせ、
          // errexit のもとで trap の残りを中断させる。
          // 兄弟の後片付けは引き続き走らなければならない。
          plant === 'dir'
            ? 'mkdir -p "$LOG_PATH"'
            : plant === 'poisoned'
              ? 'mkdir -p "$LOG_PATH/locked"; touch "$LOG_PATH/locked/inner"; chmod 000 "$LOG_PATH/locked"'
              : ': > "$LOG_PATH"',
          `PROXY_BIN="${join(dir, 'proxy')}"; mkdir -p "$PROXY_BIN"`,
          `SALVAGE_DIR="${join(dir, 'salvage')}"; mkdir -p "$SALVAGE_DIR"`,
          `SUPERSEDE_KILL_DIR="${join(dir, 'killdir')}"; mkdir -p "$SUPERSEDE_KILL_DIR"`,
          '( : ) &',
          'WATCHER_PID=$!',
          'wait "$WATCHER_PID"',
          trapLine,
          'exit 0',
        ].join('\n');
        const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8' });
        expect(r.status).toBe(0);
        expect(existsSync(join(dir, 'salvage'))).toBe(false);
        expect(existsSync(join(dir, 'proxy'))).toBe(false);
        expect(existsSync(join(dir, 'killdir'))).toBe(false);
      } finally {
        try {
          chmodSync(join(dir, 'log', 'locked'), 0o755);
        } catch {
          // Not planted in the file/dir arms.
          // file/dir の分岐では仕込まない。
        }
        rmSync(dir, { recursive: true, force: true });
      }
    };
    runTrap('file');
    // LOG_PATH is agent-derivable (RUNNER_TEMP + PR number): a planted
    // DIRECTORY there must not abort the trap's first clause and leak the
    // watcher reap / SALVAGE_DIR cleanup (rm -f exits 1 on a directory).
    //
    // 日本語
    // LOG_PATH はエージェントが導出できる（RUNNER_TEMP + PR 番号）: そこに仕込んだ「ディレクトリ」
    // で trap の最初の節が中断し、ウォッチャーの回収 / SALVAGE_DIR の後片付けが漏れてはならない
    // （rm -f はディレクトリに対して 1 で終わる）。
    runTrap('dir');
    // R10-2: the same plant hardened against removal — a child chmod 000
    // makes rm -rf fail EACCES (-f does not suppress that on existing
    // operands). Without the || true guards the failing clause aborts the
    // trap and silently skips the PROXY_BIN/SALVAGE_DIR/SUPERSEDE_KILL_DIR
    // cleanups this PR added, leaking every later run's temp dirs into the
    // persistent self-hosted runner.
    //
    // 日本語
    // R10-2: 同じ仕込みを削除に対して堅牢化したもの — 子を chmod 000 にすると rm -rf が EACCES
    // で失敗する（存在するオペランドに対しては -f でも抑止されない）。
    // || true のガードが無いと失敗した節が trap を中断し、この PR が追加した
    // PROXY_BIN/SALVAGE_DIR/SUPERSEDE_KILL_DIR の後片付けを黙って飛ばし、
    // 以後すべての実行の一時ディレクトリを常駐セルフホストランナーに漏らしてしまう。
    runTrap('poisoned');
  });

  it('wires the salvage outputs into the historical-head note step', () => {
    expect(run).toContain('echo "salvaged=true"');
    expect(run).toContain('salvage_moved_to=');
    const note = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report salvaged historical-head review',
    );
    expect(note).toBeTruthy();
    expect(note.env.MOVED_TO).toBe(
      '${{ steps.review.outputs.salvage_moved_to }}',
    );
    expect(note.if).toContain("steps.review.outputs.salvaged == 'true'");
    expect(note.if).toContain(
      "steps.review.outputs.review_completed == 'true'",
    );
    // Docs-only medium never posts, so a "posted against" note would be
    // false there.
    //
    // 日本語
    // docs-only medium は決して投稿しないので、「posted against」のメモはそこでは誤りになる。
    expect(note.if).toContain(
      "steps.review.outputs.docs_only_medium != 'true'",
    );
    expect(note.run).toContain('<!-- qwen-review-salvaged');
    // R32-2: the note claims the historical anchor only after reading back
    // the posted review's commit_id — a restart that completed at the NEW
    // head must not be announced as a post against the old one.
    //
    // 日本語
    // R32-2: メモは、投稿したレビューの commit_id を読み戻した後でだけ過去のアンカー（historical
    // anchor）を主張する — 「新しい」head で完了した再起動を、古い head
    // への投稿として告知してはならない。
    const readBack = note.run.indexOf('.commit_id');
    const gate = note.run.indexOf('"$posted_sha" != "$EXPECTED_HEAD_SHA"');
    const post = note.run.indexOf('gh pr comment');
    expect(readBack).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(readBack);
    expect(post).toBeGreaterThan(gate);
  });

  it('posts the historical-head note only when the review landed on the reviewed head (replayed note step)', () => {
    const note = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Report salvaged historical-head review',
    );
    const replay = (postedShas) => {
      const dir = mkdtempSync(join(tmpdir(), 'review-note-'));
      try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        const ghLog = join(dir, 'gh.log');
        writeFileSync(
          join(bin, 'gh'),
          [
            '#!/bin/bash',
            `echo "$*" >> "${ghLog}"`,
            'case "$*" in',
            '  "api user --jq .login") echo bot ;;',
            // The --jq projection is gh-side; the stub answers with the
            // projected commit_id lines, chronological like the API.
            //
            // 日本語
            // --jq の射影は gh 側で行われる。スタブは射影済みの commit_id 行を、API
            // と同じく時系列順で返す。
            '  *"/pulls/1/reviews"*) printf "%s\\n" "$POSTED_SHAS" ;;',
            '  "pr comment"*) exit 0 ;;',
            '  *) exit 1 ;;',
            'esac',
          ].join('\n') + '\n',
        );
        chmodSync(join(bin, 'gh'), 0o755);
        const r = spawnSync('bash', ['-c', note.run], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_REPOSITORY: 'o/r',
            PR_NUMBER: '1',
            EXPECTED_HEAD_SHA: 'head-a',
            MOVED_TO: 'head-b',
            RUN_URL: 'https://example.test/run',
            POSTED_SHAS: postedShas.join('\n'),
          },
        });
        return {
          status: r.status,
          stdout: r.stdout,
          posted: readFileSync(ghLog, 'utf8').includes('pr comment'),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    // The latest bot review is anchored at the reviewed head: note posted.
    // 最新のボットレビューはレビューした head にアンカーされている: メモを投稿する。
    const landed = replay(['head-old', 'head-a']);
    expect(landed.status).toBe(0);
    expect(landed.posted).toBe(true);
    // The latest bot review sits on the NEW head (a restart completed
    // there): no historical-head claim, a warning, still exit 0.
    //
    // 日本語
    // 最新のボットレビューは「新しい」head にある（そこで再起動が完了した）: 過去の head
    // の主張はせず警告を出し、それでも exit 0。
    const restarted = replay(['head-a', 'head-b']);
    expect(restarted.status).toBe(0);
    expect(restarted.posted).toBe(false);
    expect(restarted.stdout).toContain('::warning::salvage note skipped');
  });

  it('exports the salvage-post contract to the agent only where the watcher arms (shape)', () => {
    // R32-2: the skill's anchorsAtRisk=true rule re-anchors unless the
    // environment carries the CI salvage contract; the export sits inside
    // the AUTO_REVIEW-gated arming block, so an explicit run (no watcher,
    // any marker forged) never carries it. Cross-pinned with
    // packages/core/src/skills/bundled/review/SKILL.test.ts, which pins the
    // rule's exception by the same name.
    //
    // 日本語
    // R32-2: スキルの anchorsAtRisk=true ルールは、環境が CI
    // の救済契約を持たない限りアンカーをやり直す。その export は AUTO_REVIEW
    // で制御される起動ブロックの中にあるので、
    // 明示的な実行（ウォッチャー無し、マーカーは偽造のみ）は決してそれを持たない。
    // packages/core/src/skills/bundled/review/SKILL.test.ts と相互に固定しており、
    // そちらは同じ名前でルールの例外を固定している。
    const armAt = run.indexOf('if [ "${AUTO_REVIEW:-false}" = "true" ]; then');
    const exportAt = run.indexOf('export QWEN_REVIEW_SALVAGE_POST=1');
    const launchAt = run.indexOf('supersede_watcher &');
    expect(armAt).toBeGreaterThan(-1);
    expect(exportAt).toBeGreaterThan(armAt);
    expect(launchAt).toBeGreaterThan(exportAt);
    // Exactly one export site (the guard's comment names the variable too).
    // export 箇所はちょうど 1 つ（ガードのコメントも変数名に言及している）。
    expect(run.split('export QWEN_REVIEW_SALVAGE_POST').length).toBe(2);
  });

  // The marker -> outputs block sits OUTSIDE the retry-loop extraction
  // window (the window ends at the loop's column-0 `done`), so pin it by
  // executing it — a flipped marker condition or an unvalidated moved-to
  // ships green under shape checks alone.
  //
  // 日本語
  // マーカー → outputs のブロックはリトライループの抽出範囲の「外」にある（範囲はループの 0 桁目の
  // `done` で終わる）ので、実行して固定する
  // — 反転したマーカー条件や未検証の moved-to は、形のチェックだけだと緑で出荷される。
  function salvageOutputsSource() {
    const start = run.indexOf(
      'if [ "${AUTO_REVIEW:-false}" = "true" ] && [ -f "$QWEN_CI_REVIEW_SALVAGE_OK_FILE" ] && live_head_moved; then',
    );
    const end = run.indexOf('\nfi', start) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function liveHeadMovedSource() {
    return run.match(/live_head_moved\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function readHeadSignalSource() {
    return run.match(/read_head_signal\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  function cedeSupersededSource() {
    return run.match(/cede_superseded\(\) \{[\s\S]*?\n\}/)?.[0] ?? '';
  }

  // Drive the cede's SUPERSEDE_FILE read (read_head_signal) directly: the
  // swap-at-open / huge-plant witnesses need the read site itself, not the
  // retry loop around it.
  //
  // 日本語
  // cede の SUPERSEDE_FILE 読み取り（read_head_signal）を直接動かす: open 時差し替え /
  // 巨大な仕込みの検証には、周りのリトライループではなく読み取り箇所そのものが必要。
  function runCedeRead({ swapOnRead = false, huge = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'review-cede-read-'));
    try {
      const supersedeFile = join(dir, 'superseded');
      if (huge) {
        // yes(1), not /dev/zero | tr: same ~1.5GB non-hex plant, generated
        // at GB/s on GNU and BSD alike instead of ~65s per plant.
        //
        // 日本語
        // /dev/zero | tr ではなく yes(1): 同じ約 1.5GB の非 16 進文字の仕込みを、仕込みごとに約 65
        // 秒かけるのではなく、GNU でも BSD でも GB/s で生成する。
        spawnSync('sh', [
          '-c',
          `yes "${'a'.repeat(4096)}" | head -c 1500000000 > "${supersedeFile}"`,
        ]);
      } else {
        writeFileSync(supersedeFile, 'b'.repeat(40));
      }
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const timeoutPath = join(bin, 'timeout');
      writeFileSync(timeoutPath, boundedTimeoutStub());
      chmodSync(timeoutPath, 0o755);
      if (swapOnRead) {
        for (const name of ['head', 'cat']) {
          const stubPath = join(bin, name);
          writeFileSync(stubPath, swapAtOpenStub());
          chmodSync(stubPath, 0o755);
        }
      }
      const summary = join(dir, 'gss');
      const harness = [
        'set -euo pipefail',
        readHeadSignalSource(),
        cedeSupersededSource(),
        'PR_NUMBER=1; EXPECTED_HEAD_SHA=head-a',
        `SUPERSEDE_FILE="${supersedeFile}"`,
        `GITHUB_STEP_SUMMARY="${summary}"; : > "$GITHUB_STEP_SUMMARY"`,
        'cede_superseded',
      ].join('\n');
      const r = spawnSync('bash', ['-c', harness], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          // Inherited captures would route the bounded read past the
          // bin stubs (R28-1).
          //
          // 日本語
          // 継承した取得値があると、境界付き読み取りが bin のスタブを迂回してしまう（R28-1）。
          ...neutralizedRealPins(),
          PATH: `${bin}:${process.env.PATH}`,
        },
      });
      expect(r.status).toBe(0);
      return readFileSync(summary, 'utf8');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function runSalvageOutputs({
    autoReview = true,
    marker = 'head-a',
    movedTo = null,
    liveHead = 'head-b',
    movedToFifo = false,
    movedToSwapOnRead = false,
    movedToHuge = false,
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'review-salvage-out-'));
    try {
      const salvage = join(dir, 'salvage');
      mkdirSync(salvage);
      if (marker !== null) writeFileSync(join(salvage, 'salvage-ok'), marker);
      if (movedToHuge) {
        // ~1.5GB of non-hex chars: an unbounded cat slurps it past the
        // harness bound; head -c 64 reads 64 bytes and closes. Generated
        // by yes(1) — GB/s on GNU and BSD alike, where the /dev/zero | tr
        // pipeline measured ~65s per plant on a macOS host.
        //
        // 日本語
        // 約 1.5GB の非 16 進文字: 境界なしの cat はハーネスの上限を超えてそれを読み込み、head -c
        // 64 は 64 バイト読んで閉じる。yes(1) で生成する
        // — GNU でも BSD でも GB/s。/dev/zero | tr のパイプラインは macOS ホストで仕込みごとに約
        // 65 秒かかった。
        spawnSync('sh', [
          '-c',
          `yes "${'a'.repeat(4096)}" | head -c 1500000000 > "${join(salvage, 'moved-to')}"`,
        ]);
      } else if (movedToFifo) {
        execFileSync('mkfifo', [join(salvage, 'moved-to')]);
      } else if (movedTo !== null) {
        writeFileSync(join(salvage, 'moved-to'), movedTo);
      }
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      const ghPath = join(bin, 'gh');
      writeFileSync(ghPath, `#!/bin/bash\necho "${liveHead}"\n`);
      chmodSync(ghPath, 0o755);
      const timeoutPath = join(bin, 'timeout');
      writeFileSync(timeoutPath, boundedTimeoutStub());
      chmodSync(timeoutPath, 0o755);
      if (movedToSwapOnRead) {
        for (const name of ['head', 'cat']) {
          const stubPath = join(bin, name);
          writeFileSync(stubPath, swapAtOpenStub());
          chmodSync(stubPath, 0o755);
        }
      }
      const gho = join(dir, 'gho');
      const harness = [
        'set -euo pipefail',
        liveHeadMovedSource(),
        readHeadSignalSource(),
        'PR_NUMBER=1; REPO=o/r; EXPECTED_HEAD_SHA=head-a',
        `SALVAGE_DIR="${salvage}"`,
        `QWEN_CI_REVIEW_SALVAGE_OK_FILE="${salvage}/salvage-ok"`,
        `GITHUB_OUTPUT="${gho}"; : > "$GITHUB_OUTPUT"`,
        salvageOutputsSource(),
      ].join('\n');
      execFileSync('bash', ['-c', harness], {
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          // Every inherited QWEN_CI_REAL_* capture neutralized (R28-1); the
          // replayed live_head_moved gate must decide through the PATH gh
          // stub (R16-1), and the swap witnesses through the bin
          // timeout/head stubs.
          //
          // 日本語
          // 継承した QWEN_CI_REAL_* をすべて無効化する（R28-1）。replay の live_head_moved
          // ゲートは PATH の gh スタブで判断し（R16-1）、差し替えの検証は bin の timeout/head
          // スタブで行わなければならない。
          ...neutralizedRealPins(),
          QWEN_CI_REAL_GH: '',
          // The block is AUTO_REVIEW-gated like every cede consumer: an
          // explicit run never arms the marker, so a marker there is a
          // forgery and must not turn into a historical-head note.
          //
          // 日本語
          // このブロックはすべての cede の利用側と同様に AUTO_REVIEW で制御される:
          // 明示的な実行は決してマーカーを有効化しないので、そこにあるマーカーは偽造であり、過去
          // head のメモにしてはならない。
          AUTO_REVIEW: autoReview ? 'true' : 'false',
          PATH: `${bin}:${process.env.PATH}`,
        },
      });
      return readFileSync(gho, 'utf8').split('\n').filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes the salvage outputs only for an armed marker and a real move (replayed block)', () => {
    const sha = 'b'.repeat(40);
    expect(runSalvageOutputs({ movedTo: sha })).toEqual([
      'salvaged=true',
      `salvage_moved_to=${sha}`,
    ]);
    // No marker: an ordinary run emits neither output (a flipped condition
    // would post the historical-head note on every run).
    //
    // 日本語
    // マーカー無し: 通常の実行はどちらの出力も出さない（反転した条件だと、すべての実行で過去 head
    // のメモを投稿してしまう）。
    expect(runSalvageOutputs({ marker: null })).toEqual([]);
    // Explicit runs (/review, review_requested, dispatch) arm no watcher,
    // so an armed marker plus a moved head there can only be a forgery:
    // the gate matches the five cede sites (R6-1/R7-1) and no
    // historical-head note posts from an explicit run.
    //
    // 日本語
    // 明示的な実行（/review、review_requested、dispatch）はウォッチャーを有効化しないので、
    // そこでの有効化マーカー + 動いた head は偽造でしかあり得ない:
    // ゲートは 5 つの cede 箇所（R6-1/R7-1）と一致し、明示的な実行からは過去 head
    // のメモを投稿しない。
    expect(runSalvageOutputs({ autoReview: false })).toEqual([]);
    // Marker armed but the watcher died before recording a destination.
    // マーカーは有効化されたが、ウォッチャーが移動先を記録する前に死んだ。
    expect(runSalvageOutputs({})).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
    // Forged marker, head NEVER moved: the outputs block follows the cede
    // sites' live-head re-check — no outputs, and the historical-head
    // note never posts on an unmoved PR. A failed gh read at decision
    // time (empty output) falls the same way.
    //
    // 日本語
    // 偽造マーカーで head は一度も動いていない: outputs ブロックは cede 箇所の現在 head
    // 再確認に従う — 出力なし。動いていない PR に過去 head のメモは決して投稿されない。
    // 判断時点の gh 読み取り失敗（空出力）も同じ扱い。
    expect(runSalvageOutputs({ liveHead: 'head-a' })).toEqual([]);
    expect(runSalvageOutputs({ liveHead: '' })).toEqual([]);
  });

  it.skipIf(!hasMkfifo)(
    'never hangs the finished step on a planted moved-to FIFO (replayed block)',
    () => {
      // A FIFO planted at moved-to must not hang the finished step; the
      // bounded read degrades it to unknown inside the timeout bound.
      //
      // 日本語
      // moved-to に仕込んだ FIFO で完了したステップがハングしてはならない。
      // 境界付き読み取りがタイムアウト内に unknown へ縮退させる。
      expect(runSalvageOutputs({ movedToFifo: true })).toEqual([
        'salvaged=true',
        'salvage_moved_to=unknown',
      ]);
    },
  );

  it('degrades a forged moved-to instead of injecting outputs (replayed block)', () => {
    // moved-to is agent-writable; embedded newlines would land as forged
    // name=value lines in $GITHUB_OUTPUT and flip gates like
    // docs_only_medium. Only the watcher's 40-hex shape passes.
    //
    // 日本語
    // moved-to はエージェントが書き込める。埋め込まれた改行は $GITHUB_OUTPUT に偽の name=value
    // 行として入り、docs_only_medium のようなゲートを反転させてしまう。
    // 通過できるのはウォッチャーの 40 桁 16 進数の形だけ。
    // 【補足】$GITHUB_OUTPUT はステップ出力をファイルに `name=value` の行で書く仕組みなので、
    // 値に改行が入ると別の出力を注入できてしまう。
    const forged = `${'a'.repeat(40)}\ndocs_only_medium=true\ncompletion_line=forged`;
    expect(runSalvageOutputs({ movedTo: forged })).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
    expect(runSalvageOutputs({ movedTo: 'a'.repeat(41) })).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
  });

  it.skipIf(!hasMkfifo)(
    'bounds the moved-to read against a rename-swapped FIFO (replayed block)',
    () => {
      // R8-10 (3/3): read_head_signal is one timeout-bounded, size-capped
      // open. A FIFO rename-swapped in at open time must degrade to
      // `unknown` inside the bound instead of hanging the finished step.
      //
      // 日本語
      // R8-10（3/3）: read_head_signal は timeout で有界かつサイズ上限付きの 1 回の open。open
      // 時に rename で差し替えた FIFO は、完了したステップをハングさせるのではなく、境界内で
      // `unknown` に縮退しなければならない。
      expect(
        runSalvageOutputs({
          movedTo: 'b'.repeat(40),
          movedToSwapOnRead: true,
        }),
      ).toEqual(['salvaged=true', 'salvage_moved_to=unknown']);
    },
  );

  it('bounds the moved-to read against a huge plant (replayed block)', () => {
    // A huge regular plant must not be slurped into the command
    // substitution (unbounded, the ~1.5GB plant out-runs the harness
    // bound).
    //
    // 日本語
    // 巨大な通常ファイルの仕込みをコマンド置換に読み込んではならない（境界が無いと約 1.5GB
    // の仕込みがハーネスの上限を超える）。
    expect(runSalvageOutputs({ movedToHuge: true })).toEqual([
      'salvaged=true',
      'salvage_moved_to=unknown',
    ]);
  });

  it.skipIf(!hasMkfifo)(
    'bounds the superseded read against a rename-swapped FIFO (replayed cede)',
    () => {
      // R8-10 (3/3): cede_superseded reads SUPERSEDE_FILE through
      // read_head_signal; a FIFO swapped in at open time must cede with
      // `unknown` inside the bound (an unbounded open wedges the exit and
      // this test dies on the harness timeout).
      //
      // 日本語
      // R8-10（3/3）: cede_superseded は read_head_signal 経由で SUPERSEDE_FILE を読む。open
      // 時に差し替えた FIFO でも境界内で `unknown` として譲らなければならない
      // （境界なしの open は終了処理を詰まらせ、このテストはハーネスのタイムアウトで死ぬ）。
      expect(runCedeRead({ swapOnRead: true })).toContain('to unknown before');
    },
  );

  it('bounds the superseded read against a huge plant (replayed cede)', () => {
    // The control cedes with the recorded head; a huge plant must not be
    // slurped into the command substitution.
    //
    // 日本語
    // 対照は記録された head で譲る。巨大な仕込みをコマンド置換に読み込んではならない。
    expect(runCedeRead()).toContain(`to ${'b'.repeat(40)} before`);
    expect(runCedeRead({ huge: true })).toContain('to unknown before');
  });

  it('reads the salvage threshold from the repo variable with a 50 default', () => {
    const env = doc.jobs['review-pr'].steps.find(
      (s) => s.name === 'Run review',
    ).env;
    expect(env.SALVAGE_ELAPSED_PERCENT_VAR).toBe(
      '${{ vars.QWEN_REVIEW_SALVAGE_ELAPSED_PERCENT }}',
    );
    expect(run).toContain('SALVAGE_ELAPSED_PERCENT=50');
  });

  it('sanitizes the salvage percent to a clamped decimal (replayed parse)', () => {
    // The parse sits OUTSIDE the retry-loop extraction window, so pin its
    // behavior by executing it: the digit guard, the 100 clamp, and the
    // decimal coercion a leading-zero value needs before $(( )) reads it.
    //
    // 日本語
    // 解析処理はリトライループの抽出範囲の「外」にあるので、実行して振る舞いを固定する:
    // 数字のガード、100 への上限クランプ、
    // 先頭 0 の値を $(( )) が読む前に必要な 10 進数への変換。
    const start = run.indexOf(
      'SALVAGE_ELAPSED_PERCENT="${SALVAGE_ELAPSED_PERCENT_VAR:-}"',
    );
    const clamp = run.indexOf(
      'if [ "$SALVAGE_ELAPSED_PERCENT" -gt 100 ]',
      start,
    );
    const end = run.indexOf('\nfi', clamp) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(clamp).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(clamp);
    const block = run.slice(start, end);
    const parsePct = (value) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nprintf '%s' "$SALVAGE_ELAPSED_PERCENT"`,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, SALVAGE_ELAPSED_PERCENT_VAR: value },
        },
      );
    expect(parsePct('30')).toBe('30');
    expect(parsePct('')).toBe('50');
    expect(parsePct('abc')).toBe('50');
    expect(parsePct('150')).toBe('100');
    expect(parsePct('08')).toBe('8');
    expect(parsePct('050')).toBe('50');
    expect(parsePct('0050')).toBe('50');
    expect(parsePct('000')).toBe('0');
    expect(parsePct('1000')).toBe('100');
    // Bash wraps >= 2^63 silently: 2^63 read as a huge negative and 2^64
    // as exactly 0 — both made a one-second-old attempt KEEP, i.e. never
    // cede. The digit-count bound runs BEFORE the arithmetic.
    //
    // 日本語
    // bash は 2^63 以上を黙ってラップアラウンドする: 2^63 は巨大な負数、2^64 はちょうど 0 と読まれ
    // — どちらも 1 秒しか経っていない試行を KEEP、つまり決して譲らないようにしていた。
    // 桁数の上限チェックは算術より「前」に走る。
    expect(parsePct('9223372036854775808')).toBe('100');
    expect(parsePct('18446744073709551616')).toBe('100');
  });

  it('skips a queued run whose event head went stale before review-pr spends setup', () => {
    // With cancel-in-progress scoped to `closed`, a synchronize run can wait
    // PENDING behind an in-flight review and outlive its own head; the delay
    // job's re-check is the cheap exit before review-pr's runner setup.
    //
    // 日本語
    // cancel-in-progress を `closed` に限定したので、synchronize の実行は実行中のレビューの後ろで
    // PENDING のまま待ち、自身の head より長生きし得る。
    // delay ジョブの再確認は、review-pr のランナー準備より前の安価な出口。
    const delay = doc.jobs['delay-automatic-review'].steps.find(
      (s) => s.id === 'pr_state',
    );
    expect(delay.env.EVENT_HEAD_SHA).toBe(
      '${{ github.event.pull_request.head.sha }}',
    );
    expect(delay.run).toContain('while this run queued');
    expect(delay.run).toContain('should_review=false');
    // The comparison direction is load-bearing — a one-keystroke
    // `!=` → `=` flip makes every run whose head did NOT move skip
    // itself, silently ending all delayed automatic reviews — so pin
    // the condition verbatim, not just its echo strings.
    //
    // 日本語
    // 比較の向きが重要 — 1 文字の `!=` → `=` の反転で、head が動いて「いない」
    // すべての実行が自分をスキップし、遅延自動レビューが黙って全部止まる — ので、
    // echo の文字列だけでなく条件そのものを逐語で固定する。
    expect(delay.run).toContain(
      'if [ -n "$EVENT_HEAD_SHA" ] && [ -n "$current_head" ] && [ "$current_head" != "$EVENT_HEAD_SHA" ]; then',
    );
  });

  // The replay stub still serves the reviews/runs lookups the PRE-removal
  // step used to make (running the served --jq programs through real jq),
  // so the attack shape below runs the old dedup path on the pre-round
  // workflow and fails there; hosts without jq skip honestly (the suite's
  // hasJq convention).
  //
  // 日本語
  // replay スタブは、削除「前」のステップが行っていた reviews/runs
  // の検索に引き続き答える（提供する --jq プログラムを本物の jq で実行）。そのため下の攻撃の形は、
  // ラウンド前のワークフローでは古い重複排除経路を走って失敗する。jq
  // の無いホストは正直にスキップする（スイートの hasJq の慣例）。
  const delayStepHasJq = (() => {
    try {
      execFileSync('jq', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!delayStepHasJq)(
    'reviews a delayed run even when the live head carries a posted bot review (dedup removed, R13-1)',
    () => {
      // The head-level dedup skipped a delayed run when the live head
      // carried a bot-review ledger anchor corroborated by a successful
      // run of this workflow. The reviewed agent authors every input that
      // lookup had — the marker sha and commit_id are caller-supplied on
      // POST reviews, and cede/skip/docs-only runs make "a successful run"
      // true without any posting — so a forged anchor plus one
      // posting-less green run skipped the head's review permanently. The
      // lookup's own arithmetic ranked a missed dedup (one duplicate
      // review) as cheap and a false skip (one lost review) as dear, so
      // the dedup is gone instead of growing another guard.
      //
      // 日本語
      // head 単位の重複排除は、現在 head に、
      // このワークフローの成功実行で裏付けられたボットレビューの ledger アンカーがあると、
      // 遅延実行をスキップしていた。
      // しかしその検索の入力はすべてレビュー対象エージェントが作れる — マーカーの sha と commit_id
      // は POST reviews で呼び出し側が指定でき、cede/skip/docs-only の実行は
      // 何も投稿せずに「成功した実行」を真にする — ので、偽造アンカー + 投稿なしの緑の実行 1 つで、
      // その head のレビューが永久にスキップされた。
      // 検索自身の損得計算では、重複排除の取りこぼし（重複レビュー 1 つ）は安く、
      // 誤スキップ（レビュー 1 つの喪失）は高い。
      // だからガードを増やすのではなく重複排除を取り除いた。
      const delay = doc.jobs['delay-automatic-review'].steps.find(
        (s) => s.id === 'pr_state',
      );
      // The step no longer queries reviews or runs — the only lookup left
      // is the state/draft/head re-check — and the corroboration's
      // actions:read permission left with it.
      //
      // 日本語
      // ステップはもう reviews も runs も問い合わせない — 残る検索は state/draft/head の再確認だけ
      // — そして裏付けに使っていた actions:read 権限もそれとともに外れた。
      expect(delay.run).not.toContain('pulls/${PR_NUMBER}/reviews');
      expect(delay.run).not.toContain('actions/runs');
      expect(delay.run).not.toContain('qwen-review-ledger');
      expect(
        doc.jobs['delay-automatic-review'].permissions.actions,
      ).toBeUndefined();
      const H = 'a'.repeat(40);
      const OTHER = 'b'.repeat(40);
      const ledgerFor = (sha) =>
        `findings posted <!-- qwen-review-ledger {"v":1,"round":2,"findings":[{"id":"R1-1","sev":"C"}],"sha":"${sha}"} -->`;
      const runDelayStep = ({
        currentHead = H,
        eventHead = H,
        reviews = [],
        apiStatus = 0,
        prState = 'OPEN',
        runPaths = [],
        runsStatus = 0,
      }) => {
        const dir = mkdtempSync(join(tmpdir(), 'review-delay-'));
        try {
          const bin = join(dir, 'bin');
          mkdirSync(bin);
          writeFileSync(
            join(bin, 'gh'),
            [
              '#!/bin/bash',
              'if [ "${1:-}" = "pr" ]; then',
              `  printf '%s\\tfalse\\t%s\\n' "$STUB_PR_STATE" "$STUB_CURRENT_HEAD"`,
              '  exit 0',
              'fi',
              'if [ "${1:-}" = "api" ]; then',
              '  shift',
              '  endpoint="$1"',
              '  filter=""',
              '  while [ $# -gt 0 ]; do',
              '    case "$1" in',
              '      --jq) filter="$2"; shift 2 ;;',
              '      --paginate) shift ;;',
              '      --*) echo "unknown flag: $1" >&2; exit 1 ;;',
              '      *) shift ;;',
              '    esac',
              '  done',
              '  case "$endpoint" in',
              '    *actions/runs*)',
              '      if [ "${STUB_RUNS_STATUS:-0}" != "0" ]; then',
              '        echo "gh api failed" >&2',
              '        exit "$STUB_RUNS_STATUS"',
              '      fi',
              `      printf '%s' "$STUB_RUNS" | jq -r "$filter"`,
              '      exit 0',
              '      ;;',
              '    *)',
              `      printf '%s' "$STUB_REVIEWS" | jq -r "$filter"`,
              '      exit "$STUB_API_STATUS"',
              '      ;;',
              '  esac',
              'fi',
              'exit 1',
            ].join('\n') + '\n',
          );
          chmodSync(join(bin, 'gh'), 0o755);
          const out = join(dir, 'gho');
          const summary = join(dir, 'gss');
          writeFileSync(out, '');
          writeFileSync(summary, '');
          execFileSync('bash', ['-c', delay.run], {
            encoding: 'utf8',
            timeout: 30_000,
            env: {
              ...process.env,
              PATH: `${bin}:${process.env.PATH}`,
              GITHUB_REPOSITORY: 'o/r',
              PR_NUMBER: '7',
              EVENT_HEAD_SHA: eventHead,
              GITHUB_OUTPUT: out,
              GITHUB_STEP_SUMMARY: summary,
              STUB_PR_STATE: prState,
              STUB_CURRENT_HEAD: currentHead,
              STUB_REVIEWS: JSON.stringify(reviews),
              STUB_API_STATUS: String(apiStatus),
              STUB_RUNS: JSON.stringify({
                workflow_runs: runPaths.map((path) => ({ path })),
              }),
              STUB_RUNS_STATUS: String(runsStatus),
            },
          });
          return {
            outputs: readFileSync(out, 'utf8'),
            summary: readFileSync(summary, 'utf8'),
          };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      // The attack shape: an anchored bot review (marker sha == commit_id
      // == live head) corroborated by a green run of this workflow — the
      // exact shape a ceded, delay-skipped, or docs-only run records
      // without any posting. The pre-removal step skipped here
      // (should_review=false) — the permanent suppression R13-1 proved;
      // the head is reviewed instead, at the cost of one possible
      // duplicate review.
      //
      // 日本語
      // 攻撃の形: このワークフローの緑の実行で裏付けられた、アンカー付きのボットレビュー（マーカー
      // sha == commit_id == 現在 head）— 譲渡・遅延スキップ・docs-only の実行が
      // 何も投稿せずに記録するまさにその形。
      // 削除前のステップはここでスキップしていた（should_review=false）— R13-1 が証明した永久抑止。
      // 今は代わりに head がレビューされる。代償は重複レビュー 1 つの可能性。
      const attackShape = runDelayStep({
        reviews: [
          { user: { login: botLogin }, body: ledgerFor(H), commit_id: H },
        ],
        runPaths: ['.github/workflows/qwen-code-pr-review.yml'],
      });
      expect(attackShape.outputs).toContain('should_review=true');
      expect(attackShape.summary).not.toContain('already carries');
      // Controls: the state guards keep their shape.
      // 対照: state のガードは形を保つ。
      expect(
        runDelayStep({ currentHead: OTHER, eventHead: H }).outputs,
      ).toContain('should_review=false');
      expect(runDelayStep({ prState: 'MERGED' }).outputs).toContain(
        'should_review=false',
      );
    },
  );
});

// 【補足】レビューモデルのカナリア振り分け: PR 番号のバケットで一部の PR
// だけ別モデル/別エンドポイントにルーティングするロジックを、本物の bash 断片を実行して検証する。
describe('review model canary routing', () => {
  const run = runReviewStep();

  it('wires the three model variables instead of pinning OPENAI_MODEL', () => {
    const step = parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.name === 'Run review',
    );
    expect(step.env.REVIEW_MODEL_DEFAULT).toBe(
      '${{ vars.QWEN_PR_REVIEW_MODEL }}',
    );
    expect(step.env.REVIEW_MODEL_CANARY).toBe(
      '${{ vars.QWEN_PR_REVIEW_MODEL_CANARY }}',
    );
    expect(step.env.REVIEW_MODEL_CANARY_PERCENT).toBe(
      '${{ vars.QWEN_PR_REVIEW_MODEL_CANARY_PERCENT }}',
    );
    // The canary cohort's optional endpoint pair: the URL is a variable,
    // the key is a secret, and neither is pinned into the script.
    //
    // 日本語
    // カナリア（canary）コホートの任意のエンドポイントのペア: URL は変数、キーはシークレットで、
    // どちらもスクリプトに固定されない。
    // 【補足】canary rollout: 一部の PR だけ別モデル/別エンドポイントでレビューし、
    // 問題なければ割合を増やす段階的展開。
    expect(step.env.REVIEW_BASE_URL_CANARY).toBe(
      '${{ vars.QWEN_PR_REVIEW_BASE_URL_CANARY }}',
    );
    expect(step.env.REVIEW_API_KEY_CANARY).toBe(
      '${{ secrets.REVIEW_OPENAI_API_KEY_CANARY }}',
    );
    // The runner class is wired from the runner context (not pinned), so the
    // endpoint override can gate itself to the self-hosted pool.
    //
    // 日本語
    // ランナー種別はランナーコンテキストから配線される（固定ではない）ので、
    // エンドポイントの上書きは自分でセルフホストプールに限定できる。
    expect(step.env.RUNNER_ENVIRONMENT).toBe('${{ runner.environment }}');
    // The env no longer carries the model itself: a literal there would make
    // every split a workflow edit, which is the thing a rollout must not need.
    //
    // 日本語
    // env はもうモデル自体を持たない: そこにリテラルがあると、
    // 割合を変えるたびにワークフロー編集が必要になり、それはロールアウトで不要であるべきこと。
    expect(step.env.OPENAI_MODEL).toBeUndefined();

    // Selection runs before --model is built, and the run announces its
    // cohort: the model is recorded nowhere else a later comparison could
    // read it, so without the notice a rollout leaves no trace of which model
    // served a given review.
    //
    // 日本語
    // 選択は --model を組み立てる前に走り、実行はコホートを告知する:
    // モデルは後で比較に読める場所に他に記録されないので、告知が無いと、
    // どのモデルがどのレビューを担当したかロールアウトの痕跡が残らない。
    const select = run.indexOf('REVIEW_COHORT=default');
    expect(select).toBeGreaterThan(-1);
    expect(select).toBeLessThan(run.indexOf('MODEL_ARGS=()'));
    expect(run.indexOf('::notice title=Review model::')).toBeGreaterThan(
      select,
    );
  });

  it('buckets by PR number and stays inside the configured percent', () => {
    const start = run.indexOf('canary_percent_effective() {');
    const end = run.indexOf('OPENAI_MODEL="${REVIEW_MODEL_DEFAULT:-}"', start);
    const block = run.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const pick = (defaultModel, canaryModel, percent, pr) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nif [ "$REVIEW_COHORT" = canary ]; then printf '%s' "$REVIEW_MODEL_CANARY"; else printf '%s' "$REVIEW_MODEL_DEFAULT"; fi`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            REVIEW_MODEL_DEFAULT: defaultModel,
            REVIEW_MODEL_CANARY: canaryModel,
            REVIEW_MODEL_CANARY_PERCENT: percent,
            PR_NUMBER: pr,
          },
        },
      ).trim();

    // Off unless a percent is set: merging this changes nothing, which is
    // what makes the rollout a variable change and its revert one too.
    //
    // 日本語
    // 割合が設定されない限りオフ: これをマージしても何も変わらない。
    // だからロールアウトは変数の変更で行え、取り消しも同じく変数の変更で済む。
    for (const percent of ['', '0', 'abc']) {
      expect(pick('main', 'canary', percent, '12345')).toBe('main');
    }
    // No canary model, no split, however high the percent goes.
    // カナリアのモデルが無ければ、割合をどれだけ上げても分割しない。
    expect(pick('main', '', '100', '12345')).toBe('main');
    expect(pick('main', 'canary', '100', '12345')).toBe('canary');

    // Whole buckets only, measured as an effect: at 10%, sweep the full
    // bucket range and pin exactly which PRs are selected. This dominates a
    // single boundary pair, and two identical calls are self-equality.
    //
    // 日本語
    // バケット単位のみで、効果として測る: 10% で全バケット範囲をスイープし、どの PR
    // が選ばれるかを正確に固定する。これは境界のペア 1 つより強く、同じ呼び出し 2
    // 回は自己同一性にすぎない。
    const canaried = execFileSync(
      'bash',
      [
        '-c',
        `set -euo pipefail\nREVIEW_MODEL_CANARY=canary\nREVIEW_MODEL_CANARY_PERCENT=10\nfor PR_NUMBER in {12300..12399}; do\n${block}\nif [ "$REVIEW_COHORT" = canary ]; then echo "$PR_NUMBER"; fi; done`,
      ],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    expect(canaried).toEqual(
      Array.from({ length: 10 }, (_, index) => String(12300 + index * 10)),
    );
    for (const decade of [12300, 12310]) {
      for (let bucket = 0; bucket < 10; bucket++) {
        expect(pick('main', 'canary', '80', String(decade + bucket))).toBe(
          bucket < 8 ? 'canary' : 'main',
        );
      }
    }

    // Repository-variable typos fail toward off, never toward full rollout.
    // One row per clamp step; deleting that step alone flips its row. The
    // 20-digit value is the digit bound's: bash wraps it to 50.
    //
    // 日本語
    // リポジトリ変数のタイプミスはフルロールアウトではなくオフ側に倒れる。クランプの段階ごとに 1
    // 行。その段階だけを削除すると、その行が反転する。
    // 20 桁の値は桁数上限用: bash はそれを 50 にラップアラウンドする。
    expect(pick('main', 'canary', '08', '12307')).toBe('canary');
    expect(pick('main', 'canary', '08', '12308')).toBe('main');
    expect(pick('main', 'canary', '0050', '12324')).toBe('canary');
    expect(pick('main', 'canary', '250', '12399')).toBe('main');
    expect(pick('main', 'canary', '18446744073709551666', '12300')).toBe(
      'main',
    );

    // A PR number that cannot be read keeps the default rather than guessing.
    // 読み取れない PR 番号は推測せず既定のままにする。
    expect(pick('main', 'canary', '100', '')).toBe('main');
    expect(pick('main', 'canary', '100', 'x123')).toBe('main');
  });

  // The rows above supply their own positional arguments, so they cannot see
  // the four the workflow actually passes: transposing the default and canary
  // arguments inverts the rollout, and swapping PR_NUMBER for a per-run value
  // loses the bucket entirely — both with every row above still green. Slice
  // the real block (helper, router, trim, call site, endpoint override,
  // notice, MODEL_ARGS) and execute it with the values the step's `env:`
  // supplies.
  //
  // 日本語
  // 上の行は自分で位置引数を与えるので、ワークフローが実際に渡す 4 つは見えない:
  // 既定とカナリアの引数を入れ替えるとロールアウトが反転し、
  // PR_NUMBER を実行ごとの値に入れ替えるとバケットが完全に失われる —
  // どちらも上の行はすべて緑のまま。
  // 本物のブロック（ヘルパー、ルーター、trim、呼び出し箇所、エンドポイント上書き、告知、
  // MODEL_ARGS）を切り出し、ステップの `env:` が与える値で実行する。
  it('routes and reports at the real call site, not a paraphrase of it', () => {
    const start = run.indexOf('canary_percent_effective() {');
    const notice = run.indexOf('echo "::notice title=Review model::');
    const args = run.indexOf('MODEL_ARGS=()', notice);
    const end = run.indexOf('\nfi', args) + '\nfi'.length;
    expect(start).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(start);
    expect(args).toBeGreaterThan(notice);
    expect(end).toBeGreaterThan(args);
    // The step logs the pre-override host under its own label; reverting that
    // rename would report a same-named value the notice no longer means.
    //
    // 日本語
    // ステップは上書き前のホストを専用のラベルでログに出す。その名前変更を戻すと、
    // 告知がもう意味しない同名の値を報告してしまう。
    expect(run).toContain('echo "initial_openai_host=${openai_host}"');
    expect(run).not.toContain('echo "openai_host=${openai_host}"');
    // The notice derives its endpoint host from openai_base_host(), which the
    // workflow defines above configure_qwen_network — outside this slice, and
    // shared with the proxy bypass. Deleting that helper must fail here.
    //
    // 日本語
    // 告知はエンドポイントのホストを openai_base_host() から導出する。この関数はワークフローが
    // configure_qwen_network より上で定義しており、この切り出しの外にあり、
    // プロキシ迂回とも共有されている。そのヘルパーを削除したらここで失敗しなければならない。
    const helperStart = run.indexOf('openai_base_host() {');
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = run.indexOf('\n}', helperStart) + '\n}'.length;
    const block = `${run.slice(helperStart, helperEnd)}\n${run.slice(start, end)}`;

    // GITHUB_RUN_ID is pinned so the fourth argument cannot be swapped for a
    // per-run value unnoticed: 9999999 % 10 = 9 is outside every percent a
    // case below configures, so such a swap routes to the default model.
    //
    // 日本語
    // GITHUB_RUN_ID を固定するので、4 番目の引数が実行ごとの値に入れ替えられても気づける: 9999999
    // % 10 = 9 は下のどのケースが設定する割合にも入らないので、
    // そのような入れ替えは既定モデルに振り分けられる。
    const serve = (canary, percent, pr) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nprintf '%s' "$OPENAI_MODEL|${'${MODEL_ARGS[*]-}'}"`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            REVIEW_MODEL_DEFAULT: 'default-model',
            REVIEW_MODEL_CANARY: canary,
            REVIEW_MODEL_CANARY_PERCENT: percent,
            OPENAI_BASE_URL: 'https://default.example.com/v1',
            OPENAI_API_KEY: 'default-key',
            REVIEW_BASE_URL_CANARY: '',
            REVIEW_API_KEY_CANARY: '',
            PR_NUMBER: pr,
            GITHUB_RUN_ID: '9999999',
          },
        },
      );

    // 12300 % 10 = 0 is inside a 10% split; 12301 % 10 = 1 is not. The
    // notice's model field is anchored — a bare 'canary' check is satisfied
    // by the percent suffix even when the model field is wrong.
    //
    // 日本語
    // 12300 % 10 = 0 は 10% の分割に入り、12301 % 10 = 1 は入らない。
    // 告知のモデル欄はアンカー付きで照合する — 素の 'canary' チェックだと、
    // モデル欄が間違っていても割合の接尾辞で満たされてしまう。
    expect(serve('canary-model', '10', '12300')).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|--model canary-model',
    );
    expect(serve('canary-model', '10', '12301')).toBe(
      '::notice title=Review model::default-model (PR #12301, canary 10%, bucket 1/10, cohort default, endpoint default.example.com)\n' +
        'default-model|--model default-model',
    );

    // A percent that is not a multiple of ten switches the bucket count to
    // 100, so a notice hard-coding the count prints a bucket the split never
    // used: 12387 % 100 = 87 is outside 8%, 12307 % 100 = 7 is inside it.
    //
    // 日本語
    // 10 の倍数でない割合はバケット数を 100 に切り替えるので、
    // 数をハードコードした告知は分割が使わなかったバケットを出力してしまう:
    // 12387 % 100 = 87 は 8% の外、12307 % 100 = 7 は内。
    expect(serve('canary-model', '8', '12387')).toBe(
      '::notice title=Review model::default-model (PR #12387, canary 8%, bucket 87/100, cohort default, endpoint default.example.com)\n' +
        'default-model|--model default-model',
    );
    expect(serve('canary-model', '8', '12307')).toBe(
      '::notice title=Review model::canary-model (PR #12307, canary 8%, bucket 7/100, cohort canary, endpoint default.example.com)\n' +
        'canary-model|--model canary-model',
    );

    // The notice reports the percent the router APPLIED, not the configured
    // one. Both of these clamp to off, so the raw variable would announce a
    // canary cohort that never ran — '10 ' is the silent spelling, since
    // nothing about `canary 10 %` looks malformed.
    //
    // 日本語
    // 告知はルーターが「適用した」割合を報告し、設定値ではない。どちらもオフにクランプされるので、
    // 生の変数だと実行されなかったカナリアコホートを告知してしまう
    // — '10 ' は気づきにくい綴りで、`canary 10 %` は一見どこもおかしくない。
    for (const percent of ['250', '10 ']) {
      expect(serve('canary-model', percent, '12309')).toBe(
        `::notice title=Review model::default-model (PR #12309, canary 0%, bucket 9/10, cohort default, endpoint default.example.com)\n` +
          'default-model|--model default-model',
      );
    }

    // A padded canary name must not reach --model verbatim: the provider
    // rejects it and that failure is terminal for the whole cohort. Trimming
    // still leaves whitespace-only meaning "no split", not an invented one.
    //
    // 日本語
    // 空白付きのカナリア名がそのまま --model に届いてはならない: プロバイダーはそれを拒否し、
    // その失敗はコホート全体にとって致命的。
    // trim しても空白だけの値は「分割なし」を意味し、作り出された分割にはならない。
    expect(serve(' canary-model ', '100', '12345')).toBe(
      '::notice title=Review model::canary-model (PR #12345, canary 100%, bucket 5/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|--model canary-model',
    );
    expect(serve('   ', '100', '12345')).toBe(
      '::notice title=Review model::default-model (PR #12345, canary 100%, bucket 5/10, cohort default, endpoint default.example.com)\n' +
        'default-model|--model default-model',
    );
  });

  // The endpoint override lives inside the same sliced block, so the real
  // call site is exercised again — with the base endpoint env present this
  // time, plus per-row canary URL/key. The override must never leak the
  // default key to another provider, and must never touch the default
  // cohort's endpoint.
  //
  // 日本語
  // エンドポイント上書きは同じ切り出しブロックの中にあるので、本物の呼び出し箇所を再び通す —
  // 今回はベースのエンドポイント env があり、行ごとにカナリアの URL/キーもある。
  // 上書きは既定のキーを別のプロバイダーに漏らしてはならず、
  // 既定コホートのエンドポイントにも決して触れてはならない。
  it('moves the endpoint only for the canary cohort, and only with its own key', () => {
    const start = run.indexOf('canary_percent_effective() {');
    const notice = run.indexOf('echo "::notice title=Review model::');
    const args = run.indexOf('MODEL_ARGS=()', notice);
    const end = run.indexOf('\nfi', args) + '\nfi'.length;
    const helperStart = run.indexOf('openai_base_host() {');
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = run.indexOf('\n}', helperStart) + '\n}'.length;
    const block = `${run.slice(helperStart, helperEnd)}\n${run.slice(start, end)}`;

    const serve = (
      canary,
      percent,
      pr,
      canaryUrl,
      canaryKey,
      dflt,
      runnerEnv,
    ) =>
      execFileSync(
        'bash',
        [
          '-c',
          `set -euo pipefail\n${block}\nprintf '%s' "$OPENAI_MODEL|$REVIEW_COHORT|$OPENAI_BASE_URL|$OPENAI_API_KEY"`,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            REVIEW_MODEL_DEFAULT: dflt ?? 'default-model',
            REVIEW_MODEL_CANARY: canary,
            REVIEW_MODEL_CANARY_PERCENT: percent,
            PR_NUMBER: pr,
            OPENAI_BASE_URL: 'https://default.example.com/v1',
            OPENAI_API_KEY: 'default-key',
            REVIEW_BASE_URL_CANARY: canaryUrl ?? '',
            REVIEW_API_KEY_CANARY: canaryKey ?? '',
            // The endpoint override is gated to the self-hosted pool; the
            // rows below exercise that pool unless they name another class.
            //
            // 日本語
            // エンドポイント上書きはセルフホストプールに限定されている。下の行は、
            // 別の種別を指定しない限りそのプールを通す。
            RUNNER_ENVIRONMENT: runnerEnv ?? 'self-hosted',
          },
        },
      );

    // Full pair configured: the canary cohort moves model, URL and key
    // together. 12300 % 10 = 0 is inside the 10% split.
    //
    // 日本語
    // ペアが完全に設定されている: カナリアコホートはモデル・URL・キーを一緒に移す。12300 % 10 = 0
    // は 10% の分割に入る。
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'https://canary.example.com/v1',
        'canary-key',
      ),
    ).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint canary.example.com)\n' +
        'canary-model|canary|https://canary.example.com/v1|canary-key',
    );

    // A canary URL without its own key must not receive the default key:
    // the cohort degrades to the default model and endpoint, with a warning.
    //
    // 日本語
    // 自分のキーを持たないカナリア URL に既定のキーを渡してはならない:
    // コホートは警告付きで既定のモデルとエンドポイントに縮退する。
    const noKey = serve(
      'canary-model',
      '10',
      '12300',
      'https://canary.example.com/v1',
      undefined,
    );
    expect(noKey).toBe(
      '::warning::canary endpoint unusable (REVIEW_OPENAI_API_KEY_CANARY missing or QWEN_PR_REVIEW_BASE_URL_CANARY unparseable); falling back to the default cohort.\n' +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // A key without a URL is inert: the model split still applies, the
    // endpoint stays with the default gateway.
    //
    // 日本語
    // URL の無いキーは効果を持たない: モデルの分割はそのまま適用され、
    // エンドポイントは既定のゲートウェイのまま。
    expect(serve('canary-model', '10', '12300', undefined, 'canary-key')).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|canary|https://default.example.com/v1|default-key',
    );

    // The default cohort never touches the canary endpoint, even when the
    // pair is fully configured. 12301 % 10 = 1 is outside the 10% split.
    //
    // 日本語
    // 既定コホートは、ペアが完全に設定されていてもカナリアのエンドポイントに決して触れない。12301
    // % 10 = 1 は 10% の分割の外。
    expect(
      serve(
        'canary-model',
        '10',
        '12301',
        'https://canary.example.com/v1',
        'canary-key',
      ),
    ).toBe(
      '::notice title=Review model::default-model (PR #12301, canary 10%, bucket 1/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // Same model on both cohorts (a pure endpoint quota split): the bucket
    // decides, names no longer matter. 12307 % 10 = 7 is inside 80%.
    //
    // 日本語
    // 両コホートで同じモデル（純粋にエンドポイントのクォータを分ける場合）: バケットが決め、
    // 名前はもう関係ない。12307 % 10 = 7 は 80% の内。
    expect(
      serve(
        'same-model',
        '80',
        '12307',
        'https://username:password@canary.example.com/v1?token=secret',
        'canary-key',
        'same-model',
      ),
    ).toBe(
      '::notice title=Review model::same-model (PR #12307, canary 80%, bucket 7/10, cohort canary, endpoint canary.example.com)\n' +
        'same-model|canary|https://username:password@canary.example.com/v1?token=secret|canary-key',
    );

    // ...and the same-model split still respects the bucket boundary:
    // 12308 % 10 = 8 is outside an 80% split, so no override.
    //
    // 日本語
    // …そして同じモデルの分割でもバケットの境界は守る: 12308 % 10 = 8 は 80% の分割の外なので、
    // 上書きしない。
    expect(
      serve(
        'same-model',
        '80',
        '12308',
        'https://canary.example.com/v1',
        'canary-key',
        'same-model',
      ),
    ).toBe(
      '::notice title=Review model::same-model (PR #12308, canary 80%, bucket 8/10, cohort default, endpoint default.example.com)\n' +
        'same-model|default|https://default.example.com/v1|default-key',
    );

    // An unparseable canary URL degrades like a missing key.
    // parse できないカナリア URL は、キーが無い場合と同様に縮退する。
    const badUrl = serve(
      'canary-model',
      '10',
      '12300',
      'not a url',
      'canary-key',
    );
    expect(badUrl).toBe(
      '::warning::canary endpoint unusable (REVIEW_OPENAI_API_KEY_CANARY missing or QWEN_PR_REVIEW_BASE_URL_CANARY unparseable); falling back to the default cohort.\n' +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // The endpoint override is gated to the self-hosted pool: the canary
    // gateway (CN MaaS) is unreachable from GitHub-hosted runners, the lane
    // fork-PR reviews route to (2026-11-28, runs 46091896299 / 46091914221).
    // A fully-configured pair on a hosted runner keeps the default cohort,
    // and the warning records the runner.environment it resolved. The
    // self-hosted apply is the first row above; these rows name the class as
    // the seventh argument so one harness covers every runner class.
    //
    // 日本語
    // エンドポイント上書きはセルフホストプールに限定されている: カナリアのゲートウェイ（CN MaaS）
    // は、フォーク PR のレビューが回る GitHub ホスト型ランナーからは到達できない
    // （2026-11-28、run 46091896299 / 46091914221）。
    // ホスト型ランナー上の完全設定のペアは既定コホートのままで、警告は解決した runner.environment
    // を記録する。
    // セルフホストでの適用は上の最初の行。これらの行は 7 番目の引数で種別を指定し、1
    // つのハーネスですべてのランナー種別をカバーする。
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'https://canary.example.com/v1',
        'canary-key',
        undefined,
        'github-hosted',
      ),
    ).toBe(
      "::warning::canary endpoint is served only to the self-hosted pool; runner.environment='github-hosted' cannot reach it, falling back to the default cohort.\n" +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // Fail-closed: an unset runner class also keeps the default, and the
    // warning names the unset class rather than claiming an observed one.
    //
    // 日本語
    // 失敗時は閉じる（fail-closed）: ランナー種別が未設定でも既定のままで、
    // 警告は観測した種別を主張せず、未設定であることを示す。
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'https://canary.example.com/v1',
        'canary-key',
        undefined,
        '',
      ),
    ).toBe(
      "::warning::canary endpoint is served only to the self-hosted pool; runner.environment='<unset>' cannot reach it, falling back to the default cohort.\n" +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // Key/URL validity is checked before the runner gate, so a misconfigured
    // pair reports the specific "unusable" reason even on a hosted runner.
    //
    // 日本語
    // キー/URL の妥当性はランナーゲートより前にチェックされるので、
    // 設定ミスのペアはホスト型ランナー上でも具体的な「unusable」の理由を報告する。
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        'not a url',
        'canary-key',
        undefined,
        'github-hosted',
      ),
    ).toBe(
      '::warning::canary endpoint unusable (REVIEW_OPENAI_API_KEY_CANARY missing or QWEN_PR_REVIEW_BASE_URL_CANARY unparseable); falling back to the default cohort.\n' +
        '::notice title=Review model::default-model (PR #12300, canary 10%, bucket 0/10, cohort default, endpoint default.example.com)\n' +
        'default-model|default|https://default.example.com/v1|default-key',
    );

    // A model-only canary (no canary URL) is untouched by the gate: the model
    // split still applies on a hosted runner, over the reachable default
    // gateway.
    //
    // 日本語
    // モデルだけのカナリア（カナリア URL 無し）はゲートの影響を受けない: ホスト型ランナー上でも、
    // 到達可能な既定ゲートウェイでモデル分割が適用される。
    expect(
      serve(
        'canary-model',
        '10',
        '12300',
        undefined,
        undefined,
        undefined,
        'github-hosted',
      ),
    ).toBe(
      '::notice title=Review model::canary-model (PR #12300, canary 10%, bucket 0/10, cohort canary, endpoint default.example.com)\n' +
        'canary-model|canary|https://default.example.com/v1|default-key',
    );
  });
});

// 【補足】「Clean stale agent state」ステップで、前回の実行が残したエージェントホーム（qwen-home）
// を回収できないとき、sudo 削除 → chown → 隔離（rename）の順で対処するガードを検証する（#16616）。
describe('stale agent-home reclaim guard (#16616)', () => {
  const cleanStep = () =>
    parse(workflow).jobs['review-pr'].steps.find(
      (s) => s.name === 'Clean stale agent state',
    ).run;

  // The guard block ends before the stage-draft sweep; slicing keeps the
  // executed body to the agent-home logic so the fixture needs no git tree.
  //
  // 日本語
  // ガードブロックは stage-draft のスイープの前で終わる。
  // 切り出すことで実行する本体をエージェントホームのロジックに限定し、フィクスチャに git
  // ツリーを不要にする。
  const guardBody = () => {
    const run = cleanStep();
    const end = run.indexOf('rm -f /tmp/stage-*.md');
    expect(end).toBeGreaterThan(-1);
    return run.slice(0, end);
  };

  const runGuard = (
    runnerTemp,
    {
      sudoBlocked = false,
      sudoDeletes = false,
      sudoChownRepairs = false,
      chmodBlocked = false,
      binDir,
    } = {},
  ) => {
    binDir = binDir ?? join(runnerTemp, 'stub-bin');
    mkdirSync(binDir, { recursive: true });
    // A chmod that always fails leaves a mode-0555 copy unremovable, which is
    // the shape the drain reports rather than deletes.
    //
    // 日本語
    // 常に失敗する chmod は、モード 0555 のコピーを削除不能のまま残す。これは drain（排出）
    // が削除せず報告する形。
    if (chmodBlocked) {
      const chmodStub = join(binDir, 'chmod');
      writeFileSync(chmodStub, '#!/bin/sh\nexit 1\n');
      chmodSync(chmodStub, 0o755);
    }
    if (sudoBlocked || sudoDeletes || sudoChownRepairs) {
      const sudoStub = join(binDir, 'sudo');
      writeFileSync(
        sudoStub,
        // 'deletes' emulates the reclaim a passwordless-sudo pool member
        // performs: make the target writable for this uid, then delete it.
        // Keyed on the subcommand, because the ladder calls it twice — a stub
        // that deleted on both legs would keep the primary reclaim's case
        // green after that leg was deleted. 'repairs' emulates the fallback's
        // shape instead — the sudo rm leg fails and the chown leg is what
        // hands the directory back, leaving the unprivileged retry to remove
        // it.
        //
        // 日本語
        // 'deletes' はパスワード無し sudo のプールメンバーが行う回収を模す: 対象をこの uid
        // で書き込み可能にしてから削除する。ラダー（段階的手順）はこれを 2 回呼ぶので、
        // サブコマンドで分岐する
        // — 両方の段で削除するスタブだと、その段を削除した後でも主回収のケースが緑のままになる。
        // 'repairs' は代わりにフォールバックの形を模す — sudo rm の段は失敗し、chown
        // の段がディレクトリを返却し、権限の無いリトライがそれを削除する。
        sudoDeletes
          ? '#!/bin/sh\n[ "$2" = rm ] || exit 1\nfor last in "$@"; do :; done\nchmod -R u+rwX "$last" 2>/dev/null || true\nexec rm -rf -- "$last"\n'
          : sudoChownRepairs
            ? '#!/bin/sh\n[ "$2" = rm ] && exit 1\nfor last in "$@"; do :; done\nchmod -R u+rwX "$last"\n'
            : '#!/bin/sh\nexit 1\n',
      );
      chmodSync(sudoStub, 0o755);
    }
    return spawnSync('bash', ['-c', guardBody()], {
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        ...(sudoBlocked || sudoDeletes || sudoChownRepairs || chmodBlocked
          ? { PATH: `${binDir}:/usr/bin:/bin` }
          : {}),
      },
      encoding: 'utf8',
    });
  };

  // A same-parent rename of a mode-0555 directory needs only the parent's
  // write bit on Linux; BSD-derived kernels also rewrite the moved
  // directory's `..` entry and answer EACCES. The review pool is Linux-only,
  // so the case runs where the mechanism it pins actually exists.
  //
  // 日本語
  // モード 0555 のディレクトリを同じ親の中で rename するには、Linux
  // では親の書き込みビットだけで足りる。BSD 系カーネルは移動したディレクトリの `..`
  // エントリも書き換えるので EACCES を返す。
  // レビュープールは Linux のみなので、
  // このケースは固定する仕組みが実際に存在する環境でだけ走らせる。
  const renamesForeignDir = process.platform === 'linux';

  it('reclaims a stale home and leaves a fresh runner-writable one', () => {
    const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
    try {
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{}');
      const out = runGuard(runnerTemp);
      expect(out.status, out.stderr).toBe(0);
      expect(existsSync(join(stale, 'settings.json'))).toBe(false);
      // The fresh home must accept the settings write that killed #16610.
      // 新しいホームは、#16610 を殺した settings の書き込みを受け付けなければならない。
      writeFileSync(join(stale, 'settings.json'), '{}');
    } finally {
      rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  it('fails before checkout when an unlinkable home survives and sudo is unavailable', () => {
    // A read-only parent makes the home unlinkable for this uid without
    // needing a second account; with sudo stubbed out, the guard must
    // exit 1 and name the directory instead of proceeding.
    //
    // 日本語
    // 読み取り専用の親にすれば、2 つ目のアカウント無しでこの uid からホームを unlink 不可にできる。
    // sudo をスタブで潰した状態で、ガードは先に進まず exit 1
    // してディレクトリを名指ししなければならない。
    const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
    const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
    const stale = join(runnerTemp, 'qwen-home');
    mkdirSync(stale);
    chmodSync(runnerTemp, 0o555);
    try {
      const out = runGuard(runnerTemp, { sudoBlocked: true, binDir });
      expect(out.status).toBe(1);
      expect(out.stdout).toContain('stale qwen-home survives cleanup');
      expect(out.stdout).toContain(stale);
      // The read-only parent is what refuses the rename, so the success line
      // must not appear: an ungated echo would tell the operator a leftover
      // was preserved at a path that was never created, right above the
      // ::error:: that aborts the job.
      //
      // 日本語
      // rename を拒否するのは読み取り専用の親なので、成功行は出てはならない: ガードのない echo は、
      // ジョブを中断する ::error:: のすぐ上で、
      // 作られてもいないパスに残骸を保存したと運用者に伝えてしまう。
      expect(out.stdout).not.toContain('moved it to');
    } finally {
      chmodSync(runnerTemp, 0o755);
      rmSync(runnerTemp, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('rejects a fresh home the runner user cannot write AND traverse', () => {
    // -w alone would pass a mode-0600 home; settings.json needs w+x.
    // -w だけだとモード 0600 のホームを通してしまう。settings.json には w+x が必要。
    const run = cleanStep();
    expect(run).toContain('[ ! -w "$QWEN_HOME" ] || [ ! -x "$QWEN_HOME" ]');
    expect(run).toContain('fresh qwen-home is not writable');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'escalates to sudo before quarantining a home rm cannot unlink',
    () => {
      // Rung order is load-bearing: quarantining a home that sudo could have
      // deleted would strand the previous run's home on every review. A
      // mode-0555 directory is unlinkable for this uid but reclaimable by
      // the sudo stub, so the quarantine must not fire.
      //
      // 日本語
      // 段の順序が重要: sudo で削除できたはずのホームを隔離（quarantine）すると、
      // 毎回のレビューで前回の実行のホームが取り残される。
      // モード 0555 のディレクトリはこの uid では unlink できないが sudo スタブなら回収できるので、
      // 隔離は発動してはならない。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{}');
      chmodSync(stale, 0o555);
      try {
        const out = runGuard(runnerTemp, { sudoDeletes: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).not.toContain('moved it to');
        expect(existsSync(join(stale, 'settings.json'))).toBe(false);
        expect(
          readdirSync(runnerTemp).filter((n) =>
            n.startsWith('qwen-home.stale-'),
          ),
        ).toEqual([]);
        // The fresh home must accept the settings write that killed #16610.
        // 新しいホームは、#16610 を殺した settings の書き込みを受け付けなければならない。
        writeFileSync(join(stale, 'settings.json'), '{}');
      } finally {
        if (existsSync(stale)) chmodSync(stale, 0o755);
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced() || !renamesForeignDir)(
    'quarantines a home neither rm nor sudo can delete instead of failing',
    () => {
      // The pool members without passwordless sudo: the job still has write
      // access to RUNNER_TEMP, and a same-parent rename needs only that, so
      // the review proceeds on a fresh home and the leftover is preserved
      // (and named) under a timestamped path.
      //
      // 日本語
      // パスワード無し sudo の無いプールメンバー: ジョブは RUNNER_TEMP
      // への書き込み権限は持っており、同じ親の中での rename にはそれだけで足りるので、
      // レビューは新しいホームで進み、
      // 残骸はタイムスタンプ付きのパスに保存される（そして名指しされる）。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{"tools":{}}');
      chmodSync(stale, 0o555);
      try {
        const out = runGuard(runnerTemp, { sudoBlocked: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('moved it to');
        const quarantine = readdirSync(runnerTemp).find((name) =>
          name.startsWith('qwen-home.stale-'),
        );
        expect(quarantine).toBeTruthy();
        expect(existsSync(join(runnerTemp, quarantine, 'settings.json'))).toBe(
          true,
        );
        writeFileSync(join(stale, 'settings.json'), '{}');
      } finally {
        for (const name of readdirSync(runnerTemp)) {
          try {
            chmodSync(join(runnerTemp, name), 0o755);
          } catch {
            // A quarantined home may already be gone; rm below is best-effort.
            // 隔離したホームは既に無いかもしれない。下の rm はベストエフォート。
          }
        }
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'retries the unlink after the sudo chown fallback hands the home back',
    () => {
      // The chown leg exists for the shape where sudo rm fails but sudo can
      // still take the directory over, leaving the unprivileged retry to
      // remove it. Deleting that leg strands the home and hands the review
      // to the quarantine rung it was not meant to need.
      //
      // 日本語
      // chown の段は、sudo rm は失敗するが sudo でディレクトリを引き取ることはでき、
      // 権限の無いリトライが削除できる形のためにある。
      // その段を削除するとホームが取り残され、本来必要のない隔離の段にレビューを渡してしまう。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{}');
      chmodSync(stale, 0o555);
      try {
        const out = runGuard(runnerTemp, { sudoChownRepairs: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).not.toContain('moved it to');
        expect(existsSync(join(stale, 'settings.json'))).toBe(false);
        writeFileSync(join(stale, 'settings.json'), '{}');
      } finally {
        if (existsSync(stale)) chmodSync(stale, 0o755);
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced() || !renamesForeignDir)(
    'drains an aged quarantine on a later run and spares the rest',
    () => {
      // Production shape: a foreign 0555 home whose own mtime is old. The
      // rung sets it aside without touching that mtime, so run one must
      // leave the copy alone (the sweep runs before the rung), and a later
      // run drains it only after a chmod — a hand-back restores the owner
      // without the write bit.
      //
      // 日本語
      // 本番の形: 自身の mtime が古い、他人所有の 0555 のホーム。隔離の段はその mtime
      // に触れずに脇へ移すので、1 回目の実行はコピーをそのままにし（スイープは段より前に走る）、
      // 後の実行が chmod の後でだけそれを排出する — 返却は書き込みビット無しで所有者を戻すため。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stale = join(runnerTemp, 'qwen-home');
      const keep = join(runnerTemp, 'triage-context');
      const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
      mkdirSync(stale);
      writeFileSync(join(stale, 'settings.json'), '{"tools":{}}');
      utimesSync(stale, fiveHoursAgo, fiveHoursAgo);
      chmodSync(stale, 0o555);
      try {
        const first = runGuard(runnerTemp, { sudoBlocked: true, binDir });
        expect(first.status, first.stderr).toBe(0);
        const quarantine = readdirSync(runnerTemp).find((name) =>
          name.startsWith('qwen-home.stale-'),
        );
        expect(quarantine).toBeTruthy();
        expect(existsSync(join(runnerTemp, quarantine, 'settings.json'))).toBe(
          true,
        );

        // An aged sibling the name filter must spare, and a quarantine a
        // prior run made from a recently written home, which the age gate
        // must spare.
        //
        // 日本語
        // 名前フィルターが残すべき古い兄弟と、
        // 以前の実行が最近書き込まれたホームから作った隔離コピー（経過時間ゲートが残すべきもの）。
        const fresh = 'qwen-home.stale-20260101T000001Z-2';
        mkdirSync(keep);
        utimesSync(keep, fiveHoursAgo, fiveHoursAgo);
        mkdirSync(join(runnerTemp, fresh));

        const second = runGuard(runnerTemp);
        expect(second.status, second.stderr).toBe(0);
        expect(existsSync(join(runnerTemp, quarantine))).toBe(false);
        expect(existsSync(keep)).toBe(true);
        expect(existsSync(join(runnerTemp, fresh))).toBe(true);
        // The live home survives both runs.
        // 使用中のホームは両方の実行を生き延びる。
        expect(existsSync(join(runnerTemp, 'qwen-home'))).toBe(true);
      } finally {
        for (const name of readdirSync(runnerTemp)) {
          try {
            chmodSync(join(runnerTemp, name), 0o755);
          } catch {
            // A drained copy may already be gone.
            // 排出したコピーは既に無いかもしれない。
          }
        }
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'does not follow a planted symlink while repairing mode bits',
    () => {
      // find matches a symlink by name and reports the link's own mtime, and
      // chmod -R follows a symlink operand — so without -type d, anyone able
      // to write RUNNER_TEMP could point this pre-checkout step at a tree
      // outside it.
      //
      // 日本語
      // find は symlink を名前でマッチさせリンク自身の mtime を報告し、chmod -R は symlink
      // のオペランドを辿る — そのため -type d が無いと、
      // RUNNER_TEMP に書き込める誰でも、
      // このチェックアウト前のステップを外部のツリーに向けられてしまう。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const victim = join(
        mkdtempSync(join(tmpdir(), 'qwen-home-victim-')),
        'd',
      );
      const lure = join(runnerTemp, 'qwen-home.stale-20260101T000000Z-3');
      try {
        mkdirSync(victim);
        writeFileSync(join(victim, 'file'), 'x');
        chmodSync(victim, 0o500);
        symlinkSync(victim, lure);
        const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
        lutimesSync(lure, fiveHoursAgo, fiveHoursAgo);
        const out = runGuard(runnerTemp);
        expect(out.status, out.stderr).toBe(0);
        expect(statSync(victim).mode & 0o200).toBe(0);
      } finally {
        chmodSync(victim, 0o755);
        rmSync(victim, { recursive: true, force: true });
        rmSync(runnerTemp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'reports a quarantine the drain could not remove instead of claiming a clean sweep',
    () => {
      // Silence would make "drained" and "never drainable" identical in the
      // log, while every later run re-walks the whole stranded tree.
      //
      // 日本語
      // 黙っていると、ログ上で「排出した」と「排出できなかった」が区別できず、
      // 以後の実行が毎回取り残されたツリー全体を走査し直す。
      const runnerTemp = mkdtempSync(join(tmpdir(), 'qwen-home-guard-'));
      const binDir = mkdtempSync(join(tmpdir(), 'qwen-home-guard-bin-'));
      const stranded = join(runnerTemp, 'qwen-home.stale-20260101T000000Z-4');
      try {
        mkdirSync(stranded);
        writeFileSync(join(stranded, 'settings.json'), '{}');
        const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
        utimesSync(stranded, fiveHoursAgo, fiveHoursAgo);
        chmodSync(stranded, 0o555);
        const out = runGuard(runnerTemp, { chmodBlocked: true, binDir });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stdout).toContain('survived the drain');
        expect(out.stdout).toContain('qwen-home.stale-20260101T000000Z-4');
        expect(existsSync(stranded)).toBe(true);
      } finally {
        if (existsSync(stranded)) chmodSync(stranded, 0o755);
        rmSync(runnerTemp, { recursive: true, force: true });
        rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it('keeps the step header honest about the fail-fast contract', () => {
    const stepIndex = workflow.indexOf("- name: 'Clean stale agent state'");
    const header = workflow.slice(stepIndex - 900, stepIndex);
    expect(header).not.toContain('never fail the job');
    expect(header).toContain('fails the job here, before checkout');
  });
});

// 【補足】セルフホストランナーでレビューの /tmp
// を実行ごとのディレクトリに分離する仕組み（bubblewrap で TMPDIR を /tmp にバインドマウント）と、
// タイムアウト時のプロセスツリー kill、改ざんされた TMPDIR の修復/失敗時の閉鎖を検証する。
describe('review /tmp isolation on self-hosted runners', () => {
  function tmpIsolationHelperSource() {
    const run = runReviewStep();
    const start = run.indexOf('REVIEW_TMP_ISOLATED=0');
    const call = '\nconfigure_review_tmp_isolation\n';
    const end = run.indexOf(call, start) + call.length;
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return run.slice(start, end);
  }

  function offTmpTestBase() {
    const candidates = [process.env.RUNNER_TEMP, tmpdir(), '/var/tmp'];
    for (const candidate of candidates) {
      if (!candidate || !existsSync(candidate)) continue;
      const real = realpathSync(candidate);
      if (real !== '/tmp' && !real.startsWith('/tmp/')) return real;
    }
    throw new Error('Could not find an off-/tmp base directory for test');
  }

  function runTmpIsolationScenario({
    runnerEnvironment = 'self-hosted',
    tmpDirMode = 'plain',
    bwrapMode = 'ok',
    qwenBehavior = 'success',
    plantProxyBin = false,
    breakMkdir = false,
    breakChmod = false,
    realTimeoutEscalation = false,
    attemptTimeoutOverride,
    removeInnerTimeoutMutant = false,
    addForegroundMutant = false,
  } = {}) {
    const dir = realpathSync(
      mkdtempSync(join(offTmpTestBase(), 'review-tmp-iso-')),
    );
    const extraCleanups = [];
    try {
      const bin = join(dir, 'bin');
      const proxyBin = join(dir, 'proxy-bin');
      const workDir = join(dir, 'work');
      const scratch = join(dir, 'qwen-review-scratch.TEST1234');
      const externalTarget = join(dir, 'external-target');
      const bwrapLog = join(dir, 'bwrap.log');
      const timeoutLog = join(dir, 'timeout.log');
      const qwenLog = join(dir, 'qwen.log');
      const qwenPidFile = join(dir, 'qwen.pid');
      const grandchildPidFile = join(dir, 'grandchild.pid');
      const attemptFile = join(dir, 'attempts');
      mkdirSync(bin);
      mkdirSync(proxyBin);
      mkdirSync(workDir);
      mkdirSync(scratch);
      mkdirSync(externalTarget);
      writeFileSync(join(externalTarget, 'keep-me'), 'intact');
      writeFileSync(bwrapLog, '');
      writeFileSync(timeoutLog, '');
      writeFileSync(qwenLog, '');
      writeFileSync(qwenPidFile, '');
      writeFileSync(grandchildPidFile, '');
      writeFileSync(attemptFile, '');

      const writeExe = (parent, name, body) => {
        const p = join(parent, name);
        writeFileSync(p, body);
        chmodSync(p, 0o755);
        return p;
      };

      // In `realTimeoutEscalation` mode, model uutils coreutils timeout 0.10.0:
      // without --foreground it leads a process group (detached: true) and
      // group-TERMs `-child.pid` before escalating SIGKILL to `child.pid`;
      // with --foreground it signals ONLY `child.pid`, leaving descendants
      // alive. And model bubblewrap 0.11.1 (forks child, forwards neither
      // TERM nor KILL).
      //
      // 日本語
      // `realTimeoutEscalation` モードでは uutils coreutils の timeout 0.10.0 を模す: --foreground
      // なしではプロセスグループを率い（detached: true）、
      // `-child.pid` にグループ TERM を送ってから `child.pid` に SIGKILL をエスカレートする。
      // --foreground ありでは `child.pid` にだけシグナルを送り、子孫は生き残る。
      // また bubblewrap 0.11.1 も模す（子を fork し、TERM も KILL も転送しない）。
      // 【補足】bubblewrap（bwrap）は Linux の軽量サンドボックス。/tmp 分離のためにエージェントを
      // bwrap 内で動かしている。
      const realTimeoutBin = realTimeoutEscalation
        ? writeExe(
            bin,
            'timeout',
            `#!/bin/bash\nexec "${process.execPath}" -e '
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(1);
fs.appendFileSync(process.env.TIMEOUT_LOG, args.join(" ") + "\\n");
let i = 0;
let foreground = false;
let killAfterMs = 0;
while (i < args.length && args[i].startsWith("-")) {
  if (args[i] === "--foreground") { foreground = true; i += 1; continue; }
  if (args[i].startsWith("--kill-after=")) {
    killAfterMs = Number.parseFloat(args[i].slice("--kill-after=".length)) * 1000;
    i += 1;
    continue;
  }
  break;
}
const durMs = Number.parseFloat(args[i]) * 1000;
const cmd = args.slice(i + 1);
const child = cp.spawn(cmd[0], cmd.slice(1), {
  stdio: "inherit",
  detached: !foreground,
});
let timedOut = false;
let killed = false;
let killTimer = null;
const termTimer = setTimeout(() => {
  timedOut = true;
  try { process.kill(foreground ? child.pid : -child.pid, "SIGTERM"); } catch {}
  if (killAfterMs > 0) {
    killTimer = setTimeout(() => {
      killed = true;
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }, killAfterMs);
  }
}, durMs);
child.on("exit", (code, sig) => {
  clearTimeout(termTimer);
  if (killTimer) clearTimeout(killTimer);
  if (killed) process.exit(137);
  if (timedOut) process.exit(124);
  process.exit(code === null ? (sig ? 128 : 1) : code);
});
' -- "$@"\n`,
          )
        : writeExe(
            bin,
            'timeout',
            [
              '#!/bin/bash',
              'printf "%s\\n" "$*" >> "$TIMEOUT_LOG"',
              'while [ "$#" -gt 0 ]; do',
              '  case "$1" in',
              '    --foreground) shift ;;',
              '    --kill-after=*) shift ;;',
              '    *) shift; break ;;',
              '  esac',
              'done',
              'exec "$@"',
            ].join('\n') + '\n',
          );

      writeExe(bin, 'sleep', '#!/bin/bash\nexit 0\n');
      const realMkdir = writeExe(
        bin,
        'mkdir',
        breakMkdir
          ? '#!/bin/bash\nexit 1\n'
          : `#!/bin/bash\nexec "${realUtilityPath('mkdir')}" "$@"\n`,
      );
      const realChmod = writeExe(
        bin,
        'chmod',
        breakChmod
          ? '#!/bin/bash\nexit 1\n'
          : `#!/bin/bash\nexec "${realUtilityPath('chmod')}" "$@"\n`,
      );

      const realBwrap =
        bwrapMode === 'missing'
          ? ''
          : writeExe(
              bin,
              'bwrap',
              realTimeoutEscalation
                ? `#!/bin/bash\nexec "${process.execPath}" -e '
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(1);
fs.appendFileSync(process.env.BWRAP_LOG, args.join(" ") + "\\n");
const sep = args.indexOf("--");
const cmd = args.slice(sep + 1);
// Reproduce bubblewrap 0.11.1: spawn child and do NOT forward TERM/KILL.
const child = cp.spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
process.on("SIGTERM", () => process.exit(143));
child.on("exit", (code, sig) => process.exit(code === null ? (sig ? 137 : 1) : code));
' -- "$@"\n`
                : [
                    '#!/bin/bash',
                    'printf "%s\\n" "$*" >> "$BWRAP_LOG"',
                    bwrapMode === 'probe_fail'
                      ? 'exit 1'
                      : [
                          'while [ "$#" -gt 0 ]; do',
                          '  if [ "$1" = "--" ]; then shift; break; fi',
                          '  shift',
                          'done',
                          'exec "$@"',
                        ].join('\n'),
                  ].join('\n') + '\n',
            );

      if (plantProxyBin) {
        writeExe(
          proxyBin,
          'bwrap',
          '#!/bin/bash\necho "HIJACKED_BWRAP" >&2\nexit 99\n',
        );
        writeExe(
          proxyBin,
          'mkdir',
          '#!/bin/bash\necho "HIJACKED_MKDIR" >&2\nexit 98\n',
        );
        writeExe(
          proxyBin,
          'chmod',
          '#!/bin/bash\necho "HIJACKED_CHMOD" >&2\nexit 97\n',
        );
      }

      const realRm = realUtilityPath('rm');
      const realLn = realUtilityPath('ln');
      const realChmodSys = realUtilityPath('chmod');
      writeExe(
        bin,
        'qwen',
        [
          '#!/bin/bash',
          'n=$(( $(wc -l < "$ATTEMPT_FILE") + 1 ))',
          'echo "$n" >> "$ATTEMPT_FILE"',
          'echo "attempt=$n tmpdir=${TMPDIR:-}" >> "$QWEN_LOG"',
          qwenBehavior === 'term_immune_hang'
            ? [
                'trap "" TERM',
                'echo "$$" > "$QWEN_PID_FILE"',
                'exec /bin/sleep 25',
              ].join('\n')
            : '',
          qwenBehavior === 'grandchild_pipe_hang'
            ? [
                'echo "$$" > "$QWEN_PID_FILE"',
                '/bin/sleep 25 &',
                'echo "$!" > "$GRANDCHILD_PID_FILE"',
                'wait',
              ].join('\n')
            : '',
          qwenBehavior === 'delete_tmpdir_then_retry'
            ? [
                'if [ "$n" -eq 1 ]; then',
                `  "${realRm}" -rf "$REVIEW_SCRATCH_REF"`,
                '  echo \'{"type":"result","subtype":"error","is_error":true,"result":"transient"}\'',
                '  exit 0',
                'fi',
              ].join('\n')
            : '',
          qwenBehavior === 'widen_tmpdir_then_retry'
            ? [
                'if [ "$n" -eq 1 ]; then',
                `  "${realChmodSys}" 0777 "$REVIEW_SCRATCH_REF"`,
                '  echo \'{"type":"result","subtype":"error","is_error":true,"result":"transient"}\'',
                '  exit 0',
                'fi',
              ].join('\n')
            : '',
          qwenBehavior === 'symlink_tmpdir_then_retry'
            ? [
                'if [ "$n" -eq 1 ]; then',
                `  "${realRm}" -rf "$REVIEW_SCRATCH_REF"`,
                `  "${realLn}" -s "$EXTERNAL_TARGET_REF" "$REVIEW_SCRATCH_REF"`,
                '  echo \'{"type":"result","subtype":"error","is_error":true,"result":"transient"}\'',
                '  exit 0',
                'fi',
              ].join('\n')
            : '',
          'echo \'{"type":"result","subtype":"success","is_error":false,"result":"ok"}\'',
          'exit 0',
        ].join('\n') + '\n',
      );

      let tmpDirValue = scratch;
      if (tmpDirMode === 'root_tmp') tmpDirValue = '/tmp';
      if (tmpDirMode === 'root_tmp_slashes') tmpDirValue = '/tmp///';
      if (tmpDirMode === 'under_tmp') {
        const underTmp = mkdtempSync('/tmp/review-under-tmp-');
        extraCleanups.push(underTmp);
        tmpDirValue = underTmp;
      }
      if (tmpDirMode === 'slash') tmpDirValue = '/';
      if (tmpDirMode === 'relative') tmpDirValue = 'relative/scratch';
      if (tmpDirMode === 'symlink') {
        const linkPath = join(dir, 'scratch-link');
        symlinkSync(externalTarget, linkPath);
        tmpDirValue = linkPath;
      }

      let loopSource = retryLoopSource();
      if (realTimeoutEscalation) {
        // Compress the 10s SIGKILL grace and 30s outer headroom to 1s / 3s so
        // the real timeout witnesses run in ~2 seconds.
        //
        // 日本語
        // 10 秒の SIGKILL 猶予と 30 秒の外側の余裕を 1 秒 / 3 秒に圧縮し、本物の timeout
        // による検証を約 2 秒で終わらせる。
        const compressed = loopSource
          .replaceAll('--kill-after=10s', '--kill-after=1s')
          .replace('attempt_timeout + 30', 'attempt_timeout + 3');
        expect(compressed).not.toBe(loopSource);
        loopSource = compressed;
        if (removeInnerTimeoutMutant) {
          const mutated = loopSource.replace(
            '"${QWEN_CI_REAL_TIMEOUT:-timeout}" --kill-after=1s "${attempt_timeout}s"',
            '',
          );
          expect(mutated).not.toBe(loopSource);
          loopSource = mutated;
        }
        if (addForegroundMutant) {
          const mutated = loopSource.replace(
            '"${QWEN_CI_REAL_TIMEOUT:-timeout}" --kill-after=1s "${attempt_timeout}s"',
            '"${QWEN_CI_REAL_TIMEOUT:-timeout}" --foreground --kill-after=1s "${attempt_timeout}s"',
          );
          expect(mutated).not.toBe(loopSource);
          loopSource = mutated;
        }
      }

      let invocationSource = loopSource;
      if (attemptTimeoutOverride) {
        const whileStart = loopSource.indexOf('\nwhile :; do\n');
        expect(whileStart).toBeGreaterThan(-1);
        invocationSource = `${loopSource.slice(0, whileStart)}\nrun_review_once "${attemptTimeoutOverride}" "$PROMPT"\necho "OUTCOME=$OUTCOME REASON=$REASON"\n`;
      }

      const script = [
        'set -euo pipefail',
        'umask 022',
        `cd "${workDir}"`,
        `export RUNNER_ENVIRONMENT="${runnerEnvironment}"`,
        `export TMPDIR="${tmpDirValue}"`,
        `export QWEN_CI_REAL_BWRAP="${realBwrap}"`,
        `export QWEN_CI_REAL_MKDIR="${realMkdir}"`,
        `export QWEN_CI_REAL_CHMOD="${realChmod}"`,
        `export QWEN_CI_REAL_RM="${realRm}"`,
        `export QWEN_CI_REAL_TEE="${realUtilityPath('tee')}"`,
        `export QWEN_CI_REAL_DATE="${realUtilityPath('date')}"`,
        `export QWEN_CI_REAL_TIMEOUT="${realTimeoutBin}"`,
        `export QWEN_CI_REAL_SLEEP="${join(bin, 'sleep')}"`,
        `export PROXY_BIN="${proxyBin}"`,
        `export LOG_PATH="${join(dir, 'review.jsonl')}"`,
        `export SALVAGE_DIR="${join(dir, 'salvage')}"`,
        'mkdir -p "$SALVAGE_DIR"',
        'export REVIEW_URL="https://github.com/QwenLM/qwen-code/pull/18678"',
        'export PR_NUMBER="18678"',
        'export REVIEW_MODE="full"',
        'export QWEN_TIMEOUT="180"',
        'export START_TS="$(date +%s)"',
        `export BUDGET_SECONDS="${attemptTimeoutOverride ?? 10800}"`,
        'export RETRY_BACKOFF_SECONDS="0"',
        'export RETRY_MIN_SECONDS="1"',
        'export MAX_ATTEMPTS="2"',
        'export AUTO_REVIEW="false"',
        'export DOCS_ONLY_MEDIUM="false"',
        'MODEL_ARGS=(--model test-model)',
        'PROMPT="/review https://github.com/QwenLM/qwen-code/pull/18678"',
        'EXPECTED_HEAD_SHA="1111111111111111111111111111111111111111"',
        'SALVAGE_ELAPSED_PERCENT="50"',
        'SALVAGE_POLL_SECONDS="1"',
        'REPO="QwenLM/qwen-code"',
        'fail() { echo "FAIL kind=[${3:-}] reason=[$1]" >&2; exit "${2:-1}"; }',
        // Mirror configure_qwen_network's $proxy_bin PATH prepend.
        // configure_qwen_network の $proxy_bin PATH prepend を模す。
        `export PATH="${proxyBin}:${bin}:$PATH"`,
        tmpIsolationHelperSource(),
        invocationSource,
      ].join('\n');

      const result = spawnSync('bash', ['-c', script], {
        // Bound the child so a pipe-hang regression reds the test instead of
        // wedging the unit lane (matching runScenario's 30s ceiling).
        //
        // 日本語
        // 子プロセスに上限を設け、
        // パイプのハングの回帰でユニットテストのレーンを詰まらせるのではなく、
        // テストを赤にする（runScenario の 30 秒上限に合わせる）。
        timeout: realTimeoutEscalation ? 7_000 : 30_000,
        env: {
          ...process.env,
          // Neutralize every inherited QWEN_CI_REAL_* pin before binding our
          // own stubs (matching runScenario's R28-1 hermeticity contract).
          //
          // 日本語
          // 自前のスタブを設定する前に、継承した QWEN_CI_REAL_* の pin
          // をすべて無効化する（runScenario の R28-1 の密閉性の契約に合わせる）。
          ...neutralizedRealPins(),
          BWRAP_LOG: bwrapLog,
          TIMEOUT_LOG: timeoutLog,
          QWEN_LOG: qwenLog,
          QWEN_PID_FILE: qwenPidFile,
          GRANDCHILD_PID_FILE: grandchildPidFile,
          ATTEMPT_FILE: attemptFile,
          REVIEW_SCRATCH_REF: scratch,
          EXTERNAL_TARGET_REF: externalTarget,
        },
        encoding: 'utf8',
      });

      const checkAndReapPidFile = (pidFile) => {
        const text = readFileSync(pidFile, 'utf8').trim();
        if (!text) return false;
        const pid = Number(text);
        try {
          process.kill(pid, 0);
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Best-effort cleanup of survivor in mutant arm.
            // 変異分岐で生き残ったプロセスのベストエフォートの後片付け。
          }
          return true;
        } catch {
          return false;
        }
      };

      const qwenStillAlive = checkAndReapPidFile(qwenPidFile);
      const grandchildStillAlive = checkAndReapPidFile(grandchildPidFile);

      const bwrapLines = readFileSync(bwrapLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      const timeoutLines = readFileSync(timeoutLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      const qwenLines = readFileSync(qwenLog, 'utf8')
        .split('\n')
        .filter(Boolean);
      const scratchStat = existsSync(scratch) ? lstatSync(scratch) : null;
      return {
        status: result.status,
        timedOut: result.error?.code === 'ETIMEDOUT',
        stdout: result.stdout,
        stderr: result.stderr,
        bwrapLines,
        timeoutLines,
        qwenLines,
        qwenStillAlive,
        grandchildStillAlive,
        scratch,
        workDir: realpathSync(workDir),
        scratchExists: existsSync(scratch),
        scratchIsPlainDir: scratchStat ? scratchStat.isDirectory() : false,
        scratchMode: scratchStat ? scratchStat.mode & 0o777 : null,
        externalIntact: existsSync(join(externalTarget, 'keep-me')),
      };
    } finally {
      for (const path of extraCleanups) {
        rmSync(path, { recursive: true, force: true });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('bind-mounts TMPDIR over /tmp via bwrap with inner group-leading timeout and outer headroom on self-hosted runners', () => {
    const res = runTmpIsolationScenario({ runnerEnvironment: 'self-hosted' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      `review_tmp_isolation=bwrap (${res.scratch} -> /tmp)`,
    );
    expect(res.bwrapLines).toHaveLength(2);
    expect(res.bwrapLines[0]).toBe(
      `--dev-bind / / --bind ${res.scratch} /tmp --chdir ${res.workDir} --setenv TMPDIR ${res.scratch} -- true`,
    );
    expect(res.bwrapLines[1]).toMatch(
      new RegExp(
        `^--dev-bind / / --bind ${res.scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} /tmp --chdir ${res.workDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --setenv TMPDIR ${res.scratch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} -- .*timeout --kill-after=10s \\d+s qwen `,
      ),
    );
    // Outer timeout carries +30s headroom over the inner attempt_timeout so the
    // inner timeout always runs its --kill-after=10s escalation first, and the
    // inner timeout omits --foreground so it leads and signals qwen's group.
    //
    // 日本語
    // 外側の timeout は内側の attempt_timeout より 30 秒の余裕を持つので、常に内側の timeout
    // が先に --kill-after=10s のエスカレーションを実行する。
    // また内側の timeout は --foreground を省くので、グループを率いて qwen
    // のグループにシグナルを送る。
    expect(res.timeoutLines).toHaveLength(2);
    const outerSec = Number(
      res.timeoutLines[0].match(/--kill-after=10s (\d+)s/)?.[1],
    );
    const innerSec = Number(
      res.timeoutLines[1].match(/--kill-after=10s (\d+)s/)?.[1],
    );
    expect(outerSec).toBe(innerSec + 30);
    expect(res.timeoutLines[1]).not.toContain('--foreground');
    for (const line of res.bwrapLines) {
      expect(line).not.toContain('--die-with-parent');
      expect(line).not.toContain('--new-session');
      expect(line).not.toContain('--unshare-net');
      expect(line).not.toContain('--unshare-pid');
    }
    expect(res.qwenLines).toEqual([`attempt=1 tmpdir=${res.scratch}`]);
  });

  it('kills both TERM-immune qwen and backgrounded grandchildren inside bwrap on timeout (R1-1)', () => {
    // 1. TERM-immune direct qwen must be SIGKILLed by inner timeout.
    // 1. TERM を無視する直接の qwen は、内側の timeout によって SIGKILL されなければならない。
    const termImmune = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'term_immune_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
    });
    expect(termImmune.timedOut).toBe(false);
    expect(termImmune.status, termImmune.stderr).toBe(0);
    expect(termImmune.stdout).toContain('OUTCOME=timeout');
    expect(termImmune.qwenStillAlive).toBe(false);

    // Mutant 1: removing inner timeout lets TERM-immune qwen survive bwrap death.
    // 変異 1: 内側の timeout を外すと、TERM を無視する qwen が bwrap の死後も生き残る。
    const noInnerMutant = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'term_immune_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
      removeInnerTimeoutMutant: true,
    });
    expect(noInnerMutant.timedOut).toBe(true);
    expect(noInnerMutant.qwenStillAlive).toBe(true);

    // 2. Backgrounded grandchild holding stdout pipe must be group-TERMed by
    // inner timeout (without --foreground) so the tee pipe closes cleanly.
    //
    // 日本語
    // 2. stdout パイプを握るバックグラウンドの孫は、内側の timeout（--foreground なし）
    //    によってグループ TERM され、tee のパイプがきれいに閉じなければならない。
    const grandchild = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'grandchild_pipe_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
    });
    expect(grandchild.timedOut).toBe(false);
    expect(grandchild.status, grandchild.stderr).toBe(0);
    expect(grandchild.stdout).toContain('OUTCOME=timeout');
    expect(grandchild.qwenStillAlive).toBe(false);
    expect(grandchild.grandchildStillAlive).toBe(false);

    // Mutant 2: adding --foreground to inner timeout leaves the grandchild
    // alive holding the tee pipe open (the R2 critical regression).
    //
    // 日本語
    // 変異 2: 内側の timeout に --foreground を付けると、孫が tee のパイプを開いたまま生き残る（R2
    // の重大な回帰）。
    const fgMutant = runTmpIsolationScenario({
      runnerEnvironment: 'self-hosted',
      qwenBehavior: 'grandchild_pipe_hang',
      realTimeoutEscalation: true,
      attemptTimeoutOverride: 1,
      addForegroundMutant: true,
    });
    expect(fgMutant.timedOut).toBe(true);
    expect(fgMutant.grandchildStillAlive).toBe(true);
  });

  it('reaps a TERM-immune inner timeout process group up to 4 hops below attempt_pgid on supersede cede without touching concurrent runs (R1-1 / R25-1)', () => {
    if (!realPkillPath || !realPgrepPath) return;
    const isAlive = (pid) => {
      if (!pid || pid <= 0) return false;
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      // On Linux, kill(pid, 0) still succeeds for a zombie (Z) or dead (X)
      // process waiting on PID 1 / subreaper reap after SIGKILL.
      //
      // 日本語
      // Linux では、SIGKILL の後に PID 1 / subreaper の回収を待つゾンビ（Z）や死んだ（X）
      // プロセスに対しても kill(pid, 0) は成功する。
      // 【補足】そのため /proc/<pid>/stat の状態も読んで本当に生きているかを判定する。
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = stat.lastIndexOf(')');
        if (rparen > -1) {
          const state = stat.slice(rparen + 2, rparen + 3);
          if (state === 'Z' || state === 'X') return false;
        }
      } catch {
        // Non-Linux or exited between kill(0) and /proc read.
        // Linux 以外、または kill(0) と /proc の読み取りの間に終了した。
      }
      return true;
    };
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    // SIGKILL delivery and kernel teardown are asynchronous, and wait "$outer_pid"
    // returns immediately because outer_pid already died on SIGTERM 200ms earlier.
    // Poll briefly for exit; an unkilled `sleep 25` stays alive well past 2s.
    //
    // 日本語
    // SIGKILL の配送とカーネルの後始末は非同期で、outer_pid は 200ms 前に SIGTERM
    // で既に死んでいるので wait "$outer_pid" は即座に戻る。
    // 少しの間ポーリングして終了を待つ。kill されていない `sleep 25` は 2
    // 秒を過ぎても十分生きている。
    const stillAliveAfterKill = (pid, timeoutMs = 2_000) => {
      const deadline = Date.now() + timeoutMs;
      while (isAlive(pid)) {
        if (Date.now() >= deadline) return true;
        Atomics.wait(waitBuf, 0, 0, 20);
      }
      return false;
    };

    const runCedeCase = ({ truncateTo3HopsMutant = false } = {}) => {
      const dir = realpathSync(
        mkdtempSync(join(offTmpTestBase(), 'review-supersede-4hop-')),
      );
      let decoyPid = 0;
      let innerPid = 0;
      let grandchildPid = 0;
      try {
        const bin = join(dir, 'bin');
        const salvageDir = join(dir, 'salvage');
        const innerPidFile = join(dir, 'inner-qwen.pid');
        const innerGrandchildFile = join(dir, 'inner-grandchild.pid');
        const decoyPidFile = join(dir, 'decoy.pid');
        mkdirSync(bin);
        mkdirSync(salvageDir);
        writeFileSync(join(salvageDir, 'attempt-start'), '1000\n');

        const writeExe = (name, body) => {
          const p = join(bin, name);
          writeFileSync(p, body);
          chmodSync(p, 0o755);
          return p;
        };
        const ghStub = writeExe(
          'gh',
          '#!/bin/bash\necho "2222222222222222222222222222222222222222"\n',
        );
        const dateStub = writeExe('date', '#!/bin/bash\necho 1005\n');
        const sleepStub = writeExe(
          'sleep',
          '#!/bin/bash\nif [ "${1:-}" = "15" ]; then /bin/sleep 0.2; else /bin/sleep 0.1; fi\n',
        );

        // Concurrent unrelated process whose live cmdline retains REVIEW_URL
        // outside this shell's child tree (R25-1 / R6-1: do NOT exec /bin/sleep
        // which would drop REVIEW_URL from argv).
        //
        // 日本語
        // このシェルの子ツリーの外にあり、生きた cmdline に REVIEW_URL を保持する、
        // 無関係な並行プロセス（R25-1 / R6-1: /bin/sleep を exec してはならない。exec すると argv
        // から REVIEW_URL が消える）。
        const url = 'https://github.com/QwenLM/qwen-code/pull/18686';
        const decoy = spawnSync(
          'bash',
          [
            '-c',
            `"${process.execPath}" -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000);' -- "${url}" >/dev/null 2>&1 & echo $! > "${decoyPidFile}"`,
          ],
          { encoding: 'utf8' },
        );
        expect(decoy.status).toBe(0);
        decoyPid = Number(readFileSync(decoyPidFile, 'utf8').trim());
        expect(decoyPid).toBeGreaterThan(0);
        // Positive precondition: an unscoped pgrep -f MUST see decoyPid so its
        // survival proves -P "$$" / subtree scoping genuinely protected it.
        //
        // 日本語
        // 肯定的な前提条件: スコープなしの pgrep -f は decoyPid を必ず見つけなければならない。
        // そうであって初めて、その生存が -P "$$" /
        // サブツリーのスコープが本当に守ったことの証明になる。
        const pgrepDecoy = spawnSync(
          realPgrepPath,
          ['-U', String(process.getuid()), '-f', `${url}($|[^0-9])`],
          { encoding: 'utf8' },
        );
        const matchedDecoyPids = pgrepDecoy.stdout
          .split('\n')
          .map((line) => Number(line.trim()))
          .filter(Boolean);
        expect(matchedDecoyPids).toContain(decoyPid);

        // Extract the real supersede_watcher + helpers from Run review.
        // Run review から本物の supersede_watcher とヘルパーを抜き出す。
        const run = runReviewStep();
        const readHeadFn = run.match(
          /read_head_signal\(\) \{[\s\S]*?\n\}/,
        )?.[0];
        const writeSigFn = run.match(/write_signal\(\) \{[\s\S]*?\n\}/)?.[0];
        const salvageFn = run.match(/salvage_eligible\(\) \{[\s\S]*?\n\}/)?.[0];
        const watcherStart = run.indexOf('supersede_watcher() {');
        const watcherEnd = run.indexOf('\nWATCHER_PID=""', watcherStart);
        expect(readHeadFn).toBeTruthy();
        expect(writeSigFn).toBeTruthy();
        expect(salvageFn).toBeTruthy();
        expect(watcherStart).toBeGreaterThan(-1);
        expect(watcherEnd).toBeGreaterThan(watcherStart);
        let watcherFn = run.slice(watcherStart, watcherEnd);
        if (truncateTo3HopsMutant) {
          const mutated = watcherFn.replace(
            'for _ in 1 2 3 4; do',
            'for _ in 1 2 3; do',
          );
          expect(mutated).not.toBe(watcherFn);
          watcherFn = mutated;
        }

        // Build a 4-hop child tree directly under this bash shell ($$) with
        // `set -m` so outerWrapper leads its own process group (pgid P0):
        //   $$ -> outerWrapper (hop 0, pgid P0, cmdline has REVIEW_URL)
        //      -> hop1Shim     (hop 1, pgid P0)
        //      -> hop2Shim     (hop 2, pgid P0)
        //      -> innerLauncher(hop 3, pgid P0)
        //      -> detached bash(hop 4, new pgid P4!) -> TERM-immune qwen + grandchild
        //
        // 日本語
        // `set -m` でこの bash シェル（$$）の直下に 4 段の子ツリーを作り、outerWrapper
        // が自身のプロセスグループ（pgid P0）を率いるようにする:
        //   $$ -> outerWrapper（段 0、pgid P0、cmdline に REVIEW_URL）
        //      -> hop1Shim     （段 1、pgid P0）
        //      -> hop2Shim     （段 2、pgid P0）
        //      -> innerLauncher（段 3、pgid P0）
        //      -> 切り離した bash（段 4、新しい pgid P4!）-> TERM を無視する qwen + 孫
        const innerLauncher = writeExe(
          'inner-launcher',
          `#!/bin/bash\nexec "${process.execPath}" -e '
const cp = require("node:child_process");
const child = cp.spawn("bash", ["-c", "trap \\"\\" TERM; (trap \\"\\" TERM; exec /bin/sleep 25) & echo $! > \\"$INNER_GRANDCHILD_FILE\\"; echo $$ > \\"$INNER_PID_FILE\\"; exec /bin/sleep 25"], { stdio: "inherit", detached: true });
child.on("exit", (c) => process.exit(c ?? 1));
' -- "$@"\n`,
        );
        const hop2Shim = writeExe(
          'hop2-shim',
          `#!/bin/bash\n"${innerLauncher}" "$@" & wait\n`,
        );
        const hop1Shim = writeExe(
          'hop1-shim',
          `#!/bin/bash\n"${hop2Shim}" "$@" & wait\n`,
        );
        const outerWrapper = writeExe(
          'outer-wrapper',
          `#!/bin/bash\n"${hop1Shim}" "$@" & wait\n`,
        );

        const harness = [
          'set -uo pipefail',
          'set -m',
          `export SALVAGE_DIR="${salvageDir}"`,
          `export COMPOSED_ARTIFACT="${join(dir, 'composed.json')}"`,
          `export SUPERSEDE_FILE="${join(salvageDir, 'superseded')}"`,
          `export QWEN_CI_REVIEW_SALVAGE_OK_FILE="${join(salvageDir, 'salvage-ok')}"`,
          `export REVIEW_URL="${url}"`,
          'export PR_NUMBER="18686"',
          'export REPO="QwenLM/qwen-code"',
          'export EXPECTED_HEAD_SHA="1111111111111111111111111111111111111111"',
          'export START_TS="1000"',
          'export BUDGET_SECONDS="10800"',
          'export SALVAGE_ELAPSED_PERCENT="50"',
          'export SALVAGE_POLL_SECONDS="1"',
          'export DOCS_ONLY_MEDIUM="false"',
          `export QWEN_CI_REAL_GH="${ghStub}"`,
          `export QWEN_CI_REAL_DATE="${dateStub}"`,
          `export QWEN_CI_REAL_SLEEP="${sleepStub}"`,
          `export QWEN_CI_REAL_PGREP="${realPgrepPath}"`,
          `export QWEN_CI_REAL_PKILL="${realPkillPath}"`,
          `export QWEN_CI_REAL_ID="${realIdPath}"`,
          `export QWEN_CI_REAL_MKTEMP="${realUtilityPath('mktemp')}"`,
          `export QWEN_CI_REAL_MV="${realUtilityPath('mv')}"`,
          `export QWEN_CI_REAL_RM="${realUtilityPath('rm')}"`,
          `export QWEN_CI_REAL_TIMEOUT="${realUtilityPath('timeout')}"`,
          readHeadFn,
          writeSigFn,
          salvageFn,
          watcherFn,
          // Launch 4-hop tree as a direct child of $$ leading its own PGID.
          // 4 段のツリーを、自身の PGID を率いる $$ の直接の子として起動する。
          `"${outerWrapper}" --prompt "/review ${url}" >/dev/null 2>&1 &`,
          'outer_pid=$!',
          // Wait until hop-4 TERM-immune qwen and grandchild have written PIDs.
          // 段 4 の TERM を無視する qwen と孫が PID を書くまで待つ。
          'for _ in $(seq 1 60); do [ -s "$INNER_PID_FILE" ] && [ -s "$INNER_GRANDCHILD_FILE" ] && break; /bin/sleep 0.05; done',
          '[ -s "$INNER_PID_FILE" ] && [ -s "$INNER_GRANDCHILD_FILE" ] || { echo "timed out waiting for hop-4 PIDs" >&2; exit 1; }',
          'supersede_watcher',
          'wait "$outer_pid" 2>/dev/null || true',
        ].join('\n');

        const res = spawnSync('bash', ['-c', harness], {
          timeout: 15_000,
          env: {
            ...process.env,
            ...neutralizedRealPins(),
            INNER_PID_FILE: innerPidFile,
            INNER_GRANDCHILD_FILE: innerGrandchildFile,
          },
          encoding: 'utf8',
        });
        expect(res.error).toBeUndefined();
        expect(res.status, res.stderr).toBe(0);

        innerPid = Number(readFileSync(innerPidFile, 'utf8').trim());
        grandchildPid = Number(
          readFileSync(innerGrandchildFile, 'utf8').trim(),
        );
        expect(innerPid).toBeGreaterThan(0);
        expect(grandchildPid).toBeGreaterThan(0);
        return {
          innerAlive: truncateTo3HopsMutant
            ? isAlive(innerPid)
            : stillAliveAfterKill(innerPid),
          grandchildAlive: truncateTo3HopsMutant
            ? isAlive(grandchildPid)
            : stillAliveAfterKill(grandchildPid),
          decoyAlive: isAlive(decoyPid),
        };
      } finally {
        for (const pid of [grandchildPid, innerPid, decoyPid]) {
          if (pid > 0) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
              // 既に終了している。
            }
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const fixed = runCedeCase();
    expect(fixed.innerAlive).toBe(false);
    expect(fixed.grandchildAlive).toBe(false);
    expect(fixed.decoyAlive).toBe(true);

    // Discriminating mutant: truncating BFS from 4 hops to 3 leaves the hop-4
    // inner group alive, proving the 4th hop is pinned by this test.
    //
    // 日本語
    // 判別用の変異: BFS（幅優先探索）を 4 段から 3 段に切り詰めると段 4 の内側グループが生き残る。
    // これで 4 段目がこのテストで固定されていることを証明する。
    const mutant = runCedeCase({ truncateTo3HopsMutant: true });
    expect(mutant.innerAlive).toBe(true);
    expect(mutant.grandchildAlive).toBe(true);
    expect(mutant.decoyAlive).toBe(true);
  }, 20_000);

  it('skips bwrap and inner timeout completely on github-hosted runners', () => {
    const res = runTmpIsolationScenario({ runnerEnvironment: 'github-hosted' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.bwrapLines).toEqual([]);
    expect(res.timeoutLines).toHaveLength(1);
    expect(res.qwenLines).toHaveLength(1);
  });

  it('warns and emits review_tmp_isolation=disabled when bwrap is missing or its probe fails', () => {
    const missing = runTmpIsolationScenario({ bwrapMode: 'missing' });
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toContain(
      'review_tmp_isolation=disabled (bwrap_missing)',
    );
    expect(missing.stdout).toContain(
      "::warning::review /tmp isolation disabled: bubblewrap ('bwrap') is not available",
    );
    expect(missing.qwenLines).toHaveLength(1);

    const probeFail = runTmpIsolationScenario({ bwrapMode: 'probe_fail' });
    expect(probeFail.status, probeFail.stderr).toBe(0);
    expect(probeFail.stdout).toContain(
      'review_tmp_isolation=disabled (bwrap_probe_failed)',
    );
    expect(probeFail.stdout).toContain(
      '::warning::review /tmp isolation disabled: bwrap probe failed',
    );
    expect(probeFail.bwrapLines).toHaveLength(1);
    expect(probeFail.qwenLines).toHaveLength(1);
  });

  it('refuses to bind /tmp, /tmp/*, /, relative paths, or symlinks onto /tmp', () => {
    for (const mode of [
      'root_tmp',
      'root_tmp_slashes',
      'under_tmp',
      'slash',
      'relative',
      'symlink',
    ]) {
      const res = runTmpIsolationScenario({ tmpDirMode: mode });
      expect(res.status, `${mode}: ${res.stderr}`).toBe(0);
      expect(res.bwrapLines, mode).toEqual([]);
      expect(res.stdout, mode).toContain('review_tmp_isolation=disabled (');
      expect(res.stdout, mode).toContain(
        '::warning::review /tmp isolation disabled:',
      );
      expect(res.qwenLines, mode).toHaveLength(1);
    }
  });

  it('recreates a deleted TMPDIR at mode 0700 on retry and ignores planted $proxy_bin binaries (R1-3)', () => {
    const res = runTmpIsolationScenario({
      qwenBehavior: 'delete_tmpdir_then_retry',
      plantProxyBin: true,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('HIJACKED_BWRAP');
    expect(res.stderr).not.toContain('HIJACKED_MKDIR');
    expect(res.stderr).not.toContain('HIJACKED_CHMOD');
    // 1 startup probe + attempt 1 + attempt 2.
    // 起動時プローブ 1 回 + 試行 1 + 試行 2。
    expect(res.bwrapLines).toHaveLength(3);
    expect(res.bwrapLines[2]).toContain('/bin/timeout --kill-after=10s');
    expect(res.qwenLines).toHaveLength(2);
    expect(res.scratchExists).toBe(true);
    expect(res.scratchIsPlainDir).toBe(true);
    expect(res.scratchMode).toBe(0o700);
  });

  it('tightens a widened 0777 TMPDIR back to 0700 before retry and fails closed if chmod fails (R2-3)', () => {
    const widened = runTmpIsolationScenario({
      qwenBehavior: 'widen_tmpdir_then_retry',
    });
    expect(widened.status, widened.stderr).toBe(0);
    expect(widened.bwrapLines).toHaveLength(3);
    expect(widened.qwenLines).toHaveLength(2);
    expect(widened.scratchIsPlainDir).toBe(true);
    expect(widened.scratchMode).toBe(0o700);

    const chmodBroken = runTmpIsolationScenario({
      breakChmod: true,
    });
    expect(chmodBroken.status).toBe(1);
    expect(chmodBroken.stderr).toContain('FAIL kind=[infra]');
    expect(chmodBroken.stderr).toContain(
      'could not restore plain 0700 scratch directory',
    );
    expect(chmodBroken.qwenLines).toHaveLength(0);
  });

  it('repairs a symlinked TMPDIR back to a plain 0700 dir before attempt 2 without touching its target (R1-7)', () => {
    const res = runTmpIsolationScenario({
      qwenBehavior: 'symlink_tmpdir_then_retry',
    });
    expect(res.status, res.stderr).toBe(0);
    // Probe + attempt 1 + repaired attempt 2 all run under bwrap.
    // プローブ + 試行 1 + 修復した試行 2 のすべてが bwrap の下で走る。
    expect(res.bwrapLines).toHaveLength(3);
    expect(res.qwenLines).toHaveLength(2);
    expect(res.scratchIsPlainDir).toBe(true);
    expect(res.scratchMode).toBe(0o700);
    expect(res.externalIntact).toBe(true);
    const warnIdx = res.stdout.indexOf(
      '::warning::review /tmp isolation repairing tampered TMPDIR=',
    );
    const secondStopIdx = res.stdout.lastIndexOf('::stop-commands::');
    expect(warnIdx).toBeGreaterThan(-1);
    expect(warnIdx).toBeLessThan(secondStopIdx);
  });

  it('fails closed with kind=infra if a tampered TMPDIR cannot be restored before retry (R1-7)', () => {
    const res = runTmpIsolationScenario({
      qwenBehavior: 'delete_tmpdir_then_retry',
      breakMkdir: true,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('FAIL kind=[infra]');
    expect(res.stderr).toContain(
      'could not restore plain 0700 scratch directory',
    );
    // Attempt 1 ran, attempt 2 never launched unisolated.
    // 試行 1 は走り、試行 2 は分離なしでは決して起動されなかった。
    expect(res.qwenLines).toHaveLength(1);
  });
});

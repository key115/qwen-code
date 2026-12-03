/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: 安定版（stable）リリースのリリースノート生成フローを守る
// 「ワークフローのメタテスト」。.github/workflows/release.yml（リリース本体）、
// .github/workflows/finalize-release.yml（公開後に非同期で AI リリースノート・CHANGELOG・main への PR を作る）、
// .github/scripts/run-release-step.sh、scripts/generate-release-notes.js の中身を文字列として読み込み、
// 必要な設定・コマンドが含まれているか（あるいは含まれていないか）を検証する。
// YAML を誤って編集してリリースが壊れることを、実際にリリースを走らせる前に CI で検出するのが目的。
// （AGENTS.md の「ワークフローを変えたら scripts/tests の該当テストも更新する」ルールの対象）
// ※ファイルパスは相対パスなので、vitest はリポジトリルートを cwd として実行される前提。
const releaseWorkflow = readFileSync('.github/workflows/release.yml', 'utf8');
const finalizeWorkflow = readFileSync(
  '.github/workflows/finalize-release.yml',
  'utf8',
);
const releaseNotesScript = readFileSync(
  'scripts/generate-release-notes.js',
  'utf8',
);
const releaseStepScript = readFileSync(
  '.github/scripts/run-release-step.sh',
  'utf8',
);

// 【補足】ワークフロー YAML から「- name: '<name>'」で始まる 1 ステップ分のテキストを正規表現で切り出す。
// 次のステップ（6 スペース + "- name:"）か、次のジョブ（4 スペース + キー名）か、文字列末尾までを
// 1 ステップとみなす。YAML をパースせず文字列のまま扱うので、インデント幅（6 スペース）に依存している。
// ステップ単位で切り出すことで「別のステップに同じ文字列があったせいで誤って合格する」のを防ぐ。
function getStep(workflow, name) {
  const match = new RegExp(
    `\\n      - name: '${name}'[\\s\\S]*?(?=\\n      - name: '|\\n    [A-Za-z0-9_-]+:|$)`,
  ).exec(`\n${workflow}`);
  if (!match) {
    throw new Error(`Could not find workflow step: ${name}`);
  }
  return match[0];
}

describe('stable release notes workflow', () => {
  // 【補足】リリース時点ではまず GitHub 自動生成のリリースノートで即座に公開し、AI 生成ノートは後回し
  // （finalize-release.yml）にする構成になっていることを確認する。
  // release.yml 側から AI ノート生成・CHANGELOG 再生成・main への PR 作成のステップが消えていることも検証する。
  it('publishes immediately with GitHub-generated notes', () => {
    expect(releaseStepScript).toContain(
      'repos/${GITHUB_REPOSITORY}/releases/generate-notes',
    );
    expect(releaseStepScript).toContain(
      '-f "previous_tag_name=${PREVIOUS_RELEASE_TAG}"',
    );
    expect(releaseStepScript).toContain('"${notes_args[@]}"');
    expect(releaseStepScript).toContain('--notes-file "${notes_file}"');
    // Stable tags live on their own release/* branch and are merged back to
    // main only afterwards, so the previous tag is never an ancestor of the
    // branch being released. Anchoring on ancestry dropped the anchor on every
    // stable release, and unanchored notes span the whole branch history and
    // overrun the 125000 character body limit.
    //
    // 日本語
    // 安定版のタグは専用の release/* ブランチ上に打たれ、main へマージされるのはその後なので、
    // 前回のタグがリリース対象ブランチの祖先（ancestor）になることはない。祖先関係を基準に
    // 起点タグを決めていたため、安定版リリースのたびに起点が外れ、起点なしのノートはブランチの全履歴に
    // またがってしまい、本文の上限 125000 文字を超えていた。
    // 【補足】そのため `git merge-base --is-ancestor` による判定が残っていないことを確認し、
    // さらに cap-release-notes.mjs で本文の長さを上限内に切り詰めていることを確認している。
    expect(releaseStepScript).not.toContain('git merge-base --is-ancestor');
    expect(releaseStepScript).toContain(
      'node .release-workflow/.github/scripts/cap-release-notes.mjs',
    );
    expect(releaseStepScript).toContain('--file "${notes_file}"');
    // gh prints the API error payload on stdout, so a failed attempt's output
    // must not survive into the release body.
    //
    // 日本語
    // gh は API のエラーペイロードを標準出力に出すため、失敗した試行の出力がリリース本文に残ってはならない。
    // 【補足】`|| : > file` で、失敗時はファイルを空にしている。
    expect(releaseStepScript).toContain(
      'generate_notes > "${notes_file}" || : > "${notes_file}"',
    );
    // Step-scoped on purpose: release.yml sets this exact token on two steps,
    // 'Create GitHub Release and Tag' and 'Trigger ECS runner qwen update', so
    // a workflow-wide toContain is satisfied by the other step's occurrence and
    // can never fail on the step it was written to protect.
    //
    // 日本語
    // 意図的にステップ単位で検査している: release.yml はまったく同じトークン設定を
    // 'Create GitHub Release and Tag' と 'Trigger ECS runner qwen update' の 2 ステップに持っている。
    // ワークフロー全体に対する toContain だと、もう一方のステップの記述で条件が満たされてしまい、
    // 本来守りたいステップで設定が消えても決して失敗しない。
    const createReleaseStep = getStep(
      releaseWorkflow,
      'Create GitHub Release and Tag',
    );
    expect(createReleaseStep).toContain(
      "GITHUB_TOKEN: '${{ secrets.CI_BOT_PAT }}'",
    );
    expect(releaseWorkflow).not.toContain(
      "name: 'Generate AI-assisted stable release notes'",
    );
    expect(releaseWorkflow).not.toContain("name: 'Regenerate CHANGELOG.md'");
    expect(releaseWorkflow).not.toContain(
      "name: 'Create PR to merge release branch into main'",
    );
  });

  // 【補足】finalize-release.yml（リリース公開イベントで起動する後処理）の各ステップの安全設定を検証する。
  // - ジョブ定義より前（ワークフロー全体の env など）や依存インストールのステップに強い権限の
  //   CI_BOT_PAT が露出していないこと（依存パッケージのスクリプトにトークンを渡さないため）。
  // - 安定版タグ（vX.Y.Z）以外では実行しないこと。
  // - AI ノート生成は失敗しても続行（continue-on-error）し、GitHub 自動生成ノートが残ること。
  // - CHANGELOG 更新は失敗を許さず、push 前に gh auth setup-git で認証していること。
  it('finalizes stable releases asynchronously', () => {
    const validate = getStep(finalizeWorkflow, 'Validate stable release tag');
    const checkout = getStep(finalizeWorkflow, 'Checkout release branch');
    const install = getStep(finalizeWorkflow, 'Install Dependencies');
    const generate = getStep(
      finalizeWorkflow,
      'Generate AI-assisted release notes',
    );
    const update = getStep(finalizeWorkflow, 'Update GitHub Release notes');
    const changelog = getStep(finalizeWorkflow, 'Regenerate CHANGELOG.md');

    expect(
      finalizeWorkflow.slice(0, finalizeWorkflow.indexOf('jobs:')),
    ).not.toContain('CI_BOT_PAT');
    expect(install).not.toContain('CI_BOT_PAT');

    expect(finalizeWorkflow).toContain("types: ['published']");
    // Stable CLI tags only: SDK releases are now created with a PAT, which
    // emits `release: published` where GITHUB_TOKEN did not, and finalize
    // cannot finalize an `sdk-typescript-*` tag.
    //
    // 日本語
    // 対象は安定版の CLI タグのみ: SDK のリリースは現在 PAT で作成されるため、GITHUB_TOKEN のときは
    // 発生しなかった `release: published` イベントが発生する。finalize 側は `sdk-typescript-*` タグを
    // 処理できないので、条件で除外する必要がある。
    expect(finalizeWorkflow).toContain(
      "github.event.release.prerelease == false && startsWith(github.event.release.tag_name, 'v')",
    );
    expect(finalizeWorkflow).toContain('workflow_dispatch:');
    expect(finalizeWorkflow).toContain(
      'if [[ "${TAG}" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+$ ]]',
    );
    expect(validate).toContain('is not a stable release tag');
    expect(validate).toContain('exit 1');
    expect(checkout).toContain('persist-credentials: false');
    expect(install).toContain(
      'corepack pnpm install --frozen-lockfile --ignore-scripts --prefer-offline --reporter=append-only',
    );
    expect(install).toContain('if [ -f pnpm-lock.yaml ]');
    expect(install).toContain(
      'npm ci --ignore-scripts --no-audit --progress=false',
    );
    expect(install).toContain('npm run postinstall');
    expect(install).toContain('npm run generate');
    expect(install).not.toContain('QWEN_SKIP_PREPARE');
    expect(generate).toContain('timeout-minutes: 35');
    expect(generate).toContain('continue-on-error: true');

    // The step timeout must exceed the script's internal budget; otherwise
    // the runner SIGKILLs the step and even the fallback notes are lost.
    //
    // 日本語
    // ステップのタイムアウトはスクリプト内部の時間予算より長くなければならない。そうでないと
    // ランナーがステップを SIGKILL（強制終了）し、フォールバックのノートまで失われてしまう。
    // 【補足】generate-release-notes.js 内の `totalTimeoutMs = A * B` を正規表現で抜き出して掛け算し、
    // ワークフローの timeout-minutes（分→ミリ秒換算）と比較している。
    const stepTimeoutMin = Number(
      generate.match(/timeout-minutes:\s*(\d+)/)[1],
    );
    const budgetMs = releaseNotesScript
      .match(/totalTimeoutMs\s*=\s*([\d_]+)\s*\*\s*([\d_]+)/)
      .slice(1)
      .map((part) => Number(part.replace(/_/g, '')))
      .reduce((a, b) => a * b, 1);
    expect(stepTimeoutMin * 60_000).toBeGreaterThan(budgetMs);

    expect(generate).toContain('GitHub-generated notes');
    expect(generate).toContain('node scripts/generate-release-notes.js');
    expect(update).toContain('continue-on-error: true');
    expect(update).toContain(
      'gh release edit "${RELEASE_TAG}" --notes-file "${RELEASE_NOTES_FILE}"',
    );
    expect(changelog).not.toContain('continue-on-error: true');
    expect(changelog).toContain("GH_TOKEN: '${{ secrets.CI_BOT_PAT }}'");
    expect(changelog).toContain('gh auth setup-git');
    expect(changelog.indexOf('gh auth setup-git')).toBeLessThan(
      changelog.indexOf('git push origin "${BRANCH_NAME}"'),
    );
  });

  // 【補足】CHANGELOG を更新してから main への PR を作る、という順序になっていることを確認する
  // （逆だと PR に CHANGELOG の変更が含まれない）。
  it('updates the changelog before opening the release PR', () => {
    const changelog = finalizeWorkflow.indexOf(
      "name: 'Regenerate CHANGELOG.md'",
    );
    const pr = finalizeWorkflow.indexOf(
      "name: 'Create PR to merge release branch into main'",
    );

    expect(changelog).toBeGreaterThanOrEqual(0);
    expect(pr).toBeGreaterThan(changelog);
    expect(finalizeWorkflow).toContain("name: 'Approve release PR'");
    expect(finalizeWorkflow).toContain(
      "name: 'Enable auto-merge for release PR'",
    );
  });

  // 【補足】リリースに含まれたマージ済み PR に「このバージョンでリリースされた」とコメントするステップの検証。
  // スカッシュマージのコミット件名末尾の "(#123)" だけを PR 番号として拾い、本文中の任意の "#123" は拾わない
  // （無関係な Issue に誤ってコメントしないため）。マーカー文字列で既存コメントを探し、二重投稿を防ぐ。
  it('comments released-in version only for squash-merge PR trailers', () => {
    const step = getStep(
      finalizeWorkflow,
      'Comment released-in version on merged PRs',
    );

    expect(step).toContain('continue-on-error: true');
    expect(step).toContain("grep -oE '\\(#[0-9]+\\)$'");
    expect(step).toContain("tr -d '()#'");
    expect(step).not.toContain("grep -oE '#[0-9]+'");
    expect(step).toContain("marker='<!-- qwen-release-comment:v1 -->'");
    expect(step).toContain('gh pr view "${num}" --json comments');
    expect(step).toContain('grep -qF "${marker}" <<<"${existing}"');
    expect(step).toContain('gh pr comment "${num}" --body "${body}"');
  });

  // 【補足】main へのリリース PR を作成/更新するシェルスクリプトを、YAML から取り出して実際に bash で
  // 実行するテスト。偽の gh コマンド（PATH 先頭に置いたシェルスクリプト）で GitHub API を模倣し、
  // 呼ばれたサブコマンドの順序と $GITHUB_OUTPUT への出力を検証する。
  // 各行は [ケース名, 既存 PR の状態, update-branch の終了コード, 期待される gh pr サブコマンド列]:
  // - new: PR が無い → list → create → update-branch
  // - open: 既存の OPEN PR がある → 作らずに update-branch のみ
  // - merged retry: 再実行時に既に MERGED → 何もしない（SHOULD_MERGE=false を出力）
  // - update conflict: update-branch が失敗 → ステップも失敗し、出力は空のまま
  it.each([
    ['new', '', 0, ['list', 'create', 'update-branch']],
    ['open', 'OPEN', 0, ['list', 'update-branch']],
    ['merged retry', 'MERGED', 0, ['list']],
    ['update conflict', 'OPEN', 1, ['list', 'update-branch']],
  ])(
    'refreshes the release PR safely: %s',
    (_name, state, updateStatus, calls) => {
      const dir = mkdtempSync(join(tmpdir(), 'finalize-release-'));
      const output = join(dir, 'output');
      const log = join(dir, 'calls');
      const url = 'https://github.com/QwenLM/qwen-code/pull/15468';
      const step = getStep(
        finalizeWorkflow,
        'Create PR to merge release branch into main',
      );
      // 【補足】YAML の `run: |-` 以降を取り出し、先頭 10 スペースのインデントを除去してスクリプト本体を得る。
      const script = step.split('        run: |-\n')[1].replace(/^ {10}/gm, '');
      try {
        writeFileSync(output, '');
        writeFileSync(log, '');
        // 【補足】偽の gh。呼び出されたサブコマンドを $CALL_LOG に追記し、環境変数 PR_STATE などに応じた結果を返す。
        // update-branch 時点で $GITHUB_OUTPUT がまだ空であること（出力は成功後に書くこと）もここで検査している。
        writeFileSync(
          join(dir, 'gh'),
          `#!/bin/bash
set -euo pipefail
[[ "$1" == pr ]]
printf '%s\\n' "$2" >> "$CALL_LOG"
case "$2" in
  list)
    if [[ -n "$PR_STATE" ]]; then
      printf '%s\\t%s\\n' "$PR_URL" "$PR_STATE"
    fi
    ;;
  create) printf '%s\\n' "$PR_URL" ;;
  update-branch)
    [[ "$#" == 3 && "$3" == "$PR_URL" ]]
    [[ ! -s "$GITHUB_OUTPUT" ]]
    exit "$UPDATE_STATUS"
    ;;
  *) exit 99 ;;
esac
`,
          { mode: 0o755 },
        );
        // 【補足】リトライ待ちの sleep も偽物に差し替え、テストを即座に終わらせる。
        writeFileSync(join(dir, 'sleep'), '#!/bin/bash\nexit 0\n', {
          mode: 0o755,
        });
        const result = spawnSync('bash', ['-e', '-c', script], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 5000,
          env: {
            PATH: `${dir}:${process.env.PATH}`,
            GITHUB_OUTPUT: output,
            CALL_LOG: log,
            PR_URL: url,
            PR_STATE: state,
            UPDATE_STATUS: String(updateStatus),
            RELEASE_BRANCH: 'release/v0.26.1',
            RELEASE_TAG: 'v0.26.1',
          },
        });
        // 【補足】update-branch が失敗した場合は、出力が何も書かれていないこと（後続の承認/自動マージが走らない）を確認。
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(updateStatus);
        expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(calls);
        expect(readFileSync(output, 'utf8')).toBe(
          updateStatus === 0
            ? `PR_URL=${url}\nSHOULD_MERGE=${state !== 'MERGED'}\n`
            : '',
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】リリース処理の再実行（リトライ）時に、既にマージ済みのリリース PR を作り直さないことの静的検証。
  // `--state all` でマージ済みも含めて検索し、MERGED なら SHOULD_MERGE=false にして承認・自動マージを飛ばす。
  it('does not recreate an already merged release PR during retries', () => {
    const pr = getStep(
      finalizeWorkflow,
      'Create PR to merge release branch into main',
    );
    const approve = getStep(finalizeWorkflow, 'Approve release PR');
    const merge = getStep(finalizeWorkflow, 'Enable auto-merge for release PR');

    expect(pr).toContain('--state all');
    expect(pr).toContain('select(.state == "MERGED")');
    expect(pr).toContain('if [[ "${pr_state}" == "MERGED" ]]');
    expect(pr).toContain('SHOULD_MERGE=false');
    expect(approve).toContain("steps.pr.outputs.SHOULD_MERGE == 'true'");
    expect(merge).toContain("steps.pr.outputs.SHOULD_MERGE == 'true'");
  });
});

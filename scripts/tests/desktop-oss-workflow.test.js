/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { getWorkflowJob, getWorkflowStep } from './workflow-helpers.js';

// 【補足】このファイルの役割: デスクトップアプリのリリースワークフロー
// .github/workflows/desktop-release.yml と、成果物を Aliyun OSS（Alibaba Cloud のオブジェクト
// ストレージ、中国向けのダウンロードミラー）へ同期する再利用可能ワークフロー
// .github/workflows/sync-desktop-to-oss.yml を検証するメタテスト。
// 中心となる概念:
//   - 「安定版フィード（stable feed）」: アプリの自動更新機能（Tauri updater）が参照する
//     desktop-latest.json。GitHub の `desktop-latest` リリースと OSS の desktop/latest に置かれる
//   - 「既に公開済み（already_published）」判定: 同じ版を再実行したとき、GitHub と OSS の両方が
//     完全に公開済みならビルド以降を丸ごとスキップする（短絡 = short-circuit）
// 検証方法は 2 種類: YAML 文字列/構造の確認と、偽の gh / curl を PATH に置いてステップの
// シェルスクリプトを実際に bash で実行する「再現（replay）」。
// getWorkflowJob / getWorkflowStep は ./workflow-helpers.js のヘルパーで、YAML テキストから
// 指定ジョブ・ステップの部分文字列を切り出す。

const releaseWorkflow = readFileSync(
  '.github/workflows/desktop-release.yml',
  'utf8',
);
const releaseYaml = parse(releaseWorkflow);
const syncWorkflow = readFileSync(
  '.github/workflows/sync-desktop-to-oss.yml',
  'utf8',
);
const tauriConfig = JSON.parse(
  readFileSync('packages/desktop/src-tauri/tauri.conf.json', 'utf8'),
);
const hasJq = (() => {
  try {
    execFileSync('jq', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
// 【補足】再現テストは bash・POSIX パス・jq を前提にするので、Windows や jq の無い環境ではスキップする。
const replayable = process.platform !== 'win32' && hasJq;

// 【補足】prepare ジョブの「Check whether stable release is already published」ステップを
// 実際に実行し、GITHUB_OUTPUT に書かれた最後の行（already_published=true/false）と標準出力を返す。
// 偽コマンドの振る舞いは環境変数で切り替える:
//   - RELEASE_STATE: 版付きリリース desktop-v1.2.3 の状態（stable/draft/prerelease/malformed/missing）
//   - GH_FEED_STATE: GitHub 側フィードの内容（current=1.2.3 / different=1.2.2 / malformed / missing）
//   - OSS_FEED_STATE: OSS 側フィード（上と同様 + flaky = 1 回目だけ失敗し、リトライで成功）
// 偽 curl はリトライ回数・タイムアウト等の引数が期待どおりかも `[ ... ]` で検査し、違えば失敗する
// （set -e により、条件が偽なら即終了）。overrides で既定の環境変数を上書きしてケースを作る。
function runAlreadyPublishedProbe(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-release-probe-'));
  const bin = join(directory, 'bin');
  const output = join(directory, 'output');
  mkdirSync(bin);
  writeFileSync(output, '');
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
set -euo pipefail
if [ "$1 $2" = 'release view' ]; then
  [ "$3" = 'desktop-v1.2.3' ]
  [ "$4" = '--json' ]
  [ "$5" = 'isDraft,isPrerelease' ]
  case "$RELEASE_STATE" in
    stable) printf '%s\n' '{"isDraft":false,"isPrerelease":false}' ;;
    draft) printf '%s\n' '{"isDraft":true,"isPrerelease":false}' ;;
    prerelease) printf '%s\n' '{"isDraft":false,"isPrerelease":true}' ;;
    malformed) printf '%s\n' '{' ;;
    missing) exit 1 ;;
  esac
  exit 0
fi
if [ "$1 $2" = 'release download' ]; then
  [ "$3" = 'desktop-latest' ]
  target=''
  pattern=''
  while [ "$#" -gt 0 ]; do
    if [ "$1" = '--dir' ]; then
      shift
      target="$1/desktop-latest.json"
    elif [ "$1" = '--pattern' ]; then
      shift
      pattern="$1"
    fi
    shift
  done
  [ "$pattern" = 'desktop-latest.json' ]
  case "$GH_FEED_STATE" in
    current) printf '%s\n' '{"version":"1.2.3"}' > "$target" ;;
    different) printf '%s\n' '{"version":"1.2.2"}' > "$target" ;;
    malformed) printf '%s\n' '{' > "$target" ;;
    missing) exit 1 ;;
  esac
  exit 0
fi
exit 1
`,
  );
  writeFileSync(
    join(bin, 'curl'),
    `#!/usr/bin/env bash
set -euo pipefail
target=''
url=''
attempts=1
retry_delay=''
retry_all_errors=false
connect_timeout=''
max_time=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then
    shift
    target="$1"
  elif [ "$1" = '--retry' ]; then
    shift
    attempts=$(( $1 + 1 ))
  elif [ "$1" = '--retry-delay' ]; then
    shift
    retry_delay="$1"
  elif [ "$1" = '--retry-all-errors' ]; then
    retry_all_errors=true
  elif [ "$1" = '--connect-timeout' ]; then
    shift
    connect_timeout="$1"
  elif [ "$1" = '--max-time' ]; then
    shift
    max_time="$1"
  elif [[ "$1" == https://* ]]; then
    url="$1"
  fi
  shift
done
[ "$url" = 'https://assets.example.test/desktop/latest/desktop-latest.json' ]
[ "$attempts" -eq 3 ]
[ "$retry_delay" = '2' ]
[ "$retry_all_errors" = true ]
[ "$connect_timeout" = '15' ]
[ "$max_time" = '60' ]
attempt=0
while :; do
  attempt=$(( attempt + 1 ))
  case "$OSS_FEED_STATE" in
    current) printf '%s\n' '{"version":"1.2.3"}' > "$target"; exit 0 ;;
    different) printf '%s\n' '{"version":"1.2.2"}' > "$target"; exit 0 ;;
    malformed) printf '%s\n' '{' > "$target"; exit 0 ;;
    missing) exit 1 ;;
    flaky)
      if [ "$attempt" -eq 1 ]; then
        [ "$attempts" -ge 2 ] || exit 1
        continue
      fi
      printf '%s\n' '{"version":"1.2.3"}' > "$target"
      exit 0
      ;;
  esac
done
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  chmodSync(join(bin, 'curl'), 0o755);

  const step = releaseYaml.jobs.prepare.steps.find(
    ({ name }) => name === 'Check whether stable release is already published',
  );
  try {
    const stdout = execFileSync('bash', ['-c', step.run], {
      env: {
        ...process.env,
        ALIYUN_OSS_PUBLIC_BASE_URL: 'https://assets.example.test',
        FEED_TAG: 'desktop-latest',
        GH_FEED_STATE: 'current',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_OUTPUT: output,
        OSS_FEED_STATE: 'current',
        PATH: `${bin}:${process.env.PATH}`,
        RELEASE_CLOBBER: 'false',
        RELEASE_DRAFT: 'false',
        RELEASE_DRY_RUN: 'false',
        RELEASE_ELECTRON_BRIDGE: 'false',
        RELEASE_PRERELEASE: 'false',
        RELEASE_STATE: 'stable',
        RELEASE_TAG: 'desktop-v1.2.3',
        RELEASE_VERSION: '1.2.3',
        ...overrides,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return {
      output: readFileSync(output, 'utf8').trim().split('\n').at(-1),
      stdout,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const feedUpdateStep = releaseYaml.jobs.publish.steps.find(
  ({ name }) => name === 'Update stable updater feed',
);

// Replays the feed step against a gh stub that records every call, so the
// order and arguments of upload/edit/create are checked, not the script text.
// フィード更新ステップを、すべての呼び出しを記録する gh スタブに対して再現実行する。
// これにより、スクリプトの文字列ではなく upload/edit/create の順序と引数を検証できる。
// 【補足】偽 gh は呼び出しごとに連番ファイルへ引数を NUL 区切りで保存する。戻り値の calls は
// 呼び出し順に並べた引数配列の配列。FEED_VERSION で既存フィードの版（'missing' なら存在しない）、
// EDIT_FAILS で `gh release edit` の失敗を模擬する。
function runFeedUpdate(overrides) {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-feed-update-'));
  const bin = join(directory, 'bin');
  const calls = join(directory, 'calls');
  mkdirSync(bin);
  mkdirSync(calls);
  writeFileSync(
    join(bin, 'gh'),
    `#!/usr/bin/env bash
set -euo pipefail
count="$(find "$GH_CALLS" -type f | wc -l | tr -d ' ')"
printf '%s\\0' "$@" > "$GH_CALLS/$count"
case "$1 $2" in
  'release view') [ "$FEED_VERSION" != 'missing' ] ;;
  'release download')
    while [ "$1" != '--dir' ]; do shift; done
    printf '{"version":"%s"}\\n' "$FEED_VERSION" > "$2/desktop-latest.json"
    ;;
  'release edit') [ "$EDIT_FAILS" != 'true' ] ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);

  try {
    const stdout = execFileSync('bash', ['-c', feedUpdateStep.run], {
      cwd: directory,
      env: {
        ...process.env,
        EDIT_FAILS: 'false',
        ELECTRON_BRIDGE: 'false',
        FEED_TAG: 'desktop-latest',
        GH_CALLS: calls,
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        PATH: `${bin}:${process.env.PATH}`,
        RELEASE_TAG: 'desktop-v1.2.3',
        RELEASE_VERSION: '1.2.3',
        ...overrides,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return {
      calls: readdirSync(calls)
        .sort((left, right) => Number(left) - Number(right))
        .map((file) =>
          readFileSync(join(calls, file), 'utf8').split('\0').slice(0, -1),
        ),
      stdout,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('Desktop OSS mirror workflow', () => {
  // 【補足】短絡の配線を YAML 構造で確認: 公開済みチェックは版の決定後に実行され、その出力が
  // prepare ジョブの output となり、build / publish / sync-oss の各ジョブが
  // `already_published != 'true'` を条件に持つこと。Electron ブリッジ用の入力はこの判定に使わない。
  it('short-circuits only after the stable GitHub and OSS publication is complete', () => {
    const prepare = releaseYaml.jobs.prepare;
    const published = prepare.steps.find(
      ({ name }) =>
        name === 'Check whether stable release is already published',
    );
    expect(published.id).toBe('published');
    const stepNames = prepare.steps.map(({ name }) => name);
    expect(stepNames.indexOf('Resolve version')).toBeLessThan(
      stepNames.indexOf('Check whether stable release is already published'),
    );
    expect(published.env).toMatchObject({
      ALIYUN_OSS_PUBLIC_BASE_URL:
        "${{ vars.ALIYUN_OSS_PUBLIC_BASE_URL || 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com' }}",
      FEED_TAG: '${{ env.DESKTOP_FEED_TAG }}',
      GH_TOKEN: '${{ github.token }}',
      RELEASE_CLOBBER: '${{ inputs.clobber }}',
      RELEASE_DRAFT: '${{ inputs.draft }}',
      RELEASE_DRY_RUN: '${{ inputs.dry_run }}',
      RELEASE_PRERELEASE: '${{ inputs.prerelease }}',
      RELEASE_TAG: '${{ steps.version.outputs.tag }}',
      RELEASE_VERSION: '${{ steps.version.outputs.version }}',
    });
    expect(published.env).not.toHaveProperty('RELEASE_ELECTRON_BRIDGE');
    expect(published.run).not.toContain('$RELEASE_ELECTRON_BRIDGE');
    expect(published.run).toContain(
      '::notice::Desktop $RELEASE_VERSION is already published; skipping build, publish and sync-oss.',
    );
    expect(prepare.outputs.already_published).toBe(
      '${{ steps.published.outputs.already_published }}',
    );
    expect(releaseYaml.jobs.build.needs).toBe('prepare');
    expect(releaseYaml.jobs.build.if).toBe(
      "${{ needs.prepare.outputs.already_published != 'true' }}",
    );
    expect(releaseYaml.jobs.publish.needs).toContain('prepare');
    expect(releaseYaml.jobs.publish.if).toBe(
      "${{ (github.event_name == 'release' || inputs.dry_run == false) && github.repository == 'QwenLM/qwen-code' && needs.prepare.outputs.already_published != 'true' }}",
    );
    expect(releaseYaml.jobs['sync-oss'].needs).toContain('prepare');
    expect(releaseYaml.jobs['sync-oss'].if).toBe(
      "${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'release' || (github.event_name == 'workflow_dispatch' && inputs.dry_run == false && inputs.draft == false && inputs.prerelease == false)) && needs.prepare.outputs.already_published != 'true' }}",
    );
  });

  // 【補足】公開済み判定の保守性（conservative）を網羅的に確認する表。true（スキップ）になるのは
  // 版付きリリースが安定版で、GitHub と OSS の両フィードが同じ版 1.2.3 を指す場合だけ
  // （OSS の一時失敗はリトライで回復すれば可、Electron ブリッジの指定は無関係）。
  // それ以外の曖昧・異常・dry run・draft・prerelease・clobber（上書き）指定はすべて false
  // （= 通常どおりビルドする）。誤ってスキップすると公開が欠けるため、迷ったら実行する側に倒す。
  it.skipIf(!replayable).each([
    ['completed stable dispatch', {}, 'already_published=true'],
    [
      'completed stable release event with empty inputs',
      {
        GITHUB_EVENT_NAME: 'release',
        RELEASE_CLOBBER: '',
        RELEASE_DRAFT: '',
        RELEASE_DRY_RUN: '',
        RELEASE_PRERELEASE: '',
      },
      'already_published=true',
    ],
    [
      'missing versioned release',
      { RELEASE_STATE: 'missing' },
      'already_published=false',
    ],
    [
      'draft versioned release',
      { RELEASE_STATE: 'draft' },
      'already_published=false',
    ],
    [
      'prerelease versioned release',
      { RELEASE_STATE: 'prerelease' },
      'already_published=false',
    ],
    [
      'malformed versioned release metadata',
      { RELEASE_STATE: 'malformed' },
      'already_published=false',
    ],
    [
      'missing GitHub feed',
      { GH_FEED_STATE: 'missing' },
      'already_published=false',
    ],
    [
      'different GitHub feed',
      { GH_FEED_STATE: 'different' },
      'already_published=false',
    ],
    [
      'malformed GitHub feed',
      { GH_FEED_STATE: 'malformed' },
      'already_published=false',
    ],
    [
      'missing OSS feed',
      { OSS_FEED_STATE: 'missing' },
      'already_published=false',
    ],
    [
      'different OSS feed',
      { OSS_FEED_STATE: 'different' },
      'already_published=false',
    ],
    [
      'malformed OSS feed',
      { OSS_FEED_STATE: 'malformed' },
      'already_published=false',
    ],
    [
      'OSS feed that recovers on retry',
      { OSS_FEED_STATE: 'flaky' },
      'already_published=true',
    ],
    ['dry run', { RELEASE_DRY_RUN: 'true' }, 'already_published=false'],
    ['draft dispatch', { RELEASE_DRAFT: 'true' }, 'already_published=false'],
    [
      'prerelease dispatch',
      { RELEASE_PRERELEASE: 'true' },
      'already_published=false',
    ],
    [
      'clobber dispatch',
      { RELEASE_CLOBBER: 'true' },
      'already_published=false',
    ],
    [
      'Electron bridge dispatch over a completed release',
      { RELEASE_ELECTRON_BRIDGE: 'true' },
      'already_published=true',
    ],
  ])('reports %s conservatively', (_name, overrides, expected) => {
    expect(runAlreadyPublishedProbe(overrides).output).toBe(expected);
  });

  // 【補足】短絡しなかった場合、その理由を ::notice:: として出力すること（運用者が原因を把握できるように）。
  it.skipIf(!replayable).each([
    [
      'GitHub feed lags',
      { GH_FEED_STATE: 'different' },
      "the GitHub stable feed is '1.2.2', expected 1.2.3",
    ],
    [
      'release is missing',
      { RELEASE_STATE: 'missing' },
      "release 'desktop-v1.2.3' could not be inspected",
    ],
    [
      'release is not stable',
      { RELEASE_STATE: 'draft' },
      "release 'desktop-v1.2.3' is not a published stable release",
    ],
    [
      'GitHub feed is missing',
      { GH_FEED_STATE: 'missing' },
      "the GitHub stable feed 'desktop-latest' has no readable desktop-latest.json",
    ],
    [
      'OSS mirror lags',
      { OSS_FEED_STATE: 'different' },
      "the OSS mirror feed is '1.2.2', expected 1.2.3",
    ],
    [
      'OSS mirror is unreachable',
      { OSS_FEED_STATE: 'missing' },
      'the OSS mirror feed could not be downloaded',
    ],
  ])('says why %s did not short-circuit', (_name, overrides, reason) => {
    const { output, stdout } = runAlreadyPublishedProbe(overrides);
    expect(output).toBe('already_published=false');
    expect(stdout).toContain('::notice::Already-published check stopped:');
    expect(stdout).toContain(reason);
  });

  // 【補足】短絡した場合も、何をスキップしたかを ::notice:: で説明すること。
  it.skipIf(!replayable)('explains a successful short-circuit', () => {
    expect(runAlreadyPublishedProbe().stdout).toContain(
      '::notice::Desktop 1.2.3 is already published; skipping build, publish and sync-oss.',
    );
  });

  // 【補足】OSS へミラーするのは公開済みの安定版だけ: PR では動かず、版番号の形式（X.Y.Z /
  // SemVer のプレリリース接尾辞）を検証し、sync-oss は dry run・draft・prerelease を除外する。
  // さらに secrets: inherit（全シークレットの引き渡し）を使わないこと。
  it('mirrors only published stable Desktop releases', () => {
    expect(syncWorkflow).not.toContain('pull_request:');
    expect(releaseWorkflow).toContain(
      "desktop-release-${{ inputs.dry_run && inputs.version || 'publish' }}",
    );
    const prepare = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'prepare'),
      'Resolve version',
    );
    expect(prepare).toContain("IS_DRAFT: '${{ inputs.draft }}'");
    expect(prepare).toContain("IS_DRY_RUN: '${{ inputs.dry_run }}'");
    expect(prepare).toContain("IS_PRERELEASE: '${{ inputs.prerelease }}'");
    expect(prepare).toContain(
      'Published stable Desktop versions must use X.Y.Z',
    );
    expect(prepare).toContain(
      'Desktop prereleases must use a SemVer prerelease suffix',
    );

    const syncOss = getWorkflowJob(releaseWorkflow, 'sync-oss');
    expect(syncOss).toContain(
      "if: \"${{ github.repository == 'QwenLM/qwen-code' && (github.event_name == 'release' || (github.event_name == 'workflow_dispatch' && inputs.dry_run == false && inputs.draft == false && inputs.prerelease == false)) && needs.prepare.outputs.already_published != 'true' }}\"",
    );
    expect(syncOss).toContain("- 'publish'");
    expect(syncOss).toContain("source: 'artifact'");
    expect(syncOss).toContain(
      'follows_release: "${{ github.event_name == \'release\' }}"',
    );
    expect(syncOss).not.toContain('secrets: inherit');
  });

  // 【補足】最小権限: ワークフロー全体は contents: read、再利用ワークフローには
  // OSS のアクセスキー 2 つだけを明示的に渡す。
  it('passes only the OSS credentials into the reusable workflow', () => {
    expect(releaseWorkflow).toContain("permissions:\n  contents: 'read'");
    const syncOss = getWorkflowJob(releaseWorkflow, 'sync-oss');
    expect(syncOss).toContain(
      "permissions:\n      actions: 'read'\n      contents: 'read'",
    );
    for (const secret of [
      'ALIYUN_OSS_ACCESS_KEY_ID',
      'ALIYUN_OSS_ACCESS_KEY_SECRET',
    ]) {
      expect(syncWorkflow).toContain(`${secret}:\n        required: true`);
      expect(syncOss).toContain(`${secret}: '\${{ secrets.${secret} }}'`);
    }
  });

  // 【補足】OSS 同期の順序: 1. 資産を検証して SHA256SUMS を作る 2. 版付きパス desktop/v<版> に
  // アップロード 3. OSS 上でハッシュを検証 4. その後で初めて latest フィードを公開する。
  // フィードを先に進めると、まだ存在しない資産を自動更新が取りに行ってしまうため。
  it('publishes verified versioned assets before advancing the OSS feed', () => {
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    const prepare = getWorkflowStep(sync, 'Verify and prepare mirror assets');
    expect(prepare).toContain(
      '--base-url "${ALIYUN_OSS_PUBLIC_BASE_URL}/desktop/v${VERSION}"',
    );
    // Only the re-mirror path may treat a platform as optional; the artifact
    // path is a fresh build and must fail if a leg did not upload (#12806).
    // プラットフォームの欠落を許容してよいのは再ミラー（re-mirror）経路だけ。artifact 経路は
    // 新規ビルドなので、どれかの leg がアップロードしていなければ失敗しなければならない（#12806）。
    expect(prepare).toContain("SOURCE: '${{ steps.release.outputs.source }}'");
    expect(prepare).toContain(`if [ "$SOURCE" = 'release' ]; then`);
    expect(prepare).toContain(
      'for suffix in linux-x64-rpm-fedora44 linux-x64-rpm-rhel10; do',
    );
    expect(prepare).toContain(
      'find . -maxdepth 1 -name "*-${suffix}.rpm" -print -quit',
    );
    expect(prepare).toContain(
      'manifest_args=(--allow-missing-platform linux-aarch64)',
    );
    // Pin the containment, not only the pieces: hoisting the tolerant
    // assignment into the unconditional declaration above the guard leaves
    // every string above present and the `if` block merely redundant, yet a
    // SOURCE=artifact fresh build whose arm64 leg failed to upload then
    // publishes the mirror feed without linux-aarch64 and exits 0 — #12806
    // again, with this test green.
    // 部品の存在だけでなく「包含関係」を固定する: 許容する代入を、ガードの上にある無条件の宣言へ
    // 引き上げても、上の文字列はすべて残り `if` ブロックが冗長になるだけ。しかしその場合、arm64 の
    // leg がアップロードに失敗した SOURCE=artifact の新規ビルドが、linux-aarch64 の無いミラーフィードを
    // 公開して終了コード 0 で終わる — このテストが緑のまま #12806 が再発する。
    expect(prepare).toContain(
      'manifest_args=()\n' +
        `          if [ "$SOURCE" = 'release' ]; then\n` +
        '            manifest_args=(--allow-missing-platform linux-aarch64)\n' +
        '          fi',
    );
    // Pin the effect, not only the pieces: the declaration and the `if` guard
    // both survive a refactor that drops the expansion, and an unexpanded array
    // is not an error under `set -u` — the mirror would then die with
    // `found 0` on exactly the path this flag exists for.
    // 部品だけでなく「効果」を固定する: 配列の展開を落とすリファクタリングをしても、宣言と `if` ガードは
    // 両方残る。そして展開されない配列は `set -u` のもとでもエラーにならない — その場合ミラーは、
    // まさにこのフラグが存在する理由である経路で `found 0` によって失敗する。
    // 【補足】つまり "${manifest_args[@]}" が実際にマニフェスト生成コマンドへ渡されていることを確認する。
    expect(prepare).toMatch(
      /create-desktop-update-manifest\.mjs[\s\S]*?"\$\{manifest_args\[@\]}"/,
    );
    expect(prepare).toContain('sha256sum -- * > SHA256SUMS.txt');

    const upload = getWorkflowStep(
      sync,
      'Upload versioned assets to Aliyun OSS',
    );
    expect(upload).toContain('--prefix "desktop/v${VERSION}"');

    const latest = getWorkflowStep(
      sync,
      'Publish latest manifest to Aliyun OSS',
    );
    expect(latest).toContain("--prefix 'desktop/latest'");
    expect(latest).toContain('dist/desktop/desktop-latest.json');
    expect(latest).not.toContain('.dmg');

    const verifyIndex = sync.indexOf(
      "name: 'Verify versioned assets on Aliyun OSS'",
    );
    expect(verifyIndex).toBeGreaterThan(0);
    expect(verifyIndex).toBeLessThan(
      sync.indexOf("name: 'Publish latest manifest to Aliyun OSS'"),
    );
    expect(
      getWorkflowStep(sync, 'Verify versioned assets on Aliyun OSS'),
    ).toContain('sha256sum -c SHA256SUMS.txt');
    expect(
      getWorkflowStep(sync, 'Verify latest manifest on Aliyun OSS'),
    ).toContain('cmp ');
  });

  // 【補足】フィードを進めてよいのは GitHub の安定版フィードと一致する版だけ（sort -V で版比較し、
  // 新しい版を古い版で上書きしない）。OSS 側も GitHub フィードと一致した場合（matches=true）だけ
  // latest を公開・検証する。
  it('advances the OSS feed only for the current GitHub stable version', () => {
    const publish = getWorkflowJob(releaseWorkflow, 'publish');
    // The other side of the strictness split. A fresh build must never be able
    // to tolerate a missing leg: an operator unblocking a release by adding the
    // flag here would drop the key from the primary feed while the arm64 asset
    // still ships — #12806 again, with every test green and no step failing.
    // 厳格さを分けたもう一方の側。新規ビルドは leg の欠落を決して許容してはならない: リリースを
    // 通すために運用者がここへフラグを追加すると、arm64 の資産は出荷されるのにメインのフィードから
    // そのキーが消える — すべてのテストが緑で、どのステップも失敗しないまま #12806 が再発する。
    const generateManifest = getWorkflowStep(
      publish,
      'Generate checksums and updater manifest',
    );
    expect(generateManifest).toContain('create-desktop-update-manifest.mjs');
    expect(generateManifest).not.toContain('--allow-missing-platform');
    const updateFeed = getWorkflowStep(publish, 'Update stable updater feed');
    expect(updateFeed).toContain('sort -V');
    expect(updateFeed).toContain(
      'Desktop $RELEASE_VERSION will not replace newer stable feed $current',
    );
    // The page notes link to the versioned release; the replay below sets the
    // tag itself, so only this pin notices the binding going missing.
    // ページの説明文は版付きリリースへリンクする。下の再現テストはタグを自前で設定するので、
    // この結び付き（env.RELEASE_TAG）が失われたことに気付けるのはこの固定だけ。
    expect(feedUpdateStep.env.RELEASE_TAG).toBe(
      '${{ needs.prepare.outputs.tag }}',
    );

    const sync = getWorkflowJob(syncWorkflow, 'sync');
    const check = getWorkflowStep(
      sync,
      'Check whether release matches GitHub stable feed',
    );
    expect(check).toContain("gh release download 'desktop-latest'");
    expect(check).toContain("SOURCE: '${{ steps.release.outputs.source }}'");
    expect(check).toContain('elif [ "$SOURCE" = \'artifact\' ]; then');
    expect(check).toContain('sort -V');
    expect(check).toContain('GitHub stable feed is already newer at $actual');
    expect(check).toContain(
      'GitHub stable feed is $actual after publishing Desktop $expected',
    );
    expect(check).toContain('echo \'matches=true\' >> "$GITHUB_OUTPUT"');
    expect(check).toContain('echo \'matches=false\' >> "$GITHUB_OUTPUT"');
    expect(check).toContain(
      'expected="$(jq -r \'.version\' dist/desktop/desktop-latest.json)"',
    );
    expect(check).toContain(
      'actual="$(jq -r \'.version\' "$directory/desktop-latest.json")"',
    );
    expect(
      getWorkflowStep(sync, 'Publish latest manifest to Aliyun OSS'),
    ).toContain('if: "${{ steps.latest.outputs.matches == \'true\' }}"');
    expect(
      getWorkflowStep(sync, 'Verify latest manifest on Aliyun OSS'),
    ).toContain('if: "${{ steps.latest.outputs.matches == \'true\' }}"');
  });

  // 【補足】フィード更新が正常に進むときに期待される gh 呼び出しの列:
  // view（存在確認）→ download（現在の版を取得）→ upload（--clobber で上書き）→ edit（タイトル・
  // 説明文を更新。--latest=false で GitHub の "Latest" 表示は奪わない）。
  const feedPageTitle = 'Qwen Code Desktop latest (v1.2.3)';
  const feedPageNotes = expect.stringContaining(
    'https://github.com/QwenLM/qwen-code/releases/tag/desktop-v1.2.3',
  );
  const advanceCalls = [
    ['release', 'view', 'desktop-latest'],
    [
      'release',
      'download',
      'desktop-latest',
      '--dir',
      expect.any(String),
      '--pattern',
      'desktop-latest.json',
    ],
    [
      'release',
      'upload',
      'desktop-latest',
      'release-assets/desktop-latest.json',
      '--clobber',
    ],
    [
      'release',
      'edit',
      'desktop-latest',
      '--title',
      feedPageTitle,
      '--notes',
      feedPageNotes,
      '--latest=false',
    ],
  ];

  // 【補足】既存フィードが古い版、または同じ版（再実行）なら、フィードを進めてページ文言も書き換える。
  it.skipIf(!replayable).each([
    ['an older feed', '1.2.2'],
    ['a same-version rerun', '1.2.3'],
  ])('rewrites the feed page text after advancing %s', (_name, feedVersion) => {
    expect(runFeedUpdate({ FEED_VERSION: feedVersion }).calls).toEqual(
      advanceCalls,
    );
  });

  // 【補足】既存フィードの方が新しければ、view と download だけで止まり、上書きしない。
  it.skipIf(!replayable)(
    'leaves a newer feed and its page text untouched',
    () => {
      const { calls, stdout } = runFeedUpdate({ FEED_VERSION: '1.2.4' });
      expect(calls).toEqual(advanceCalls.slice(0, 2));
      expect(stdout).toContain('will not replace newer stable feed 1.2.4');
    },
  );

  // 【補足】フィード本体の更新後にページ文言の edit だけ失敗しても、ジョブは失敗させず警告に留める
  // （自動更新に必要なのはフィード JSON の方だから）。
  it.skipIf(!replayable)(
    'warns instead of failing when only the page text update fails',
    () => {
      const { calls, stdout } = runFeedUpdate({
        EDIT_FAILS: 'true',
        FEED_VERSION: '1.2.2',
      });
      expect(calls).toEqual(advanceCalls);
      expect(stdout).toContain('::warning::');
    },
  );

  // 【補足】フィード用リリースが無ければ、同じタイトル・説明文で新規作成する。
  it.skipIf(!replayable)(
    'creates a missing feed with the same page text',
    () => {
      expect(runFeedUpdate({ FEED_VERSION: 'missing' }).calls).toEqual([
        ['release', 'view', 'desktop-latest'],
        [
          'release',
          'create',
          'desktop-latest',
          'release-assets/desktop-latest.json',
          '--title',
          feedPageTitle,
          '--notes',
          feedPageNotes,
          '--latest=false',
        ],
      ]);
    },
  );

  // 【補足】再利用ワークフロー側でも、版の形式と draft/prerelease でないことを独立に検証する（多層防御）。
  it('sync workflow validates stable-only releases in the reusable job', () => {
    expect(syncWorkflow).not.toContain('pull_request:');
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    const resolve = getWorkflowStep(sync, 'Resolve release');
    expect(resolve).toContain('^[0-9]+\\.[0-9]+\\.[0-9]+$');
    expect(resolve).toContain("!= 'artifact'");
    expect(resolve).toContain("!= 'release'");
    expect(getWorkflowStep(sync, 'Download GitHub release assets')).toContain(
      '.isDraft == false and .isPrerelease == false',
    );
  });

  // 【補足】アプリに組み込まれた自動更新の取得先（tauri.conf.json）と、同期先の既定 URL の
  // オリジンが一致していること。ずれると更新が届かない。
  it('keeps the workflow default aligned with the shipped updater endpoint', () => {
    const firstEndpoint = tauriConfig.plugins.updater.endpoints[0];
    expect(syncWorkflow).toContain(new URL(firstEndpoint).origin);
  });

  // 【補足】sync ジョブは main ブランチか、リリースイベントに追従する場合（follows_release）に実行できる。
  // follows_release は省略可能（既定 false）な boolean 入力であること。
  it('admits the release path in the reusable sync job gate', () => {
    const sync = getWorkflowJob(syncWorkflow, 'sync');
    expect(sync).toContain(
      "if: \"${{ github.repository == 'QwenLM/qwen-code' && (github.ref == 'refs/heads/main' || inputs.follows_release) }}\"",
    );
    expect(syncWorkflow).toContain(
      "      follows_release:\n        default: false\n        type: 'boolean'",
    );
    expect(syncWorkflow).not.toContain(
      '      follows_release:\n        required: true',
    );
  });

  // 【補足】ソースコミットの妥当性確認: main からの実行か、公開済みリリースに追従する場合だけ許可する。
  // リリースイベントではタグのコミット自体ではなく、その親（${sha}^）が main の祖先であることを
  // git merge-base --is-ancestor で確認する（その順序も固定）。ビルドするのは元の sha のまま。
  it('resolves the release tag parent before the main ancestry check', () => {
    const source = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'prepare'),
      'Resolve Qwen Code source',
    );
    expect(source).toContain(
      'if [ "$GITHUB_REF_NAME" != \'main\' ] && [ "$GITHUB_EVENT_NAME" != \'release\' ]; then',
    );
    expect(source).toContain(
      '::error::Published desktop releases must run from main or follow a published release.',
    );
    expect(source).toContain('ancestor="$sha"');
    expect(source).toContain('if [ "$GITHUB_EVENT_NAME" = \'release\' ]; then');
    expect(source).toContain('ancestor="$(git rev-parse "${sha}^")"');
    expect(source).toContain(
      'git merge-base --is-ancestor "$ancestor" refs/remotes/origin/main',
    );
    expect(
      source.indexOf('ancestor="$(git rev-parse "${sha}^")"'),
    ).toBeGreaterThan(source.indexOf('ancestor="$sha"'));
    expect(
      source.indexOf('ancestor="$(git rev-parse "${sha}^")"'),
    ).toBeLessThan(source.indexOf('git merge-base --is-ancestor "$ancestor"'));
    expect(source).toContain('sha="$(git rev-parse FETCH_HEAD)"');
    expect(source).toContain('echo "sha=$sha" >> "$GITHUB_OUTPUT"');
    expect(source).not.toContain('sha="$ancestor"');
  });

  // 【補足】フィードを上書きする publish ジョブは production-release 環境（承認ゲート付き）の後ろに置く。
  it('puts the feed-clobbering publish behind the deployment gate', () => {
    const publish = getWorkflowJob(releaseWorkflow, 'publish');
    expect(publish).toContain("environment:\n      name: 'production-release'");
  });
});

// 【補足】GitHub のリリース公開イベント（release: published）による自動リリース経路の検証。
describe('Desktop release event', () => {
  // 【補足】古い版（過去のタグ）をビルドする場合、pnpm-lock.yaml があれば pnpm、無ければ npm ci で
  // 依存関係をインストールする（パッケージマネージャー移行前の版にも対応するため）。
  it('installs historical Qwen Code refs with their available lockfile', () => {
    const install = getWorkflowStep(
      getWorkflowJob(releaseWorkflow, 'build'),
      'Install Qwen Code dependencies',
    );
    expect(install).toContain("shell: 'bash'");
    expect(install).toContain('if [ -f pnpm-lock.yaml ]');
    expect(install).toContain(
      'corepack pnpm install --frozen-lockfile --prefer-offline',
    );
    expect(install).toContain('npm ci --no-audit --progress=false');
  });

  // 【補足】自動公開の条件: 本家リポジトリ、変数 RELEASE_DESKTOP_SYNC_PUBLISH が 'true'、タグが 'v' で
  // 始まり、プレリリースでないこと。版・ref はリリースタグ名、なければ手動入力から取る。
  it('gates automatic publishing like the VS Code release workflow', () => {
    expect(releaseWorkflow).toContain("release:\n    types: ['published']");
    const prepare = getWorkflowJob(releaseWorkflow, 'prepare');
    expect(prepare).toContain(
      "github.event_name != 'release' ||\n" +
        '        (\n' +
        "          github.repository == 'QwenLM/qwen-code' &&\n" +
        "          vars.RELEASE_DESKTOP_SYNC_PUBLISH == 'true' &&\n" +
        "          startsWith(github.event.release.tag_name, 'v') &&\n" +
        '          github.event.release.prerelease == false',
    );
    expect(prepare).toContain(
      "INPUT_VERSION: '${{ github.event.release.tag_name || inputs.version }}'",
    );
    expect(prepare).toContain(
      "INPUT_REF: '${{ github.event.release.tag_name || inputs.qwen_code_ref }}'",
    );
    expect(releaseWorkflow).not.toContain(
      '      follows_release:\n        default:',
    );
    expect(prepare).toContain('$GITHUB_EVENT_NAME');
    expect(prepare).toContain('if [ "$IS_DRY_RUN" != \'true\' ]; then');
    expect(getWorkflowJob(releaseWorkflow, 'build')).toContain(
      "github.event_name == 'release' || inputs.dry_run == false",
    );
    expect(getWorkflowJob(releaseWorkflow, 'publish')).toContain(
      "github.event_name == 'release' || inputs.dry_run == false",
    );
    expect(getWorkflowJob(releaseWorkflow, 'sync-oss')).toContain(
      'follows_release: "${{ github.event_name == \'release\' }}"',
    );
  });
});

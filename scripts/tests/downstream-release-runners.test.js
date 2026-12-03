/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: リリース系 GitHub Actions ワークフロー（.github/workflows/*.yml）を YAML として
// パースし、「どのジョブがどのランナー（runs-on）で動くか」と「事前準備（preflight）ステップの形」を固定する
// メタテスト。リリース用の専用セルフホストランナー群（ecs-qwen-release-host）を変数
// ECS_RELEASE_HOST_RUNNER_ENABLED でオプトインし、無効時やフォークでは GitHub ホストランナーに戻ることを確認する。
// AGENTS.md の「CI 定義を変えたら scripts/tests のメタテストも更新する」ルールの対象ファイル。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = (name) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
// Architecture-free jobs can use either reserved ARM64 or x64 slots.
// CPU アーキテクチャに依存しないジョブは、予約済みの ARM64 枠と x64 枠のどちらでも使える。
// 【補足】[ワークフローファイル名, ジョブ ID] の組の一覧。
const routes = [
  ['release-vscode-companion', 'prepare'],
  ['release-vscode-companion', 'build'],
  ['release-vscode-companion', 'publish'],
  ['finalize-release', 'finalize'],
  ['desktop-release', 'publish'],
  ['release-chrome-extension', 'build'],
  ['release-chrome-extension', 'publish'],
  ['build-and-publish-image', 'build-and-push-to-ghcr'],
];
// 【補足】各リリースジョブの先頭に置くべきインライン事前準備スクリプトの「正解」全文。
// gh api で実行中コミット（WORKFLOW_SHA）の .github/scripts/ からスクリプトを最大 3 回の再試行で取得し、
// ランナー準備・Node 22 であることの確認・ディスク残量チェックを行う。文字列完全一致で比較する。
const canonicalPreflightBootstrap = `set -euo pipefail
bootstrap=$(mktemp -d "\${RUNNER_TEMP:?}/release-bootstrap.XXXXXX")
trap 'rm -rf -- "$bootstrap"' EXIT
export GH_CONFIG_DIR="$bootstrap/gh"
mkdir -p "$GH_CONFIG_DIR"
for script in prepare-release-runner.sh check-disk-floor.sh; do
  for attempt in 1 2 3; do
    if gh api "repos/\${GITHUB_REPOSITORY}/contents/.github/scripts/\${script}?ref=\${WORKFLOW_SHA}" --jq .content | base64 --decode > "$bootstrap/$script" && [ -s "$bootstrap/$script" ]; then
      break
    fi
    [ "$attempt" -lt 3 ] || exit 1
    sleep 2
  done
done
bash "$bootstrap/prepare-release-runner.sh"
node -e 'if (Number(process.versions.node.split(".")[0]) !== 22) throw new Error("Release hosts require Node 22")'
bash "$bootstrap/check-disk-floor.sh" "$GITHUB_WORKSPACE" "$RUNNER_TEMP"`;

// 【補足】ステップが上記の事前準備ステップそのものか（セルフホスト時のみ実行・runner.temp で実行・
// トークンと SHA を env で渡す、など）を判定する述語。`?.` はオプショナルチェーンで、step が undefined でも例外にならない。
const isInlinePreflight = (step) =>
  step?.uses === undefined &&
  step?.if === "${{ runner.environment == 'self-hosted' }}" &&
  step?.['working-directory'] === '${{ runner.temp }}' &&
  step?.shell === 'bash' &&
  step?.env?.GH_TOKEN === '${{ github.token }}' &&
  step?.env?.WORKFLOW_SHA === '${{ github.workflow_sha }}' &&
  step?.run === canonicalPreflightBootstrap;

// The VSCode build is a matrix: only the universal leg is architecture-free.
// VSCode 拡張のビルドはマトリクス構成で、アーキテクチャ非依存なのは universal の脚（leg）だけ。
const matrixLeg = (file, id) =>
  file === 'release-vscode-companion' && id === 'build';

describe('downstream release pool', () => {
  it.each(routes)(
    '%s / %s opts in to the isolated pool with a hosted fallback',
    (file, id) => {
      const job = workflow(file).jobs[id];
      const route = (
        enabled,
        repository = 'QwenLM/qwen-code',
        matrix = { os: 'ubuntu-latest', universal: true },
      ) =>
        // Evaluate these fixed repository expressions for the supported routing cases.
        // リポジトリに固定で書かれたこれらの式を、サポートするルーティングの各ケースについて評価する。
        // 【補足】runs-on の `${{ ... }}` の中身（slice(3, -2) で外側を剥がす）を JavaScript の式として
        // Function コンストラクタで評価し、github / vars / matrix / fromJSON を偽の値で与えている。
        // GitHub Actions の式構文が JS とほぼ同じ（&&, ||, 文字列比較）であることを利用した簡易評価器。
        Function(
          'github',
          'vars',
          'matrix',
          'fromJSON',
          `return (${job['runs-on'].slice(3, -2)})`,
        )(
          { repository },
          { ECS_RELEASE_HOST_RUNNER_ENABLED: enabled },
          matrix,
          JSON.parse,
        );
      expect(route('true')).toEqual([
        'self-hosted',
        'linux',
        'ecs-qwen-release-host',
      ]);
      expect([route(''), route('false'), route('true', 'fork/repo')]).toEqual(
        matrixLeg(file, id)
          ? ['ubuntu-latest', 'ubuntu-latest', 'ubuntu-latest']
          : [['ubuntu-latest'], ['ubuntu-latest'], ['ubuntu-latest']],
      );
      if (matrixLeg(file, id)) {
        // Native legs keep their own platforms, including the linux-x64 one:
        // it resolves native dependencies for the host it builds on.
        // ネイティブの脚は linux-x64 を含めて各自のプラットフォームを保つ:
        // ビルドするホスト向けにネイティブ依存を解決するためである。
        for (const os of ['windows-latest', 'macos-latest', 'macos-15-intel'])
          expect(
            route('true', 'QwenLM/qwen-code', { os, universal: false }),
          ).toBe(os);
        expect(
          route('true', 'QwenLM/qwen-code', {
            os: 'ubuntu-latest',
            universal: false,
          }),
        ).toBe('ubuntu-latest');
      }
      // 【補足】事前準備ステップは先頭（GHCR イメージのジョブだけは 2 番目）にあり、
      // セルフホスト時は setup-node をスキップする（ランナーに Node 22 が用意済みのため）ことを確認する。
      const init = job.steps.findIndex(isInlinePreflight);
      expect(init).toBe(id === 'build-and-push-to-ghcr' ? 1 : 0);
      for (const setup of job.steps.filter((s) =>
        s.uses?.startsWith('actions/setup-node@'),
      )) {
        expect(setup.if).toContain("runner.environment != 'self-hosted'");
      }
    },
  );

  // The preflight wipes the workspace before actions/checkout, so it cannot
  // use a './' local action (which resolves against GITHUB_WORKSPACE and would
  // need a checkout first) and must not use a '$/' self-repository action
  // (which downloads the entire ~100 MB repository archive during Set up job).
  // Instead, every routed job runs the exact same inline bootstrap in
  // runner.temp to fetch the pinned scripts at github.workflow_sha via gh api.
  //
  // 日本語
  // 事前準備は actions/checkout より前にワークスペースを消去するので、'./' のローカルアクション
  // （GITHUB_WORKSPACE 基準で解決され、先にチェックアウトが必要）は使えず、'$/' の自リポジトリアクション
  // （Set up job の間にリポジトリ全体の約 100 MB のアーカイブをダウンロードする）も使ってはならない。
  // 代わりに、ルーティングされた全ジョブが runner.temp でまったく同じインラインのブートストラップを実行し、
  // gh api で github.workflow_sha に固定されたスクリプトを取得する。
  it('runs the shared inline preflight from the running commit, before checkout', () => {
    for (const [file, id] of [
      ...routes,
      ['release-sdk', 'build-sdk'],
      ['audio-capture-prebuilds', 'build'],
      ['audio-capture-prebuilds', 'collect'],
    ]) {
      const steps = workflow(file).jobs[id].steps;
      const preflight = steps.findIndex(isInlinePreflight);
      const checkout = steps.findIndex((s) =>
        s.uses?.startsWith('actions/checkout@'),
      );
      expect(preflight, `${file}/${id}`).toBeGreaterThanOrEqual(0);
      if (checkout !== -1)
        expect(preflight, `${file}/${id}`).toBeLessThan(checkout);
      for (const step of steps) {
        expect(String(step.uses ?? ''), `${file}/${id}`).not.toMatch(/^\$\//);
      }
    }
  });

  it('keeps incompatible native builds and npm provenance publishers hosted', () => {
    expect(workflow('desktop-release').jobs.build['runs-on']).toBe(
      '${{ matrix.os }}',
    );
    expect(workflow('release-sdk').jobs['release-sdk']['runs-on']).toBe(
      'ubuntu-latest',
    );
    expect(workflow('live-host-release').jobs.publish['runs-on']).toBe(
      'ubuntu-latest',
    );
    // These execute a hardcoded linux-amd64 ossutil, so they cannot ride the
    // architecture-free routes. Their migration to the reserved x64 slot is
    // separate from this change.
    // これらはハードコードされた linux-amd64 版 ossutil を実行するため、アーキテクチャ非依存のルートには乗れない。
    // 予約済み x64 枠への移行はこの変更とは別に行う。
    for (const [file, id] of [
      ['sync-release-to-oss', 'sync'],
      ['sync-desktop-to-oss', 'sync'],
      ['sync-live-host-to-oss', 'sync'],
      ['release-managed-runtime', 'release'],
    ]) {
      const text = readFileSync(`.github/workflows/${file}.yml`, 'utf8');
      expect(text).toContain('linux-amd64.zip');
      expect(workflow(file).jobs[id]['runs-on']).toBe('ubuntu-latest');
    }
  });

  // 【補足】セルフホストランナーはジョブ間でマシンが使い回されるため、git/npm/docker/gh の設定や認証情報が
  // 次のジョブへ残らないよう、各ツールの設定ディレクトリを一時領域に向ける環境変数が設定されていることを確認する。
  it('isolates persistent tool and credential state', () => {
    const script = readFileSync(
      '.github/scripts/prepare-release-runner.sh',
      'utf8',
    );
    for (const setting of [
      'GIT_CONFIG_GLOBAL',
      'NPM_CONFIG_USERCONFIG',
      'NPM_CONFIG_PREFIX',
      'DOCKER_CONFIG',
      'GH_CONFIG_DIR',
    ])
      expect(script).toContain(setting);
  });
});

// 【補足】SDK リリースは「ビルド（build-sdk、セルフホスト）」と「公開（release-sdk、GitHub ホスト。npm の
// provenance（出所証明）付き公開はホストランナーが必要）」の 2 ジョブに分かれる。成果物の受け渡しと、
// ECS ビルド失敗時にホスト側で黙って再ビルドしないことを検証する。
describe('SDK build/publish handoff', () => {
  const jobs = workflow('release-sdk').jobs;
  const builder = jobs['build-sdk'];
  const publisher = jobs['release-sdk'];
  it('builds on opt-in only and never silently rebuilds after an ECS failure', () => {
    expect(builder.if).toContain(
      "vars.ECS_RELEASE_HOST_RUNNER_ENABLED == 'true'",
    );
    // The builder's label is a literal array rather than a switched
    // expression, so the arch-free contract needs its own assertion: the
    // pool has both architectures and this job only bundles with Node.
    // ビルダーのラベルは条件で切り替わる式ではなくリテラルの配列なので、アーキテクチャ非依存という
    // 約束には専用のアサーションが要る: プールには両アーキテクチャがあり、このジョブは Node でバンドルするだけである。
    expect(builder['runs-on']).toEqual([
      'self-hosted',
      'linux',
      'ecs-qwen-release-host',
    ]);
    expect(builder.permissions).toEqual({ contents: 'read' });
    expect(
      builder.steps.find((s) => s.name === 'Checkout').with[
        'persist-credentials'
      ],
    ).toBe(false);
    expect(publisher.needs).toEqual(['build-sdk']);
    expect(publisher.if).toContain("needs.build-sdk.result == 'success'");
    expect(publisher.if).toContain(
      "needs.build-sdk.result == 'skipped' && vars.ECS_RELEASE_HOST_RUNNER_ENABLED != 'true'",
    );
    const shared = builder.steps.filter((s) => s.if?.includes('env.BUILD_SDK'));
    for (const step of shared) expect(publisher.steps).toContainEqual(step);
    expect(publisher.env.BUILD_SDK).toBe(
      "${{ needs.build-sdk.result != 'success' }}",
    );
  });
  // 【補足】公開ジョブがビルドジョブと同じソース SHA・同じ成果物 ID を使うこと、テスト後に CLI を元に戻してから
  // パックすること、npm publish が --ignore-scripts --provenance 付きで integrity を確認することを検証する。
  it('pins source and artifact identity and restores the chosen CLI after tests', () => {
    expect(
      publisher.steps.find((s) => s.name === 'Checkout').with.ref,
    ).toContain('needs.build-sdk.outputs.source_sha');
    expect(
      publisher.steps.find((s) => s.name === 'Download the tested SDK package')
        .with['artifact-ids'],
    ).toBe('${{ needs.build-sdk.outputs.artifact_id }}');
    const names = builder.steps.map((s) => s.name);
    for (const mode of ['npm', 'source'])
      expect(
        names.indexOf(`Restore CLI into SDK (from ${mode})`),
      ).toBeGreaterThan(names.indexOf('Run SDK Integration Tests'));
    expect(
      names.indexOf('Pack the tested SDK without lifecycle scripts'),
    ).toBeGreaterThan(names.indexOf('Record bundled CLI version'));
    const publish = publisher.steps.find(
      (s) => s.name === 'Publish @qwen-code/sdk',
    );
    expect(publish.run).toContain(
      'npm publish "$tarball" --ignore-scripts --provenance',
    );
    expect(publish.run).toContain('dist.integrity');
    expect(jobs['report-failure'].if).toContain(
      "needs.build-sdk.result == 'failure'",
    );
    expect(jobs['report-failure'].if).toContain('inputs.dry_run != true');
  });
});

// 【補足】音声キャプチャのネイティブ prebuild（audio-capture-prebuilds.yml）のランナー選択と、
// Linux バイナリを古い glibc のコンテナでビルドする（新しいホストの glibc に依存させない）ことを検証する。
describe('audio release slots', () => {
  const audio = workflow('audio-capture-prebuilds');
  const release = workflow('release');
  const route = (job, matrix, enabled, repository = 'QwenLM/qwen-code') =>
    Function(
      'github',
      'vars',
      'matrix',
      'fromJSON',
      'startsWith',
      'format',
      `return (${job['runs-on'].slice(3, -2)})`,
    )(
      { repository },
      { ECS_RELEASE_HOST_RUNNER_ENABLED: enabled },
      matrix,
      JSON.parse,
      (value, prefix) => value.startsWith(prefix),
      (template, value) => template.replace('{0}', value),
    );

  it('selects matching Linux architecture and preserves hosted fallbacks', () => {
    for (const matrix of audio.jobs.build.strategy.matrix.include) {
      const linux = matrix.os.startsWith('ubuntu');
      expect(route(audio.jobs.build, matrix, 'true')).toEqual(
        linux
          ? ['self-hosted', 'linux', matrix.arch, 'ecs-qwen-release-host']
          : matrix.runner,
      );
      expect(route(audio.jobs.build, matrix, '')).toBe(matrix.runner);
      expect(route(audio.jobs.build, matrix, 'false')).toBe(matrix.runner);
      expect(route(audio.jobs.build, matrix, 'true', 'fork/repo')).toBe(
        matrix.runner,
      );
    }
    expect(route(audio.jobs.collect, {}, 'true')).toEqual([
      'self-hosted',
      'linux',
      'ecs-qwen-release-host',
    ]);
    expect(route(audio.jobs.collect, {}, '')).toEqual(['ubuntu-latest']);
  });

  it('builds the selected release commit', () => {
    expect(release.jobs.audio_capture_prebuilds.uses).toBe(
      './.github/workflows/audio-capture-prebuilds.yml',
    );
    expect(release.jobs.audio_capture_prebuilds.with).toMatchObject({
      ref: '${{ needs.prepare.outputs.release_sha }}',
    });
    expect(
      audio.jobs.build.steps.find((s) =>
        s.uses?.startsWith('actions/checkout@'),
      ).with.ref,
    ).toBe('${{ inputs.ref || github.sha }}');
    for (const job of [audio.jobs.build, audio.jobs.collect]) {
      expect(isInlinePreflight(job.steps[0])).toBe(true);
    }
  });

  it('keeps newer host glibc out of Linux native binaries', () => {
    const steps = audio.jobs.build.steps;
    const container = steps.find((s) => s.name === 'Build Linux prebuild');
    expect(container.if).toBe("${{ startsWith(matrix.os, 'ubuntu') }}");
    expect(container.run).toContain('node:22.22.3-bookworm');
    expect(container['working-directory']).toBe('.');
    expect(container.run).toContain('--frozen-lockfile --ignore-scripts');
    expect(container.run).toContain('npm run prebuildify -- --target 22.22.3');
    expect(container.run).toContain('--user "$(id -u):$(id -g)"');
    for (const name of ['Install build deps', 'Build prebuild']) {
      expect(steps.find((s) => s.name === name).if).toBe(
        "${{ !startsWith(matrix.os, 'ubuntu') }}",
      );
    }
  });
});

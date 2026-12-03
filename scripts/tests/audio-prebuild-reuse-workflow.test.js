/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: packages/audio-capture（ネイティブアドオン）のビルド済みバイナリ
// （prebuild）を、前回のリリースから再利用（reuse）する仕組みが正しく配線されているかを検証する
// ワークフローのメタテスト。
// - .github/workflows/release.yml: prepare ジョブで入力の指紋（fingerprint, ハッシュ）を計算し、
//   同じ指紋で作られた過去の成果物（artifact）があれば試しにダウンロード・検証して再利用 ID を出力する。
// - .github/workflows/audio-capture-prebuilds.yml: 再利用できないときに各 OS/CPU 向けに実際にビルドする。
// - .github/scripts/audio-prebuilds.mjs: 指紋計算（key）と成果物の検証（validate）を行うヘルパー。
// ここでは YAML を yaml パッケージでオブジェクトにパースし、ステップの順序・条件式（if）・出力を検証する。
// 再利用の判断を誤ると「プレビルドが欠けたパッケージ」を公開してしまうため、安全側の条件が重要。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { AUDIO_TARGETS } from '../../.github/scripts/audio-prebuilds.mjs';

// 【補足】ワークフロー名から YAML をパースして返す小さなヘルパーと、release.yml の
// 指定ジョブ内のステップを name で探すヘルパー。
const workflow = (name) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8'));
const releaseYaml = workflow('release');
const audioYaml = workflow('audio-capture-prebuilds');
const step = (job, name) =>
  releaseYaml.jobs[job].steps.find((entry) => entry.name === name);

describe('audio prebuild reuse wiring', () => {
  // 【補足】ビルド行列（matrix）が、検証側が要求するすべてのターゲット（AUDIO_TARGETS）を作ること。
  // macOS は arm64 ランナー 1 台で arm64 と x64 の両方をビルドする（artifact_suffix: 'arm64+x64'）ため、
  // 行列から導いたターゲット一覧と AUDIO_TARGETS が一致するかを比べている。
  it('builds every target required by payload validation', () => {
    const build = audioYaml.jobs.build;
    const matrix = build.strategy.matrix.include;
    expect(matrix.find(({ os }) => os.startsWith('macos'))).toEqual({
      os: 'macos-15',
      runner: 'macos-15',
      arch: 'arm64',
      artifact_suffix: 'arm64+x64',
    });
    const targets = matrix.flatMap(({ os, arch }) => {
      if (os.startsWith('macos')) return [`darwin-${arch}`, 'darwin-x64'];
      return [`${os.startsWith('windows') ? 'win32' : 'linux'}-${arch}`];
    });
    expect(targets.sort()).toEqual([...AUDIO_TARGETS].sort());
    expect(
      build.steps.find((entry) => entry.name === 'Build prebuild').run,
    ).toContain('npm run prebuildify -- --target 22.22.3 --arch x64');
  });

  // 【補足】再利用 ID が出力されるのは「試しにダウンロードし、中身を検証できた後」だけであることを確認する。
  // 手順は 1) 指紋計算 → 2) 候補の検索 → 3) 試しのダウンロード → 4) 検証して受け入れ、の順。
  it('only publishes a reuse ID after a trial download and payload validation', () => {
    // The ID comes from the acceptance step, not the lookup: a candidate that
    // cannot be downloaded or does not validate must leave the output empty so
    // the fresh build still runs.
    //
    // 日本語
    // ID は検索（lookup）ステップではなく受け入れ（acceptance）ステップから出力される。
    // ダウンロードできない・検証に通らない候補は出力を空のままにしておき、通常の新規ビルドが走るようにする。
    for (const [output, source] of Object.entries({
      audio_prebuild_key: '${{ steps.audio_key.outputs.cache_key }}',
      audio_artifact_id: '${{ steps.audio_reuse.outputs.artifact_id }}',
      audio_run_id: '${{ steps.audio_reuse.outputs.run_id }}',
    }))
      expect(releaseYaml.jobs.prepare.outputs[output]).toBe(source);
    expect(releaseYaml.jobs.prepare.permissions.actions).toBe('read');

    const lookup = step('prepare', 'Find reusable audio prebuilds');
    const fingerprint = step('prepare', 'Fingerprint audio build inputs');
    const download = step('prepare', 'Try reusable audio prebuilds');
    const accept = step('prepare', 'Accept complete audio prebuilds');
    expect(fingerprint.id).toBe('audio_key');
    expect(lookup.env.AUDIO_KEY).toBe(
      '${{ steps.audio_key.outputs.cache_key }}',
    );
    const steps = releaseYaml.jobs.prepare.steps;
    for (const [before, after] of [
      [fingerprint, lookup],
      [lookup, download],
      [download, accept],
    ])
      expect(steps.indexOf(before)).toBeLessThan(steps.indexOf(after));
    // Failure before acceptance must leave the fresh-build path available.
    // 失敗が受け入れより前に起きても、新規ビルドの経路は使える状態のままでなければならない。
    // 【補足】そのため 4 ステップとも continue-on-error: true（失敗してもジョブ全体は失敗させない）。
    for (const entry of [fingerprint, lookup, download, accept])
      expect(entry['continue-on-error']).toBe(true);
    expect(fingerprint.run).toContain('echo "directory=$directory"');
    expect(fingerprint.run.indexOf('echo "directory=$directory"')).toBeLessThan(
      fingerprint.run.indexOf('audio-prebuilds.mjs key'),
    );
    expect(download.if).toBe(
      "${{ steps.audio_candidate.outputs.artifact_id != '' }}",
    );
    // outcome, not conclusion: continue-on-error rewrites conclusion to success.
    // outcome を見る（conclusion ではない）: continue-on-error を付けると conclusion は success に書き換えられるため。
    // 【補足】GitHub Actions では outcome が「実際の結果」、conclusion が「continue-on-error 適用後の結果」。
    expect(accept.if).toBe("${{ steps.audio_download.outcome == 'success' }}");
    expect(accept.run.trim().split('\n')).toEqual([
      'node .release-workflow/.github/scripts/audio-prebuilds.mjs validate "$AUDIO_DIRECTORY"',
      'echo "artifact_id=$AUDIO_ARTIFACT_ID" >> "$GITHUB_OUTPUT"',
      'echo "run_id=$AUDIO_RUN_ID" >> "$GITHUB_OUTPUT"',
    ]);

    // The trial bytes are always discarded, including when a step failed.
    // 試しにダウンロードしたバイナリは、途中のステップが失敗した場合も含めて必ず削除する。
    // 【補足】if: always() により、前のステップの成否に関係なく後片付けステップが実行される。
    const cleanup = step('prepare', 'Remove trial audio download');
    expect(download.with.path).toBe('${{ steps.audio_key.outputs.directory }}');
    for (const entry of [accept, cleanup])
      expect(entry.env.AUDIO_DIRECTORY).toBe(download.with.path);
    expect(cleanup.if).toContain('always()');
    expect(cleanup.run).toBe('rm -rf -- "$AUDIO_DIRECTORY"');

    // The fingerprint has to see the producing workflow, so it must be
    // checked out alongside the helper.
    //
    // 日本語
    // 指紋は成果物を作るワークフロー自体の内容も含めて計算するので、ヘルパーと一緒に
    // そのワークフローファイルもチェックアウト（sparse-checkout）しておく必要がある。
    const checkout = releaseYaml.jobs.prepare.steps.find((entry) =>
      entry.with?.['sparse-checkout']?.includes('/.github/scripts'),
    );
    expect(checkout.with['sparse-checkout']).toContain(
      '/.github/workflows/audio-capture-prebuilds.yml',
    );
  });

  // 【補足】再利用できる場合（ID あり）はネイティブビルドの行列ジョブをスキップし、それでも公開ジョブ
  // （publish）の実行条件が正しく守られていることを確認する。
  it('skips the native matrix on a hit and still gates the publisher', () => {
    const native = releaseYaml.jobs.audio_capture_prebuilds;
    expect(native.if).toContain(
      "needs.prepare.outputs.audio_artifact_id == ''",
    );
    expect(native.with.ref).toBe('${{ needs.prepare.outputs.release_sha }}');
    expect(native.with.cache_key).toBe(
      '${{ needs.prepare.outputs.audio_prebuild_key }}',
    );

    // A skipped matrix is only acceptable when a reuse ID was actually
    // selected, otherwise the publisher would ship without prebuilds.
    //
    // 日本語
    // 行列ジョブがスキップされてよいのは、再利用 ID が実際に選ばれている場合だけ。
    // そうでないと、公開ジョブがプレビルドなしでパッケージを出荷してしまう。
    const gate = releaseYaml.jobs.publish.if;
    expect(gate).toContain("needs.audio_capture_prebuilds.result == 'success'");
    expect(gate).toContain(
      "needs.audio_capture_prebuilds.result == 'skipped' && needs.prepare.outputs.audio_artifact_id != ''",
    );
  });

  // 【補足】build_release と publish の両ジョブについて同じ検証を繰り返す（it.each）。
  // - 再利用時は prepare の判断を鵜呑みにせず、各ジョブ自身で指紋を再計算して元の実行を再確認する。
  // - 再利用ダウンロードと新規ダウンロードはどちらか一方だけが走り、同じディレクトリに置かれる。
  // - どちらの経路でも、ビルド前に完全性検証（validate）を通す。
  it.each(['build_release', 'publish'])(
    'rechecks the reused source and validates either path in %s',
    (job) => {
      expect(releaseYaml.jobs[job].permissions.actions).toBe('read');
      // prepare's decision is not trusted blindly: each consumer recomputes the
      // fingerprint from its own checkout and re-verifies the source run.
      //
      // 日本語
      // prepare の判断を盲目的に信用しない: 各利用側ジョブが自分のチェックアウトから指紋を計算し直し、
      // 元になった実行（source run）を再検証する。
      const verify = step(job, 'Verify reusable audio source');
      expect(verify.if).toBe(
        "${{ needs.prepare.outputs.audio_artifact_id != '' }}",
      );
      expect(verify['continue-on-error']).toBeUndefined();
      expect(verify.with.script).toContain('audioPrebuildKey');
      expect(verify.with.script).toContain('verifyAudioArtifact');
      expect(verify.with.script).toContain(
        'await verifyAudioArtifact(github, context.repo, artifact, key);',
      );
      expect(verify.with.script).not.toContain('AUDIO_SELECTION_MARGIN_MS');

      const reused = step(job, 'Download reusable audio prebuilds');
      const fresh = step(job, 'Download audio capture prebuilds');
      expect(reused.if).toBe(
        "${{ needs.prepare.outputs.audio_artifact_id != '' }}",
      );
      expect(fresh.if).toContain(
        "needs.prepare.outputs.audio_artifact_id == ''",
      );
      expect(reused.with['artifact-ids']).toBe(
        '${{ needs.prepare.outputs.audio_artifact_id }}',
      );
      expect(reused.with['run-id']).toBe(
        '${{ needs.prepare.outputs.audio_run_id }}',
      );
      // Exactly one of the two runs, and both land in the same directory.
      // 2 つのうちちょうど 1 つが実行され、どちらも同じディレクトリに展開される。
      expect(reused.with.path).toBe(fresh.with.path);
      const validateStep = step(job, 'Validate complete audio prebuilds');
      expect(validateStep['continue-on-error']).toBeUndefined();
      expect(validateStep.if).toBe(
        "${{ github.repository == 'QwenLM/qwen-code' }}",
      );
      expect(validateStep.run).toBe(
        `node .release-workflow/.github/scripts/audio-prebuilds.mjs validate ${reused.with.path}`,
      );

      // Whichever path ran, the payload is validated before the build consumes it.
      // どちらの経路が実行されても、ビルドが使う前にペイロードを検証する。
      const names = releaseYaml.jobs[job].steps.map((entry) => entry.name);
      const validate = names.indexOf('Validate complete audio prebuilds');
      expect(validate).toBeGreaterThan(names.indexOf(reused.name));
      expect(validate).toBeGreaterThan(names.indexOf(fresh.name));
      expect(validate).toBeLessThan(
        names.indexOf('Build Bundle and Prepare Package'),
      );
    },
  );

  // 【補足】成果物を作る側のワークフローが、指紋入りの名前で成果物を保存し、後のリリースで再利用できる
  // ようにしていることを確認する。
  it('retains a fingerprint-named artifact for later releases', () => {
    const collect = audioYaml.jobs.collect;
    const retain = collect.steps.find(
      (entry) => entry.name === 'Retain reusable audio prebuilds',
    );
    // Without the keyed upload nothing can ever be reused; the fixed-name
    // artifact stays for the same-run consumer.
    //
    // 日本語
    // キー付きのアップロードがなければ、何も再利用できない。固定名の成果物は、同じ実行内の利用者のために残す。
    expect(retain.if).toBe("${{ inputs.cache_key != '' }}");
    expect(retain['continue-on-error']).toBe(true);
    expect(retain.with.path).toBe('packages/audio-capture/prebuilds/');
    expect(retain.with.name).toBe(
      'audio-capture-prebuilds-${{ inputs.cache_key }}',
    );
    expect(retain.with['if-no-files-found']).toBe('error');
    expect(retain.with.overwrite).toBe(true);
    expect(
      collect.steps.find((entry) => entry.name === 'Upload combined prebuilds')
        .with.name,
    ).toBe('audio-capture-prebuilds');
    expect(
      collect.steps.find((entry) => entry.name === 'Upload combined prebuilds')
        .with.overwrite,
    ).toBe(true);
    expect(
      collect.steps.find((entry) => entry.name === 'Upload combined prebuilds')[
        'continue-on-error'
      ],
    ).toBeUndefined();
    // The producer builds the ref the release pinned, not the branch tip.
    // 成果物を作る側は、ブランチの先端ではなく、リリースが固定（pin）した ref をビルドする。
    expect(
      audioYaml.jobs.build.steps.find((entry) =>
        entry.uses?.startsWith('actions/checkout@'),
      ).with.ref,
    ).toBe('${{ inputs.ref || github.sha }}');
  });
});

// 【補足】成果物をまとめる collect ジョブの「後片付け・実行環境」に関する検証群。
describe('prebuild collector hygiene', () => {
  // 【補足】永続的なセルフホストランナーでは前回のファイルが残りうるため、共通の前処理スクリプト
  // （prepare-release-runner.sh）でワークスペースを消去してからマージすることを確認する。
  it('wipes the workspace through the shared preflight before merging', () => {
    // download-artifact's merge-multiple merges into existing paths, so a
    // stale prebuilds/ tree on a persistent host would leak into the artifact.
    // The shared preflight wipes with path containment; the subtree rm it
    // replaced followed a leftover symlinked parent out of the workspace.
    //
    // 日本語
    // download-artifact の merge-multiple は既存のパスに上書きマージするため、永続ホスト上に古い
    // prebuilds/ ツリーが残っていると成果物に紛れ込んでしまう。共通の前処理はパスがワークスペース内に
    // 収まっていることを確かめながら消去する。以前使っていたサブツリーの rm は、残っていたシンボリック
    // リンクの親ディレクトリをたどってワークスペースの外まで消してしまう恐れがあった。
    const steps = audioYaml.jobs.collect.steps;
    expect(steps[0].name).toBe('Prepare isolated release runner');
    expect(steps[0].uses).toBeUndefined();
    expect(steps[0].if).toContain("runner.environment == 'self-hosted'");
    expect(steps[0]['working-directory']).toBe('${{ runner.temp }}');
    expect(steps[0].env).toEqual({
      GH_TOKEN: '${{ github.token }}',
      WORKFLOW_SHA: '${{ github.workflow_sha }}',
    });
    expect(steps[0].run).toContain(
      'bash "$bootstrap/prepare-release-runner.sh"',
    );
    expect(steps[1].name).toBe('Merge per-platform prebuilds');
    for (const entry of steps)
      expect(entry.run ?? '').not.toContain('rm -rf -- "${GITHUB_WORKSPACE}');
  });

  // 【補足】runs-on の条件式に CPU アーキテクチャ指定（x64 等）を入れないことの検証。
  it('keeps the release-only label architecture-free', () => {
    // The release pool includes ARM64 runners. An "x64"
    // component does not fall back to hosted — it never matches, and the job
    // queues until it times out. Resolve the expression rather than
    // substring-matching it, which would pass with the pin present.
    //
    // 日本語
    // リリース用ランナープールには ARM64 ランナーも含まれる。ラベルに "x64" を含めても GitHub ホストの
    // ランナーにフォールバックするわけではなく、どのランナーにも一致しないためジョブはタイムアウトまで
    // 待ち続ける。文字列の部分一致で調べると固定指定が残っていても合格してしまうので、式を実際に評価する。
    // 【補足】runs-on の `${{ ... }}` から中身（slice(3, -2) で "${{ " と " }}" を除去）を取り出し、
    // Function コンストラクタで JS の式として評価している（GitHub Actions の式と JS の構文が
    // この範囲では互換なことを利用）。ECS_RELEASE_HOST_RUNNER_ENABLED とリポジトリ名を変えて結果を比べる。
    const route = (enabled, repository = 'QwenLM/qwen-code') =>
      Function(
        'github',
        'vars',
        'fromJSON',
        `return (${audioYaml.jobs.collect['runs-on'].slice(3, -2)})`,
      )(
        { repository },
        { ECS_RELEASE_HOST_RUNNER_ENABLED: enabled },
        JSON.parse,
      );
    expect(route('true')).toEqual([
      'self-hosted',
      'linux',
      'ecs-qwen-release-host',
    ]);
    expect([route(''), route('false'), route('true', 'fork/repo')]).toEqual([
      ['ubuntu-latest'],
      ['ubuntu-latest'],
      ['ubuntu-latest'],
    ]);
  });

  // 【補足】node を実行するステップより前に、セルフホスト/GitHub ホストのどちらのランナーでも
  // Node.js をセットアップするステップがあることを確認する。
  it('has a Node contract on both runner kinds before it runs node', () => {
    // The validator shells out to `node`; the collector previously inherited
    // Node from the hosted image by accident and asserted nothing.
    //
    // 日本語
    // 検証スクリプトは `node` をサブプロセスとして呼ぶ。以前の collect ジョブは、GitHub ホストのイメージに
    // たまたま入っていた Node に依存しているだけで、何も保証していなかった。
    const steps = audioYaml.jobs.collect.steps;
    const node = steps.filter(
      (entry) =>
        entry.uses?.endsWith('.github/actions/self-hosted-node') ||
        entry.uses?.startsWith('actions/setup-node@'),
    );
    expect(node.map((entry) => entry.if)).toEqual([
      "${{ runner.environment == 'self-hosted' }}",
      "${{ runner.environment != 'self-hosted' }}",
    ]);
    const validate = steps.findIndex((entry) =>
      entry.run?.includes('audio-prebuilds.mjs validate'),
    );
    for (const entry of node)
      expect(steps.indexOf(entry)).toBeLessThan(validate);
    // self-hosted-node is resolved from the helper checkout, so that checkout
    // has to include it.
    //
    // 日本語
    // self-hosted-node アクションはヘルパー用のチェックアウトから解決されるので、そのチェックアウトに
    // 含めておく必要がある。
    expect(
      steps.find((entry) => entry.name === 'Checkout audio workflow helper')
        .with['sparse-checkout'],
    ).toContain('.github/actions/self-hosted-node');
  });
});

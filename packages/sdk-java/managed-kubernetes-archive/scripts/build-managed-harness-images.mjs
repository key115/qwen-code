/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// 【補足】このファイルの役割: Kubernetes 用 Managed Harness のコンテナイメージ 3 種
// （harness / java（managed-agent-server 本体）/ worker（qualification 用））の
// ビルド計画を作り、必要なら実際に docker build / push まで行う Node.js スクリプト。
// 既定では計画（実行するコマンド一覧）を JSON に書き出すだけで、--execute で
// ビルド、さらに --push で公開し、公開後のイメージダイジェスト（sha256）を記録する。
// 元はリポジトリ直下の scripts/ にあったもので、現在はアーカイブ
// （managed-kubernetes-archive/README.md 参照）。パス定数は旧配置のままなので、
// 実行するには元のディレクトリ構成に戻す必要がある。
// テストは同ディレクトリの tests/ にあり、imageBuildPlan() を import して検証する。
// 【補足】directory は旧配置での Kubernetes 配布物のパス。root は import.meta.url
// （ESM でこのファイル自身の URL を表す。CommonJS の __dirname に相当）から求めた
// 1 つ上のディレクトリで、git コマンドの作業ディレクトリに使う。
const directory = 'packages/managed-agent-server/distribution/kubernetes';
const root = fileURLToPath(new URL('../', import.meta.url));

// 【補足】ビルド計画を作る純粋関数（副作用なし）。
// - sourceSha: 40 桁のフルコミット SHA のみ許可（ブランチ名など可変な参照は不可）。
// - prefix: レジストリのリポジトリ接頭辞（例: registry.example.com/team/qwen）。
// 戻り値の images はイメージ名（タグは sha-<コミット>）、commands は docker に
// 渡す引数の配列。worker イメージは java / harness イメージを --build-arg で
// 参照するため、配列の順番（harness → java → worker）にも意味がある。
// 全イメージに OCI ラベル org.opencontainers.image.revision を付け、後で
// 「どのコミットから作られたか（provenance）」を検証できるようにする。
export function imageBuildPlan(sourceSha, prefix) {
  if (!/^[a-f0-9]{40}$/u.test(sourceSha))
    throw new Error('source-sha must be a full immutable commit');
  if (
    !/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/u.test(
      prefix,
    )
  )
    throw new Error('image-prefix must be a registry repository prefix');
  const images = Object.fromEntries(
    ['harness', 'java', 'worker'].map((name) => [
      name,
      `${prefix}-${name}:sha-${sourceSha}`,
    ]),
  );
  const common = [
    'build',
    '--platform',
    'linux/amd64',
    '--label',
    `org.opencontainers.image.revision=${sourceSha}`,
  ];
  return {
    sourceSha,
    platform: 'linux/amd64',
    images,
    commands: [
      [
        ...common,
        '--pull',
        '-f',
        `${directory}/Dockerfile`,
        '-t',
        images.harness,
        '.',
      ],
      [
        ...common,
        '--pull',
        '-f',
        'packages/managed-agent-server/Dockerfile',
        '-t',
        images.java,
        '.',
      ],
      [
        ...common,
        '-f',
        `${directory}/qualification/Dockerfile`,
        '--build-arg',
        `SERVER_IMAGE=${images.java}`,
        '--build-arg',
        `HARNESS_IMAGE=${images.harness}`,
        '-t',
        images.worker,
        '.',
      ],
    ],
    publishedDigests: {},
    buildStatus: 'PLANNED_NOT_EXECUTED',
  };
}

// 【補足】CLI のエントリポイント。処理の流れ:
//   1. 引数を解析し、計画を作って --output に書き出す（flag 'wx' で既存ファイルの
//      上書きを禁止、mode 0o600 で所有者のみ読み書き可）。
//   2. --execute なしならここで終了（計画だけ）。
//   3. 一時ディレクトリに git archive で指定コミットのソースを展開し、作業ツリーの
//      未コミット変更が混ざらない状態で docker build する。
//   4. --push なら harness / worker を push し、docker image inspect で
//      RepoDigests とリビジョンラベルを確認してからダイジェストを記録する。
//   5. 成否にかかわらず finally で結果を保存し、一時ディレクトリを削除する。
function main() {
  const { values } = parseArgs({
    options: {
      'source-sha': { type: 'string' },
      'image-prefix': { type: 'string' },
      output: { type: 'string' },
      execute: { type: 'boolean', default: false },
      push: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'node scripts/build-managed-harness-images.mjs --source-sha SHA --image-prefix REGISTRY/PREFIX --output images.json [--execute] [--push]',
    );
    return;
  }
  if (!values.output || (values.push && !values.execute))
    throw new Error('output is required; push additionally requires execute');
  const plan = imageBuildPlan(values['source-sha'], values['image-prefix']);
  mkdirSync(path.dirname(path.resolve(values.output)), { recursive: true });
  // 【補足】save は途中経過（buildStatus やダイジェスト）を上書き保存する関数。
  const save = () =>
    writeFileSync(values.output, JSON.stringify(plan, null, 2) + '\n', {
      mode: 0o600,
    });
  writeFileSync(values.output, JSON.stringify(plan, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  if (!values.execute) {
    console.log(
      JSON.stringify({ buildStatus: plan.buildStatus, report: values.output }),
    );
    return;
  }
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'qwen-harness-images-'));
  try {
    execFileSync(
      'git',
      [
        'cat-file',
        '-e',
        `${plan.sourceSha}:${directory}/qualification/Dockerfile`,
      ],
      { cwd: root, stdio: 'pipe' },
    );
    const archive = path.join(temporary, 'source.tar');
    const source = path.join(temporary, 'source');
    mkdirSync(source);
    execFileSync(
      'git',
      ['archive', '--format=tar', '--output', archive, plan.sourceSha],
      { cwd: root },
    );
    execFileSync('tar', ['-xf', archive, '-C', source]);
    for (const args of plan.commands)
      execFileSync('docker', args, { cwd: source, stdio: 'inherit' });
    plan.buildStatus = 'BUILT_NOT_PUBLISHED';
    if (values.push) {
      for (const name of ['harness', 'worker']) {
        const image = plan.images[name];
        execFileSync('docker', ['push', image], { stdio: 'inherit' });
        const [metadata] = JSON.parse(
          execFileSync('docker', ['image', 'inspect', image], {
            encoding: 'utf8',
          }),
        );
        const repository = image.slice(0, image.lastIndexOf(':'));
        const digest = metadata.RepoDigests?.find((entry) =>
          entry.startsWith(`${repository}@sha256:`),
        );
        if (
          !digest ||
          metadata.Config?.Labels?.['org.opencontainers.image.revision'] !==
            plan.sourceSha
        )
          throw new Error('Published image provenance could not be verified');
        plan.publishedDigests[name] = digest;
        save();
      }
      plan.buildStatus = 'PUBLISHED';
    }
  } catch (error) {
    plan.buildStatus = 'FAILED';
    throw error;
  } finally {
    save();
    rmSync(temporary, { recursive: true, force: true });
  }
}

// 【補足】このファイルが直接実行されたとき（node scripts/xxx.mjs）だけ main() を
// 呼ぶための判定。テストから import された場合は main() を実行しない
// （Python の if __name__ == '__main__' に相当）。
// 失敗時は詳細を出さず、ローカルのイメージ ID を公開ダイジェストとして扱わない旨を伝える。
if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  try {
    main();
  } catch {
    console.error(
      'Image build failed; inspect the build log and report. No local image ID is accepted as a published digest.',
    );
    process.exitCode = 1;
  }
}

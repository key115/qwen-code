/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  chmodSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: .github/scripts/configure-maven-mirror.sh を検証するテスト。
// このシェルスクリプトは .github/workflows/sdk-java.yml などの CI ジョブで実行され、
// Maven（Java のビルドツール）の settings.xml を書き換えて、Maven Central の代わりに
// Alibaba Cloud のミラーを使わせる（Central のレート制限 429 を避けるため）。
// 動作: 1. MAVEN_MIRROR_URL が指定されていればそれを使う
//       2. 無ければ curl で VPC 内部ミラーを探り（probe）、届けば内部ミラーを使う
//       3. 届かなければ公開ミラーにフォールバックする

const script = fileURLToPath(
  new URL('../../.github/scripts/configure-maven-mirror.sh', import.meta.url),
);

// 【補足】スクリプトを実際に bash で実行し、生成された settings.xml の中身を返すヘルパー。
// - env: 追加で渡す環境変数
// - probeExit: 偽の curl が返す終了コード（0 = 内部ミラーに到達成功、22 = HTTP エラー相当）
// PATH の先頭に偽 curl を置くことで、ネットワークに出ずに probe の成否を切り替えている（モックの意図）。
// RUNNER_TEMP は GitHub Actions が用意する一時ディレクトリの環境変数で、ここでは一時ディレクトリを渡す。
function render(env, probeExit) {
  const root = mkdtempSync(join(tmpdir(), 'mirror-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const curl = join(bin, 'curl');
    writeFileSync(curl, `#!/bin/sh\nexit ${probeExit}\n`);
    chmodSync(curl, 0o755);
    const runnerTemp = join(root, 'runner-temp');
    mkdirSync(runnerTemp);
    spawnSync('bash', [script], {
      env: {
        ...process.env,
        ...env,
        RUNNER_TEMP: runnerTemp,
        PATH: `${bin}:${process.env.PATH}`,
      },
      encoding: 'utf8',
    });
    return readFileSync(
      join(runnerTemp, 'setup-java-m2', 'settings.xml'),
      'utf8',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 【補足】各 it の検証内容:
//   - probe 成功時は内部ミラー（公衆回線の帯域を消費しない）を優先する
//   - probe 失敗時は公開ミラーに切り替え、内部ミラーの URL は含めない
//   - MAVEN_MIRROR_URL の明示指定が probe 結果より優先される
//   - 既存の Maven ステップが前提にしている `github` サーバー認証エントリを残す
//     （消すと GitHub Packages への認証が失敗する）
describe('configure-maven-mirror', () => {
  it('prefers the intranet mirror the pool hosts can read without public bandwidth', () => {
    expect(render({}, 0)).toContain(
      'http://mirrors.cloud.aliyuncs.com/maven/repository/public',
    );
  });

  it('falls back to the public mirror when the probe fails', () => {
    const xml = render({}, 22);
    expect(xml).toContain('https://maven.aliyun.com/repository/public');
    expect(xml).not.toContain('mirrors.cloud.aliyuncs.com');
  });

  it('honours an explicit MAVEN_MIRROR_URL', () => {
    expect(
      render({ MAVEN_MIRROR_URL: 'https://example.test/m2' }, 22),
    ).toContain('https://example.test/m2');
  });

  it('keeps the github server entry the Maven steps expect', () => {
    const xml = render({}, 0);
    expect(xml).toContain('<id>github</id>');
    expect(xml).toContain('${env.GITHUB_ACTOR}');
  });
});

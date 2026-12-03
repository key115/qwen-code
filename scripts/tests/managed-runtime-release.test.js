/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkManagedRuntimeAsset,
  checkManagedRuntimeOssAsset,
  stageManagedRuntimeRelease,
} from '../managed-runtime-release.js';

// 【補足】このファイルの役割: Managed Agent Server（Java/Spring Boot の実行可能 JAR）を公開する
// リリース工程の安全性を検証するテスト。対象は 2 つ:
//   1. scripts/managed-runtime-release.js: JAR の配置（版付きファイル名 + .sha256）と、公開先
//      （HTTPS / Alibaba Cloud OSS）に既にある成果物との同一性確認（'present' / 'missing'）。
//   2. .github/workflows/release-managed-runtime.yml: YAML を解析し、公開ステップの条件・順序・
//      認証情報の扱いを検査する。さらに一部ステップの bash スクリプトを偽コマンドで実際に実行する。
// 共通する設計方針は「公開済み成果物を絶対に上書きしない」「確認できないときは失敗側に倒す
// （fail closed）」こと。リリース成果物は利用者の初回起動時にチェックサム付きでダウンロードされるため、
// 中身が差し替わると検証失敗や改ざんの温床になる。

// 【補足】workflow はリリース用ワークフロー定義を JS オブジェクトにしたもの（後半の describe で使用）。
// bytes は「JAR らしい」テスト用データ: 先頭 4 バイトが ZIP シグネチャ（PK\x03\x04 = 504b0304）。
// 各テストの前に一時ディレクトリへ server.jar として書き出し、後で削除する。
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const workflow = parse(
  fs.readFileSync(
    path.join(root, '.github/workflows/release-managed-runtime.yml'),
    'utf8',
  ),
);
let temporary;
let jar;
const bytes = Buffer.concat([
  Buffer.from('504b0304', 'hex'),
  Buffer.from('release JAR fixture'),
]);
beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-release-'));
  jar = path.join(temporary, 'server.jar');
  fs.writeFileSync(jar, bytes);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(temporary, { recursive: true, force: true });
});

// 【補足】配置結果: JAR が版付きの名前でバイト単位そのままコピーされ、sha256sum 互換形式
// （"<hash>  <name>\n"、区切りは空白 2 つ）のチェックサムファイルが作られ、それ以外のファイルはないこと。
// この .sha256 は初回利用時のインストーラーがダウンロード検証に使う。
it('stages the exact server bytes and the checksum consumed by the first-use installer', async () => {
  const outDir = path.join(temporary, 'release');
  const result = await stageManagedRuntimeRelease({
    jar,
    version: '0.25.4-preview.1',
    outDir,
  });
  const name = 'qwen-managed-agent-server-0.25.4-preview.1.jar';
  expect(result).toEqual({
    name,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  expect(fs.readFileSync(path.join(outDir, name))).toEqual(bytes);
  expect(fs.readFileSync(path.join(outDir, `${name}.sha256`), 'utf8')).toBe(
    `${result.sha256}  ${name}\n`,
  );
  expect(fs.readdirSync(outDir).sort()).toEqual([name, `${name}.sha256`]);
});

// 【補足】バージョンは厳密な semver のみ許可。'latest' のような可変名、'../escape' のような
// パス・トラバーサル、'v' 付きタグ名は、何も書き出す前に拒否すること。
it.each(['latest', '../escape', 'v0.25.4'])(
  'refuses non-exact version %s before staging',
  async (version) => {
    const outDir = path.join(temporary, 'release');
    await expect(
      stageManagedRuntimeRelease({ jar, version, outDir }),
    ).rejects.toThrow('exact CLI release');
    expect(fs.existsSync(outDir)).toBe(false);
  },
);

// 【補足】ビルド失敗時の HTML エラーページ等、ZIP シグネチャを持たない内容を公開物にしないこと。
it('refuses non-JAR content rather than producing a downloadable payload', async () => {
  fs.writeFileSync(jar, '<html>error</html>');
  await expect(
    stageManagedRuntimeRelease({
      jar,
      version: '0.25.4',
      outDir: path.join(temporary, 'release'),
    }),
  ).rejects.toThrow('packaged server JAR');
});

// 【補足】HTTPS 検証: 公開先から取得した内容がローカル JAR と同一なら 'present'。
// fetch に AbortSignal（中断シグナル）が渡されていること＝タイムアウトで打ち切れることも確認する。
// fetchImpl を差し替え可能にしてあるので、実ネットワークを使わずに試験できる。
it('recognizes an already published identical artifact without replacing it', async () => {
  const fetchImpl = vi.fn(async () => new Response(bytes));
  await expect(
    checkManagedRuntimeAsset('https://example.com/server.jar', jar, fetchImpl),
  ).resolves.toBe('present');
  expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
});

// 【補足】「未公開（missing）」と判断してよいのは本物の 404 だけ。403（権限不足）・429（レート制限）・
// 500 は存在するかどうか分からないので例外にする（誤って missing とすると上書き公開に進んでしまう）。
it('treats only a genuine 404 as an unpublished artifact', async () => {
  await expect(
    checkManagedRuntimeAsset(
      'https://example.com/server.jar',
      jar,
      async () => new Response('', { status: 404 }),
    ),
  ).resolves.toBe('missing');
  for (const status of [403, 429, 500]) {
    await expect(
      checkManagedRuntimeAsset(
        'https://example.com/server.jar',
        jar,
        async () => new Response('', { status }),
      ),
    ).rejects.toThrow(`HTTP ${status}`);
  }
});

// 【補足】既存成果物が「同じ長さで中身違い」「短い」「長い」のいずれでも上書きを拒否すること。
// 長さだけの比較やストリームの途中までの比較で済ませていないかを確認する。
it.each(['different bytes of the same length', 'truncated', 'oversized'])(
  'refuses an existing %s artifact',
  async (kind) => {
    const content =
      kind === 'truncated'
        ? bytes.subarray(0, 4)
        : kind === 'oversized'
          ? Buffer.concat([bytes, Buffer.from('extra')])
          : Buffer.alloc(bytes.length, 1);
    await expect(
      checkManagedRuntimeAsset(
        'https://example.com/server.jar',
        jar,
        async () => new Response(content),
      ),
    ).rejects.toThrow('refusing overwrite');
  },
);

// 【補足】ネットワーク障害を「未公開」と取り違えず、元のエラーのまま失敗すること。
it('does not disguise network failure as a missing release', async () => {
  await expect(
    checkManagedRuntimeAsset(
      'https://example.com/server.jar',
      jar,
      async () => {
        throw new Error('network unavailable');
      },
    ),
  ).rejects.toThrow('network unavailable');
});

it.each([
  'http://example.com/server.jar',
  'https://user:password@example.com/server.jar',
  // 【補足】http（平文）や認証情報入り URL は、fetch を呼ぶ前に拒否すること（秘密情報の漏洩防止）。
])('requires a public HTTPS source: %s', async (url) => {
  const fetchImpl = vi.fn();
  await expect(checkManagedRuntimeAsset(url, jar, fetchImpl)).rejects.toThrow(
    'public HTTPS',
  );
  expect(fetchImpl).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === 'win32')(
  'authenticated OSS verification',
  () => {
    // 【補足】OSS 検証用の補助関数。偽の ossutil（OSS の公式 CLI の代役となる Node スクリプト）を
    // 一時 bin に置いて PATH の先頭に足し、本物の scripts/managed-runtime-release.js を `--check-oss`
    // モードで子プロセス実行する。偽 ossutil は:
    //   - 受け取った引数を OSS_ARGS のファイルに記録する（どんなコマンドで呼ばれたかを検証するため）
    //   - content を stdout に出し、続けて error（既定は ossutil が末尾に付ける「elapsed」表示）を出す
    //   - status で終了する
    // bin に package.json {"type":"commonjs"} を置くのは、偽 ossutil 内で require() を使えるようにするため。
    // 実行後、一時ダウンロード（managed-oss-*）が残っていないことも毎回確認する。
    function check({
      content = bytes,
      error = '',
      status = 0,
      url = 'oss://release-bucket/releases/server.jar',
      extra = [],
      script = path.join(root, 'scripts/managed-runtime-release.js'),
    } = {}) {
      const bin = path.join(temporary, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"commonjs"}');
      fs.writeFileSync(
        path.join(bin, 'ossutil'),
        `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.OSS_ARGS, JSON.stringify(process.argv.slice(2)));
process.stdout.write(Buffer.from(${JSON.stringify(content.toString('base64'))}, 'base64'));
process.stdout.write(${JSON.stringify(error || '\n\n0.001234(s) elapsed\n')});
process.exit(${status});
`,
        { mode: 0o755 },
      );
      const result = spawnSync(
        process.execPath,
        [
          fs.realpathSync(script),
          '--check-oss',
          url,
          '--config',
          path.join(temporary, 'config'),
          '--file',
          jar,
          ...extra,
        ],
        {
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            OSS_ARGS: path.join(temporary, 'args'),
            TMPDIR: temporary,
          },
          encoding: 'utf8',
        },
      );
      expect(
        fs
          .readdirSync(temporary)
          .filter((name) => name.startsWith('managed-oss-')),
      ).toEqual([]);
      return result;
    }

    // 【補足】正常系: ossutil は読み取り専用の `cat <url> -c <config>` だけで呼ばれ、同一内容なら 'present'。
    // ローカル JAR は変更されないこと。
    it('downloads authenticated bytes using only the configured read command', () => {
      const result = check();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('present\n');
      expect(
        JSON.parse(fs.readFileSync(path.join(temporary, 'args'), 'utf8')),
      ).toEqual([
        'cat',
        'oss://release-bucket/releases/server.jar',
        '-c',
        path.join(temporary, 'config'),
      ]);
      expect(fs.readFileSync(jar)).toEqual(bytes);
    });

    // 【補足】ワークフローは古いタグのソースをチェックアウトしつつ、検証スクリプトはワークフロー側の
    // 最新版（.qwen/managed-release-tools/scripts/...）を使う。その配置を一時ディレクトリに再現し:
    //   1. ワークフロー YAML の publication ステップから `node <path> --check-oss` のパスを抜き出す。
    //   2. そこに現行スクリプトと依存（release-script-utils.js）をコピーする。
    //   3. 古いタグ側の scripts/managed-runtime-release.js は「--check-oss 未対応」で throw する偽物にする。
    // 現行ツールが古いソースに触れずに動くこと（古いタグの再リリースでも検証できること）を確認する。
    it('runs current workflow tooling alongside an unchanged old-tag source tree', () => {
      const command = workflow.jobs.release.steps
        .find((item) => item.id === 'publication')
        .run.match(/node (\S+) --check-oss/)[1];
      const script = path.join(temporary, command);
      fs.mkdirSync(path.dirname(script), { recursive: true });
      for (const name of [
        'managed-runtime-release.js',
        'release-script-utils.js',
      ]) {
        fs.copyFileSync(
          path.join(root, 'scripts', name),
          path.join(path.dirname(script), name),
        );
      }
      fs.writeFileSync(
        path.join(temporary, 'package.json'),
        '{"type":"module"}',
      );
      fs.symlinkSync(
        path.join(root, 'node_modules'),
        path.join(temporary, 'node_modules'),
        'dir',
      );
      const oldSource = path.join(
        temporary,
        'scripts/managed-runtime-release.js',
      );
      fs.mkdirSync(path.dirname(oldSource), { recursive: true });
      fs.writeFileSync(
        oldSource,
        'throw new Error("old tag has no --check-oss");',
      );
      const result = check({ script });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('present\n');
      expect(fs.readFileSync(oldSource, 'utf8')).toBe(
        'throw new Error("old tag has no --check-oss");',
      );
    });

    // 【補足】ossutil が出力末尾に付ける「空行 + 経過時間」の表示（trailer）を取り除く際、成果物自体の
    // 末尾改行まで削ってしまわないこと（削ると同一内容なのに不一致と判定される）。
    it('preserves an artifact terminal newline when removing the CLI trailer', () => {
      const content = Buffer.concat([bytes, Buffer.from('\n')]);
      fs.writeFileSync(jar, content);
      expect(check({ content }).stdout).toBe('present\n');
    });

    // 【補足】trailer が想定と違う形なら、推測で末尾を切り捨てず不一致（上書き拒否）として扱うこと。
    it('refuses unexpected successful CLI output instead of discarding arbitrary bytes', () => {
      const result = check({ error: '\n' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('refusing overwrite');
    });

    // 【補足】OSS で「未公開」と判断できるのは、StatusCode=404 かつ ErrorCode=NoSuchKey の正規の
    // 構造化エラーだけ。
    it('recognizes only the canonical structured NoSuchKey 404 as missing', () => {
      const result = check({
        content: Buffer.alloc(0),
        status: 1,
        error:
          'Error: oss: service returned error: StatusCode=404, ErrorCode=NoSuchKey, ErrorMessage="The specified key does not exist.", RequestId=request-id\n',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('missing\n');
    });

    it.each([
      'Error: oss: service returned error: StatusCode=403, ErrorCode=AccessDenied, ErrorMessage="Access denied", RequestId=id\n',
      'Error: oss: service returned error: StatusCode=404, ErrorCode=NoSuchBucket, ErrorMessage="Missing bucket", RequestId=id\n',
      'Error: oss: service returned error: StatusCode=403, ErrorCode=NoSuchKey, ErrorMessage="Denied", RequestId=id\n',
      'Error: oss: service returned error: StatusCode=404, ErrorCode=AccessDenied, ErrorMessage="NoSuchKey", RequestId=id\n',
      'Error: HTTP 404 NoSuchKey\n',
      'Error: network unavailable\n',
      // 【補足】紛らわしいエラーの一覧: 403、バケットが無い 404、ステータスとコードの組み合わせ違い、
      // メッセージ文中に NoSuchKey があるだけ、非構造化の文字列、ネットワーク障害。
      // いずれも「存在しないと確認できた」わけではないので失敗（fail closed）にする。
    ])('fails closed for inaccessible or unconfirmed absence: %s', (error) => {
      const result = check({ content: Buffer.alloc(0), status: 1, error });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Cannot verify existing OSS artifact');
    });

    it.each([
      Buffer.alloc(bytes.length, 1),
      bytes.subarray(0, 4),
      Buffer.concat([bytes, Buffer.from('extra')]),
      // 【補足】同じ長さで中身違い / 切り詰め / 余分なデータ付き。いずれも上書き拒否し、一時ダウンロードを消す。
    ])('refuses different bytes and cleans its download', (content) => {
      const result = check({ content });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('refusing overwrite');
    });

    it.each([
      'https://example.com/object',
      'oss://user:password@bucket/object',
      'oss://bucket/',
      'oss://bucket/key?versionId=old',
      // 【補足】oss:// 以外のスキーム、認証情報入り、キー（オブジェクト名）が空、クエリ付き（古い版の
      // 指定など）の URL は、ossutil を呼ぶ前に拒否すること（引数記録ファイルが作られない）。
    ])('rejects invalid OSS sources before invoking ossutil: %s', (url) => {
      expect(check({ url }).status).toBe(1);
      expect(fs.existsSync(path.join(temporary, 'args'))).toBe(false);
    });

    // 【補足】応答しない ossutil（setInterval で永久に終わらない）を、関数を直接呼んで 100ms の
    // タイムアウトで打ち切り、途中までの一時ダウンロードを削除すること。
    it('kills a stalled reader and removes its partial download', async () => {
      fs.writeFileSync(
        path.join(temporary, 'ossutil'),
        `#!${process.execPath}
setInterval(() => {}, 1000);
`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', temporary);
      vi.stubEnv('TMPDIR', temporary);
      await expect(
        checkManagedRuntimeOssAsset('oss://bucket/key', jar, 'config', 100),
      ).rejects.toThrow('Cannot verify existing OSS artifact');
      expect(
        fs
          .readdirSync(temporary)
          .filter((name) => name.startsWith('managed-oss-')),
      ).toEqual([]);
    });

    // 【補足】PATH に ossutil が無く起動できない場合も、「未公開」ではなく検証不能として失敗すること。
    it('fails closed when ossutil cannot start', async () => {
      vi.stubEnv('PATH', temporary);
      await expect(
        checkManagedRuntimeOssAsset('oss://bucket/key', jar, 'config'),
      ).rejects.toThrow('Cannot verify existing OSS artifact');
    });

    // 【補足】--check-oss と --check-url を同時に指定する曖昧な呼び出しは拒否すること。
    it('rejects mixed public and authenticated verification arguments', () => {
      expect(
        check({ extra: ['--check-url', 'https://example.com/server.jar'] })
          .status,
      ).toBe(1);
      expect(fs.existsSync(path.join(temporary, 'args'))).toBe(false);
    });
  },
);

// 【補足】ここからはワークフロー YAML の静的検査。ステップ名で検索し、run（シェルスクリプト）や
// if 条件・env の文字列を検査する。ワークフローの編集で安全装置が外れる退行を防ぐ「メタテスト」。
// （AGENTS.md の規約どおり、ワークフローを変えたらこのテストも更新する必要がある）
describe('Managed runtime publication gates', () => {
  const steps = workflow.jobs.release.steps;
  const step = (name) => steps.find((item) => item.name === name);
  // 【補足】Maven が出力する実行可能 JAR（classifier 'exec' 付き、Spring Boot の JarLauncher が
  // Main-Class）を配置対象にしつつ、無い場合は旧名の JAR にフォールバックし、公開名は従来どおり
  // classifier なしの名前であること（利用者側のダウンロード名を変えないため）。
  it('stages the executable classifier while retaining legacy fallback and runtime download names', () => {
    const verification = step(
      'Verify the executable JAR and publication profile',
    ).run;
    expect(verification).toContain(
      'qwen-managed-agent-server-${CLI_VERSION}-exec.jar',
    );
    expect(verification).toContain(
      'Main-Class: org.springframework.boot.loader.launch.JarLauncher',
    );
    expect(verification).toContain(
      'if [[ ! -f "${runtime_jar}" ]]; then runtime_jar="packages/managed-agent-server/target/qwen-managed-agent-server-${CLI_VERSION}.jar"; fi',
    );
    expect(verification).toContain(
      '--jar "${runtime_jar}" --version "${CLI_VERSION}" --out-dir dist/managed-runtime',
    );
    expect(step('Verify both public download channels').run).toContain(
      'jar="qwen-managed-agent-server-${CLI_VERSION}.jar"',
    );
  });

  // 【補足】公開ガード: release published イベントか手動実行、手動は既定で dry_run（検証のみ）、
  // 公式リポジトリでのみ実行、保護された production-release 環境（承認が必要）、並行実行を
  // 途中キャンセルしない、公開系ステップは実公開時だけ動く、GitHub への添付は --clobber（上書き）なし、
  // 公開はビルド検証の後、であることを確認する。
  it('defaults manual runs to verification and restricts publication to the protected official repository', () => {
    expect(workflow.on.release.types).toEqual(['published']);
    expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(workflow.jobs.prepare.if).toContain(
      "github.repository == 'QwenLM/qwen-code'",
    );
    expect(workflow.jobs.release.environment.name).toBe('production-release');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(workflow.jobs.release.if).toContain(
      "needs.prepare.outputs.eligible == 'true'",
    );
    for (const name of [
      'Recheck the immutable tag and existing publication bytes',
      'Attach only missing GitHub release assets',
      'Install the verified OSS uploader',
      'Configure authenticated OSS access',
      'Upload only missing OSS release assets',
    ]) {
      expect(step(name).if).toContain(
        "github.event_name == 'release' || !inputs.dry_run",
      );
    }
    expect(step('Attach only missing GitHub release assets').run).not.toContain(
      '--clobber',
    );
    const build = steps.findIndex(
      (item) =>
        item.name === 'Verify the executable JAR and publication profile',
    );
    for (const name of [
      'Attach only missing GitHub release assets',
      'Upload only missing OSS release assets',
    ]) {
      expect(build).toBeLessThan(steps.indexOf(step(name)));
    }
  });

  // 【補足】このワークフローは Maven Central へは公開しない。Central の認証情報や GPG 署名鍵を
  // 一切参照せず、mvn deploy も無いこと（不要な秘密情報を持たせない＝最小権限）。
  it('distributes the verified runtime without Central publication access or signing credentials', () => {
    const definition = JSON.stringify(workflow);
    for (const dependency of [
      'CENTRAL_USERNAME',
      'CENTRAL_PASSWORD',
      'MAVEN_GPG_PRIVATE_KEY',
      'MAVEN_GPG_PASSPHRASE',
      'repo.maven.apache.org',
      'gpg-private-key',
    ]) {
      expect(definition).not.toContain(dependency);
    }
    expect(steps.some((item) => /\bmvn\b.*\bdeploy\b/u.test(item.run))).toBe(
      false,
    );
    expect(workflow.on.workflow_dispatch.inputs.dry_run.description).toBe(
      'Build and verify without publishing to GitHub or OSS.',
    );
  });

  // 【補足】OSS 関連ステップの順序（ossutil 導入 → 認証設定 → 事前確認 → 添付/アップロード）、
  // ossutil のバージョンと SHA-256 の固定（サプライチェーン攻撃対策）、認証情報は secrets から、
  // 設定ファイルは umask 077 で本人のみ読めるように作成、事前確認とアップロードで同じ宛先・設定を使うこと。
  it('configures the pinned OSS reader before preflight and reuses the upload destination and credentials', () => {
    const install = step('Install the verified OSS uploader');
    const configure = step('Configure authenticated OSS access');
    const preflight = step(
      'Recheck the immutable tag and existing publication bytes',
    );
    const upload = step('Upload only missing OSS release assets');
    expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(configure));
    expect(steps.indexOf(configure)).toBeLessThan(steps.indexOf(preflight));
    expect(steps.indexOf(preflight)).toBeLessThan(
      steps.indexOf(step('Attach only missing GitHub release assets')),
    );
    expect(steps.indexOf(preflight)).toBeLessThan(steps.indexOf(upload));
    expect(install.env.OSSUTIL_URL).toContain('/1.7.19/');
    expect(install.env.OSSUTIL_SHA256).toBe(
      'dcc512e4a893e16bbee63bc769339d8e56b21744fd83c8212a9d8baf28767343',
    );
    expect(configure.env.ALIYUN_OSS_ACCESS_KEY_ID).toBe(
      '${{ secrets.ALIYUN_OSS_ACCESS_KEY_ID }}',
    );
    expect(configure.env.ALIYUN_OSS_ACCESS_KEY_SECRET).toBe(
      '${{ secrets.ALIYUN_OSS_ACCESS_KEY_SECRET }}',
    );
    expect(configure.run).toContain('umask 077');
    expect(configure.run).toContain(
      '-L EN -c "${RUNNER_TEMP}/managed-ossutilconfig"',
    );
    expect(workflow.jobs.release.env.ALIYUN_OSS_BUCKET).toContain(
      'vars.ALIYUN_OSS_BUCKET',
    );
    expect(preflight.run).toContain(
      'oss="oss://${ALIYUN_OSS_BUCKET}/releases/qwen-code/${RELEASE_TAG}/${asset}"',
    );
    expect(preflight.run).toContain(
      '--check-oss "${oss}" --config "${RUNNER_TEMP}/managed-ossutilconfig"',
    );
    expect(upload.run).toContain(
      '--bucket "${ALIYUN_OSS_BUCKET}" --config "${RUNNER_TEMP}/managed-ossutilconfig"',
    );
    expect(upload.env).toBeUndefined();
    expect(step('Verify both public download channels').run).toContain(
      '--check-url "${base}/${asset}"',
    );
    expect(step('Verify both public download channels').run).toContain(
      'OSS_PUBLIC_BASE_URL',
    );
  });

  // 【補足】チェックアウトは prepare ジョブが確定した SHA に固定し、認証情報を残さない
  // （persist-credentials: false）。リリース用ツールはワークフロー自身のリビジョンから別パスに
  // 疎チェックアウト（sparse-checkout）し、スクリプト呼び出しはすべてそちらを使うこと。
  // Maven は再現可能ビルド用のタイムスタンプを指定し、SDK を先に clean install してからサーバーを検証する。
  it('pins checkout and reproducible timestamps, and verifies the SDK before packaging the server', () => {
    expect(steps[0].with.ref).toBe('${{ needs.prepare.outputs.sha }}');
    expect(steps[0].with['persist-credentials']).toBe(false);
    const tools = step('Checkout release tooling from the workflow revision');
    expect(tools.with).toEqual({
      ref: '${{ github.workflow_sha }}',
      path: '.qwen/managed-release-tools',
      'sparse-checkout': 'scripts',
      'persist-credentials': false,
    });
    expect(tools.uses).toBe(steps[0].uses);
    for (const item of steps.filter((item) =>
      item.run?.includes('managed-runtime-release.js'),
    )) {
      expect(item.run).not.toContain('node scripts/managed-runtime-release.js');
      expect(item.run).toContain(
        'node .qwen/managed-release-tools/scripts/managed-runtime-release.js',
      );
    }

    expect(
      step('Verify and install the SDK from the same source').run,
    ).toContain('clean install');
    expect(
      step('Verify and install the SDK from the same source').run,
    ).toContain('project.build.outputTimestamp="${BUILD_TIMESTAMP}"');
    expect(
      step('Verify the executable JAR and publication profile').run,
    ).toContain('-Pcentral-release');
    expect(
      step('Verify the executable JAR and publication profile').run,
    ).toContain('clean verify');
  });

  // 【補足】テストクラスごとに別 JVM で実行（forkCount=1, reuseForks=false）して相互干渉を避けつつ、
  // テストの絞り込み・スキップ・失敗無視・再試行などで検証を骨抜きにするオプションが無いこと。
  it('isolates server test classes without filtering or bypassing release verification', () => {
    const verification = step(
      'Verify the executable JAR and publication profile',
    ).run;
    expect(verification).toContain('-DforkCount=1');
    expect(verification).toContain('-DreuseForks=false');
    expect(verification).toContain('clean verify -Pcentral-release');
    expect(verification).not.toMatch(
      /-D(?:test=|groups=|excludedGroups=|skipTests|maven\.test\.(?:skip|failure\.ignore)|surefire\.(?:includes|excludes|rerunFailingTestsCount))/,
    );
    expect(verification).not.toContain('-DargLine=');
  });

  it('never disables the javadoc gate', () => {
    // Workflow-wide: no release step may turn off Javadoc validation (the
    // v0.26.5 repair escaped doclint rather than skipping the javadoc gate).
    // ワークフロー全体: どのリリースステップも Javadoc の検証を無効化してはならない
    // （v0.26.5 の修正では、Javadoc ゲートを飛ばすのではなく doclint の指摘箇所を直して通した）。
    // 【補足】"escaped doclint" は「doclint の警告を回避した」の意【推測】。
    expect(JSON.stringify(workflow)).not.toMatch(
      /-D(?:maven\.javadoc\.(?:skip|failOnError|failOnWarnings)|doclint=|additionalJOption=)/,
    );
    expect(
      step('Verify the executable JAR and publication profile')[
        'continue-on-error'
      ],
    ).toBeUndefined();
  });

  // 【補足】pom.xml の central-release プロファイルに公開用プラグイン（ソース・Javadoc・GPG 署名等）が
  // 残っていることと、廃止した operator-tools 補助 JAR の設定が復活していないことを確認する。
  it('ships a single executable JAR and keeps the Central release plugins', () => {
    const pom = fs.readFileSync(
      path.join(root, 'packages/managed-agent-server/pom.xml'),
      'utf8',
    );
    const profile = pom.match(
      /<profile>\s*<id>central-release<\/id>([\s\S]*?)<\/profile>/,
    )[1];
    for (const plugin of [
      'central-publishing-maven-plugin',
      'maven-source-plugin',
      'maven-javadoc-plugin',
      'maven-gpg-plugin',
    ])
      expect(profile).toContain(plugin);
    expect(pom).not.toContain('managed.operator-tools');
    const serverPom = fs.readFileSync(
      path.join(root, 'packages/managed-agent-server/server/pom.xml'),
      'utf8',
    );
    expect(serverPom).not.toContain('managed.operator-tools');
    // Only the exec classifier remains (jar resources plus repackage); the
    // auxiliary operator-tool jars and their attachment machinery are gone.
    // 残っている classifier は exec だけ（jar リソースと repackage の 2 箇所）。
    // 補助的な operator-tool の JAR と、それを添付する仕組みは削除済み。
    expect(serverPom.match(/<classifier>[^<]+<\/classifier>/g)).toEqual([
      '<classifier>exec</classifier>',
      '<classifier>exec</classifier>',
    ]);
  });
});

// 【補足】ワークフローの run スクリプト（gate / publication / OSS 設定）を bash で実際に実行する。
// git・gh・node・ossutil などは一時 bin の偽コマンドに差し替え、「呼ばれたら印ファイルを作る」
// ことで、ゲートが外部コマンドを呼ぶ前に止まったかを判定する。Windows では bash 前提のためスキップ。
describe.skipIf(process.platform === 'win32')('release gate execution', () => {
  // 【補足】一時 bin に name という名前のシェルスクリプト（偽コマンド）を作る。
  function executable(name, body) {
    const bin = path.join(temporary, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
    return bin;
  }
  // 【補足】GitHub Actions のランナーに近い環境変数（RUNNER_TEMP, GITHUB_OUTPUT 等）を与え、
  // 利用者のプロファイルを読まない bash -e（エラーで即終了）でスクリプトを実行する。
  function run(script, env = {}) {
    return spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], {
      cwd: temporary,
      env: {
        ...process.env,
        HOME: temporary,
        BASH_ENV: '/dev/null',
        PATH: `${path.join(temporary, 'bin')}${path.delimiter}${process.env.PATH}`,
        RUNNER_TEMP: temporary,
        GITHUB_OUTPUT: path.join(temporary, 'output'),
        RELEASE_TAG: 'v0.25.4',
        EVENT_NAME: 'workflow_dispatch',
        WORKFLOW_REF: 'refs/heads/main',
        ...env,
      },
      encoding: 'utf8',
    });
  }
  const gate = workflow.jobs.prepare.steps.find(
    (item) => item.id === 'gate',
  ).run;
  const preflight = workflow.jobs.release.steps.find(
    (item) => item.id === 'publication',
  ).run;

  // 【補足】AccessKey ID / Secret のどちらかが空なら ossutil を呼ぶ前に失敗し、両方あれば成功して
  // 設定ファイルが権限 0600（所有者のみ読み書き）で作られること。
  it('requires both credentials before creating a private shared OSS configuration', () => {
    const configure = workflow.jobs.release.steps.find(
      (item) => item.name === 'Configure authenticated OSS access',
    ).run;
    executable(
      'ossutil',
      'touch oss-called; for value do :; done; : > "$value"',
    );
    const env = {
      ALIYUN_OSS_ACCESS_KEY_ID: 'fixture-id',
      ALIYUN_OSS_ACCESS_KEY_SECRET: '',
      ALIYUN_OSS_ENDPOINT: 'https://example.invalid',
    };
    for (const missing of [
      'ALIYUN_OSS_ACCESS_KEY_ID',
      'ALIYUN_OSS_ACCESS_KEY_SECRET',
    ]) {
      const result = run(configure, {
        ...env,
        ALIYUN_OSS_ACCESS_KEY_SECRET: 'fixture-secret',
        [missing]: '',
      });
      expect(result.status, result.stderr).not.toBe(0);
    }
    expect(fs.existsSync(path.join(temporary, 'oss-called'))).toBe(false);
    expect(
      run(configure, { ...env, ALIYUN_OSS_ACCESS_KEY_SECRET: 'fixture-secret' })
        .status,
    ).toBe(0);
    expect(
      fs.statSync(path.join(temporary, 'managed-ossutilconfig')).mode & 0o777,
    ).toBe(0o600);
  });

  // 【補足】main 以外のブランチからの手動実行は、gh（リリース情報の参照）を呼ぶ前に拒否すること。
  it('rejects a non-main manual run before consulting the release', () => {
    executable('gh', 'touch gh-called; exit 1');
    expect(run(gate, { WORKFLOW_REF: 'refs/heads/untrusted' }).status).not.toBe(
      0,
    );
    expect(fs.existsSync(path.join(temporary, 'gh-called'))).toBe(false);
  });

  // 【補足】VS Code 拡張など別製品のリリース（タグが vscode-v...）では、失敗ではなく eligible=false を
  // 出力して静かに終わること（後続の release ジョブが走らない）。
  it('ignores an unrelated published release without attempting publication', () => {
    executable('gh', 'touch gh-called; exit 1');
    expect(
      run(gate, { EVENT_NAME: 'release', RELEASE_TAG: 'vscode-v0.25.4' })
        .status,
    ).toBe(0);
    expect(fs.readFileSync(path.join(temporary, 'output'), 'utf8')).toBe(
      'eligible=false\n',
    );
    expect(fs.existsSync(path.join(temporary, 'gh-called'))).toBe(false);
  });

  // 【補足】タグが指すコミットがビルド時の SOURCE_SHA と違う（タグが付け替えられた）場合、
  // 成果物の確認やアップロード（gh 呼び出し）の前に中止すること。
  it('rejects a changed release tag before checking or uploading artifacts', () => {
    executable('git', "printf '%s\\tref\\n' different-sha");
    executable('gh', 'touch gh-called; exit 1');
    expect(
      run(preflight, { SOURCE_SHA: 'original-sha', CLI_VERSION: '0.25.4' })
        .status,
    ).not.toBe(0);
    expect(fs.existsSync(path.join(temporary, 'gh-called'))).toBe(false);
  });

  // 【補足】Maven Central の認証情報が空でも、GitHub と OSS の両チャネルについて「未公開の成果物一覧」
  // （JAR と .sha256）を作れること。偽 node は Maven Central を参照しようとしたら exit 7 で失敗する。
  it('prepares both distribution channels when Central publication is unavailable and its credentials are absent', () => {
    executable('git', "printf '%s\\tref\\n' original-sha");
    executable('gh', "printf '%s\\n' '{\"draft\":false}'");
    executable(
      'node',
      'case "$*" in *repo.maven.apache.org*) echo unexpected-central >&2; exit 7 ;; *) echo missing ;; esac',
    );
    const result = run(preflight, {
      SOURCE_SHA: 'original-sha',
      CLI_VERSION: '0.25.4',
      ALIYUN_OSS_BUCKET: 'release-bucket',
      CENTRAL_USERNAME: '',
      CENTRAL_PASSWORD: '',
      MAVEN_USERNAME: '',
      MAVEN_PASSWORD: '',
      MAVEN_GPG_PRIVATE_KEY: '',
      MAVEN_GPG_PASSPHRASE: '',
    });
    expect(result.status).toBe(0);
    for (const channel of ['github', 'oss']) {
      expect(
        fs.readFileSync(
          path.join(temporary, `managed-${channel}-missing`),
          'utf8',
        ),
      ).toBe(
        'dist/managed-runtime/qwen-managed-agent-server-0.25.4.jar\n' +
          'dist/managed-runtime/qwen-managed-agent-server-0.25.4.jar.sha256\n',
      );
    }
  });

  // 【補足】GitHub / OSS どちらかの検証でエラー（不一致）が出たら、それを「公開済み」と見なして
  // 先へ進まず、事前確認全体を中止すること。
  it.each(['github.com', 'oss://'])(
    'aborts preflight on a %s artifact-verification error instead of treating it as present',
    (channel) => {
      executable('git', "printf '%s\\tref\\n' original-sha");
      executable('gh', "printf '%s\\n' '{\"draft\":false}'");
      executable(
        'node',
        'case "$*" in *"$MISMATCH_HOST"*) echo mismatch >&2; exit 7 ;; *) echo missing ;; esac',
      );
      const result = run(preflight, {
        SOURCE_SHA: 'original-sha',
        CLI_VERSION: '0.25.4',
        OSS_PUBLIC_BASE_URL: 'https://example.com',
        ALIYUN_OSS_BUCKET: 'release-bucket',
        MISMATCH_HOST: channel,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('mismatch');
    },
  );
});

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { valid } from 'semver';
import { isMainModule, parseArgs, sha256File } from './release-script-utils.js';

// 【補足】このファイルの役割: Managed Agent Server（Spring Boot の JAR）をリリース成果物
// として公開する際の補助スクリプト。.github/workflows/release-managed-runtime.yml から
// 次の 3 つのモードのいずれかで呼ばれる:
// - 配置（Stage）: --jar --version --out-dir → JAR を版付きの名前でコピーし .sha256 を作る
// - HTTPS 検証: --check-url --file → 公開先に既に同名ファイルがあるか、あれば同一内容か
// - OSS 検証: --check-oss --config --file → Alibaba Cloud OSS 上で同様の確認（ossutil 使用）
// 検証モードは 'present'（同一内容が既にある）か 'missing'（未公開）を出力し、
// 内容が異なる場合は例外で止めて、公開済み成果物の上書きを防ぐ。

// 【補足】JAR を `qwen-managed-agent-server-<version>.jar` として outDir にコピーし、
// `sha256sum` 互換形式（"<hash>  <name>"）のチェックサムファイルを書く。
// version が厳密な semver でない場合や、先頭が ZIP シグネチャ（504b0304）でない
// （JAR ではない）場合は例外。
export async function stageManagedRuntimeRelease({ jar, version, outDir }) {
  if (valid(version) !== version)
    throw new Error('An exact CLI release version is required.');
  const input = fs.openSync(jar, 'r');
  try {
    const header = Buffer.alloc(4);
    fs.readSync(input, header, 0, header.length, 0);
    if (header.toString('hex') !== '504b0304')
      throw new Error('Expected a packaged server JAR.');
  } finally {
    fs.closeSync(input);
  }
  const name = `qwen-managed-agent-server-${version}.jar`;
  fs.mkdirSync(outDir, { recursive: true });
  const destination = path.join(outDir, name);
  fs.copyFileSync(jar, destination);
  const sha256 = await sha256File(destination);
  fs.writeFileSync(`${destination}.sha256`, `${sha256}  ${name}\n`);
  return { name, sha256 };
}

// 【補足】公開 HTTPS URL 上の既存成果物が、ローカルの file とバイト単位で同一かを確認する。
// - 404 なら 'missing'（まだ公開されていない）。
// - それ以外の失敗は例外（確認できないまま公開を進めない＝fail-closed）。
// - 本文をストリーム（pipeline）で読みながら SHA-256 を計算し、途中でローカルの
//   サイズを超えたら即中断する（巨大な別ファイルを最後までダウンロードしないため）。
// 【補足】Readable.fromWeb は fetch の Web ストリームを Node のストリームに変換する。
// Transform は流れるデータを横取りして数えるための中間処理（Java の FilterInputStream に近い）。
export async function checkManagedRuntimeAsset(url, file, fetchImpl = fetch) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(
      'Release artifact verification requires a public HTTPS URL.',
    );
  }
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(300_000),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return 'missing';
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(
      `Cannot verify existing release artifact: HTTP ${response.status}.`,
    );
  }
  const size = fs.statSync(file).size;
  const digest = createHash('sha256');
  let received = 0;
  await pipeline(
    Readable.fromWeb(response.body),
    new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > size) {
          callback(
            new Error(
              'Existing release artifact has different bytes; refusing overwrite.',
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    }),
    digest,
  );
  if (received !== size || digest.digest('hex') !== (await sha256File(file))) {
    throw new Error(
      'Existing release artifact has different bytes; refusing overwrite.',
    );
  }
  return 'present';
}

// 【補足】OSS（oss://bucket/key 形式）上の既存成果物を ossutil でダウンロードし、
// ローカルの file と同一かを確認する。手順:
// 1. URL が余計な要素（認証情報、ポート、クエリ等）を含まない OSS オブジェクト URL か検証。
// 2. `ossutil cat` で一時ファイルに書き出す。失敗時、出力が NoSuchKey（404）の
//    エラーメッセージだけなら 'missing'、それ以外は例外。
// 3. ossutil は内容の後ろに改行と経過時間（"\n\n1.234567(s) elapsed\n"）を付け足すので、
//    その末尾部分が想定どおりの形式であることを確認してから切り詰める。
// 4. 切り詰めた内容とローカルの SHA-256 を比較する。
export async function checkManagedRuntimeOssAsset(
  url,
  file,
  config,
  timeout = 300_000,
) {
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'oss:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.pathname.length <= 1 ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      'Release artifact verification requires an OSS object URL.',
    );
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-oss-'));
  const download = path.join(temporary, 'artifact');
  try {
    const output = fs.openSync(download, 'w');
    let result;
    try {
      // Unlike cp's HEAD precheck, cat uses GET and preserves OSS error codes.
      // cp は事前に HEAD で確認するが、cat は GET を使い、OSS のエラーコードをそのまま残す。
      // 【補足】そのためエラー出力から 404（NoSuchKey）を正確に見分けられる。
      result = spawnSync('ossutil', ['cat', url, '-c', path.resolve(config)], {
        stdio: ['ignore', output, 'pipe'],
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      });
    } finally {
      fs.closeSync(output);
    }
    if (result.error || result.status !== 0) {
      if (
        !result.error &&
        result.status === 1 &&
        fs.statSync(download).size <= 16 * 1024 &&
        /^Error: oss: service returned error: StatusCode=404, ErrorCode=NoSuchKey, ErrorMessage="[^\r\n]*", RequestId=[^\r\n]+\r?\n?$/.test(
          fs.readFileSync(download, 'utf8'),
        )
      ) {
        return 'missing';
      }
      throw new Error(
        'Cannot verify existing OSS artifact; refusing publication.',
      );
    }
    const size = fs.statSync(file).size;
    // cat appends a newline, then the 1.7.19 command wrapper prints elapsed time.
    // cat は末尾に改行を付け、さらに（ossutil 1.7.19 の）コマンドラッパーが経過時間を出力する。
    const trailer = Buffer.alloc(64);
    const input = fs.openSync(download, 'r');
    let length;
    try {
      length = fs.readSync(input, trailer, 0, trailer.length, size);
    } finally {
      fs.closeSync(input);
    }
    if (
      fs.statSync(download).size !== size + length ||
      !/^\n\n\d+\.\d{6}\(s\) elapsed\n$/.test(
        trailer.toString('utf8', 0, length),
      )
    ) {
      throw new Error(
        'Existing release artifact has different bytes; refusing overwrite.',
      );
    }
    fs.truncateSync(download, size);
    if ((await sha256File(download)) !== (await sha256File(file))) {
      throw new Error(
        'Existing release artifact has different bytes; refusing overwrite.',
      );
    }
    return 'present';
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// 【補足】CLI として実行されたときの入口。3 つのモードの引数の組み合わせが
// ちょうど 1 つに一致する場合だけ実行し、混在や不足はエラーにする（誤操作防止）。
if (isMainModule(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2), {
      '--jar': { key: 'jar', type: 'value' },
      '--version': { key: 'version', type: 'value' },
      '--out-dir': { key: 'outDir', type: 'value' },
      '--check-url': { key: 'url', type: 'value' },
      '--check-oss': { key: 'oss', type: 'value' },
      '--config': { key: 'config', type: 'value' },
      '--file': { key: 'file', type: 'value' },
    });
    if (args.help) {
      console.log(
        'Stage: --jar PATH --version VERSION --out-dir DIR\nVerify without replacing: --check-url HTTPS_URL --file PATH (prints present or missing).\nAuthenticated OSS: --check-oss OSS_URL --config PATH --file PATH.',
      );
    } else if (
      args.url &&
      !args.oss &&
      !args.config &&
      args.file &&
      !args.jar &&
      !args.version &&
      !args.outDir
    ) {
      console.log(await checkManagedRuntimeAsset(args.url, args.file));
    } else if (
      args.oss &&
      args.config &&
      args.file &&
      !args.url &&
      !args.jar &&
      !args.version &&
      !args.outDir
    ) {
      console.log(
        await checkManagedRuntimeOssAsset(args.oss, args.file, args.config),
      );
    } else if (
      args.jar &&
      args.version &&
      args.outDir &&
      !args.url &&
      !args.oss &&
      !args.config &&
      !args.file
    ) {
      console.log(JSON.stringify(await stageManagedRuntimeRelease(args)));
    } else {
      throw new Error(
        'Provide one complete stage or verification argument set; see --help.',
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

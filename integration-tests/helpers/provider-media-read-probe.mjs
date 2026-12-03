/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime ワーカープロセスに `node --import <このファイル>` で事前読み込みさせ、
// メディア証拠ファイル（proof.png / proof.pdf など）が何回・どのプロセスで読まれたかを記録する計測プローブ。
// 呼び出し元: managed-agent-server の HostedProviderMediaProbe.java の injectReadProbe()（ワーカー起動コマンドに
// --import を差し込む）。記録先は対象ファイルと同じディレクトリの .provider-media-reads.json（1 行 1 JSON の追記）。
// hosted-provider-media-driver.ts と Java 側がこのファイルの行数を読み、キャッシュが効いて再読込が起きていないか等を検証する。
// 仕組み: fs / fs.promises の読み取り系関数と child_process.execFile（Poppler の pdfinfo/pdftotext/pdftoppm 呼び出し）を
// ラップ（モンキーパッチ）し、引数のファイル名を記録してから元の関数を呼ぶ。
import fs from 'node:fs';
import childProcess from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { syncBuiltinESMExports } from 'node:module';

// 【補足】記録用の appendFileSync はパッチ前の元関数を退避して使う（自分自身の書き込みを記録しないため）。
// record() はファイル名が proof.<拡張子> の場合のみ、絶対パスと pid を追記する。
const append = fs.appendFileSync;
function record(file) {
  if (
    typeof file !== 'string' ||
    !/^proof\.(png|jpeg|webp|gif|pdf)$/.test(path.basename(file))
  )
    return;
  const key = path.resolve(file);
  append(
    path.join(path.dirname(key), '.provider-media-reads.json'),
    JSON.stringify({ file: key, pid: process.pid }) + '\n',
  );
}
for (const [owner, names] of [
  [fs.promises, ['open', 'readFile']],
  [fs, ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']],
]) {
  for (const name of names) {
    const original = owner[name];
    owner[name] = function (file, ...args) {
      record(file);
      return original.call(this, file, ...args);
    };
  }
}
// 【補足】execFile のラップ後、元関数のプロパティ記述子（特に util.promisify.custom）を新関数にコピーする。
// これが無いと promisify(execFile) が { stdout, stderr } ではなく stdout だけを返す形に変わってしまう
// （provider-media-fixtures.node-test.ts の 'preserves execFile promisify stdout and stderr' で検証）。
// syncBuiltinESMExports() は、CommonJS 側で書き換えた組み込みモジュールの関数を、ESM の名前付き import
// （import { readFile } from 'node:fs' 等）にも反映させるための Node の API。
const execFile = childProcess.execFile;
childProcess.execFile = function (command, args, ...options) {
  if (
    ['pdfinfo', 'pdftotext', 'pdftoppm'].includes(path.basename(command)) &&
    Array.isArray(args)
  ) {
    for (const file of args) record(file);
  }
  return execFile.call(this, command, args, ...options);
};
Object.defineProperties(
  childProcess.execFile,
  Object.getOwnPropertyDescriptors(execFile),
);
syncBuiltinESMExports();

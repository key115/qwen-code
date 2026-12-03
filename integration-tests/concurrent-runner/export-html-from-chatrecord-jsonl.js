#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

// 【補足】このファイルの役割: qwen のチャット記録（ChatRecord を 1 行 1 件で並べた JSONL）を
// 読み込み、製品本体と同じエクスポート API（`@qwen-code/qwen-code/export` の toHtml /
// collectSessionMetadata。実体は packages/cli/src/export/index.ts → packages/cli/src/ui/utils/export/）
// で HTML に変換して書き出す CLI スクリプト。
// 主な呼び出し元: integration-tests/concurrent-runner/runner.py（各実行のセッションログを HTML 化する処理で
// `node export-html-from-chatrecord-jsonl.js` をサブプロセス起動する）。
// 入力の検査ロジックは scripts/tests/export-html-from-chatrecord-jsonl.test.js（vitest）、
// メインモジュール判定は同じディレクトリの .test.mjs（node:test）で検証される。

// 【補足】エクスポート API を動的 import（`await import(...)`）で読み込む。静的 import にしないのは、
// CLI パッケージがビルドされていない（dist が無い）環境でも分かりやすいメッセージを出して終了するため。
// ERR_MODULE_NOT_FOUND 以外のエラーはそのまま再送出する。
async function loadExportApi() {
  try {
    return await import('@qwen-code/qwen-code/export');
  } catch (error) {
    if (error instanceof Error && error.code === 'ERR_MODULE_NOT_FOUND') {
      console.error(
        'export API unavailable — run npm install && npm run build in the repository root',
      );
      process.exit(1);
    }
    throw error;
  }
}

// 【補足】collectSessionMetadata() の第 2 引数（設定オブジェクト）。このスクリプトでは製品の Config を
// 持たないため空オブジェクトを渡している。
const exportConfig = {};

function printUsage(exitCode) {
  const message = `
Usage:
  node export-html-from-chatrecord-jsonl.js <input.jsonl> [--out <output.html>]
  node export-html-from-chatrecord-jsonl.js - [--out <output.html>]

Notes:
  - Input JSONL is expected to contain one ChatRecord per line.
`;
  console.error(message.trimEnd());
  process.exit(exitCode);
}

// 【補足】コマンドライン引数を解析する。argv[0]=node, argv[1]=スクリプトパスなので slice(2) で本体だけ取る。
// 最初の引数が入力パス（`-` なら標準入力）、`--out` / `-o` の次の値が出力パス。
// 引数が無い場合は input=null を返し、main() 側で使い方を表示して終了する。
function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) printUsage(0);
  if (args.length === 0) return { input: null, output: null };

  let output = null;
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] !== '--out' && args[index] !== '-o') continue;
    output = args[index + 1] ?? null;
    index += 1;
  }
  return { input: args[0] ?? null, output };
}

// 【補足】JSONL（1 行 1 JSON）をストリームで読み、オブジェクト配列にして返す。
// readline の `for await` で 1 行ずつ非同期に処理する（Java の BufferedReader.readLine() ループに相当）。
// crlfDelay: Infinity は \r\n を 1 つの改行として扱うための指定。空行は無視し、JSON として壊れた行が
// あれば先頭 200 文字を添えて例外を投げる。
export async function readJsonlObjects(inputPath) {
  const input =
    inputPath === '-'
      ? process.stdin
      : fs.createReadStream(inputPath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const objects = [];
  for await (const rawLine of lines) {
    const line = String(rawLine).trim();
    if (!line) continue;
    try {
      objects.push(JSON.parse(line));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Invalid JSONL line: ${message}\nLine: ${line.slice(0, 200)}`,
      );
    }
  }
  return objects;
}

// 【補足】値が ChatRecord（packages/core のチャット記録 1 件分）らしい形かを判定するダックタイピングの
// 型チェック。uuid / sessionId / timestamp / type / cwd / version が文字列で、parentUuid キーが存在
// （null でもよい）すれば ChatRecord とみなす。
export function looksLikeChatRecord(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.uuid === 'string' &&
    'parentUuid' in value &&
    typeof value.sessionId === 'string' &&
    typeof value.timestamp === 'string' &&
    typeof value.type === 'string' &&
    typeof value.cwd === 'string' &&
    typeof value.version === 'string'
  );
}

// 【補足】入力が「既にエクスポート済みの JSONL」（先頭行が type: 'session_metadata' のメタデータ）
// かどうかを判定する。selectChatRecords() でこの形式を拒否するために使う。
export function looksLikeExportJsonl(objects) {
  const first = objects[0];
  return (
    first !== null &&
    typeof first === 'object' &&
    first.type === 'session_metadata' &&
    typeof first.sessionId === 'string' &&
    typeof first.startTime === 'string'
  );
}

// 【補足】レコード群の中で最も古い timestamp をセッション開始時刻（ISO 文字列）として返す。
// 解析できる timestamp が 1 つも無ければ現在時刻で代用する。
function startTimeFor(records) {
  let earliest = Number.POSITIVE_INFINITY;
  for (const record of records) {
    const timestamp = Date.parse(record.timestamp);
    if (Number.isFinite(timestamp)) earliest = Math.min(earliest, timestamp);
  }
  return Number.isFinite(earliest)
    ? new Date(earliest).toISOString()
    : new Date().toISOString();
}

// 【補足】エクスポート API の toHtml() に渡すセッションデータを組み立てる。
// collectSessionMetadata() にはレコード全体を含む会話オブジェクトを渡してメタデータ（モデル名・トークン数等）
// を計算させるが、戻り値の messages は空配列にしている。メッセージ本体は toHtml() の第 2 引数として
// 生の ChatRecord を別途渡すためである（renderHtmlFromObjects() 参照）。
async function buildProductSessionData(records, collectSessionMetadata) {
  const conversation = {
    sessionId: records[0]?.sessionId ?? 'unknown-session',
    startTime: startTimeFor(records),
    messages: records,
  };
  return {
    sessionId: conversation.sessionId,
    startTime: conversation.startTime,
    messages: [],
    metadata: await collectSessionMetadata(conversation, exportConfig),
  };
}

// 【補足】--out 未指定時の出力先。標準入力ならカレントディレクトリの export.html、
// ファイル入力なら同じディレクトリで拡張子を .html に置き換えたパス（例: a/session.jsonl → a/session.html）。
function defaultOutPath(inputPath) {
  if (inputPath === '-') return path.resolve(process.cwd(), 'export.html');
  const directory = path.dirname(inputPath);
  const basename = path.basename(inputPath, path.extname(inputPath));
  return path.resolve(directory, `${basename}.html`);
}

/**
 * The input gate. Legacy exported JSONL is rejected rather than rendered: it
 * has already been through a renderer once, so feeding it back in would put
 * previously-rendered markup on the page without passing the export API's
 * document allowlist. Source ChatRecords are the only shape that goes through
 * that allowlist, so they are the only shape accepted.
 *
 * 日本語
 * 入力の関門（ゲート）。旧形式のエクスポート済み JSONL は描画せずに拒否する。それは既に一度
 * レンダラーを通っているため、再び入力すると、エクスポート API のドキュメント許可リスト（allowlist）を
 * 通らないまま、過去に描画されたマークアップがページに載ってしまう。許可リストを通るのは元の
 * ChatRecord だけなので、受け付けるのもその形だけにしている。
 * 【補足】処理順: (1) 空入力ならエラー (2) エクスポート済み形式ならエラー (3) ChatRecord らしい行だけを
 * 抽出し、1 件も無ければ形式不明としてエラー。ChatRecord 以外の行が混ざっていても黙って除外される。
 * セキュリティ上の理由（XSS 的な未検査マークアップの混入防止）による設計である。
 */
export function selectChatRecords(objects) {
  if (objects.length === 0) throw new Error('Input JSONL is empty.');

  if (looksLikeExportJsonl(objects)) {
    throw new Error(
      'Legacy exported JSONL cannot be rendered safely; provide source ChatRecord JSONL.',
    );
  }
  const records = objects.filter(looksLikeChatRecord);
  if (records.length === 0) {
    throw new Error(
      'Unrecognized JSONL format (expected ChatRecord-per-line).',
    );
  }
  return records;
}

/**
 * Render accepted records to HTML. `api` is the `@qwen-code/qwen-code/export`
 * module, taken as an argument so a caller can supply it — the real one comes
 * from `loadExportApi()`, which needs built CLI output.
 *
 * 日本語
 * 受け付けたレコードを HTML に描画する。`api` は `@qwen-code/qwen-code/export` モジュールで、
 * 呼び出し側から渡せるよう引数として受け取る。本物は `loadExportApi()` から得られるが、
 * それにはビルド済みの CLI 出力が必要になる。
 * 【補足】引数で受け取る（依存性の注入）ことで、テストではビルド無しにフェイクの api を渡せる。
 */
export async function renderHtmlFromObjects(objects, api) {
  const records = selectChatRecords(objects);
  const sessionData = await buildProductSessionData(
    records,
    api.collectSessionMetadata,
  );
  return api.toHtml(sessionData, records);
}

// 【補足】CLI としての処理本体: API 読み込み → 引数解析 → JSONL 読み込み → HTML 生成 →
// 出力ディレクトリ作成（recursive: true で親ディレクトリもまとめて作る）→ 書き込み。
async function main() {
  const api = await loadExportApi();
  const { input, output } = parseArgs(process.argv);
  if (!input) printUsage(1);

  const objects = await readJsonlObjects(input);
  const html = await renderHtmlFromObjects(objects, api);
  const outputPath = output ? path.resolve(output) : defaultOutPath(input);
  await fsp.mkdir(path.dirname(outputPath), { recursive: true });
  await fsp.writeFile(outputPath, html, 'utf8');
  console.log(`Wrote HTML export to: ${outputPath}`);
}

/**
 * Node realpath-resolves `import.meta.url` for the ESM main module but leaves
 * `process.argv[1]` as it was invoked, so compare realpaths. Comparing the raw
 * spellings makes any symlinked invocation skip `main()` and exit 0 having
 * written nothing.
 *
 * 日本語
 * Node は ESM のメインモジュールについて `import.meta.url` を実パス（realpath）に解決するが、
 * `process.argv[1]` は起動時の表記のまま残す。そのため実パス同士を比較する。生の表記を比べると、
 * シンボリックリンク経由で起動した場合に `main()` がスキップされ、何も書き出さずに終了コード 0
 * で終わってしまう。
 * 【補足】ESM には CommonJS の `require.main === module` に相当する仕組みが無いため、この比較で
 * 「直接実行されたか」を判定する。realpathSync が失敗（ファイルが無い等）したら path.resolve で代用し、
 * 例外を投げずに false 側へ倒す。
 */
export function isMainModule(argv1, metaUrl) {
  if (typeof argv1 !== 'string') return false;
  let resolved;
  try {
    resolved = fs.realpathSync(argv1);
  } catch {
    resolved = path.resolve(argv1);
  }
  return metaUrl === pathToFileURL(resolved).href;
}

// Only run when invoked as the CLI. Importing this module (the test does)
// must not execute a render or touch process state.
// CLI として起動されたときだけ実行する。このモジュールを import した場合（テストがそうする）は、
// 描画を行ったりプロセスの状態に触れたりしてはならない。
const isMain = isMainModule(process.argv[1], import.meta.url);

if (isMain) {
  // 【補足】エラー時は process.exit() ではなく exitCode を設定し、保留中の出力を流し切ってから終了させる。
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

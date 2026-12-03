/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderExternalContext } from './context.js';
import { loadConfig } from './config.js';
import { installEnvironmentProxy } from './proxy.js';
import { createProvider } from './providers.js';
import type { ProviderConfig } from './types.js';

// 【補足】このファイルの役割: 自動検索（auto-recall）用の UserPromptSubmit フック（dist/auto-recall.js）。
// Qwen Code はユーザーがプロンプトを送信するたびに、settings.json の hooks 設定
// （examples/managed-auto-recall-user-settings-*.json）に従ってこのスクリプトを別プロセスで起動し、
// フック入力 JSON を stdin に流す。このスクリプトは外部プロバイダーを検索し、結果を
// hookSpecificOutput.additionalContext として stdout に JSON で返す。Qwen Code はそれを
// モデルへの追加コンテキストとして注入する。MCP サーバーは使わない（version 2 設定専用）。
// 全体の流れ:
//   1. stdin からフック入力を読む（1 MiB まで）
//   2. version 2 設定を読み、cwd が repositoryRoot 配下か確認
//   3. submitted_prompt（ユーザーが実際に入力した文）から秘密情報らしき部分を除去してクエリを作る
//   4. プロバイダーを検索し、結果を整形して出力
// どこで失敗しても `{}`（何も追加しない）を出力して、ユーザーのプロンプト送信は妨げない。
// 全体で 6.5 秒の壁時計タイムアウトがあり、超えたら諦めて `{}` を返す。

// 【補足】フック入力の最大バイト数、検索クエリの最大文字数、フック全体の制限時間（ミリ秒）。
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
const MAX_AUTO_QUERY_CHARACTERS = 512;
const HOOK_WALL_CLOCK_TIMEOUT_MS = 6500;
// Bounds the input before the redaction regexes run. Only
// MAX_AUTO_QUERY_CHARACTERS code points survive, and capping the work here
// keeps a worst-case prompt from driving the assignment regex into quadratic
// backtracking that would block the event loop past the wall-clock budget.
//
// 日本語
// 秘匿化（redaction）用の正規表現を走らせる前に、入力の長さを制限する。最終的にクエリとして残るのは
// MAX_AUTO_QUERY_CHARACTERS コードポイントだけなので、ここで処理量に上限を設けておく。
// そうしないと最悪ケースのプロンプトで代入パターンの正規表現が二乗オーダーのバックトラックを起こし、
// イベントループ（event loop）を壁時計の制限時間を超えてブロックしてしまう。
// 【補足】JS はシングルスレッドなので、正規表現の実行中は setTimeout のタイムアウト処理も動けない。
const MAX_SANITIZER_INPUT_CHARACTERS = 4096;
// The secret keyword must belong to the name that owns the separator, so a
// preceding prose label cannot claim the match and a secret word used as
// ordinary prose is not redacted.
//
// 日本語
// 秘密を表すキーワード（api_key / token / password / secret）は、区切り記号（: や =）を持つ
// 名前そのものに含まれていなければならない。こうすることで、前にある説明文のラベルがマッチを
// 横取りすることがなく、また普通の文章中で使われた "token" などの単語は消されない。
// 【補足】例: `API_KEY=abc123` や `"password": "xyz"` は代入全体が空白に置換されるが、
// 「token の更新方法を教えて」のような文は代入記号が無いので残る。
const SECRET_ASSIGNMENT_PATTERN =
  /["']?[A-Za-z0-9_.-]*(?:api[_-]?key|token|password|secret)[A-Za-z0-9_.-]*["']?[^\S\r\n]*[:=][^\S\r\n]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)?/gi;

// 【補足】検証済みのフック入力（parseHookInput() の戻り値）。
interface HookInput {
  hook_event_name: 'UserPromptSubmit';
  submittedPrompt: string;
  cwd: string;
}

// 【補足】フック出力。`Record<string, never>` は「プロパティを一切持たない空オブジェクト `{}`」を表す型で、
// 「追加コンテキストなし」を意味する。結果がある場合だけ hookSpecificOutput を返す。
type HookOutput =
  | Record<string, never>
  | {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit';
        additionalContext: string;
      };
    };

// 【補足】入出力ストリームの最小限の型。process.stdin / process.stdout を既定値にしつつ、
// テストでは配列や簡易オブジェクトを渡せるよう、必要なメソッドだけを要求している（構造的型付け）。
// `A & B` は交差型（intersection type）で、両方の性質を持つ型。
type HookInputStream = AsyncIterable<string | Uint8Array> & {
  destroy?(): void;
};

interface HookOutputStream {
  write(value: string): unknown;
}

// 【補足】パース済みのフック入力から検索を行い、フック出力を返す中核処理。手順:
//   1. 入力の形を検証（不正なら {}）
//   2. 設定を読み込み、version 2 でなければ {}（自動検索が有効でない）
//   3. cwd を realpath で解決し、repositoryRoot 配下でなければ {}（別リポジトリでは検索しない）
//   4. createAutoRecallQuery() でクエリを生成（資格情報そのものもクエリから除去する）
//   5. プロキシを設定してプロバイダーを検索。中断は「全体タイムアウト（signal）」か
//      「autoRecall.timeoutMs」のどちらか早い方
//   6. 0 件なら {}、あれば additionalContext として整形済み JSON を返す
// finally でディスパッチャーを destroy し、keep-alive 接続でプロセス終了が遅れないようにする。
// 例外はそのまま投げ、runAutoRecallCli() 側で {} に変換する。
export async function runAutoRecall(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  signal: AbortSignal = new AbortController().signal,
): Promise<HookOutput> {
  const input = parseHookInput(value);
  if (!input) {
    return {};
  }

  const config = await loadConfig(env);
  if (config.version !== 2) {
    return {};
  }

  const cwd = await resolveDirectory(input.cwd);
  if (!isWithin(config.autoRecall.repositoryRoot, cwd)) {
    return {};
  }

  const query = createAutoRecallQuery(
    input.submittedPrompt,
    providerCredential(config.provider),
  );
  if (!query) {
    return {};
  }

  const dispatcher = installEnvironmentProxy();
  try {
    const provider = createProvider(config.provider);
    const items = await provider.search({
      query,
      limit: 5,
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(config.autoRecall.timeoutMs),
      ]),
    });
    if (items.length === 0) {
      return {};
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: renderExternalContext(items),
      },
    };
  } finally {
    await dispatcher.destroy();
  }
}

// 【補足】ユーザーの入力文から、外部サービスへ送っても比較的安全な検索クエリを作る。
// 入力文には貼り付けたコードや秘密情報が含まれ得るため、外部に送る前に次の順で除去する:
//   1. 長すぎる入力を 4096 コードポイントに切り詰める（正規表現の処理量を抑える）
//   2. ``` や ~~~ で囲まれたコードブロックを除去。閉じていないブロックは末尾まで除去
//   3. 設定中の資格情報そのものが含まれていれば除去
//   4. `key=value` 形式の秘密っぽい代入、`Bearer xxx`、JWT 風（a.b.c 形式）の文字列、
//      32 文字以上の英数字列（API キーやハッシュの可能性）を除去
//   5. 空白をまとめて trim。空になれば undefined（検索しない）
//   6. 最大 512 コードポイントに切り詰めて返す
// 例: "API_KEY=sk-xxxx でログインできない" → "でログインできない"
export function createAutoRecallQuery(
  submittedPrompt: string,
  credential: string,
): string | undefined {
  let query = submittedPrompt;
  if (query.length > MAX_SANITIZER_INPUT_CHARACTERS) {
    query = Array.from(query).slice(0, MAX_SANITIZER_INPUT_CHARACTERS).join('');
  }
  query = query
    .replace(/(```|~~~)[\s\S]*?\1/g, ' ')
    .replace(/(?:```|~~~)[\s\S]*$/g, ' ');

  if (credential) {
    query = query.replaceAll(credential, ' ');
  }

  query = query
    .replace(SECRET_ASSIGNMENT_PATTERN, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, ' ')
    .replace(
      /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      ' ',
    )
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!query) {
    return undefined;
  }
  return Array.from(query).slice(0, MAX_AUTO_QUERY_CHARACTERS).join('');
}

// 【補足】フックプロセスとしての入出力を担う関数（このファイルを直接実行したときに呼ばれる）。
// 「本処理（work）」と「6.5 秒のタイマー（timedOut）」を Promise.race で競争させ、先に終わった方の結果を
// stdout に JSON で書く。タイムアウト時は AbortController で fetch を中断し、stdin も破棄して {} を返す。
// work 側の例外はすべて {} に変換する（.catch）ので、このフックがユーザー操作を失敗させることはない。
// 最後に clearTimeout してタイマーを止める（残っているとプロセスがすぐ終了できない）。
export async function runAutoRecallCli(
  inputStream: HookInputStream = process.stdin,
  outputStream: HookOutputStream = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<HookOutput>((resolveTimeout) => {
    timeout = setTimeout(() => {
      controller.abort();
      inputStream.destroy?.();
      resolveTimeout({});
    }, HOOK_WALL_CLOCK_TIMEOUT_MS);
  });

  const work = (async (): Promise<HookOutput> => {
    const input = await readHookInput(inputStream);
    return input === undefined
      ? {}
      : runAutoRecall(input, env, controller.signal);
  })().catch(() => ({}));

  const output = await Promise.race([work, timedOut]);
  controller.abort();
  if (timeout !== undefined) {
    clearTimeout(timeout);
  }
  outputStream.write(JSON.stringify(output));
}

// 【補足】stdin を最後まで読み、JSON としてパースする。1 MiB を超えたら読むのをやめて undefined。
// `for await (... of stream)` は非同期イテラブルをチャンクごとに読むループ（Node のストリームが対応）。
async function readHookInput(
  inputStream: HookInputStream,
): Promise<unknown | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const source of inputStream) {
    const chunk = Buffer.from(source);
    total += chunk.byteLength;
    if (total > MAX_HOOK_INPUT_BYTES) {
      return undefined;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

// 【補足】フック入力を検証する。使うのは submitted_prompt で、これは Qwen Code が
// @ファイル展開などモデル向けの拡張を行う「前」のユーザー入力（README の Trust boundary 参照）。
// 展開後のプロンプトを使うと、ファイル内容などが外部に送られてしまうため。
// submitted_prompt が無い（古い Qwen Code など）場合は検索しない。
function parseHookInput(value: unknown): HookInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const hookEventName = value['hook_event_name'];
  const submittedPrompt = value['submitted_prompt'];
  const cwd = value['cwd'];
  if (
    hookEventName !== 'UserPromptSubmit' ||
    typeof submittedPrompt !== 'string' ||
    submittedPrompt.trim().length === 0 ||
    typeof cwd !== 'string'
  ) {
    return undefined;
  }
  return { hook_event_name: hookEventName, submittedPrompt, cwd };
}

async function resolveDirectory(value: string): Promise<string> {
  if (!isAbsolute(value)) {
    throw new Error('Hook working directory is invalid.');
  }
  const resolved = await realpath(value);
  if (!(await stat(resolved)).isDirectory()) {
    throw new Error('Hook working directory is invalid.');
  }
  return resolved;
}

// 【補足】candidate が root と同じか root の配下かを判定する。path.relative の結果が
// '..' や '../' で始まる、または絶対パス（Windows で別ドライブの場合）なら配下ではない。
// 単純な startsWith(root) だと "/repo-other" が "/repo" の配下と誤判定されるため、relative を使う。
function isWithin(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return (
    pathFromRoot === '' ||
    (!pathFromRoot.startsWith(`..${sep}`) &&
      pathFromRoot !== '..' &&
      !isAbsolute(pathFromRoot))
  );
}

// 【補足】プロバイダー種別ごとに資格情報の値を取り出す（クエリからの除去に使う）。
function providerCredential(config: ProviderConfig): string {
  switch (config.type) {
    case 'mem0-platform-v3':
      return config.apiKey;
    case 'mem0':
      return config.credential;
    case 'generic-http-search-v1':
      return config.token;
    // no default
    // default 節なし（全 type を網羅していることを型チェックで保証する）
  }
}

// 【補足】型ガード（type guard）。戻り値の `value is Record<...>` により、true を返した分岐では
// value をオブジェクトとして扱える（Java の instanceof 後のキャストを型システムが自動でやるイメージ）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】このモジュールが `node auto-recall.js` として直接実行されたかを判定する
// （Python の `if __name__ == "__main__"` に相当）。ESM には require.main が無いため、
// 自身のファイルパス（import.meta.url）と process.argv[1] を realpath で比較している。
// テストから import された場合は false になり、stdin を読みに行かない。
async function isDirectEntryPoint(): Promise<boolean> {
  const entryPoint = process.argv[1];
  if (entryPoint === undefined) {
    return false;
  }

  try {
    return (
      (await realpath(fileURLToPath(import.meta.url))) ===
      (await realpath(resolve(entryPoint)))
    );
  } catch {
    return false;
  }
}

if (await isDirectEntryPoint()) {
  await runAutoRecallCli().catch(() => undefined);
}

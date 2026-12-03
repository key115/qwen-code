/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isWithinRepository,
  loadAutoRecallRuntimeConfiguration,
} from './config.js';
import { renderResult } from './profile.js';
import { createRequestEngine } from './request-engine.js';

// 【補足】このファイルの役割: Mem0 拡張の自動検索（Auto Recall）用 UserPromptSubmit フック（dist/auto-recall.js）。
// 管理者が settings.json の hooks に登録すると（examples/managed-auto-recall-user-settings-*.json）、
// Qwen Code はユーザーがプロンプトを送信するたびにこのスクリプトを別プロセスで起動し、フック入力 JSON を stdin に渡す。
// このスクリプトは v3 設定で Mem0 互換サービスを検索し、結果を hookSpecificOutput.additionalContext として
// stdout に返す。Qwen Code はそれをモデルへの追加コンテキストとして注入する。
// 全体の流れ:
//   1. stdin からフック入力を読む（1 MiB まで）
//   2. v3 設定を読み、cwd が repositoryRoot 配下か確認
//   3. submitted_prompt（展開前のユーザー入力）から秘密情報らしき部分を除去してクエリを作る
//   4. 検索して結果を整形・出力
// どこで失敗しても `{}` を出力してユーザーのターンは続行させる。全体で 6.5 秒の制限時間がある。
// 本体 integrations/external-context/src/auto-recall.ts とほぼ同じ構造（設定形式と秘密検出の正規表現が異なる）。

// 【補足】フック入力の上限（1 MiB）、クエリの最大コードポイント数、秘匿化処理に渡す最大文字数
// （正規表現の処理量を抑えるため）、フック全体の制限時間（ミリ秒）。
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
const MAX_AUTO_QUERY_CHARACTERS = 512;
const MAX_SANITIZER_INPUT_CHARACTERS = 4096;
const HOOK_WALL_CLOCK_TIMEOUT_MS = 6500;
// Check each identifier once, without overlapping scans around the keyword.
// 各識別子を 1 回だけ検査し、キーワード周辺を重複して走査しないようにする。
// 【補足】`(?<![A-Za-z0-9_.-])`（後読み）で識別子の途中からマッチを始めないようにし、
// `(?=...)`（先読み）で「この識別子が api_key / token / password / secret を含むか」を先に確認してから
// 識別子全体を消費する。これにより、長い識別子に対して開始位置をずらしながら何度も走査する
// （バックトラックが二乗オーダーになる）ことを避ける。
// マッチ例: `api_key=xxx`、`"DB_PASSWORD": "yyy"`、`githubToken: zzz` → 代入全体が空白に置換される。
const SECRET_ASSIGNMENT_PATTERN =
  /(?<![A-Za-z0-9_.-])["']?(?=[A-Za-z0-9_.-]*(?:api[_-]?key|token|password|secret))[A-Za-z0-9_.-]+["']?[^\S\r\n]*[:=][^\S\r\n]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)?/gi;

// 【補足】検証済みのフック入力。
interface HookInput {
  submittedPrompt: string;
  cwd: string;
}

// 【補足】フック出力。`Record<string, never>` は空オブジェクト `{}`（追加コンテキストなし）を表す型。
type HookOutput =
  | Record<string, never>
  | {
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit';
        additionalContext: string;
      };
    };

// 【補足】入出力ストリームの最小限の型（テストで process.stdin / stdout の代わりを渡せるようにするため）。
type HookInputStream = AsyncIterable<string | Uint8Array> & {
  destroy?(): void;
};

interface HookOutputStream {
  write(value: string): unknown;
}

// 【補足】パース済みのフック入力から検索してフック出力を返す。手順:
//   1. 入力を検証（不正なら {}）
//   2. v3 設定を読み込む（不正なら例外 → runAutoRecallCli() で {} に変換）
//   3. cwd が repositoryRoot 配下でなければ {}
//   4. クエリを生成（資格情報そのものも除去）。空なら {}
//   5. 「全体の制限時間（signal）」と「設定の timeoutMs」のどちらかで中断される合成シグナルで検索
//   6. 0 件なら {}、あれば整形済み JSON を additionalContext として返す
// 毎回新しいプロセスで設定を読むので、設定ファイルの変更は次のプロンプトから反映される。
export async function runAutoRecall(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  signal: AbortSignal = new AbortController().signal,
): Promise<HookOutput> {
  const input = parseHookInput(value);
  if (!input) return {};

  const runtime = await loadAutoRecallRuntimeConfiguration({ env });
  if (
    !(await isWithinRepository(
      runtime.instance.autoRecall.repositoryRoot,
      input.cwd,
    ))
  ) {
    return {};
  }

  const query = createAutoRecallQuery(
    input.submittedPrompt,
    runtime.credential,
  );
  if (!query) return {};

  const items = await createRequestEngine(runtime)({
    query,
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(runtime.instance.timeoutMs),
    ]),
  });
  if (items.length === 0) return {};

  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: renderResult(items).text,
    },
  };
}

// 【補足】ユーザー入力から外部に送る検索クエリを作る（ベストエフォートの秘匿化で、DLP ではない）。手順:
//   1. 4096 コードポイントを超える入力は切り詰める（正規表現の処理量を抑える）
//   2. ``` / ~~~ のコードブロックを除去（閉じていないブロックは末尾まで）
//   3. 設定中の資格情報そのものを除去
//   4. 秘密っぽい代入、`Bearer xxx`、JWT 風の a.b.c 形式、32 文字以上の英数字列を除去
//   5. 空白をまとめて trim。空なら undefined
//   6. 最大 512 コードポイントに切り詰める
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
  if (credential) query = query.replaceAll(credential, ' ');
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

  if (!query) return undefined;
  return Array.from(query).slice(0, MAX_AUTO_QUERY_CHARACTERS).join('');
}

// 【補足】フックプロセスとしての入出力処理。本処理（work）と 6.5 秒のタイマー（timedOut）を
// Promise.race で競争させ、先に終わった方の結果を stdout に JSON で書く。
// タイムアウト時は AbortController で通信を中断し、stdin も破棄して {} を返す。
// work 内の例外はすべて {} に変換されるので、このフックがユーザーのターンを失敗させることはない。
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
  if (timeout !== undefined) clearTimeout(timeout);
  outputStream.write(JSON.stringify(output));
}

// 【補足】stdin を最後まで読み JSON としてパースする。1 MiB 超、または不正な JSON なら undefined。
async function readHookInput(
  inputStream: HookInputStream,
): Promise<unknown | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const source of inputStream) {
    const chunk = Buffer.from(source);
    total += chunk.byteLength;
    if (total > MAX_HOOK_INPUT_BYTES) return undefined;
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

// 【補足】フック入力を検証する。submitted_prompt（@ファイル展開などの前に記録された元の入力）が必須で、
// 無い場合は prompt（展開後）にフォールバックせず検索しない（README: The Hook never falls back to prompt）。
function parseHookInput(value: unknown): HookInput | undefined {
  if (!isRecord(value)) return undefined;
  const submittedPrompt = value['submitted_prompt'];
  const cwd = value['cwd'];
  if (
    value['hook_event_name'] !== 'UserPromptSubmit' ||
    typeof submittedPrompt !== 'string' ||
    submittedPrompt.trim().length === 0 ||
    typeof cwd !== 'string'
  ) {
    return undefined;
  }
  return { submittedPrompt, cwd };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】このモジュールが直接実行されたか（`node dist/auto-recall.js`）を判定する。
// 自身のパス（import.meta.url）と process.argv[1] を realpath で比較する。テストから import された場合は false。
async function isDirectEntryPoint(): Promise<boolean> {
  const entryPoint = process.argv[1];
  if (entryPoint === undefined) return false;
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
  // Aborted fetches or filesystem reads can retain handles after output is ready.
  // 中断した fetch やファイル読み込みが、出力の準備ができた後もハンドルを保持し続けることがある。
  // 【補足】そのため stdout を閉じて書き込みのフラッシュが完了したら、明示的に終了コード 0 で終了する
  // （残ったハンドルでプロセスが終わらず、Qwen Code 側のフック待ちが長引くのを防ぐ）。
  process.stdout.end(() => process.exit(0));
}

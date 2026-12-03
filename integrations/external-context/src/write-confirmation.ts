/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isValidMemoryContent,
  renderMemoryContentForConfirmation,
} from './memory-content.js';

// 【補足】このファイルの役割: Mem0 書き込みツール（context_remember）用の PreToolUse フック
// （dist/write-confirmation.js）。Qwen Code はツール実行前に、settings.json の hooks 設定
// （examples/managed-mem0-write-user-settings-*.json）に従ってこのスクリプトを起動し、
// ツール名・入力・現在の承認モード（permission_mode）を JSON で stdin に渡す。
// このフックは次の判定を JSON で stdout に返す:
//   - context_remember 以外のツール → {}（関与しない）
//   - 入力が不正、plan モード、未知の承認モード → deny（拒否）
//   - それ以外 → ask（保存内容をエスケープ表示した確認ダイアログを必ず出す）
// 目的は「ユーザーが確認画面で見た内容と、実際に保存される内容を一致させる」こと。
// MCP サーバーとは別プロセスで、ツール本体の承認設定とは独立して確認を強制する。
// 【補足】ask を返しても YOLO モード等でどう扱われるかは Qwen Code 本体の実装次第
// （README では Phase 1 は回避不能な確認を保証しないと説明されている）。

// 【補足】フック入力の上限、対象ツールの完全修飾名（mcp__<サーバー名>__<ツール名>）、
// ask を返してよい承認モードの一覧（表記揺れ 'auto_edit' / 'auto-edit' の両方を許可）。
const MAX_HOOK_INPUT_BYTES = 1024 * 1024;
const REMEMBER_TOOL_NAME = 'mcp__external-context__context_remember';
const ASK_PERMISSION_MODES = new Set([
  'default',
  'auto',
  'auto_edit',
  'auto-edit',
  'yolo',
]);

interface HookDecisionOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'ask' | 'deny';
    permissionDecisionReason: string;
  };
}

type HookOutput = HookDecisionOutput | Record<string, never>;

type HookInputStream = AsyncIterable<string | Uint8Array> & {
  destroy?(): void;
};

interface HookOutputStream {
  write(value: string): unknown;
}

// 【補足】フック入力から判定結果を返す（純粋関数なのでテストしやすい）。
// オブジェクトでない入力は「どのツールか分からない」ため安全側に倒して deny する。
// plan モードは「計画のみで変更しない」モードなので、外部への書き込みも拒否する。
export function runWriteConfirmation(value: unknown): HookOutput {
  if (!isRecord(value)) {
    return denyInvalid();
  }
  if (
    value['hook_event_name'] !== 'PreToolUse' ||
    value['tool_name'] !== REMEMBER_TOOL_NAME
  ) {
    return {};
  }
  const toolInput = value['tool_input'];
  const permissionMode = value['permission_mode'];
  if (
    typeof permissionMode !== 'string' ||
    !isRecord(toolInput) ||
    typeof toolInput['content'] !== 'string' ||
    !isValidMemoryContent(toolInput['content'])
  ) {
    return denyInvalid();
  }
  if (permissionMode === 'plan') {
    return deny('External context memory writes are not allowed in plan mode.');
  }
  if (!ASK_PERMISSION_MODES.has(permissionMode)) {
    return deny(
      'External context memory write permission mode is unsupported.',
    );
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason:
        'Save this exact content to the bound Mem0 repository memory?\n' +
        renderMemoryContentForConfirmation(toolInput['content']),
    },
  };
}

// 【補足】stdin から入力を読み、判定結果を stdout に書く。読み込み失敗時は undefined として扱われ、
// runWriteConfirmation() が deny を返す（auto-recall.ts と違い、失敗時は「何もしない」ではなく拒否）。
export async function runWriteConfirmationCli(
  inputStream: HookInputStream = process.stdin,
  outputStream: HookOutputStream = process.stdout,
): Promise<void> {
  const input = await readHookInput(inputStream).catch(() => undefined);
  outputStream.write(JSON.stringify(runWriteConfirmation(input)));
}

function denyInvalid(): HookDecisionOutput {
  return deny('External context memory write confirmation request is invalid.');
}

function deny(reason: string): HookDecisionOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

// 【補足】stdin を 1 MiB まで読み JSON としてパースする。上限超過時はストリームを破棄して undefined。
async function readHookInput(
  inputStream: HookInputStream,
): Promise<unknown | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const source of inputStream) {
    const chunk = Buffer.from(source);
    total += chunk.byteLength;
    if (total > MAX_HOOK_INPUT_BYTES) {
      inputStream.destroy?.();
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】直接実行されたときだけ CLI 処理を走らせるための判定（auto-recall.ts と同じ仕組み）。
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
  try {
    await runWriteConfirmationCli();
  } catch {
    process.exitCode = 1;
  }
}

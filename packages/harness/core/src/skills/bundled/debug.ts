/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview `/debug` bundled skill — enables debug logging at runtime,
 * reads the tail of the debug log, and generates a diagnostic prompt to
 * help the model analyze errors and warnings.
 *
 * 日本語
 * `/debug` バンドルスキル。実行時にデバッグログを有効にし、デバッグログの末尾を読み、
 * モデルがエラーや警告を分析しやすくする診断用プロンプトを生成する。
 *
 * 【補足】このファイルの役割: ユーザーが /debug [問題の説明] と打つと、現在のセッションのデバッグログの
 * 場所・サイズ・末尾 20 行、設定ファイルの場所、調査手順をまとめたプロンプトを作り、モデルに渡す。
 * index.ts の initBundledSkills() から登録される。
 * 【注意: 実装との差異】このファイル内にはログを「有効にする」処理は無く、runLogger.getDebugLogPath() で
 * 既存のログパスを取得して読むだけである（有効化は runLogger 側で行われている可能性がある【推測】）。
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runLogger } from '../../utils/runLogger.js';
import { BRAND_CLI_NAME } from '../../config/brand.js';
import {
  CONFIG_DIR,
  getUserConfigDisplayPath,
} from '../../utils/paths.js';
import type { BundledSkillRegistrar } from './index.js';
import {
  READ_FILE_TOOL_NAME,
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
} from '../../tools/tool-names.js';

/** Number of trailing log lines to show in the diagnostic prompt. （診断プロンプトに載せるログ末尾の行数。） */
const DEFAULT_DEBUG_LINES_READ = 20;

/** Maximum bytes to read from the end of the log file. （ログファイル末尾から読む最大バイト数。） */
const TAIL_READ_BYTES = 64 * 1024;

/**
 * Read the last N lines from a file by reading up to TAIL_READ_BYTES
 * from the end and splitting by newlines.
 *
 * 日本語
 * ファイル末尾から最大 TAIL_READ_BYTES バイトを読み、改行で分割して最後の N 行を返す。
 * 【補足】巨大なログ全体を読み込まないための工夫。64KiB の範囲に N 行が収まらない場合は返る行数が減り、
 * 先頭行が途中から切れている可能性がある。
 */
async function readLogTail(
  logPath: string,
  lineCount: number,
): Promise<string> {
  const stats = await fs.stat(logPath);
  const readSize = Math.min(stats.size, TAIL_READ_BYTES);
  const startOffset = stats.size - readSize;
  const fh = await fs.open(logPath, 'r');
  try {
    const buffer = Buffer.alloc(readSize);
    const { bytesRead } = await fh.read(buffer, 0, readSize, startOffset);
    return buffer
  .toString('utf-8', 0, bytesRead)
  .split('\n')
  .slice(-lineCount)
  .join('\n');
  } finally {
    await fh.close();
  }
}

// 【補足】プロンプトの「Tips」節。CLI 名はブランド（BRAND_CLI_NAME）によって変わるため関数で生成する。
const getTips = () =>
  `If you need help with ${BRAND_CLI_NAME} features, settings, or capabilities, use an available
CLI guide agent (listed under the session's available agents) or consult the official documentation.`;

// 【補足】/debug 呼び出し時の本文生成（getBody）。args はユーザーが /debug の後ろに書いた問題の説明。
// ログが読めない（まだ存在しない等）場合も失敗にせず、その旨をプロンプトに書いて続行する。
async function buildDebugSkillBody(args?: string): Promise<string> {
  const debugLogPath = runLogger.getDebugLogPath();

  // Build log info section
  // ログ情報の節を組み立てる
  let logInfo: string;
  if (!debugLogPath) {
    logInfo = 'Debug logging could not be enabled — no log path available.';
  } else {
    try {
      const stats = await fs.stat(debugLogPath);
      const tail = await readLogTail(
        debugLogPath,
        DEFAULT_DEBUG_LINES_READ,
      );
      logInfo = `Log size: ${stats.size} bytes\n\n### Last ${DEFAULT_DEBUG_LINES_READ} lines\n\n\`\`\`\n${tail}\n\`\`\``;
    } catch {
      logInfo = 'No debug log exists yet — logging was just enabled.';
    }
  }

  const globalSettings = getUserConfigDisplayPath('settings.json');
  const projectSettings = path.join(CONFIG_DIR, 'settings.json');

  return `# Debug Skill

Help the user debug an issue they're encountering in this session.

## Session Debug Log

The debug log for the current session is at: \`${debugLogPath}\`

${logInfo}

For additional context, grep for [ERROR] and [WARN] lines across the full file.

## Issue Description

${args || 'The user did not describe a specific issue. Read the debug log and summarize any errors, warnings, or notable issues.'}

## Settings

Remember that settings are in:
* user - ${globalSettings}
* project - ${projectSettings}

## Tips

${getTips()}

## Instructions

1. Review the user's issue description
2. The last ${DEFAULT_DEBUG_LINES_READ} lines show the debug file format. Look for [ERROR] and [WARN] entries, stack traces, and failure patterns
3. Explain what you found in plain language
4. Suggest concrete fixes or next steps
`;
}

// 【補足】allowedTools で読み取り系ツール（ファイル読み取り・Grep・Glob）を許可し、ログ調査を
// 権限確認なしで行えるようにしている【推測】。disableModelInvocation: true なのでユーザーが明示的に呼んだときだけ動く。
export function registerDebugSkill(registrar: BundledSkillRegistrar): void {
  registrar.registerBundledSkill({
    name: 'debug',
    description:
      'Enable debug logging for this session and help diagnose issues.',
    allowedTools: [READ_FILE_TOOL_NAME, GREP_TOOL_NAME, GLOB_TOOL_NAME],
    argumentHint: '[issue description]',
    disableModelInvocation: true,
    userInvocable: true,
    location: 'bundled',
    body: '',
    getBody: buildDebugSkillBody,
  });
}

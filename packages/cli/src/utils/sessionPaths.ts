/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createDebugLogger,
  resolveOpenAILogDir,
  Storage,
} from '@qwen-code/qwen-code-core';
import type { CommandContext } from '../ui/commands/types.js';

// 【補足】このファイルの役割: `/status paths`（別名 `/about paths`）コマンドで、現在のセッションに関するファイルの場所
// （セッション ID、トランスクリプト、デバッグログ、プランファイル、OpenAI ログ）を収集・整形して表示する。
// 主な呼び出し元: packages/cli/src/ui/commands/aboutCommand.ts の paths サブコマンド。
// OPENAI_LOG_SCAN_LIMIT は、OpenAI ログディレクトリから中身を読んで照合するファイル数の上限（新しい順に 100 件）。
// ログが大量にあってもコマンドが遅くならないようにするため。
const debugLogger = createDebugLogger('SESSION_PATHS');
const OPENAI_LOG_SCAN_LIMIT = 100;

// 【補足】表示用データ構造: SessionPathInfo（全体）→ SessionPathSection（見出し付きのまとまり）→
// SessionPathEntry（「ラベル: 値」の 1 行）。
export interface SessionPathEntry {
  label: string;
  value: string;
}

export interface SessionPathSection {
  title: string;
  entries: SessionPathEntry[];
}

export interface SessionPathInfo {
  sections: SessionPathSection[];
}

// 【補足】CommandContext（スラッシュコマンド実行時に渡される文脈。設定やセッション統計を含む）から
// 各ファイルのパスを集める。
// - セッション ID は config → セッション統計 → 'unknown' の順に決める（`||` は空文字も偽として次に進む）
// - デバッグログは debug モード時のみ、プランファイルは実際に存在する場合のみ表示する
// - OpenAI ログ（API リクエスト/レスポンスの記録）が有効な場合、このセッションの最新ログファイルを探す
// `...(cond ? [x] : [])` は条件付きで配列要素を追加するためのスプレッド構文の定番パターン。
export async function collectSessionPathInfo(
  context: CommandContext,
): Promise<SessionPathInfo> {
  const config = context.services.config;
  const sessionId =
    config?.getSessionId() || context.session.stats.sessionId || 'unknown';
  const contentGeneratorConfig = config?.getContentGeneratorConfig();
  const workingDir = config?.getWorkingDir() || process.cwd();
  const openAILogDir = resolveOpenAILogDir(
    contentGeneratorConfig?.openAILoggingDir,
    workingDir,
  );
  const openAILoggingEnabled =
    contentGeneratorConfig?.enableOpenAILogging === true;
  const latestOpenAILog =
    openAILoggingEnabled && sessionId !== 'unknown'
      ? await findLatestOpenAILogForSession(openAILogDir, sessionId)
      : undefined;
  const transcriptPath = config?.getTranscriptPath() || '';
  const debugLogPath =
    config?.getDebugMode() && sessionId !== 'unknown'
      ? Storage.getDebugLogPath(sessionId)
      : '';
  const planFilePath =
    config?.getPlanFilePath() ||
    (sessionId === 'unknown' ? '' : Storage.getPlanFilePath(sessionId));
  const planFileExists = planFilePath ? await pathExists(planFilePath) : false;

  const sections: SessionPathSection[] = [
    {
      title: 'Session files',
      entries: [
        { label: 'Session ID', value: sessionId },
        ...(transcriptPath
          ? [{ label: 'Transcript', value: transcriptPath }]
          : []),
        ...(debugLogPath ? [{ label: 'Debug log', value: debugLogPath }] : []),
        ...(planFileExists
          ? [{ label: 'Plan file', value: planFilePath }]
          : []),
      ],
    },
  ];

  if (openAILoggingEnabled) {
    sections.push({
      title: 'OpenAI logs',
      entries: [
        { label: 'Directory', value: openAILogDir },
        { label: 'Latest for session', value: latestOpenAILog ?? 'none yet' },
      ],
    });
  }

  return {
    sections,
  };
}

// 【補足】セクションごとに「タイトル:」と「  ラベル: 値」を並べたテキストにする（セクション間は空行）。
export function formatSessionPathInfo(info: SessionPathInfo): string {
  const lines: string[] = [];
  for (const [index, section] of info.sections.entries()) {
    if (index > 0) {
      lines.push('');
    }
    lines.push(`${section.title}:`);
    for (const entry of section.entries) {
      lines.push(`  ${entry.label}: ${entry.value}`);
    }
  }
  return lines.join('\n');
}

// 【補足】ログディレクトリの openai-*.json を新しい順に読み、context.sessionId（または promptId）が
// このセッションと一致する最初のファイルを返す。壊れた JSON（SyntaxError）や途中で消えたファイル（ENOENT）は
// 黙って飛ばし、それ以外のエラーはデバッグログに警告を出して次へ進む。
async function findLatestOpenAILogForSession(
  logDir: string,
  sessionId: string,
): Promise<string | undefined> {
  const files = await listLogFiles(logDir, (name) =>
    /^openai-.*\.json$/.test(name),
  );
  for (const file of files) {
    try {
      const raw = await fs.readFile(file, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (hasContextSessionId(parsed, sessionId)) {
        return file;
      }
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        continue;
      }
      debugLogger.warn('Error reading OpenAI log file', file, error);
    }
  }
  return undefined;
}

// 【補足】ディレクトリ直下のファイルのうち predicate に合うものを、名前の降順（ファイル名が
// `openai-<時刻>-<ID>.json` 形式のため実質的に新しい順。packages/core/src/utils/openaiLogger.ts 参照）で最大 OPENAI_LOG_SCAN_LIMIT 件返す。ディレクトリが無ければ空配列。
async function listLogFiles(
  dir: string,
  predicate: (name: string) => boolean,
): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !predicate(entry.name)) {
        continue;
      }
      insertRecentFile(files, path.join(dir, entry.name));
    }
    return files;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn('Unable to list OpenAI log directory', dir, error);
    }
    return [];
  }
}

// 【補足】降順に並んだ files に file を挿入し、上限件数を超えた末尾（最も古いもの）を捨てる。
// 全件をソートせずに「上位 N 件」だけを保持するための挿入ソート。
function insertRecentFile(files: string[], file: string): void {
  const insertAt = files.findIndex((existing) => file > existing);
  if (insertAt === -1) {
    if (files.length < OPENAI_LOG_SCAN_LIMIT) {
      files.push(file);
    }
    return;
  }

  files.splice(insertAt, 0, file);
  if (files.length > OPENAI_LOG_SCAN_LIMIT) {
    files.pop();
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// 【補足】JSON を unknown として受け取り、typeof で段階的に型を絞り込んで（型ガード）から
// context.sessionId / context.promptId を比較する。外部ファイル由来のデータを安全に扱うための書き方。
function hasContextSessionId(value: unknown, sessionId: string): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const context = (value as { context?: unknown }).context;
  if (!context || typeof context !== 'object') {
    return false;
  }
  const ctx = context as { sessionId?: unknown; promptId?: unknown };
  return ctx.sessionId === sessionId || ctx.promptId === sessionId;
}

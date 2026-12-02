/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換 API へのリクエスト／レスポンス（またはエラー）を 1 件ずつ
// JSON ファイルとしてディスクに書き出すデバッグ用ロガー。設定 enableOpenAILogging が有効なとき、
// packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts が new OpenAILogger(...) して使う。
// 出力先の既定は `<cwd>/logs/openai/`、ファイル名は `openai-<時刻>-<短いID>[-<接尾辞>].json`。
// 【注意】リクエスト本文（プロンプトやファイル内容）がそのまま記録されるため、機密情報がディスクに残りうる。

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import * as os from 'os';
import { createDebugLogger } from './debugLogger.js';
import { isInternalPromptId } from './internalPromptIds.js';
import { getRateLimitErrorDetails } from './rateLimit.js';

const debugLogger = createDebugLogger('OPENAI_LOGGER');
// 【補足】メインセッションの promptId は `${sessionId}########${連番}` の形式
// （packages/core/src/services/chatRecordingService.ts 等で生成）。この区切りで sessionId を取り出す。
const MAIN_SESSION_PROMPT_ID_DELIMITER = '########';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// 【補足】ログに付与する文脈情報（どのプロンプト・どのセッションの通信か）。
export interface OpenAILogContext {
  promptId?: string;
  sessionId?: string;
}

// 【補足】ログ出力ディレクトリを決める。
//   未指定 → `<cwd>/logs/openai`
//   `~` / `~/...` → ホームディレクトリ基準に展開（Node は `~` を自動展開しないため手動で行う）
//   相対パス → cwd 基準で絶対化 / 絶対パス → そのまま（正規化のみ）
export function resolveOpenAILogDir(
  customLogDir?: string,
  cwd?: string,
): string {
  const baseCwd = cwd || process.cwd();
  if (!customLogDir) {
    return path.join(baseCwd, 'logs', 'openai');
  }

  let resolvedPath = customLogDir;
  if (customLogDir === '~' || customLogDir.startsWith('~/')) {
    resolvedPath = path.join(os.homedir(), customLogDir.slice(1));
  } else if (!path.isAbsolute(customLogDir)) {
    resolvedPath = path.resolve(baseCwd, customLogDir);
  }
  return path.normalize(resolvedPath);
}

// 【補足】ファイル名に使えるよう、英数字・`.`・`_`・`-` 以外を `-` に置換し、前後の `-` を削る。
// パス区切り文字などを除去することで、promptId 由来の値によるパストラバーサルも防ぐ。
function sanitizeDiagnosticSuffix(
  suffix: string | undefined,
): string | undefined {
  if (!suffix) return undefined;
  const sanitized = suffix
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized || undefined;
}

// 【補足】サブエージェントの promptId（`<親ID>#<サブエージェントID>#<ターン番号>` の 3 要素形式）から
// `subagent-<ID>` という接尾辞を作る。形式が合わなければ undefined。
function extractSubagentSuffix(promptId: string): string | undefined {
  const parts = promptId.split('#');
  if (parts.length !== 3) return undefined;

  const [, subagentId, turn] = parts;
  if (!subagentId || !turn || !/^\d+$/.test(turn)) {
    return undefined;
  }

  return `subagent-${subagentId}`;
}

// 【補足】ファイル名の接尾辞を決める。内部用プロンプト ID（プロンプト提案・フォーククエリ・サイドクエリ等の補助呼び出し）は
// ID そのものを、サブエージェントは `subagent-<ID>` を使う。通常のメイン会話は接尾辞なし。
function promptIdSuffixForFilename(
  promptId: string | undefined,
): string | undefined {
  if (!promptId) return undefined;
  if (isInternalPromptId(promptId)) {
    return sanitizeDiagnosticSuffix(promptId);
  }
  return sanitizeDiagnosticSuffix(extractSubagentSuffix(promptId));
}

// 【補足】promptId から sessionId を推定する。判定順:
//   1. `########` 区切りがあればその前（メインセッション）
//   2. promptId 全体が UUID ならそれ自体
//   3. `#` 区切りで 3 要素以上なら先頭要素（サブエージェント形式）
//   4. いずれでもなければ undefined
function sessionIdFromPromptId(
  promptId: string | undefined,
): string | undefined {
  if (!promptId) return undefined;

  const mainSessionDelimiterIndex = promptId.indexOf(
    MAIN_SESSION_PROMPT_ID_DELIMITER,
  );
  if (mainSessionDelimiterIndex > 0) {
    return promptId.slice(0, mainSessionDelimiterIndex);
  }

  if (UUID_PATTERN.test(promptId)) {
    return promptId;
  }

  const parts = promptId.split('#');
  if (parts.length >= 3 && parts[0]) {
    return parts[0];
  }

  return undefined;
}

// 【補足】ログの context 欄を作る。promptId も sessionId も無ければ null。
function contextForPromptId(
  promptId: string | undefined,
): OpenAILogContext | null {
  const trimmedPromptId = promptId?.trim();
  const sessionId = sessionIdFromPromptId(trimmedPromptId);

  if (!trimmedPromptId && !sessionId) {
    return null;
  }

  return {
    ...(trimmedPromptId ? { promptId: trimmedPromptId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

// 【補足】エラーオブジェクトからプロバイダーのリクエスト ID を取り出す。SDK やプロバイダーごとに
// プロパティ名が異なる（requestID / request_id / requestId / response_id）ため順に試し、
// 最後にレート制限エラーの詳細からも探す。問い合わせ時の追跡に使う。
function getErrorRequestId(error: Error): string | undefined {
  const source = error as {
    requestID?: unknown;
    request_id?: unknown;
    requestId?: unknown;
    response_id?: unknown;
  };
  return (
    getString(source.requestID) ??
    getString(source.request_id) ??
    getString(source.requestId) ??
    getString(source.response_id) ??
    getRateLimitErrorDetails(error).requestId
  );
}

// 【補足】Error は JSON.stringify するとプロパティが列挙されず `{}` になるため、必要な項目を明示的に取り出す。
function serializeError(error: Error): {
  message: string;
  stack?: string;
  requestId?: string;
} {
  const requestId = getErrorRequestId(error);
  return {
    message: error.message,
    stack: error.stack,
    ...(requestId ? { requestId } : {}),
  };
}

/**
 * Logger specifically for OpenAI API requests and responses
 *
 * 日本語
 * OpenAI API のリクエストとレスポンス専用のロガー。
 */
export class OpenAILogger {
  private logDir: string;
  private initialized: boolean = false;

  /**
   * Creates a new OpenAI logger
   * @param customLogDir Optional custom log directory path (supports relative paths, absolute paths, and ~ expansion)
   * @param cwd Optional working directory for resolving relative paths. Defaults to process.cwd().
   *            In ACP mode, process.cwd() may be '/' (filesystem root), so callers should
   *            pass the project working directory from Config.getWorkingDir().
   *
   * 日本語
   * 新しい OpenAI ロガーを作る。
   * customLogDir: 任意のログディレクトリ（相対パス・絶対パス・~ 展開に対応）。
   * cwd: 相対パス解決に使う作業ディレクトリ。既定は process.cwd()。ACP モードでは process.cwd() が
   *      '/'（ファイルシステムのルート）のことがあるので、呼び出し側は Config.getWorkingDir() の
   *      プロジェクト作業ディレクトリを渡すべき。
   */
  constructor(customLogDir?: string, cwd?: string) {
    this.logDir = resolveOpenAILogDir(customLogDir, cwd);
  }

  /**
   * Initialize the logger by creating the log directory if it doesn't exist
   *
   * 日本語
   * ログディレクトリが無ければ作成してロガーを初期化する。
   * 【補足】初回の書き込み時に遅延実行される。成功後は initialized フラグで再実行しない。
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      await fs.mkdir(this.logDir, { recursive: true });
      this.initialized = true;
    } catch (error) {
      debugLogger.error('Failed to initialize OpenAI logger:', error);
      throw new Error(`Failed to initialize OpenAI logger: ${error}`);
    }
  }

  /**
   * Logs an OpenAI API request and its response
   * @param request The request sent to OpenAI
   * @param response The response received from OpenAI
   * @param error Optional error if the request failed
   * @param promptId Optional prompt id; internal and subagent prompt ids are
   *                 appended to the filename after timestamp and id.
   * @returns The file path where the log was written
   *
   * 日本語
   * OpenAI API のリクエストとそのレスポンスを記録する。
   * request: OpenAI に送ったリクエスト / response: OpenAI から受け取ったレスポンス
   * error: リクエストが失敗した場合のエラー（任意）
   * promptId: 任意のプロンプト ID。内部用・サブエージェントのプロンプト ID は、
   *           ファイル名のタイムスタンプと ID の後ろに付加される。
   * 戻り値: ログを書き込んだファイルのパス
   * 【補足】ファイル名のタイムスタンプは `:` を `-` に置換している（Windows ではファイル名に `:` を使えないため）。
   * 短い UUID を付けて同一ミリ秒内の衝突を避ける。書き込み失敗時は例外を投げる。
   */
  async logInteraction(
    request: unknown,
    response?: unknown,
    error?: Error,
    promptId?: string,
  ): Promise<string> {
    if (!this.initialized) {
      await this.initialize();
    }

    const timestamp = new Date().toISOString().replace(/:/g, '-');
    const id = uuidv4().slice(0, 8);
    const promptIdSuffix = promptIdSuffixForFilename(promptId);
    const filename = promptIdSuffix
      ? `openai-${timestamp}-${id}-${promptIdSuffix}.json`
      : `openai-${timestamp}-${id}.json`;
    const filePath = path.join(this.logDir, filename);

    const logData = {
      timestamp: new Date().toISOString(),
      request,
      response: response || null,
      error: error ? serializeError(error) : null,
      context: contextForPromptId(promptId),
      system: {
        hostname: os.hostname(),
        platform: os.platform(),
        release: os.release(),
        nodeVersion: process.version,
      },
    };

    try {
      await fs.writeFile(filePath, JSON.stringify(logData, null, 2), 'utf-8');
      return filePath;
    } catch (writeError) {
      debugLogger.error('Failed to write OpenAI log file:', writeError);
      throw new Error(`Failed to write OpenAI log file: ${writeError}`);
    }
  }

  /**
   * Get all logged interactions
   * @param limit Optional limit on the number of log files to return (sorted by most recent first)
   * @returns Array of log file paths
   *
   * 日本語
   * 記録済みのすべてのやり取り（ログファイル）を取得する。
   * limit: 返すログファイル数の上限（任意。新しい順に並ぶ）
   * 戻り値: ログファイルパスの配列
   * 【補足】ファイル名が ISO 時刻で始まるため、文字列ソートの逆順がそのまま新しい順になる。
   * 読み取り失敗時は例外にせず空配列を返す。
   */
  async getLogFiles(limit?: number): Promise<string[]> {
    if (!this.initialized) {
      await this.initialize();
    }

    try {
      const files = await fs.readdir(this.logDir);
      const logFiles = files
        .filter((file) => file.startsWith('openai-') && file.endsWith('.json'))
        .map((file) => path.join(this.logDir, file))
        .sort()
        .reverse();

      return limit === undefined ? logFiles : logFiles.slice(0, limit);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      debugLogger.error('Failed to read OpenAI log directory:', error);
      return [];
    }
  }

  /**
   * Read a specific log file
   * @param filePath The path to the log file
   * @returns The log file content
   *
   * 日本語
   * 指定したログファイルを読む。filePath: ログファイルのパス。戻り値: JSON パースしたログ内容。
   */
  async readLogFile(filePath: string): Promise<unknown> {
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return JSON.parse(content);
    } catch (error) {
      debugLogger.error(`Failed to read log file ${filePath}:`, error);
      throw new Error(`Failed to read log file: ${error}`);
    }
  }
}

// Create a singleton instance for easy import
// 手軽に import できるようシングルトンのインスタンスを作っておく
// 【補足】このインスタンスは既定ディレクトリ（process.cwd() 基準）を使う。本番の経路
// （loggingContentGenerator.ts）は設定に応じて個別にインスタンスを生成している。
export const openaiLogger = new OpenAILogger();

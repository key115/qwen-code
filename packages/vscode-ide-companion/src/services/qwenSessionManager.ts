/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../utils/logger.js';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { getProjectHash } from '@qwen-code/qwen-code-core';
import { getRuntimeBaseDir } from '../utils/paths.js';
import type { QwenSession } from './qwenSessionReader.js';

/**
 * Qwen Session Manager
 *
 * This service provides direct filesystem access to load sessions.
 *
 * Note: Sessions are auto-saved by the CLI's ChatRecordingService.
 * This class is primarily used as a fallback mechanism for loading sessions
 * when ACP methods are unavailable or fail.
 *
 * 日本語
 * Qwen セッションマネージャー。
 * このサービスは、セッションを読み込むためにファイルシステムへ直接アクセスする手段を提供する。
 *
 * 注意: セッションは CLI の ChatRecordingService が自動保存する。
 * このクラスは主に、ACP のメソッドが使えない・失敗したときに、セッションを読み込むための
 * 代替手段（フォールバック）として使われる。
 *
 * 【補足】保存場所は `<ランタイムディレクトリ（既定は ~/.qwen）>/tmp/<プロジェクトのハッシュ>/chats/session-<ID>.json`。
 * 同じプロジェクト（作業ディレクトリ）なら同じハッシュになるので、プロジェクトごとに履歴が分かれる。
 * 主な利用元: qwenAgentManager.ts（QwenAgentManager のコンストラクタで生成し、loadSession を呼ぶ）。
 * 同様にディスク上のセッションを読む qwenSessionReader.ts もある。
 * fs の同期 API（existsSync / readFileSync）を使っているため、呼んでいる間は拡張ホストのイベントループが止まる点に注意。
 */
export class QwenSessionManager {
  /**
   * Get the session directory for a project with backward compatibility
   *
   * 日本語
   * プロジェクトのセッション保存ディレクトリを取得する（後方互換性あり）。
   * 【補足】プロジェクトのパスをハッシュ化（getProjectHash）してディレクトリ名にする。
   * QWEN_RUNTIME_DIR 環境変数があればそれが基準ディレクトリになる（utils/paths.ts の getRuntimeBaseDir）。
   * 【注意: 実装との差異】「後方互換性あり」とあるが、この関数自体は 1 つのパスを組み立てるだけで、
   * 旧パスへのフォールバックなどの互換処理はしていない。
   */
  private getSessionDir(workingDir: string): string {
    const projectHash = getProjectHash(workingDir);
    const sessionDir = path.join(
      getRuntimeBaseDir(),
      'tmp',
      projectHash,
      'chats',
    );
    return sessionDir;
  }

  /**
   * Generate a new session ID
   *
   * 日本語
   * 新しいセッション ID（UUID）を生成する。
   * 【補足】現状、このファイル内外のどこからも呼ばれていない（未使用の private メソッド）。
   */
  private generateSessionId(): string {
    return crypto.randomUUID();
  }

  /**
   * Load a saved session by ID
   *
   * 日本語
   * 保存済みのセッションを ID を指定して読み込む。
   * 【補足】ファイルがない場合だけでなく、JSON の解析に失敗した場合も例外を投げずに null を返す。
   * `JSON.parse(...) as QwenSession` は型アサーションで、実行時に中身の形は検証されない。
   *
   * @param sessionId - ID of the session to load （読み込むセッションの ID）
   * @param workingDir - Current working directory （現在の作業ディレクトリ。保存先の特定に使う）
   * @returns Loaded session or null if not found （読み込んだセッション。見つからなければ null）
   */
  async loadSession(
    sessionId: string,
    workingDir: string,
  ): Promise<QwenSession | null> {
    try {
      const sessionDir = this.getSessionDir(workingDir);
      const filename = `session-${sessionId}.json`;
      const filePath = path.join(sessionDir, filename);

      if (!fs.existsSync(filePath)) {
        logger.log(`[QwenSessionManager] Session file not found: ${filePath}`);
        return null;
      }

      const content = fs.readFileSync(filePath, 'utf-8');
      const session = JSON.parse(content) as QwenSession;

      logger.log(`[QwenSessionManager] Session loaded: ${filePath}`);
      return session;
    } catch (error) {
      logger.error('[QwenSessionManager] Failed to load session:', error);
      return null;
    }
  }

  /**
   * List all saved sessions
   *
   * 日本語
   * 保存済みのセッションをすべて一覧する。
   * 【補足】`session-*.json` に一致するファイルを全部読み込み、壊れたファイルはログを出して飛ばす。
   * 結果は最終更新日時（lastUpdated）の新しい順に並べる。
   *
   * @param workingDir - Current working directory （現在の作業ディレクトリ）
   * @returns Array of session objects （セッションオブジェクトの配列）
   */
  async listSessions(workingDir: string): Promise<QwenSession[]> {
    try {
      const sessionDir = this.getSessionDir(workingDir);

      if (!fs.existsSync(sessionDir)) {
        return [];
      }

      const files = fs
        .readdirSync(sessionDir)
        .filter(
          (file) => file.startsWith('session-') && file.endsWith('.json'),
        );

      const sessions: QwenSession[] = [];
      for (const file of files) {
        try {
          const filePath = path.join(sessionDir, file);
          const content = fs.readFileSync(filePath, 'utf-8');
          const session = JSON.parse(content) as QwenSession;
          sessions.push(session);
        } catch (error) {
          logger.error(
            `[QwenSessionManager] Failed to read session file ${file}:`,
            error,
          );
        }
      }

      // Sort by last updated time (newest first)
      // 最終更新日時で並べ替える（新しいものが先頭）
      sessions.sort(
        (a, b) =>
          new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime(),
      );

      return sessions;
    } catch (error) {
      logger.error('[QwenSessionManager] Failed to list sessions:', error);
      return [];
    }
  }

  /**
   * Delete a saved session
   *
   * 日本語
   * 保存済みのセッションを削除する。
   *
   * @param sessionId - ID of the session to delete （削除するセッションの ID）
   * @param workingDir - Current working directory （現在の作業ディレクトリ）
   * @returns True if deleted successfully, false otherwise （削除できたら true。ファイルがない・失敗したら false）
   */
  async deleteSession(sessionId: string, workingDir: string): Promise<boolean> {
    try {
      const sessionDir = this.getSessionDir(workingDir);
      const filename = `session-${sessionId}.json`;
      const filePath = path.join(sessionDir, filename);

      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        logger.log(`[QwenSessionManager] Session deleted: ${filePath}`);
        return true;
      }

      return false;
    } catch (error) {
      logger.error('[QwenSessionManager] Failed to delete session:', error);
      return false;
    }
  }
}

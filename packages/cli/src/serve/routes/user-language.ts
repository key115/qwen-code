/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: UI の表示言語を切り替える 2 つの REST ルートを登録する。
// - POST /workspaces/:workspace/language: 特定ワークスペースの設定（workspace スコープ）に言語を保存し、
//   そのワークスペースのランタイムだけに反映する（selected-runtime スコープ）。
// - POST /language: ユーザー全体の設定（~/.qwen/settings.json）に保存し、信頼済みの全ランタイムへ
//   一斉に反映する（process-global スコープ）。任意で LLM の出力言語（output-language.md）も同期する。
// どちらも反映後に 'language_changed' ワークスペースイベントを publish し、接続中のクライアント（Web Shell 等）の
// 表示を更新させる。originatorClientId は「変更した本人」のクライアントを識別するためのもので、
// クライアント側で自分の変更の二重適用を避けるのに使われる【推測】。
// 登録元: packages/cli/src/serve/server.ts の registerUserLanguageRoutes(app, {...})。
// 各ランタイム側の処理は packages/acp-bridge の bridge.setUserLanguage()（bridgeTypes.ts に仕様の説明あり）。

import type { Application, Request, RequestHandler, Response } from 'express';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { getCurrentLanguage, setLanguageAsync } from '../../i18n/index.js';
import {
  resolveOutputLanguageOrPreserveAuto,
  updateOutputLanguageFile,
} from '../../i18n/languageUtils.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';

export interface UserLanguageRouteDeps {
  /**
   * Primary workspace cwd. User-scope persistence is workspace-independent;
   * the value is only the `persistSetting` settings-lock key, matching how
   * the primary `/workspace/settings` route locks user-scope writes.
   *
   * 日本語
   * プライマリワークスペースの cwd。ユーザースコープの保存はワークスペースに依存しないが、この値は
   * `persistSetting` の設定ロックのキーとしてのみ使われる。プライマリの `/workspace/settings` ルートが
   * ユーザースコープの書き込みをロックする方法と一致させている。
   */
  boundWorkspace: string;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  languageCodes: readonly string[];
  // 【補足】設定ファイルへ 1 キーを保存する関数（server.ts 側で実装。ロックと世代チェック付き）。
  persistSetting: (
    workspace: string,
    scope: SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
  ) => Promise<unknown>;
  workspaceRegistry: WorkspaceRegistry;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
}

/**
 * `POST /language` — sessionless user-level language sync (upstream issue
 * #10234) for hosts that need to switch language before any session exists.
 *
 * Ownership classification: process-global. The route mutates user-global
 * state (`~/.qwen/settings.json`, the global `output-language.md`, every
 * runtime's process i18n and sessions), so it takes neither a workspace
 * selector nor a session id.
 *
 * Differences from the session-scoped `POST /session/:id/language`:
 * - project-bound output-language files are NOT rewritten — a session with
 *   its own registered path keeps its project override;
 * - zero sessions / zero live runtime channels is a success, not an error.
 *
 * 日本語
 * `POST /language` — セッションが存在する前に言語を切り替える必要があるホスト向けの、セッション不要な
 * ユーザーレベルの言語同期（upstream issue #10234）。
 *
 * 所有権の分類: process-global。このルートはユーザー全体の状態（`~/.qwen/settings.json`、グローバルな
 * `output-language.md`、すべてのランタイムのプロセス i18n とセッション）を変更するため、ワークスペースの
 * セレクタもセッション ID も取らない。
 *
 * セッション単位の `POST /session/:id/language` との違い:
 * - プロジェクトに紐づく出力言語ファイルは書き換えない。独自に登録されたパスを持つセッションは
 *   プロジェクトでの上書き設定を維持する。
 * - セッションが 0 件、稼働中のランタイムチャネルが 0 本でも、エラーではなく成功とする。
 *
 * 【補足】この関数は上記に加えて `POST /workspaces/:workspace/language`（ワークスペース単位）も登録する。
 */
export function registerUserLanguageRoutes(
  app: Application,
  deps: UserLanguageRouteDeps,
): void {
  // Selected-runtime scoped; cold runtimes read the persisted locale at startup.
  // 選択されたランタイムのスコープ。起動していない（cold）ランタイムは起動時に保存済みのロケールを読む。
  // 【補足】処理の流れ: 信頼済みランタイムの解決 → 入力検証（このルートでは出力言語の同期は不可）→
  // workspace スコープで保存 → 設定を再読み込みして実効値を求める（ユーザー設定等との合成後の値）→
  // ランタイムへ反映 → イベント publish。各段階の前後で generationGuard を確認し、
  // ワークスペースの世代が閉じられたら中断する（sendGenerationClosedError で専用応答）。
  app.post(
    '/workspaces/:workspace/language',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      const body = deps.safeBody(req);
      const language = body['language'];
      if (
        typeof language !== 'string' ||
        !deps.languageCodes.includes(language)
      ) {
        res.status(400).json({
          error:
            '`language` is required and must be one of: ' +
            deps.languageCodes.join(', '),
          code: 'invalid_language',
          allowed: deps.languageCodes,
        });
        return;
      }
      if (
        body['syncOutputLanguage'] !== undefined &&
        body['syncOutputLanguage'] !== false
      ) {
        res.status(400).json({
          error:
            '`syncOutputLanguage` must be false when provided on this route',
          code: 'invalid_sync_flag',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const assertGenerationOpen = () => runtime.generationGuard?.assertOpen();
      try {
        assertGenerationOpen();
        await deps.persistSetting(
          runtime.workspaceCwd,
          SettingScope.Workspace,
          'general.language',
          language,
          assertGenerationOpen,
        );
        assertGenerationOpen();
        let effective: string;
        try {
          const configuredLanguage = loadSettings(runtime.workspaceCwd, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
          }).merged.general?.language;
          effective =
            typeof configuredLanguage === 'string'
              ? configuredLanguage
              : language;
        } catch (error) {
          assertGenerationOpen();
          writeStderrLine(
            `qwen serve: workspace language saved but settings reload failed for ${runtime.workspaceCwd}: ${String(error)}`,
          );
          res.status(200).json({
            language,
            outputLanguage: null,
            refresh: { runtimes: 0, sessions: 0, failed: 1 },
          });
          return;
        }
        let failed = 0;
        let refreshedRuntimes = 0;
        let sessions = 0;
        try {
          const result = await runtime.bridge.setUserLanguage({
            language: effective,
            syncOutputLanguage: false,
            scope: 'workspace',
          });
          refreshedRuntimes = 1;
          sessions = result.sessions;
          failed = result.failed;
        } catch (error) {
          // 【補足】SessionNotFoundError は「稼働中の ACP チャネルが無い」ことを示し、反映対象が無いだけなので
          // 失敗に数えない（次回チャネル起動時に保存済み設定が読まれる）。
          if (!(error instanceof SessionNotFoundError)) {
            failed = 1;
            writeStderrLine(
              `qwen serve: workspace language sync failed: ${String(error)}`,
            );
          }
        }
        assertGenerationOpen();
        try {
          runtime.bridge.publishWorkspaceEvent({
            type: 'language_changed',
            data: { language: effective, outputLanguage: null },
            ...(clientId ? { originatorClientId: clientId } : {}),
          });
        } catch (error) {
          writeStderrLine(
            `qwen serve: workspace language event publish failed: ${String(error)}`,
          );
        }
        res.status(200).json({
          language: effective,
          outputLanguage: null,
          refresh: { runtimes: refreshedRuntimes, sessions, failed },
        });
      } catch (error) {
        if (sendGenerationClosedError(res, error)) return;
        writeStderrLine(
          `qwen serve: workspace language persist error for ${runtime.workspaceCwd}: ${String(error)}`,
        );
        res.status(500).json({
          code: 'persist_error',
          error: 'Failed to change workspace UI language',
        });
      }
    },
  );
  app.post('/language', deps.mutate(), async (req, res) => {
    const body = deps.safeBody(req);
    const language = body['language'];
    const syncOutputLanguage = body['syncOutputLanguage'];

    if (
      typeof language !== 'string' ||
      !deps.languageCodes.includes(language)
    ) {
      res.status(400).json({
        error:
          '`language` is required and must be one of: ' +
          deps.languageCodes.join(', '),
        code: 'invalid_language',
        allowed: deps.languageCodes,
      });
      return;
    }
    if (
      syncOutputLanguage !== undefined &&
      typeof syncOutputLanguage !== 'boolean'
    ) {
      res.status(400).json({
        error: '`syncOutputLanguage` must be a boolean when provided',
        code: 'invalid_sync_flag',
      });
      return;
    }
    const clientId = deps.parseAndValidateClientId(req, res);
    if (clientId === null) return;

    // Persist in the daemon process — the single writer for user-scope
    // state, so the runtime fan-out below cannot race sibling runtimes on
    // the shared settings file. Each step fails before later side effects.
    // デーモンプロセス内で保存する。デーモンはユーザースコープ状態の唯一の書き手なので、下のランタイムへの
    // 一斉反映（fan-out）が、共有の設定ファイルをめぐって兄弟ランタイムと競合することはない。
    // 各ステップは、後続の副作用より前に失敗する（途中で失敗したら以降は実行しない）。
    let outputLanguage: string | null = null;
    try {
      await deps.persistSetting(
        deps.boundWorkspace,
        SettingScope.User,
        'general.language',
        language,
      );
      if (syncOutputLanguage === true) {
        const settingValue = resolveOutputLanguageOrPreserveAuto(language);
        updateOutputLanguageFile(settingValue);
        await deps.persistSetting(
          deps.boundWorkspace,
          SettingScope.User,
          'general.outputLanguage',
          settingValue,
        );
        outputLanguage = settingValue;
      }
    } catch (err) {
      writeStderrLine(
        `qwen serve: POST /language persist error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to persist language settings',
        code: 'persist_error',
      });
      return;
    }

    // The daemon's own i18n drives server-generated strings; runtimes
    // switch theirs during the fan-out. Best-effort either way.
    // デーモン自身の i18n はサーバーが生成する文字列に使われる。ランタイムは fan-out の中でそれぞれ自分の
    // 言語を切り替える。どちらもベストエフォート。
    try {
      await setLanguageAsync(language);
    } catch (err) {
      writeStderrLine(
        `qwen serve: POST /language daemon i18n switch failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const resolvedLanguage = getCurrentLanguage();

    // Refresh trusted runtimes. A runtime without a live ACP channel is
    // skipped rather than failed: it has no sessions to refresh and reads
    // the persisted files when its channel next spawns.
    // 信頼済みランタイムを更新する。稼働中の ACP チャネルを持たないランタイムは失敗ではなくスキップ扱い:
    // 更新すべきセッションが無く、次にチャネルが起動したときに保存済みファイルを読むため。
    // 【補足】Promise.allSettled() は全ランタイムへの反映を並行に実行し、一部が失敗しても全件の結果
    // （fulfilled / rejected）を待って返す（Promise.all と違い最初の失敗で打ち切らない）。
    const sync = syncOutputLanguage === true;
    const runtimes = deps.workspaceRegistry.list().filter((r) => r.trusted);
    const results = await Promise.allSettled(
      runtimes.map((runtime) =>
        runtime.bridge.setUserLanguage({
          language,
          syncOutputLanguage: sync,
        }),
      ),
    );
    let refreshedRuntimes = 0;
    let sessions = 0;
    let failed = 0;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        refreshedRuntimes += 1;
        sessions += result.value.sessions;
        failed += result.value.failed;
        return;
      }
      if (result.reason instanceof SessionNotFoundError) return;
      failed += 1;
      writeStderrLine(
        `qwen serve: POST /language fan-out failed for workspace ${runtimes[index]?.workspaceCwd}: ${
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason)
        }`,
      );
    });

    // 【補足】イベントは信頼済みかどうかに関係なく全ワークスペースへ通知する（UI 表示の更新のため）。
    for (const runtime of deps.workspaceRegistry.list()) {
      try {
        runtime.bridge.publishWorkspaceEvent({
          type: 'language_changed',
          data: { language: resolvedLanguage, outputLanguage, userLevel: true },
          ...(clientId ? { originatorClientId: clientId } : {}),
        });
      } catch (err) {
        writeStderrLine(
          `qwen serve: POST /language event publish failed for workspace ${runtime.workspaceCwd}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    res.status(200).json({
      language: resolvedLanguage,
      outputLanguage,
      refresh: { runtimes: refreshedRuntimes, sessions, failed },
    });
  });
}

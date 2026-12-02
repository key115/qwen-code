/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のブランド情報（製品名・ロゴ）を返す GET /brand ルートを登録する。
// - ユーザーグローバル設定だけから services/web-shell-brand.ts の resolveWebShellBrand() で解決する。
// - 登録元: packages/cli/src/serve/server.ts の registerBrandRoutes() 呼び出し。
import type { Application } from 'express';
import { loadSettings } from '../../config/settings.js';
import { resolveWebShellBrand } from '../../services/web-shell-brand.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】ルートの依存（DI）。server.ts から主ワークスペースのパスが渡される。
export interface BrandRouteDeps {
  /**
   * Primary workspace cwd, used only to locate settings files. The response
   * never reflects workspace-scoped settings: `skipWorkspaceSettings` keeps
   * that layer off disk entirely, so a repository's `.qwen/settings.json`
   * cannot rebrand the shell for whoever opens it.
   *
   * 日本語
   * 主ワークスペースの cwd。設定ファイルの場所を特定するためだけに使う。レスポンスにワークスペース単位の
   * 設定が反映されることはない: `skipWorkspaceSettings` によりその層はディスクから一切読まれないので、
   * リポジトリの `.qwen/settings.json` が、それを開いた人のシェルのブランドを書き換えることはできない。
   */
  boundWorkspace: string;
}

/**
 * `GET /brand` — the Web Shell's product name and logo.
 *
 * Ownership classification: process-global. The value derives from
 * user-global configuration, so the route takes neither a workspace selector
 * nor a session id, matching the sessionless user-level language route.
 *
 * Deliberately not folded into `/capabilities`, whose documented position is
 * that clients probe by connecting rather than reading ambient settings into
 * the envelope. Deliberately not folded into `/workspace/settings` either:
 * that channel reports merged effective values, which would reintroduce the
 * workspace layer excluded above, and a settings descriptor has no place for a
 * derived data URI that is not the value the user wrote.
 *
 * Any resolution failure answers 200 with an empty body so a misconfigured
 * logo degrades to the client's built-in brand instead of failing the shell's
 * first paint.
 *
 * 日本語
 * `GET /brand` — Web Shell の製品名とロゴ。
 *
 * 所有範囲の分類: プロセスグローバル（process-global）。値はユーザーグローバルな設定から導かれるので、
 * このルートはワークスペースセレクターもセッション ID も取らない。セッション不要のユーザーレベル言語ルートと同じ。
 *
 * 意図的に `/capabilities` には含めない。そちらは「クライアントは周辺の設定をエンベロープから読むのではなく、
 * 接続して確かめる」という方針が文書化されているため。`/workspace/settings` にも意図的に含めない:
 * そのチャネルはマージ後の実効値を報告するので、上で除外したワークスペース層が再び入り込んでしまうし、
 * 設定の記述子には、ユーザーが書いた値ではない派生データ URI を置く場所が無い。
 *
 * 解決に失敗した場合は 200 と空ボディで応答する。これにより、ロゴの設定ミスがあってもシェルの初回描画が
 * 失敗するのではなく、クライアント組み込みのブランドに格下げされる。
 */
export function registerBrandRoutes(
  app: Application,
  deps: BrandRouteDeps,
): void {
  app.get('/brand', (_req, res) => {
    try {
      const loaded = loadSettings(deps.boundWorkspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: true,
      });
      const { brand, warnings } = resolveWebShellBrand(loaded);
      // One line per cause, so a log rule keyed on one key's prefix keeps
      // firing when a second misconfiguration exists alongside it.
      //
      // 日本語
      // 原因ごとに 1 行出す。これにより、あるキーのプレフィックスで判定するログルールは、別の設定ミスが
      // 同時に存在していても発火し続ける。
      for (const warning of warnings ?? []) {
        writeStderrLine(`qwen serve: GET /brand: ${warning}`);
      }
      res.status(200).json(brand);
    } catch (err) {
      writeStderrLine(
        `qwen serve: GET /brand failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(200).json({});
    }
  });
}

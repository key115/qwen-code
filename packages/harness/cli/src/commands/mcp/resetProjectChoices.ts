/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp reset-project-choices` コマンドを定義する。
// プロジェクトの .mcp.json に書かれた MCP サーバーは、起動時に利用者の承認（許可/拒否）を求め、
// その選択が保存される。このコマンドはその保存済みの選択をすべて消し、次回起動時に再度確認させる。
// mcp/index.ts の createMcpCommand() から登録される。実処理は
// config/mcp/projectMcpApproval.ts の resetProjectMcpChoices()。
import { Command } from '@commander-js/extra-typings';
import { BRAND_NAME } from '@qwen-code/core';
import { resolveCommandSettings } from '../../config/createCliSettingsService.js';

// 【補足】action 内の `await import(...)` は動的 import。コマンドが実際に実行されたときだけ
// モジュールを読み込み、CLI 起動（全コマンドの登録）を軽く保つための書き方。
// resetProjectMcpChoices() が false を返したら（保存失敗）終了コード 1 で終わる。
export function createResetProjectChoicesCommand(): Command {
  return new Command('reset-project-choices')
    .description(
      'Reset all approved and rejected project-scoped (.mcp.json) servers within this project',
    )
    .action(async () => {
      const { resetProjectMcpChoices } = await import(
        '../../config/mcp/projectMcpApproval.js'
      );
      const { exitCli } = await import('../../utils/exitCli.js');
      const settings = await resolveCommandSettings();
      if (!resetProjectMcpChoices(settings)) {
        process.stderr.write(
          'Failed to reset project-scoped MCP server approvals and rejections.\n',
        );
        await exitCli(1);
        return;
      }
      process.stdout.write(
        'All project-scoped (.mcp.json) server approvals and rejections have been reset.\n' +
          `You will be prompted for approval next time you start ${BRAND_NAME}.\n`,
      );
      await exitCli();
    });
}

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// VS Code 拡張のマニフェスト package.json（contributes: コマンド、ビュー、アクティビティバー）と、
// 生成済みの設定スキーマ schemas/settings.schema.json の内容が期待どおりかを検証する。
// これらは VS Code がメニューやサイドバー表示、設定画面の補完に直接使うため、
// 誤った値はコードのテストでは検出できず、UI 上の不具合として表に出る。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('package.json command metadata', () => {
  function readManifest(): {
    contributes: {
      commands: Array<{ command: string; title: string }>;
      views: Record<string, Array<{ id: string; when?: string }>>;
      viewsContainers: {
        activitybar: Array<{ id: string; when?: string }>;
      };
    };
  } {
    return JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
    );
  }

  // 【補足】コマンドパレットに表示される qwen-code.focusChat のタイトルを固定する。
  it('describes focusChat as focusing the chat view', () => {
    const manifest = readManifest();

    const command = manifest.contributes.commands.find(
      (item) => item.command === 'qwen-code.focusChat',
    );

    expect(command?.title).toBe('Qwen Code: Focus Chat View');
  });

  // 【補足】アクティビティバーのサイドバーコンテナとチャットビューに `when` 条件が付いていないことを確認する。
  // `when` で実行時のコンテキストキーに依存させると、拡張の起動前やキー未設定時にアイコンが消えてしまうため。
  it('keeps the Activity Bar chat entry visible without runtime context', () => {
    const manifest = readManifest();

    const sidebarContainer =
      manifest.contributes.viewsContainers.activitybar.find(
        (item) => item.id === 'qwen-code-sidebar',
      );
    const sidebarView = manifest.contributes.views['qwen-code-sidebar']?.find(
      (item) => item.id === 'qwen-code.chatView.sidebar',
    );

    expect(sidebarContainer?.when).toBeUndefined();
    expect(sidebarView?.when).toBeUndefined();
  });
});

describe('generated settings schema', () => {
  // 【補足】廃止された設定 general.dynamicCommandTranslation が、生成スキーマに残っていない
  // （=設定画面で補完候補として出ない）ことを確認する。
  it('does not advertise the removed dynamic command translation setting', () => {
    const schema = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, '../schemas/settings.schema.json'),
        'utf8',
      ),
    ) as {
      properties?: {
        general?: { properties?: Record<string, unknown> };
      };
    };

    expect(schema.properties?.general?.properties).not.toHaveProperty(
      'dynamicCommandTranslation',
    );
  });
});

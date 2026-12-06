/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp/projectMcpApproval.ts のテスト。プロジェクト（.mcp.json）で定義された
// MCP サーバーを使ってよいかの承認・拒否・リセットを、ユーザー設定の
// mcp.enabledProjectMcpServers / mcp.disabledProjectMcpServers / mcp.enableAllProjectMcpServers に保存する処理を検証する。
// どの操作も mutateScope を 1 回だけ呼ぶ（= 1 回のファイル書き込みで関連フィールドをまとめて更新する）ことが重要。
// 複数回に分けると、途中で失敗したとき承認リストと拒否リストが矛盾した状態になり得るため。
import { describe, expect, it, vi } from 'vitest';
import type { LoadedSettings, SettingsMutationEditor } from '../settings.js';

import {
  approveProjectMcpServer,
  rejectProjectMcpServer,
  resetProjectMcpChoices,
} from './projectMcpApproval.js';

// 【補足】root オブジェクトを設定ファイルの中身とみなす偽の LoadedSettings を作る。mutateScope は
// editor（get/set）をコールバックに渡して root を直接書き換え、succeed を戻り値として返す（書き込み失敗の模擬用）。
function createLoaded(root: Record<string, unknown>, succeed = true) {
  const mutateScope = vi.fn((_scope, mutation) => {
    const get = (path: string | readonly string[]) => {
      const keys = typeof path === 'string' ? path.split('.') : [...path];
      return keys.reduce<unknown>(
        (current, key) =>
          current && typeof current === 'object'
            ? (current as Record<string, unknown>)[key]
            : undefined,
        root,
      );
    };
    const set = (path: string | readonly string[], value: unknown) => {
      const keys = typeof path === 'string' ? path.split('.') : [...path];
      const last = keys.pop();
      if (!last) return false;
      let current = root;
      for (const key of keys) {
        const valueAtKey = current[key];
        if (
          !valueAtKey ||
          typeof valueAtKey !== 'object' ||
          Array.isArray(valueAtKey)
        ) {
          current[key] = {};
        }
        current = current[key] as Record<string, unknown>;
      }
      current[last] = value;
      return true;
    };
    mutation({ get, set } as SettingsMutationEditor);
    return succeed;
  });
  const loaded = { mutateScope } as unknown as LoadedSettings;
  return { loaded, mutateScope };
}

describe('project MCP approval persistence', () => {
  // 【補足】承認すると承認リストに追加され、拒否リストからは大文字小文字を無視して（'SERVER'）取り除かれる。
  it('approves by updating enabled and disabled lists in one mutation', () => {
    const root = {
      mcp: {
        enabledProjectMcpServers: ['keep'],
        disabledProjectMcpServers: ['SERVER', 'other'],
      },
    };
    const { loaded, mutateScope } = createLoaded(root);

    expect(approveProjectMcpServer('server', loaded)).toBe(true);
    expect(mutateScope).toHaveBeenCalledOnce();
    expect(root.mcp).toEqual({
      enabledProjectMcpServers: ['keep', 'server'],
      disabledProjectMcpServers: ['other'],
    });
  });

  // 【補足】拒否は承認の逆。承認リストから 'Server' を取り除き、拒否リストに 'server' を追加する。
  it('rejects by updating both lists in one mutation', () => {
    const root = {
      mcp: {
        enabledProjectMcpServers: ['Server', 'keep'],
        disabledProjectMcpServers: [],
      },
    };
    const { loaded, mutateScope } = createLoaded(root);

    expect(rejectProjectMcpServer('server', loaded)).toBe(true);
    expect(mutateScope).toHaveBeenCalledOnce();
    expect(root.mcp).toEqual({
      enabledProjectMcpServers: ['keep'],
      disabledProjectMcpServers: ['server'],
    });
  });

  // 【補足】リセットは 3 フィールドを初期値に戻す。mutateScope が false（書き込み失敗）を返したら、
  // その失敗を戻り値 false としてそのまま呼び出し元へ伝えること。
  it('resets all related fields in one mutation and propagates failure', () => {
    const root = { mcp: {} };
    const { loaded, mutateScope } = createLoaded(root, false);

    expect(resetProjectMcpChoices(loaded)).toBe(false);
    expect(mutateScope).toHaveBeenCalledOnce();
    expect(root.mcp).toEqual({
      enabledProjectMcpServers: [],
      disabledProjectMcpServers: [],
      enableAllProjectMcpServers: false,
    });
  });
});

import { describe, expect, it } from 'vitest';
import {
  canAddSelection,
  selectBuiltInTools,
  selectDiscoverableMcpServerNames,
} from './agent-tool-options';

// 【補足】このファイルの役割: agent-tool-options.ts の純粋関数（React 非依存）の単体テスト。
// 対象関数はエージェント作成画面 AgentCreatePage.tsx で「ツール」「MCP サーバー」の
// 選択肢を組み立てるのに使われる。DOM もモックも使わず、入力配列 → 出力配列を直接比較する。
// - canAddSelection: 選択済みタグ集合に値を追加できるか
// - selectBuiltInTools: 組み込みツールだけを抽出（無効ツール・MCP ツールを除外）
// - selectDiscoverableMcpServerNames: ツールを列挙できる（接続済み・有効な）MCP サーバー名の抽出

// 【補足】canAddSelection の検証。セレクトボックスの値が前回選んだ値のまま残っていても、
// タグ（選択済み表示）を削除した後なら同じ値を再追加できることを確認する。
// 集合に含まれている間は false（重複追加防止）、削除後は true になる。
describe('canAddSelection', () => {
  it('allows the same retained select value after its tag is removed', () => {
    const selected = new Set(['read_file']);
    expect(canAddSelection(selected, 'read_file')).toBe(false);
    selected.delete('read_file');
    expect(canAddSelection(selected, 'read_file')).toBe(true);
  });
});

// 【補足】selectBuiltInTools の検証。ワークスペースのツール一覧には組み込みツールと MCP ツールが
// 混在して返ってくるため、エージェント作成画面の「組み込みツール」欄に MCP ツールや無効ツールが
// 紛れ込まないことを確認する。4 件のうち残るべきは read_file だけ:
//   - disabled_builtin: enabled が false なので除外
//   - mcp__code__search: `mcp__` 接頭辞（MCP ツールの命名規則）で除外
//   - legacy_mcp_name: 接頭辞は無いが、第 2 引数の mcpTools（サーバー名 'code' → ツール一覧）に
//     同名があるため除外（接頭辞を持たない旧形式の MCP ツール名への対策）
describe('selectBuiltInTools', () => {
  it('excludes disabled and MCP tools from a mixed workspace response', () => {
    const tools = [
      {
        name: 'read_file',
        displayName: 'ReadFile',
        enabled: true,
      },
      {
        name: 'disabled_builtin',
        displayName: 'Disabled',
        enabled: false,
      },
      {
        name: 'mcp__code__search',
        displayName: 'Search',
        enabled: true,
      },
      {
        name: 'legacy_mcp_name',
        displayName: 'Legacy MCP tool',
        enabled: true,
      },
    ];

    expect(
      selectBuiltInTools(tools, {
        code: [
          {
            name: 'legacy_mcp_name',
            serverToolName: 'search',
            isValid: true,
          },
        ],
      }),
    ).toEqual([tools[0]]);
  });
});

// 【補足】selectDiscoverableMcpServerNames の検証。ツール一覧を取得してよいサーバーだけを選ぶ:
//   - connected: 有効かつ mcpStatus === 'connected' → 採用
//   - disconnected: 未接続 → 除外（接続できないサーバーにツール取得を投げない）
//   - disabled: 接続済みでも disabled: true → 除外
//   - legacy: mcpStatus が無い（古い応答形式）が status === 'ok' → 接続済みとみなして採用
// 結果の順序は入力順のまま保たれる（filter → map のため）。
describe('selectDiscoverableMcpServerNames', () => {
  it('loads tools only from connected, enabled servers', () => {
    expect(
      selectDiscoverableMcpServerNames([
        {
          name: 'connected',
          disabled: false,
          status: 'ok',
          mcpStatus: 'connected',
        },
        {
          name: 'disconnected',
          disabled: false,
          status: 'error',
          mcpStatus: 'disconnected',
        },
        {
          name: 'disabled',
          disabled: true,
          status: 'ok',
          mcpStatus: 'connected',
        },
        { name: 'legacy', disabled: false, status: 'ok' },
      ]),
    ).toEqual(['connected', 'legacy']);
  });
});

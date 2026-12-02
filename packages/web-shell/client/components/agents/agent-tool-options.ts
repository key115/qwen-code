import type {
  DaemonWorkspaceMcpToolStatus,
  DaemonWorkspaceToolStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';

// 【補足】このファイルの役割: エージェント作成画面（AgentCreatePage.tsx）で
// 「ツール」「MCP サーバー」の選択肢を組み立てるための純粋関数群。
// React に依存しないロジックを分離しておくことで、agent-tool-options.test.ts から
// 単体テストしやすくしている。
// 主な呼び出し元: packages/web-shell/client/components/agents/AgentCreatePage.tsx
// （selectBuiltInTools / selectDiscoverableMcpServerNames を useMemo 内で使用）。
// `import type` は型だけを取り込む ESM 構文で、コンパイル後の JS には残らない
// （Java の import と違い実行時の依存を生まない）。

// 【補足】選択済み集合（Set）に value を追加してよいかを判定する。
// 空文字でなく、まだ選択されていない場合のみ true。
// ReadonlySet は読み取り専用ビューの型で、この関数内で集合を変更しないことを型で保証する。
// 現状はテスト（agent-tool-options.test.ts）からのみ参照されている。
export function canAddSelection(
  selection: ReadonlySet<string>,
  value: string,
): boolean {
  return Boolean(value) && !selection.has(value);
}

// 【補足】ワークスペースのツール一覧から「組み込み（built-in）ツール」だけを抜き出す。
// 次のいずれかに該当するツールは除外する:
//   1. 無効化されている（enabled が false）
//   2. 名前が `mcp__` で始まる（MCP サーバー由来ツールの命名規則）
//   3. mcpTools（サーバー名 → ツール一覧）のどこかに同名ツールがある
// MCP ツールは別 UI（MCP サーバー単位の選択）で扱うため、ここで二重表示を防ぐ。
export function selectBuiltInTools(
  tools: DaemonWorkspaceToolStatus[],
  mcpTools: Record<string, DaemonWorkspaceMcpToolStatus[]>,
): DaemonWorkspaceToolStatus[] {
  // 【補足】Object.values で各サーバーのツール配列を取り出し、flatMap で 1 つの名前配列に平坦化して Set 化する。
  const mcpNames = new Set(
    Object.values(mcpTools).flatMap((items) => items.map((tool) => tool.name)),
  );
  return tools.filter(
    (tool) =>
      tool.enabled &&
      !tool.name.startsWith('mcp__') &&
      !mcpNames.has(tool.name),
  );
}

// 【補足】エージェントに割り当て可能（ツールを列挙できる）な MCP サーバー名を返す。
// 条件: 無効化されておらず、かつ
//   - mcpStatus が 'connected'（接続済み）であるか、
//   - mcpStatus が未提供（undefined）の場合は status === 'ok' を接続済みとみなす（古いデーモン向けのフォールバック【推測】）。
// mcpStatus の型 `'connected' | 'connecting' | 'disconnected'` は文字列リテラルのユニオン型で、
// Java の enum に近いが実体はただの文字列。
export function selectDiscoverableMcpServerNames(
  servers: Array<{
    name: string;
    disabled: boolean;
    status: string;
    mcpStatus?: 'connected' | 'connecting' | 'disconnected';
  }>,
): string[] {
  return servers
    .filter(
      (server) =>
        !server.disabled &&
        (server.mcpStatus === 'connected' ||
          (server.mcpStatus === undefined && server.status === 'ok')),
    )
    .map((server) => server.name);
}

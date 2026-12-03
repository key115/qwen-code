// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedSessionMcp,
} from './managed-agent-provider';
import { useManagedMcp } from './use-managed-mcp';

// 【補足】このファイルの役割: use-managed-mcp.ts の useManagedMcp フック（入力欄の @ メンション補完に
// MCP サーバー一覧を出すためのアクション）を検証するテスト。
// 1 行目の `@vitest-environment jsdom` は、このファイルを DOM 付き環境（jsdom）で実行させる指定。
// renderHook ではなく、フックを呼ぶだけの Probe コンポーネントを createRoot で描画し、
// 最新の戻り値をモジュール変数 current に書き出して検証する方式をとっている。
// StrictMode で包むのは、開発時の「エフェクト二重実行」でも中断・破棄処理が壊れないことを確かめるため。

// 【補足】以下は各テストが書き換える「フックへの入力」。beforeEach で毎回初期化し、
// 値を変えてから render() を呼び直すことで、props 変更による再描画を再現する。
let root: Root;
let provider: ManagedAgentProvider;
let sessionId: string | undefined;
let clientId: string;
let language: WebShellLanguage;
let catalogScope: string;
let current: ReturnType<typeof useManagedMcp>;
// 【補足】テスト用の MCP カタログ応答を作るファクトリ。discovery（ツール/リソース/プロンプトの
// 探索状態）に partial / failed / stale を混ぜ、すべての状態が説明文へ反映されるか確認できるようにしている。
// 引数 id でセッション ID を変えられ、別セッションの応答を返すケースにも使う。
const catalog = (id = 'session-a'): ManagedSessionMcp => ({
  object: 'agent.mcp_catalog',
  session_id: id,
  servers: [
    {
      server_id: 'docs',
      server_revision: 1,
      catalog_revision: 2,
      tools: [{ name: 'search', input_schema: {} }],
      resources: [{ name: 'guide', uri: 'docs://guide' }],
      prompts: [],
      discovery: { tools: 'partial', resources: 'failed', prompts: 'stale' },
    },
  ],
});

// 【補足】フックを呼んで戻り値を current に保存するだけの検証用コンポーネント（何も描画しない）。
function Probe() {
  current = useManagedMcp(provider, clientId, sessionId, catalogScope);
  return null;
}
// 【補足】act() で包んで描画することで、React の状態更新とエフェクト実行が完了してから次へ進む。
// I18nProvider は言語（en / zh-CN）切り替えで説明文が翻訳されることの検証に使う。
const render = () =>
  act(async () =>
    root.render(
      <StrictMode>
        <I18nProvider language={language}>
          <Probe />
        </I18nProvider>
      </StrictMode>,
    ),
  );

// 【補足】provider は mcp.list だけを持つ最小のモック。storageKey は scopeKey の算出に使われる。
beforeEach(() => {
  root = createRoot(document.createElement('div'));
  sessionId = 'session-a';
  clientId = 'client';
  language = 'en';
  catalogScope = '';
  provider = {
    storageKey: 'tenant:actor',
    mcp: { list: vi.fn().mockResolvedValue(catalog()) },
  } as unknown as ManagedAgentProvider;
});
afterEach(async () => {
  await act(async () => root.unmount());
});

// 【補足】(1) 描画しただけではカタログを取得せず、loadMcpStatus() を呼んだ時点で初めて取得すること、
// (2) 探索状態（partial / failed / stale）を説明文に正直に残し、「接続が健全」とは主張しないこと
// （disabled は常に false で、状態はあくまで「カタログのスナップショット」として表示）、
// (3) MCP リソース読み込み（loadMcpResources）は提供しないこと、
// (4) list() に clientId と中断シグナル（AbortSignal）が渡ること、
// (5) 言語を zh-CN に変えると説明文も中国語になること、を検証する。
it('loads only on demand and preserves all discovery states without claiming connection health', async () => {
  await render();
  expect(provider.mcp!.list).not.toHaveBeenCalled();
  const result = await current!.loadMcpStatus!();
  expect(result.servers).toEqual([
    {
      kind: 'mcp_server',
      name: 'docs',
      disabled: false,
      resourceCount: 1,
      description:
        'Catalog snapshot: 1 tool (partial); 1 resource (failed); 0 prompts (stale)',
    },
  ]);
  expect(current!.loadMcpResources).toBeUndefined();
  expect(provider.mcp!.list).toHaveBeenCalledWith(
    'session-a',
    expect.objectContaining({
      clientId: 'client',
      signal: expect.any(AbortSignal),
    }),
  );
  language = 'zh-CN';
  await render();
  expect((await current!.loadMcpStatus!()).servers[0].description).toContain(
    '目录快照：1 个工具（部分完成）；1 个资源（失败）；0 个提示（已过期）',
  );
});

// 【補足】取得失敗は例外（reject）として呼び出し元へ伝わり「サーバー 0 件」と区別されること、
// また失敗後も状態が壊れず、もう一度問い合わせれば成功結果（空リスト）を得られることを確認する。
it('keeps failures distinct from empty catalogs and permits another query', async () => {
  vi.mocked(provider.mcp!.list)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...catalog(), servers: [] });
  await render();
  await expect(current!.loadMcpStatus!()).rejects.toThrow('offline');
  await expect(current!.loadMcpStatus!()).resolves.toEqual({ servers: [] });
});

// 【補足】it.each で 5 通りの「スコープ変化」（セッション・プロバイダー・クライアント ID・
// catalogScope の変更、およびアンマウント）を同じ手順で検証するパラメータ化テスト。
// 手順:
// 1. list() を解決しない Promise にして、リクエストを実行中のまま止める。
// 2. 変化を起こして再描画（またはアンマウント）する。
// 3. 実行中リクエストの AbortSignal が中断済みになり、scopeKey も新しくなっていること
//    （補完 UI 側の古いキャッシュが使われないこと）を確認する。
// 4. その後で古い応答を届けても AbortError で破棄され、古いフック戻り値から再度呼ぶと
//    'MCP Session changed' で拒否されることを確認する（遅れて届いた応答を別セッションに表示しないため）。
// `as const` は配列を読み取り専用のリテラル型タプルにし、change の型を 5 つの文字列のユニオン型に絞る。
it.each(['session', 'provider', 'client', 'catalog', 'unmount'] as const)(
  'aborts requests and rejects late results on %s changes',
  async (change) => {
    let release!: (value: ManagedSessionMcp) => void;
    vi.mocked(provider.mcp!.list).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await render();
    const old = current!;
    const pending = old.loadMcpStatus!().catch((error: unknown) => error);
    const signal = vi.mocked(provider.mcp!.list).mock.calls[0][1].signal!;
    if (change === 'session') sessionId = 'session-b';
    if (change === 'provider') provider = { ...provider };
    if (change === 'client') clientId = 'new-client';
    if (change === 'catalog') catalogScope = 'after-management';
    if (change === 'unmount') await act(async () => root.render(null));
    else await render();
    expect(signal.aborted).toBe(true);
    if (change !== 'unmount') expect(current!.scopeKey).not.toBe(old.scopeKey);
    release(catalog());
    expect(await pending).toMatchObject({ name: 'AbortError' });
    await expect(old.loadMcpStatus!()).rejects.toThrow('MCP Session changed');
  },
);

// 【補足】応答の session_id が要求したセッションと異なる場合は取り違えとして拒否すること、
// さらにセッション未選択、またはプロバイダーが MCP API（mcp）を持たない場合は
// フックが undefined を返して補完アクション自体を無効化することを検証する。
it('rejects a catalog for a different Session and disables actions without a selected Session or provider capability', async () => {
  vi.mocked(provider.mcp!.list).mockResolvedValue(catalog('session-b'));
  await render();
  await expect(current!.loadMcpStatus!()).rejects.toThrow('identity mismatch');
  sessionId = undefined;
  await render();
  expect(current).toBeUndefined();
  sessionId = 'session-a';
  provider = { ...provider, mcp: undefined };
  await render();
  expect(current).toBeUndefined();
});

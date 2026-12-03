/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-mcp-view.ts（SessionMcpView と passesSessionFilter）と
// ./mcp-session-config.ts の mcpSessionMetadataKey の単体テスト。
// 背景: MCP トランスポートプール（./mcp-transport-pool.ts）では複数セッションが 1 つの MCP サーバー接続を
// 共有し、サーバーから発見したツール・プロンプト・リソースの「スナップショット」も共有する。
// SessionMcpView はそのスナップショットを各セッションの設定（includeTools / excludeTools / trust /
// alwaysLoadTools）で絞り込み・装飾し、セッション専用のレジストリへ登録する。
// 重要な検証観点:
//   - 共有スナップショットのオブジェクトを書き換えない（他セッションに設定が漏れないように clone する）
//   - 1 件の登録失敗で残りが止まらない
//   - 不正な形の設定値でも例外を投げない（再試行が永久に詰まらないように）
// レジストリは本物を使わず、Map/配列に記録するだけの vi.fn() スタブで呼び出しを観察する。
import { describe, expect, it, vi } from 'vitest';
import { MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type {
  DiscoveredMCPPrompt,
  DiscoveredMCPResource,
} from './mcp-client.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { mcpSessionMetadataKey } from './mcp-session-config.js';
import { passesSessionFilter, SessionMcpView } from './session-mcp-view.js';
import type { ToolRegistry } from './tool-registry.js';

/**
 * Construct a minimal `DiscoveredMCPTool` stub. We only need the
 * `serverName`, `serverToolName`, and `trust` accessors for these
 * tests + the `withTrust` clone semantic.
 *
 * 日本語
 * 最小限の `DiscoveredMCPTool` スタブを作る。このテストで必要なのは `serverName`・`serverToolName`・
 * `trust` のアクセサと、`withTrust` による複製（clone）の挙動だけ。
 * 【補足】コンストラクタは位置引数が多いため、使わない引数は undefined で埋めている。
 * alwaysLoad（常にモデルへ読み込むか）と visibility（'app' のみなど、誰に見せるか）も指定できる。
 */
function mkTool(
  serverName: string,
  serverToolName: string,
  trust?: boolean,
  alwaysLoad = false,
  visibility?: readonly string[],
): DiscoveredMCPTool {
  return new DiscoveredMCPTool(
    // mcpTool stub: tests only inspect `trust` / `name` / `serverName`,
    // never invoke the underlying CallableTool.
    // mcpTool のスタブ: テストは `trust` / `name` / `serverName` を見るだけで、
    // 下層の CallableTool を実際に呼び出すことはない。
    undefined as unknown as ConstructorParameters<typeof DiscoveredMCPTool>[0],
    serverName,
    serverToolName,
    /* description （説明文） */ 'd',
    /* parameterSchema （引数スキーマ） */ { type: 'object', properties: {} },
    trust,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    alwaysLoad,
    false,
    undefined,
    undefined,
    undefined,
    visibility,
  );
}

function mkPrompt(name: string): DiscoveredMCPPrompt {
  return {
    name,
    serverName: 'srv',
    invoke: vi.fn(),
  };
}

function mkResource(uri: string): DiscoveredMCPResource {
  return { uri, name: uri, serverName: 'srv' };
}

// 【補足】ツール・プロンプト・リソースの 3 つのレジストリのスタブを作る。
// register* は内部の Map/配列に追加し、remove*ByServer はそれを消すだけの vi.fn()。
// `_toolMap` / `_list` はテストから登録内容を直接覗くための裏口。`as unknown as X & {...}` は
// 「本物の型として渡しつつ、テストではモック用のプロパティも型安全に触れる」ための交差型（intersection type）キャスト。
function mkRegistries() {
  const toolMap = new Map<string, DiscoveredMCPTool>();
  const tools = {
    registerTool: vi.fn((t: DiscoveredMCPTool) => {
      toolMap.set(t.name, t);
    }),
    removeMcpToolsByServer: vi.fn((name: string) => {
      for (const [k, t] of toolMap) {
        if (t.serverName === name) toolMap.delete(k);
      }
    }),
    _toolMap: toolMap,
  } as unknown as ToolRegistry & {
    registerTool: ReturnType<typeof vi.fn>;
    removeMcpToolsByServer: ReturnType<typeof vi.fn>;
    _toolMap: Map<string, DiscoveredMCPTool>;
  };

  const promptList: DiscoveredMCPPrompt[] = [];
  const prompts = {
    registerPrompt: vi.fn((p: DiscoveredMCPPrompt) => {
      promptList.push(p);
    }),
    removePromptsByServer: vi.fn(() => {
      promptList.length = 0;
    }),
    _list: promptList,
  } as unknown as PromptRegistry & {
    registerPrompt: ReturnType<typeof vi.fn>;
    removePromptsByServer: ReturnType<typeof vi.fn>;
    _list: DiscoveredMCPPrompt[];
  };

  const resourceList: DiscoveredMCPResource[] = [];
  const resources = {
    registerResource: vi.fn((r: DiscoveredMCPResource) => {
      resourceList.push(r);
    }),
    removeResourcesByServer: vi.fn(() => {
      resourceList.length = 0;
    }),
    _list: resourceList,
  } as unknown as ResourceRegistry & {
    registerResource: ReturnType<typeof vi.fn>;
    removeResourcesByServer: ReturnType<typeof vi.fn>;
    _list: DiscoveredMCPResource[];
  };

  return { tools, prompts, resources };
}

/** `new MCPServerConfig('node', …)` with only the named metadata set. （指定したメタデータだけを設定した `new MCPServerConfig('node', …)` を作る） */
function nodeCfg({
  trust,
  includeTools,
  excludeTools,
}: Pick<MCPServerConfig, 'trust' | 'includeTools' | 'excludeTools'>) {
  return new MCPServerConfig(
    'node',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    trust,
    undefined,
    includeTools,
    excludeTools,
  );
}

/** The metadata key of `{ command: 'node', ...fields }`. （`{ command: 'node', ...fields }` のメタデータキーを返す） */
// 【補足】メタデータキーは「セッション設定のうちフィルター結果に影響する部分」を文字列化したもの。
// 値が変わると view が再適用（re-apply）される。等価な設定は同じキー、意味が違えば別のキーになる必要がある。
const keyOf = (fields: object = {}) =>
  mcpSessionMetadataKey({ command: 'node', ...fields } as MCPServerConfig);

// 【補足】passesSessionFilter(tool, include?, exclude?) の判定規則:
// フィルター無しなら通す / exclude は include より優先 / include 指定時はそれに含まれるものだけ通す /
// include の 'foo(arg1,arg2)' のような括弧付き表記は 'foo' として扱う。
describe('passesSessionFilter', () => {
  it('returns true with no filters', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'))).toBe(true);
  });
  it('returns false when excluded (exclude wins over include)', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'), ['foo'], ['foo'])).toBe(
      false,
    );
  });
  it('returns true when included only', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'), ['foo'])).toBe(true);
    expect(passesSessionFilter(mkTool('s', 'bar'), ['foo'])).toBe(false);
  });
  it('strips parens form from include entries', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'), ['foo(arg1,arg2)'])).toBe(
      true,
    );
  });
});

describe('mcpSessionMetadataKey', () => {
  // 【補足】並び順・重複・括弧付き表記の違いは同じキーに正規化される。一方で「include 未指定（全部許可）」と
  // 「include が空配列（何も許可しない）」は意味が逆なので別キーでなければならない。
  it('normalizes equivalent filters without erasing include-list presence', () => {
    const first = keyOf({
      includeTools: ['beta', 'alpha(args)', 'alpha(args)'],
      excludeTools: ['zeta', 'zeta'],
    });
    const equivalent = keyOf({
      includeTools: ['alpha', 'beta'],
      excludeTools: ['zeta'],
    });

    expect(first).toBe(equivalent);
    expect(keyOf()).not.toBe(keyOf({ includeTools: [] }));
  });

  it('participates trust and excludeTools in the key', () => {
    // Three-state trust: true, false, and absent must all key distinctly,
    // or a trust-only settings edit would never re-apply.
    // trust は true / false / 未指定の 3 状態で、すべて別のキーにならなければならない。
    // そうでないと、trust だけを変えた設定編集がいつまでも再適用されない。
    expect(keyOf({ trust: true })).not.toBe(keyOf());
    expect(keyOf({ trust: false })).not.toBe(keyOf());
    expect(keyOf({ trust: true })).not.toBe(keyOf({ trust: false }));
    expect(keyOf({ excludeTools: ['foo'] })).not.toBe(keyOf());
  });

  // 【補足】設定 JSON で includeTools: null と書かれた場合は「未指定」と同じ扱いにする（空配列とは区別）。
  it('keys a JSON null include list as absent, distinct from an explicit empty list', () => {
    const withNull = keyOf({ includeTools: null });
    expect(withNull).toBe(keyOf());
    expect(withNull).not.toBe(keyOf({ includeTools: [] }));
  });

  it('coerces malformed filter shapes instead of throwing', () => {
    const malformed = [
      { excludeTools: 'x' },
      { includeTools: 'foo' },
      { includeTools: [123] },
      { excludeTools: 42 },
    ];
    for (const fields of malformed) {
      expect(() => keyOf(fields)).not.toThrow();
    }
    // Non-array / non-string entries coerce to the nearest valid form, so
    // the key stays responsive instead of aborting the reconciliation pass.
    // 配列でない値や文字列でない要素は最も近い有効な形に変換されるので、照合（reconciliation）処理を
    // 中断させずにキーが設定変更へ反応し続ける。
    // 【補足】例: includeTools: [123] → []（何も許可しない）、excludeTools: 'x' → 未指定（除外なし）。
    // ユーザーの settings.json は手書きされるため、型が崩れた値が来ても落ちないことが重要。
    expect(keyOf({ includeTools: [123] })).toBe(keyOf({ includeTools: [] }));
    expect(keyOf({ excludeTools: 'x' })).toBe(keyOf());
  });
});

describe('SessionMcpView', () => {
  const cfg = new MCPServerConfig('node');

  /** A view on 'srv' over fresh mock registries, or the given `custom` ones. （サーバー 'srv' に対する view を、新しいモックレジストリ、または指定された `custom` のレジストリ上に作る） */
  function mkView(
    config: MCPServerConfig = cfg,
    custom: {
      tools?: ToolRegistry;
      prompts?: PromptRegistry;
      resources?: ResourceRegistry;
    } = {},
    sessionId = 'sid',
  ) {
    const regs = mkRegistries();
    const view = new SessionMcpView(
      custom.tools ?? regs.tools,
      custom.prompts ?? regs.prompts,
      custom.resources ?? regs.resources,
      sessionId,
      'srv',
      config,
    );
    return { view, ...regs };
  }

  // 【補足】applyTools は「そのサーバーの既存登録を全削除 → スナップショットを登録し直す」という置き換え方式。
  // 先に削除しないと、サーバー側で消えたツールが古いまま残ってしまう。
  it('applyTools registers filtered tools, calls remove first', () => {
    const { view, tools } = mkView();
    view.applyTools([mkTool('srv', 'foo'), mkTool('srv', 'bar')]);
    expect(tools.removeMcpToolsByServer).toHaveBeenCalledWith('srv');
    expect(tools.registerTool).toHaveBeenCalledTimes(2);
  });

  // 【補足】セッション A の設定が trust: true でも、共有スナップショットのツール（trust: false）自体は
  // 書き換えず、trust を変えた複製を登録する。書き換えると同じサーバーを共有する別セッションにも
  // 「信頼済み（確認なしで実行可）」が漏れてしまうため、セキュリティ上重要。
  it('applyTools per-session trust copy: snapshot tool NOT mutated (V21 C7)', () => {
    const snapshotTool = mkTool('srv', 'foo', /*trust*/ false);
    const { view: viewA, tools } = mkView(nodeCfg({ trust: true }), {}, 'A');
    viewA.applyTools([snapshotTool]);
    expect(snapshotTool.trust).toBe(false);
    // The registered tool is a clone with session A's trust.
    // 登録されたツールは、セッション A の trust を持つ複製である。
    const registered = tools._toolMap.get(snapshotTool.name);
    expect(registered).toBeDefined();
    expect(registered!.trust).toBe(true);
    expect(registered).not.toBe(snapshotTool);
  });

  // 【補足】visibility: ['app'] のツール（モデルには見せずアプリ UI からだけ使うツール）を、
  // trust の複製・excludeTools のフィルターを経ても「モデル非表示・アプリ表示」のまま保つこと。
  // さらに空スナップショットを適用するとツール登録が消える（リソースと違いツールは空で消去する）ことも確認する。
  it('preserves App-only visibility through filtered pooled views and clears stale snapshots', () => {
    const { tools, prompts, resources } = mkRegistries();
    const snapshot = [
      mkTool('srv', 'token', false, false, ['app']),
      mkTool('srv', 'excluded', false, false, ['app']),
    ];
    const cfg = Object.assign(new MCPServerConfig('node'), {
      trust: true,
      excludeTools: ['excluded'],
    });
    const view = new SessionMcpView(tools, prompts, resources, 'A', 'srv', cfg);
    view.applyTools(snapshot);
    const registered = [...tools._toolMap.values()];
    expect(registered).toHaveLength(1);
    expect(registered[0].isModelVisible).toBe(false);
    expect(registered[0].isAppVisible).toBe(true);
    expect(registered[0].trust).toBe(true);
    expect(snapshot[0].trust).toBe(false);
    view.applyTools([]);
    expect(tools._toolMap.size).toBe(0);
  });

  // 【補足】trust が既に一致していれば複製せず同じオブジェクトを登録する（無駄な割り当てを避ける最適化を固定する）。
  it('applyTools skips clone when trust matches (allocation pin)', () => {
    const snapshotTool = mkTool('srv', 'foo', /*trust*/ true);
    const { view: viewA, tools } = mkView(nodeCfg({ trust: true }), {}, 'A');
    viewA.applyTools([snapshotTool]);
    expect(tools._toolMap.get(snapshotTool.name)).toBe(snapshotTool);
  });

  // 【補足】alwaysLoadTools（遅延読み込みせず常にモデルへツール定義を渡す設定）も trust と同様、
  // セッションごとの複製に反映し、共有スナップショットは変更しない。
  it('applyTools projects alwaysLoadTools per session without mutating the shared snapshot', () => {
    const snapshotTool = mkTool('srv', 'foo', undefined, false);
    const { view, tools } = mkView(
      { command: 'node', alwaysLoadTools: true } as MCPServerConfig,
      {},
      'A',
    );

    view.applyTools([snapshotTool]);

    const registered = tools._toolMap.get(snapshotTool.name);
    expect(registered).toBeDefined();
    expect(registered!.alwaysLoad).toBe(true);
    expect(registered).not.toBe(snapshotTool);
    expect(snapshotTool.alwaysLoad).toBe(false);
  });

  it('applyTools filters by includeTools', () => {
    const { view, tools } = mkView(nodeCfg({ includeTools: ['only_me'] }));
    view.applyTools([mkTool('srv', 'only_me'), mkTool('srv', 'not_me')]);
    expect(tools.registerTool).toHaveBeenCalledTimes(1);
  });

  // 【補足】登録中に 1 件（'bad'）が例外を投げても、applyTools 全体は例外を投げず、前後のツールは登録される。
  // 1 つの不正なツールのせいでそのサーバーの全ツールが使えなくなるのを防ぐ。
  it('applyTools continues when one registration fails', () => {
    const toolMap = new Map<string, DiscoveredMCPTool>();
    const tools = {
      registerTool: vi.fn((tool: DiscoveredMCPTool) => {
        if (tool.serverToolName === 'bad') {
          throw new Error('bad tool');
        }
        toolMap.set(tool.serverToolName, tool);
      }),
      removeMcpToolsByServer: vi.fn(() => {
        toolMap.clear();
      }),
    } as unknown as ToolRegistry & {
      registerTool: ReturnType<typeof vi.fn>;
    };
    const { view } = mkView(cfg, { tools });

    expect(() =>
      view.applyTools([
        mkTool('srv', 'good_before'),
        mkTool('srv', 'bad'),
        mkTool('srv', 'good_after'),
      ]),
    ).not.toThrow();

    expect(tools.registerTool).toHaveBeenCalledTimes(3);
    expect([...toolMap.keys()]).toEqual(['good_before', 'good_after']);
  });

  it('applyPrompts registers all snapshot prompts', () => {
    const { view, prompts } = mkView();
    view.applyPrompts([mkPrompt('p1'), mkPrompt('p2')]);
    expect(prompts.removePromptsByServer).toHaveBeenCalledWith('srv');
    expect(prompts.registerPrompt).toHaveBeenCalledTimes(2);
  });

  // 【補足】プロンプトにも includeTools のフィルターが適用される（'skip' は除外）ことと、
  // 'bad' の登録失敗で処理が止まらないことを同時に確認する。registerPrompt は 'keep' と 'bad' の 2 回呼ばれる。
  it('applyPrompts filters and continues when one registration fails', () => {
    const promptList: string[] = [];
    const prompts = {
      registerPrompt: vi.fn((prompt: DiscoveredMCPPrompt) => {
        if (prompt.name === 'bad') {
          throw new Error('bad prompt');
        }
        promptList.push(prompt.name);
      }),
      removePromptsByServer: vi.fn(() => {
        promptList.length = 0;
      }),
    } as unknown as PromptRegistry & {
      registerPrompt: ReturnType<typeof vi.fn>;
    };
    const { view } = mkView(nodeCfg({ includeTools: ['keep', 'bad'] }), {
      prompts,
    });

    expect(() =>
      view.applyPrompts([mkPrompt('keep'), mkPrompt('skip'), mkPrompt('bad')]),
    ).not.toThrow();

    expect(prompts.registerPrompt).toHaveBeenCalledTimes(2);
    expect(promptList).toEqual(['keep']);
  });

  it('applyResources registers all snapshot resources, calls remove first', () => {
    const { view, resources } = mkView();
    view.applyResources([mkResource('file:///a'), mkResource('file:///b')]);
    expect(resources.removeResourcesByServer).toHaveBeenCalledWith('srv');
    expect(resources.registerResource).toHaveBeenCalledTimes(2);
  });

  it('applyResources([]) is a no-op so pre-existing resources survive — transient-failure guard', () => {
    // An empty snapshot can mean "resources/list failed" (swallowed to []),
    // not "no resources", so it must not wipe the session's resources.
    // 空のスナップショットは「リソースが無い」ではなく「resources/list が失敗した（例外を握りつぶして [] にした）」
    // 可能性があるので、セッションのリソースを消してはいけない。
    const { view, resources } = mkView();
    // Pre-populate from an earlier (successful) snapshot.
    // 以前の（成功した）スナップショットで事前に登録しておく。
    view.applyResources([mkResource('file:///a'), mkResource('file:///b')]);
    expect(resources._list).toHaveLength(2);
    resources.removeResourcesByServer.mockClear();
    resources.registerResource.mockClear();

    // A later empty snapshot (transient failure) must preserve them.
    // 後から来た空のスナップショット（一時的な失敗）では、それらを保持しなければならない。
    view.applyResources([]);
    expect(resources.removeResourcesByServer).not.toHaveBeenCalled();
    expect(resources.registerResource).not.toHaveBeenCalled();
    expect(resources._list).toHaveLength(2);
  });

  it('applyResources does NOT apply the includeTools/excludeTools filter', () => {
    // A resource's identity is its URI, not a tool name; the tool-name
    // allow/deny filter must not drop resources. Here `includeTools` is
    // restricted to a name that matches no resource URI — all resources
    // must still register.
    // リソースの識別子はツール名ではなく URI なので、ツール名の許可/拒否フィルターでリソースを落としてはいけない。
    // ここでは `includeTools` をどのリソース URI にも一致しない名前に限定しているが、
    // それでも全リソースが登録されなければならない。
    const { view, resources } = mkView(
      nodeCfg({ includeTools: ['only_this_tool'] }),
    );
    view.applyResources([mkResource('file:///x'), mkResource('file:///y')]);
    expect(resources.registerResource).toHaveBeenCalledTimes(2);
  });

  it('applyResources continues when one registration fails', () => {
    const registered: string[] = [];
    const resources = {
      registerResource: vi.fn((r: DiscoveredMCPResource) => {
        if (r.uri === 'file:///bad') throw new Error('bad resource');
        registered.push(r.uri);
      }),
      removeResourcesByServer: vi.fn(),
    } as unknown as ResourceRegistry & {
      registerResource: ReturnType<typeof vi.fn>;
    };
    const { view } = mkView(cfg, { resources });
    expect(() =>
      view.applyResources([
        mkResource('file:///good1'),
        mkResource('file:///bad'),
        mkResource('file:///good2'),
      ]),
    ).not.toThrow();
    expect(resources.registerResource).toHaveBeenCalledTimes(3);
    expect(registered).toEqual(['file:///good1', 'file:///good2']);
  });

  // 【補足】updateConfig() で設定（フィルター）を差し替えると、次の applyTools から新しいフィルターが効く。
  // 例: ユーザーが settings.json の excludeTools を編集した後の再適用。
  it('updateConfig changes filter for subsequent applyTools', () => {
    const { view, tools } = mkView();
    view.applyTools([mkTool('srv', 'foo')]);
    expect(tools.registerTool).toHaveBeenCalledTimes(1);

    // Tighten filter to exclude foo.
    // フィルターを厳しくして foo を除外する。
    view.updateConfig(nodeCfg({ excludeTools: ['foo'] }));
    view.applyTools([mkTool('srv', 'foo')]);
    // Second apply removes existing first, then filters out foo.
    // 2 回目の適用では、まず既存の登録を削除し、その後 foo をフィルターで除外する。
    expect(tools.removeMcpToolsByServer).toHaveBeenCalledTimes(2);
    // No additional registration (still 1 from before).
    // 追加の登録は無い（前回の 1 回のまま）。
    expect(tools.registerTool).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じ設定オブジェクトの中身を直接書き換えて（in place）再提出しても変更を検出できること。
  // view はオブジェクトの同一性（参照）ではなく、取り込み時に計算したメタデータキーで比較するため、
  // updateConfig() が true（＝変更あり、再適用が必要）を返す。
  it('updateConfig detects metadata mutated in place on the same config object', () => {
    const mutableConfig = {
      command: 'node',
      includeTools: ['foo'],
    } as MCPServerConfig;
    const { view, tools } = mkView(mutableConfig);

    (mutableConfig as { includeTools?: string[] }).includeTools = ['bar'];

    expect(view.updateConfig(mutableConfig)).toBe(true);
    view.applyTools([mkTool('srv', 'foo'), mkTool('srv', 'bar')]);
    expect(tools.registerTool).toHaveBeenCalledOnce();
    expect(tools.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ serverToolName: 'bar' }),
    );
  });

  it('applyTools stays total on malformed filter shapes, matching the key', () => {
    // A malformed include list coerces to an empty allowlist (allow none),
    // exactly as `mcpSessionMetadataKey` keys it — nothing throws.
    // 不正な include リストは空の許可リスト（何も許可しない）に変換される。`mcpSessionMetadataKey` が
    // キーを作るときとまったく同じ扱いで、どこでも例外は発生しない。
    // 【補足】キー計算とフィルターの解釈が食い違うと、キーは「変化なし」なのに登録内容が違う、という
    // 不整合が起きるため、両者が一致することを確認している。
    const { view, tools } = mkView({
      command: 'node',
      includeTools: [123],
    } as unknown as MCPServerConfig);
    expect(() => view.applyTools([mkTool('srv', 'foo')])).not.toThrow();
    expect(tools.registerTool).not.toHaveBeenCalled();

    // A malformed exclude list coerces to no exclusions.
    // 不正な exclude リストは「除外なし」に変換される。
    const excludeMalformed = {
      command: 'node',
      excludeTools: 'x',
    } as unknown as MCPServerConfig;
    const second = mkView(excludeMalformed);
    expect(() => second.view.applyTools([mkTool('srv', 'x')])).not.toThrow();
    expect(second.tools.registerTool).toHaveBeenCalledTimes(1);

    // updateConfig accepts the same malformed shapes without throwing.
    // updateConfig も同じ不正な形を例外なしで受け付ける。
    expect(() => view.updateConfig(excludeMalformed)).not.toThrow();
  });

  // 【補足】teardown()（/mcp disable やセッション終了時に呼ばれる）は 3 つのレジストリすべてから
  // このサーバー分の登録を消す。2 回呼んでも安全（冪等: idempotent）であること。
  it('teardown drops all three registries (idempotent across calls)', () => {
    const { view, tools, prompts, resources } = mkView();
    view.applyTools([mkTool('srv', 'foo')]);
    view.applyPrompts([mkPrompt('p1')]);
    view.applyResources([mkResource('file:///a')]);

    view.teardown();
    view.teardown(); // idempotent （冪等: 何度呼んでも同じ結果）

    expect(tools.removeMcpToolsByServer).toHaveBeenLastCalledWith('srv');
    expect(prompts.removePromptsByServer).toHaveBeenLastCalledWith('srv');
    expect(resources.removeResourcesByServer).toHaveBeenLastCalledWith('srv');
  });
});

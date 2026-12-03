/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildLazyMcpCatalogText,
  buildLazyMcpDeltaText,
  lazyMcpToolPrefix,
  type LazyMcpServerSnapshot,
} from '../tool-list-text.js';
import { LAZY_MCP_TEXT_MAX_CHARS } from '../constants.js';
import { buildMcpToolName } from '../../../mcp/tools/mcp-tool.js';

// 【補足】このファイルの役割: tool-list-text.ts が生成する「遅延 MCP ツール一覧テキスト」の単体テスト。
// 遅延（lazy/deferred）モードでは MCP ツールのスキーマを LLM に送らない代わりに、
// 「どのサーバーにどんな名前のツールがあるか」をまとめた Markdown テキストを会話に添付（attachment）する。
//   - buildLazyMcpCatalogText: 全体のカタログ（初回など）
//   - buildLazyMcpDeltaText: 前回からの差分（追加・削除・直接宣言へ移ったツール）
// attachments/generators/mcp-lazy-generator.ts から呼ばれ、システム側のメッセージとして LLM に渡る。
// 検証の中心は「上限 LAZY_MCP_TEXT_MAX_CHARS（1 万文字）以内に収めつつ、全サーバーを公平に見せる」こと、
// そして CodeMode の有無で案内文（mcp_list 等のメタツールか、スクリプト内の searchTools か）を切り替えること。

// 【補足】テスト用のサーバースナップショットを作るヘルパー。ツール名は本番と同じ buildMcpToolName で
// 'mcp__<サーバー>__<ツール>' 形式の修飾名にする。extra で description / instructions を足せる。
function server(
  serverName: string,
  tools: string[],
  extra: Partial<LazyMcpServerSnapshot> = {},
): LazyMcpServerSnapshot {
  return {
    serverName,
    toolNames: tools.map((tool) => buildMcpToolName(serverName, tool)),
    ...extra,
  };
}

/** Tool names listed under `serverName`'s header in a rendered catalog. （生成済みカタログ中で `serverName` の見出しの下に列挙されたツール名を返す） */
// 【補足】テキストを行に分け、`- **<サーバー名>**` の見出し行を探し、次の見出しまでの間で
// ツール接頭辞で始まる行を見つけたら ', ' で分割して返す。見つからなければ空配列。
function toolLine(text: string, serverName: string): string[] {
  const lines = text.split('\n');
  const prefix = lazyMcpToolPrefix(serverName);
  let index = lines.findIndex((line) =>
    line.startsWith(`- **${serverName}**`),
  );
  while (++index < lines.length && !lines[index].startsWith('- **')) {
    const line = lines[index].trim();
    if (line.startsWith(prefix)) return line.split(', ');
  }
  return [];
}

describe('buildLazyMcpCatalogText', () => {
  it('returns null when no server contributes tools', () => {
    expect(buildLazyMcpCatalogText([])).toBeNull();
    expect(buildLazyMcpCatalogText([server('empty', [])])).toBeNull();
  });

  // 【補足】基本形の検証。各サーバーについて「ツール数・接頭辞・説明（instructions の 1 行目だけ）・
  // ツール名（アルファベット順）」が並び、メタツールの使い方や「この一覧は以前のものを置き換える」
  // 「空の結果はサーバー未設定を意味しない」といった LLM 向けの注意書きが入ること。
  // 全ツールを列挙できている場合は「一部のみ列挙」の注意書きは出さない。
  it('lists each server with tool count, prefix, description and qualified names', () => {
    const text = buildLazyMcpCatalogText([
      server('weather', ['forecast', 'current']),
      server('db', ['query'], { instructions: 'Query the read-replica.\nMore.' }),
    ])!;
    expect(text).toContain('mcp_list');
    expect(text).toContain('mcp_get');
    expect(text).toContain('mcp_call');
    expect(text).toContain(
      '- **weather** (2 tools) — prefix `mcp__weather__`',
    );
    expect(text).toContain('- **db** (1 tool) — prefix `mcp__db__`');
    expect(text).toContain('  Query the read-replica.');
    expect(text).not.toContain('More.');
    expect(toolLine(text, 'weather')).toEqual([
      'mcp__weather__current',
      'mcp__weather__forecast',
    ]);
    expect(text).toContain('supersedes earlier MCP listings');
    expect(text).toContain(
      'An empty result does not mean a server is unconfigured',
    );
    expect(text).toContain(
      'Deferred tool schemas are not preloaded; fetch each with ' +
        '`mcp_get({ toolName })` before `mcp_call` unless an earlier result for it ' +
        'is still in your context.',
    );
    expect(text).not.toContain('do not guess arguments');
    expect(text).not.toContain('list only some of their tools');
  });

  it('prefers the configured description over server instructions', () => {
    const text = buildLazyMcpCatalogText([
      server('db', ['query'], {
        description: 'Analytics warehouse',
        instructions: 'Handshake instructions',
      }),
    ])!;
    expect(text).toContain('  Analytics warehouse');
    expect(text).not.toContain('Handshake instructions');
  });

  // 【補足】入力順に関係なく同じテキストになること。テキストが毎回変わると、LLM API の
  // プロンプトキャッシュ（同じ前置き部分を再利用してコスト削減する仕組み）が効かなくなるため。
  it('is stable regardless of input order', () => {
    const a = buildLazyMcpCatalogText([
      server('b', ['y', 'x']),
      server('a', ['z']),
    ]);
    const b = buildLazyMcpCatalogText([
      server('a', ['z']),
      server('b', ['x', 'y']),
    ]);
    expect(a).toEqual(b);
  });

  // 【補足】400 ツールの巨大サーバーがあっても文字数上限内に収め、小さいサーバーのツールは全部表示する。
  // 巨大サーバーは一部だけ表示して「(400 tools, N shown)」と明記し、一部のみの列挙である旨の注意書きを付ける。
  it('a server with many tools cannot crowd out the others', () => {
    const big = Array.from(
      { length: 400 },
      (_, i) => `operation_${i.toString().padStart(4, '0')}`,
    );
    const text = buildLazyMcpCatalogText([
      server('aaa-large', big),
      server('zzz-small', ['read', 'write', 'list']),
    ])!;
    expect(text.length).toBeLessThanOrEqual(LAZY_MCP_TEXT_MAX_CHARS);
    expect(toolLine(text, 'zzz-small')).toHaveLength(3);
    expect(text).toContain('- **zzz-small** (3 tools) — prefix');
    const shown = toolLine(text, 'aaa-large').length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(400);
    expect(text).toContain(`(400 tools, ${shown} shown)`);
    expect(text).toContain('list only some of their tools');
  });

  // 【補足】表示枠はサーバー間で 1 つずつ交互に（ラウンドロビン）割り当て、各サーバー内では名前の短い順に採る。
  // 結果として両サーバーの表示件数の差は高々 1、最も短い 'x' は必ず含まれる。
  it('takes tools round-robin across servers, shorter names first', () => {
    const names = (tag: string) =>
      Array.from({ length: 300 }, (_, i) => `${tag}_tool_${i}`);
    const text = buildLazyMcpCatalogText([
      server('alpha', [...names('a'), 'x']),
      server('beta', names('b')),
    ])!;
    const alpha = toolLine(text, 'alpha');
    const beta = toolLine(text, 'beta');
    expect(alpha).toContain('mcp__alpha__x');
    expect(Math.abs(alpha.length - beta.length)).toBeLessThanOrEqual(1);
    expect(alpha.length).toBeLessThan(301);
  });

  // 【補足】説明文に使える文字数をサーバー数で均等に分け、30 サーバーすべてが同じ長さの説明を持つこと。
  // マルチバイト文字（'说明'）でも上限を超えないことを確認している。
  it('splits the description budget evenly so every server keeps one', () => {
    const servers = Array.from({ length: 30 }, (_, i) =>
      server(`server_${i}`, ['read'], { instructions: '说明'.repeat(400) }),
    );
    const text = buildLazyMcpCatalogText(servers)!;
    expect(text.length).toBeLessThanOrEqual(LAZY_MCP_TEXT_MAX_CHARS);
    const descriptions = text
      .split('\n')
      .filter((line) => line.startsWith('  说明'));
    expect(descriptions).toHaveLength(30);
    expect(new Set(descriptions.map((line) => line.length)).size).toBe(1);
  });

  // 【補足】500 サーバーで見出し行すら入りきらない場合は、末尾のサーバーを省いて
  // 「… N more servers not listed.」と件数を示す。重要な注意書き（一覧の置き換え）は残す。
  it('omits trailing servers when even the headers do not fit', () => {
    const servers = Array.from({ length: 500 }, (_, i) =>
      server(`server_${i.toString().padStart(4, '0')}`, ['read'], {
        instructions: 'optional-description',
      }),
    );
    const text = buildLazyMcpCatalogText(servers)!;
    expect(text.length).toBeLessThanOrEqual(LAZY_MCP_TEXT_MAX_CHARS);
    const rows = text.split('\n').filter((line) => line.startsWith('- **'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(500);
    expect(text).toContain(
      `- … ${500 - rows.length} more servers not listed.`,
    );
    expect(text).toContain('supersedes earlier MCP listings');
  });

  // 【補足】非 ASCII のサーバー名（'钉钉日志' = DingTalk のログ）はツール名に使える形へ正規化される。
  // 表示する接頭辞が実際のツール名の接頭辞と一致していないと、LLM が誤った名前で呼んでしまう。
  it('uses the normalized server segment as the prefix', () => {
    const snapshot = server('钉钉日志', ['search']);
    const text = buildLazyMcpCatalogText([snapshot])!;
    const prefix = lazyMcpToolPrefix('钉钉日志');
    expect(snapshot.toolNames[0].startsWith(prefix)).toBe(true);
    expect(text).toContain(`prefix \`${prefix}\``);
  });
});

// 【補足】差分テキスト。引数は (現在のサーバー一覧, 追加されたツール名, 削除されたツール名, オプション)。
// 変化が無ければ null（添付しない）。会話の途中で MCP サーバーの接続・切断が起きたときに使われる。
describe('buildLazyMcpDeltaText', () => {
  it('returns null when nothing changed', () => {
    expect(buildLazyMcpDeltaText([server('a', ['x'])], [], [])).toBeNull();
  });

  // 【補足】既知サーバーに追加されたツールだけを列挙し、既存ツールや説明は繰り返さない（トークン節約）。
  // 「以前のツールも引き続き使える」旨は明記する。
  it('lists new tools on a known server without repeating its description', () => {
    const current = server('repo', ['read', 'search'], {
      instructions: 'Repository tools',
    });
    const text = buildLazyMcpDeltaText([current], ['mcp__repo__search'], [])!;
    expect(text).toContain('remain available');
    expect(text).toContain('- **repo** (1 new) — prefix `mcp__repo__`');
    expect(text).toContain('  mcp__repo__search');
    expect(text).not.toContain('mcp__repo__read');
    expect(text).not.toContain('Repository tools');
    expect(text).not.toContain('No longer available');
    expect(text).toContain('the same way as for the others');
  });

  it('describes a newly connected server', () => {
    const fresh = server('docs', ['find'], { description: 'Team docs' });
    const text = buildLazyMcpDeltaText(
      [server('repo', ['read']), fresh],
      fresh.toolNames,
      [],
    )!;
    expect(text).toContain('- **docs** (1 new)');
    expect(text).toContain('  Team docs');
  });

  // 【補足】サーバーごと消えたツールは `mcp__gone__*` の 1 行にまとめ、サーバーが残っている場合の
  // 個別削除（mcp__repo__write）は 1 件ずつ列挙する。LLM に「もう呼ぶな」と明示するため。
  it('collapses a vanished server and lists individual removals', () => {
    const text = buildLazyMcpDeltaText(
      [server('repo', ['read'])],
      [],
      ['mcp__repo__write', 'mcp__gone__a', 'mcp__gone__b'],
    )!;
    expect(text).toContain('## No longer available — do not call these');
    expect(text).toContain('`mcp__gone__*` (server disconnected or removed)');
    expect(text).toContain('- mcp__repo__write');
    expect(text).not.toContain('Newly available');
    expect(text).not.toContain('do not guess arguments');
  });

  // 【補足】遅延一覧から消えたツールのうち、declaredNames に含まれるもの（設定変更などで LLM に直接宣言される
  // ようになったもの）は「削除」ではなく「ツール一覧に移った、直接呼べ」として別見出しで報告する。
  it('reports tools that moved to the tool list apart from removed ones', () => {
    const text = buildLazyMcpDeltaText(
      [server('repo', ['read'])],
      [],
      ['mcp__docs__find', 'mcp__gone__a', 'mcp__repo__write'],
      { declaredNames: new Set(['mcp__docs__find', 'mcp__repo__write']) },
    )!;
    expect(text).toContain(
      '## Now in your tool list — call these directly\n- `mcp__docs__*`\n- mcp__repo__write',
    );
    expect(text).toContain(
      '## No longer available — do not call these\n- `mcp__gone__*` (server disconnected or removed)',
    );
  });

  // 【補足】遅延ツールがすべて直接宣言に移っただけなら、遅延サーバーが 0 件でも「接続が無い」とは書かない。
  it('does not report a disconnection when every deferred tool became declared', () => {
    const text = buildLazyMcpDeltaText([], [], ['mcp__docs__find'], {
      codeMode: true,
      declaredNames: new Set(['mcp__docs__find']),
    })!;
    expect(text).toContain('- `mcp__docs__*`');
    expect(text).not.toContain('No longer available');
    expect(text).not.toContain('No MCP servers are connected');
    expect(text).not.toContain('inside CodeMode');
  });

  it('notes when no server is connected any more', () => {
    const text = buildLazyMcpDeltaText([], [], ['mcp__code__x'])!;
    expect(text).toContain('`mcp__code__*`');
    expect(text).toContain('No MCP servers are connected right now');
  });

  // 【補足】差分が大きすぎる場合の段階的な縮約:
  //   1. ツール名を省いてサーバーごとの件数だけにする（「(2000 new)」＋ mcp_list で探すよう案内）
  //   2. それでも入らなければ全体の要約（「2000 tools were removed.」）にする
  it('folds to per-server counts, then a summary, to stay within budget', () => {
    const many = server(
      'big',
      Array.from({ length: 2000 }, (_, i) => `tool_${i}`),
    );
    const counts = buildLazyMcpDeltaText([many], many.toolNames, [])!;
    expect(counts.length).toBeLessThanOrEqual(LAZY_MCP_TEXT_MAX_CHARS);
    expect(counts).toContain('- **big** (2000 new)');
    expect(counts).not.toContain('mcp__big__tool_1,');
    expect(counts).toContain('mcp_list({ server: "<server>" })');

    const gone = Array.from(
      { length: 2000 },
      (_, i) => `mcp__server_${i}__tool`,
    );
    const summary = buildLazyMcpDeltaText([], [], gone)!;
    expect(summary.length).toBeLessThanOrEqual(LAZY_MCP_TEXT_MAX_CHARS);
    expect(summary).toContain('2000 tools were removed.');
  });
});

// 【補足】CodeMode の有無による案内文の切り替え。CodeMode があるエージェントにはメタツール
// （mcp_list / mcp_get / mcp_call）ではなく、CodeMode スクリプト内の searchTools / describeNamespace /
// tools[name](args) で探して呼ぶよう案内する。案内の食い違いがあると LLM は存在しないツールを呼んでしまう。
describe('lazy MCP catalog — discovery', () => {
  // 【補足】カタログ・差分・削除要約のどの縮約形でも、CodeMode 用の案内が上限内に収まり、
  // メタツール名が混ざらないこと。
  it('keeps CodeMode discovery instructions within budget for partial catalogs and folded deltas', () => {
    const many = server(
      'big',
      Array.from({ length: 2000 }, (_, i) => `tool_${i}`),
    );
    const options = { codeMode: true };
    const catalog = buildLazyMcpCatalogText([many], options)!;
    const delta = buildLazyMcpDeltaText([many], many.toolNames, [], options)!;
    const gone = Array.from({ length: 2000 }, (_, i) => `mcp__server_${i}__tool`);
    const removed = buildLazyMcpDeltaText([], [], gone, options)!;

    expect(catalog).toContain('list only some of their tools');
    expect(delta).toContain('Tool names are omitted');
    expect(removed).toContain('2000 tools were removed');
    for (const text of [catalog, delta, removed]) {
      expect(text.length).toBeLessThanOrEqual(LAZY_MCP_TEXT_MAX_CHARS);
      expect(text).not.toMatch(/mcp_list|mcp_get|mcp_call/);
      expect(text).not.toContain('do not guess arguments');
      expect(text).toContain('CodeMode');
    }
  });

  // 【補足】codeMode オプションなし（CodeMode の only モードでは lazy 自体が無効になるため、この経路は
  // CodeMode を持たないエージェント向け）ではメタツールを直接使うよう案内し、`mcp.` 形式の記法は使わない。
  it('uses direct meta tools because only mode disables lazy loading', () => {
    const servers = [{ serverName: 'weather', toolNames: ['mcp__weather__a'] }];
    const text = buildLazyMcpCatalogText(servers)!;
    expect(text).toContain('mcp_list');
    expect(text).toContain('mcp_get');
    expect(text).toContain('mcp_call');
    expect(text).not.toContain('mcp.');
    expect(
      buildLazyMcpDeltaText([], [], ['mcp__old__tool']),
    ).toContain('No MCP servers are connected right now');
  });

  // 【補足】CodeMode ありの場合の案内文の具体的な中身と、設定上の description が
  // サーバーのハンドシェイク時の instructions より優先されることを確認する。
  it('points agents with CodeMode at script discovery and prefers configured descriptions', () => {
    const servers = [
      {
        serverName: 'weather',
        description: 'Forecasts by city',
        instructions: 'Long handshake instructions',
        toolNames: ['mcp__weather__a'],
      },
    ];
    const text = buildLazyMcpCatalogText(servers, { codeMode: true })!;
    expect(text).toContain('callable only inside CodeMode');
    expect(text).toContain('searchTools(query, {namespace, format:"compact"})');
    expect(text).toContain('describeNamespace(server)');
    expect(text).toContain('tools[name](args)');
    expect(text).toContain('Forecasts by city');
    expect(text).not.toContain('Long handshake instructions');
    expect(text).not.toContain('do not guess arguments');
    expect(text).not.toMatch(/mcp_list|mcp_get|mcp_call|lazy-loading/);
    expect(
      buildLazyMcpDeltaText([], [], ['mcp__old__tool'], {
        codeMode: true,
      }),
    ).toContain('No MCP servers are connected right now');
  });
});

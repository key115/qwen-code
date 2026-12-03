/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lazy MCP モードで、モデルに「どの MCP サーバー・ツールが使えるか」を
// 知らせるリマインダー本文（Markdown 文字列）を組み立てる。
// - buildLazyMcpCatalogText(): 全体カタログ（初回や全量再送時）
// - buildLazyMcpDeltaText(): 前回通知からの差分（追加・削除）だけを伝える更新文
// 呼び出し元: attachments/generators/mcp-lazy-generator.ts（会話にアタッチメントとして差し込む）。
// どちらも LAZY_MCP_TEXT_MAX_CHARS（約 1 万文字）以内に収めるよう、情報量を段階的に削る。
// 通常モード（mcp_list/mcp_get/mcp_call を使う）とコードモード（スクリプト内から呼ぶ）で案内文を切り替える。

import {
  LAZY_MCP_SERVER_DESC_MAX_CHARS,
  LAZY_MCP_TEXT_MAX_CHARS,
} from './constants.js';
import { truncateString } from '../../utils/textUtils.js';
import {
  MCP_QUALIFIED_NAME_SEPARATOR,
  MCP_TOOL_PREFIX,
  normalizeMcpSegment,
} from '../../mcp/tools/mcp-names.js';

/**
 * Snapshot of a connected MCP server's contribution that the lazy mode
 * surfaces to the model via the `mcp_lazy_tools_delta` attachment.
 *
 * 日本語
 * 接続中の MCP サーバーが提供するもののスナップショット。lazy モードではこれを
 * `mcp_lazy_tools_delta` アタッチメント経由でモデルに見せる。
 */
export interface LazyMcpServerSnapshot {
  serverName: string;
  /** User-configured server description; preferred over `instructions`. （ユーザーが設定したサーバーの説明。`instructions` より優先される） */
  description?: string;
  /** Server's `instructions` from the MCP handshake, if any. （MCP のハンドシェイクでサーバーから受け取った `instructions`（あれば）） */
  instructions?: string;
  /** Fully qualified `mcp__server__tool` names this server provides. （このサーバーが提供するツールの完全修飾名 `mcp__server__tool` の一覧） */
  toolNames: string[];
}

export interface LazyMcpTextOptions {
  /** The agent reaches deferred tools inside CodeMode; the meta tools are hidden from it. （エージェントは遅延ツールに CodeMode 内から到達する。メタツールはそのエージェントには隠される） */
  codeMode?: boolean;
}

export interface LazyMcpDeltaOptions extends LazyMcpTextOptions {
  /** MCP tools declared to the model now; a removed name found here moved to the tool list. （現在モデルに直接宣言されている MCP ツール。削除された名前がここにあれば、それは「消えた」のではなくツール一覧へ移ったことを意味する） */
  declaredNames?: ReadonlySet<string>;
}

// 【補足】モード別の案内文（プロンプトの一部）。direct は mcp_list/mcp_get/mcp_call を使う通常モード、
// codeMode は CodeMode スクリプト内の searchTools/describeNamespace/tools[name] を使うモード。
// 文言を変えるとモデルの挙動が変わるので、文字列は変更しないこと。
const DISCOVERY_COPY = {
  direct: {
    lead: 'Use these three meta tools to discover and invoke them:',
    bullets: [
      '  • `mcp_list({ keyword?, server?, includeDescription? })` — search or list tools.',
      "  • `mcp_get({ toolName })` — fetch a tool's input schema.",
      '  • `mcp_call({ toolName, arguments })` — invoke a tool by its ' +
        'fully-qualified `mcp__server__tool` name.',
    ],
    fallback: 'mcp_list/mcp_get/mcp_call.',
    discover: 'mcp_list',
    listServer:
      'call `mcp_list({ server: "<server>" })`.',
    invoke: 'mcp_get / mcp_call',
    schemaRule:
      'Deferred tool schemas are not preloaded; fetch each with ' +
      '`mcp_get({ toolName })` before `mcp_call` unless an earlier result for it ' +
      'is still in your context.',
  },
  codeMode: {
    lead: 'They are callable only inside CodeMode scripts.',
    bullets: [
      'Use a server name below as namespace in `searchTools(query, {namespace, format:"compact"})`. For a request naming one server, keep verification on that server too.',
      'Use `describeNamespace(server)` to see the full list of callable names on that server.',
    ],
    fallback: 'tools[name](args) inside CodeMode.',
    discover: 'searchTools in CodeMode',
    listServer: 'call `await describeNamespace(server)` inside CodeMode.',
    invoke: 'describeTool / tools[name](args) inside CodeMode',
  },
};

/** Qualified-name prefix every tool of `serverName` starts with. （`serverName` の全ツールが共通して持つ完全修飾名の接頭辞。例: `mcp__weather__`） */
export function lazyMcpToolPrefix(serverName: string): string {
  return `${MCP_TOOL_PREFIX}${normalizeMcpSegment(serverName)}${MCP_QUALIFIED_NAME_SEPARATOR}`;
}

// 【補足】サーバーの 1 行要約。ユーザー設定の説明を優先し、無ければ instructions を使い、その 1 行目だけを返す。
// `||` は空文字列も「無し」とみなす（`??` は null/undefined だけ）。
function serverSummary(server: LazyMcpServerSnapshot): string {
  const text = server.description?.trim() || server.instructions || '';
  return (text.split('\n', 1)[0] ?? '').trim();
}

// 【補足】ツール数ラベル。全部表示なら "5 tools"、一部なら "5 tools, 2 shown"、0 件表示なら "5 tools, none shown"。
function countLabel(total: number, shown: number): string {
  const tools = total === 1 ? '1 tool' : `${total} tools`;
  if (shown === total) return tools;
  return shown === 0 ? `${tools}, none shown` : `${tools}, ${shown} shown`;
}

// 【補足】サーバー 1 件分の見出し行。例: - **weather** (3 tools) — prefix `mcp__weather__`
function serverHeader(
  server: LazyMcpServerSnapshot,
  label: string,
): string {
  return `- **${server.serverName}** (${label}) — prefix \`${lazyMcpToolPrefix(server.serverName)}\``;
}

/** Longest header the server can end up with, whatever number of tools is shown. （表示ツール数がいくつになっても、このサーバーの見出しが取りうる最長の長さ） */
// 【補足】予算計算で見出しの長さを先に確保しておくため、"none shown" と "N-1 shown" の長い方を使う。
function reservedHeaderLength(server: LazyMcpServerSnapshot): number {
  const total = server.toolNames.length;
  return Math.max(
    serverHeader(server, countLabel(total, 0)).length,
    serverHeader(server, countLabel(total, Math.max(0, total - 1))).length,
  );
}

const DESCRIPTION_INDENT = '\n  ';
const TOOLS_INDENT = '\n  ';
const TOOLS_SEPARATOR = ', ';

/**
 * 完整目录：每个服务器必有表头（工具数 + 名称前缀），描述平均分预算，
 * 工具名按服务器轮流、名字短的优先取，避免工具多的服务器挤掉其他服务器。
 *
 * 日本語
 * 完全なカタログ: 各サーバーには必ず見出し（ツール数 + 名前の接頭辞）を付け、説明文には予算を
 * 均等に割り振る。ツール名はサーバー間で順番に（ラウンドロビンで）、名前の短いものから優先して
 * 取り込み、ツールの多いサーバーが他のサーバーの枠を奪わないようにする。
 *
 * 【補足】文字数予算（LAZY_MCP_TEXT_MAX_CHARS）内に収める手順:
 * 1. ツールを持つサーバーを名前順に並べる（0 件なら null）。
 * 2. 固定部分（導入文・注記・フッター）+ 各サーバーの見出しの長さ（骨格）が予算に収まるまで、
 *    末尾のサーバーを削る（削った分は「… N more servers」の 1 行にまとめる）。
 * 3. 残り予算の半分を上限に、サーバーごとの説明文を均等割り（最大 LAZY_MCP_SERVER_DESC_MAX_CHARS）で付ける。
 * 4. 残り予算でツール名をラウンドロビンで 1 個ずつ追加する。入らない名前は飛ばし、
 *    どのサーバーも追加できなくなったら終了。
 * 5. 全サーバー・全ツールを載せられなかった場合だけ「一部のみ表示」の注記を付ける。
 */
export function buildLazyMcpCatalogText(
  servers: readonly LazyMcpServerSnapshot[],
  options?: LazyMcpTextOptions,
): string | null {
  const sorted = servers
    .filter((server) => server.toolNames.length > 0)
    .sort((a, b) => a.serverName.localeCompare(b.serverName));
  if (sorted.length === 0) return null;

  const { lead, bullets, fallback, discover, listServer } = options?.codeMode
    ? DISCOVERY_COPY.codeMode
    : DISCOVERY_COPY.direct;
  const intro = [
    (options?.codeMode ? '' : 'MCP lazy-loading is active. ') +
      'Some MCP tools are deferred and are not directly ' +
      `exposed in your tool list. ${lead}`,
    '',
    ...bullets,
  ].join('\n');
  const footer = [
    'Call MCP tools directly only when they are exposed in your tool list; ' +
      `otherwise use ${fallback}`,
    ...(options?.codeMode ? [] : [DISCOVERY_COPY.direct.schemaRule]),
    'This catalog supersedes earlier MCP listings. Later reminders only announce changes. ' +
      `Use ${discover} for current discovery. An empty result does not mean a server is unconfigured.`,
  ].join('\n');
  const partialHint =
    'Servers marked "shown" list only some of their tools. To see all tools of a server, ' +
    listServer;
  const fixed = `${intro}\n\n## MCP servers\n\n${partialHint}\n\n${footer}`;
  const omittedLine = (count: number) =>
    `- … ${count} more servers not listed. Use ${discover} to discover their tools.`;
  const skeletonLength = (kept: number) =>
    fixed.length +
    sorted
      .slice(0, kept)
      .reduce((sum, server) => sum + reservedHeaderLength(server) + 1, 0) +
    (kept < sorted.length ? omittedLine(sorted.length - kept).length + 1 : 0);

  // 【補足】手順 2: 骨格が予算に収まるサーバー数 kept を求める。
  let kept = sorted.length;
  while (kept > 0 && skeletonLength(kept) > LAZY_MCP_TEXT_MAX_CHARS) kept--;
  const listed = sorted.slice(0, kept);
  let remaining = LAZY_MCP_TEXT_MAX_CHARS - skeletonLength(kept);

  // 【補足】手順 3: 説明文。1 サーバーあたり「残り予算 / 2 / サーバー数 - インデント長」と上限の小さい方。
  // 3 文字以下しか割り当てられないなら（'...' しか入らないので）説明は付けない。
  const descriptions = new Map<LazyMcpServerSnapshot, string>();
  if (listed.length > 0) {
    const perServer = Math.min(
      LAZY_MCP_SERVER_DESC_MAX_CHARS,
      Math.floor(remaining / 2 / listed.length) - DESCRIPTION_INDENT.length,
    );
    if (perServer > 3) {
      for (const server of listed) {
        const summary = serverSummary(server);
        if (!summary) continue;
        const text = truncateString(summary, perServer - 3, '...');
        descriptions.set(server, text);
        remaining -= DESCRIPTION_INDENT.length + text.length;
      }
    }
  }

  // 【補足】手順 4: サーバーごとに「短い名前順」の待ち行列を作り、各周回で 1 個ずつ取る。
  // cost は名前の長さ + 区切り（そのサーバー最初の 1 個なら改行インデント、以降は ', '）。
  // 予算に入らない場合は continue でそのサーバーを stillActive に入れず、以降の周回から外す。
  const selected = new Map<LazyMcpServerSnapshot, Set<string>>(
    listed.map((server) => [server, new Set<string>()]),
  );
  const queues = listed.map((server) => ({
    server,
    order: [...server.toolNames].sort(
      (a, b) => a.length - b.length || a.localeCompare(b),
    ),
    next: 0,
  }));
  let active = queues;
  while (active.length > 0) {
    const stillActive: typeof queues = [];
    for (const queue of active) {
      const name = queue.order[queue.next];
      const picked = selected.get(queue.server)!;
      const cost =
        name.length +
        (picked.size === 0 ? TOOLS_INDENT.length : TOOLS_SEPARATOR.length);
      if (cost > remaining) continue;
      picked.add(name);
      remaining -= cost;
      queue.next++;
      if (queue.next < queue.order.length) stillActive.push(queue);
    }
    active = stillActive;
  }

  const complete =
    kept === sorted.length &&
    listed.every(
      (server) => selected.get(server)!.size === server.toolNames.length,
    );
  const blocks = listed.map((server) => {
    const picked = [...selected.get(server)!].sort((a, b) =>
      a.localeCompare(b),
    );
    let block = serverHeader(
      server,
      countLabel(server.toolNames.length, picked.length),
    );
    const description = descriptions.get(server);
    if (description) block += DESCRIPTION_INDENT + description;
    if (picked.length > 0)
      block += TOOLS_INDENT + picked.join(TOOLS_SEPARATOR);
    return block;
  });
  if (kept < sorted.length) blocks.push(omittedLine(sorted.length - kept));

  return [
    intro,
    `## MCP servers\n${blocks.join('\n')}`,
    ...(complete ? [] : [partialHint]),
    footer,
  ].join('\n\n');
}

/** Server segment of a qualified name, or undefined when it is not one. （完全修飾名のサーバー部分。完全修飾名でなければ undefined） */
// 【補足】例: `mcp__weather__forecast` → `weather`
function serverSegment(qualifiedName: string): string | undefined {
  if (!qualifiedName.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const rest = qualifiedName.slice(MCP_TOOL_PREFIX.length);
  const end = rest.indexOf(MCP_QUALIFIED_NAME_SEPARATOR);
  return end > 0 ? rest.slice(0, end) : undefined;
}

/**
 * 增量提醒：只说明相对已告知目录的新增与移除。放不下时逐级折叠
 * （工具名 → 每个服务器的数量 → 总数），保证不超过预算。
 * 离开延迟目录的工具分两种：改为直接声明的仍可调用，其余才是不可用。
 *
 * 日本語
 * 差分リマインダー: すでに伝えたカタログに対する追加と削除だけを説明する。予算に収まらない場合は
 * 段階的に折りたたみ（ツール名 → サーバーごとの件数 → 総数）、予算を超えないことを保証する。
 * 遅延カタログから外れたツールは 2 種類ある: 直接宣言に切り替わったものは引き続き呼べ、
 * それ以外だけが利用不可である。
 *
 * 【補足】戻り値は Markdown 文字列。追加も削除も無ければ null（通知不要）。
 * render() を 'full'（名前を全部）→ 'counts'（件数のみ）の順に試し、予算内に収まった最初のものを返す。
 * どちらも収まらなければ 'summary'（総数だけ）を返す。
 */
export function buildLazyMcpDeltaText(
  servers: readonly LazyMcpServerSnapshot[],
  addedNames: readonly string[],
  removedNames: readonly string[],
  options?: LazyMcpDeltaOptions,
): string | null {
  if (addedNames.length === 0 && removedNames.length === 0) return null;
  const { discover, listServer, invoke } = options?.codeMode
    ? DISCOVERY_COPY.codeMode
    : DISCOVERY_COPY.direct;
  const added = new Set(addedNames);
  const sorted = [...servers].sort((a, b) =>
    a.serverName.localeCompare(b.serverName),
  );
  const addedGroups = sorted
    .map((server) => ({
      server,
      names: server.toolNames
        .filter((name) => added.has(name))
        .sort((a, b) => a.localeCompare(b)),
    }))
    .filter((group) => group.names.length > 0);

  const liveSegments = new Set(
    servers.map((server) => normalizeMcpSegment(server.serverName)),
  );
  // A server with no deferred tools left collapses to its prefix.
  // 遅延ツールが 1 つも残っていない（＝もう接続一覧にない）サーバーは、`mcp__server__*` の接頭辞 1 行にまとめる。
  const groupByServer = (names: readonly string[]) => {
    const segments = new Set<string>();
    const tools: string[] = [];
    for (const name of names) {
      const segment = serverSegment(name);
      if (segment !== undefined && !liveSegments.has(segment))
        segments.add(segment);
      else tools.push(name);
    }
    return {
      count: names.length,
      servers: [...segments].map(
        (segment) =>
          `${MCP_TOOL_PREFIX}${segment}${MCP_QUALIFIED_NAME_SEPARATOR}*`,
      ),
      tools,
    };
  };
  // 【補足】削除された名前を、直接宣言へ移ったもの（moved）と本当に使えなくなったもの（gone）に振り分ける。
  const declared = options?.declaredNames;
  const movedNames: string[] = [];
  const goneNames: string[] = [];
  for (const name of [...removedNames].sort((a, b) => a.localeCompare(b)))
    (declared?.has(name) ? movedNames : goneNames).push(name);
  const departures = [
    {
      group: groupByServer(movedNames),
      title: 'Now in your tool list — call these directly',
      summary: 'moved to your tool list.',
      serverNote: '',
      counts: 'on servers that still have deferred tools.',
    },
    {
      group: groupByServer(goneNames),
      title: 'No longer available — do not call these',
      summary: `were removed. Rediscover with ${discover} before calling a tool from an earlier listing.`,
      serverNote: ' (server disconnected or removed)',
      counts: `on still-connected servers. Rediscover with ${discover} before calling them.`,
    },
  ];

  const head =
    'MCP tool catalog update. Tools from earlier MCP reminders remain available ' +
    'unless listed as removed below.';
  let tail: string | undefined;
  if (addedGroups.length > 0)
    tail = `Use ${invoke} for these tools the same way as for the others.`;
  // The deferred snapshot being empty says nothing about servers whose tools are declared.
  // 遅延スナップショットが空でも、ツールが直接宣言されているサーバーについては何も分からない
  // （だから declared が空のときだけ「接続中のサーバーなし」と伝える）。
  else if (servers.length === 0 && !declared?.size)
    tail =
      'No MCP servers are connected right now. MCP tools will appear when a server reconnects.';

  const render = (detail: 'full' | 'counts' | 'summary') => {
    const sections: string[] = [head];
    if (addedGroups.length > 0) {
      if (detail === 'summary') {
        sections.push(
          `## Newly available\n${addedNames.length} new tools on ${addedGroups.length} servers. Use ${discover} to discover them.`,
        );
      } else {
        const lines = addedGroups.map(({ server, names }) => {
          const isNewServer = names.length === server.toolNames.length;
          let line = `- **${server.serverName}** (${names.length} new) — prefix \`${lazyMcpToolPrefix(server.serverName)}\``;
          const summary = isNewServer ? serverSummary(server) : '';
          if (summary)
            line +=
              DESCRIPTION_INDENT +
              truncateString(summary, LAZY_MCP_SERVER_DESC_MAX_CHARS - 3, '...');
          if (detail === 'full')
            line += TOOLS_INDENT + names.join(TOOLS_SEPARATOR);
          return line;
        });
        if (detail === 'counts')
          lines.push(
            `Tool names are omitted to save space. To see all tools of a server, ${listServer}`,
          );
        sections.push(`## Newly available\n${lines.join('\n')}`);
      }
    }
    for (const { group, title, summary, serverNote, counts } of departures) {
      if (group.count === 0) continue;
      const lines: string[] = [];
      if (detail === 'summary') {
        lines.push(`${group.count} tools ${summary}`);
      } else {
        for (const pattern of group.servers)
          lines.push(`- \`${pattern}\`${serverNote}`);
        if (group.tools.length > 0)
          lines.push(
            detail === 'full'
              ? `- ${group.tools.join(TOOLS_SEPARATOR)}`
              : `- ${group.tools.length} tools ${counts}`,
          );
      }
      sections.push(`## ${title}\n${lines.join('\n')}`);
    }
    if (tail) sections.push(tail);
    return sections.join('\n\n');
  };

  // 【補足】`as const` で配列をリテラル型 ('full' | 'counts') の読み取り専用タプルとして扱い、render() の引数型に合わせる。
  for (const detail of ['full', 'counts'] as const) {
    const text = render(detail);
    if (text.length <= LAZY_MCP_TEXT_MAX_CHARS) return text;
  }
  return render('summary');
}

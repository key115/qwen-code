/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';

// 【補足】このファイルの役割: Mermaid 図のソースを、外部ツールを使わず純粋な文字列処理だけで
// 端末向けのテキスト図（罫線で描いたフローチャートや、要素の一覧）に変換する。
// 画像レンダリング（./mermaidImageRenderer.ts）が無効・失敗した場合のフォールバック表示として、
// ./MermaidDiagram.tsx から renderMermaidVisual() が呼ばれる。
// 対応状況:
//   - flowchart / graph: ノードと矢印を解析し、層（rank）ごとに並べて罫線で描画する本格的なレイアウト
//   - sequenceDiagram / classDiagram / stateDiagram / erDiagram / pie / gantt / journey: 要素を箇条書きで要約
//   - mindmap / gitGraph / requirementDiagram: インデントを保った箇条書き
//   - 未対応・解析不能: ソースをそのまま ```mermaid で表示（読めてコピーできる状態を保つ）
// 【補足】入力は LLM の出力（信頼できない文字列）なので、ANSI エスケープや制御文字を除去してから扱い、
// 行数・辺の数・1 行の長さにも上限を設けている。

// 【補足】フローチャートのノード。id は Mermaid 上の識別子、label は表示文字列、shape は枠の形。
interface FlowNode {
  id: string;
  label: string;
  shape: FlowNodeShape;
}

interface FlowEdge {
  from: FlowNode;
  to: FlowNode;
  label?: string;
}

// 【補足】変換結果。title は見出し、lines は表示する各行、warning は切り詰めやフォールバックの注意書き。
interface MermaidVisualResult {
  title: string;
  lines: string[];
  warning?: string;
}

// 【補足】ノードの枠の形。Mermaid の A[...]→rect、A{...}→diamond（分岐）、A(...)/A((...))→round。
type FlowNodeShape = 'rect' | 'diamond' | 'round';

// 【補足】有向グラフの表現。outgoing はノード ID → 出ていく辺の一覧、incomingCount は入ってくる辺の数、
// roots は入次数 0 のノード（レイアウトの起点）。
interface FlowGraph {
  nodes: Map<string, FlowNode>;
  outgoing: Map<string, FlowEdge[]>;
  incomingCount: Map<string, number>;
  roots: FlowNode[];
}

// 【補足】キャンバス上に配置済みのノード。lines は描画済みの枠の各行、x/y は左上の座標（列・行）、
// centerX/centerY は矢印の接続に使う中心座標、rank は起点からの層の深さ。
interface PositionedNode {
  node: FlowNode;
  lines: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  rank: number;
}

// 【補足】図の種類を判定する、先頭行用の正規表現群。flowchart は方向（TD/LR 等）をキャプチャする。
// LINE_COMMENT_RE は Mermaid の行コメント（%%）。
const FLOW_START_RE = /^(?:flowchart|graph)\s+([A-Za-z]{2})/i;
const SEQUENCE_START_RE = /^sequenceDiagram\b/i;
const CLASS_START_RE = /^classDiagram(?:-v2)?\b/i;
const STATE_START_RE = /^stateDiagram(?:-v2)?\b/i;
const ER_START_RE = /^erDiagram\b/i;
const GANTT_START_RE = /^gantt\b/i;
const PIE_START_RE = /^pie\b/i;
const JOURNEY_START_RE = /^journey\b/i;
const GIT_GRAPH_START_RE = /^gitGraph\b/i;
const MINDMAP_START_RE = /^mindmap\b/i;
const REQUIREMENT_START_RE = /^requirementDiagram\b/i;
const LINE_COMMENT_RE = /^%%/;
// 【補足】文字コード 45,45,62 は "-->"（Mermaid の矢印）。
// 【推測】ソース中に "-->" をリテラルで書くと別のツール（HTML コメント扱い等）に誤解釈されるのを避けるため、
// 文字コードから組み立てている。
const FLOW_ARROW_OPERATOR = String.fromCharCode(45, 45, 62);
// 【補足】プレビューの各種上限（出力行数、フローチャート／シーケンスの入力行数・辺/メッセージ数、
// ソース表示時の行数、1 行の最大長）と、フローチャートのレイアウト定数（最小キャンバス幅、ノード間隔）。
const MAX_RENDERED_LINES = 80;
const MAX_FLOWCHART_PREVIEW_LINES = 120;
const MAX_FLOWCHART_PREVIEW_EDGES = 80;
const MAX_SEQUENCE_PREVIEW_LINES = 160;
const MAX_SEQUENCE_PREVIEW_MESSAGES = 80;
const MAX_GENERIC_PREVIEW_LINES = 80;
const MAX_SOURCE_FALLBACK_LINES = 80;
const MAX_PREVIEW_SOURCE_LINE_LENGTH = 1000;
const MIN_CANVAS_WIDTH = 24;
const NODE_GAP_X = 4;
const NODE_GAP_Y = 4;
// 【補足】1 行内の「すべての」矢印演算子を探すためのグローバル正規表現（'g' フラグ）。
// A --> B --> C のような連鎖を分割するために parseFlowEdges() で使う。マッチする形:
//   - -->|ラベル|      （キャプチャ 1 がラベル）
//   - -- ラベル -->    （キャプチャ 2 がラベル）
//   - -->, ---, ==>, -.->, --x, --o （ラベル無し）
const FLOW_EDGE_OPERATOR_RE = new RegExp(
  String.raw`\s*(?:` +
    `${escapeRegExp(FLOW_ARROW_OPERATOR)}\\|([^|]+)\\|` +
    String.raw`|--\s+(.+?)\s+` +
    escapeRegExp(FLOW_ARROW_OPERATOR) +
    `|(?:${[FLOW_ARROW_OPERATOR, '---', '==>', '-.->', '--x', '--o']
      .map(escapeRegExp)
      .join('|')}))` +
    String.raw`\s*`,
  'g',
);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】表示幅（全角文字は 2 列として数える。string-width ライブラリ）が width を超えるなら
// 末尾を「…」にして切り詰める。文字数（length）ではなく端末上の列数で判定するのがポイント。
function truncateToWidth(text: string, width: number): string {
  if (width <= 0 || stringWidth(text) <= width) return text;
  let result = '';
  for (const char of text) {
    if (stringWidth(result + char + '…') > width) break;
    result += char;
  }
  return result + '…';
}

function center(text: string, width: number): string {
  const padding = Math.max(0, width - stringWidth(text));
  const left = Math.floor(padding / 2);
  return ' '.repeat(left) + text + ' '.repeat(padding - left);
}

// 【補足】端末に危険な文字を除去する。ANSI エスケープを取り除いた上で、改行（10）以外の C0 制御文字、
// DEL（127）、C1 制御文字（128〜159）を捨てる。LLM 出力に紛れた制御シーケンスで端末表示が
// 乗っ取られるのを防ぐセキュリティ対策。
function sanitizeTerminalText(text: string): string {
  let result = '';
  for (const char of stripAnsi(text)) {
    const code = char.charCodeAt(0);
    if (
      (code <= 31 && code !== 10) ||
      code === 127 ||
      (code >= 128 && code <= 159)
    ) {
      continue;
    }
    result += char;
  }
  return result;
}

function stripMermaidPunctuation(text: string): string {
  return sanitizeTerminalText(text)
    .trim()
    .replace(/[;,]+$/g, '')
    .trim();
}

function normalizePreviewLine(line: string): string {
  const trimmed = sanitizeTerminalText(line).trim();
  return trimmed.length > MAX_PREVIEW_SOURCE_LINE_LENGTH
    ? trimmed.slice(0, MAX_PREVIEW_SOURCE_LINE_LENGTH)
    : trimmed;
}

function sanitizePreviewSourceLine(line: string): string {
  const sanitized = sanitizeTerminalText(line);
  return sanitized.length > MAX_PREVIEW_SOURCE_LINE_LENGTH
    ? sanitized.slice(0, MAX_PREVIEW_SOURCE_LINE_LENGTH)
    : sanitized;
}

// 【補足】ノードラベルの正規化: 前後の引用符を外し、<br> や "\n" を実際の改行に変換する
// （複数行ラベルとして nodeLabelLines() で分割される）。
function normalizeNodeLabel(label: string): string {
  return sanitizeTerminalText(label)
    .replace(/^["']|["']$/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\n/g, '\n');
}

function nodeLabelLines(label: string): string[] {
  return label
    .split(/\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function singleLineLabel(label: string): string {
  return nodeLabelLines(label).join(' ');
}

// 【補足】図として描けないときのフォールバック。サニタイズ済みのソースを最大 80 行まで
// ```mermaid フェンス付きで返し、理由（warning）と切り詰めの有無を注意書きに入れる。
function previewSourceFallback(
  source: string,
  contentWidth: number,
  type: string,
  warning?: string,
): MermaidVisualResult {
  const allSourceLines = sanitizeTerminalText(source)
    .trim()
    .split(/\r?\n/)
    .map(sanitizePreviewSourceLine);
  const sourceLines = allSourceLines.slice(0, MAX_SOURCE_FALLBACK_LINES);
  const truncated = allSourceLines.length > sourceLines.length;
  const lines = ['```mermaid', ...sourceLines, '```'].map((line) =>
    truncateToWidth(line, contentWidth),
  );

  return {
    title: `Mermaid source (${type})`,
    lines,
    warning:
      [
        warning ??
          'Visual preview is not available; showing source so it remains readable and copyable.',
        truncated
          ? `Source truncated to ${MAX_SOURCE_FALLBACK_LINES} lines.`
          : undefined,
      ]
        .filter(Boolean)
        .join(' ') || undefined,
  };
}

// 【補足】汎用の前処理: 行に分割・正規化し、空行・%% コメント・先頭の図種別宣言行を除いて、
// 上限 maxLines までに切り詰める。truncated は切り詰めが起きたか（budgetWarning で注意書きにする）。
function diagramLines(
  source: string,
  startRe: RegExp,
  maxLines = MAX_GENERIC_PREVIEW_LINES,
): { lines: string[]; truncated: boolean } {
  const allLines = source
    .split(/\r?\n/)
    .map(normalizePreviewLine)
    .filter(
      (line) =>
        line.length > 0 && !LINE_COMMENT_RE.test(line) && !startRe.test(line),
    );
  return {
    lines: allLines.slice(0, maxLines),
    truncated: allLines.length > maxLines,
  };
}

function budgetWarning(
  truncated: boolean,
  maxLines = MAX_GENERIC_PREVIEW_LINES,
): string | undefined {
  return truncated ? `Preview limited to ${maxLines} source lines.` : undefined;
}

// 【補足】矢印の左右にある 1 つのノード記述（例: `A[開始]`, `B{条件?}`, `C((丸))`）を FlowNode にする。
// 先頭の |ラベル| は取り除き、subgraph / end は図の構造用キーワードなのでノードではない（null）。
// ラベルの括弧の種類から shape を決める: {} → diamond、() / (()) → round、それ以外 → rect。
// ラベルが無ければ id をそのままラベルにする。
function parseNodeToken(rawToken: string): FlowNode | null {
  const token = stripMermaidPunctuation(rawToken)
    .replace(/^\|.*?\|/, '')
    .trim();
  if (!token || /^subgraph\b|^end$/i.test(token)) return null;

  const idMatch = /^([A-Za-z0-9_.$:-]+)\s*(.*)$/.exec(token);
  if (!idMatch) {
    return {
      id: token,
      label: normalizeNodeLabel(token),
      shape: 'rect',
    };
  }

  const id = idMatch[1]!;
  const rest = idMatch[2]!.trim();
  const labelMatch =
    /^\[\[(.+)\]\]$/.exec(rest) ??
    /^\[(.+)\]$/.exec(rest) ??
    /^\(\((.+)\)\)$/.exec(rest) ??
    /^\((.+)\)$/.exec(rest) ??
    /^\{(.+)\}$/.exec(rest) ??
    /^>\s*(.+)\]$/.exec(rest);
  const shape: FlowNodeShape = /^\{(.+)\}$/.test(rest)
    ? 'diamond'
    : /^\(\((.+)\)\)$/.test(rest) || /^\((.+)\)$/.test(rest)
      ? 'round'
      : 'rect';

  return {
    id,
    label: normalizeNodeLabel(labelMatch?.[1] ?? id),
    shape,
  };
}

// 【補足】1 つの文（statement）から辺を 1 本だけ解析する。上から順に試すパターン:
//   1. `A -- ラベル --> B`
//   2. `A -->|ラベル| B`
//   3. `A --> B`（---, ==>, -.->, --x, --o も同様。ラベル無し）
// 最初にマッチしたものを採用。どれにもマッチしなければ null。
function parseFlowEdge(line: string): FlowEdge | null {
  const patterns: Array<{
    re: RegExp;
    labelIndex?: number;
    fromIndex: number;
    toIndex: number;
  }> = [
    {
      re: /^(.+?)\s*--\s*(.+?)\s*-->\s*(.+)$/i,
      fromIndex: 1,
      labelIndex: 2,
      toIndex: 3,
    },
    {
      re: /^(.+?)\s*-->\|(.+?)\|\s*(.+)$/i,
      fromIndex: 1,
      labelIndex: 2,
      toIndex: 3,
    },
    {
      re: /^(.+?)\s*(?:-->|---|==>|-\.->|--x|--o)\s*(.+)$/i,
      fromIndex: 1,
      toIndex: 2,
    },
  ];

  for (const pattern of patterns) {
    const match = pattern.re.exec(line);
    if (!match) continue;
    const from = parseNodeToken(match[pattern.fromIndex]!);
    const to = parseNodeToken(match[pattern.toIndex]!);
    if (!from || !to) return null;
    const label =
      pattern.labelIndex !== undefined
        ? stripMermaidPunctuation(match[pattern.labelIndex]!)
        : undefined;
    return { from, to, label: label || undefined };
  }

  return null;
}

// 【補足】`A --> B --> C` のような連鎖記述に対応した辺の解析。矢印演算子が 1 個以下なら
// parseFlowEdge() の結果をそのまま使う。複数あれば演算子の位置で「ノード・演算子・ノード…」に分割し、
// 隣り合うノード同士を辺で結ぶ（A→B、B→C）。1 つでも解析できないノードがあれば全体を捨てる（[]）。
function parseFlowEdges(line: string): FlowEdge[] {
  const singleEdge = parseFlowEdge(line);
  const operators = [...line.matchAll(FLOW_EDGE_OPERATOR_RE)];
  if (operators.length <= 1) return singleEdge ? [singleEdge] : [];

  const tokens: string[] = [];
  const labels: Array<string | undefined> = [];
  let cursor = 0;
  for (const operator of operators) {
    tokens.push(line.slice(cursor, operator.index).trim());
    labels.push(
      stripMermaidPunctuation(operator[1] ?? operator[2] ?? '') || undefined,
    );
    cursor = operator.index + operator[0].length;
  }
  tokens.push(line.slice(cursor).trim());
  if (tokens.length !== operators.length + 1) {
    return [];
  }

  const nodes = tokens.map(parseNodeToken);
  if (nodes.some((node) => node === null)) {
    return [];
  }

  const edges: FlowEdge[] = [];
  for (let index = 0; index < nodes.length - 1; index++) {
    edges.push({
      from: nodes[index]!,
      to: nodes[index + 1]!,
      label: labels[index],
    });
  }
  return edges;
}

// 【補足】Mermaid では `A[開始] --> B` の後に `A --> C` と、2 回目以降はラベルを省略して書ける。
// そこで同じ id のノードについて、最初に見つかった明示ラベル・形状を全出現箇所に反映させる。
// `{ ...edge }` はスプレッド構文によるオブジェクトの浅いコピー（元の配列は変更しない）。
function normalizeFlowNodeLabels(edges: FlowEdge[]): FlowEdge[] {
  const labelById = new Map<string, string>();
  const shapeById = new Map<string, FlowNodeShape>();

  for (const edge of edges) {
    for (const node of [edge.from, edge.to]) {
      if (node.label !== node.id && !labelById.has(node.id)) {
        labelById.set(node.id, node.label);
      }
      if (node.shape !== 'rect' && !shapeById.has(node.id)) {
        shapeById.set(node.id, node.shape);
      }
    }
  }

  return edges.map((edge) => ({
    ...edge,
    from: {
      ...edge.from,
      label: labelById.get(edge.from.id) ?? edge.from.label,
      shape: shapeById.get(edge.from.id) ?? edge.from.shape,
    },
    to: {
      ...edge.to,
      label: labelById.get(edge.to.id) ?? edge.to.label,
      shape: shapeById.get(edge.to.id) ?? edge.to.shape,
    },
  }));
}

// 【補足】ノードを罫線の枠で囲んだ文字列の行配列にする。shape ごとに枠の文字が異なる:
// diamond は ╱─╲ と ◇、round は角丸 ╭╮╰╯、rect は ┌┐└┘。ラベルは各行を中央寄せし、幅を超えれば切り詰める。
function boxNode(node: FlowNode, width: number): string[] {
  const labels = nodeLabelLines(node.label).map((line) =>
    truncateToWidth(line, Math.max(3, width - 4)),
  );
  const innerWidth = Math.max(4, ...labels.map((label) => stringWidth(label)));
  if (node.shape === 'diamond') {
    return [
      ` ╱${'─'.repeat(innerWidth + 2)}╲ `,
      ...labels.map((label) => ` ◇ ${center(label, innerWidth)} ◇ `),
      ` ╲${'─'.repeat(innerWidth + 2)}╱ `,
    ];
  }

  if (node.shape === 'round') {
    return [
      `╭${'─'.repeat(innerWidth + 2)}╮`,
      ...labels.map((label) => `│ ${center(label, innerWidth)} │`),
      `╰${'─'.repeat(innerWidth + 2)}╯`,
    ];
  }

  return [
    `┌${'─'.repeat(innerWidth + 2)}┐`,
    ...labels.map((label) => `│ ${center(label, innerWidth)} │`),
    `└${'─'.repeat(innerWidth + 2)}┘`,
  ];
}

// 【補足】辺の一覧からグラフ構造（ノード表・隣接リスト・入次数）を作る。入次数 0 のノードを root とし、
// 全ノードが閉路の中にあって root が無い場合は、最初の辺の始点を root とみなす。
function buildFlowGraph(edges: FlowEdge[]): FlowGraph {
  const nodes = new Map<string, FlowNode>();
  const outgoing = new Map<string, FlowEdge[]>();
  const incomingCount = new Map<string, number>();

  for (const edge of edges) {
    nodes.set(edge.from.id, edge.from);
    nodes.set(edge.to.id, edge.to);
    const outgoingEdges = outgoing.get(edge.from.id) ?? [];
    outgoingEdges.push(edge);
    outgoing.set(edge.from.id, outgoingEdges);
    incomingCount.set(edge.to.id, (incomingCount.get(edge.to.id) ?? 0) + 1);
    if (!incomingCount.has(edge.from.id)) incomingCount.set(edge.from.id, 0);
  }

  const roots = Array.from(nodes.values()).filter(
    (node) => (incomingCount.get(node.id) ?? 0) === 0,
  );

  return {
    nodes,
    outgoing,
    incomingCount,
    roots: roots.length > 0 ? roots : [edges[0]!.from],
  };
}

function renderNodeLines(node: FlowNode, maxWidth: number): string[] {
  return boxNode(node, Math.max(8, maxWidth));
}

function lineWidth(line: string): number {
  return stringWidth(line);
}

// 【補足】root からの幅優先探索（BFS）で各ノードの層番号（rank = 最短の深さ）を決める。
// 一度 rank が付いたノードは再訪しないので、閉路があっても無限ループしない。到達できなかったノードは 0。
function computeRanks(graph: FlowGraph): Map<string, number> {
  const ranks = new Map<string, number>();
  const queue = [...graph.roots];

  for (const root of graph.roots) {
    ranks.set(root.id, 0);
  }

  while (queue.length > 0) {
    const node = queue.shift()!;
    const rank = ranks.get(node.id) ?? 0;
    for (const edge of graph.outgoing.get(node.id) ?? []) {
      if (ranks.has(edge.to.id)) continue;
      ranks.set(edge.to.id, rank + 1);
      queue.push(edge.to);
    }
  }

  for (const node of graph.nodes.values()) {
    if (!ranks.has(node.id)) ranks.set(node.id, 0);
  }

  return ranks;
}

// 【補足】分岐ラベルから左右の並び順の希望を返す。No / false / 失败 等の否定系は -1（左へ）、
// Yes / true / 成功 等の肯定系は 1（右へ）、それ以外は 0。中国語のラベルにも対応している。
function branchPreference(label: string | undefined): number {
  if (!label) return 0;
  const normalized = label.trim().toLowerCase();
  if (/^(no|false|fail|failed|否|不|失败)$/.test(normalized)) return -1;
  if (/^(yes|true|pass|passed|是|成功)$/.test(normalized)) return 1;
  return 0;
}

// 【補足】ノードを rank ごとの層（layer）にまとめ、各層内の左右の並び順を決める。並べ替えの基準:
//   1. 親ノード（自分より上の層にいるもの）の並び位置の平均（辺の交差を減らすための簡易な重心法）
//   2. 分岐ラベルの希望（branchPreference）
//   3. ソース中での出現順
// 層は上から順に処理し、決まった並び位置を orderById に記録して次の層の基準に使う。
// `layers[rank] ??= []` は「未定義なら空配列を代入」する論理 null 代入演算子。
function groupNodesByRank(
  graph: FlowGraph,
  ranks: Map<string, number>,
): FlowNode[][] {
  const layers: FlowNode[][] = [];
  const preferenceById = new Map<string, number>();
  const parentEdgesById = new Map<string, FlowEdge[]>();
  const originalIndexById = new Map<string, number>();

  Array.from(graph.nodes.values()).forEach((node, index) => {
    originalIndexById.set(node.id, index);
  });

  for (const edgeList of graph.outgoing.values()) {
    for (const edge of edgeList) {
      const parentEdges = parentEdgesById.get(edge.to.id) ?? [];
      parentEdges.push(edge);
      parentEdgesById.set(edge.to.id, parentEdges);
      const preference = branchPreference(edge.label);
      if (preference !== 0 && !preferenceById.has(edge.to.id)) {
        preferenceById.set(edge.to.id, preference);
      }
    }
  }

  for (const node of graph.nodes.values()) {
    const rank = ranks.get(node.id) ?? 0;
    layers[rank] ??= [];
    layers[rank]!.push(node);
  }
  const orderById = new Map<string, number>();
  for (const [rank, layer] of layers.entries()) {
    layer?.sort((a, b) => {
      const parentOrderDelta =
        parentOrder(a, rank, ranks, parentEdgesById, orderById) -
        parentOrder(b, rank, ranks, parentEdgesById, orderById);
      if (parentOrderDelta !== 0) return parentOrderDelta;
      const preferenceDelta =
        (preferenceById.get(a.id) ?? 0) - (preferenceById.get(b.id) ?? 0);
      if (preferenceDelta !== 0) return preferenceDelta;
      return (
        (originalIndexById.get(a.id) ?? 0) - (originalIndexById.get(b.id) ?? 0)
      );
    });
    layer?.forEach((node, index) => {
      orderById.set(node.id, index);
    });
  }
  return layers.filter((layer) => layer.length > 0);
}

// 【補足】ノードの「上位層にいる親たちの並び位置の平均」を返す。親がいなければ +∞（層の右端へ）。
// `(order): order is number => ...` は型ガード（type predicate）で、filter 後の配列を
// (number | undefined)[] ではなく number[] として扱えるようにする TS 特有の書き方。
function parentOrder(
  node: FlowNode,
  rank: number,
  ranks: Map<string, number>,
  parentEdgesById: Map<string, FlowEdge[]>,
  orderById: Map<string, number>,
): number {
  const parentEdges = parentEdgesById.get(node.id) ?? [];
  const orders = parentEdges
    .filter((edge) => (ranks.get(edge.from.id) ?? 0) < rank)
    .map((edge) => orderById.get(edge.from.id))
    .filter((order): order is number => order !== undefined);

  if (orders.length === 0) return Number.POSITIVE_INFINITY;
  return orders.reduce((sum, order) => sum + order, 0) / orders.length;
}

// 【補足】描画用キャンバス: 空白で埋めた 2 次元の文字配列（canvas[y][x]）。
function createCanvas(width: number, height: number): string[][] {
  return Array.from({ length: height }, () => Array(width).fill(' '));
}

// 【補足】既に文字があるセルに別の線を重ねたときの合成ルール:
//   - '' は全角文字の右半分の目印なので常に保持
//   - 矢印（▼▲◀▶ 等）は線より優先
//   - 縦線と横線が交差したら ┼
//   - 枠の角や菱形の文字は線で上書きしない
function mergeCanvasChar(existing: string, next: string): string {
  if (existing === '') return existing;
  if (next === '') return existing;
  if (existing === ' ' || existing === next) return next;
  if ('▼▲◀▶→←↩'.includes(existing)) return existing;
  if ('▼▲◀▶→←↩'.includes(next)) return next;
  if (
    (existing === '│' && next === '─') ||
    (existing === '─' && next === '│') ||
    existing === '┼' ||
    next === '┼'
  ) {
    return '┼';
  }
  if ('┌┐└┘╭╮╰╯╱╲◇'.includes(existing)) return existing;
  return next;
}

function putChar(
  canvas: string[][],
  x: number,
  y: number,
  char: string,
  overwrite = false,
): void {
  if (y < 0 || y >= canvas.length || x < 0 || x >= canvas[y]!.length) return;
  canvas[y]![x] = overwrite ? char : mergeCanvasChar(canvas[y]![x]!, char);
}

// 【補足】文字列をキャンバスに書き込む。全角文字（幅 2）の場合は右隣のセルを '' にして、
// 行を join したときに表示幅がずれないようにする。範囲外の座標は無視する。
function putText(
  canvas: string[][],
  x: number,
  y: number,
  text: string,
  overwrite = false,
): void {
  let cursor = x;
  for (const char of text) {
    const width = Math.max(1, stringWidth(char));
    putChar(canvas, cursor, y, char, overwrite);
    for (let offset = 1; offset < width; offset++) {
      if (
        y >= 0 &&
        y < canvas.length &&
        cursor + offset >= 0 &&
        cursor + offset < canvas[y]!.length
      ) {
        canvas[y]![cursor + offset] = '';
      }
    }
    cursor += width;
  }
}

function drawHorizontal(
  canvas: string[][],
  y: number,
  x1: number,
  x2: number,
): void {
  const start = Math.min(x1, x2);
  const end = Math.max(x1, x2);
  for (let x = start; x <= end; x++) putChar(canvas, x, y, '─');
}

function drawVertical(
  canvas: string[][],
  x: number,
  y1: number,
  y2: number,
): void {
  const start = Math.min(y1, y2);
  const end = Math.max(y1, y2);
  for (let y = start; y <= end; y++) putChar(canvas, x, y, '│');
}

function drawNode(canvas: string[][], positioned: PositionedNode): void {
  positioned.lines.forEach((line, offset) => {
    putText(canvas, positioned.x, positioned.y + offset, line, true);
  });
}

// 【補足】縦方向（TD / TB 等）のレイアウト。層を上から下へ積み、各層のノードは横に並べて中央寄せする。
// ノード幅は「使える幅 ÷ その層のノード数」と 28 の小さい方。層の間には NODE_GAP_Y 行の隙間（矢印用）。
function layoutVertical(
  graph: FlowGraph,
  contentWidth: number,
): PositionedNode[] {
  const ranks = computeRanks(graph);
  const layers = groupNodesByRank(graph, ranks);
  const positioned: PositionedNode[] = [];
  let y = 0;

  for (const layer of layers) {
    const gapCount = Math.max(0, layer.length - 1);
    const maxNodeWidth = Math.max(
      8,
      Math.floor((contentWidth - gapCount * NODE_GAP_X) / layer.length),
    );
    const rendered = layer.map((node) => ({
      node,
      lines: renderNodeLines(node, Math.min(28, maxNodeWidth)),
    }));
    const totalWidth =
      rendered.reduce((sum, item) => sum + lineWidth(item.lines[0]!), 0) +
      gapCount * NODE_GAP_X;
    let x = Math.max(0, Math.floor((contentWidth - totalWidth) / 2));
    const layerHeight = Math.max(...rendered.map((item) => item.lines.length));

    for (const item of rendered) {
      const width = lineWidth(item.lines[0]!);
      const height = item.lines.length;
      positioned.push({
        node: item.node,
        lines: item.lines,
        x,
        y,
        width,
        height,
        centerX: x + Math.floor(width / 2),
        centerY: y + Math.floor(height / 2),
        rank: ranks.get(item.node.id) ?? 0,
      });
      x += width + NODE_GAP_X;
    }

    y += layerHeight + NODE_GAP_Y;
  }

  return positioned;
}

// 【補足】横方向（LR / RL）のレイアウト。層を左から右へ列として並べ、各列のノードは縦に積む。
// 列幅は 10〜24。全列が使える幅に収まらなければ null を返し、呼び出し側は縦レイアウトに切り替える。
// 【補足】RL（右から左）でも左から右へ並べるため、方向は再現されない。
function layoutHorizontal(
  graph: FlowGraph,
  contentWidth: number,
): PositionedNode[] | null {
  const ranks = computeRanks(graph);
  const layers = groupNodesByRank(graph, ranks);
  const columnWidth = Math.max(
    10,
    Math.min(
      24,
      Math.floor(
        (contentWidth - (layers.length - 1) * NODE_GAP_X) / layers.length,
      ),
    ),
  );
  const totalWidth =
    layers.length * columnWidth + (layers.length - 1) * NODE_GAP_X;
  if (totalWidth > contentWidth || layers.length === 0) return null;

  const positioned: PositionedNode[] = [];
  let x = Math.max(0, Math.floor((contentWidth - totalWidth) / 2));

  for (const layer of layers) {
    let y = 0;
    for (const node of layer) {
      const lines = renderNodeLines(node, columnWidth);
      const width = lineWidth(lines[0]!);
      positioned.push({
        node,
        lines,
        x: x + Math.floor((columnWidth - width) / 2),
        y,
        width,
        height: lines.length,
        centerX: x + Math.floor(columnWidth / 2),
        centerY: y + Math.floor(lines.length / 2),
        rank: ranks.get(node.id) ?? 0,
      });
      y += lines.length + NODE_GAP_Y;
    }
    x += columnWidth + NODE_GAP_X;
  }

  return positioned;
}

// 【補足】上の層から下の層への 1 本の矢印を描く。始点と終点の中心 X がほぼ同じなら真っすぐ縦線＋▼。
// ずれていれば「縦 → 横 → 縦」の L 字（途中の bendY で曲がる）にし、曲がり角に └┐ / ┘┌ を置く。
// ラベルは 14 列までに切り詰め、横線の中央付近（狭ければ始点の右）に書く。
function drawForwardVerticalEdge(
  canvas: string[][],
  from: PositionedNode,
  to: PositionedNode,
  label: string | undefined,
): void {
  const startY = from.y + from.height;
  const endY = to.y - 1;
  const midY = Math.max(startY, Math.floor((startY + endY) / 2));

  if (Math.abs(from.centerX - to.centerX) <= 1) {
    drawVertical(canvas, from.centerX, startY, endY);
    putChar(canvas, from.centerX, endY, '▼');
    if (label) {
      putText(
        canvas,
        Math.min(canvas[midY]!.length - 1, from.centerX + 2),
        midY,
        truncateToWidth(label, 14),
      );
    }
    return;
  }

  const bendY = Math.max(startY, Math.min(midY, endY - 1));
  const targetIsRight = to.centerX > from.centerX;
  drawVertical(canvas, from.centerX, startY, bendY);
  drawHorizontal(canvas, bendY, from.centerX, to.centerX);
  if (bendY + 1 <= endY) {
    drawVertical(canvas, to.centerX, bendY + 1, endY);
  }
  putChar(canvas, from.centerX, bendY, targetIsRight ? '└' : '┘', true);
  putChar(canvas, to.centerX, bendY, targetIsRight ? '┐' : '┌', true);
  putChar(canvas, to.centerX, endY, '▼');

  if (label) {
    const text = truncateToWidth(label, 14);
    const labelX =
      Math.abs(to.centerX - from.centerX) > stringWidth(text) + 2
        ? Math.min(from.centerX, to.centerX) +
          Math.floor(
            (Math.abs(to.centerX - from.centerX) - stringWidth(text)) / 2,
          )
        : Math.min(canvas[bendY]!.length - stringWidth(text), from.centerX + 2);
    putText(canvas, Math.max(0, labelX), bendY, text, true);
  }
}

// 【補足】1 つのノードから複数の子へ分岐する矢印をまとめて描く（縦レイアウト用）。
// 親から下へ線を伸ばし、forkY の高さで左右に広がる横線（親の位置に ┴、両端に ┌ ┐、中間に ┬）を引いて、
// 各子へ ▼ で降ろす。分岐ラベルは [Yes] のように角括弧付きで labelY 行に置く。
// 子が 1 つだけなら通常の drawForwardVerticalEdge() に任せる。
function drawVerticalFork(
  canvas: string[][],
  from: PositionedNode,
  targets: Array<{ edge: FlowEdge; to: PositionedNode }>,
): void {
  if (targets.length === 0) return;
  if (targets.length === 1) {
    drawForwardVerticalEdge(
      canvas,
      from,
      targets[0]!.to,
      targets[0]!.edge.label,
    );
    return;
  }

  const sortedTargets = [...targets].sort(
    (a, b) => a.to.centerX - b.to.centerX,
  );
  const startY = from.y + from.height;
  const firstTargetTop = Math.min(
    ...sortedTargets.map((target) => target.to.y),
  );
  const forkY = Math.max(startY, firstTargetTop - 3);
  const labelY = Math.min(forkY + 1, firstTargetTop - 2);
  const minX = Math.min(...sortedTargets.map((target) => target.to.centerX));
  const maxX = Math.max(...sortedTargets.map((target) => target.to.centerX));

  drawVertical(canvas, from.centerX, startY, forkY);
  drawHorizontal(canvas, forkY, minX, maxX);
  putChar(canvas, from.centerX, forkY, '┴', true);

  for (const [index, target] of sortedTargets.entries()) {
    const endY = target.to.y - 1;
    const targetJunction =
      sortedTargets.length === 1
        ? '┴'
        : index === 0
          ? '┌'
          : index === sortedTargets.length - 1
            ? '┐'
            : '┬';
    putChar(canvas, target.to.centerX, forkY, targetJunction, true);
    putChar(canvas, target.to.centerX, endY, '▼');
    if (target.edge.label) {
      const label = `[${truncateToWidth(target.edge.label, 10)}]`;
      const x = Math.max(
        0,
        Math.min(
          canvas[labelY]!.length - stringWidth(label),
          target.to.centerX - Math.floor(stringWidth(label) / 2),
        ),
      );
      putText(canvas, x, labelY, label, true);
    }
    if (forkY + 1 <= labelY - 1) {
      drawVertical(canvas, target.to.centerX, forkY + 1, labelY - 1);
    }
    if (labelY + 1 <= endY) {
      drawVertical(canvas, target.to.centerX, labelY + 1, endY);
    }
  }
}

// 【補足】同じ層または上の層へ戻る辺（ループ）は線で描くと図が崩れるため、
// 図の下に「Cycles:」として「始点 [ラベル] ↩ to 終点」という文字で注記する。
// （横レイアウトでは後ろ向きの辺も ◀ で描けるため、注記になるのは同じ層内の辺だけ）
function formatLoopNote(
  from: PositionedNode,
  to: PositionedNode,
  label: string | undefined,
): string {
  const edgeLabel = label ? ` [${label}]` : '';
  return `${singleLineLabel(from.node.label)}${edgeLabel} ↩ to ${singleLineLabel(
    to.node.label,
  )}`;
}

// 【補足】横レイアウト用の矢印。前向き（rank が増える）なら右向き ▶、後ろ向きなら左向き ◀。
// 始点と終点の高さが違えば中間の X で縦に折れる「横 → 縦 → 横」の線にする。
function drawHorizontalEdge(
  canvas: string[][],
  from: PositionedNode,
  to: PositionedNode,
  label: string | undefined,
): void {
  const forward = to.rank > from.rank;
  const fromX = forward ? from.x + from.width : from.x - 1;
  const toX = forward ? to.x - 1 : to.x + to.width;
  const midX = Math.floor((fromX + toX) / 2);

  if (from.centerY === to.centerY) {
    drawHorizontal(canvas, from.centerY, fromX, toX);
    putChar(canvas, toX, to.centerY, forward ? '▶' : '◀');
    if (label) {
      const text = truncateToWidth(label, 12);
      putText(
        canvas,
        Math.max(0, midX - Math.floor(stringWidth(text) / 2)),
        from.centerY,
        text,
      );
    }
    return;
  }

  drawHorizontal(canvas, from.centerY, fromX, midX);
  drawVertical(canvas, midX, from.centerY, to.centerY);
  drawHorizontal(canvas, to.centerY, midX, toX);
  putChar(canvas, toX, to.centerY, forward ? '▶' : '◀');

  if (label) {
    const text = truncateToWidth(label, 12);
    putText(
      canvas,
      Math.max(0, midX - Math.floor(stringWidth(text) / 2)),
      Math.min(from.centerY, to.centerY),
      text,
    );
  }
}

// 【補足】キャンバスを行文字列の配列にする（行末の空白を除去し、表示幅に切り詰め）。
// filter は空行のうち最終行だけを取り除く。
function canvasToLines(canvas: string[][], contentWidth: number): string[] {
  return canvas
    .map((row) => truncateToWidth(row.join('').trimEnd(), contentWidth))
    .filter(
      (line, index, lines) => line.length > 0 || index < lines.length - 1,
    );
}

// 【補足】フローチャート描画の本体。手順:
//   1. グラフを構築し、横向き指定かつノード 8 個以下なら横レイアウト（収まらなければ縦）、それ以外は縦レイアウト
//   2. 各辺を描く。縦レイアウトで分岐元（出る辺が 2 本以上）の辺はここでは飛ばし、3. でまとめて描く
//      縦レイアウトでは同じ層・上の層へ戻る辺、横レイアウトでは同じ層内の辺をループ注記に回す
//      （横レイアウトの後ろ向きの辺は drawHorizontalEdge() が ◀ で描く）
//   3. 縦レイアウトの分岐を drawVerticalFork() で描く
//   4. 最後にノードの枠を上書きで描く（線がノードに食い込んでも枠が勝つ）
//   5. 行に変換し、ループがあれば末尾に「Cycles:」として列挙
function renderLayeredFlowchart(
  edges: FlowEdge[],
  contentWidth: number,
  horizontal: boolean,
): string[] {
  const width = Math.max(MIN_CANVAS_WIDTH, contentWidth);
  const graph = buildFlowGraph(edges);
  const positioned =
    horizontal && graph.nodes.size <= 8
      ? (layoutHorizontal(graph, width) ?? layoutVertical(graph, width))
      : layoutVertical(graph, width);
  const byId = new Map(positioned.map((node) => [node.node.id, node]));
  const canvasHeight =
    Math.max(...positioned.map((node) => node.y + node.height), 1) + 2;
  const canvas = createCanvas(width, canvasHeight);
  const loopNotes: string[] = [];

  for (const edge of edges) {
    if (!horizontal && (graph.outgoing.get(edge.from.id)?.length ?? 0) > 1) {
      continue;
    }
    const from = byId.get(edge.from.id);
    const to = byId.get(edge.to.id);
    if (!from || !to) continue;
    if (horizontal && to.rank !== from.rank) {
      drawHorizontalEdge(canvas, from, to, edge.label);
    } else if (to.rank > from.rank) {
      drawForwardVerticalEdge(canvas, from, to, edge.label);
    } else {
      loopNotes.push(formatLoopNote(from, to, edge.label));
    }
  }

  if (!horizontal) {
    for (const edgeList of graph.outgoing.values()) {
      if (edgeList.length <= 1) continue;
      const source = byId.get(edgeList[0]!.from.id);
      if (!source) continue;
      const forwardTargets: Array<{ edge: FlowEdge; to: PositionedNode }> = [];
      for (const edge of edgeList) {
        const target = byId.get(edge.to.id);
        if (!target) continue;
        if (target.rank > source.rank) {
          forwardTargets.push({ edge, to: target });
        } else {
          loopNotes.push(formatLoopNote(source, target, edge.label));
        }
      }
      drawVerticalFork(canvas, source, forwardTargets);
    }
  }

  for (const node of positioned) {
    drawNode(canvas, node);
  }

  const lines = canvasToLines(canvas, contentWidth);
  if (loopNotes.length > 0) {
    lines.push('');
    lines.push('Cycles:');
    for (const note of loopNotes) {
      lines.push(truncateToWidth(`  ${note}`, contentWidth));
    }
  }

  return lines;
}

// 【補足】flowchart / graph の入口。先頭行から方向（既定 TD）を読み取り、残りの行を ';' で文に分割して
// 辺として解析する（行数・文の数に上限あり）。辺が 1 本も取れなければソース表示にフォールバック。
// LR / RL なら横レイアウトを試す。上限超過や出力行の切り詰めがあれば warning にまとめる。
function renderFlowchart(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const allRawLines = source
    .split(/\r?\n/)
    .map(normalizePreviewLine)
    .filter((line) => line.length > 0 && !LINE_COMMENT_RE.test(line));
  const rawLines = allRawLines.slice(0, MAX_FLOWCHART_PREVIEW_LINES);
  const lineBudgetExceeded = allRawLines.length > rawLines.length;
  const first = rawLines[0] ?? '';
  const direction = FLOW_START_RE.exec(first)?.[1]?.toUpperCase() ?? 'TD';
  const lines = rawLines.slice(FLOW_START_RE.test(first) ? 1 : 0);
  const edgeLines: string[] = [];
  let edgeBudgetExceeded = false;
  for (const line of lines) {
    for (const part of line.split(';')) {
      const statement = part.trim();
      if (!statement) continue;
      if (edgeLines.length >= MAX_FLOWCHART_PREVIEW_EDGES) {
        edgeBudgetExceeded = true;
        break;
      }
      edgeLines.push(statement);
    }
    if (edgeBudgetExceeded) break;
  }
  const edges = edgeLines.flatMap(parseFlowEdges);
  const normalizedEdges = normalizeFlowNodeLabels(edges);

  if (normalizedEdges.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      'flowchart',
      'Flowchart preview supports simple A --> B style edges; showing source instead.',
    );
  }

  const horizontal = direction.includes('LR') || direction.includes('RL');
  const rendered = renderLayeredFlowchart(
    normalizedEdges,
    contentWidth,
    horizontal,
  );

  return {
    title: `Mermaid flowchart (${direction})`,
    lines: rendered.slice(0, MAX_RENDERED_LINES),
    warning:
      [
        lineBudgetExceeded
          ? `Preview limited to ${MAX_FLOWCHART_PREVIEW_LINES} source lines.`
          : undefined,
        edgeBudgetExceeded
          ? `Preview limited to ${MAX_FLOWCHART_PREVIEW_EDGES} edges.`
          : undefined,
        rendered.length > MAX_RENDERED_LINES
          ? `Preview truncated to ${MAX_RENDERED_LINES} rendered lines.`
          : undefined,
      ]
        .filter(Boolean)
        .join(' ') || undefined,
  };
}

// 【補足】シーケンス図の `participant A as 表示名` / `actor A` 宣言を解析する。
function parseParticipant(line: string): { id: string; label: string } | null {
  const match = /^(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(line);
  if (!match) return null;
  const id = stripMermaidPunctuation(match[1]!);
  return {
    id,
    label: stripMermaidPunctuation(match[2] ?? id),
  };
}

// 【補足】シーケンス図を「参加者一覧 + メッセージ 1 行ずつ」の形で要約する。
// `A->>B: msg` 形式の矢印を解析し、点線系（-- を含む）は ⇢、実線系は → で表す。
// 未宣言の参加者もメッセージに登場した時点で一覧に加える。loop / alt 等のブロック構文は無視される。
function renderSequence(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const allRawLines = source
    .split(/\r?\n/)
    .map(normalizePreviewLine)
    .filter(
      (line) =>
        line.length > 0 &&
        !LINE_COMMENT_RE.test(line) &&
        !SEQUENCE_START_RE.test(line),
    );
  const rawLines = allRawLines.slice(0, MAX_SEQUENCE_PREVIEW_LINES);
  const lineBudgetExceeded = allRawLines.length > rawLines.length;
  const participants = new Map<string, string>();
  const messages: string[] = [];
  let messageBudgetExceeded = false;

  for (const line of rawLines) {
    const participant = parseParticipant(line);
    if (participant) {
      participants.set(participant.id, participant.label);
      continue;
    }

    const messageMatch =
      /^(.+?)(-->>|->>|-->|->|--x|-x)\s*(.+?)\s*:\s*(.+)$/.exec(line);
    if (!messageMatch) continue;
    const from = stripMermaidPunctuation(messageMatch[1]!);
    const arrow = messageMatch[2]!.includes('--') ? '⇢' : '→';
    const to = stripMermaidPunctuation(messageMatch[3]!);
    const message = stripMermaidPunctuation(messageMatch[4]!);
    if (!participants.has(from)) participants.set(from, from);
    if (!participants.has(to)) participants.set(to, to);
    if (messages.length >= MAX_SEQUENCE_PREVIEW_MESSAGES) {
      messageBudgetExceeded = true;
      continue;
    }
    messages.push(
      truncateToWidth(
        `${participants.get(from) ?? from} ${arrow} ${participants.get(to) ?? to}: ${message}`,
        contentWidth,
      ),
    );
  }

  const header =
    participants.size > 0
      ? `Participants: ${Array.from(participants.values()).join(' | ')}`
      : 'Participants: not declared';
  if (messages.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      'sequenceDiagram',
      'Sequence preview supports A->>B: message style arrows; showing source instead.',
    );
  }

  const lines = [truncateToWidth(header, contentWidth), ''];
  lines.push(...messages);

  return {
    title: 'Mermaid sequence diagram',
    lines: lines.slice(0, MAX_RENDERED_LINES),
    warning:
      [
        lineBudgetExceeded
          ? `Preview limited to ${MAX_SEQUENCE_PREVIEW_LINES} source lines.`
          : undefined,
        messageBudgetExceeded
          ? `Preview limited to ${MAX_SEQUENCE_PREVIEW_MESSAGES} messages.`
          : undefined,
      ]
        .filter(Boolean)
        .join(' ') || undefined,
  };
}

// 【補足】クラス図をクラス名一覧・関連（継承 <|-- や合成 *-- 等）・メンバー（最大 24 行）の
// 3 セクションに要約する。`class X {` 〜 `}` のブロック内の行はそのクラスのメンバーとして扱う。
function renderClassDiagram(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const { lines: rawLines, truncated } = diagramLines(source, CLASS_START_RE);
  const classes = new Set<string>();
  const relationships: string[] = [];
  const members: string[] = [];
  let currentClass: string | null = null;

  for (const line of rawLines) {
    const classBlockMatch = /^class\s+([A-Za-z0-9_.$:-]+)\s*\{?$/i.exec(line);
    if (classBlockMatch) {
      currentClass = classBlockMatch[1]!;
      classes.add(currentClass);
      continue;
    }
    if (line === '}') {
      currentClass = null;
      continue;
    }

    const relationMatch =
      /^([A-Za-z0-9_.$:-]+)\s+([<|*o.]*--[|>*o.]*|<\|--|--\|>|\*--|o--|-->|<--|\.\.>)\s+([A-Za-z0-9_.$:-]+)(?:\s*:\s*(.+))?$/i.exec(
        line,
      );
    if (relationMatch) {
      const from = relationMatch[1]!;
      const relation = relationMatch[2]!;
      const to = relationMatch[3]!;
      const label = stripMermaidPunctuation(relationMatch[4] ?? '');
      classes.add(from);
      classes.add(to);
      relationships.push(
        truncateToWidth(
          `${from} ${relation} ${to}${label ? `: ${label}` : ''}`,
          contentWidth,
        ),
      );
      continue;
    }

    const inlineMemberMatch = /^([A-Za-z0-9_.$:-]+)\s*:\s*(.+)$/i.exec(line);
    if (inlineMemberMatch) {
      classes.add(inlineMemberMatch[1]!);
      members.push(
        truncateToWidth(
          `${inlineMemberMatch[1]}: ${stripMermaidPunctuation(inlineMemberMatch[2]!)}`,
          contentWidth,
        ),
      );
      continue;
    }

    if (currentClass) {
      members.push(
        truncateToWidth(
          `${currentClass}: ${stripMermaidPunctuation(line)}`,
          contentWidth,
        ),
      );
    }
  }

  if (
    classes.size === 0 &&
    relationships.length === 0 &&
    members.length === 0
  ) {
    return previewSourceFallback(
      source,
      contentWidth,
      'classDiagram',
      'Class preview found no previewable classes or relationships; showing source instead.',
    );
  }

  const output = [
    truncateToWidth(
      `Classes: ${Array.from(classes).join(' | ') || 'not declared'}`,
      contentWidth,
    ),
    '',
    ...(relationships.length > 0
      ? ['Relationships:', ...relationships]
      : ['Relationships: none previewed']),
    ...(members.length > 0 ? ['', 'Members:', ...members.slice(0, 24)] : []),
  ];

  return {
    title: 'Mermaid class diagram',
    lines: output.slice(0, MAX_RENDERED_LINES),
    warning: budgetWarning(truncated),
  };
}

// 【補足】状態遷移図を、state 宣言（最大 20 件）と遷移（`A --> B : ラベル` → `A → B: ラベル`）の一覧にする。
function renderStateDiagram(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const { lines: rawLines, truncated } = diagramLines(source, STATE_START_RE);
  const transitions: string[] = [];
  const declarations: string[] = [];

  for (const line of rawLines) {
    const transitionMatch = /^(.+?)\s*-->\s*(.+?)(?:\s*:\s*(.+))?$/.exec(line);
    if (transitionMatch) {
      const from = stripMermaidPunctuation(transitionMatch[1]!);
      const to = stripMermaidPunctuation(transitionMatch[2]!);
      const label = stripMermaidPunctuation(transitionMatch[3] ?? '');
      transitions.push(
        truncateToWidth(
          `${from} → ${to}${label ? `: ${label}` : ''}`,
          contentWidth,
        ),
      );
      continue;
    }

    const stateMatch = /^state\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(line);
    if (stateMatch) {
      declarations.push(
        truncateToWidth(
          stripMermaidPunctuation(stateMatch[2] ?? stateMatch[1]!),
          contentWidth,
        ),
      );
    }
  }

  if (declarations.length === 0 && transitions.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      'stateDiagram',
      'State preview found no previewable states or transitions; showing source instead.',
    );
  }

  const output = [
    ...(declarations.length > 0
      ? ['States:', ...declarations.slice(0, 20), '']
      : []),
    ...(transitions.length > 0
      ? ['Transitions:', ...transitions]
      : ['Transitions: none previewed']),
  ];

  return {
    title: 'Mermaid state diagram',
    lines: output.slice(0, MAX_RENDERED_LINES),
    warning: budgetWarning(truncated),
  };
}

// 【補足】ER 図をエンティティ一覧・リレーション（`A ||--o{ B : ラベル` のカーディナリティ表記）・
// 属性（`ENTITY {` 〜 `}` 内の行。最大 24 行）に要約する。
function renderErDiagram(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const { lines: rawLines, truncated } = diagramLines(source, ER_START_RE);
  const entities = new Set<string>();
  const relationships: string[] = [];
  const attributes: string[] = [];
  let currentEntity: string | null = null;

  for (const line of rawLines) {
    const entityBlock = /^([A-Za-z0-9_.$:-]+)\s*\{$/.exec(line);
    if (entityBlock) {
      currentEntity = entityBlock[1]!;
      entities.add(currentEntity);
      continue;
    }
    if (line === '}') {
      currentEntity = null;
      continue;
    }

    const relationMatch =
      /^([A-Za-z0-9_.$:-]+)\s+([|o}{]{1,2}--[|o}{]{1,2})\s+([A-Za-z0-9_.$:-]+)(?:\s*:\s*(.+))?$/i.exec(
        line,
      );
    if (relationMatch) {
      entities.add(relationMatch[1]!);
      entities.add(relationMatch[3]!);
      relationships.push(
        truncateToWidth(
          `${relationMatch[1]} ${relationMatch[2]} ${relationMatch[3]}${relationMatch[4] ? `: ${stripMermaidPunctuation(relationMatch[4])}` : ''}`,
          contentWidth,
        ),
      );
      continue;
    }

    if (currentEntity) {
      attributes.push(
        truncateToWidth(
          `${currentEntity}: ${stripMermaidPunctuation(line)}`,
          contentWidth,
        ),
      );
    }
  }

  if (
    entities.size === 0 &&
    relationships.length === 0 &&
    attributes.length === 0
  ) {
    return previewSourceFallback(
      source,
      contentWidth,
      'erDiagram',
      'ER preview found no previewable entities or relationships; showing source instead.',
    );
  }

  return {
    title: 'Mermaid ER diagram',
    lines: [
      truncateToWidth(
        `Entities: ${Array.from(entities).join(' | ') || 'not declared'}`,
        contentWidth,
      ),
      '',
      ...(relationships.length > 0
        ? ['Relationships:', ...relationships]
        : ['Relationships: none previewed']),
      ...(attributes.length > 0
        ? ['', 'Attributes:', ...attributes.slice(0, 24)]
        : []),
    ].slice(0, MAX_RENDERED_LINES),
    warning: budgetWarning(truncated),
  };
}

// 【補足】円グラフを `"名前" : 数値` の行から「名前: 数値」の一覧にする（title 行があれば先頭に表示）。
// 割合の計算やグラフ描画はしない。
function renderPieDiagram(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const { lines: rawLines, truncated } = diagramLines(source, PIE_START_RE);
  const titleLine = rawLines.find((line) => /^title\b/i.test(line));
  const slices = rawLines
    .map((line) => /^["']?(.+?)["']?\s*:\s*([0-9.]+)\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) =>
      truncateToWidth(
        `${stripMermaidPunctuation(match[1]!)}: ${match[2]}`,
        contentWidth,
      ),
    );

  if (slices.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      'pie',
      'Pie preview found no previewable slices; showing source instead.',
    );
  }

  return {
    title: 'Mermaid pie chart',
    lines: [
      ...(titleLine
        ? [
            truncateToWidth(stripMermaidPunctuation(titleLine), contentWidth),
            '',
          ]
        : []),
      ...slices,
    ],
    warning: budgetWarning(truncated),
  };
}

// 【補足】ガントチャートを Title / Section / タスク（• 箇条書き）の一覧にする。
// dateFormat 等の書式設定行は表示しない。
function renderGanttDiagram(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const { lines: rawLines, truncated } = diagramLines(source, GANTT_START_RE);
  const output: string[] = [];

  for (const line of rawLines) {
    if (
      /^(dateFormat|axisFormat|tickInterval|weekday|excludes|todayMarker)\b/i.test(
        line,
      )
    ) {
      continue;
    }
    const section = /^section\s+(.+)$/i.exec(line);
    if (section) {
      output.push('');
      output.push(
        truncateToWidth(
          `Section: ${stripMermaidPunctuation(section[1]!)}`,
          contentWidth,
        ),
      );
      continue;
    }
    const title = /^title\s+(.+)$/i.exec(line);
    if (title) {
      output.push(
        truncateToWidth(
          `Title: ${stripMermaidPunctuation(title[1]!)}`,
          contentWidth,
        ),
      );
      continue;
    }
    output.push(
      truncateToWidth(`• ${stripMermaidPunctuation(line)}`, contentWidth),
    );
  }

  if (output.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      'gantt',
      'Gantt preview found no previewable tasks; showing source instead.',
    );
  }

  return {
    title: 'Mermaid gantt chart',
    lines: output.slice(0, MAX_RENDERED_LINES),
    warning: budgetWarning(truncated),
  };
}

// 【補足】ユーザージャーニー図を Title / Section / ステップ（• 箇条書き）の一覧にする。
function renderJourneyDiagram(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const { lines: rawLines, truncated } = diagramLines(source, JOURNEY_START_RE);
  const output: string[] = [];

  for (const line of rawLines) {
    const title = /^title\s+(.+)$/i.exec(line);
    if (title) {
      output.push(
        truncateToWidth(
          `Title: ${stripMermaidPunctuation(title[1]!)}`,
          contentWidth,
        ),
      );
      continue;
    }
    const section = /^section\s+(.+)$/i.exec(line);
    if (section) {
      output.push('');
      output.push(
        truncateToWidth(
          `Section: ${stripMermaidPunctuation(section[1]!)}`,
          contentWidth,
        ),
      );
      continue;
    }
    output.push(
      truncateToWidth(`• ${stripMermaidPunctuation(line)}`, contentWidth),
    );
  }

  if (output.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      'journey',
      'Journey preview found no previewable steps; showing source instead.',
    );
  }

  return {
    title: 'Mermaid journey diagram',
    lines: output.slice(0, MAX_RENDERED_LINES),
    warning: budgetWarning(truncated),
  };
}

// 【補足】mindmap / gitGraph / requirementDiagram 用の汎用表示。元の行のインデント（空白 2 つで 1 段）を
// 保ったまま「• 」付きの箇条書きにする。インデントを使うため、ここでは normalizePreviewLine の
// trim 済み文字列ではなく元の行をサニタイズして使っている。
function renderIndentedTreeDiagram(
  source: string,
  contentWidth: number,
  startRe: RegExp,
  title: string,
  sourceType: string,
): MermaidVisualResult {
  const allLines = source
    .split(/\r?\n/)
    .filter(
      (line) =>
        normalizePreviewLine(line).length > 0 &&
        !LINE_COMMENT_RE.test(normalizePreviewLine(line)) &&
        !startRe.test(normalizePreviewLine(line)),
    );
  const rawLines = allLines.slice(0, MAX_GENERIC_PREVIEW_LINES);
  const truncated = allLines.length > rawLines.length;
  const lines = rawLines.map((line) => {
    const safeLine = sanitizeTerminalText(line);
    const indentation = /^\s*/.exec(safeLine)?.[0].length ?? 0;
    const depth = Math.floor(indentation / 2);
    return truncateToWidth(
      `${'  '.repeat(depth)}• ${safeLine.trim()}`,
      contentWidth,
    );
  });

  if (lines.length === 0) {
    return previewSourceFallback(
      source,
      contentWidth,
      sourceType,
      `${title} preview found no previewable nodes; showing source instead.`,
    );
  }

  return {
    title,
    lines: lines.slice(0, MAX_RENDERED_LINES),
    warning: budgetWarning(truncated),
  };
}

// 【補足】このモジュールの公開入口。ソースをサニタイズし、最初の空でない行で図の種類を判定して
// 対応する render* 関数へ振り分ける。未知の種類はソース表示（previewSourceFallback）。
// 呼び出し元: ./MermaidDiagram.tsx（useMemo 内。ソースと幅が変わったときだけ再計算され、
// 画像が使えない場合の表示やタイトル取得に使われる）。
export function renderMermaidVisual(
  source: string,
  contentWidth: number,
): MermaidVisualResult {
  const trimmed = sanitizeTerminalText(source).trim();
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim()) ?? '';
  if (FLOW_START_RE.test(firstLine)) {
    return renderFlowchart(trimmed, contentWidth);
  }
  if (SEQUENCE_START_RE.test(firstLine)) {
    return renderSequence(trimmed, contentWidth);
  }
  if (CLASS_START_RE.test(firstLine)) {
    return renderClassDiagram(trimmed, contentWidth);
  }
  if (STATE_START_RE.test(firstLine)) {
    return renderStateDiagram(trimmed, contentWidth);
  }
  if (ER_START_RE.test(firstLine)) {
    return renderErDiagram(trimmed, contentWidth);
  }
  if (GANTT_START_RE.test(firstLine)) {
    return renderGanttDiagram(trimmed, contentWidth);
  }
  if (PIE_START_RE.test(firstLine)) {
    return renderPieDiagram(trimmed, contentWidth);
  }
  if (JOURNEY_START_RE.test(firstLine)) {
    return renderJourneyDiagram(trimmed, contentWidth);
  }
  if (MINDMAP_START_RE.test(firstLine)) {
    return renderIndentedTreeDiagram(
      trimmed,
      contentWidth,
      MINDMAP_START_RE,
      'Mermaid mindmap',
      'mindmap',
    );
  }
  if (GIT_GRAPH_START_RE.test(firstLine)) {
    return renderIndentedTreeDiagram(
      trimmed,
      contentWidth,
      GIT_GRAPH_START_RE,
      'Mermaid git graph',
      'gitGraph',
    );
  }
  if (REQUIREMENT_START_RE.test(firstLine)) {
    return renderIndentedTreeDiagram(
      trimmed,
      contentWidth,
      REQUIREMENT_START_RE,
      'Mermaid requirement diagram',
      'requirementDiagram',
    );
  }

  const type = firstLine.split(/\s+/)[0] || 'unknown';
  return previewSourceFallback(trimmed, contentWidth, type);
}

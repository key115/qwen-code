/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/mcp` dialog
 * (ui/components/mcp/MCPManagementDialog.tsx): the server-list → detail →
 * tool/resource step navigation stack, per-step headers and footers, the
 * source-grouped server list with status icons and approval/auth states,
 * the tool and resource lists with their scroll hints. Server actions and
 * mutations are reported to the backend via callbacks.
 *
 * 日本語
 * ink 版 `/mcp` ダイアログ（ui/components/mcp/MCPManagementDialog.tsx）の OpenTUI 互換実装:
 * サーバー一覧 → 詳細 → ツール/リソース、という段階遷移のナビゲーションスタック、段階ごとの
 * ヘッダーとフッター、取得元（source）ごとにグループ化したサーバー一覧（状態アイコンと
 * 承認/認証状態付き）、スクロールヒント付きのツール一覧とリソース一覧を描画する。
 * サーバーへの操作や変更はコールバックでバックエンドへ通知する。
 */

// 【補足】このファイルの役割:
//  - MCP（Model Context Protocol: 外部ツールやリソースを LLM に提供するサーバーとの接続規格）の
//    サーバー管理ダイアログ OpenTuiMcpDialog を提供する。
//  - 表示用の純粋関数（状態アイコン/色、グループ化、操作一覧の組み立て、フッター文言、
//    スクロール位置の計算）も export し、dialogs-mcp.test.ts / dialogs-mcp.test.tsx から単体テストされる。
//  - 主な利用元: opentui-dialog-mount.tsx（servers は dialog-data.ts で組み立て、
//    getMcpServerTools / getMcpServerResources で選択サーバーのツール/リソースを取得、
//    再接続・有効/無効・認証などの操作は onServerAction（runMcpAction）で実行）。
//  - 低い端末でも枠が領域からはみ出さないよう、各段階で「枠の行数」を測り、一覧は残りの行数で
//    表示範囲（ウィンドウ）を決める設計。カーソルが見えない行に移動しない（0 行なら操作を拒否）ことが重要。

import { useEffect, useState } from 'react';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { ICON } from '../constants.js';
import { toOriginalKey } from './key-map.js';
import { useBatchSafeCursor } from './batch-cursor.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import {
  DialogFrame,
  FooterHint,
  dialogContentWidth,
} from './dialogs-shared.js';
import {
  chromeRows,
  clipToRows,
  findNextEnabledIndex,
  followScrollOffset,
  wrappedRows,
} from './dialogs-core.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  clipToWidth,
  getCachedStringWidth,
  sanitizeTerminalLine,
  truncateToWidth,
} from '../utils/textUtils.js';

// 【補足】ダイアログの段階（画面）ID。`as const` で値をリテラル型に固定し、下の McpManagementStep 型
// （'server-list' | 'server-detail' | ...）を導出する。
// 【補足】AUTHENTICATE 段階へ遷移する処理はこのファイル内には無く（'authenticate' 操作は onServerAction へ
// 渡される）、到達した場合は「Loading...」だけを表示する。
export const MCP_MANAGEMENT_STEPS = {
  SERVER_LIST: 'server-list',
  SERVER_DETAIL: 'server-detail',
  TOOL_LIST: 'tool-list',
  TOOL_DETAIL: 'tool-detail',
  RESOURCE_LIST: 'resource-list',
  RESOURCE_DETAIL: 'resource-detail',
  AUTHENTICATE: 'authenticate',
} as const;

export type McpManagementStep =
  (typeof MCP_MANAGEMENT_STEPS)[keyof typeof MCP_MANAGEMENT_STEPS];

// 【補足】サーバー設定の取得元。user = ユーザー設定、project / workspace = プロジェクト側の設定、
// system = システム設定、extension = 拡張機能が提供するサーバー。MCP_SOURCE_ORDER が一覧での表示順。
export type McpServerSource =
  | 'user'
  | 'project'
  | 'workspace'
  | 'system'
  | 'extension';

export const MCP_SOURCE_ORDER: readonly McpServerSource[] = [
  'user',
  'project',
  'workspace',
  'system',
  'extension',
];

// 【補足】一覧・詳細に表示する 1 サーバーの情報（dialog-data.ts で core の状態から組み立てられる）。
//  - status: 接続状態（connected / connecting / disconnected）
//  - invalidToolCount: スキーマ不正などで使えないツールの数
//  - isDisabled: 設定で無効化されているか / approvalState: プロジェクト由来サーバーの承認待ち・拒否状態
//  - requiresAuth / hasOAuthTokens: OAuth 認証が必要か / 認証トークンを保持済みか
//  - command / workingDirectory: stdio 型サーバーの起動コマンドと作業ディレクトリ / error: 接続エラー内容
export interface McpServerInfo {
  name: string;
  status: MCPServerStatus;
  source: McpServerSource;
  configPath?: string;
  toolCount: number;
  invalidToolCount: number;
  promptCount: number;
  resourceCount: number;
  isDisabled: boolean;
  hasOAuthTokens: boolean;
  requiresAuth: boolean;
  approvalState?: 'pending' | 'rejected';
  command?: string;
  workingDirectory?: string;
  error?: string;
}

// 【補足】サーバーが提供する 1 ツールの表示用情報。annotations は MCP 仕様のツール注釈
// （destructive = 破壊的操作、idempotent = 冪等、readOnly = 読み取り専用、openWorld = 外部世界とやり取りする）。
export interface McpToolInfo {
  name: string;
  description?: string;
  isValid: boolean;
  invalidReason?: string;
  annotations?: {
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    readOnlyHint?: boolean;
    openWorldHint?: boolean;
  };
}

// 【補足】サーバーが提供する 1 リソース（MCP の resources: URI で識別される読み取り可能なデータ）。
export interface McpResourceInfo {
  uri: string;
  name?: string;
  title?: string;
}

/** Parity of getStatusIcon in mcp/utils.ts. （mcp/utils.ts の getStatusIcon と同じ。接続状態のアイコン） */
export function mcpStatusIcon(status: string): string {
  switch (status) {
    case 'connected':
      return '✓';
    case 'connecting':
      return '…';
    case 'disconnected':
      return '✗';
    default:
      return '?';
  }
}

/** Parity of getStatusColor in mcp/utils.ts. （mcp/utils.ts の getStatusColor と同じ。接続状態の色名。実際の色への変換は描画時に statusTextColor で行う） */
export function mcpStatusColor(
  status: string,
): 'green' | 'yellow' | 'red' | 'gray' {
  switch (status) {
    case 'connected':
      return 'green';
    case 'connecting':
      return 'yellow';
    case 'disconnected':
      return 'red';
    default:
      return 'gray';
  }
}

/** Parity of getSourceDisplayName in mcp/utils.ts. （mcp/utils.ts の getSourceDisplayName と同じ。取得元のグループ見出し） */
export function mcpSourceDisplayName(source: string): string {
  switch (source) {
    case 'user':
      return t('User MCPs');
    case 'project':
      return t('Project MCPs');
    case 'workspace':
      return t('Workspace Settings');
    case 'system':
      return t('System Settings');
    case 'extension':
      return t('Extension MCPs');
    default:
      return source;
  }
}

export interface McpServerGroup {
  source: McpServerSource;
  displayName: string;
  servers: McpServerInfo[];
}

/**
 * Parity of groupServersBySource: SOURCE_ORDER grouping. （groupServersBySource と同じ: SOURCE_ORDER 順でグループ化）
 * 【補足】1. Map で取得元ごとにサーバーを集め（グループ内は入力順のまま）、
 * 2. MCP_SOURCE_ORDER の順に、空でないグループだけを結果に並べる。
 */
export function groupMcpServersBySource(
  servers: readonly McpServerInfo[],
): McpServerGroup[] {
  const groups = new Map<McpServerSource, McpServerInfo[]>();
  for (const server of servers) {
    const existing = groups.get(server.source);
    if (existing) existing.push(server);
    else groups.set(server.source, [server]);
  }
  const result: McpServerGroup[] = [];
  for (const source of MCP_SOURCE_ORDER) {
    const groupServers = groups.get(source);
    if (groupServers && groupServers.length > 0) {
      result.push({
        source,
        displayName: mcpSourceDisplayName(source),
        servers: groupServers,
      });
    }
  }
  return result;
}

/**
 * Parity of the server-row status text (approval/auth overrides first). （サーバー行の状態テキストと同じ。承認/認証の状態を優先して表示）
 * 【補足】優先順位: 無効 > 承認待ち/拒否 > 要認証（認証が必要で未接続）> 接続状態そのもの。
 */
export function mcpServerStatusText(server: McpServerInfo): string {
  const awaitingApproval = !server.isDisabled && !!server.approvalState;
  const needsAuth =
    !server.isDisabled &&
    !awaitingApproval &&
    !!server.requiresAuth &&
    server.status !== MCPServerStatus.CONNECTED;
  if (server.isDisabled) return t('disabled');
  if (awaitingApproval) {
    return server.approvalState === 'rejected'
      ? t('rejected — edit config to re-approve')
      : t('needs approval');
  }
  if (needsAuth) return t('needs authentication');
  return t(server.status);
}

/** Parity of the server-row status color rules. （サーバー行の色分け規則と同じ。無効・承認待ち・要認証は黄色、それ以外は接続状態の色） */
export function mcpServerRowColor(
  server: McpServerInfo,
): 'green' | 'yellow' | 'red' | 'gray' {
  const awaitingApproval = !server.isDisabled && !!server.approvalState;
  const needsAuth =
    !server.isDisabled &&
    !awaitingApproval &&
    !!server.requiresAuth &&
    server.status !== MCPServerStatus.CONNECTED;
  if (server.isDisabled || awaitingApproval || needsAuth) return 'yellow';
  return mcpStatusColor(server.status);
}

// 【補足】サーバー詳細画面で選べる操作。view-tools / view-resources はダイアログ内の画面遷移、
// それ以外（再接続・承認・有効/無効・認証・認証解除）は onServerAction でバックエンドに処理させる。
export type McpServerAction =
  | 'view-tools'
  | 'view-resources'
  | 'reconnect'
  | 'approve'
  | 'toggle-disable'
  | 'authenticate'
  | 'clear-auth';

/**
 * Parity of ServerDetailStep's conditional action list. （ServerDetailStep の条件付き操作一覧と同じ）
 * 【補足】サーバーの状態に応じて出す操作を決める:
 *  - ツール閲覧: 有効でツールが 1 つ以上ある
 *  - リソース閲覧: 呼び出し側がリソース取得に対応（resourcesSupported）し、有効でリソースがある
 *  - 再接続: 有効・承認待ちでない・切断中
 *  - 承認: 承認待ち/拒否状態で、呼び出し側が承認操作に対応（approveSupported）
 *  - 有効/無効の切り替え: 常に表示
 *  - (再)認証: 有効で承認待ちでない / 認証解除: 有効でトークン保持済み
 * 引数の `= {}` はデフォルト引数（省略時は空オブジェクト）。
 */
export function buildMcpServerActions(
  server: McpServerInfo,
  options: { resourcesSupported?: boolean; approveSupported?: boolean } = {},
): Array<{ key: string; label: string; action: McpServerAction }> {
  const result: Array<{ key: string; label: string; action: McpServerAction }> =
    [];
  const awaitingApproval = !server.isDisabled && !!server.approvalState;

  if (!server.isDisabled && server.toolCount > 0) {
    result.push({
      key: 'view-tools',
      label: t('View tools'),
      action: 'view-tools',
    });
  }
  if (
    options.resourcesSupported &&
    !server.isDisabled &&
    server.resourceCount > 0
  ) {
    result.push({
      key: 'view-resources',
      label: t('View resources'),
      action: 'view-resources',
    });
  }
  if (
    !server.isDisabled &&
    !awaitingApproval &&
    server.status === 'disconnected'
  ) {
    result.push({
      key: 'reconnect',
      label: t('Reconnect'),
      action: 'reconnect',
    });
  }
  if (awaitingApproval && options.approveSupported) {
    result.push({ key: 'approve', label: t('Approve'), action: 'approve' });
  }
  result.push({
    key: 'toggle-disable',
    label: server.isDisabled ? t('Enable') : t('Disable'),
    action: 'toggle-disable',
  });
  if (!server.isDisabled && !awaitingApproval) {
    result.push({
      key: 'authenticate',
      label: server.hasOAuthTokens ? t('Re-authenticate') : t('Authenticate'),
      action: 'authenticate',
    });
  }
  if (!server.isDisabled && server.hasOAuthTokens) {
    result.push({
      key: 'clear-auth',
      label: t('Clear Authentication'),
      action: 'clear-auth',
    });
  }
  return result;
}

/** Parity of the per-step footer hints in MCPManagementDialog. （MCPManagementDialog の段階ごとのフッターヒントと同じ） */
export function mcpStepFooter(
  step: McpManagementStep,
  serverCount: number,
): string {
  switch (step) {
    case MCP_MANAGEMENT_STEPS.SERVER_LIST:
      return serverCount === 0
        ? t('Esc to close')
        : t('↑↓ to navigate · Enter to select · Esc to close');
    case MCP_MANAGEMENT_STEPS.SERVER_DETAIL:
    case MCP_MANAGEMENT_STEPS.TOOL_LIST:
    case MCP_MANAGEMENT_STEPS.RESOURCE_LIST:
      return t('↑↓ to navigate · Enter to select · Esc to back');
    case MCP_MANAGEMENT_STEPS.TOOL_DETAIL:
    case MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL:
      return t('Esc to back');
    case MCP_MANAGEMENT_STEPS.AUTHENTICATE:
      return t('Esc to go back');
    default:
      return t('Esc to close');
  }
}

/** ink's VISIBLE_TOOLS_COUNT / VISIBLE_RESOURCES_COUNT. （ink の VISIBLE_TOOLS_COUNT / VISIBLE_RESOURCES_COUNT。ツール/リソース一覧の最大表示行数） */
const MCP_LIST_MAX_ROWS = 10;
/** ink's ResourceListStep floors the URI column at thirty columns. （ink の ResourceListStep は URI 列の幅を最低 30 桁確保する） */
const MCP_RESOURCE_URI_MIN_COLUMNS = 30;

/**
 * Clamp-style navigation — ink's server/tool/resource steps clamp here; the
 * server-detail action list is a radio list and wraps instead.
 *
 * 日本語
 * 端で止まる（clamp）方式のカーソル移動 — ink のサーバー/ツール/リソース段階はここで止まる。
 * サーバー詳細の操作一覧はラジオリストなので、代わりに端で反対側へ折り返す（findNextEnabledIndex）。
 */
export function clampNavIndex(
  current: number,
  count: number,
  direction: 'up' | 'down',
): number {
  return direction === 'down'
    ? Math.min(count - 1, current + 1)
    : Math.max(0, current - 1);
}

export interface OpenTuiMcpDialogProps {
  servers: readonly McpServerInfo[];
  /** Backend feeds the selected server's tools/resources on demand. （選択中サーバーのツール/リソースは、必要になった時点でバックエンドが供給する） */
  getServerTools?: (server: McpServerInfo) => readonly McpToolInfo[];
  getServerResources?: (server: McpServerInfo) => readonly McpResourceInfo[];
  onClose: () => void;
  onServerAction?: (server: McpServerInfo, action: McpServerAction) => void;
  /** The popup region's row budget; the tool and resource lists window from it. （ポップアップ領域の行予算。ツール/リソース一覧の表示範囲はここから決まる） */
  availableTerminalHeight?: number;
}

/**
 * The window a committed frame slices with: the state offset clamped into
 * range, then re-anchored to the cursor when the cursor sits outside it. The
 * state the effect maintains lags one render behind a cursor or budget
 * change, and a list that changed identity (another server's tools, a
 * re-entered step) resets the cursor while the state still holds the previous
 * list's window — an un-anchored return would paint that window with the
 * cursor's row absent while Enter keeps committing it. followScrollOffset
 * leaves an in-window cursor's offset untouched, so a hover still cannot
 * shift the window under the pointer; a zero-row window has no anchor to
 * follow to, so the offset only clamps.
 *
 * 日本語
 * 確定した（描画される）フレームが一覧を切り出すのに使う表示窓: state のオフセットを範囲内に丸め、
 * カーソルがその外にあればカーソルに合わせて窓を置き直す。エフェクトが管理する state は、カーソルや
 * 行予算の変化に対して 1 描画遅れる。また一覧そのものが別物に変わった（別サーバーのツール、
 * 段階への再入場）場合はカーソルがリセットされるのに、state は前の一覧の窓を保持したままになる —
 * 置き直さずに返すと、カーソル行が無い窓を描きながら Enter ではその行を確定してしまう。
 * followScrollOffset は窓内にあるカーソルのオフセットは変えないので、ホバーでポインター下の窓が
 * ずれることは依然として無い。0 行の窓には合わせる基準が無いので、オフセットを丸めるだけ。
 */
export function resolveFollowScrollOffset(
  offset: number,
  cursor: number,
  itemCount: number,
  windowRows: number,
): number {
  const clamped = Math.max(
    0,
    Math.min(offset, Math.max(0, itemCount - windowRows)),
  );
  if (windowRows < 1) return clamped;
  return followScrollOffset(cursor, clamped, itemCount, windowRows);
}

/**
 * BaseSelectionList's scroll-follow for the tool/resource lists: the window
 * lives in state and only moves when the cursor's row would leave it, so a
 * hover — which sets the cursor to a painted row — can never shift the window
 * under the pointer. Deriving the offset from the cursor on every render pins
 * the cursor to the window's bottom edge instead, and a click then opens a
 * different row than the one it landed on.
 *
 * 日本語
 * ツール/リソース一覧用の、BaseSelectionList と同じスクロール追従: 窓の位置は state に持ち、
 * カーソル行が窓から出そうなときだけ動かす。これによりホバー（カーソルを描画中の行に合わせる）で
 * ポインター下の窓がずれることは決して無い。毎描画でカーソルからオフセットを導出すると、
 * カーソルが窓の下端に貼り付いてしまい、クリックすると着地した行とは別の行が開いてしまう。
 * 【補足】useEffect で state を追従させつつ、戻り値は resolveFollowScrollOffset で
 * 「この描画で正しい値」に補正して返す（state 更新の 1 描画遅れを吸収する）。
 */
function useFollowScrollOffset(
  cursor: number,
  itemCount: number,
  windowRows: number,
): number {
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    if (windowRows < 1) return;
    const next = followScrollOffset(cursor, offset, itemCount, windowRows);
    if (next !== offset) setOffset(next);
  }, [cursor, offset, itemCount, windowRows]);
  return resolveFollowScrollOffset(offset, cursor, itemCount, windowRows);
}

// 【補足】/mcp ダイアログ本体。全体の流れ:
//  1. navigationStack（段階 ID の配列）の末尾を現在の段階とし、Enter で push、Esc で pop する。
//  2. 段階ごとのヘッダー文字列を先に作り、その折り返し行数から枠の行数（stepChromeRows）を求める。
//  3. 残りの行数で各一覧の表示範囲（ウィンドウ）を計算し、useFollowScrollOffset でカーソルに追従させる。
//  4. useKeyboard で段階ごとにキー操作（↑↓ / Enter / Esc）を処理する。マウスのホバー/クリックも同等に扱う。
//  5. 段階に応じて header と本文（renderServerList 等）を描画する。
export function OpenTuiMcpDialog(props: OpenTuiMcpDialogProps) {
  const {
    servers,
    getServerTools,
    getServerResources,
    onClose,
    onServerAction,
  } = props;

  const [navigationStack, setNavigationStack] = useState<string[]>([
    MCP_MANAGEMENT_STEPS.SERVER_LIST,
  ]);
  // ink derives the selected server from the live list (useMemo on
  // [servers, selectedServerIndex]) so a reload after an action refreshes
  // the detail view; keying by name survives the host rebuilding the array.
  // ink は選択中サーバーを最新の一覧から導出する（[servers, selectedServerIndex] に対する useMemo）ので、
  // 操作後の再読み込みで詳細ビューも更新される。ここでは名前をキーにすることで、ホスト側が配列を
  // 作り直しても選択が保たれる。
  const [selectedServerName, setSelectedServerName] = useState<string | null>(
    null,
  );
  const selectedServer = selectedServerName
    ? (servers.find((server) => server.name === selectedServerName) ?? null)
    : null;
  const [selectedTool, setSelectedTool] = useState<McpToolInfo | null>(null);
  const [selectedResource, setSelectedResource] =
    useState<McpResourceInfo | null>(null);
  // 【補足】一覧ごとのカーソル（サーバー / 詳細の操作 / ツール / リソース）。useBatchSafeCursor
  // （batch-cursor.ts）は state と ref を同時に更新するので、キーが連続して届いても ref から最新値を読める。
  // `{ cursor: serverCursor, ... } = ...` は分割代入でプロパティ名を別名に付け替える構文。
  const {
    cursor: serverCursor,
    cursorRef: serverCursorRef,
    setCursor: setServerCursor,
  } = useBatchSafeCursor();
  const {
    cursor: actionCursor,
    cursorRef: actionCursorRef,
    setCursor: setActionCursor,
  } = useBatchSafeCursor();
  const {
    cursor: toolCursor,
    cursorRef: toolCursorRef,
    setCursor: setToolCursor,
  } = useBatchSafeCursor();
  const {
    cursor: resourceCursor,
    cursorRef: resourceCursorRef,
    setCursor: setResourceCursor,
  } = useBatchSafeCursor();

  const regionHeight = clampDialogHeight(props.availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const contentWidth = dialogContentWidth(width);

  // 【補足】スタックの末尾が現在の段階。`as McpManagementStep` は型アサーション（キャスト）で、
  // スタックを string[] で持っているため段階 ID の型に読み替えている。
  const currentStep = (navigationStack[navigationStack.length - 1] ??
    MCP_MANAGEMENT_STEPS.SERVER_LIST) as McpManagementStep;

  const serverTools = selectedServer
    ? (getServerTools?.(selectedServer) ?? [])
    : [];
  const serverResources = selectedServer
    ? (getServerResources?.(selectedServer) ?? [])
    : [];

  // The step header's runs, shared by the charge below and the paint: a
  // config-owned server name or resource URI wraps on a narrow terminal, and
  // a flat two-row charge under-pays it, growing the unshrinkable frame past
  // the region. The tool detail's annotation chips share the name's row, so
  // the name clips to what the chips leave and the row stays one.
  // 段階ヘッダーの文字列群。下の行数計上と実際の描画の両方で共有する: 設定由来のサーバー名や
  // リソース URI は狭い端末で折り返すので、一律 2 行で計上すると不足し、縮まない枠が領域を超えて
  // 伸びてしまう。ツール詳細の注釈チップ（[destructive] 等）は名前と同じ行に並ぶので、名前は
  // チップが残した幅に切り詰め、行が 1 行のままになるようにする。
  const toolDetailChips = selectedTool?.annotations
    ? [
        selectedTool.annotations.destructiveHint
          ? ` [${t('destructive')}]`
          : '',
        selectedTool.annotations.idempotentHint ? ` [${t('idempotent')}]` : '',
        selectedTool.annotations.readOnlyHint ? ` [${t('read-only')}]` : '',
        selectedTool.annotations.openWorldHint ? ` [${t('open-world')}]` : '',
      ].join('')
    : '';
  const toolDetailName = clipToWidth(
    selectedTool?.name || t('Tool Detail'),
    Math.max(1, contentWidth - getCachedStringWidth(toolDetailChips)),
  );
  const serverDetailTitle = selectedServer?.name || t('Server Detail');
  const toolListTitle = t('Tools for {{serverName}}', {
    serverName: selectedServer?.name || 'Server',
  });
  const toolListCount = `(${serverTools.length} ${
    serverTools.length === 1 ? t('tool') : t('tools')
  })`;
  const resourceListTitle = t('Resources for {{serverName}}', {
    serverName: selectedServer?.name || 'Server',
  });
  const resourceListCount = `(${serverResources.length} ${
    serverResources.length === 1 ? t('resource') : t('resources')
  })`;
  const resourceDetailTitle = selectedResource?.uri || t('Resource Detail');
  const serverSubline = t('Server');
  const authenticateTitle = t('OAuth Authentication');
  const serverListTitle = t('Manage MCP servers');
  const serverListCount = `${servers.length} ${
    servers.length === 1 ? t('server') : t('servers')
  }`;
  // 【補足】`(() => { ... })()` は即時実行関数（IIFE）。switch の結果を const に入れるための書き方。
  const headerRuns: string[] = (() => {
    switch (currentStep) {
      case MCP_MANAGEMENT_STEPS.SERVER_DETAIL:
        return [serverDetailTitle];
      case MCP_MANAGEMENT_STEPS.TOOL_LIST:
        return [toolListTitle, toolListCount];
      case MCP_MANAGEMENT_STEPS.TOOL_DETAIL:
        return [toolDetailName + toolDetailChips, serverSubline];
      case MCP_MANAGEMENT_STEPS.RESOURCE_LIST:
        return [resourceListTitle, resourceListCount];
      case MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL:
        return [resourceDetailTitle, serverSubline];
      case MCP_MANAGEMENT_STEPS.AUTHENTICATE:
        return [authenticateTitle];
      default:
        return [serverListTitle, serverListCount];
    }
  })();
  const footerText = mcpStepFooter(currentStep, servers.length);
  // The frame (4), the body's margin row (1) and the footer hint's margin
  // row (1) are the rows no run can wrap into; the header and footer runs
  // are charged the rows they wrap into at the content width. All four
  // cursor-driven bodies — the server list, the detail's action column, and
  // the tool and resource lists — window from what is left instead of
  // mapping every row into the clipped frame, where the cursor kept walking
  // rows nothing painted and Enter opened them. A zero-row window refuses
  // the arrows and Enter the way the shared list hook does.
  // 枠 (4)、本文の余白行 (1)、フッターヒントの余白行 (1) は折り返し得ない行。ヘッダーとフッターの
  // 文字列は内容幅で折り返した行数で計上する。カーソルで操作する 4 つの本文 — サーバー一覧、詳細の
  // 操作列、ツール一覧、リソース一覧 — はすべて、全行をクリップされた枠に流し込むのではなく、残りの
  // 行数から表示範囲を決める（以前は何も描かれていない行をカーソルが歩き、Enter でそれを開いていた）。
  // 0 行の窓では、共通リストフックと同様に矢印キーと Enter を拒否する。
  const stepChromeRows = chromeRows({
    fixed: 6,
    runs: [
      ...headerRuns.map((text) => ({ text, width: contentWidth })),
      { text: footerText, width: contentWidth },
    ],
  });
  const listWindowRows =
    regionHeight === undefined
      ? MCP_LIST_MAX_ROWS
      : Math.max(0, Math.min(MCP_LIST_MAX_ROWS, regionHeight - stepChromeRows));
  // ink windows only the tool and resource lists (VISIBLE_*_COUNT); the
  // server list and the detail column are unwindowed there, so they pay out
  // of the full region budget instead of the ten-row cap — a tall region
  // paints every row it can pay for.
  // ink が表示範囲を制限するのはツール一覧とリソース一覧だけ（VISIBLE_*_COUNT）。サーバー一覧と
  // 詳細列は無制限なので、10 行の上限ではなく領域の行予算全体から支払う — 背の高い領域なら
  // 払える限りすべての行を描く。
  // 【補足】undefined（高さ制限なし）の場合は各所で「全行表示」として扱う。
  const bodyWindowRows =
    regionHeight === undefined
      ? undefined
      : Math.max(0, regionHeight - stepChromeRows);

  // 【補足】段階スタックの push / pop。最初の段階（サーバー一覧）より前には戻らない。
  // 配列を直接変更せず新しい配列を作るのは、React が参照の変化で再描画を判断するため（イミュータブル更新）。
  const navigateToStep = (step: string) =>
    setNavigationStack((prev) => [...prev, step]);
  const navigateBack = () =>
    setNavigationStack((prev) => (prev.length <= 1 ? prev : prev.slice(0, -1)));

  const groupedServers = groupMcpServersBySource(servers);
  // Derive the flat navigation list from the grouped render order, not the
  // raw prop order: groupMcpServersBySource reorders by source (user first),
  // so indexing the raw prop would open a different server than highlighted.
  // ナビゲーション用の平坦な一覧は、props の元の順序ではなくグループ化後の描画順から作る:
  // groupMcpServersBySource は取得元順（user が先頭）に並べ替えるので、元の配列を添字で引くと
  // ハイライトとは別のサーバーを開いてしまう。
  const flatServers = groupedServers.flatMap((group) => group.servers);
  const detailActions = selectedServer
    ? buildMcpServerActions(selectedServer, {
        resourcesSupported: !!getServerResources,
        approveSupported: !!onServerAction,
      })
    : [];

  // The server list's rows are not 1:1 with the servers: each group paints a
  // header row, and groups after the first pay the group box's marginBottom.
  // The window charges those rows by windowing over the flat row list, with
  // the cursor's position mapped to its row.
  // サーバー一覧の行はサーバーと 1 対 1 ではない: 各グループは見出し行を描き、2 つ目以降のグループは
  // グループ枠の marginBottom（空行）も払う。表示窓は平坦化した行リストの上で窓を取ることでそれらの行も
  // 計上し、カーソル位置（サーバー番号）は対応する行番号に変換する。
  // 【補足】ServerRow は kind で区別するユニオン型: gap（空行）/ header（グループ見出し）/ server（サーバー行）。
  // flatIndex は flatServers 内の添字で、カーソル値と比較するのに使う。関数内で type を宣言しているのは
  // このコンポーネントでしか使わないため（スコープを局所化）。
  type ServerRow =
    | { kind: 'gap'; key: string }
    | { kind: 'header'; key: string; displayName: string; configPath?: string }
    | {
        kind: 'server';
        key: string;
        server: McpServerInfo;
        flatIndex: number;
      };
  const serverRows: ServerRow[] = [];
  // 【補足】単独の `{ ... }` ブロックは変数 flatIndex のスコープをこの中に閉じ込めるためのもの。
  {
    let flatIndex = 0;
    groupedServers.forEach((group, groupIndex) => {
      if (groupIndex > 0) {
        serverRows.push({ kind: 'gap', key: `gap-${group.source}` });
      }
      serverRows.push({
        kind: 'header',
        key: `header-${group.source}`,
        displayName: group.displayName,
        configPath: group.servers[0]?.configPath,
      });
      for (const server of group.servers) {
        serverRows.push({
          kind: 'server',
          key: server.name,
          server,
          flatIndex,
        });
        flatIndex += 1;
      }
    });
  }
  const serverCursorRow = Math.max(
    0,
    serverRows.findIndex(
      (row) => row.kind === 'server' && row.flatIndex === serverCursor,
    ),
  );
  // The debug hint is pinned below the windowed list rather than windowed
  // with it: the cursor can only sit on a server row, so a window that
  // follows it never scrolls the tail rows into view — the one diagnostic
  // the long-list case exists for would never paint. Its two rows come out
  // of the step's region budget, so the frame still fits the region, and it
  // only takes them when the list keeps a row of its own — at exactly two
  // budget rows the hint would leave the list zero, painting no server while
  // the header still counts them and refusing every key that addresses a row.
  // デバッグのヒント（「qwen --debug でエラーログを確認」）は、表示窓の中ではなく窓の下に固定する:
  // カーソルはサーバー行にしか乗らないので、カーソル追従の窓では末尾の行が決してスクロールで見えてこない —
  // 長い一覧のときにこそ必要な唯一の診断情報が、永遠に描かれなくなってしまう。ヒントの 2 行は段階の
  // 行予算から差し引くので枠は領域に収まり、しかも一覧側に最低 1 行が残るときだけ確保する —
  // 予算がちょうど 2 行のときにヒントを出すと一覧が 0 行になり、ヘッダーはサーバー数を数えているのに
  // 1 台も描かれず、行を対象とするキーがすべて拒否されてしまう。
  // 【補足】ヒントは「切断中・有効・承認待ちでない」サーバーが 1 つでもあり、かつ行予算が無制限（undefined）
  // または 3 行以上（ヒント 2 行 + 一覧 1 行）あるときだけ出す。
  const debugHintRows =
    servers.some(
      (s) => s.status === 'disconnected' && !s.isDisabled && !s.approvalState,
    ) &&
    (bodyWindowRows === undefined || bodyWindowRows >= 3)
      ? 2
      : 0;
  const serverWindowRows =
    bodyWindowRows === undefined
      ? serverRows.length
      : Math.max(0, bodyWindowRows - debugHintRows);
  const serverListOffset = useFollowScrollOffset(
    serverCursorRow,
    serverRows.length,
    serverWindowRows,
  );

  // The detail step is one flat column — the info rows, the spacer, then the
  // action rows — and the window follows the action cursor in physical rows,
  // so Enter always commits a painted action even when a wrapped info value
  // costs more rows than one.
  // 詳細段階は 1 本の平坦な列 — 情報行、空行、操作行の順 — で、表示窓は操作カーソルを物理行単位で
  // 追従する。そのため、折り返した情報値が 1 行より多く行を使っても、Enter は必ず描画中の操作を確定する。
  const detailInfoRows: Array<{ label: string; value: string; red?: boolean }> =
    selectedServer
      ? [
          {
            label: t('Status:'),
            value: mcpServerStatusText(selectedServer),
          },
          {
            label: t('Source:'),
            value: mcpSourceDisplayName(selectedServer.source),
          },
          ...(selectedServer.command
            ? [{ label: t('Command:'), value: selectedServer.command }]
            : []),
          {
            label: t('Tools:'),
            value: `${selectedServer.toolCount} ${selectedServer.toolCount === 1 ? t('tool') : t('tools')}`,
          },
          {
            label: t('Prompts:'),
            value: String(selectedServer.promptCount),
          },
          {
            label: t('Resources:'),
            value: String(selectedServer.resourceCount),
          },
          ...(selectedServer.error
            ? [{ label: t('Error:'), value: selectedServer.error, red: true }]
            : []),
        ]
      : [];
  // The info values paint as many rows as they wrap into — the Error row is
  // the only diagnostic the dialog carries — so each is charged those rows
  // at its column; the spacer and the action rows are one row each. The
  // window follows the action cursor in physical rows, so Enter always
  // commits a painted action even when a wrapped value costs more rows than
  // one.
  // 情報値は折り返した行数だけ描かれる — Error 行はこのダイアログが持つ唯一の診断情報 — ので、
  // それぞれ自分の列幅で折り返した行数を計上する。空行と操作行は 1 行ずつ。表示窓は操作カーソルを
  // 物理行単位で追従するので、折り返した値が 1 行より多く使っても、Enter は必ず描画中の操作を確定する。
  // 【補足】値の列幅は内容幅 − ラベル列 20 桁。naturalDetailRows は各項目の「本来の」行数。
  const detailValueWidth = Math.max(1, contentWidth - 20);
  const naturalDetailRows: number[] =
    detailInfoRows.length === 0
      ? []
      : [
          ...detailInfoRows.map((row) =>
            wrappedRows(sanitizeTerminalLine(row.value), detailValueWidth),
          ),
          1,
          ...detailActions.map(() => 1),
        ];
  // An info value taller than the whole window (a parse error out of a bad
  // handshake) would make the whole-entry paint predicate below
  // unsatisfiable — the Error row, the only diagnostics the dialog carries,
  // would never paint while Enter still commits the action rows below it.
  // Only that case caps: the entry charges the window minus the rows the
  // entries below it pay, and the paint clips to the same rows, so the
  // value's leading rows and the actions can paint together.
  // 窓全体より背の高い情報値（不正なハンドシェイクで出たパースエラーなど）があると、下の「項目を丸ごと
  // 描けるときだけ描く」という条件が満たせなくなる — このダイアログ唯一の診断情報である Error 行が
  // 決して描かれないのに、その下の操作行は Enter で確定できてしまう。上限を設けるのはその場合だけ:
  // その項目は「窓 − それより下の項目が払う行数」を計上し、描画も同じ行数に切り詰めるので、
  // 値の先頭部分と操作行を同時に描ける。
  // 【補足】下のループは末尾の項目から逆順に走査し、rowsBelow（自分より下の項目の合計行数）を
  // 積み上げながら各項目の計上行数 detailEntryRows を決める。続くループで各項目の開始行
  // detailRowStarts（累積和）と合計行数 detailRowCount を求める。
  // `naturalDetailRows[i]!` の `!` は「null/undefined ではない」と型チェッカーに伝える非 null アサーション。
  const detailWindowCap =
    bodyWindowRows === undefined ? undefined : Math.max(1, bodyWindowRows);
  const detailEntryRows: number[] = new Array(naturalDetailRows.length);
  {
    let rowsBelow = 0;
    for (let i = naturalDetailRows.length - 1; i >= 0; i--) {
      const natural = naturalDetailRows[i]!;
      detailEntryRows[i] =
        detailWindowCap !== undefined && natural > detailWindowCap
          ? Math.max(1, detailWindowCap - rowsBelow)
          : natural;
      rowsBelow += detailEntryRows[i]!;
    }
  }
  const detailRowStarts: number[] = [];
  let detailRowCount = 0;
  for (const rows of detailEntryRows) {
    detailRowStarts.push(detailRowCount);
    detailRowCount += rows;
  }
  // 【補足】操作カーソルが指す項目は「情報行の数 + 空行 1 + actionCursor」番目。その開始行を窓の追従対象にする。
  const detailCursorRow =
    detailRowStarts[
      Math.min(
        detailInfoRows.length + 1 + actionCursor,
        Math.max(0, detailEntryRows.length - 1),
      )
    ] ?? 0;
  const detailWindowRows = bodyWindowRows ?? detailRowCount;
  const detailOffset = useFollowScrollOffset(
    detailCursorRow,
    detailRowCount,
    detailWindowRows,
  );

  const toolScrollOffset = useFollowScrollOffset(
    toolCursor,
    serverTools.length,
    listWindowRows,
  );
  const resourceScrollOffset = useFollowScrollOffset(
    resourceCursor,
    serverResources.length,
    listWindowRows,
  );

  // 【補足】キー処理。段階ごとに分岐する:
  //  - サーバー一覧: Esc で閉じる、↑↓ で移動（端で停止）、Enter で詳細へ
  //  - それ以外の段階: Esc で 1 段戻る
  //  - サーバー詳細: ↑↓ で操作を移動（端で折り返し）、Enter で画面遷移またはバックエンドへの操作依頼
  //  - ツール/リソース一覧: ↑↓ で移動、Enter で詳細へ
  // keyMatchers[Command.SELECTION_UP] 等は ink 版と共通のキー割り当て定義（↑ や Ctrl+P など）で判定する。
  // カーソル値は state ではなく ref（xxxCursorRef.current）から読み、連続入力でも最新値を使う。
  useKeyboard((key) => {
    const original = toOriginalKey(key);
    const { name } = original;

    if (currentStep === MCP_MANAGEMENT_STEPS.SERVER_LIST) {
      if (name === 'escape') {
        onClose();
        return;
      }

      // The same zero-row refusal the tool and resource lists have: with no
      // row painted, the arrows would walk an invisible cursor and Enter
      // would open a server the user never saw highlighted. Escape stays live
      // above — it addresses the dialog, not a row.
      // ツール/リソース一覧と同じ「0 行なら拒否」: 1 行も描かれていないのに矢印を受け付けると見えない
      // カーソルが動き、Enter でユーザーがハイライトを見ていないサーバーを開いてしまう。Esc は上で
      // 処理済みのまま有効 — Esc は行ではなくダイアログに対する操作だから。
      if (serverWindowRows < 1) return;
      if (keyMatchers[Command.SELECTION_UP](original)) {
        setServerCursor(
          clampNavIndex(serverCursorRef.current, flatServers.length, 'up'),
        );
      } else if (keyMatchers[Command.SELECTION_DOWN](original)) {
        setServerCursor(
          clampNavIndex(serverCursorRef.current, flatServers.length, 'down'),
        );
      } else if (name === 'return') {
        const server = flatServers[serverCursorRef.current];
        if (server) {
          setSelectedServerName(server.name);
          setActionCursor(0);
          navigateToStep(MCP_MANAGEMENT_STEPS.SERVER_DETAIL);
        }
      }
      return;
    }

    if (name === 'escape') {
      navigateBack();
      return;
    }

    if (currentStep === MCP_MANAGEMENT_STEPS.SERVER_DETAIL) {
      if (detailWindowRows < 1) return;
      if (keyMatchers[Command.SELECTION_UP](original)) {
        setActionCursor(
          findNextEnabledIndex(detailActions, actionCursorRef.current, 'up'),
        );
      } else if (keyMatchers[Command.SELECTION_DOWN](original)) {
        setActionCursor(
          findNextEnabledIndex(detailActions, actionCursorRef.current, 'down'),
        );
      } else if (name === 'return') {
        const action = detailActions[actionCursorRef.current];
        if (!action || !selectedServer) return;
        switch (action.action) {
          case 'view-tools':
            setToolCursor(0);
            navigateToStep(MCP_MANAGEMENT_STEPS.TOOL_LIST);
            break;
          case 'view-resources':
            setResourceCursor(0);
            navigateToStep(MCP_MANAGEMENT_STEPS.RESOURCE_LIST);
            break;
          default:
            onServerAction?.(selectedServer, action.action);
        }
      }
      return;
    }

    if (currentStep === MCP_MANAGEMENT_STEPS.TOOL_LIST) {
      if (listWindowRows < 1) return;
      if (keyMatchers[Command.SELECTION_UP](original)) {
        setToolCursor(
          clampNavIndex(toolCursorRef.current, serverTools.length, 'up'),
        );
      } else if (keyMatchers[Command.SELECTION_DOWN](original)) {
        setToolCursor(
          clampNavIndex(toolCursorRef.current, serverTools.length, 'down'),
        );
      } else if (name === 'return') {
        const tool = serverTools[toolCursorRef.current];
        if (tool) {
          setSelectedTool(tool);
          navigateToStep(MCP_MANAGEMENT_STEPS.TOOL_DETAIL);
        }
      }
      return;
    }

    if (currentStep === MCP_MANAGEMENT_STEPS.RESOURCE_LIST) {
      if (listWindowRows < 1) return;
      if (keyMatchers[Command.SELECTION_UP](original)) {
        setResourceCursor(
          clampNavIndex(
            resourceCursorRef.current,
            serverResources.length,
            'up',
          ),
        );
      } else if (keyMatchers[Command.SELECTION_DOWN](original)) {
        setResourceCursor(
          clampNavIndex(
            resourceCursorRef.current,
            serverResources.length,
            'down',
          ),
        );
      } else if (name === 'return') {
        const resource = serverResources[resourceCursorRef.current];
        if (resource) {
          setSelectedResource(resource);
          navigateToStep(MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL);
        }
      }
    }
  });

  // 【補足】色名（mcpStatusColor 等の戻り値）をテーマの実際の色に変換する。
  const statusTextColor = (color: 'green' | 'yellow' | 'red' | 'gray') =>
    color === 'green'
      ? C.green
      : color === 'yellow'
        ? C.yellow
        : color === 'red'
          ? C.red
          : C.dim;

  // --- Header ---
  // --- ヘッダー ---
  // 【補足】段階ごとのタイトル行。文字列は上の headerRuns と同じものを使い、行数計上と描画を一致させる。
  const header = (() => {
    switch (currentStep) {
      case MCP_MANAGEMENT_STEPS.SERVER_DETAIL:
        return (
          <text fg={C.accent} attributes={1}>
            {serverDetailTitle}
          </text>
        );
      case MCP_MANAGEMENT_STEPS.TOOL_LIST:
        return (
          <box flexDirection="column">
            <text fg={C.accent} attributes={1}>
              {toolListTitle}
            </text>
            <text fg={C.dim}>{toolListCount}</text>
          </box>
        );
      case MCP_MANAGEMENT_STEPS.TOOL_DETAIL:
        return (
          <box flexDirection="column">
            <box flexDirection="row">
              <text fg={C.accent} attributes={1}>
                {toolDetailName}
              </text>
              {selectedTool?.annotations?.destructiveHint && (
                <text fg={C.red}> [{t('destructive')}]</text>
              )}
              {selectedTool?.annotations?.idempotentHint && (
                <text fg={C.yellow}> [{t('idempotent')}]</text>
              )}
              {selectedTool?.annotations?.readOnlyHint && (
                <text fg={C.green}> [{t('read-only')}]</text>
              )}
              {selectedTool?.annotations?.openWorldHint && (
                <text fg={C.text}> [{t('open-world')}]</text>
              )}
            </box>
            <text fg={C.dim}>{serverSubline}</text>
          </box>
        );
      case MCP_MANAGEMENT_STEPS.RESOURCE_LIST:
        return (
          <box flexDirection="column">
            <text fg={C.accent} attributes={1}>
              {resourceListTitle}
            </text>
            <text fg={C.dim}>{resourceListCount}</text>
          </box>
        );
      case MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL:
        return (
          <box flexDirection="column">
            <text fg={C.accent} attributes={1}>
              {resourceDetailTitle}
            </text>
            <text fg={C.dim}>{serverSubline}</text>
          </box>
        );
      case MCP_MANAGEMENT_STEPS.AUTHENTICATE:
        return (
          <text fg={C.accent} attributes={1}>
            {authenticateTitle}
          </text>
        );
      default:
        return (
          <box flexDirection="column">
            <text fg={C.accent} attributes={1}>
              {serverListTitle}
            </text>
            <text fg={C.dim}>{serverListCount}</text>
          </box>
        );
    }
  })();

  // --- Content ---
  // --- 本文 ---
  // 【補足】サーバー一覧の描画。serverRows を窓の範囲で slice し、gap / header / server 行を描き分ける。
  // サーバー名・設定ファイルパス・状態文などは外部（設定ファイルやサーバー）由来なので、
  // すべて sanitizeTerminalLine で端末制御文字を除去してから表示する。
  const renderServerList = () => {
    if (servers.length === 0) {
      return (
        <box flexDirection="column">
          <text fg={C.dim}>{t('No MCP servers configured.')}</text>
          <text fg={C.dim}>
            {t('Add MCP servers to your settings to get started.')}
          </text>
        </box>
      );
    }
    const visibleRows = serverRows.slice(
      serverListOffset,
      serverListOffset + serverWindowRows,
    );
    return (
      <box flexDirection="column">
        {visibleRows.map((row) => {
          if (row.kind === 'gap') {
            return <box key={row.key} height={1} />;
          }
          if (row.kind === 'header') {
            // Every row the window paints is charged one physical row, so
            // the config path — a real filesystem path — clips to what the
            // group name leaves instead of wrapping onto a second row.
            // 窓が描く行はどれも物理 1 行として計上されているので、設定ファイルのパス（実際のファイル
            // システム上のパス）は 2 行目に折り返さず、グループ名が残した幅に切り詰める。
            const nameRun = `  ${row.displayName}`;
            return (
              <box key={row.key} flexDirection="row">
                <text fg={C.text} attributes={1}>
                  {clipToWidth(sanitizeTerminalLine(nameRun), contentWidth)}
                </text>
                {row.configPath ? (
                  <text fg={C.dim}>
                    {clipToWidth(
                      sanitizeTerminalLine(` (${row.configPath})`),
                      Math.max(0, contentWidth - getCachedStringWidth(nameRun)),
                    )}
                  </text>
                ) : null}
              </box>
            );
          }
          const server = row.server;
          const isSelected = row.flatIndex === serverCursor;
          const color = mcpServerRowColor(server);
          // The row is charged one physical row: the marker (2), the name
          // column (30) and the ' · ' separator come off first, and the
          // status run and the invalid-tools run split what is left, in
          // that order.
          // 行は物理 1 行として計上される: 選択マーカー (2)、名前列 (30)、' · ' 区切り (3) を先に引き、
          // 残りを状態の文字列と不正ツール数の文字列がこの順で分け合う。
          // 【補足】2 + 30 + 3 = 35 が下の contentWidth - 35 の内訳。
          // onMouseOver でホバー行にカーソルを合わせ、onMouseUp（クリック）で詳細へ進む。
          const statusRun = clipToWidth(
            sanitizeTerminalLine(
              `${mcpStatusIcon(server.status)} ${mcpServerStatusText(server)}`,
            ),
            Math.max(0, contentWidth - 35),
          );
          const invalidRunBudget = Math.max(
            0,
            contentWidth - 35 - getCachedStringWidth(statusRun),
          );
          return (
            <box
              key={row.key}
              flexDirection="row"
              onMouseOver={() => setServerCursor(row.flatIndex)}
              onMouseUp={() => {
                setServerCursor(row.flatIndex);
                setSelectedServerName(server.name);
                setActionCursor(0);
                navigateToStep(MCP_MANAGEMENT_STEPS.SERVER_DETAIL);
              }}
            >
              <box width={2} flexShrink={0}>
                <text fg={isSelected ? C.accent : C.text}>
                  {isSelected ? '❯' : ' '}
                </text>
              </box>
              <box width={30} flexShrink={0}>
                <text fg={isSelected ? C.accent : C.text}>
                  {truncateToWidth(sanitizeTerminalLine(server.name), 30)}
                </text>
              </box>
              <text fg={C.dim}> · </text>
              <text fg={statusTextColor(color)}>{statusRun}</text>
              {server.invalidToolCount > 0 && (
                <text fg={C.yellow}>
                  {clipToWidth(
                    sanitizeTerminalLine(
                      ` ${t('{{count}} invalid tools', {
                        count: String(server.invalidToolCount),
                      })}`,
                    ),
                    invalidRunBudget,
                  )}
                </text>
              )}
            </box>
          );
        })}
        {debugHintRows > 0 && (
          <>
            <box height={1} />
            <box flexDirection="row">
              <text fg={C.yellow}>
                {clipToWidth(
                  `${ICON.REFERENCE} ${t('Run qwen --debug to see error logs')}`,
                  contentWidth,
                )}
              </text>
            </box>
          </>
        )}
      </box>
    );
  };

  const renderServerDetail = () => {
    if (!selectedServer) {
      return <text fg={C.red}>{t('No server selected')}</text>;
    }
    // One flat column, windowed from the region's budget: each info value
    // wraps at its column and is charged the rows it wraps into (the command
    // comes from the settings file and can be far longer than the width),
    // and the window follows the action cursor so Enter always commits a
    // painted action.
    // 領域の行予算から表示範囲を決める 1 本の平坦な列: 各情報値は自分の列幅で折り返し、折り返した
    // 行数を計上する（コマンドは設定ファイル由来で、幅よりずっと長いこともある）。表示窓は操作カーソルを
    // 追従するので、Enter は必ず描画中の操作を確定する。
    const flatRows: Array<
      | {
          kind: 'info';
          key: string;
          label: string;
          value: string;
          red: boolean;
        }
      | { kind: 'spacer'; key: string }
      | {
          kind: 'action';
          key: string;
          action: (typeof detailActions)[number];
          index: number;
        }
    > = [
      ...detailInfoRows.map((row) => ({
        kind: 'info' as const,
        key: row.label,
        label: row.label,
        value: row.value,
        red: row.red ?? false,
      })),
      { kind: 'spacer' as const, key: 'spacer' },
      ...detailActions.map((action, index) => ({
        kind: 'action' as const,
        key: action.key,
        action,
        index,
      })),
    ];
    // Entries paint whole and only when they fit inside the window: an info
    // row's charge is capped at the window above, so the predicate below is
    // always satisfiable, and the cursor's one-row action always fits the
    // window the follow rule pins it into.
    // 項目は丸ごと、かつ窓の中に収まるときだけ描く: 情報行の計上行数は上で窓の高さに上限付けされている
    // ので下の条件は必ず満たし得るし、カーソルが乗る 1 行の操作行は、追従規則が固定する窓に必ず収まる。
    // 【補足】情報値の描画は clipToRows で計上行数（chargedRows）以内に切り詰める。
    const visibleRows = flatRows
      .map((row, index) => ({
        row,
        start: detailRowStarts[index] ?? 0,
        chargedRows: detailEntryRows[index] ?? 1,
      }))
      .filter(
        ({ start, chargedRows }) =>
          start >= detailOffset &&
          start + chargedRows <= detailOffset + detailWindowRows,
      );
    return (
      <box flexDirection="column">
        {visibleRows.map(({ row, chargedRows }) => {
          if (row.kind === 'spacer') {
            return <box key={row.key} height={1} />;
          }
          if (row.kind === 'info') {
            return (
              <box key={row.key} flexDirection="row">
                <box width={20} flexShrink={0}>
                  <text fg={row.red ? C.red : C.text}>{row.label}</text>
                </box>
                <text fg={row.red ? C.red : C.text}>
                  {clipToRows(
                    sanitizeTerminalLine(row.value),
                    detailValueWidth,
                    chargedRows,
                  )}
                </text>
              </box>
            );
          }
          const action = row.action;
          const isSelected = row.index === actionCursor;
          return (
            <box
              key={row.key}
              flexDirection="row"
              onMouseOver={() => setActionCursor(row.index)}
              onMouseUp={() => {
                setActionCursor(row.index);
                if (!selectedServer) return;
                switch (action.action) {
                  case 'view-tools':
                    setToolCursor(0);
                    navigateToStep(MCP_MANAGEMENT_STEPS.TOOL_LIST);
                    break;
                  case 'view-resources':
                    setResourceCursor(0);
                    navigateToStep(MCP_MANAGEMENT_STEPS.RESOURCE_LIST);
                    break;
                  default:
                    onServerAction?.(selectedServer, action.action);
                }
              }}
            >
              <box width={2} flexShrink={0}>
                <text fg={isSelected ? C.green : C.text}>
                  {isSelected ? '›' : ' '}
                </text>
              </box>
              <text fg={isSelected ? C.green : C.text}>
                {clipToWidth(
                  sanitizeTerminalLine(action.label),
                  Math.max(0, contentWidth - 2),
                )}
              </text>
            </box>
          );
        })}
      </box>
    );
  };

  const renderToolList = () => {
    if (serverTools.length === 0) {
      return <text fg={C.dim}>{t('No tools available for this server.')}</text>;
    }
    // ink ToolListStep's following window: the cursor's row is always painted.
    // ink の ToolListStep と同じ追従窓: カーソル行は常に描画される。
    // 【補足】各行は「マーカー(2) + ツール名(40 桁) + 不正理由 または 注釈ヒント」。残り幅は contentWidth − 42。
    const offset = toolScrollOffset;
    const visibleTools = serverTools.slice(offset, offset + listWindowRows);
    return (
      <box flexDirection="column">
        {visibleTools.map((tool, visibleIndex) => {
          const index = offset + visibleIndex;
          const isSelected = index === toolCursor;
          const hints: string[] = [];
          if (tool.annotations?.destructiveHint) hints.push(t('destructive'));
          if (tool.annotations?.readOnlyHint) hints.push(t('read-only'));
          if (tool.annotations?.openWorldHint) hints.push(t('open-world'));
          if (tool.annotations?.idempotentHint) hints.push(t('idempotent'));
          return (
            <box
              key={tool.name}
              flexDirection="row"
              onMouseOver={() => setToolCursor(index)}
              onMouseUp={() => {
                setToolCursor(index);
                setSelectedTool(tool);
                navigateToStep(MCP_MANAGEMENT_STEPS.TOOL_DETAIL);
              }}
            >
              <box width={2} flexShrink={0}>
                <text fg={isSelected ? C.accent : C.text}>
                  {isSelected ? '❯' : ' '}
                </text>
              </box>
              <box width={40} flexShrink={0}>
                <text fg={isSelected ? C.accent : C.text}>
                  {truncateToWidth(sanitizeTerminalLine(tool.name), 40)}
                </text>
              </box>
              {!tool.isValid ? (
                <text fg={C.yellow}>
                  {clipToWidth(
                    sanitizeTerminalLine(
                      t('invalid: {{reason}}', {
                        reason: tool.invalidReason || t('unknown'),
                      }),
                    ),
                    Math.max(0, contentWidth - 42),
                  )}
                </text>
              ) : hints.length > 0 ? (
                <text fg={C.dim}>
                  {clipToWidth(
                    sanitizeTerminalLine(hints.join(', ')),
                    Math.max(0, contentWidth - 42),
                  )}
                </text>
              ) : null}
            </box>
          );
        })}
      </box>
    );
  };

  // 【補足】ツール詳細は説明文のみを表示する（名前と注釈はヘッダー側に出している）。
  const renderToolDetail = () => (
    <box flexDirection="column">
      {selectedTool?.description ? (
        <text fg={C.text}>{selectedTool.description}</text>
      ) : (
        <text fg={C.dim}>{t('(no description)')}</text>
      )}
    </box>
  );

  const renderResourceList = () => {
    if (serverResources.length === 0) {
      return (
        <text fg={C.dim}>{t('No resources available for this server.')}</text>
      );
    }
    // 【補足】各行は「URI + 分かりやすい名前（title、無ければ name。URI と同じなら省略）」。
    // URI 列は最低 30 桁を確保しつつ内容幅を超えないよう切り詰め、名前は残り幅に収める。
    const offset = resourceScrollOffset;
    const visibleResources = serverResources.slice(
      offset,
      offset + listWindowRows,
    );
    return (
      <box flexDirection="column">
        {visibleResources.map((resource, visibleIndex) => {
          const index = offset + visibleIndex;
          const isSelected = index === resourceCursor;
          const friendly = sanitizeTerminalLine(
            resource.title && resource.title !== resource.uri
              ? resource.title
              : resource.name && resource.name !== resource.uri
                ? resource.name
                : '',
          );
          const friendlyRun = friendly ? ` ${friendly}` : '';
          const friendlyWidth = getCachedStringWidth(friendlyRun);
          const uriRun = truncateToWidth(
            sanitizeTerminalLine(resource.uri),
            Math.min(
              Math.max(
                contentWidth - 2 - friendlyWidth,
                MCP_RESOURCE_URI_MIN_COLUMNS,
              ),
              Math.max(0, contentWidth - 2),
            ),
          );
          return (
            <box
              key={resource.uri}
              flexDirection="row"
              onMouseOver={() => setResourceCursor(index)}
              onMouseUp={() => {
                setResourceCursor(index);
                setSelectedResource(resource);
                navigateToStep(MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL);
              }}
            >
              <box width={2} flexShrink={0}>
                <text fg={isSelected ? C.accent : C.text}>
                  {isSelected ? '❯' : ' '}
                </text>
              </box>
              <text fg={isSelected ? C.accent : C.text}>{uriRun}</text>
              {friendlyRun ? (
                <text fg={C.dim}>
                  {clipToWidth(
                    friendlyRun,
                    Math.max(
                      0,
                      contentWidth - 2 - getCachedStringWidth(uriRun),
                    ),
                  )}
                </text>
              ) : null}
            </box>
          );
        })}
      </box>
    );
  };

  const renderResourceDetail = () => (
    <box flexDirection="column">
      <text fg={C.text}>{selectedResource?.uri}</text>
      {selectedResource?.name ? (
        <text fg={C.dim}>{selectedResource.name}</text>
      ) : null}
    </box>
  );

  // 【補足】全体の描画: ヘッダー → 現在の段階の本文（`条件 && 要素` で該当段階のものだけ描画）→ フッター。
  return (
    <DialogFrame>
      {header}
      <box marginTop={1}>
        {currentStep === MCP_MANAGEMENT_STEPS.SERVER_LIST && renderServerList()}
        {currentStep === MCP_MANAGEMENT_STEPS.SERVER_DETAIL &&
          renderServerDetail()}
        {currentStep === MCP_MANAGEMENT_STEPS.TOOL_LIST && renderToolList()}
        {currentStep === MCP_MANAGEMENT_STEPS.TOOL_DETAIL && renderToolDetail()}
        {currentStep === MCP_MANAGEMENT_STEPS.RESOURCE_LIST &&
          renderResourceList()}
        {currentStep === MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL &&
          renderResourceDetail()}
        {currentStep === MCP_MANAGEMENT_STEPS.AUTHENTICATE && (
          <text fg={C.dim}>{t('Loading...')}</text>
        )}
      </box>
      <FooterHint text={footerText} />
    </DialogFrame>
  );
}

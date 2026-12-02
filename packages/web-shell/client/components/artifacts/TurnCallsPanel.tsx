// 【補足】このファイルの役割: 成果物パネル（ArtifactPanel.tsx）内に表示される「ターン呼び出し（Turn Calls）」
// パネル。1 ターン（ユーザーの 1 プロンプトとそれに続く AI の処理）の中で実行されたツール呼び出しを、
// サブエージェントの入れ子（depth）付きで実行順に一覧表示する。
// データ源は 2 つあり、マージして表示する:
// 1. ライブのトランスクリプト（useTranscriptBlocks）: 実行中のターンもリアルタイムに表示できる。
// 2. daemon の保存済みツール呼び出し API（client.getSessionToolCalls → loadTurnCalls.ts）:
//    過去ターンや、記録された開始時刻・所要時間・最終ステータスを取得する。
// ArtifactPanel.tsx から <TurnCallsPanel turnId ... /> として使われ、上部のターン切替は
// TurnCallPromptSelect.tsx、展開時の引数・結果の整形は tool-call-content.tsx が担う。

import {
  memo,
  useEffect,
  useCallback,
  useMemo,
  useState,
  type CSSProperties,
} from 'react';
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleSlashIcon,
  CircleXIcon,
  Clock3Icon,
  RefreshCwIcon,
} from 'lucide-react';
import {
  useConnection,
  usePromptStatus,
  useTurnNavigationState,
  useTranscriptBlocks,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useSharedNow } from '../../hooks/useSharedNow';
import { WEB_SHELL_TURN_INDEX_PAGE_SIZE } from '../../constants/sessions';
import type { ACPToolCall } from '../../adapters/types';
import { daemonToolBlockToToolCall } from '../../adapters/transcriptToMessages';
import {
  isSubAgentToolCall,
  resolveToolCallName,
} from '../../adapters/toolClassification';
import {
  localizeToolDisplayName,
  getToolSummaryDescription,
  getSubagentDetailsUnavailableReason,
  isShellToolName,
  isActiveToolStatus,
  sanitizeControlChars,
  truncateText,
} from '../messages/toolFormatting';
import { formatDurationMs } from '../messages/tools/toolDisplay';
import { ToolFilePreviewButton } from '../messages/ToolFilePreviewButton';
import { ToolSummaryIcon } from '../messages/ToolGroup';
import { DiffView } from '../messages/tools/DiffView';
import {
  MAX_DETAIL_LENGTH,
  ToolCallDetail,
  toolCallContent,
} from './tool-call-content';
import contentStyles from './tool-call-content.module.css';
import type { TurnOutputOpenRequest } from './TurnOutputs';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Spinner } from '../ui/spinner';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import { formatTimestamp } from '../MessageTimestamp';
import { loadTurnCalls, toolCallDepths } from './loadTurnCalls';
import { isTurnCallsPrompt, type OpenTurnCalls } from '../../turnCallsContext';
import styles from './TurnCallsPanel.module.css';
import { TurnCallPromptSelect } from './TurnCallPromptSelect';

/**
 * Strong ceiling for a single expanded field. Tool arguments and results can be
 * arbitrarily large; the panel keeps them readable instead of letting a
 * multi-megabyte payload reach the DOM.
 *
 * 日本語
 * 展開表示する 1 フィールドあたりの厳格な上限。ツールの引数や結果はいくらでも大きくなり得るため、
 * 数 MB のペイロードがそのまま DOM に入るのを防ぎ、パネルを読みやすく保つ。
 *
 * 【注意: 実装との差異】このコメントの直後に対応する定数は無く、宙に浮いている。
 * 実際の上限値 MAX_DETAIL_LENGTH は ./tool-call-content.tsx で定義され、ここでは import して
 * 差分（diff）の切り詰めに使っている。【推測】定数を移動した際にコメントだけ残ったもの。
 */

// 【補足】一覧の 1 行分のデータ。block はトランスクリプト上のツールブロック本体。
// durationMs / startedAt / recordedStatus は daemon に保存された記録値（あれば優先して表示に使う）。
// live は「ライブのトランスクリプトから得た行」の目印。`live?: true` はリテラル型で、
// 値は true か未定義のどちらかしか取らない（boolean フラグより意図が明確になる TS の書き方）。
export interface TurnCallRow {
  block: DaemonToolTranscriptBlock;
  /** 0 for a top-level call, 1 for a call made by a sub-agent, and so on. （トップレベルの呼び出しは 0、サブエージェントが行った呼び出しは 1、以下同様） */
  depth: number;
  durationMs?: number;
  startedAt?: number;
  recordedStatus?: string;
  live?: true;
}

// 【補足】ブロックが「新しいターンの開始」となるユーザーメッセージかを判定する。
// バックグラウンド通知・ゴール制御など、システムが挿入したユーザーブロックはターン開始とみなさない
// （判定の詳細は client/turnCallsContext.ts の isTurnCallsPrompt）。
function isPromptStart(block: DaemonTranscriptBlock): boolean {
  return (
    block.kind === 'user' &&
    isTurnCallsPrompt(block.meta?.['source'], block.text)
  );
}

// 【補足】ツール呼び出しが終了状態（完了・失敗・キャンセル）かを判定する。
// daemon/プロバイダーによって表記揺れ（'cancelled' と 'canceled' など）があるため両方受け付ける。
function isTerminalStatus(status: string): boolean {
  switch (status) {
    case 'completed':
    case 'success':
    case 'failed':
    case 'error':
    case 'cancelled':
    case 'canceled':
      return true;
    default:
      return false;
  }
}

/**
 * The tool calls one turn made, in execution order, each with its nesting depth.
 *
 * `turnId` is the id of the turn's leading user message, which is also the id of
 * that user's transcript block — the same turn identity the transcript's own
 * per-turn grouping uses. A turn's calls are therefore the tool blocks between
 * that block and the next user block. That keeps the panel working for a turn
 * which is still running, and it does not depend on a per-turn stamp landing on
 * tool blocks.
 *
 * A call whose parent is not part of the turn is treated as top-level rather
 * than guessed into a parent.
 *
 * 日本語
 * 1 ターンで行われたツール呼び出しを実行順に、それぞれの入れ子の深さ付きで返す。
 *
 * `turnId` はターン先頭のユーザーメッセージの id で、そのユーザーのトランスクリプトブロックの id でもある。
 * これはトランスクリプト自身がターン単位のグルーピングに使うのと同じターン識別子である。
 * したがって、あるターンの呼び出しとは「そのブロックから次のユーザーブロックまでの間にあるツールブロック」になる。
 * こうすることで実行中のターンでもパネルが機能し、ツールブロックにターン単位の印（stamp）が
 * 付与されることにも依存しない。
 *
 * 親がそのターンに含まれない呼び出しは、親を推測で当てはめず、トップレベルとして扱う。
 *
 * 【補足】turnId のブロックが見つからない場合（startIndex < 0）でも promptId があれば、
 * 先頭から全ブロックを走査し、promptId が一致するツールブロックだけを集める（送信直後の暫定ターン用）。
 * TurnCallsPanel 内の rows 計算（useMemo）から呼ばれる。
 */
export function collectTurnCallRows(
  blocks: readonly DaemonTranscriptBlock[],
  turnId: string | undefined,
  promptId?: string,
): TurnCallRow[] {
  const startIndex = blocks.findIndex((block) => block.id === turnId);
  if (startIndex < 0 && !promptId) return [];
  const span: DaemonToolTranscriptBlock[] = [];
  for (let index = startIndex + 1; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block) break;
    if (startIndex >= 0 && isPromptStart(block)) break;
    if (block.kind !== 'tool') continue;
    if (startIndex < 0 && block.promptId !== promptId) continue;
    // A background task's calls belong to that task, not to this turn.
    // バックグラウンドタスクの呼び出しはそのタスクに属し、このターンのものではない。
    if (block.backgroundTurn) continue;
    span.push(block);
  }
  if (span.length === 0) return [];
  const depths = toolCallDepths(span);

  return span.map((block) => ({
    block,
    depth: depths.get(block.toolCallId) ?? 0,
    startedAt: block.startedAt,
    durationMs: block.durationMs,
    live: true,
  }));
}

// 【補足】props:
// - turnId: 表示対象ターンのブロック id（ライブのトランスクリプト上の id）。
// - ownerSessionId: このパネルを開いたセッション。現在の接続セッションと違えば何も描画しない。
// - recordId / promptId: 保存済み記録上のターン id / プロンプト id（どちらかでターンを特定する）。
// - onSelectPrompt: 別ターンへの切替や、暫定 id から確定 id への「採用」を親に伝える。
// - onOpenAgent / onOpenFile: サブエージェント詳細やファイルプレビューを開くコールバック。
export function TurnCallsPanel({
  turnId,
  ownerSessionId,
  recordId,
  promptId,
  promptLabel,
  onSelectPrompt,
  workspaceCwd,
  onOpenFile,
  onOpenAgent,
}: {
  turnId: string;
  ownerSessionId?: string;
  recordId?: string;
  promptId?: string;
  promptLabel?: string;
  onSelectPrompt?: OpenTurnCalls;
  onOpenAgent?: (
    tool: ACPToolCall,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  workspaceCwd?: string;
  onOpenFile?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  // 【補足】接続中ワークスペースの cwd に対応する daemon クライアントを得る（無ければ undefined）。
  const { client: daemonClient } = useWorkspace();
  const connection = useConnection();
  const { sessionId } = connection;
  const cwd = connection.workspaceCwd ?? workspaceCwd;
  const client = useMemo(
    () => (cwd ? daemonClient.workspaceByCwd(cwd) : undefined),
    [daemonClient, cwd],
  );
  const ownerMatches =
    ownerSessionId === undefined || ownerSessionId === sessionId;
  const idle = usePromptStatus() === 'idle';
  // 【補足】対象ターンを 3 つの経路で特定する:
  // - user: ライブのトランスクリプト上の先頭ユーザーブロック（recordId → promptId → turnId の順で照合）。
  // - indexedTurn: daemon のターン索引（読み込み済みページ）上のエントリ。
  // - selectedRecordId / selectedPromptId: 上記から得られた最良の識別子。
  const navigation = useTurnNavigationState();
  const blocks = useTranscriptBlocks();
  const user = blocks.find(
    (block) =>
      block.kind === 'user' &&
      ((recordId && block.sourceRecordIds?.includes(recordId)) ||
        (promptId && block.promptId === promptId) ||
        (!recordId && !promptId && block.id === turnId)),
  );
  const indexedTurn = [...navigation.indexPages.values()]
    .flatMap((page) => page.turns)
    .find((turn) =>
      recordId
        ? turn.turnId === recordId
        : promptId && turn.promptId === promptId,
    );
  const selectedRecordId =
    recordId ?? user?.sourceRecordIds?.[0] ?? indexedTurn?.turnId;
  const selectedPromptId = promptId ?? user?.promptId ?? indexedTurn?.promptId;
  // Sender echoes are suppressed; navigation still tracks their local block.
  // 送信者自身へのエコーは抑制されるが、ナビゲーションはそのローカルブロックを引き続き追跡している。
  // 【補足】つまり、自分が送ったプロンプトはトランスクリプト上ではローカルブロック id しか持たないため、
  // ナビゲーションストアの暫定ターン／ライブ位置情報から promptId・recordId を「採用（adopt）」し、
  // 下の useEffect で onSelectPrompt を呼んで親の選択状態を確定 id に置き換える。
  const adoptedPromptId =
    recordId || promptId
      ? undefined
      : navigation.provisionalTurns.find((turn) => turn.blockId === turnId)
          ?.promptId;
  const adoptedRecordId =
    recordId || promptId || adoptedPromptId
      ? undefined
      : [...navigation.locations.values()].find(
          (location) => location.view === 'live' && location.blockId === turnId,
        )?.turnId;
  useEffect(() => {
    if (ownerMatches && (adoptedPromptId || adoptedRecordId))
      onSelectPrompt?.(turnId, adoptedRecordId, adoptedPromptId, promptLabel);
  }, [
    ownerMatches,
    adoptedPromptId,
    adoptedRecordId,
    onSelectPrompt,
    turnId,
    promptLabel,
  ]);
  // 【補足】選択中のターンが「現在実行中の最新ターン」かを判定する（running）。
  // 実行中は保存済み記録がまだ揃わないため、下の読み込みエフェクトを止めてライブ表示だけに頼る。
  const latestUser = [...blocks].reverse().find(isPromptStart);
  const latestPromptId =
    navigation.provisionalTurns.at(-1)?.promptId ??
    [...blocks]
      .reverse()
      .find(
        (block) =>
          isPromptStart(block) ||
          (block.kind === 'tool' && !block.backgroundTurn && block.promptId),
      )?.promptId;
  const running =
    !idle &&
    Boolean(
      (user && user.id === latestUser?.id) ||
        (selectedPromptId &&
          navigation.provisionalTurns.some(
            (turn) => turn.promptId === selectedPromptId,
          )) ||
        (!user && selectedPromptId && latestPromptId === selectedPromptId),
    );
  // 【補足】daemon から読み込んだ保存済みの行。どのセッション・クライアント・ターンの結果かも併せて保持し、
  // 表示時に現在の選択と一致するか確認する（切替直後に古い結果を出さないため）。
  const [saved, setSaved] = useState<{
    recordId: string;
    sessionId: string;
    owner: object;
    turnId: string;
    rows: TurnCallRow[];
  }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<
    'turnCalls.loadError' | 'turnCalls.unresolved'
  >();
  const [indexError, setIndexError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [toolFilter, setToolFilter] = useState('all');
  // 【補足】保存済みツール呼び出しの読み込みエフェクト。処理の流れ:
  // 1. 別セッション・実行中・セッション無し・識別子無しなら読み込まない（特定できなければ unresolved エラー）。
  // 2. recordId が未確定なら、ターン索引を最新ページから過去へ遡って promptId に一致するターンを探す
  //    （同じ snapshot を指定して一貫したページングを行い、最大 100 ページで打ち切る）。
  // 3. 見つかった recordId で getSessionToolCalls を呼び、loadTurnCalls() で行データに変換して saved に保存。
  // current フラグはクリーンアップ後（依存値が変わった後）に古い非同期結果で state を上書きしないためのガード。
  // `void (async () => {...})()` は即時実行の async 関数で、useEffect 自体は Promise を返せないためこう書く。
  useEffect(() => {
    if (
      !ownerMatches ||
      running ||
      !sessionId ||
      (!selectedRecordId && !promptId)
    ) {
      setLoading(false);
      setError(
        ownerMatches &&
          sessionId &&
          !running &&
          !user &&
          !selectedRecordId &&
          !promptId
          ? 'turnCalls.unresolved'
          : undefined,
      );
      return;
    }
    if (!client) {
      setLoading(false);
      setError('turnCalls.loadError');
      return;
    }
    let current = true;
    setLoading(true);
    setError(undefined);
    void (async () => {
      let resolvedRecordId = selectedRecordId;
      if (!resolvedRecordId) {
        let index = await client.getSessionTurnIndexPage(sessionId, {
          limit: WEB_SHELL_TURN_INDEX_PAGE_SIZE,
        });
        for (let page = 0; current && !resolvedRecordId; page += 1) {
          resolvedRecordId = index.turns.find(
            (turn) => turn.promptId === promptId,
          )?.turnId;
          if (resolvedRecordId || index.turns.length === 0 || index.start === 0)
            break;
          if (page >= 99) throw new Error('Turn index loading limit exceeded');
          index = await client.getSessionTurnIndexPage(sessionId, {
            snapshot: index.snapshot,
            start: Math.max(0, index.start - WEB_SHELL_TURN_INDEX_PAGE_SIZE),
            limit: Math.min(WEB_SHELL_TURN_INDEX_PAGE_SIZE, index.start),
          });
        }
      }
      if (!current) return;
      if (!resolvedRecordId) {
        setError('turnCalls.unresolved');
        return;
      }
      const calls = await loadTurnCalls(
        () => client.getSessionToolCalls(sessionId, resolvedRecordId),
        resolvedRecordId,
      );
      if (current)
        setSaved({
          recordId: resolvedRecordId,
          sessionId,
          owner: client,
          turnId,
          rows: calls.map((row) => ({
            block: row.block,
            depth: row.depth,
            durationMs: row.timing?.durationMs,
            startedAt: row.timing?.startedAt,
            recordedStatus: row.toolStatus,
          })),
        });
    })()
      .catch(() => {
        if (current) setError('turnCalls.loadError');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [
    client,
    sessionId,
    turnId,
    selectedRecordId,
    promptId,
    running,
    retry,
    ownerMatches,
    user,
  ]);
  // 【補足】表示する行の計算。手順:
  // 1. saved が現在の選択（ターン・recordId・セッション・クライアント）と一致する場合のみ採用する。
  // 2. ライブのトランスクリプトから集めた行をマージする。保存済みが終了状態ならそちらを優先し、
  //    欠けている時刻だけライブ値で補う。そうでなければライブ行を基に記録値で補完する。
  // 3. 親子関係（parentToolCallId）で木を組み、スタックを使った深さ優先探索（DFS）で
  //    「親の直後に子が並ぶ」順序に並べ替える（reverse は pop の順序を元の順に保つため）。
  // 4. 親子が循環している不正データでも、訪問されなかった行を末尾に追加して取りこぼさない。
  const rows = useMemo(() => {
    const savedRows =
      saved &&
      saved.turnId === turnId &&
      (!selectedRecordId || saved.recordId === selectedRecordId) &&
      saved.sessionId === sessionId &&
      saved.owner === client
        ? saved.rows
        : [];
    const merged = new Map(savedRows.map((row) => [row.block.toolCallId, row]));
    for (const row of collectTurnCallRows(blocks, user?.id, selectedPromptId)) {
      const saved = merged.get(row.block.toolCallId);
      if (
        saved &&
        isTerminalStatus(saved.recordedStatus ?? saved.block.status)
      ) {
        merged.set(row.block.toolCallId, {
          ...saved,
          startedAt: saved.startedAt ?? row.startedAt,
          durationMs: saved.durationMs ?? row.durationMs,
        });
        continue;
      }
      merged.set(row.block.toolCallId, {
        ...row,
        durationMs: saved?.durationMs ?? row.durationMs,
        startedAt: saved?.startedAt ?? row.startedAt,
        recordedStatus: saved?.recordedStatus,
      });
    }
    const children = new Map<string, TurnCallRow[]>();
    const roots: TurnCallRow[] = [];
    for (const row of merged.values()) {
      const parentId = row.block.parentToolCallId;
      if (parentId && merged.has(parentId)) {
        const siblings = children.get(parentId) ?? [];
        siblings.push(row);
        children.set(parentId, siblings);
      } else roots.push(row);
    }
    const ordered: TurnCallRow[] = [];
    const seen = new Set<string>();
    const stack = roots.reverse();
    while (stack.length) {
      const row = stack.pop()!;
      const id = row.block.toolCallId;
      if (seen.has(id)) continue;
      seen.add(id);
      ordered.push(row);
      for (const child of (children.get(id) ?? []).reverse()) stack.push(child);
    }
    // Malformed parent cycles must not hide calls.
    // 親子関係が循環している不正データでも、呼び出しを隠してはならない。
    for (const [id, row] of merged) if (!seen.has(id)) ordered.push(row);
    return ordered;
  }, [
    blocks,
    user,
    saved,
    turnId,
    selectedRecordId,
    selectedPromptId,
    sessionId,
    client,
  ]);
  // 【補足】各行に「種別」を付与する（フィルタ用）。MCP 経由のツール（mcp__ 接頭辞や
  // mcp_invocation プレビュー）はまとめて 'MCP'、それ以外はローカライズ済みのツール表示名。
  const typedRows = useMemo(
    () =>
      rows.map((row) => {
        const toolName =
          resolveToolCallName(row.block.toolName, row.block.rawInput) ||
          'unknown';
        const type =
          row.block.preview.kind === 'mcp_invocation' ||
          toolName.startsWith('mcp__')
            ? 'MCP'
            : localizeToolDisplayName(toolName, t);
        return { row, type };
      }),
    [rows, t],
  );
  const toolTypes = useMemo(
    () => [...new Set(typedRows.map(({ type }) => type))],
    [typedRows],
  );
  // 【補足】選択中のフィルタ種別が一覧から消えたら（ターン切替など）'all' に戻す。
  // 読み込み中は一時的に種別が欠けることがあるため、loading 中はリセットしない。
  const selectedType = toolTypes.includes(toolFilter) ? toolFilter : 'all';
  useEffect(() => {
    if (toolFilter !== 'all' && !loading && !toolTypes.includes(toolFilter))
      setToolFilter('all');
  }, [toolFilter, toolTypes, loading]);
  const visibleRows = useMemo(
    () =>
      typedRows
        .filter(({ type }) => selectedType === 'all' || type === selectedType)
        .map(({ row }) => row),
    [typedRows, selectedType],
  );
  const openAgent = useCallback(
    (tool: ACPToolCall) => {
      if (sessionId) onOpenAgent?.(tool, sessionId, cwd);
    },
    [sessionId, onOpenAgent, cwd],
  );
  // 【補足】エラー（再試行ボタン付き）または読み込み中の通知。retry を増やすと
  // 読み込みエフェクトと TurnCallPromptSelect の refreshKey の両方が再実行される。
  const notice =
    error || indexError ? (
      <div className={styles.notice} role="alert">
        {error && <span>{t(error)}</span>}
        {indexError && <span>{t('turnCalls.indexError')}</span>}
        <Button
          size="sm"
          variant="outline"
          onClick={() => setRetry((value) => value + 1)}
        >
          {t('history.retry')}
        </Button>
      </div>
    ) : loading ? (
      <div className={styles.notice} role="status">
        {t('turnCalls.loading')}
      </div>
    ) : null;
  if (!ownerMatches) return null;
  // 【補足】描画構成: 上段にターン切替と再読み込みボタン、次に件数と種別フィルタ、
  // 通知・空表示、最後にフィルタ後の行（TurnCallRowItem）の一覧。
  return (
    <section className={styles.panel} aria-label={t('turnCalls.title')}>
      <div className="flex min-w-0 items-center gap-2 pb-2">
        <TurnCallPromptSelect
          recordId={selectedRecordId}
          promptId={promptId}
          label={
            indexedTurn?.label ??
            promptLabel ??
            (user?.kind === 'user' ? user.text : undefined)
          }
          onSelect={onSelectPrompt}
          refreshKey={retry}
          onLoadError={setIndexError}
        />
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto shrink-0"
          disabled={loading}
          onClick={() => setRetry((value) => value + 1)}
        >
          <RefreshCwIcon size={14} aria-hidden="true" />
          {t('turnCalls.refresh')}
        </Button>
      </div>
      <div className={styles.summary}>
        <span className="shrink-0 whitespace-nowrap">
          {t('turnCalls.count', { count: rows.length })}
        </span>
        <Select value={selectedType} onValueChange={setToolFilter}>
          <SelectTrigger
            size="sm"
            className="ml-auto min-w-0 max-w-32 border-0 text-foreground"
            aria-label={t('turnCalls.filter')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t('turnCalls.all')}</SelectItem>
            {toolTypes.map((type) => (
              <SelectItem key={type} value={type}>
                {type}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {notice}
      {rows.length === 0 && !notice && (
        <div className={styles.empty} data-web-shell-turn-calls-empty>
          {t('turnCalls.empty')}
        </div>
      )}
      <ul className={styles.list} data-web-shell-turn-calls>
        {visibleRows.map((row) => (
          <TurnCallRowItem
            key={`${turnId}:${row.block.toolCallId}`}
            {...row}
            workspaceCwd={cwd}
            onOpenFile={onOpenFile}
            onOpenAgent={sessionId && onOpenAgent ? openAgent : undefined}
          />
        ))}
      </ul>
    </section>
  );
}

// 【補足】一覧の 1 行（1 ツール呼び出し）。memo で包み、props が変わらない限り再描画しない
// （呼び出し数が多いターンでもライブ更新時の描画コストを抑えるため）。
// ヘッダー（アイコン・名前・経過時間・ステータス）と説明行を表示し、クリックで
// 引数・結果の詳細を展開する。サブエージェント呼び出しの場合はクリックで詳細ビューを開く。
const TurnCallRowItem = memo(function TurnCallRowItem({
  block,
  depth,
  durationMs,
  startedAt: recordedStart,
  recordedStatus,
  live,
  workspaceCwd,
  onOpenFile,
  onOpenAgent,
}: TurnCallRow & {
  onOpenAgent?: (tool: ACPToolCall) => void;
  workspaceCwd?: string;
  onOpenFile?: (request: TurnOutputOpenRequest) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const status = recordedStatus ?? block.status;
  const tool = useMemo(() => daemonToolBlockToToolCall(block, false), [block]);
  const name =
    tool.toolName !== 'unknown'
      ? localizeToolDisplayName(tool.toolName, t)
      : t('turnCalls.tool');
  const isMcp =
    block.preview.kind === 'mcp_invocation' ||
    tool.toolName.startsWith('mcp__');
  const opensAgent = Boolean(
    onOpenAgent &&
      isSubAgentToolCall(tool) &&
      !getSubagentDetailsUnavailableReason(tool),
  );
  // 【補足】ファイルを読み書きするツールなら、説明行にファイルプレビューボタンを出す。
  const fileTool =
    /^(read|read_file|readfile|edit|editfile|write|write_file|writefile)$/.test(
      tool.toolName.toLowerCase(),
    );
  const explicitDescription = tool.args?.description;
  const description = truncateText(
    sanitizeControlChars(
      (typeof explicitDescription === 'string' && explicitDescription.trim()) ||
        getToolSummaryDescription(tool, workspaceCwd),
    ),
    2000,
  );
  const isShell = isShellToolName(tool.toolName);
  // 【補足】引数・結果テキストの整形は重い可能性があるため、展開されたときだけ計算する。
  const { diff, shell, argumentsText, resultText } = useMemo(
    () =>
      expanded
        ? toolCallContent(tool, block)
        : { diff: '', shell: undefined, argumentsText: '', resultText: '' },
    [expanded, tool, block],
  );
  const hasDetails = Boolean(
    isShell ||
      block.rawInput != null ||
      block.rawOutput != null ||
      (Array.isArray(block.content)
        ? block.content.length
        : block.content != null),
  );
  // 【補足】経過時間の計算。記録値 durationMs があればそれを使う。無ければライブ行の受信時刻
  // （clientReceivedAt）からの差を使い、実行中は useSharedNow() の共有タイマーで毎秒更新する。
  // 1 秒未満は ms 表示、それ以上は formatDurationMs() で整形、時刻が分からなければ '—'。
  const running = status === 'in_progress' || status === 'running';
  const terminal = isTerminalStatus(status);
  const startedAt = live ? block.clientReceivedAt : undefined;
  const hasLiveClock = startedAt !== undefined && startedAt > 0;
  const now = useSharedNow(Boolean(running && hasLiveClock));
  const duration =
    durationMs ??
    Math.max(0, (running ? now : block.updatedAt) - (startedAt ?? 0));
  const elapsed =
    running || terminal
      ? durationMs !== undefined || hasLiveClock
        ? duration < 1000
          ? `${Math.round(duration)}ms`
          : formatDurationMs(duration)
        : '—'
      : '';

  // 【補足】ミリ秒まで含む時刻文字列を作り、終了済みで記録値がある場合はツールチップに
  // 開始・終了時刻を表示する。
  const timestamp = (value: number) =>
    `${formatTimestamp(value)}.${String(new Date(value).getMilliseconds()).padStart(3, '0')}`;
  const timingDescription =
    terminal && recordedStart !== undefined && durationMs !== undefined
      ? [
          t('turnCalls.startedAt', { time: timestamp(recordedStart) }),
          t('turnCalls.endedAt', {
            time: timestamp(recordedStart + durationMs),
          }),
        ]
      : [];
  const elapsedLabel = (
    <span
      className={styles.elapsed}
      aria-label={t('turnCalls.elapsed', { duration: elapsed })}
    >
      <Clock3Icon size={12} aria-hidden="true" />
      {elapsed}
    </span>
  );

  const header = (
    <>
      <span className={styles.rowContent}>
        <span className={styles.metadata}>
          <span className="shrink-0 text-foreground">
            <ToolSummaryIcon tool={tool} />
          </span>
          <span className={styles.tool}>{name}</span>
          {elapsed &&
            (timingDescription.length > 0 ? (
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>{elapsedLabel}</TooltipTrigger>
                  <TooltipContent side="top">
                    <div className="space-y-1">
                      {timingDescription.map((line) => (
                        <div key={line}>{line}</div>
                      ))}
                    </div>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            ) : (
              elapsedLabel
            ))}
          <span className="ml-auto inline-flex shrink-0 items-center gap-1.5">
            {isMcp && (
              <Badge variant="outline" className="text-[11px] font-normal">
                MCP
              </Badge>
            )}
            <TurnCallStatusLabel status={status} />
          </span>
          {(hasDetails || opensAgent) && (
            <ChevronRightIcon
              size={14}
              strokeWidth={1.5}
              aria-hidden="true"
              className={`${styles.chevron}${expanded ? ` ${styles.chevronExpanded}` : ''}`}
            />
          )}
        </span>
      </span>
    </>
  );

  // 【補足】深さは CSS カスタムプロパティ --turn-call-depth で渡し、CSS 側でインデントする。
  // 詳細を持つ（またはサブエージェントを開ける）行はヘッダーを button にし、それ以外は div にする。
  // 差分（diff）は MAX_DETAIL_LENGTH で切り詰め、超えた場合は「切り詰めた」旨を表示する。
  return (
    <li
      className={styles.item}
      style={{ '--turn-call-depth': depth } as CSSProperties}
      data-expanded={expanded || undefined}
    >
      {hasDetails || opensAgent ? (
        <button
          type="button"
          className={`${styles.header} ${styles.headerButton}`}
          aria-expanded={opensAgent ? undefined : expanded}
          aria-description={
            timingDescription.length ? timingDescription.join('\n') : undefined
          }
          onClick={() =>
            opensAgent ? onOpenAgent?.(tool) : setExpanded((value) => !value)
          }
        >
          {header}
        </button>
      ) : (
        <div className={styles.header}>{header}</div>
      )}
      {description && (
        <div className={styles.descriptionRow}>
          <span className={styles.object} title={description}>
            {description}
          </span>
          {fileTool && (
            <ToolFilePreviewButton
              iconOnly
              tool={tool}
              workspaceCwd={workspaceCwd}
              onOpen={onOpenFile}
            />
          )}
        </div>
      )}
      {expanded && hasDetails && (
        <div className={styles.details}>
          {argumentsText && (
            <>
              <div className={styles.detailLabel}>
                {t('turnCalls.arguments')}
              </div>
              <ToolCallDetail text={argumentsText} />
            </>
          )}
          {(shell || diff || resultText) && (
            <>
              <div
                className={`${styles.detailLabel} flex items-center gap-1.5`}
              >
                {t('turnCalls.result')}
              </div>
              {diff ? (
                <>
                  <DiffView diff={diff.slice(0, MAX_DETAIL_LENGTH)} />
                  {diff.length > MAX_DETAIL_LENGTH && (
                    <p className="text-xs text-muted-foreground">
                      {t('gitDiff.truncated')}
                    </p>
                  )}
                </>
              ) : (
                <ToolCallDetail
                  text={
                    resultText ||
                    t(
                      isActiveToolStatus(tool.status)
                        ? 'shell.result.waiting'
                        : 'shell.result.empty',
                    )
                  }
                />
              )}
            </>
          )}
          {shell?.other && (
            <details className={styles.other}>
              <summary>{t('turnCalls.other')}</summary>
              <pre className={contentStyles.detailBody}>{shell.other}</pre>
            </details>
          )}
        </div>
      )}
    </li>
  );
});

/**
 * Show the reported outcome, including cancellation recorded as a failed tool block.
 *
 * 日本語
 * 報告された結果（ステータス）を表示する。失敗したツールブロックとして記録されたキャンセルも含む。
 *
 * 【補足】ステータス文字列ごとにアイコンと文言を切り替える。どれにも当てはまらなければ「不明」。
 */
function TurnCallStatusLabel({ status }: { status: string }) {
  const { t } = useI18n();
  if (status === 'completed' || status === 'success')
    return (
      <span className={`${styles.status} ${styles.completed}`}>
        <CheckCircle2Icon size={12} aria-hidden="true" />
        {t('turnCalls.completed')}
      </span>
    );
  if (status === 'failed' || status === 'error')
    return (
      <span className={`${styles.status} ${styles.failed}`}>
        <CircleXIcon size={12} aria-hidden="true" />
        {t('tool.status.failed')}
      </span>
    );
  if (status === 'in_progress' || status === 'running') {
    return (
      <span className={styles.status}>
        <Spinner className="size-3" aria-hidden="true" />
        {t('turnCalls.running')}
      </span>
    );
  }
  if (status === 'cancelled' || status === 'canceled') {
    return (
      <span className={`${styles.status} text-[var(--warning-color)]`}>
        <CircleSlashIcon size={12} aria-hidden="true" />
        {t('turnCalls.cancelled')}
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span className={styles.status}>
        <Clock3Icon size={12} aria-hidden="true" />
        {t('turnCalls.pending')}
      </span>
    );
  }
  return <span className={styles.status}>{t('turnCalls.unknown')}</span>;
}

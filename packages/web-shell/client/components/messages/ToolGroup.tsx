// 【補足】このファイルの役割: エージェントのツール呼び出し（Tool Calling）をチャット画面に表示する中心コンポーネント群。
// - ToolGroup: 1 ターン内の連続したツール呼び出し（と思考）をまとめたグループ。コンパクト表示では
//   「3 ファイルを編集 · 2 コマンドを実行」のような 1 行要約にし、クリックで展開する。
// - ToolLine: ツール呼び出し 1 件の行。種類ごとの詳細表示（シェル出力、差分、ファイル内容、TODO、
//   サブエージェント、ワークフロー、MCP App / 生成 UI など）と、承認待ちの状態を描画する。
// - 要約文字列やアイコンを作るヘルパー（formatToolGroupSummary, ToolSummaryIcon 等）を他ファイルにも export する。
// 主な呼び出し元: components/MessageItem.tsx（tool_group メッセージ）、tools/SubAgentPanel.tsx（サブツール行）、
// artifacts/TurnCallsPanel.tsx など。表示用の文字列整形は toolFormatting.ts / tools/toolDisplay.ts に分かれている。
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import type {
  ACPToolCall,
  PermissionRequest,
  TodoItem,
  ToolGroupMessage,
} from '../../adapters/types';
import type { SessionContentGenerator } from './AssistantMessage';
import {
  hasActiveAgents,
  isBackgroundSubAgentToolCall,
  isSubAgentToolCall,
} from '../../adapters/toolClassification';
// Circular import with SubAgentPanel (its SubToolLine renders ToolLine
// from this module). Safe only while both modules dereference each
// other's exports at render time — never in top-level code.
// 日本語
// SubAgentPanel とは循環 import になっている（その SubToolLine がこのモジュールの ToolLine を描画する）。
// 両モジュールが互いの export を描画時にだけ参照している間に限り安全 — トップレベルのコードで参照してはならない。
// 【補足】ESM の循環 import では、モジュール評価中は相手の export がまだ未初期化のことがあるため。
import { SubAgentPanel } from './tools/SubAgentPanel';
import { ParallelAgentsGroup } from './tools/ParallelAgentsGroup';
import { DiffView } from './tools/DiffView';
import { buildUnifiedDiff } from '../../utils/unifiedDiff';
import { ShellToolOutput } from './tools/ShellToolOutput';
import { ToolDetails } from './tools/ToolDetailsContext';
import {
  extractTodosFromToolCall,
  isTodoWriteToolName,
} from '../../utils/todos';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useSubagentDetails } from '../../subagentDetailsContext';
import { useMonitorDetails } from '../../monitorDetailsContext';
import { useWorkflowDetails } from '../../workflowDetailsContext';
import {
  REVEAL_REMOUNT_GRACE_MS,
  useToolRevealRequest,
  useToolRevealStore,
} from '../../toolRevealContext';
import { findWorkflowTaskForTool } from '../../utils/workflowTasks';
import { TodoEventSummary, TodoFullList } from './TodoView';
import { WorkflowExecutionView } from './WorkflowExecutionView';
import { Markdown } from './Markdown';
import { ThinkingBody, useThinkingBodyRewrite } from './ThinkingBody';
import { openSessionLink } from './session-link';
import { ThinkingDoneIcon, ThinkingTranslateButton } from './AssistantMessage';
import {
  formatDurationMs,
  formatElapsed,
  localizeToolDisplayName,
  StatusIcon,
  truncateText,
} from './tools/toolDisplay';
import {
  extractText,
  hasRecordedOutput,
  EXPANDED_TOOL_PAYLOAD_LENGTH,
  formatJsonPayload,
  formatTokenCount,
  MAX_TOOL_PAYLOAD_LENGTH,
  sanitizeControlChars,
  stringifyValue,
  getAgentCancellationReason,
  getAgentCurrentToolHint,
  getAgentDescription,
  getSubagentDetailsUnavailableReason,
  getAgentDisplayStatus,
  getAgentType,
  getTaskExecutionRecord,
  getShellToolSemanticDescription,
  getToolDescription,
  getAdvisorDisplayText,
  getToolSummaryDescription,
  getToolResultSummary,
  isAdvisorToolName,
  isAskUserQuestionToolName,
  isActiveToolStatus,
  isSkillToolName,
  isShellToolName,
  localizeAgentTypeName,
  toolContainsCallId,
  isWorkflowToolName,
} from './toolFormatting';
import { useI18n } from '../../i18n';
import {
  useTranscriptDocumentExpanded,
  useTranscriptRenderMode,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { TodoTimelineContext } from '../../WebShellContexts';
import {
  type ToolHeaderExtraRenderInfo,
  type ToolHeaderKind,
  useWebShellCustomization,
} from '../../customization';
import flashStyles from '../MessageLocateFlash.module.css';
import styles from './tools/ToolChrome.module.css';
import {
  getMcpAppDisplay,
  McpApp,
  GeneratedUiFallback,
  GeneratedUiReplaced,
} from './McpApp';
import { GeneratedUiRevisionsContext } from '../../generated-ui/revisions';
import { generatedUiCardId } from '../../generated-ui/view-state';
import {
  isBundledGeneratedUi,
  useMcpAppAdmission,
} from '../../mcpAppHostContext';
import type { TurnOutputOpenRequest } from '../artifacts/TurnOutputs';
import { ToolFilePreviewButton } from './ToolFilePreviewButton';
import { ManagedToolResultSummary } from '../managed/ManagedToolResultSummary';

// 【補足】ToolGroup の props。tools はこのグループのツール呼び出し（ACP の tool_call を変換したもの）。
// compactSummary が true なら 1 行要約 + 展開の表示、pendingApproval はこのグループ内の承認待ちリクエスト。
// onTurnOutputOpen / onToolResultOpen は右パネル（成果物・ツール結果の詳細）を開くためのコールバック。
interface ToolGroupProps {
  tools: ACPToolCall[];
  compactSummary?: boolean;
  /**
   * Thinking aggregated with the tools in this summary (compact mode), in
   * the original order. Streaming entries drive the "Thinking…" summary;
   * each entry renders as a click-to-expand row.
   *
   * 日本語
   * この要約内でツールと一緒に集約された思考（コンパクトモード）。元の順序を保つ。
   * ストリーミング中の項目は「Thinking…」の要約表示を駆動し、各項目はクリックで展開できる行として描画される。
   */
  thoughts?: ToolGroupMessage['thoughts'];
  pendingApproval?: PermissionRequest | null;
  workspaceCwd?: string;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  onToolResultOpen?: (itemId: string) => void;
  isLocateFlashing?: boolean;
  /** Powers the translate action on completed thinking rows (zh-CN). （完了した思考行の翻訳アクション（zh-CN）を動かすための生成関数。） */
  generateContent?: SessionContentGenerator;
}

// 【補足】モニター（監視タスク）の詳細を開く要求を、同時に 1 つだけ実行するためのヘルパー。
// requestRef に「実行中の要求オブジェクト」を入れ、実行中なら新しい要求を無視する（ダブルクリック対策）。
// open() が false を返す・失敗した場合は fallback（別の表示方法）を呼ぶ。最後に自分の要求なら ref を空に戻す。
// オブジェクトの同一性（===）で「自分が出した要求か」を判定している。
function openMonitorDetailsOnce(
  requestRef: { current: object | null },
  open: () => Promise<boolean>,
  fallback: () => void,
): void {
  if (requestRef.current) return;
  const request = {};
  requestRef.current = request;
  void open()
    .then(
      (opened) => {
        if (requestRef.current === request && !opened) fallback();
      },
      () => {
        if (requestRef.current === request) fallback();
      },
    )
    .finally(() => {
      if (requestRef.current === request) requestRef.current = null;
    });
}

// Tools whose expanded row renders a kind-specific detail view (shell output /
// diff / file content / Q&A). Must stay in sync with the renderers in
// ToolLine's lineDetail block below. Tools NOT in this set render the call's
// own arguments and recorded output in their expanded card; the collapsed row
// still shows the one-line summary from getToolResultSummary.
// 日本語
// 展開した行が種類固有の詳細表示（シェル出力 / 差分 / ファイル内容 / Q&A）を描画するツール。
// 下の ToolLine の lineDetail ブロックにある描画処理と同期させておく必要がある。この集合に無いツールは、
// 展開カードに呼び出し自身の引数と記録された出力を描画する。折りたたみ行は getToolResultSummary の 1 行要約を表示する。
function hasDetailView(tool: ACPToolCall): boolean {
  const name = tool.toolName.toLowerCase();
  return (
    isShellToolName(name) ||
    name === 'write_file' ||
    name === 'writefile' ||
    name === 'edit' ||
    name === 'write' ||
    name === 'editfile' ||
    name === 'read' ||
    name === 'read_file' ||
    name === 'readfile' ||
    isSkillToolName(name) ||
    isAdvisorToolName(name) ||
    isAskUserQuestionToolName(tool.toolName) ||
    isWorkflowToolName(name)
  );
}

function isEditToolName(toolName: string): boolean {
  // Like every other is*ToolName helper, normalize case here so callers can
  // pass the raw wire name.
  // 日本語
  // 他の is*ToolName ヘルパーと同様にここで大文字小文字を正規化するので、呼び出し側は通信上の生の名前を渡せる。
  const name = toolName.toLowerCase();
  return (
    name === 'edit' ||
    name === 'editfile' ||
    name === 'write' ||
    name === 'write_file' ||
    name === 'writefile'
  );
}

// 【補足】編集系ツールの表示用の統一差分（unified diff）文字列を得る。優先順位:
// 1. rawOutput.fileDiff（ツールが返した差分そのもの）
// 2. content の diff ブロック（oldText/newText から buildUnifiedDiff で生成）
// 3. 失敗/キャンセルなら空（実際には適用されていないため）
// 4. 引数のプレビュー（patch、または newText/oldText・new_string/old_string）から生成
export function extractDiff(tool: ACPToolCall): string {
  const rawFileDiff = getRawFileDiff(tool);
  if (rawFileDiff) return rawFileDiff;

  if (tool.content) {
    const diffBlock = tool.content.find((b) => b.type === 'diff');
    if (diffBlock && diffBlock.type === 'diff') {
      return buildUnifiedDiff(diffBlock.oldText || '', diffBlock.newText || '');
    }
  }

  if (tool.status === 'failed' || tool.wasCancelled) return '';

  const previewPatch = tool.args?.patch;
  if (typeof previewPatch === 'string' && previewPatch) return previewPatch;
  // `newText`/`oldText` come from the safe tool preview projection; the full
  // projection carries the edit tool's real parameter names instead.
  // 日本語
  // `newText`/`oldText` は安全なツールプレビュー用の射影（projection）から来る。完全な射影では
  // 代わりに編集ツールの実際のパラメーター名（new_string/old_string）が入っている。
  const previewNewText = tool.args?.newText ?? tool.args?.new_string;
  const previewOldText = tool.args?.oldText ?? tool.args?.old_string;
  if (
    typeof previewNewText === 'string' ||
    typeof previewOldText === 'string'
  ) {
    return buildUnifiedDiff(
      typeof previewOldText === 'string' ? previewOldText : '',
      typeof previewNewText === 'string' ? previewNewText : '',
    );
  }

  return '';
}

// 【補足】rawOutput に含まれる fileDiff 文字列を返す。セッション保存用に切り詰められた結果
// （truncatedForSession）の場合は差分が不完全なので使わない。
// `as Record<string, unknown>` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
export function getRawFileDiff(tool: ACPToolCall): string {
  if (tool.rawOutput && typeof tool.rawOutput === 'object') {
    const raw = tool.rawOutput as Record<string, unknown>;
    if (isTruncatedSessionDiff(raw)) return '';
    if (typeof raw.fileDiff === 'string') return raw.fileDiff;
  }
  return '';
}

function isTruncatedSessionDiff(raw: Record<string, unknown>): boolean {
  return (
    raw.truncatedForSession === true && 'fileName' in raw && 'newContent' in raw
  );
}

// A description longer than this is likely ellipsised on a normal-width row, so
// the row becomes expandable to re-flow the full text into a wrapped block.
// 日本語
// これより長い説明は通常幅の行では省略記号（…）で切られる可能性が高いので、
// その行を展開可能にして全文を折り返しブロックとして表示し直せるようにする。
// 【補足】以下の定数: Markdown（シンタックスハイライト）表示する読み込み結果の上限（文字数・行数）、
// 文書モードでの JSON 整形の上限、拡張子 → コードブロックの言語名の別名表。
const DESCRIPTION_EXPAND_THRESHOLD = 60;
const MAX_MARKDOWN_READ_CHARS = 200_000;
const MAX_MARKDOWN_READ_LINES = 1000;
const MAX_DOCUMENT_JSON_PAYLOAD_LENGTH = 100_000;
const READ_LANGUAGE_ALIASES: Record<string, string> = {
  cjs: 'javascript',
  cts: 'typescript',
  h: 'c',
  hpp: 'cpp',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  mts: 'typescript',
  py: 'python',
  rb: 'ruby',
  sh: 'bash',
  ts: 'typescript',
  tsx: 'tsx',
  yml: 'yaml',
};

// 【補足】read_file 系ツールの展開表示。結果が無ければ状態に応じて「待機中/空/取得不可」を表示。
// ファイル拡張子から言語を推定し、大きすぎなければフェンス付きコードブロックとして Markdown でハイライト表示する。
function ExpandedReadContent({ tool }: { tool: ACPToolCall }) {
  const { t } = useI18n();
  const content = useMemo(() => extractText(tool) || '', [tool]);
  if (!content) {
    return (
      <div className={styles.expandedRead}>
        <pre className={styles.expandedOutput}>
          {t(
            isActiveToolStatus(tool.status)
              ? 'shell.result.waiting'
              : hasRecordedOutput(tool)
                ? 'shell.result.empty'
                : 'shell.result.unavailable',
          )}
        </pre>
      </div>
    );
  }
  const language = languageForPath(getReadFilePath(tool));
  const plainText =
    language === 'text' ||
    content.length > MAX_MARKDOWN_READ_CHARS ||
    exceedsLineLimit(content, MAX_MARKDOWN_READ_LINES);

  return (
    <div className={styles.expandedRead}>
      {plainText ? (
        <pre className={styles.expandedOutput}>{content}</pre>
      ) : (
        <Markdown content={fencedCodeBlock(language, content)} />
      )}
    </div>
  );
}

function getReadFilePath(tool: ACPToolCall): string {
  const filePath = tool.args?.file_path ?? tool.args?.path;
  return typeof filePath === 'string' ? filePath : '';
}

// 【補足】改行（文字コード 10 = '\n'）を数え、上限を超えた時点で打ち切る（巨大文字列で split しないための最適化）。
function exceedsLineLimit(text: string, maxLines: number): boolean {
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++lines > maxLines) return true;
  }
  return false;
}

// 【補足】ファイルパスの拡張子からコードブロックの言語名を推定する。クエリ/フラグメント（?#）は除去する。
// 拡張子が無い場合や mermaid（図として描画されてしまうため）は 'text'。安全な文字だけで構成される名前に限定する。
export function languageForPath(filePath: string): string {
  const ext = filePath.split(/[?#]/, 1)[0]?.split('.').pop()?.toLowerCase();
  if (!ext || ext === filePath.toLowerCase()) return 'text';
  if (ext === 'mermaid' || ext === 'mmd') return 'text';
  const language = READ_LANGUAGE_ALIASES[ext] ?? ext;
  return /^[\w+.#-]+$/.test(language) ? language : 'text';
}

// 【補足】コードを Markdown のフェンス付きコードブロックにする。本文中に含まれる最長の `~~~` より
// 1 つ長いチルダのフェンスを使うことで、本文がフェンスを途中で閉じてしまうのを防ぐ。
export function fencedCodeBlock(language: string, code: string): string {
  const longestFence =
    code
      .match(/~{3,}/g)
      ?.reduce((max, fence) => Math.max(max, fence.length), 0) ?? 0;
  const fence = '~'.repeat(Math.max(3, longestFence + 1));
  return `${fence}${language}\n${code}\n${fence}`;
}

// 【補足】編集系ツールの展開表示。差分があれば DiffView、無ければテキスト結果を表示する。
function ExpandedEditContent({ tool }: { tool: ACPToolCall }) {
  const diff = useMemo(() => extractDiff(tool), [tool]);
  const text = useMemo(
    () => (tool.content ? extractText(tool) || '' : ''),
    [tool],
  );
  if (!diff && !text) return null;
  return (
    <div className={styles.expandedEdit}>
      {diff ? (
        <DiffView diff={diff} />
      ) : (
        <pre className={styles.expandedOutput}>{text}</pre>
      )}
    </div>
  );
}

// 【補足】展開時のカード枠（状態アイコン・タイトル・追加アクション・詳細文・本文）。各種詳細表示で共通に使う。
function ToolExpandedCard({
  title,
  action,
  detail,
  status,
  children,
}: {
  title: string;
  action?: ReactNode;
  detail?: string;
  status?: ACPToolCall['status'];
  children?: ReactNode;
}) {
  return (
    <div className={styles.expandedCard}>
      <div className={styles.expandedCardHeader}>
        <span className={styles.expandedCardTitleRow}>
          {status && <StatusIcon status={status} />}
          <span className={styles.expandedCardTitle}>{title}</span>
          {action}
        </span>
        {detail && <span className={styles.expandedCardDetail}>{detail}</span>}
      </div>
      {children && <div className={styles.expandedCardBody}>{children}</div>}
    </div>
  );
}

// 【補足】ツールの引数/結果のペイロード（テキストまたは JSON）を表示するブロック。上限を超えたら切り詰めて注記を出す。
// JSON でない場合は qwen-session:// リンクをクリック可能にする（renderWithSessionLinks）。
function ToolPayloadBlock({
  payload,
  limit,
}: {
  payload: { text: string; json: boolean };
  limit: number;
}) {
  const { t } = useI18n();
  const renderMode = useTranscriptRenderMode();
  // Escape before applying the cap: control-character escapes can expand a
  // payload up to six characters per input character.
  // 日本語
  // 上限を適用する前にエスケープする: 制御文字のエスケープは入力 1 文字あたり最大 6 文字まで膨らみうる。
  // 【補足】そのため、先に切り詰め → エスケープ → まだ長ければ再度切り詰め、の順にしている。
  const escaped = sanitizeControlChars(truncateText(payload.text, limit));
  const shown = escaped.length > limit ? truncateText(escaped, limit) : escaped;
  const truncated = payload.text.length > limit || escaped.length > limit;
  // Highlight a canonical JSON payload as long as it fits the Markdown budget.
  // The former 1000-line read-file guard is deliberately not applied here: a
  // tool result is one logical value, not a file preview, and can be short in
  // characters yet span many lines once pretty-printed (e.g. a compact array of
  // records). formatJsonPayload already caps the formatted text by render mode,
  // and the read-file line budget lives on to guard ExpandedReadContent below.
  // 日本語
  // 正規化された JSON ペイロードは、Markdown の予算に収まる限りハイライト表示する。
  // 以前の 1000 行の read-file 用ガードは意図的にここでは適用しない: ツール結果は 1 つの論理的な値であって
  // ファイルのプレビューではなく、文字数は少なくても整形すると多くの行にわたることがある（例: レコードの短い配列）。
  // formatJsonPayload が描画モードに応じて整形後のテキストを既に制限しており、read-file の行数予算は
  // 下の ExpandedReadContent を守るために引き続き使われている。
  const renderAsMarkdown =
    payload.json && shown.length <= MAX_MARKDOWN_READ_CHARS;
  return (
    <>
      {renderAsMarkdown ? (
        <div className={styles.payloadJson}>
          <Markdown content={fencedCodeBlock('json', shown)} />
        </div>
      ) : (
        <pre className={styles.payloadText}>
          {payload.json ? shown : renderWithSessionLinks(shown, renderMode)}
        </pre>
      )}
      {truncated && (
        <p className={styles.payloadTruncated}>
          {t('trajectory.inspector.truncated')}
        </p>
      )}
    </>
  );
}

// 【補足】ツール結果のテキストを取り出す。content ブロックのテキストを優先し、無ければ extractText() にフォールバック。
function toolResultText(tool: ACPToolCall, includeExtractText = true): string {
  const texts: string[] = [];
  for (const block of tool.content ?? []) {
    if (block.type === 'content' && typeof block.content?.text === 'string') {
      texts.push(block.content.text);
    }
  }
  if (texts.length > 0) return texts.join('\n');
  return includeExtractText ? (extractText(tool) ?? '') : '';
}

// 【補足】キャンセルされた呼び出しの rawOutput から、実際の出力テキスト（text / output / stdout）を取り出す。
// `unknown` 型は何でも入る型で、使う前に typeof 等で絞り込む必要がある（Java の Object に近いがより厳格）。
function cancelledOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  if (
    rawOutput === null ||
    typeof rawOutput !== 'object' ||
    Array.isArray(rawOutput)
  ) {
    return '';
  }
  const record = rawOutput as Record<string, unknown>;
  for (const key of ['text', 'output', 'stdout'] as const) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    // A cancelled call that recorded no output carries the redacted input dump
    // in `text`, written there as the same string as `reason`; it is not output.
    // 日本語
    // 出力を記録しなかったキャンセル済みの呼び出しは、伏せ字化された入力ダンプを `text` に持っており、
    // `reason` と同じ文字列が書かれている。これは出力ではないので無視する。
    if (key === 'text' && value === record['reason']) continue;
    return value;
  }
  return '';
}

// 【補足】専用の詳細表示を持たないツールの汎用詳細: 「引数」と「結果」のセクションを JSON 整形して表示する。
// 長いときは折りたたみ上限（MAX_TOOL_PAYLOAD_LENGTH）で切り、「もっと見る」で拡張上限まで広げる。
// 文書モードでは結果は無制限、引数は拡張上限で表示する。
function GenericToolDetails({
  tool,
  pending,
  cancelled,
}: {
  tool: ACPToolCall;
  pending: boolean;
  cancelled: boolean;
}) {
  const { t } = useI18n();
  const argumentsText = useMemo(
    () =>
      tool.args && Object.keys(tool.args).length > 0
        ? stringifyValue(tool.args)
        : '',
    [tool],
  );
  const resultText = useMemo(
    () =>
      toolResultText(tool, !tool.wasCancelled) ||
      (tool.wasCancelled
        ? cancelledOutputText(tool.rawOutput)
        : stringifyValue(tool.rawOutput)) ||
      '',
    [tool],
  );
  const renderMode = useTranscriptRenderMode();
  const documentMode = renderMode === 'document';
  const formatBudget = documentMode
    ? MAX_DOCUMENT_JSON_PAYLOAD_LENGTH
    : EXPANDED_TOOL_PAYLOAD_LENGTH;
  const [expanded, setExpanded] = useState(false);
  const limit = documentMode
    ? Number.POSITIVE_INFINITY
    : expanded
      ? EXPANDED_TOOL_PAYLOAD_LENGTH
      : MAX_TOOL_PAYLOAD_LENGTH;
  const argumentsLimit = documentMode ? EXPANDED_TOOL_PAYLOAD_LENGTH : limit;
  // Pretty-printing grows a compact payload, and the blocks truncate what they
  // render, so the "Show more" decision has to use the formatted lengths.
  // 日本語
  // 整形（pretty-print）するとコンパクトなペイロードは長くなり、ブロックは描画する内容を切り詰めるので、
  // 「もっと見る」の判定は整形後の長さで行う必要がある。
  const argumentsPayload = useMemo(
    () => formatJsonPayload(argumentsText, formatBudget, formatBudget),
    [argumentsText, formatBudget],
  );
  const resultPayload = useMemo(
    () => formatJsonPayload(resultText, formatBudget, formatBudget),
    [resultText, formatBudget],
  );
  const argumentsNeedsExpansion = useMemo(
    () =>
      !documentMode &&
      sanitizeControlChars(argumentsPayload.text).length >
        MAX_TOOL_PAYLOAD_LENGTH,
    [argumentsPayload.text, documentMode],
  );
  const resultNeedsExpansion = useMemo(
    () =>
      !documentMode &&
      sanitizeControlChars(resultPayload.text).length > MAX_TOOL_PAYLOAD_LENGTH,
    [resultPayload.text, documentMode],
  );
  const canExpand =
    !expanded && (argumentsNeedsExpansion || resultNeedsExpansion);
  return (
    <div className={styles.payloadSections}>
      {argumentsText && (
        <section className={styles.payloadSection}>
          <div className={styles.payloadLabel}>{t('turnCalls.arguments')}</div>
          <ToolPayloadBlock payload={argumentsPayload} limit={argumentsLimit} />
        </section>
      )}
      {(resultText || pending || cancelled) && (
        <section className={styles.payloadSection}>
          <div className={styles.payloadLabel}>{t('turnCalls.result')}</div>
          {resultText ? (
            <ToolPayloadBlock payload={resultPayload} limit={limit} />
          ) : cancelled ? (
            <p className={styles.payloadEmpty}>{t('shell.result.cancelled')}</p>
          ) : (
            <p className={styles.payloadEmpty}>{t('shell.result.waiting')}</p>
          )}
        </section>
      )}
      {canExpand && (
        <button
          type="button"
          className={styles.payloadMore}
          onClick={() => setExpanded(true)}
        >
          {t('trajectory.inspector.expand')}
        </button>
      )}
    </div>
  );
}

// Collapsed by default: the diff of this todo_write call (just-completed and
// just-started items), expanding to the full list on click. The per-snapshot
// diff comes from the timeline context, so this is isolated in its own
// component — only todo rows subscribe and re-render when the timeline changes,
// not every tool row.
// 日本語
// 既定では折りたたみ: この todo_write 呼び出しの差分（完了したばかりの項目と開始したばかりの項目）を表示し、
// クリックで全リストに展開する。スナップショットごとの差分はタイムラインの Context から来るので、
// 独立したコンポーネントに分けている — タイムラインが変わったときに購読して再描画するのは TODO の行だけで、
// すべてのツール行ではない。
function TodoToolBody({
  tool,
  todos,
  expanded,
  title,
}: {
  tool: ACPToolCall;
  todos: TodoItem[];
  expanded: boolean;
  title: string;
}) {
  const timeline = useContext(TodoTimelineContext);
  const events = timeline.get(tool.callId)?.events ?? [];
  return expanded ? (
    <ToolExpandedCard title={title} status={tool.status}>
      <div className={styles.todoBody}>
        <TodoFullList todos={todos} />
      </div>
    </ToolExpandedCard>
  ) : (
    <div className={styles.todoBody}>
      <TodoEventSummary todos={todos} events={events} />
    </div>
  );
}

// 【補足】ToolLine の props。summaryOnly は要約行のみ、forceExpanded は常に展開、
// detailsVisible/hideHeader/hideCollapsedOutput は親（グループやサブエージェントパネル）の表示状態に合わせた制御。
interface ToolLineProps {
  tool: ACPToolCall;
  approval?: PermissionRequest | null;
  workspaceCwd?: string;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  onToolResultOpen?: (itemId: string) => void;
  summaryOnly?: boolean;
  forceExpanded?: boolean;
  detailsVisible?: boolean;
  hideHeader?: boolean;
  hideCollapsedOutput?: boolean;
  /** Bumped by the enclosing group to open this row from elsewhere. （外側のグループが、別の場所からこの行を開くために値を増やす。） */
  revealSeq?: number;
}

// 【補足】ワークフローツールの詳細。ワークフロー詳細 Context から対応するタスクが見つかれば実行ビューを、
// 見つからなければ「読み込み中」または結果テキスト（無ければ「利用不可」）を表示する。
function WorkflowToolDetail({
  tool,
  displayName,
  detail,
  result,
}: {
  tool: ACPToolCall;
  displayName: string;
  detail: string;
  result: string;
}) {
  const { t } = useI18n();
  const workflowDetails = useWorkflowDetails();
  const workflowTask = workflowDetails
    ? findWorkflowTaskForTool(workflowDetails.tasks, tool)
    : undefined;
  return workflowTask ? (
    <WorkflowExecutionView task={workflowTask} />
  ) : (
    <ToolExpandedCard title={displayName} detail={detail}>
      <div className={styles.workflowFallback} role="status">
        {tool.status === 'pending' || tool.status === 'in_progress'
          ? t('workflow.inline.loading')
          : result || t('workflow.inline.unavailable')}
      </div>
    </ToolExpandedCard>
  );
}

// 【補足】サブエージェント呼び出しの表示情報（種類、説明、サブツール数、経過時間、出力トークン数、状態、キャンセル理由）を集める。
// 経過時間は実行サマリーの totalDurationMs を優先し、無ければ開始/終了時刻（実行中なら now）から計算する。
// 出力トークンは tokenCount → executionSummary.outputTokens の順に探す。
function getAgentDisplayInfo(
  tool: ACPToolCall,
  now?: number,
): {
  agentType: string;
  explicitAgentType: string;
  description: string;
  subToolCount: number;
  elapsed: string;
  tokens: string;
  status: ACPToolCall['status'];
  reason: string;
} {
  const taskExec = getTaskExecutionRecord(tool.rawOutput);
  const reason = getAgentCancellationReason(tool);
  const status = getAgentDisplayStatus(tool);
  const agentType = getAgentType(tool);
  const explicitAgentType = getExplicitAgentType(tool);
  const description = getAgentDescription(tool);

  const subToolCount =
    tool.subTools?.length ||
    (taskExec?.['toolCalls'] as unknown[] | undefined)?.length ||
    0;

  const stats = taskExec?.['executionSummary'] as
    | Record<string, unknown>
    | undefined;
  const elapsed =
    stats && typeof stats['totalDurationMs'] === 'number'
      ? formatDurationMs(stats['totalDurationMs'])
      : formatElapsed(
          tool.startTime,
          tool.endTime ??
            (tool.status === 'in_progress' && now ? now : undefined),
        );

  const outputTokens =
    taskExec &&
    typeof taskExec['tokenCount'] === 'number' &&
    taskExec['tokenCount'] > 0
      ? (taskExec['tokenCount'] as number)
      : stats &&
          typeof stats['outputTokens'] === 'number' &&
          stats['outputTokens'] > 0
        ? (stats['outputTokens'] as number)
        : 0;
  const tokens = outputTokens > 0 ? formatTokenCount(outputTokens) : '';

  return {
    agentType,
    explicitAgentType,
    description,
    subToolCount,
    elapsed,
    tokens,
    status,
    reason,
  };
}

// 【補足】明示されたサブエージェント名（実行記録の subagentName、または引数 subagent_type）。無ければ空文字。
function getExplicitAgentType(tool: ACPToolCall): string {
  const taskExec = getTaskExecutionRecord(tool.rawOutput);
  const name = taskExec?.['subagentName'];
  if (typeof name === 'string' && name.trim()) return name.trim();
  const subagentType = tool.args?.subagent_type;
  if (typeof subagentType === 'string' && subagentType.trim()) {
    return subagentType.trim();
  }
  return '';
}

export function shouldAutoExpand(tool: ACPToolCall): boolean {
  // Only the verbose tool kinds below (shell/edit/write/ask) auto-expand, and
  // only while pending/in-progress or after failing: a successful completion
  // collapses them to a one-line summary so the transcript stays scannable
  // (click to reopen), while a failure of those kinds stays expanded so its
  // error output is visible without a click. Every other tool kind is collapsed
  // by default regardless of status — its summary line already shows the
  // outcome and it stays click-to-expand.
  // 日本語
  // 自動展開するのは下の冗長なツール種別（shell/edit/write/ask）だけで、それも保留中/実行中または失敗後に限る:
  // 成功で完了したら 1 行要約に折りたたみ、トランスクリプトを見渡しやすく保つ（クリックで再度開ける）。
  // 一方これらの種別の失敗は展開したままにし、エラー出力をクリックせずに見られるようにする。
  // それ以外のツール種別は状態に関係なく既定で折りたたみ — 要約行に既に結果が表示されており、クリックで展開できる。
  if (tool.status === 'completed') return false;
  const name = tool.toolName.toLowerCase();
  if (isAskUserQuestionToolName(tool.toolName)) return true;
  if (isEditToolName(name)) return true;
  if (isShellToolName(name)) return true;
  return false;
}

function ExpandedAskUserQuestionOutput({ tool }: { tool: ACPToolCall }) {
  const text = extractText(tool) || '';
  return <pre className={styles.expandedOutput}>{text}</pre>;
}

// 【補足】スキルツールの展開表示: 結果の先頭テキスト → 引数 args → タイトルの順に表示内容を選ぶ。
function ExpandedSkillOutput({ tool }: { tool: ACPToolCall }) {
  const content =
    getFirstToolContentText(tool) ||
    (typeof tool.args?.args === 'string' && tool.args.args.trim()
      ? tool.args.args.trim()
      : (tool.title ?? ''));

  return <pre className={styles.expandedOutput}>{content}</pre>;
}

function getFirstToolContentText(tool: ACPToolCall): string {
  const block = tool.content?.[0];
  if (block?.type !== 'content') return '';
  return typeof block.content?.text === 'string' ? block.content.text : '';
}

// 【補足】ツールをヘッダー表示用の種類（agent/ask/shell/fetch/todo/read/edit/write/other）に分類する。
// アイコン選択（ToolSummaryIcon）や、ホストのヘッダーカスタマイズ（ToolHeaderExtraRenderInfo.kind）に使う。
export function getToolHeaderKind(tool: ACPToolCall): ToolHeaderKind {
  const name = tool.toolName.toLowerCase();
  if (isSubAgentToolCall(tool)) return 'agent';
  if (isAskUserQuestionToolName(tool.toolName)) return 'ask';
  if (isShellToolName(name)) return 'shell';
  if (isWebFetchToolName(name)) return 'fetch';
  if (isTodoWriteToolName(name)) return 'todo';
  if (name === 'read' || name === 'read_file' || name === 'readfile')
    return 'read';
  if (name === 'edit' || name === 'editfile') return 'edit';
  if (name === 'write' || name === 'write_file' || name === 'writefile')
    return 'write';
  return 'other';
}

function DefaultToolHeaderExtra({
  description,
  elapsed,
}: {
  description: string;
  elapsed: string;
}) {
  return (
    <>
      {description && <span className={styles.lineArg}>{description}</span>}
      {elapsed && <span className={styles.lineElapsed}>{elapsed}</span>}
    </>
  );
}

// 【補足】ツール名の右に出る追加情報（説明・経過時間）。ホストが renderToolHeaderExtra を提供していればそれを優先する。
// 経過時間はエージェントか実行中のツールの場合だけ表示する。
function ToolHeaderExtra({ info }: { info: ToolHeaderExtraRenderInfo }) {
  const { renderToolHeaderExtra } = useWebShellCustomization();
  const customExtra = renderToolHeaderExtra?.(info);
  if (customExtra) return <>{customExtra}</>;
  return (
    <DefaultToolHeaderExtra
      description={info.description}
      elapsed={
        info.kind === 'agent' || isActiveToolStatus(info.tool.status)
          ? info.elapsed
          : ''
      }
    />
  );
}

function isDescriptionExpandable(description: string): boolean {
  return (
    description.length > DESCRIPTION_EXPAND_THRESHOLD ||
    description.includes('\n')
  );
}

// 【補足】グループ内で実行中のツール（無ければ最後のツール）を返す。要約行の代表として使う。
export function getActiveTool(tools: ACPToolCall[]): ACPToolCall {
  return (
    tools.find((tool) => isActiveToolStatus(tool.status)) ??
    tools[tools.length - 1]
  );
}

// 【補足】ツールグループの 1 行要約文字列を作る。
// - 実行中のエージェントがある場合: フォアグラウンドの実行中ツールが無ければ「バックグラウンド実行中」、
//   ユーザーへの質問 1 件だけなら「情報を入力してください」、それ以外は実行中ツールの要約を「·」で連結。
// - それ以外: 種類別の件数要約（formatCompletedToolSummary）、作れなければ「N 個のツール」。
// `ReturnType<typeof useI18n>['t']` は「useI18n() の戻り値の t プロパティの型」を取り出す型演算。
export function formatToolGroupSummary(
  tools: ACPToolCall[],
  t: ReturnType<typeof useI18n>['t'],
  workspaceCwd?: string,
  summarizeAgents = false,
): string {
  if (hasActiveAgents(tools)) {
    const foregroundActiveTools = tools.filter(
      (tool) =>
        isActiveToolStatus(tool.status) && !isBackgroundSubAgentToolCall(tool),
    );
    if (foregroundActiveTools.length === 0) {
      return t('subagent.background');
    }
    if (
      foregroundActiveTools.length === 1 &&
      isAskUserQuestionToolName(foregroundActiveTools[0].toolName)
    ) {
      return t('toolGroup.summary.provideInformation');
    }
    const activeSummaries = foregroundActiveTools.map((tool) =>
      isAskUserQuestionToolName(tool.toolName)
        ? t('toolGroup.summary.provideInformation')
        : formatSingleToolSummary(tool, t, workspaceCwd),
    );
    return t('toolGroup.running', {
      name: activeSummaries.join(' · '),
      count: foregroundActiveTools.length,
    });
  }

  const summary = formatCompletedToolSummary(tools, t, summarizeAgents);
  if (summary) return summary;

  return t('toolGroup.summary', {
    count: tools.length,
  });
}

// 【補足】ツール 1 件の要約文字列（例: "Edit src/foo.ts"）。TODO 更新・ユーザーへの質問は専用の文言にする。
export function formatSingleToolSummary(
  tool: ACPToolCall,
  t: ReturnType<typeof useI18n>['t'],
  workspaceCwd?: string,
): string {
  if (isTodoWriteToolName(tool.toolName)) {
    return t('toolGroup.summary.updatedTodos', { count: 1 });
  }
  if (isAskUserQuestionToolName(tool.toolName)) {
    return isActiveToolStatus(tool.status)
      ? t('toolGroup.summary.provideInformation')
      : t('toolGroup.summary.askedQuestions', {
          count: getAskUserQuestionCount(tool),
        });
  }

  const { displayName, description, hideDisplayName } =
    getSingleToolSummaryInfo(tool, t, workspaceCwd);
  return [hideDisplayName ? '' : displayName, description]
    .filter(Boolean)
    .join(' ');
}

// 【補足】ツール 1 件の要約に必要な情報（種類・表示名・説明（120 文字で切り詰め））を組み立てる。
// シェルツールに意味的な説明がある場合は、表示名（"Shell" 等）を隠して説明だけを見せる。
function getSingleToolSummaryInfo(
  tool: ACPToolCall,
  t: ReturnType<typeof useI18n>['t'],
  workspaceCwd?: string,
): ToolHeaderExtraRenderInfo & { hideDisplayName: boolean } {
  const displayName = localizeToolDisplayName(tool.toolName, t);
  const description = truncateText(
    getToolSummaryDescription(tool, workspaceCwd),
    120,
  );
  return {
    kind: getToolHeaderKind(tool),
    tool,
    displayName,
    description,
    elapsed: '',
    workspaceCwd,
    hideDisplayName: !!getShellToolSemanticDescription(tool),
  };
}

// 【補足】ツール 1 件だけのグループの要約行。実行中なら接頭辞（「実行中」/「バックグラウンド」）を付け、
// 実行中のフォアグラウンドエージェントは現在実行中のサブツールのヒントと経過時間を添える。
function SingleToolSummary({
  tool,
  workspaceCwd,
}: {
  tool: ACPToolCall;
  workspaceCwd?: string;
}) {
  const { t } = useI18n();
  const isAskUserQuestion = isAskUserQuestionToolName(tool.toolName);
  const isActive = isActiveToolStatus(tool.status);
  const isBackgroundAgent = isBackgroundSubAgentToolCall(tool);
  // A detached agent's card is deliberately timer-free (see
  // docs/design/background-agent-status-and-details.md), so only a foreground
  // agent subscribes to the shared 1s ticker.
  // 日本語
  // 切り離された（バックグラウンドの）エージェントのカードは意図的にタイマー無しにしている
  // （docs/design/background-agent-status-and-details.md 参照）ので、共有の 1 秒ティッカーを購読するのは
  // フォアグラウンドのエージェントだけ。
  const isLiveAgent =
    isActive && !isBackgroundAgent && isSubAgentToolCall(tool);
  const now = useSharedNow(isLiveAgent);
  const runningPrefix =
    !isAskUserQuestion && isActive
      ? isBackgroundAgent
        ? t('subagent.background')
        : t('toolGroup.runningPrefix').trim()
      : '';

  if (isTodoWriteToolName(tool.toolName) || isAskUserQuestion) {
    return (
      <>
        {runningPrefix && <span>{runningPrefix} </span>}
        {formatSingleToolSummary(tool, t, workspaceCwd)}
      </>
    );
  }

  const baseInfo = getSingleToolSummaryInfo(tool, t, workspaceCwd);
  const activity = isLiveAgent ? getAgentCurrentToolHint(tool, t) : '';
  const info = isLiveAgent
    ? {
        ...baseInfo,
        description: [baseInfo.description, activity && `(${activity})`]
          .filter(Boolean)
          .join(' '),
        elapsed: getAgentDisplayInfo(tool, now).elapsed,
      }
    : baseInfo;

  return (
    <>
      {runningPrefix && <span>{runningPrefix} </span>}
      <span className={styles.chatSummaryInline}>
        {!info.hideDisplayName && (
          <span className={styles.lineName}>{info.displayName}</span>
        )}
        <ToolHeaderExtra info={info} />
      </span>
    </>
  );
}

// 【補足】完了したツール群を種類別に数えて「N ファイルを編集 M コマンドを実行 …」のような要約を作る。
// summarizeAgents が true でエージェントを含む場合は「N 個のエージェントを実行 · M 個のツール」にする。
function formatCompletedToolSummary(
  tools: ACPToolCall[],
  t: ReturnType<typeof useI18n>['t'],
  summarizeAgents: boolean,
): string {
  const agents = summarizeAgents ? tools.filter(isSubAgentToolCall).length : 0;
  if (agents > 0) {
    const otherTools = tools.length - agents;
    return [
      t('toolGroup.summary.ranAgents', { count: agents }),
      otherTools ? t('toolGroup.summary', { count: otherTools }) : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  let edited = 0;
  let commands = 0;
  let read = 0;
  let searched = 0;
  let todos = 0;
  let askedQuestions = 0;
  let other = 0;

  for (const tool of tools) {
    const name = tool.toolName.toLowerCase();
    if (isShellToolName(name)) {
      commands++;
    } else if (
      name === 'edit' ||
      name === 'editfile' ||
      name === 'write' ||
      name === 'write_file' ||
      name === 'writefile'
    ) {
      edited++;
    } else if (name === 'read' || name === 'read_file' || name === 'readfile') {
      read++;
    } else if (
      name === 'grep' ||
      name === 'grep_search' ||
      name === 'search' ||
      name === 'glob' ||
      name === 'web_search' ||
      name === 'websearch'
    ) {
      searched++;
    } else if (isTodoWriteToolName(name)) {
      todos++;
    } else if (isAskUserQuestionToolName(name)) {
      askedQuestions += getAskUserQuestionCount(tool);
    } else {
      other++;
    }
  }

  const parts = [
    edited ? t('toolGroup.summary.editedFiles', { count: edited }) : '',
    commands ? t('toolGroup.summary.ranCommands', { count: commands }) : '',
    read ? t('toolGroup.summary.readFiles', { count: read }) : '',
    searched ? t('toolGroup.summary.searched', { count: searched }) : '',
    todos ? t('toolGroup.summary.updatedTodos', { count: todos }) : '',
    askedQuestions
      ? t('toolGroup.summary.askedQuestions', { count: askedQuestions })
      : '',
    other ? t('toolGroup.summary.otherTools', { count: other }) : '',
  ].filter(Boolean);

  return parts.join(' ');
}

// 【補足】ask_user_question の質問数（引数 questions の要素数、最低 1）。
function getAskUserQuestionCount(tool: ACPToolCall): number {
  const questions = tool.args?.questions;
  return Array.isArray(questions) && questions.length > 0
    ? questions.length
    : 1;
}

// 【補足】以下は要約行で使う小さな SVG アイコン群（編集・汎用ツール・Web 取得・ファイル・TODO・質問・エージェント）。
function PencilIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function ToolGroupIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      data-testid="chat-summary-tool-icon"
      aria-hidden="true"
    >
      <rect
        x="2"
        y="2"
        width="10"
        height="10"
        rx="2.4"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M4.6 5.2 6 6.6 4.6 8"
        stroke="currentColor"
        strokeWidth="1.05"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7.3 8.1h2.1"
        stroke="currentColor"
        strokeWidth="1.05"
        strokeLinecap="round"
      />
    </svg>
  );
}

function WebFetchIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.25" />
      <path
        d="M1.8 7h10.4M7 1.5c1.3 1.5 2 3.3 2 5.5s-.7 4-2 5.5M7 1.5C5.7 3 5 4.8 5 7s.7 4 2 5.5"
        stroke="currentColor"
        strokeWidth="1.05"
        strokeLinecap="round"
      />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="2"
        y="1.6"
        width="10"
        height="10.8"
        rx="2.2"
        stroke="currentColor"
        strokeWidth="1.25"
      />
      <path
        d="M4.5 5.2h5M4.5 7h5M4.5 8.8h5"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TodoIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3 4.2 4.2 5.4 6.1 3.3M7.5 4.5h3.6M3 9.1l1.2 1.2 1.9-2.1M7.5 9.4h3.6"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AskUserIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.4 3.2h7.2c.7 0 1.25.55 1.25 1.25v3.4c0 .7-.55 1.25-1.25 1.25H7.5L4.5 11V9.1H3.4c-.7 0-1.25-.55-1.25-1.25v-3.4c0-.7.55-1.25 1.25-1.25Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function AgentIcon() {
  return (
    <svg
      className={styles.chatSummaryToolIcon}
      width="14"
      height="14"
      viewBox="0 0 1024 1024"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        d="M770.08 96.32c1.728.64 3.072 1.984 3.712 3.712l38.848 107.584c.64 1.728 1.984 3.104 3.712 3.712l107.584 38.848a6.144 6.144 0 0 1 0 11.584l-107.584 38.848a6.144 6.144 0 0 0-3.712 3.712l-38.848 107.584a6.144 6.144 0 0 1-11.584 0L723.36 304.32a6.144 6.144 0 0 0-3.712-3.712L612.064 261.76a6.144 6.144 0 0 1 0-11.584l107.584-38.848a6.144 6.144 0 0 0 3.712-3.712l38.848-107.584c1.184-3.2 4.704-4.8 7.872-3.68zM576 160H384q-119.296 0-203.648 84.352Q96 328.704 96 448v192q0 119.296 84.352 203.648Q264.704 928 384 928h256q119.296 0 203.648-84.352Q928 759.296 928 640V512h-64v128q0 92.8-65.6 158.4Q732.8 864 640 864H384q-92.8 0-158.4-65.6Q160 732.8 160 640V448q0-92.8 65.6-158.4Q291.2 224 384 224h192v-64zm96 248.224L568.224 512 672 615.776l45.248-45.28L658.752 512l58.496-58.496L672 408.224zM320 608V448h64v160h-64z"
        stroke="currentColor"
        strokeWidth="28"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// 【補足】ツールの種類に応じたアイコンを選ぶ。
export function ToolSummaryIcon({ tool }: { tool: ACPToolCall }) {
  const kind = getToolHeaderKind(tool);
  if (kind === 'agent') return <AgentIcon />;
  if (kind === 'ask') return <AskUserIcon />;
  if (kind === 'edit' || kind === 'write') return <PencilIcon />;
  if (kind === 'fetch') return <WebFetchIcon />;
  if (kind === 'read') return <FileIcon />;
  if (kind === 'todo') return <TodoIcon />;
  return <ToolGroupIcon />;
}

export function isWebFetchToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === 'web_fetch' || name === 'webfetch' || name === 'fetch';
}

// 【補足】ToolLine を memo する際の props 比較関数（true なら再描画を省略）。
// 【推測】tool オブジェクトはストリーミング更新のたびに作り直されることがあるため、参照ではなく
// 表示に影響するフィールドを個別に比較し、不要な再描画を減らしている。
function areToolLinePropsEqual(
  prev: ToolLineProps,
  next: ToolLineProps,
): boolean {
  if (prev.approval?.id !== next.approval?.id) return false;
  if (prev.workspaceCwd !== next.workspaceCwd) return false;
  if (prev.onTurnOutputOpen !== next.onTurnOutputOpen) return false;
  if (prev.onToolResultOpen !== next.onToolResultOpen) return false;
  if (prev.summaryOnly !== next.summaryOnly) return false;
  if (prev.forceExpanded !== next.forceExpanded) return false;
  if (prev.detailsVisible !== next.detailsVisible) return false;
  if (prev.hideHeader !== next.hideHeader) return false;
  if (prev.hideCollapsedOutput !== next.hideCollapsedOutput) return false;
  if (prev.revealSeq !== next.revealSeq) return false;
  const a = prev.tool;
  const b = next.tool;
  return (
    a.callId === b.callId &&
    a.generatedUiToolCallId === b.generatedUiToolCallId &&
    a.toolName === b.toolName &&
    a.status === b.status &&
    a.subagentSessionReady === b.subagentSessionReady &&
    a.startTime === b.startTime &&
    a.endTime === b.endTime &&
    a.subContent === b.subContent &&
    a.rawOutput === b.rawOutput &&
    a.toolResult === b.toolResult &&
    a.toolDetailsRevision === b.toolDetailsRevision &&
    a.wasCancelled === b.wasCancelled &&
    a.args === b.args &&
    a.content === b.content &&
    a.locations === b.locations &&
    a.title === b.title &&
    areSubToolsEqual(a.subTools, b.subTools)
  );
}

// 【補足】サブエージェントのサブツール配列を要素ごとに比較する（表示に影響するフィールドのみ）。
function areSubToolsEqual(
  prev: ACPToolCall[] | undefined,
  next: ACPToolCall[] | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.callId !== b.callId ||
      a.generatedUiToolCallId !== b.generatedUiToolCallId ||
      a.toolName !== b.toolName ||
      a.status !== b.status ||
      a.subagentSessionReady !== b.subagentSessionReady ||
      a.endTime !== b.endTime ||
      a.rawOutput !== b.rawOutput ||
      a.toolResult !== b.toolResult ||
      a.toolDetailsRevision !== b.toolDetailsRevision ||
      a.wasCancelled !== b.wasCancelled ||
      a.args !== b.args ||
      a.subContent !== b.subContent ||
      a.title !== b.title
    ) {
      return false;
    }
  }
  return true;
}

/** Parse `[text](qwen-session://id)` links in plain-text tool output and
 * replace them with clickable `<a>` elements that dispatch a DOM event.
 * Keeps the rendering pipeline plain-text-compatible for all other tools.
 *
 * 日本語
 * プレーンテキストのツール出力中の `[text](qwen-session://id)` リンクを解析し、
 * DOM イベントを発行するクリック可能な `<a>` 要素に置き換える。
 * 他のすべてのツールについては、描画の流れをプレーンテキスト互換のまま保つ。
 *
 * 【補足】正規表現の `g` フラグ付きオブジェクトは lastIndex（次の検索開始位置）という状態を持つため、
 * 使う前に必ず lastIndex = 0 に戻している。対話モード以外ではリンクにせず下線付きテキストにする。
 * クリック時は session-link.ts の openSessionLink() でセッションを開く。 */
const SESSION_LINK_RE = /\[([^\]]+)\]\(qwen-session:\/\/([^)]+)\)/g;

function renderWithSessionLinks(
  text: string,
  renderMode: TranscriptRenderMode,
): ReactNode {
  if (!text || !text.includes('qwen-session://')) return text;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  SESSION_LINK_RE.lastIndex = 0;
  while ((match = SESSION_LINK_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const target = match[2];
    parts.push(
      renderMode !== 'interactive' ? (
        <span key={match.index} style={{ textDecoration: 'underline' }}>
          {match[1]}
        </span>
      ) : (
        <a
          key={match.index}
          href="#"
          role="button"
          style={{ textDecoration: 'underline', cursor: 'pointer' }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openSessionLink(target);
          }}
        >
          {match[1]}
        </a>
      ),
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts.length === 1 ? parts[0] : <>{parts}</>;
}

// 【補足】ツール呼び出し 1 件の行。大きく 2 系統に分かれる:
// A. サブエージェント（Agent ツール）: エージェント行を描画し、詳細は右パネル（subagentDetails.onOpen）か
//    インラインの SubAgentPanel で表示する。
// B. 通常ツール: ヘッダー（アイコン・名前・説明・経過時間・結果要約）と、展開時の種類別詳細
//    （シェル出力 / 差分 / 読み込み内容 / TODO / ワークフロー / MCP App / 汎用の引数と結果）。
// 展開状態は「自動（実行中・失敗は開く、成功で閉じる）」と「ユーザーの明示操作（userToggledRef）」の両方で決まり、
// ユーザーが一度操作したら自動の開閉では上書きしない。
// memo の第 2 引数 areToolLinePropsEqual で再描画の要否を判定する（ファイル末尾付近）。
export const ToolLine = memo(function ToolLine({
  tool,
  approval,
  workspaceCwd,
  onTurnOutputOpen,
  onToolResultOpen,
  summaryOnly = false,
  forceExpanded = false,
  detailsVisible = true,
  hideHeader = false,
  hideCollapsedOutput = false,
  revealSeq,
}: ToolLineProps) {
  const { t } = useI18n();
  const transcriptRenderMode = useTranscriptRenderMode();
  const subagentDetails = useSubagentDetails();
  const monitorDetails = useMonitorDetails();
  const { hostOwnsEditDiffPreview, renderToolHeaderExtra } =
    useWebShellCustomization();
  const monitorDetailsAvailable = monitorDetails !== undefined;
  // 【補足】ツール結果が MCP App（MCP サーバーが返す埋め込み UI）や生成 UI を含む場合の表示情報。
  // 許可（admission）されていなければ表示しない。生成 UI が新しい版に置き換えられた場合は replacedBy で分かる。
  // `import.meta.env.MODE` は Vite のビルドモード。トランスクリプト用ビルドでは生成 UI の版管理を行わない。
  const mcpApp = getMcpAppDisplay(tool.rawOutput);
  const mcpAppAllowed = useMcpAppAdmission(mcpApp);
  const revisions = useContext(GeneratedUiRevisionsContext);
  const mcpAppCardId =
    import.meta.env.MODE !== 'transcript' && isBundledGeneratedUi(mcpApp)
      ? generatedUiCardId(mcpApp?.toolResult)
      : undefined;
  const replacedBy = mcpAppCardId
    ? revisions?.replacedBy.get(mcpAppCardId)
    : undefined;
  const locateRevision = revisions?.locate;
  const isForcedExpanded = forceExpanded || Boolean(mcpApp);
  // 【補足】この行自身が承認待ちか。ホストアプリが編集差分のプレビューを自前で持つ場合
  // （hostOwnsEditDiffPreview）、承認待ちの編集ツール行は開閉をロックする（ホスト側の表示に任せる）。
  const hasApproval = approval?.toolCallId === tool.callId;
  const isHostOwnedEditApproval = Boolean(
    hostOwnsEditDiffPreview &&
      hasApproval &&
      approval?.hasDiffPreview &&
      isEditToolName(approval?.toolName ?? tool.toolName),
  );
  const locksPendingEditApproval = isHostOwnedEditApproval;
  const [monitorDetailsUnavailable, setMonitorDetailsUnavailable] =
    useState(false);
  const [expanded, setExpanded] = useState(
    () =>
      isForcedExpanded ||
      (!summaryOnly && shouldAutoExpand(tool) && !locksPendingEditApproval),
  );
  const monitorDetailsRequestRef = useRef<object | null>(null);
  // Set once the user explicitly toggles this row, so regrouping or
  // auto-collapse-on-completion never silently overrides their choice.
  // 日本語
  // ユーザーがこの行を明示的に開閉したら立てるフラグ。グループの組み直しや完了時の自動折りたたみが
  // ユーザーの選択を黙って上書きしないようにする。
  const userToggledRef = useRef(false);
  const isWorkflow = isWorkflowToolName(tool.toolName);

  // 【補足】別のツール呼び出しに変わった（callId/toolName）か、ロック状態が変わったら、ユーザー操作フラグをリセットする。
  useEffect(() => {
    userToggledRef.current = false;
  }, [locksPendingEditApproval, tool.callId, tool.toolName]);

  // 【補足】表示条件が変わったら展開状態を自動の既定値に戻す（ユーザーが操作済みなら強制展開時以外は維持）。
  // モニター詳細の「利用不可」状態と、実行中の要求もリセットする。tool 全体を依存に入れると
  // ストリーミング更新のたびに走ってしまうため、下の eslint-disable で依存配列の警告を意図的に抑えている。
  useEffect(
    () => {
      if (!userToggledRef.current || isForcedExpanded) {
        setExpanded(
          isForcedExpanded ||
            (!summaryOnly &&
              shouldAutoExpand(tool) &&
              !locksPendingEditApproval),
        );
      }
      setMonitorDetailsUnavailable(false);
      monitorDetailsRequestRef.current = null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      isForcedExpanded,
      locksPendingEditApproval,
      monitorDetailsAvailable,
      summaryOnly,
      tool.callId,
      tool.toolName,
    ],
  );
  // 【補足】サブエージェントの中のサブツールが承認待ちか（toolContainsCallId でサブツールを再帰的に探す）。
  // waitingForApproval は、ホストが差分プレビューを持つ編集の承認待ち（自分自身またはサブツール）を表し、
  // その間は経過時間を表示しない。
  const isAgent = isSubAgentToolCall(tool);
  const hasSubToolApproval =
    !hasApproval &&
    approval?.toolCallId &&
    isAgent &&
    toolContainsCallId(tool, approval.toolCallId);
  const waitingForApproval = Boolean(
    isHostOwnedEditApproval ||
      (hostOwnsEditDiffPreview &&
        hasSubToolApproval &&
        approval?.hasDiffPreview &&
        isEditToolName(approval.toolName ?? '')),
  );
  const isRunningTool = isActiveToolStatus(tool.status);
  const showsLiveElapsed =
    isRunningTool &&
    !isShellToolName(tool.toolName) &&
    !isWebFetchToolName(tool.toolName) &&
    !waitingForApproval;
  // 【補足】useSharedNow は全コンポーネントで共有する 1 秒ごとの現在時刻。必要なときだけ購読して経過時間を更新する。
  const now = useSharedNow(showsLiveElapsed);

  // Collapse a regular tool to its one-line summary once it completes
  // successfully — unless the user explicitly toggled this row, in which case
  // their choice wins. Agents are excluded (they keep whatever expand state the
  // user chose, driven from their own panel) and failures stay open so the
  // error output remains visible.
  // 日本語
  // 通常のツールは成功で完了したら 1 行要約に折りたたむ — ただしユーザーがこの行を明示的に開閉していれば
  // その選択を優先する。エージェントは対象外（自分のパネルから操作された、ユーザーが選んだ展開状態を保つ）で、
  // 失敗は開いたままにしてエラー出力が見えるようにする。
  useEffect(() => {
    if (
      !isForcedExpanded &&
      !isAgent &&
      tool.status === 'completed' &&
      !userToggledRef.current
    ) {
      setExpanded(false);
    }
  }, [isForcedExpanded, isAgent, tool.status]);

  // The enclosing group was asked to open this row (the composer task chips
  // locate a workflow). Runs after the reset and auto-collapse effects above
  // so it wins on mount, and latches like a click so completion does not fold
  // the row back.
  // 日本語
  // 外側のグループからこの行を開くよう要求された（入力欄のタスクチップがワークフローの位置を特定した場合）。
  // 上のリセット effect と自動折りたたみ effect の後に実行されるのでマウント時にもこちらが勝ち、
  // クリックと同様にフラグを立てるので完了時に行が折りたたまれることもない。
  useEffect(() => {
    if (!revealSeq) return;
    userToggledRef.current = true;
    setExpanded(true);
  }, [revealSeq]);

  // 【補足】A. サブエージェントの行。実行中は「実行中/保留中/バックグラウンド · 経過時間」、
  // 完了後は「N 個のツール · 経過時間 · トークン数 · 理由」をメタ情報として表示する。
  // subagentDetails（右パネルで詳細を開く仕組み）があればボタンとして描画し、無ければインラインで SubAgentPanel を開閉する。
  if (isAgent) {
    const info = getAgentDisplayInfo(tool, now);
    const displayName = info.explicitAgentType
      ? `${t('agent.label')} (${localizeAgentTypeName(info.explicitAgentType, t)})`
      : t('agent.label');
    const isComplete = tool.status === 'completed' || tool.status === 'failed';
    const isBackground = isBackgroundSubAgentToolCall(tool);
    const progressLabel =
      isBackground && !isComplete
        ? t('subagent.background')
        : tool.status === 'pending'
          ? t('subagent.pending')
          : t('subagent.running');
    const runningMeta = [
      progressLabel,
      isBackground && !isComplete ? '' : waitingForApproval ? '' : info.elapsed,
    ]
      .filter(Boolean)
      .join(' · ');
    const completeMeta = [
      info.subToolCount > 0
        ? t('subagent.toolsCount', { count: info.subToolCount })
        : '',
      info.elapsed,
      info.tokens,
      info.reason ? truncateText(info.reason, 80) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const showExpanded = forceExpanded || expanded || !!hasSubToolApproval;
    // While the agent's own launch approval is pending there is nothing to
    // show yet — keep the row compact and non-openable; the approval dialog
    // is the single source of interaction.
    // 日本語
    // エージェント自身の起動承認が保留中の間は、まだ表示するものが無い — 行をコンパクトかつ開けない状態に保つ。
    // 操作は承認ダイアログだけで行う。
    const approvalPending = !!hasApproval;
    const unavailableReason = getSubagentDetailsUnavailableReason(tool);
    const panel = (
      <SubAgentPanel
        tool={tool}
        approval={hostOwnsEditDiffPreview ? approval : undefined}
        hideHeader
        defaultExpanded
        inline
      />
    );
    if (subagentDetails && !hideHeader) {
      const rowContent = (
        <>
          <AgentIcon />
          <StatusIcon status={isComplete ? info.status : tool.status} />
          <span className={styles.lineName}>{displayName}</span>
          <ToolHeaderExtra
            info={{
              kind: 'agent',
              tool,
              displayName,
              description: info.description
                ? truncateText(info.description, 60)
                : '',
              elapsed: isComplete ? completeMeta : runningMeta,
              workspaceCwd,
            }}
          />
        </>
      );
      return (
        <div className={styles.line} data-transcript-tool-call-id={tool.callId}>
          {approvalPending ? (
            <div
              className={`${styles.lineMain} ${styles.lineButton}`}
              aria-disabled="true"
            >
              {rowContent}
            </div>
          ) : (
            <button
              type="button"
              className={`${styles.lineMain} ${styles.lineExpandable} ${styles.lineButton}`}
              aria-disabled={!!unavailableReason || undefined}
              title={unavailableReason ? t(unavailableReason) : undefined}
              onClick={() => {
                if (!unavailableReason) subagentDetails.onOpen(tool);
              }}
            >
              {rowContent}
              <span className={styles.lineChevronRight} aria-hidden="true" />
            </button>
          )}
        </div>
      );
    }
    return (
      <div className={styles.line} data-transcript-tool-call-id={tool.callId}>
        {!hideHeader && (
          <div
            className={`${styles.lineMain} ${
              approvalPending ? '' : styles.lineExpandable
            }`}
            aria-disabled={!!unavailableReason || undefined}
            title={unavailableReason ? t(unavailableReason) : undefined}
            onClick={
              approvalPending || unavailableReason
                ? undefined
                : () => setExpanded(!expanded)
            }
          >
            <AgentIcon />
            <StatusIcon status={isComplete ? info.status : tool.status} />
            <span className={styles.lineName}>{displayName}</span>
            <ToolHeaderExtra
              info={{
                kind: 'agent',
                tool,
                displayName,
                description: info.description
                  ? truncateText(info.description, 60)
                  : '',
                elapsed: isComplete ? completeMeta : runningMeta,
                workspaceCwd,
              }}
            />
            {!approvalPending && (
              <span
                className={
                  expanded ? styles.lineChevronDown : styles.lineChevronRight
                }
                aria-hidden="true"
              />
            )}
          </div>
        )}
        {showExpanded && (
          <div className={styles.lineDetail}>
            {hideHeader ? (
              <div className={styles.expandedAgentCard}>{panel}</div>
            ) : (
              panel
            )}
          </div>
        )}
      </div>
    );
  }

  const fullDescription = getToolDescription(tool, workspaceCwd);
  // Document exports carry a bounded, safe text preview. Keep the full answer
  // in an expanded row instead of reducing it to the one-line header summary.
  // 日本語
  // 文書としてのエクスポートは、上限付きの安全なテキストプレビューを持つ。1 行のヘッダー要約に縮めず、
  // 展開した行に完全な回答を保持する。
  // 【補足】失敗時は、サブスクリプションのクォータ（利用上限）エラーであれば専用の表示文字列を優先する。
  const result =
    (tool.status === 'failed'
      ? formatSubscriptionQuotaDisplay(tool.rawOutput, t)
      : undefined) ??
    (transcriptRenderMode === 'document' && expanded
      ? (extractText(tool) ?? getToolResultSummary(tool))
      : getToolResultSummary(tool));
  const summaryShell = isShellToolName(tool.toolName);
  const description = summaryShell
    ? getToolSummaryDescription(tool, workspaceCwd)
    : fullDescription;
  const displayName = localizeToolDisplayName(tool.toolName, t);
  const elapsed =
    waitingForApproval ||
    isShellToolName(tool.toolName) ||
    isWebFetchToolName(tool.toolName)
      ? ''
      : formatElapsed(tool.startTime, isRunningTool ? now : tool.endTime);

  // 【補足】ツール種別ごとのフラグ。monitor ツールは右パネルのモニター詳細を開けるならそちらを優先する。
  // 読み込み・編集・画像表示系ツールには「ファイルを表示」ボタン（ToolFilePreviewButton）を付ける。
  const name = tool.toolName.toLowerCase();
  const opensMonitorDetails =
    name === 'monitor' &&
    monitorDetailsAvailable &&
    !monitorDetailsUnavailable &&
    !hideHeader;
  const isTodo = isTodoWriteToolName(name);
  const todoItems = isTodo ? extractTodosFromToolCall(tool) : undefined;
  const hasTodoList = !!todoItems && todoItems.length > 0;
  const todoCompleted = todoItems
    ? todoItems.filter((td) => td.status === 'completed').length
    : 0;
  const isShell = isShellToolName(name);
  const isSearch =
    name === 'grep' ||
    name === 'grep_search' ||
    name === 'search' ||
    name === 'glob';
  const isRead = name === 'read' || name === 'read_file' || name === 'readfile';
  const isAdvisor = isAdvisorToolName(name);
  const filePreviewAction =
    detailsVisible &&
    (isRead ||
      isEditToolName(name) ||
      name === 'display_image' ||
      name === 'zoom_image') ? (
      <ToolFilePreviewButton
        tool={tool}
        workspaceCwd={workspaceCwd}
        onOpen={onTurnOutputOpen}
      />
    ) : undefined;
  // Every regular tool row expands on demand. Content controls only what the
  // expanded card shows, never whether the user can open or close it —
  // except while an opted-in host owns this pending Edit's diff preview.
  // When a long description is expanded we move it out of the header into a
  // wrapped block below, so the header drops its single-line copy.
  // 日本語
  // 通常のツール行はすべて必要に応じて展開できる。内容が決めるのは展開カードに何を表示するかだけで、
  // ユーザーが開閉できるかどうかではない — ただし、オプトインしたホストがこの保留中の Edit の差分プレビューを
  // 担当している間は例外。長い説明を展開した場合は、ヘッダーから下の折り返しブロックへ移すので、
  // ヘッダーは 1 行版の説明を表示しなくなる。
  const descExpandable = !isTodo && isDescriptionExpandable(description);
  const expandable = !isForcedExpanded && !locksPendingEditApproval;
  const interactive = opensMonitorDetails || expandable;
  const toggleExpanded = () => {
    userToggledRef.current = true;
    setExpanded((value) => !value);
  };
  // 【補足】モニター詳細パネルを開けなかった場合は、以後インライン展開にフォールバックする。
  const fallbackToMonitorInline = () => {
    setMonitorDetailsUnavailable(true);
    if (!expandable) return;
    toggleExpanded();
  };
  const tryOpenMonitorDetails = () => {
    if (!monitorDetails) return;
    openMonitorDetailsOnce(
      monitorDetailsRequestRef,
      () => monitorDetails.onOpen(tool),
      fallbackToMonitorInline,
    );
  };
  // Whether the expanded row renders a kind-specific detail view. When it does
  // not, the expanded card renders the call's own arguments and recorded
  // output; the collapsed row still shows the one-line result summary.
  // 日本語
  // 展開した行が種類固有の詳細表示を描画するかどうか。しない場合、展開カードには呼び出し自身の引数と
  // 記録された出力を描画する。折りたたみ行は引き続き 1 行の結果要約を表示する。
  const detailView = hasDetailView(tool);
  const showDescriptionInDetail = expanded && descExpandable;
  const useMarkdownDetail = isRead || isAdvisor;
  const hideDescriptionInHeader =
    showDescriptionInDetail && !isShell && !isSearch && !isRead;
  const expandedCardDetail = fullDescription;
  // Contentless tools still get a titled card when the user opens them.
  // 日本語
  // 内容の無いツールでも、ユーザーが開いたときにはタイトル付きのカードを表示する。
  const showExpandedSummaryPanel =
    expanded && !detailView && (!isTodo || (!hasTodoList && !result));
  const showGenericDetails = !mcpApp && showExpandedSummaryPanel;
  // A card outside the built-in detail renderers shows the call itself rather
  // than repeating the header summary. The values are already redacted at the
  // daemon boundary and carried by the ACP tool call; no extra read is needed.
  // 日本語
  // 組み込みの詳細表示の対象外のカードは、ヘッダーの要約を繰り返す代わりに呼び出しそのもの（引数と結果）を表示する。
  // 値は daemon の境界で既に伏せ字化（redact）済みで ACP のツール呼び出しに含まれているので、追加の読み込みは不要。
  const hasGenericArguments =
    showGenericDetails &&
    Boolean(tool.args && Object.keys(tool.args).length > 0);
  const hasContentText =
    tool.content?.some(
      (block) =>
        block.type === 'content' &&
        typeof block.content?.text === 'string' &&
        block.content.text.length > 0,
    ) ?? false;
  const hasRawOutput =
    tool.rawOutput !== undefined &&
    tool.rawOutput !== null &&
    (typeof tool.rawOutput !== 'string' || tool.rawOutput.length > 0);
  const hasGenericResult =
    showGenericDetails && (hasContentText || hasRawOutput);
  const hasGenericPayload =
    hasGenericArguments ||
    hasGenericResult ||
    (showGenericDetails &&
      (isActiveToolStatus(tool.status) || tool.wasCancelled === true));

  // 【補足】以下の JSX の構成（通常ツール）:
  // 1. ヘッダー非表示で実行中なら経過時間だけの行。
  // 2. ヘッダー行（クリック/Enter/Space で展開切り替え、またはモニター詳細を開く）。TODO なら「完了数/全体数」を表示。
  // 3. MCP App / 生成 UI（置き換え済みなら案内、許可されていなければフォールバック表示）。
  // 4. TODO リスト本体（TodoToolBody）。
  //    （下の JSX コメントの訳）TODO ツールのペイロードを解析できなかった場合（例: 引数の形式不正）は、
  //    行が空にならないよう生の結果要約にフォールバックする。
  // 5. 内容の無い/汎用ツールの展開カード（GenericToolDetails で引数と結果）。
  // 6. 折りたたみ時（または詳細表示の無いツール）の 1 行結果。
  // 7. 種類別の詳細表示（ワークフロー / シェル出力 / 読み込み内容 / 差分 / 質問 / スキル / advisor）。
  //    ToolDetails は必要に応じてツールの詳細データを遅延取得して子に渡す（render props パターン）。
  // 8. Managed 実行時のツール結果サマリー（展開中か、成功・完全取得・確定配信以外の場合に表示）。
  return (
    <div className={styles.line} data-transcript-tool-call-id={tool.callId}>
      {hideHeader && isRunningTool && elapsed && (
        <div className={styles.lineMain}>
          <ToolHeaderExtra
            info={{
              kind: getToolHeaderKind(tool),
              tool,
              displayName,
              description: '',
              elapsed,
              workspaceCwd,
            }}
          />
        </div>
      )}
      {!hideHeader && (
        <div
          className={`${styles.lineMain} ${interactive ? styles.lineExpandable : ''}`}
          title={
            opensMonitorDetails
              ? undefined
              : expandable
                ? expanded
                  ? t('tool.collapseHint')
                  : t('tool.expand')
                : undefined
          }
          aria-expanded={
            opensMonitorDetails ? undefined : expandable ? expanded : undefined
          }
          role={interactive ? 'button' : undefined}
          tabIndex={interactive ? 0 : undefined}
          onClick={
            interactive
              ? () => {
                  if (opensMonitorDetails) {
                    tryOpenMonitorDetails();
                    return;
                  }
                  toggleExpanded();
                }
              : undefined
          }
          onKeyDown={
            interactive
              ? (event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  if (opensMonitorDetails) {
                    tryOpenMonitorDetails();
                    return;
                  }
                  toggleExpanded();
                }
              : undefined
          }
        >
          <ToolSummaryIcon tool={tool} />
          <StatusIcon status={tool.status} />
          <span className={styles.lineName}>{displayName}</span>
          {isTodo && hasTodoList && (
            <span className={styles.todoProgress}>
              {todoCompleted}/{todoItems!.length}
            </span>
          )}
          <ToolHeaderExtra
            info={{
              kind: getToolHeaderKind(tool),
              tool,
              displayName,
              // A todo row carries its checklist in the body below; a redundant
              // "Update Todos" description and the instant write duration would
              // only clutter the header next to the progress count.
              // 日本語
              // TODO の行はチェックリストを下の本文に持つ。冗長な「Update Todos」の説明と一瞬で終わる書き込み時間は、
              // 進捗数の横のヘッダーを散らかすだけなので表示しない。
              description: isTodo || hideDescriptionInHeader ? '' : description,
              elapsed: isTodo ? '' : elapsed,
              workspaceCwd,
            }}
          />
          {interactive && (
            <span
              className={
                !opensMonitorDetails && expanded
                  ? styles.lineChevronDown
                  : styles.lineChevronRight
              }
              aria-hidden="true"
            />
          )}
        </div>
      )}
      {mcpApp &&
        (!summaryOnly || expanded) &&
        (import.meta.env.MODE !== 'transcript' && replacedBy ? (
          <GeneratedUiReplaced
            display={mcpApp}
            replacedBy={replacedBy.callId}
            onLocate={
              locateRevision ? () => locateRevision(replacedBy) : undefined
            }
          />
        ) : mcpAppAllowed ? (
          <McpApp
            display={mcpApp}
            toolId={tool.generatedUiToolCallId}
            visible={detailsVisible}
          />
        ) : (
          <GeneratedUiFallback display={mcpApp} />
        ))}
      {!mcpApp && (!summaryOnly || expanded) && isTodo && hasTodoList && (
        <TodoToolBody
          tool={tool}
          todos={todoItems!}
          expanded={expanded}
          title={displayName}
        />
      )}
      {/* Todo tool whose payload couldn't be parsed (e.g. malformed args):
          fall back to the raw result summary so the row isn't blank. */}
      {!mcpApp &&
        (!summaryOnly || expanded) &&
        isTodo &&
        !hasTodoList &&
        result && (
          <div className={styles.lineOutput}>
            {renderWithSessionLinks(result, transcriptRenderMode)}
          </div>
        )}
      {!mcpApp && showExpandedSummaryPanel && (
        <ToolExpandedCard
          title={displayName}
          detail={
            hasGenericPayload &&
            !showDescriptionInDetail &&
            !hideHeader &&
            !isTodo &&
            !renderToolHeaderExtra
              ? undefined
              : expandedCardDetail
          }
          status={tool.status}
          action={filePreviewAction}
        >
          {hasGenericPayload ? (
            <GenericToolDetails
              tool={tool}
              pending={isActiveToolStatus(tool.status)}
              cancelled={tool.wasCancelled === true}
            />
          ) : null}
        </ToolExpandedCard>
      )}
      {!mcpApp &&
        !isTodo &&
        !hideCollapsedOutput &&
        result &&
        !showExpandedSummaryPanel &&
        (!expanded || !detailView) &&
        (!summaryOnly || expanded) && (
          <div
            className={
              expanded
                ? `${styles.lineOutput} ${styles.expandedLineOutput}`
                : styles.lineOutput
            }
          >
            {renderWithSessionLinks(result, transcriptRenderMode)}
          </div>
        )}
      {!mcpApp &&
        !isTodo &&
        expanded &&
        detailView &&
        (!isWorkflow || detailsVisible) && (
          <div
            className={
              isWorkflow
                ? `${styles.lineDetail} ${styles.workflowLineDetail}`
                : useMarkdownDetail
                  ? `${styles.lineDetail} ${styles.markdownLineDetail}`
                  : styles.lineDetail
            }
          >
            <ToolDetails
              tool={tool}
              enabled={detailsVisible && (isShell || isRead)}
            >
              {(tool) =>
                isWorkflow ? (
                  <WorkflowToolDetail
                    tool={tool}
                    displayName={displayName}
                    detail={expandedCardDetail}
                    result={result}
                  />
                ) : isShell ? (
                  <ShellToolOutput tool={tool} />
                ) : isRead ? (
                  <ToolExpandedCard
                    title={displayName}
                    status={tool.status}
                    action={
                      detailsVisible ? (
                        <ToolFilePreviewButton
                          tool={tool}
                          workspaceCwd={workspaceCwd}
                          onOpen={onTurnOutputOpen}
                        />
                      ) : undefined
                    }
                  >
                    <ExpandedReadContent tool={tool} />
                  </ToolExpandedCard>
                ) : (
                  <ToolExpandedCard
                    title={displayName}
                    detail={expandedCardDetail}
                    status={tool.status}
                    action={filePreviewAction}
                  >
                    {(name === 'write_file' || name === 'writefile') && (
                      <ExpandedEditContent tool={tool} />
                    )}
                    {(name === 'edit' ||
                      name === 'write' ||
                      name === 'editfile') && (
                      <ExpandedEditContent tool={tool} />
                    )}
                    {isAskUserQuestionToolName(tool.toolName) && (
                      <ExpandedAskUserQuestionOutput tool={tool} />
                    )}
                    {isSkillToolName(name) && (
                      <ExpandedSkillOutput tool={tool} />
                    )}
                    {isAdvisor && (
                      <Markdown content={getAdvisorDisplayText(tool) ?? ''} />
                    )}
                  </ToolExpandedCard>
                )
              }
            </ToolDetails>
          </div>
        )}
      {tool.toolResult &&
        (expanded ||
          tool.toolResult.execution_status !== 'success' ||
          tool.toolResult.capture_status === 'partial' ||
          tool.toolResult.capture_status === 'unavailable' ||
          tool.toolResult.delivery_status !== 'committed') && (
          <ManagedToolResultSummary
            result={tool.toolResult}
            onOpen={onToolResultOpen}
          />
        )}
    </div>
  );
}, areToolLinePropsEqual);

// 【補足】コンパクト表示のグループ内に挟まる「思考」行のヘッダーの props。
interface ThoughtLineHeaderProps {
  isStreaming?: boolean;
  expanded: boolean;
  documentMode: boolean;
  /**
   * Thought content for the zh-CN translate button. Omitted while streaming —
   * the button is hidden then — so streamed content growth does not defeat the
   * header's memo boundary.
   *
   * 日本語
   * zh-CN 翻訳ボタン用の思考内容。ストリーミング中は省略する（その間ボタンは非表示）ので、
   * ストリーミングで内容が伸びてもヘッダーの memo の境界が無効にならない（毎回再描画されない）。
   */
  translateContent?: string;
  hideTranslateWhenClosed: boolean;
  generateContent?: SessionContentGenerator;
  onToggle: () => void;
}

// 【補足】思考行のヘッダー（「思考中…/思考完了」ラベル、中国語 UI 時の翻訳ボタン、開閉の矢印）。
// ヘッダー全体のクリックで開閉する（文書モードでは無効）。
const ThoughtLineHeader = memo(function ThoughtLineHeader({
  isStreaming,
  expanded,
  documentMode,
  translateContent,
  hideTranslateWhenClosed,
  generateContent,
  onToggle,
}: ThoughtLineHeaderProps) {
  const { language, t } = useI18n();
  const summaryRef = useRef<HTMLButtonElement>(null);
  return (
    <div
      className={`${styles.chatSummaryThoughtHeader}${
        expanded ? ` ${styles.chatSummaryThoughtHeaderExpanded}` : ''
      }`}
      onClick={(event) => {
        if (
          !documentMode &&
          event.currentTarget.contains(event.target as Node)
        ) {
          onToggle();
        }
      }}
    >
      <button
        ref={summaryRef}
        type="button"
        disabled={documentMode}
        tabIndex={documentMode ? -1 : undefined}
        className={styles.chatSummaryThoughtSummary}
        data-testid="compact-thinking-summary"
        aria-expanded={documentMode ? undefined : expanded}
        title={
          documentMode
            ? undefined
            : t(expanded ? 'thinking.collapse' : 'thinking.expand')
        }
      >
        <span className={styles.chatSummaryThoughtIcon} aria-hidden="true">
          <ThinkingDoneIcon />
        </span>
        <span
          className={`${styles.chatSummaryThoughtLabel}${
            isStreaming ? ` ${styles.chatSummaryThoughtLabelActive}` : ''
          }`}
        >
          {t(isStreaming ? 'thinking.running' : 'thinking.done')}
        </span>
      </button>
      {(language === 'zh-CN' || language === 'zh-TW') &&
        translateContent !== undefined &&
        generateContent && (
          <ThinkingTranslateButton
            content={translateContent}
            generateContent={generateContent}
            className={styles.chatSummaryThoughtTranslate}
            hideWhenClosed={hideTranslateWhenClosed}
            fallbackFocusRef={summaryRef}
          />
        )}
      <span
        className={
          expanded
            ? styles.chatSummaryThoughtChevronDown
            : styles.chatSummaryThoughtChevronRight
        }
        aria-hidden="true"
      />
    </div>
  );
});

// 【補足】コンパクト表示のグループ内の思考 1 件。展開すると ThinkingBody（mod による書き換えに対応）で本文を表示する。
// 書き換え版を表示中（rewritten）は、閉じた状態の翻訳ボタンを隠す。サブエージェントの思考は対象外。
const ThoughtLine = memo(function ThoughtLine({
  content,
  isStreaming,
  fromSubagent,
  showGroupContent,
  generateContent,
}: {
  content: string;
  isStreaming?: boolean;
  fromSubagent: boolean;
  showGroupContent: boolean;
  generateContent?: SessionContentGenerator;
}) {
  const transcriptRenderMode = useTranscriptRenderMode();
  const documentMode = transcriptRenderMode === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const [expanded, setExpanded] = useState(false);
  const [rewritten, onRewrittenChange] = useThinkingBodyRewrite(content);
  const showContent = documentMode ? documentExpanded : expanded;
  const handleToggle = useCallback(() => {
    if (!documentMode) setExpanded((value) => !value);
  }, [documentMode]);
  return (
    <div className={styles.chatSummaryThought}>
      <ThoughtLineHeader
        isStreaming={isStreaming}
        expanded={showContent}
        documentMode={documentMode}
        translateContent={documentMode || isStreaming ? undefined : content}
        hideTranslateWhenClosed={!fromSubagent && rewritten}
        generateContent={generateContent}
        onToggle={handleToggle}
      />
      {showGroupContent && showContent && (
        <div className={styles.chatSummaryThoughtContent}>
          <ThinkingBody
            content={content}
            isStreaming={isStreaming}
            fromSubagent={fromSubagent}
            onRewrittenChange={onRewrittenChange}
          />
        </div>
      )}
    </div>
  );
});

// 【補足】ツールグループ本体。components/MessageItem.tsx の tool_group メッセージから呼ばれる。
// 2 つの表示形態がある:
// - 承認待ちのツールを含まない場合（通常）: 1 行の要約ボタン + 展開時の中身（ツール行・思考・並列エージェント）。
//   ツール 1 件だけでそれがサブエージェント/モニターなら、要約ボタンで右パネルの詳細を直接開く。
// - 承認待ちのツールを含む場合: 要約にまとめず、全ツール行を並べて表示する（承認対象が見えるように）。
export const ToolGroup = memo(function ToolGroup({
  tools,
  compactSummary = false,
  thoughts,
  pendingApproval,
  workspaceCwd,
  onTurnOutputOpen,
  onToolResultOpen,
  isLocateFlashing = false,
  generateContent,
}: ToolGroupProps) {
  const { t } = useI18n();
  const transcriptRenderMode = useTranscriptRenderMode();
  const documentMode = transcriptRenderMode === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const subagentDetails = useSubagentDetails();
  const monitorDetails = useMonitorDetails();
  const monitorDetailsAvailable = monitorDetails !== undefined;
  const [monitorDetailsUnavailable, setMonitorDetailsUnavailable] =
    useState(false);
  const [chatExpanded, setChatExpanded] = useState(false);
  const showGroupContent = documentMode ? documentExpanded : chatExpanded;
  const monitorDetailsRequestRef = useRef<object | null>(null);
  const hasRunningTool = hasActiveAgents(tools);
  const activeTool =
    tools.find(
      (tool) =>
        isActiveToolStatus(tool.status) && !isBackgroundSubAgentToolCall(tool),
    ) ?? (tools.length > 0 ? getActiveTool(tools) : undefined);
  // Single-tool identity stays available for the compact summary and the
  // subagent/monitor drawer shortcut even when thoughts are folded in; only
  // the force-expanded content dump is suppressed for thought groups.
  // 日本語
  // 思考が折り込まれていても、単一ツールの識別情報はコンパクト要約とサブエージェント/モニターのドロワーへの
  // ショートカットのために使えるようにしておく。思考を含むグループで抑制するのは、強制展開による内容の全表示だけ。
  const singleTool = tools.length === 1 ? tools[0] : undefined;
  const compactToolLines = !!thoughts?.length;
  const singleSubagent =
    singleTool && isSubAgentToolCall(singleTool) ? singleTool : undefined;
  const singleMonitor =
    singleTool && singleTool.toolName.toLowerCase() === 'monitor'
      ? singleTool
      : undefined;
  const singleMcpApp = singleTool
    ? getMcpAppDisplay(singleTool.rawOutput)
    : undefined;
  const singleMcpAppResourceUri = singleMcpApp?.resourceUri;
  const hasMcpApp = tools.some((tool) => getMcpAppDisplay(tool.rawOutput));
  const hasWorkflow = tools.some((tool) => isWorkflowToolName(tool.toolName));
  const hasForegroundActiveTool = tools.some(
    (tool) =>
      isActiveToolStatus(tool.status) && !isBackgroundSubAgentToolCall(tool),
  );
  const streamingThought = thoughts?.find((thought) => thought.isStreaming);
  const animateSummary =
    hasRunningTool && hasForegroundActiveTool
      ? true
      : streamingThought !== undefined;
  // A detached agent gets neither the running shimmer nor a ticking timer, so
  // without a marker its card is indistinguishable from a finished one. The
  // marker is CSS-only and only fills the gap where nothing else on the row
  // already moves.
  // 日本語
  // 切り離された（バックグラウンドの）エージェントには実行中のシマー（光るアニメーション）も進むタイマーも無いため、
  // 目印が無いとそのカードは終了したものと見分けがつかない。目印は CSS のみで、行の他の部分が何も動いていない
  // ところの隙間を埋めるだけにする。
  const marksDetachedAgent =
    !animateSummary &&
    tools.some(
      (tool) =>
        isActiveToolStatus(tool.status) && isBackgroundSubAgentToolCall(tool),
    );
  const opensSubagentDetails = Boolean(
    !compactSummary && singleSubagent && subagentDetails,
  );
  const opensMonitorDetails = Boolean(
    !compactSummary &&
      singleMonitor &&
      monitorDetailsAvailable &&
      !monitorDetailsUnavailable,
  );
  const opensToolDetails = opensSubagentDetails || opensMonitorDetails;
  const unavailableReason =
    !compactSummary && singleSubagent
      ? getSubagentDetailsUnavailableReason(singleSubagent)
      : undefined;
  const summaryIconTool = hasRunningTool ? (activeTool ?? tools[0]) : tools[0];
  const hasApprovalTool =
    pendingApproval?.toolCallId &&
    tools.some((t) => toolContainsCallId(t, pendingApproval.toolCallId!));
  // 【補足】コンパクト表示で、連続する 2 件以上のサブエージェント呼び出しを「並列エージェント」としてまとめる。
  // 先頭の callId → エージェント配列の Map と、まとめられた 2 件目以降の callId の Set を作る
  // （描画時に先頭で ParallelAgentsGroup を出し、残りは個別に描画しない）。
  const parallelAgentsByFirstCallId = new Map<string, ACPToolCall[]>();
  const groupedAgentCallIds = new Set<string>();
  for (let i = 0; compactSummary && i < tools.length; i++) {
    if (!isSubAgentToolCall(tools[i])) continue;
    let end = i + 1;
    while (end < tools.length && isSubAgentToolCall(tools[end])) end++;
    if (end - i >= 2) {
      const agents = tools.slice(i, end);
      parallelAgentsByFirstCallId.set(agents[0].callId, agents);
      for (const agent of agents.slice(1))
        groupedAgentCallIds.add(agent.callId);
    }
    i = end - 1;
  }
  // 【補足】モニター詳細の可否や対象モニターが変わったら状態をリセット。MCP App を含むグループは最初から展開する。
  useEffect(() => {
    setMonitorDetailsUnavailable(false);
    setChatExpanded(false);
    monitorDetailsRequestRef.current = null;
  }, [monitorDetailsAvailable, singleMonitor?.callId]);
  useEffect(() => {
    if (singleMcpAppResourceUri || hasMcpApp) {
      setChatExpanded(true);
    }
  }, [singleMcpAppResourceUri, hasMcpApp]);
  // Another surface (the composer task chips) asked to open one of this
  // group's calls: unfold the group and tell that call's row to open.
  // 日本語
  // 別の UI（入力欄のタスクチップ）がこのグループ内の呼び出しを開くよう要求した: グループを展開し、
  // その呼び出しの行に開くよう伝える。
  // 【補足】流れ: useToolRevealRequest（toolRevealContext.ts）で要求を受け取る → reveal に callId と連番 seq を保存
  // → 該当行に revealSeq として渡す（ToolLine の effect が展開する）→ 描画後に useLayoutEffect で
  // 要約ボタンの DOM 要素を revealStore に通知（スクロール位置合わせ用【推測】）→ 猶予時間後に reveal をクリア。
  const [reveal, setReveal] = useState<{ callId: string; seq: number }>();
  const revealSequence = useRef(0);
  const revealStore = useToolRevealStore();
  const revealTargetRef = useRef<HTMLElement | null>(null);
  const setRevealTarget = useCallback((element: HTMLElement | null) => {
    revealTargetRef.current = element;
  }, []);
  useToolRevealRequest(
    (callId) => tools.some((tool) => toolContainsCallId(tool, callId)),
    (callId) => {
      setChatExpanded(true);
      setReveal({ callId, seq: ++revealSequence.current });
    },
  );
  useLayoutEffect(() => {
    const target = revealTargetRef.current;
    if (
      import.meta.env.MODE !== 'transcript' &&
      reveal &&
      showGroupContent &&
      target
    ) {
      revealStore?.notifyRevealed(reveal.callId, target);
    }
  }, [reveal, revealStore, showGroupContent]);
  useEffect(() => {
    if (!reveal) return;
    const timer = setTimeout(
      () => setReveal(undefined),
      REVEAL_REMOUNT_GRACE_MS,
    );
    return () => clearTimeout(timer);
  }, [reveal]);
  const revealSeqFor = (tool: ACPToolCall) =>
    reveal && toolContainsCallId(tool, reveal.callId) ? reveal.seq : undefined;

  const tryOpenMonitorDetails = () => {
    if (!singleMonitor || !monitorDetails) return;
    openMonitorDetailsOnce(
      monitorDetailsRequestRef,
      () => monitorDetails.onOpen(singleMonitor),
      () => {
        setMonitorDetailsUnavailable(true);
        setChatExpanded((value) => !value);
      },
    );
  };

  // 【補足】通常（承認待ちなし）の表示。renderThoughts は「指定したツールの直前に置かれた思考」を描画する
  // （引数なしなら末尾の思考）。思考の key は id があればそれを、無ければ位置から作る。
  if (!hasApprovalTool) {
    const renderThoughts = (beforeToolCallId?: string) =>
      (thoughts ?? [])
        .filter((thought) => thought.beforeToolCallId === beforeToolCallId)
        .map((thought, index) => (
          <ThoughtLine
            key={
              thought.id === undefined
                ? `thought-position:${beforeToolCallId ?? ''}:${index}`
                : `thought:${thought.id}`
            }
            content={thought.content}
            isStreaming={thought.isStreaming}
            fromSubagent={thought.parentToolCallId !== undefined}
            showGroupContent={showGroupContent}
            generateContent={generateContent}
          />
        ));
    // 【補足】展開部分の div には inert 属性（中の要素をフォーカス・クリック不可にする）を折りたたみ時に付ける。
    return (
      <div className={isLocateFlashing ? flashStyles.flash : undefined}>
        <button
          ref={setRevealTarget}
          type="button"
          disabled={documentMode}
          aria-disabled={!!unavailableReason || undefined}
          tabIndex={documentMode ? -1 : undefined}
          className={styles.chatSummary}
          onClick={() => {
            if (documentMode || unavailableReason) return;
            if (opensSubagentDetails && singleSubagent && subagentDetails) {
              subagentDetails.onOpen(singleSubagent);
              return;
            }
            if (opensMonitorDetails && singleMonitor && monitorDetails) {
              tryOpenMonitorDetails();
              return;
            }
            setChatExpanded((value) => !value);
          }}
          aria-expanded={
            documentMode || opensToolDetails ? undefined : chatExpanded
          }
          title={
            unavailableReason
              ? t(unavailableReason)
              : documentMode || opensToolDetails
                ? undefined
                : showGroupContent
                  ? t('tool.collapseHint')
                  : t('tool.expand')
          }
        >
          <span
            className={
              marksDetachedAgent
                ? `${styles.chatSummaryIcon} ${styles.chatSummaryIconDetached}`
                : styles.chatSummaryIcon
            }
            aria-hidden="true"
          >
            {streamingThought ? (
              <ThinkingDoneIcon />
            ) : summaryIconTool ? (
              <ToolSummaryIcon tool={summaryIconTool} />
            ) : (
              <ToolGroupIcon />
            )}
          </span>
          <span
            className={
              animateSummary
                ? `${styles.chatSummaryText} ${styles.chatSummaryTextActive}`
                : styles.chatSummaryText
            }
          >
            {streamingThought ? (
              t('thinking.running')
            ) : singleTool ? (
              <SingleToolSummary
                tool={singleTool}
                workspaceCwd={workspaceCwd}
              />
            ) : (
              formatToolGroupSummary(tools, t, workspaceCwd, compactSummary)
            )}
          </span>
          <span
            className={
              showGroupContent
                ? styles.chatChevronDown
                : styles.chatChevronRight
            }
            aria-hidden="true"
          />
        </button>
        {(showGroupContent || hasMcpApp || hasWorkflow) && (
          <div
            aria-hidden={!showGroupContent}
            // Set on the DOM node, not as a JSX prop: react-dom 18 — inside
            // this package's supported peer range — has no `inert` property
            // entry and drops a boolean on an unknown attribute, so the
            // collapsed content (which stays mounted) would keep its
            // focusable ToolLine rows while aria-hidden hid them from
            // assistive tech. Same pattern as ParallelAgentsGroup.
            // 日本語
            // JSX の prop ではなく DOM ノードに設定する: このパッケージがサポートする peer 範囲内の react-dom 18 には
            // `inert` プロパティの定義が無く、未知の属性への boolean は捨てられる。そのため折りたたまれた内容
            // （マウントされたまま）が、aria-hidden で支援技術からは隠れているのにフォーカス可能な ToolLine 行を
            // 持ち続けてしまう。ParallelAgentsGroup と同じやり方。
            ref={(element) => {
              element?.toggleAttribute('inert', !showGroupContent);
            }}
            className={
              showGroupContent
                ? styles.chatSummaryContentClip
                : `${styles.chatSummaryContentClip} ${styles.chatSummaryContentCollapsed}`
            }
            style={
              !showGroupContent && hasMcpApp && !hasWorkflow
                ? { display: 'none' }
                : undefined
            }
          >
            <div className={styles.chatSummaryContentInner}>
              <div className={`${styles.group} ${styles.chatSummaryGroup}`}>
                {[
                  ...tools.flatMap((tool) => {
                    if (groupedAgentCallIds.has(tool.callId)) return [];
                    const beforeTool = renderThoughts(tool.callId);
                    const parallelAgents = parallelAgentsByFirstCallId.get(
                      tool.callId,
                    );
                    if (parallelAgents) {
                      return [
                        ...beforeTool,
                        <div
                          key={`tool:${tool.callId}`}
                          className={styles.chatSummaryParallelAgents}
                          data-testid="compact-parallel-agents"
                        >
                          <ParallelAgentsGroup
                            agents={parallelAgents}
                            pendingApproval={pendingApproval}
                          />
                        </div>,
                        ...parallelAgents
                          .slice(1)
                          .flatMap((agent) => renderThoughts(agent.callId)),
                      ];
                    }
                    return [
                      ...beforeTool,
                      <ToolLine
                        key={`tool:${tool.callId}`}
                        tool={tool}
                        approval={pendingApproval}
                        workspaceCwd={workspaceCwd}
                        onTurnOutputOpen={onTurnOutputOpen}
                        onToolResultOpen={onToolResultOpen}
                        summaryOnly={!singleTool || compactToolLines}
                        forceExpanded={
                          documentMode || (!!singleTool && !compactToolLines)
                        }
                        detailsVisible={showGroupContent}
                        hideHeader={!!singleTool && !compactToolLines}
                        revealSeq={revealSeqFor(tool)}
                      />,
                    ];
                  }),
                  ...renderThoughts(),
                ]}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // 【補足】承認待ちのツールを含む場合: 要約にまとめず、全ツール行をそのまま並べる。
  return (
    <div
      ref={setRevealTarget}
      tabIndex={hasMcpApp ? -1 : undefined}
      className={`${styles.group}${
        isLocateFlashing ? ` ${flashStyles.flash}` : ''
      }`}
    >
      {tools.map((tool) => (
        <ToolLine
          key={tool.callId}
          tool={tool}
          approval={pendingApproval}
          workspaceCwd={workspaceCwd}
          onTurnOutputOpen={onTurnOutputOpen}
          onToolResultOpen={onToolResultOpen}
          forceExpanded={documentMode}
          revealSeq={revealSeqFor(tool)}
        />
      ))}
    </div>
  );
});

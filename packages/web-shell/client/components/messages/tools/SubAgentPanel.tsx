import {
  memo,
  useEffect,
  useRef,
  useState,
  useMemo,
  type ReactNode,
} from 'react';
import type { ACPToolCall, PermissionRequest } from '../../../adapters/types';
import { useWebShellCustomization } from '../../../customization';
import { useI18n } from '../../../i18n';
import { useTranscriptRenderMode } from '../../../transcriptRenderMode';
// 【補足】このファイルの役割: サブエージェント（agent / task ツールで起動された子エージェント）の
// 実行状況を表示するパネル。ヘッダー（状態・種類・説明・ツール数・経過時間・トークン数）と、
// 展開時の本文（最終結果、実行したツールのタイムライン、実行中のライブストリーム）を描画する。
// - 呼び出し元: messages/ToolGroup.tsx（agent ツール行の展開表示）、
//   tools/ParallelAgentsGroup.tsx（並列エージェントの各エントリ展開時）。
// - サブツールの情報源は 2 系統: tool.subTools（ライブイベントで組み立てた ACPToolCall 配列）と、
//   rawOutput の task_execution 形式に含まれる toolCalls（簡易情報のみ。subTools が無いときの代替）。
// Circular import with ToolGroup (agents render tool rows; agent tool
// rows render SubAgentPanel). Safe only while both modules dereference
// each other's exports at render time — never in top-level code.
//
// 日本語
// ToolGroup とは循環 import になっている（エージェントはツール行を描画し、agent ツールの行は
// SubAgentPanel を描画する）。両モジュールが互いの export を描画時にだけ参照している間は安全であり、
// トップレベルのコード（モジュール読み込み時に実行されるコード）で参照してはならない。
import { ToolLine } from '../ToolGroup';
import { Markdown } from '../Markdown';
import { formatTimestamp } from '../../MessageTimestamp';
import {
  formatDurationMs,
  formatElapsed,
  StatusIcon,
  truncateText,
} from './toolDisplay';
import {
  getAgentDisplayStatus,
  formatTokenCount,
  getAgentType,
  getAgentDescription,
  localizeAgentTypeName,
  localizeToolDisplayName,
} from '../toolFormatting';
import chromeStyles from './ToolChrome.module.css';
import styles from './SubAgentPanel.module.css';

// 【補足】props の意味:
// - tool: 表示対象の agent ツール呼び出し
// - approval: 保留中の権限要求（サブツールの承認 UI を出すため子へ渡す）
// - defaultExpanded: 初期状態で本文を開くか
// - hideHeader: ヘッダーを出さず本文だけ表示（呼び出し側が独自のヘッダーを持つ場合）
// - inline: 外枠（panel スタイル）を付けずに埋め込む
interface SubAgentPanelProps {
  tool: ACPToolCall;
  approval?: PermissionRequest | null;
  defaultExpanded?: boolean;
  hideHeader?: boolean;
  inline?: boolean;
}

// 【補足】サブエージェントの rawOutput の形式（type: 'task_execution'）。
// 結果テキスト、トークン数、実行したツール呼び出しの要約、実行サマリー（所要時間・トークン・推定コスト）を持つ。
interface TaskExecution {
  type: 'task_execution';
  subagentName?: string;
  taskDescription?: string;
  taskPrompt?: string;
  status?: string;
  result?: string;
  tokenCount?: number;
  toolCalls?: TaskToolCall[];
  executionSummary?: {
    totalToolCalls?: number;
    totalDurationMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    estimatedCost?: number;
  };
}

interface TaskToolCall {
  callId: string;
  name: string;
  status: string;
  args?: Record<string, unknown>;
  description?: string;
}

// 【補足】型ガード。type フィールドだけを見て task_execution 形式かを判定する（他フィールドは任意扱い）。
function isTaskExecution(raw: unknown): raw is TaskExecution {
  return (
    !!raw &&
    typeof raw === 'object' &&
    (raw as Record<string, unknown>).type === 'task_execution'
  );
}

/**
 * Reveals a single sub-tool's wall-clock start time on hover in its top-right
 * corner, mirroring how the main transcript surfaces each message's time —
 * but via a scoped class pair (not MessageTimestamp) so the nested tooltip
 * stays independent of the enclosing message's own time tooltip.
 *
 * 日本語
 * サブツール 1 件の実時間での開始時刻を、ホバー時に右上隅へ表示する。メイン
 * トランスクリプトが各メッセージの時刻を出すやり方に倣っているが、MessageTimestamp ではなく
 * このファイル専用のクラスの組を使うことで、入れ子になったツールチップが外側のメッセージ自身の
 * 時刻ツールチップと干渉しないようにしている。
 */
function SubToolTime({
  timestamp,
  children,
}: {
  timestamp?: number;
  children: ReactNode;
}) {
  const documentMode = useTranscriptRenderMode() === 'document';
  if (documentMode || timestamp === undefined) return <>{children}</>;
  return (
    <div className={styles.toolTimeRow}>
      {children}
      <span className={styles.toolTimeTip} aria-hidden="true">
        {formatTimestamp(timestamp)}
      </span>
    </div>
  );
}

// 【補足】サブエージェント内のツール 1 件の行。そのツール自体がさらにサブツールや
// ストリーム（subTools / subContent）を持つ＝入れ子のエージェントなら SubAgentPanel を再帰的に使い、
// 通常のツールなら ToolGroup.tsx の ToolLine を使う。document モードでは最初から展開する。
const SubToolLine = memo(function SubToolLine({
  tool,
  approval,
}: {
  tool: ACPToolCall;
  approval?: PermissionRequest | null;
}) {
  const documentMode = useTranscriptRenderMode() === 'document';
  // Same expandable row as the main transcript.
  // メイントランスクリプトと同じ展開可能な行を使う。
  const body =
    tool.subTools || tool.subContent ? (
      <SubAgentPanel
        tool={tool}
        approval={approval}
        defaultExpanded={documentMode}
      />
    ) : (
      <ToolLine
        tool={tool}
        approval={approval}
        forceExpanded={documentMode}
        hideCollapsedOutput
      />
    );
  return <SubToolTime timestamp={tool.startTime}>{body}</SubToolTime>;
});

// 【補足】task_execution.toolCalls の簡易エントリ用の行（状態アイコンとツール名だけ。展開不可）。
function TaskToolCallLine({ tc }: { tc: TaskToolCall }) {
  const { t } = useI18n();
  return (
    <div className={chromeStyles.line}>
      <div className={chromeStyles.lineMain}>
        <StatusIcon status={tc.status} />
        <span className={chromeStyles.lineName}>
          {localizeToolDisplayName(tc.name, t)}
        </span>
      </div>
    </div>
  );
}

// 【補足】完了したサブエージェントの最終結果テキストを取り出す。優先順位:
// 1. task_execution 形式の result
// 2. content 配列の最初のテキストブロック
// 3. rawOutput が文字列ならそれ
// 4. rawOutput オブジェクトの output / result / content / reason / terminateReason / error / text
//    （terminateReason は 'GOAL'＝目標達成による正常終了のときは表示しない）
// どれも無ければ空文字。
function getAgentResultText(tool: ACPToolCall): string {
  if (tool.rawOutput && isTaskExecution(tool.rawOutput)) {
    if (tool.rawOutput.result) return tool.rawOutput.result;
  }
  if (tool.content) {
    for (const b of tool.content) {
      if (b.type === 'content' && b.content?.text) return b.content.text;
    }
  }
  if (tool.rawOutput) {
    if (typeof tool.rawOutput === 'string') return tool.rawOutput;
    const raw = tool.rawOutput as Record<string, unknown>;
    if (typeof raw.output === 'string') return raw.output;
    if (typeof raw.result === 'string') return raw.result;
    if (typeof raw.content === 'string') return raw.content;
    if (typeof raw.reason === 'string') return raw.reason;
    if (
      typeof raw.terminateReason === 'string' &&
      raw.terminateReason !== 'GOAL'
    ) {
      return raw.terminateReason;
    }
    if (typeof raw.error === 'string') return raw.error;
    if (typeof raw.text === 'string') return raw.text;
  }
  return '';
}

/**
 * Live sub-agent stream (thinking + output) shown while the agent runs.
 * With compactThinking enabled it collapses to a 5-line window pinned to
 * the newest content, with a toggle to the full scrollable view.
 *
 * 日本語
 * エージェント実行中に表示するサブエージェントのライブストリーム（思考 + 出力）。
 * compactThinking（カスタマイズ設定）が有効なときは、最新の内容に固定した 5 行分の窓に折りたたみ、
 * スクロール可能な全体表示へ切り替えるトグルを付ける。
 */
function SubAgentStream({ text }: { text: string }) {
  const { compactThinking } = useWebShellCustomization();
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const [streamExpanded, setStreamExpanded] = useState(false);
  // 【補足】内容が 5 行窓からはみ出しているか。はみ出しているときだけ展開トグルを出す。
  const [overflowing, setOverflowing] = useState(false);
  const streamRef = useRef<HTMLPreElement>(null);

  const collapsed = compactThinking && !documentMode && !streamExpanded;

  // 【補足】テキストが伸びるたびに、はみ出し判定を更新し、最下部へスクロールする。
  useEffect(() => {
    const el = streamRef.current;
    if (!el || !collapsed) return;
    setOverflowing(el.scrollHeight > el.clientHeight);
    // Pin the newest line into view while the stream grows.
    // ストリームが伸びている間、最新行が見える位置に固定する。
    el.scrollTop = el.scrollHeight;
  }, [collapsed, text]);

  // 【補足】テキスト変化以外（ウィンドウ幅の変化で折り返しが変わる等）でもはみ出し判定を
  // 更新するため、ResizeObserver で要素サイズを監視する。cleanup で disconnect して監視を解除する。
  useEffect(() => {
    const el = streamRef.current;
    if (!el || !collapsed) return;
    const check = () => setOverflowing(el.scrollHeight > el.clientHeight);
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [collapsed]);

  return (
    <div>
      <pre
        ref={streamRef}
        className={
          collapsed
            ? `${styles.stream} ${styles.streamCollapsed}`
            : styles.stream
        }
      >
        {text}
      </pre>
      {compactThinking && !documentMode && (overflowing || streamExpanded) && (
        <button
          className={styles.expandToggle}
          onClick={() => setStreamExpanded((v) => !v)}
          aria-expanded={streamExpanded}
          aria-label={t('subagent.toggleStream')}
        >
          {streamExpanded ? '▲' : '▼'}
        </button>
      )}
    </div>
  );
}

/**
 * Final agent result. The result is only on screen after the user
 * explicitly opened the enclosing agent (tool row, accordion entry or
 * panel header), so it renders in full straight away — capped to the
 * same scrollable window as the live stream with compactThinking
 * enabled, which keeps the opener within reach to collapse it again.
 *
 * 日本語
 * エージェントの最終結果。結果が画面に出るのは、ユーザーが外側のエージェント（ツール行、
 * アコーディオンの項目、パネルのヘッダー）を明示的に開いた後だけなので、最初から全文を描画する。
 * compactThinking 有効時はライブストリームと同じスクロール可能な窓に高さを制限し、
 * それによって開いた操作部（ヘッダー等）が手の届く位置に残り、再び折りたためるようにしている。
 */
function SubAgentResult({ content }: { content: string }) {
  const { compactThinking } = useWebShellCustomization();
  const documentMode = useTranscriptRenderMode() === 'document';
  return (
    <div
      className={
        compactThinking && !documentMode ? styles.scrollWindow : undefined
      }
    >
      <Markdown content={content} source="assistant" />
    </div>
  );
}

/**
 * Step timeline: the sub-tool list in execution order, always capped to
 * its own scrollable window — with the conclusion rendered above it (no
 * tabs), an uncapped list would grow the panel past a screen. While the
 * agent is still running the window follows the newest call; once it
 * completes it snaps back to the top for reading.
 *
 * 日本語
 * ステップのタイムライン: 実行順のサブツール一覧で、常に専用のスクロール窓に高さを制限する。
 * 結論がその上に描画される（タブは無い）ため、制限なしの一覧だとパネルが画面より長くなってしまう。
 * エージェント実行中は窓が最新の呼び出しに追従し、完了すると読みやすいよう先頭へ戻る。
 * 【補足】pinTail=true（実行中）で最下部へ、false（完了）で先頭へスクロールする。
 * itemCount を依存配列に入れているので、項目が増えるたびに再スクロールされる。
 */
function SubAgentTools({
  pinTail,
  itemCount,
  children,
}: {
  pinTail: boolean;
  itemCount: number;
  children: ReactNode;
}) {
  const windowRef = useRef<HTMLDivElement>(null);
  const documentMode = useTranscriptRenderMode() === 'document';

  useEffect(() => {
    const el = windowRef.current;
    if (!el) return;
    if (!documentMode) el.scrollTop = pinTail ? el.scrollHeight : 0;
  }, [documentMode, pinTail, itemCount]);

  return (
    <div
      ref={windowRef}
      className={
        documentMode ? styles.tools : `${styles.tools} ${styles.scrollWindow}`
      }
    >
      {children}
    </div>
  );
}

// 【補足】パネル本体。ヘッダーのクリックで本文の開閉を切り替える（document モードでは常に展開）。
export function SubAgentPanel({
  tool,
  approval,
  defaultExpanded,
  hideHeader,
  inline,
}: SubAgentPanelProps) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const isComplete = tool.status === 'completed' || tool.status === 'failed';
  const displayStatus = getAgentDisplayStatus(tool);
  const [expanded, setExpanded] = useState(defaultExpanded ?? false);

  const taskExec = isTaskExecution(tool.rawOutput) ? tool.rawOutput : null;

  // 【補足】ヘッダー用の集計値。経過時間は開始・終了時刻から計算し、取れなければ実行サマリーの
  // totalDurationMs を使う。トークン数は tokenCount（正の値）を優先し、無ければ出力トークン数。
  // 結果テキストは完了時だけ取り出す。
  const subToolCount =
    tool.subTools?.length || taskExec?.toolCalls?.length || 0;
  const description = getAgentDescription(tool);
  const agentType = getAgentType(tool);
  const elapsed =
    formatElapsed(tool.startTime, tool.endTime) ||
    formatDurationMs(taskExec?.executionSummary?.totalDurationMs);
  const tokenCount =
    taskExec?.tokenCount && taskExec.tokenCount > 0
      ? taskExec.tokenCount
      : taskExec?.executionSummary?.outputTokens;
  const tokens = tokenCount ? formatTokenCount(tokenCount) : '';
  const resultText = isComplete ? getAgentResultText(tool) : '';

  // 【補足】詳細な subTools があればそちらを使い、task_execution の簡易 toolCalls は使わない
  // （両方を出すと同じツールが二重に表示されるため）。
  const taskToolCalls = useMemo(() => {
    if (tool.subTools && tool.subTools.length > 0) return null;
    return taskExec?.toolCalls || null;
  }, [tool.subTools, taskExec]);

  const hasResult = !!(tool.subContent || resultText);
  const hasTools = !!(
    (tool.subTools && tool.subTools.length > 0) ||
    (taskToolCalls && taskToolCalls.length > 0)
  );
  // Captions only where they disambiguate: a completed agent showing both
  // its conclusion and the steps that produced it. A single section — or
  // the live steps+stream flow while running — reads on its own.
  //
  // 日本語
  // 見出し（キャプション）は区別が必要な場合だけ付ける: 完了したエージェントが、結論とそれを
  // 生み出したステップの両方を表示しているとき。セクションが 1 つだけの場合や、実行中の
  // 「ステップ + ライブストリーム」の流れは見出しが無くても読み取れる。
  const showSectionCaps = isComplete && hasResult && hasTools;

  // 【補足】下の JSX 内コメント（本文の構成についての説明）の訳:
  // Result/Tools のタブではなく、時系列に沿った 1 つの流れで見せる。
  // 完了時: 結論を先に出し、それを生み出したステップを専用のスクロール窓で続けることで、成果が見えたままになる。
  // 実行中: まだ結論は無い。ステップの窓は最新の呼び出しに固定され、その後ろにライブストリームが続く。
  // 【補足】ヘッダーの `{...(tool.agentPath ? { title: tool.agentPath } : {})}` は、agentPath が
  // あるときだけ title 属性（ホバー時のツールチップ）を付けるためのスプレッド構文。
  return (
    <div className={inline ? undefined : styles.panel}>
      {!hideHeader && (
        <div
          className={`${styles.header}${documentMode ? ` ${styles.documentHeader}` : ''}`}
          onClick={() => {
            if (!documentMode) setExpanded(!expanded);
          }}
        >
          <StatusIcon status={displayStatus} />
          <span
            className={chromeStyles.lineName}
            {...(tool.agentPath ? { title: tool.agentPath } : {})}
          >
            {localizeAgentTypeName(agentType, t)}:
          </span>
          {description && (
            <span className={styles.desc}>{truncateText(description, 50)}</span>
          )}
          {tool.backgroundResultPending && (
            <span className={styles.meta}>· {t('background.pending')}</span>
          )}
          {isComplete && subToolCount > 0 && (
            <span className={styles.meta}>
              · {t('subagent.toolsCount', { count: subToolCount })}
            </span>
          )}
          {elapsed && <span className={styles.meta}>· {elapsed}</span>}
          {tokens && <span className={styles.meta}>· {tokens}</span>}
          {!isComplete && (
            <span className={styles.toggle}>{expanded ? '▼' : '▶'}</span>
          )}
        </div>
      )}

      {(documentMode || expanded || hideHeader) && (
        <div className={styles.body}>
          {/* One chronological story instead of Result/Tools tabs.
              Completed: conclusion first, then the steps that produced it
              in their own scroll window, so the payoff stays in view.
              Running: no conclusion exists yet — the step window pins to
              the newest call and the live stream tails it. */}
          {isComplete && hasResult && (
            <div className={styles.content}>
              {showSectionCaps && (
                <div className={styles.sectionCap}>{t('subagent.result')}</div>
              )}
              <SubAgentResult content={tool.subContent || resultText} />
            </div>
          )}

          {showSectionCaps && (
            <div className={styles.sectionCap}>
              {t('subagent.tools', { count: subToolCount })}
            </div>
          )}
          {tool.subTools && tool.subTools.length > 0 && (
            <SubAgentTools
              pinTail={!isComplete}
              itemCount={tool.subTools.length}
            >
              {tool.subTools.map((sub) => (
                <div
                  key={sub.callId}
                  className={styles.step}
                  data-status={sub.status}
                >
                  <SubToolLine tool={sub} approval={approval} />
                </div>
              ))}
            </SubAgentTools>
          )}
          {taskToolCalls && taskToolCalls.length > 0 && (
            <SubAgentTools
              pinTail={!isComplete}
              itemCount={taskToolCalls.length}
            >
              {taskToolCalls.map((tc) => (
                <div
                  key={tc.callId}
                  className={styles.step}
                  data-status={tc.status}
                >
                  <TaskToolCallLine tc={tc} />
                </div>
              ))}
            </SubAgentTools>
          )}

          {!isComplete && tool.subContent && (
            <div className={styles.content}>
              <SubAgentStream text={tool.subContent} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

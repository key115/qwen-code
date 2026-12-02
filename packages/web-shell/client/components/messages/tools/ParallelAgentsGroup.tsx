import { useEffect, useRef, useState } from 'react';
import { ChevronRightIcon } from 'lucide-react';
import type { ACPToolCall, PermissionRequest } from '../../../adapters/types';
import { hasActiveAgents } from '../../../adapters/toolClassification';
import { useWebShellCustomization } from '../../../customization';
import { useI18n } from '../../../i18n';
import { useSubagentDetails } from '../../../subagentDetailsContext';
import { useTranscriptRenderMode } from '../../../transcriptRenderMode';
import { formatElapsed, formatLiveElapsed, truncateText } from './toolDisplay';
import {
  getTaskExecutionRecord,
  getAgentType,
  isDefaultAgentType,
  getAgentDescription,
  getSubagentDetailsUnavailableReason,
  getAgentCurrentToolHint,
  formatTokenCount,
  getAgentCancellationReason,
  getAgentDisplayStatus,
  isActiveToolStatus,
  localizeAgentTypeName,
  toolContainsCallId,
} from '../toolFormatting';
import { SubAgentPanel } from './SubAgentPanel';
import styles from './ParallelAgentsGroup.module.css';

// 【補足】このファイルの役割: 同時に（並列で）起動された複数のサブエージェントを 1 つのグループとして
// 表示する折りたたみ UI。サマリー行（「並列エージェント」+ 実行時間 + 失敗数 + 完了数/総数）と、
// 展開時のエージェント一覧（各行: 状態・種類・説明・現在のツール・所要時間・トークン数）を描画する。
// - 呼び出し元: components/MessageList.tsx（トランスクリプト上の並列エージェント項目。自動展開/折りたたみ
//   の制御 props をすべて渡す）、messages/ToolGroup.tsx（ツールグループ内。agents と pendingApproval のみ）。
// - 行クリック時: subagentDetailsContext が提供されていれば別パネルで詳細を開き、
//   無ければ行の下に SubAgentPanel をインライン展開する。
// - このファイルで最も複雑なのは「自動展開・自動折りたたみ」の状態機械（下の大きな useEffect）。
//   実行中は自動で開き、全員終わったら一定時間後にアニメーション付きで自動で閉じる。
//   ユーザーが手動で開閉したらそれ以降は自動制御しない。

// 【補足】props の意味:
// - agents: グループに属するエージェント（agent ツール呼び出し）の配列
// - autoManageExpansion: 自動展開/折りたたみを有効にするか（MessageList では対話モードかつ追いつき中でないとき）
// - automaticCollapseDelayMs: 全エージェント終了から自動折りたたみまでの待ち時間
// - deferAutomaticCollapse: true の間は自動折りたたみを保留（完了報告の文章がまだ届く見込みのとき等）
// - expandActiveWhenLive: 応答中の最新ターンのグループなら、実行中に自動展開する
// - onAutomaticExpansionChange: 自動展開状態に入った/抜けたことを親へ通知するコールバック
// - pendingApproval: 保留中の権限要求。グループ内のエージェントに関するものならグループを開いたままにする
interface ParallelAgentsGroupProps {
  agents: ACPToolCall[];
  autoManageExpansion?: boolean;
  automaticCollapseDelayMs?: number;
  deferAutomaticCollapse?: boolean;
  expandActiveWhenLive?: boolean;
  onAutomaticExpansionChange?: (expanded: boolean) => void;
  pendingApproval?: PermissionRequest | null;
}

// 【補足】既定の自動折りたたみ待ち時間（1.5 秒）と、折りたたみアニメーションの長さ（180ms）。
// `1_500` の `_` は数値リテラルの桁区切り（Java と同じ）。
const AUTO_COLLAPSE_DELAY_MS = 1_500;
const AUTO_COLLAPSE_ANIMATION_MS = 180;

// 【補足】OS の「視差効果を減らす（prefers-reduced-motion）」設定が有効ならアニメーション時間 0 を返す
// （アクセシビリティ対応）。SSR 等で window が無い環境でも落ちないよう typeof で確認している。
function automaticCollapseAnimationMs(): number {
  return typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ? 0
    : AUTO_COLLAPSE_ANIMATION_MS;
}

function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
}

// 【補足】エージェント 1 件の表示用統計を作る。
// - duration: 実行サマリーの totalDurationMs を優先し、無ければ開始/終了時刻（実行中なら now）から計算
// - tokens: tokenCount（正の値）→ 実行サマリーの outputTokens の順で採用し、整形する
// - cancellationReason: キャンセル理由（80 文字に切り詰め）
// rawOutput は unknown なので、ブラケット記法 `x['key']` と typeof で 1 つずつ型を確かめながら読む。
function getAgentStats(
  agent: ACPToolCall,
  now: number,
): {
  duration: string;
  tokens: string;
  cancellationReason: string;
} {
  const taskExec = getTaskExecutionRecord(agent.rawOutput);
  const stats = taskExec?.['executionSummary'] as
    | Record<string, unknown>
    | undefined;
  const elapsed =
    stats && typeof stats['totalDurationMs'] === 'number'
      ? formatDuration(stats['totalDurationMs'])
      : formatElapsed(
          agent.startTime,
          agent.endTime ?? (agent.status === 'in_progress' ? now : undefined),
        );
  const tokenCount =
    taskExec &&
    typeof taskExec['tokenCount'] === 'number' &&
    taskExec['tokenCount'] > 0
      ? (taskExec['tokenCount'] as number)
      : stats &&
          typeof stats['outputTokens'] === 'number' &&
          stats['outputTokens'] > 0
        ? (stats['outputTokens'] as number)
        : 0;
  return {
    duration: elapsed,
    tokens: tokenCount > 0 ? formatTokenCount(tokenCount) : '',
    cancellationReason: truncateText(getAgentCancellationReason(agent), 80),
  };
}

// 【補足】サマリー行の先頭に表示する SVG アイコン（装飾目的なので aria-hidden）。
function ToolGroupIcon() {
  return (
    <svg
      className={styles.summaryToolIcon}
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

export function ParallelAgentsGroup({
  agents,
  autoManageExpansion = false,
  automaticCollapseDelayMs = AUTO_COLLAPSE_DELAY_MS,
  deferAutomaticCollapse = false,
  expandActiveWhenLive = false,
  onAutomaticExpansionChange,
  pendingApproval,
}: ParallelAgentsGroupProps) {
  const { t } = useI18n();
  const transcriptRenderMode = useTranscriptRenderMode();
  const documentMode = transcriptRenderMode === 'document';
  const subagentDetails = useSubagentDetails();
  const { hostOwnsEditDiffPreview } = useWebShellCustomization();
  // 【補足】状態（state）と参照（ref）の役割:
  // - groupExpanded: グループが展開されているか
  // - automaticCollapseAnimating: 自動折りたたみのアニメーション中か（その間は閉じつつも描画を残す）
  // - expandedId: インライン展開中のエージェントの callId
  // - now / liveStartedAtRef: サマリー行の実行時間表示用（現在時刻とグループの実行開始時刻）
  // - expansionOwnerRef: 現在の展開状態を「誰が決めたか」。'automatic'（自動制御）/'manual'（ユーザー操作）/
  //   'none'（未決定）。'manual' になったら以降は自動展開・自動折りたたみをしない。
  // - xxxRef.current = xxx; の形の ref は「最新の props / state を常に保持する」ための定石。
  //   setTimeout のコールバックは作成時点の値をクロージャで掴むため、実行時に最新値を読むには ref が要る。
  const [groupExpanded, setGroupExpanded] = useState(false);
  const [automaticCollapseAnimating, setAutomaticCollapseAnimating] =
    useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const liveStartedAtRef = useRef(Date.now());
  const expansionOwnerRef = useRef<'none' | 'automatic' | 'manual'>('none');
  const groupExpandedRef = useRef(groupExpanded);
  groupExpandedRef.current = groupExpanded;
  const automaticExpansionChangeRef = useRef(onAutomaticExpansionChange);
  automaticExpansionChangeRef.current = onAutomaticExpansionChange;
  const autoCollapseTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  const autoCollapseAnimationTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);

  const hasActive = hasActiveAgents(agents);
  // 【補足】実行中エージェントの中で最も早い開始時刻（実行時間表示の起点）。reduce は Java Stream の
  // reduce と同様の畳み込み。`<number | undefined>` は累積値の型を明示するジェネリクス引数。
  const activeStartedAt = agents.reduce<number | undefined>(
    (earliest, agent) => {
      if (
        !isActiveToolStatus(agent.status) ||
        typeof agent.startTime !== 'number'
      ) {
        return earliest;
      }
      return earliest === undefined
        ? agent.startTime
        : Math.min(earliest, agent.startTime);
    },
    undefined,
  );
  // 【補足】保留中の権限要求が、このグループ内のどのエージェント（またはそのサブツール）に属するか。
  // 該当があれば承認 UI を見せるためにグループを開いたままにする。
  // `!` は非 null アサーション（ここでは直前の `?.toolCallId` チェックで非 null が保証済み）。
  const approvalAgent = pendingApproval?.toolCallId
    ? agents.find((agent) =>
        toolContainsCallId(agent, pendingApproval.toolCallId!),
      )
    : undefined;
  const hasApprovalAgent = !!approvalAgent;
  const approvalAgentRef = useRef(approvalAgent);
  approvalAgentRef.current = approvalAgent;
  const deferAutomaticCollapseRef = useRef(deferAutomaticCollapse);
  deferAutomaticCollapseRef.current = deferAutomaticCollapse;
  const autoManageExpansionRef = useRef(autoManageExpansion);
  autoManageExpansionRef.current = autoManageExpansion;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const summaryRef = useRef<HTMLButtonElement | null>(null);

  // 【補足】was〜Ref / previous〜Ref は「前回 effect 実行時の値」。今回の値と比べて変化
  // （false→true の立ち上がり等）を検出するのに使う。effect の末尾で今回の値を保存する。
  const wasActiveRef = useRef(false);
  const wasAutoManageExpansionRef = useRef(autoManageExpansion);
  const wasExpandActiveWhenLiveRef = useRef(expandActiveWhenLive);
  const previousAutomaticCollapseDelayRef = useRef(automaticCollapseDelayMs);
  const wasDeferringAutomaticCollapseRef = useRef(deferAutomaticCollapse);
  // 【補足】自動展開・自動折りたたみの状態機械。処理の流れ:
  // 1. 実行中に切り替わった瞬間（false→true）に実行時間の起点を固定する
  // 2. 実行中・自動制御無効・保留中・待ち時間変更のときは、予約済みの折りたたみタイマーを取り消す
  //    （アニメーション中に取り消した場合は展開状態に戻す）
  // 3. 承認待ちのエージェントが現れたら、自動展開の所有権を手放す（承認 UI が表示を引き継ぐ）
  // 4. 自動制御が有効で手動操作されていない場合:
  //    - 実行中になった（または expandActiveWhenLive が新たに有効になった）→ 自動展開
  //    - 全エージェントが終了した → 待ち時間後に attemptCollapse で折りたたみ、アニメーション後に完了通知
  // 5. 今回の値を was〜Ref に保存し、次回の変化検出に備える
  useEffect(() => {
    const wasActive = wasActiveRef.current;
    const wasAutoManaging = wasAutoManageExpansionRef.current;
    const wasExpandActiveWhenLive = wasExpandActiveWhenLiveRef.current;
    const collapseDelayChanged =
      previousAutomaticCollapseDelayRef.current !== automaticCollapseDelayMs;
    const wasDeferringAutomaticCollapse =
      wasDeferringAutomaticCollapseRef.current;
    // Latch the anchor on the false->true edge: re-anchoring while agents
    // finish would rewind the header clock to a later start time.
    // 起点（アンカー）は false→true に変わった瞬間に固定する。エージェントが終わるたびに
    // 起点を取り直すと、ヘッダーの時計がより遅い開始時刻まで巻き戻ってしまうため。
    if (hasActive && !wasActive) {
      liveStartedAtRef.current = activeStartedAt ?? Date.now();
      setNow(Date.now());
    }

    if (
      hasActive ||
      !autoManageExpansion ||
      deferAutomaticCollapse ||
      collapseDelayChanged
    ) {
      clearTimeout(autoCollapseTimerRef.current);
      autoCollapseTimerRef.current = undefined;
    }
    if (hasActive || !autoManageExpansion || deferAutomaticCollapse) {
      clearTimeout(autoCollapseAnimationTimerRef.current);
      autoCollapseAnimationTimerRef.current = undefined;
      if (
        automaticCollapseAnimating &&
        expansionOwnerRef.current === 'automatic'
      ) {
        setAutomaticCollapseAnimating(false);
        setGroupExpanded(true);
      }
    }
    if (
      hasApprovalAgent &&
      automaticCollapseAnimating &&
      expansionOwnerRef.current === 'automatic'
    ) {
      // The approval takes over visibility and releases automatic expansion;
      // resolving it later removes the panel outright because there is no
      // automatic expansion left to animate out.
      //
      // 日本語
      // 承認が表示の責任を引き継ぎ、自動展開を解除する。後で承認が解決されたときは、
      // アニメーションで退場させるべき自動展開がもう残っていないため、パネルはそのまま取り除かれる。
      clearTimeout(autoCollapseAnimationTimerRef.current);
      autoCollapseAnimationTimerRef.current = undefined;
      expansionOwnerRef.current = 'none';
      setAutomaticCollapseAnimating(false);
      automaticExpansionChangeRef.current?.(false);
    }
    if (autoManageExpansion && expansionOwnerRef.current !== 'manual') {
      if (
        hasActive &&
        (!wasActive ||
          (expandActiveWhenLive &&
            (!wasAutoManaging || !wasExpandActiveWhenLive)))
      ) {
        expansionOwnerRef.current = 'automatic';
        setGroupExpanded(true);
        automaticExpansionChangeRef.current?.(true);
      } else if (
        !hasActive &&
        !automaticCollapseAnimating &&
        !deferAutomaticCollapse &&
        (wasActive ||
          !wasAutoManaging ||
          wasDeferringAutomaticCollapse ||
          collapseDelayChanged) &&
        expansionOwnerRef.current === 'automatic'
      ) {
        autoCollapseTimerRef.current = setTimeout(function attemptCollapse() {
          // The timer can fire between the parent's commit and the effect
          // that clears it; only the render-time refs reflect the new props.
          //
          // 日本語
          // タイマーは、親のコミット（新しい props の反映）と、それを取り消す effect の実行との
          // 間に発火しうる。新しい props を反映しているのは描画時に更新される ref だけなので、ref で確認する。
          if (
            deferAutomaticCollapseRef.current ||
            !autoManageExpansionRef.current
          ) {
            return;
          }
          if (
            !wasActiveRef.current &&
            expansionOwnerRef.current === 'automatic'
          ) {
            if (!groupExpandedRef.current) {
              // The user collapsed while auto-management was suspended
              // (which intentionally does not latch 'manual'): finalize
              // ownership without playing the exit sequence against an
              // already-collapsed panel.
              //
              // 日本語
              // 自動制御が一時停止している間にユーザーが折りたたんだ（このときは意図的に 'manual' に
              // しない）。既に閉じているパネルに対して退場アニメーションを再生せず、所有権の解除だけ行う。
              expansionOwnerRef.current = 'none';
              automaticExpansionChangeRef.current?.(false);
              return;
            }
            if (approvalAgentRef.current) {
              // The approval keeps the group visible; retry later so its
              // resolution still gets the normal delayed exit animation.
              //
              // 日本語
              // 承認待ちの間はグループを表示し続ける。後で再試行することで、承認が解決された後も
              // 通常の遅延付き退場アニメーションが行われるようにする。
              // 【補足】名前付き関数式 attemptCollapse を自分自身で再スケジュールしている。
              autoCollapseTimerRef.current = setTimeout(
                attemptCollapse,
                automaticCollapseDelayMs,
              );
              return;
            }
            const focusedElement = document.activeElement;
            if (
              wrapRef.current &&
              focusedElement instanceof HTMLElement &&
              wrapRef.current.contains(focusedElement)
            ) {
              // The exit neutralizes every focusable element in the group;
              // hand focus to the summary so it is not silently lost.
              //
              // 日本語
              // 退場時にはグループ内のフォーカス可能な要素がすべて無効化される（inert 属性）。
              // フォーカスが黙って失われないよう、サマリーボタンへフォーカスを移す。
              summaryRef.current?.focus();
            }
            setGroupExpanded(false);
            const animationMs = automaticCollapseAnimationMs();
            if (animationMs === 0) {
              expansionOwnerRef.current = 'none';
              automaticExpansionChangeRef.current?.(false);
              return;
            }
            setAutomaticCollapseAnimating(true);
            autoCollapseAnimationTimerRef.current = setTimeout(() => {
              autoCollapseAnimationTimerRef.current = undefined;
              // Same commit-vs-flush race as above: the deferral effect's
              // rescue only fires while the animation is still pending, so
              // finalizing on stale state would make it unrecoverable.
              //
              // 日本語
              // 上と同じ「コミットと effect 実行の間」の競合への対策。保留用 effect による救済
              // （展開状態への復帰）はアニメーションがまだ保留中の間しか働かないため、古い状態のまま
              // 確定させると元に戻せなくなる。
              if (
                deferAutomaticCollapseRef.current ||
                !autoManageExpansionRef.current
              ) {
                return;
              }
              if (
                !wasActiveRef.current &&
                expansionOwnerRef.current === 'automatic'
              ) {
                expansionOwnerRef.current = 'none';
                setAutomaticCollapseAnimating(false);
                automaticExpansionChangeRef.current?.(false);
              }
            }, animationMs);
          }
        }, automaticCollapseDelayMs);
      }
    }
    wasActiveRef.current = hasActive;
    wasAutoManageExpansionRef.current = autoManageExpansion;
    wasExpandActiveWhenLiveRef.current = expandActiveWhenLive;
    previousAutomaticCollapseDelayRef.current = automaticCollapseDelayMs;
    wasDeferringAutomaticCollapseRef.current = deferAutomaticCollapse;
  }, [
    activeStartedAt,
    automaticCollapseAnimating,
    autoManageExpansion,
    automaticCollapseDelayMs,
    deferAutomaticCollapse,
    expandActiveWhenLive,
    hasApprovalAgent,
    hasActive,
  ]);

  // 【補足】マウント時/アンマウント時の処理（依存配列 [] なので 1 回だけ）。
  // マウント時に自動展開中なら親へ通知し、アンマウント時はタイマーを全て解除し、
  // 自動展開中だった場合は「自動展開終了」を親へ通知して親側の状態が残らないようにする。
  useEffect(() => {
    if (expansionOwnerRef.current === 'automatic') {
      automaticExpansionChangeRef.current?.(true);
    }
    return () => {
      clearTimeout(autoCollapseTimerRef.current);
      clearTimeout(autoCollapseAnimationTimerRef.current);
      if (expansionOwnerRef.current === 'automatic') {
        automaticExpansionChangeRef.current?.(false);
      }
    };
  }, []);

  // 【補足】実行中のエージェントがある間だけ 1 秒ごとに now を更新して、実行時間表示を進める。
  useEffect(() => {
    if (!hasActive) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActive]);
  const runningDuration = hasActive
    ? formatLiveElapsed(now - liveStartedAtRef.current)
    : '';

  const doneCount = agents.filter(
    (a) => a.status === 'completed' || a.status === 'failed',
  ).length;
  const failedCount = agents.filter(
    (a) => getAgentDisplayStatus(a) === 'failed',
  ).length;
  const total = agents.length;

  // 【補足】showGroup: 論理的に「開いている」か（document モード・展開中・承認待ちあり）。
  // renderGroup: DOM に描画するか（閉じるアニメーション中も描画を残す）。
  // automaticCollapseClosing: 自動で閉じるアニメーション中（このときは操作不可・支援技術から隠す）。
  const showGroup = documentMode || groupExpanded || !!approvalAgent;
  const renderGroup = showGroup || automaticCollapseAnimating;
  const automaticCollapseClosing =
    automaticCollapseAnimating && !hasApprovalAgent;

  // 【補足】サマリーボタンのクリックはユーザーによる手動操作なので、予約中の自動折りたたみを取り消し、
  // 自動制御中なら所有権を 'manual' にして以後の自動開閉を止める。
  // 【補足】下の JSX 内コメント（失敗数の表示位置について）の訳:
  // 完了数カウンターより前に置くことで、狭いレイアウトで summaryText の末尾が切り詰められても失敗数が残る。
  // 【補足】グループ本体の ref コールバックで inert 属性を付け外しし、閉じるアニメーション中は
  // 中の要素にフォーカス・クリックできないようにしている（inert は React の props として扱いにくいため DOM を直接操作）。
  // 【補足】各行は、承認待ちまたは document モードなら操作不可の div、それ以外はボタンとして描画する。
  return (
    <div className={styles.wrap} ref={wrapRef}>
      <button
        type="button"
        disabled={documentMode}
        tabIndex={documentMode ? -1 : undefined}
        ref={summaryRef}
        className={styles.summary}
        onClick={() => {
          if (documentMode) return;
          if (automaticCollapseClosing) return;
          clearTimeout(autoCollapseTimerRef.current);
          autoCollapseTimerRef.current = undefined;
          clearTimeout(autoCollapseAnimationTimerRef.current);
          autoCollapseAnimationTimerRef.current = undefined;
          if (expansionOwnerRef.current === 'automatic') {
            automaticExpansionChangeRef.current?.(false);
          }
          if (autoManageExpansion) {
            expansionOwnerRef.current = 'manual';
          }
          setAutomaticCollapseAnimating(false);
          setGroupExpanded((value) => !value);
        }}
        aria-disabled={automaticCollapseClosing || undefined}
        aria-expanded={documentMode ? undefined : showGroup}
        title={
          documentMode
            ? undefined
            : showGroup
              ? t('tool.collapseHint')
              : t('tool.expand')
        }
      >
        <span className={styles.summaryIcon} aria-hidden="true">
          <ToolGroupIcon />
        </span>
        <span
          className={
            hasActive
              ? `${styles.summaryText} ${styles.summaryTextActive}`
              : styles.summaryText
          }
        >
          {t('parallelAgents.title')}
          {runningDuration && <> {runningDuration}</>}
          {/* Ahead of the done counter so it survives the summaryText
              tail truncation in narrow layouts. */}
          {failedCount > 0 && (
            <>
              <span className={styles.summaryDot}>·</span>
              {t('parallelAgents.failed', { count: failedCount })}
            </>
          )}
          <span className={styles.summaryDot}>·</span>
          {t('parallelAgents.done', { done: doneCount, total })}
        </span>
        <span
          className={showGroup ? styles.chevronDown : styles.chevronRight}
          aria-hidden="true"
        />
      </button>
      {renderGroup && (
        <div
          ref={(element) => {
            element?.toggleAttribute('inert', automaticCollapseClosing);
          }}
          className={`${styles.groupViewport} ${
            automaticCollapseClosing ? styles.groupViewportClosing : ''
          }`}
          data-agent-collapse-exit={
            automaticCollapseClosing ? 'true' : undefined
          }
          aria-hidden={automaticCollapseClosing || undefined}
        >
          <div className={styles.groupViewportInner}>
            <div className={styles.group}>
              <div className={styles.list}>
                {agents.map((agent) => {
                  const agentType = getAgentType(agent);
                  const desc = getAgentDescription(agent);
                  const unavailableReason =
                    getSubagentDetailsUnavailableReason(agent);
                  const toolHint = getAgentCurrentToolHint(agent, t);
                  const stats = getAgentStats(agent, now);
                  const activity = toolHint || stats.cancellationReason;
                  const status = getAgentDisplayStatus(agent);
                  const rowStatus =
                    status === 'failed'
                      ? 'failed'
                      : isActiveToolStatus(agent.status)
                        ? 'active'
                        : 'completed';
                  const rowStatusLabel =
                    rowStatus === 'active'
                      ? t('subagent.running')
                      : rowStatus === 'failed'
                        ? t('subagent.failed')
                        : t('subagent.completed');
                  const isExpanded =
                    documentMode || expandedId === agent.callId;
                  // While the agent's own launch approval is unanswered there
                  // is nothing to show yet — keep the row compact and
                  // non-interactive, mirroring ToolLine's pending guard.
                  //
                  // 日本語
                  // エージェント自身の起動承認に回答がない間は、まだ表示するものが無い。
                  // ToolLine の保留中ガードに合わせ、行をコンパクトかつ操作不可のままにする。
                  const approvalPending =
                    pendingApproval?.toolCallId === agent.callId;
                  const statusLabel = approvalPending
                    ? t('subagent.pending')
                    : rowStatusLabel;
                  const localizedAgentType = localizeAgentTypeName(
                    agentType,
                    t,
                  );
                  const showAgentType =
                    !!desc && !isDefaultAgentType(agentType);
                  const rowContent = (
                    <>
                      <span
                        className={styles.rowStatus}
                        // role="img" makes the span nameable; aria-label on a
                        // bare <span> (generic role) is not exposed to
                        // assistive tech (see ChatPane's workspace tag).
                        // （訳）role="img" によって span に名前を付けられるようにする。素の <span>
                        // （generic ロール）に付けた aria-label は支援技術に公開されない（ChatPane のワークスペースタグを参照）。
                        role="img"
                        aria-label={statusLabel}
                        title={statusLabel}
                      >
                        {rowStatus === 'active'
                          ? '●'
                          : rowStatus === 'failed'
                            ? '×'
                            : '✓'}
                      </span>
                      <span className={styles.rowText}>
                        {showAgentType && (
                          <span className={styles.rowType}>
                            {truncateText(localizedAgentType, 50)}:
                          </span>
                        )}
                        <span className={styles.rowTask}>
                          {truncateText(desc || localizedAgentType, 50)}
                        </span>
                        {agent.backgroundResultPending && (
                          <span className={styles.rowActivity}>
                            · {t('background.pending')}
                          </span>
                        )}
                        {activity && (
                          <span className={styles.rowActivity}>
                            ({activity})
                          </span>
                        )}
                      </span>
                      {(stats.duration || stats.tokens) && (
                        <span className={styles.rowStats}>
                          {stats.duration && <span>{stats.duration}</span>}
                          {stats.duration && stats.tokens && (
                            <span aria-hidden="true"> · </span>
                          )}
                          {stats.tokens && <span>{stats.tokens}</span>}
                        </span>
                      )}
                    </>
                  );
                  return (
                    <div
                      key={agent.callId}
                      data-transcript-tool-call-id={agent.callId}
                    >
                      {approvalPending || documentMode ? (
                        <div
                          className={styles.row}
                          data-agent-status={rowStatus}
                          data-detail-mode={documentMode ? 'inline' : undefined}
                          aria-disabled={approvalPending || undefined}
                        >
                          {rowContent}
                        </div>
                      ) : (
                        <button
                          type="button"
                          className={
                            rowStatus === 'active'
                              ? `${styles.row} ${styles.rowActive}`
                              : styles.row
                          }
                          data-agent-status={rowStatus}
                          data-detail-mode={
                            subagentDetails ? 'panel' : 'inline'
                          }
                          aria-disabled={!!unavailableReason || undefined}
                          aria-expanded={
                            subagentDetails ? undefined : isExpanded
                          }
                          title={
                            unavailableReason
                              ? t(unavailableReason)
                              : subagentDetails
                                ? t('planExecution.openDetails')
                                : t('subagent.toggleStream')
                          }
                          onClick={() => {
                            if (unavailableReason) return;
                            if (subagentDetails) subagentDetails.onOpen(agent);
                            else
                              setExpandedId(isExpanded ? null : agent.callId);
                          }}
                        >
                          {rowContent}
                          <ChevronRightIcon
                            className={styles.rowAction}
                            aria-hidden="true"
                          />
                        </button>
                      )}
                      {!approvalPending &&
                        (!subagentDetails || documentMode) &&
                        isExpanded && (
                          <div className={styles.detail}>
                            <SubAgentPanel
                              tool={agent}
                              approval={
                                hostOwnsEditDiffPreview &&
                                approvalAgent?.callId === agent.callId
                                  ? pendingApproval
                                  : undefined
                              }
                              hideHeader
                              defaultExpanded={documentMode}
                            />
                          </div>
                        )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

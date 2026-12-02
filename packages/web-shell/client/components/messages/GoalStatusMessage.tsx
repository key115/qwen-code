// 【補足】このファイルの役割: 自律実行の「目標（goal）」の状態変化（設定・達成・失敗・一時停止など）を
// トランスクリプト中のカードとして表示するコンポーネントと、その状態データの直列化/解析処理。
// 主な呼び出し元: ./SystemMessage.tsx（variant === 'info' のシステムメッセージについて、
// source === 'goal' なら構造化データ data を、それ以外なら文字列 content を parseGoalStatusMessage で解析し、
// 解析できたら本カードで描画する）。goal イベントの生成は ../../daemon/session/DaemonSessionProvider.tsx の
// createGoalStatusUiEvent()（source: 'goal', data: status）。画面上部の常時表示は ../GoalStatusStrip.tsx 側。
import { useState } from 'react';
import { useI18n } from '../../i18n';
import { formatRuntime } from '../../utils/formatRuntime';
import { createSentinelSerializer } from '../../utils/sentinelMessage';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import styles from './GoalStatusMessage.module.css';

// 【補足】文字列メッセージ内に埋め込まれた目標ステータスを識別するための目印（sentinel）接頭辞。
// 形式は "web-shell:goal-status:v1:" + JSON。末尾の v1 はフォーマットのバージョン。
export const GOAL_STATUS_SENTINEL_PREFIX = 'web-shell:goal-status:v1:';

// 【補足】目標の状態種別を表す文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
// set=設定、achieved=達成、cleared=解除、failed=失敗、aborted=中断、blocked=進行不能、
// usage_limited=利用上限到達、paused=一時停止、checking=達成判定中。
export type GoalStatusKind =
  | 'set'
  | 'achieved'
  | 'cleared'
  | 'failed'
  | 'aborted'
  | 'blocked'
  | 'usage_limited'
  | 'paused'
  | 'checking';

// 【補足】カード 1 枚分のデータ。condition=目標文、iterations=経過ターン数、durationMs=経過時間（ミリ秒）、
// setAt=設定時刻（エポックミリ秒と推測）、lastReason=直近の判定理由（判定役 LLM のコメント等）。
// `?:` はオプショナル（省略可）プロパティで、Java の nullable フィールドに近い。
export interface SerializedGoalStatusMessage {
  kind: GoalStatusKind;
  condition: string;
  iterations?: number;
  durationMs?: number;
  setAt?: number;
  lastReason?: string;
}

// 【補足】../../utils/sentinelMessage.ts の汎用ヘルパーで「接頭辞＋JSON」の直列化/解析関数の組を作る。
// 分割代入でプロパティ名を別名にして受け取っている（`serialize: serializeGoalStatusMessage` は
// 「serialize プロパティを serializeGoalStatusMessage という変数に入れる」の意味）。
// parse は接頭辞が無い・JSON が壊れている場合 null を返す。
const {
  serialize: serializeGoalStatusMessage,
  parse: parseRawGoalStatusMessage,
} = createSentinelSerializer<SerializedGoalStatusMessage>(
  GOAL_STATUS_SENTINEL_PREFIX,
);

// 【補足】外部から来たデータの kind を検証するための許可リスト（不明な kind はカード化しない）。
const VALID_GOAL_KINDS = new Set<string>([
  'set',
  'achieved',
  'cleared',
  'failed',
  'aborted',
  'blocked',
  'usage_limited',
  // A paused goal is not running. Dropping it here left the footer and
  // the active-goal derivation falling through to the previous `set`
  // card, so the UI kept claiming autonomous work was under way.
  // 一時停止中の目標は実行されていない。以前はここで paused を落としていたため、
  // フッターと「現在アクティブな目標」の導出が 1 つ前の `set` カードにフォールバックしてしまい、
  // UI が自律作業が進行中だと表示し続けていた。
  'paused',
  'checking',
]);

// 【補足】文字列（sentinel 付き JSON）とオブジェクト（daemon イベントの data）の両方を受け付け、
// 正規化済みの SerializedGoalStatusMessage か null を返す。`unknown` は Java の Object に近い
// 「何でも入るが、型を確かめるまで使えない」型。
function parseGoalStatusMessage(
  content: unknown,
): SerializedGoalStatusMessage | null {
  const parsed =
    typeof content === 'string' ? parseRawGoalStatusMessage(content) : content;
  return normalizeGoalStatus(parsed);
}

export { serializeGoalStatusMessage, parseGoalStatusMessage };

// 【補足】信頼できない入力を検証して必要なフィールドだけを取り出す。kind と condition が不正なら null。
// 数値は有限数のみ採用し、存在するフィールドだけをスプレッド `...(cond ? { x } : {})` で条件付きに追加する
// （undefined のキーを作らないため。JSON 化や比較の結果を安定させる意図と推測）。
function normalizeGoalStatus(
  value: unknown,
): SerializedGoalStatusMessage | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const condition = record.condition;
  if (typeof kind !== 'string' || !VALID_GOAL_KINDS.has(kind)) return null;
  if (typeof condition !== 'string') return null;
  const iterations = getNumber(record.iterations);
  const durationMs = getNumber(record.durationMs);
  const setAt = getNumber(record.setAt);
  const lastReason =
    typeof record.lastReason === 'string' ? record.lastReason : undefined;
  return {
    kind: kind as GoalStatusKind,
    condition,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(setAt !== undefined ? { setAt } : {}),
    ...(lastReason !== undefined ? { lastReason } : {}),
  };
}

function getNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

// 【補足】ターン数の単数/複数形を i18n キーで切り替える。`ReturnType<typeof useI18n>['t']` は
// 「useI18n() の戻り値の t プロパティの型」を型レベルで取り出す TypeScript の書き方。
function pluralTurns(n: number, t: ReturnType<typeof useI18n>['t']): string {
  return t(n === 1 ? 'goal.turn' : 'goal.turns', { count: n });
}

// 【補足】状態種別ごとにカード見出しの文言と色クラス（成功=success、警告=warning 等）を決める。
// switch がユニオン型の全ケースを網羅しているので、TypeScript は戻り値が必ずあると判断できる。
// checking の場合は「判定 · ターン N · 未達成」のように経過ターンを見出しに含める。
function getTitle(
  status: SerializedGoalStatusMessage,
  t: ReturnType<typeof useI18n>['t'],
): {
  title: string;
  colorClass: string;
} {
  switch (status.kind) {
    case 'checking':
      return {
        title: `${t('goal.check')}${
          status.iterations && status.iterations > 0
            ? ` · ${t('goal.turnLabel', { count: status.iterations })}`
            : ''
        } · ${t('goal.notYetMet')}`,
        colorClass: styles.muted,
      };
    case 'set':
      return {
        title: t('goal.set'),
        colorClass: styles.accent,
      };
    case 'achieved':
      return {
        title: t('goal.achieved'),
        colorClass: styles.success,
      };
    case 'cleared':
      return {
        title: t('goal.cleared'),
        colorClass: styles.muted,
      };
    case 'failed':
      return {
        title: t('goal.failed'),
        colorClass: styles.error,
      };
    case 'aborted':
      return {
        title: t('goal.aborted'),
        colorClass: styles.warning,
      };
    case 'blocked':
      return {
        title: t('goal.blocked'),
        colorClass: styles.warning,
      };
    case 'usage_limited':
      return {
        title: t('goal.usageLimited'),
        colorClass: styles.warning,
      };
    case 'paused':
      return {
        title: t('goal.paused'),
        colorClass: styles.warning,
      };
  }
}

export function GoalStatusMessage({
  status,
}: {
  status: SerializedGoalStatusMessage;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  // 【補足】見出し横のサブタイトル（ターン数・経過時間）。checking は見出し側にターン数があるので付けない。
  const title = getTitle(status, t);
  const stats: string[] = [];
  if (status.kind !== 'checking') {
    if (status.iterations && status.iterations > 0) {
      stats.push(pluralTurns(status.iterations, t));
    }
    if (typeof status.durationMs === 'number') {
      stats.push(formatRuntime(status.durationMs));
    }
  }
  const subtitle = stats.length > 0 ? ` · ${stats.join(' · ')}` : '';
  // 【補足】判定理由を表示する種別の場合だけ lastReason を表示する。`?.trim()` は lastReason が無ければ
  // undefined、空白だけなら '' になり、どちらも falsy なので非表示になる。値が truthy ならその文字列が
  // そのまま表示内容として使われる（&& は真偽値ではなく最後に評価した値を返す）。
  const showReason =
    (status.kind === 'checking' ||
      status.kind === 'achieved' ||
      status.kind === 'failed' ||
      status.kind === 'aborted' ||
      status.kind === 'blocked' ||
      status.kind === 'usage_limited' ||
      status.kind === 'paused') &&
    status.lastReason?.trim();
  const reasonLabel =
    status.kind === 'checking' ? t('goal.judge') : t('goal.lastCheck');

  // 【補足】Collapsible（../ui/collapsible の Radix ベース部品）で、目標文の 1 行プレビューと
  // 「詳細を展開/折りたたむ」トグルを提供する。展開時は全文と判定理由を表示する。
  return (
    <div className={styles.message}>
      <div className={styles.body}>
        <div className={`${styles.title} ${title.colorClass}`}>
          {title.title}
          {subtitle && <span className={styles.muted}>{subtitle}</span>}
        </div>
        <Collapsible open={expanded} onOpenChange={setExpanded}>
          <div className={styles.row}>
            <span className={styles.label}>{t('goal.label')}:</span>
            <span className={styles.preview}>{status.condition}</span>
            <CollapsibleTrigger className={styles.toggle}>
              {t(expanded ? 'goal.collapseDetails' : 'goal.expandDetails')}
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent className={styles.details}>
            <div>{status.condition}</div>
            {showReason && (
              <div className={styles.muted}>
                {reasonLabel}: {showReason}
              </div>
            )}
          </CollapsibleContent>
        </Collapsible>
      </div>
    </div>
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄（composer）の下に、セッション全体の利用状況を 1 行で表示する
// コンポーネント（例: 「12 turns · 45 tok/s · 120K tokens · 80% cache hit」）。
// - 統計は loadStats()（デーモンのセッション統計 API）から取得し、artifacts/tokenUsageTotals.ts の
//   summarizeSessionUsage() でトークン使用量パネルと同じ定義に集計する。
// - 取得は「レスポンス後などの refreshSignal 変化」「実行中の 5 秒ポーリング」「タブ再表示」で起動し、
//   1 秒以内の連続要求は 1 回にまとめる（スロットリング）。
// - クリックするとトークン使用量/診断パネル（onOpen）を開く。
// 呼び出し元: packages/web-shell/client/App.tsx と components/managed/ManagedSessionsPage.tsx。
import { useCallback, useEffect, useRef, useState } from 'react';
import { DatabaseIcon, GaugeIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  formatCompact,
  outputSpeed,
  summarizeSessionUsage,
  type SessionUsageStatsSnapshot,
} from './artifacts/tokenUsageTotals';
import styles from './ComposerUsageStats.module.css';

/** Refreshes started closer together than this collapse into one. （この間隔より近接して開始された更新は 1 回にまとめる。） */
const MIN_REFRESH_GAP_MS = 1_000;
/** Catches subagent and side requests while the session is working. （セッション作業中に、サブエージェントやサイド要求によるトークン消費も拾うためのポーリング間隔。） */
const RUNNING_POLL_MS = 5_000;

interface ComposerUsageStatsProps {
  sessionId?: string;
  /** Reads session statistics without raising a user-facing notice. （ユーザー向けの通知を出さずにセッション統計を読み取る関数。signal で中断可能。） */
  loadStats?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<SessionUsageStatsSnapshot>;
  /**
   * Changes whenever the session may hold new usage, such as the context
   * token count after a model response.
   *
   * 日本語
   * セッションに新しい使用量が記録された可能性があるたびに変化する値（例: モデル応答後の
   * コンテキストトークン数）。値の中身ではなく「変わったこと」だけを再取得のきっかけに使う。
   */
  refreshSignal?: unknown;
  /** The session is working; usage is read on a slow poll meanwhile. （セッションが作業中。その間は低頻度のポーリングで使用量を読む。） */
  running: boolean;
  /** Opens the full token usage or diagnostics statistics panel. （トークン使用量の詳細パネル、または診断統計パネルを開く。） */
  onOpen?: () => void;
}

/**
 * Integer percent while rounding stays below 100, else the fewest decimals
 * that do; only a full hit reads 100.
 *
 * 日本語
 * キャッシュヒット率を文字列にする。四捨五入しても 100 未満に収まる間は整数パーセント、
 * そうでなければ 100 未満に収まる最小の小数桁数で表す。100 と表示するのは完全ヒット時だけ。
 * 【補足】例: 99.96% は整数だと "100" になってしまうので "99.96" と表示する。
 * 入力トークンが 0 以下なら率を定義できないので undefined を返す。
 */
export function formatCacheHitPercent(
  cached: number,
  input: number,
): string | undefined {
  if (input <= 0) return undefined;
  if (cached >= input) return '100';
  const percent = (Math.max(0, cached) / input) * 100;
  for (let digits = 0; digits <= 3; digits += 1) {
    const text = percent.toFixed(digits);
    if (Number(text) < 100) return text;
  }
  return '99.999';
}

/** Whole numbers from 10 tok/s up, one decimal below. （出力速度の表示: 10 tok/s 以上は整数、それ未満は小数 1 桁。） */
export function formatSpeed(speed: number): string {
  const rounded = speed.toFixed(1);
  return Number(rounded) >= 10 ? String(Math.round(speed)) : rounded;
}

/**
 * Session-wide reading under the composer: turns and output speed, then
 * total tokens and cache hit. It reads the same stats as the token usage
 * panel, with the same definitions.
 *
 * 日本語
 * 入力欄の下に表示するセッション全体の計測値: ターン数と出力速度、続いて合計トークン数と
 * キャッシュヒット率。トークン使用量パネルと同じ統計を、同じ定義で読む。
 */
export function ComposerUsageStats({
  sessionId,
  loadStats,
  refreshSignal,
  running,
  onOpen,
}: ComposerUsageStatsProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<SessionUsageStatsSnapshot | null>(null);
  // 【補足】refresh は useCallback([]) で一度だけ生成される安定した関数なので、最新の
  // sessionId / loadStats は ref 経由で読む（クロージャが古い値を掴むのを防ぐ React の定石）。
  // - inFlightRef: 実行中リクエストの識別子（Symbol）。古い応答を捨てる判定に使う。
  // - abortRef: 実行中リクエストの AbortController。セッション切替時に中断する。
  // - pendingRef: 実行中に追加の更新要求が来たか。完了後に 1 回だけ再実行する。
  // - lastStartRef / timerRef: 最小間隔（MIN_REFRESH_GAP_MS）制御用の開始時刻と遅延タイマー。
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const loadStatsRef = useRef(loadStats);
  loadStatsRef.current = loadStats;
  const inFlightRef = useRef<symbol | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const pendingRef = useRef(false);
  const lastStartRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);

  // 【補足】統計の再取得。処理の流れ:
  // 1. セッション ID / 取得関数が無い、またはタブが非表示なら何もしない。
  // 2. 取得中なら pending を立てて終了（完了後に再実行される）。
  // 3. 前回開始から 1 秒未満なら、残り時間後に 1 回だけ再実行するタイマーを張って終了。
  // 4. それ以外は新しいリクエストを開始し、応答が「中断されていない・最新・同じセッション」の場合だけ反映。
  const refresh = useCallback(() => {
    const id = sessionIdRef.current;
    const load = loadStatsRef.current;
    if (!id || !load) return;
    // A hidden page reads nothing; becoming visible reads once.
    // 非表示のページでは何も読まない。表示状態に戻った時に 1 回だけ読む（visibilitychange で再実行）。
    if (document.visibilityState !== 'visible') return;
    if (inFlightRef.current) {
      pendingRef.current = true;
      return;
    }
    const wait = lastStartRef.current + MIN_REFRESH_GAP_MS - Date.now();
    if (wait > 0) {
      if (timerRef.current === undefined) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = undefined;
          refresh();
        }, wait);
      }
      return;
    }
    // 【補足】Symbol() は毎回一意な値になるので、リクエストの世代識別子として使える。
    // Promise.resolve().then(...) で包むのは、load が同期的に例外を投げても .catch で拾えるようにするため。
    const request = Symbol();
    const abort = new AbortController();
    inFlightRef.current = request;
    abortRef.current = abort;
    lastStartRef.current = Date.now();
    Promise.resolve()
      .then(() => load(id, abort.signal))
      .then((snapshot) => {
        if (
          abort.signal.aborted ||
          inFlightRef.current !== request ||
          sessionIdRef.current !== id ||
          snapshot.sessionId !== id
        )
          return;
        setStatus(snapshot);
      })
      // A background reading keeps its last value; the panel reports errors.
      // バックグラウンドでの読み取りは失敗しても直前の値を保持する。エラーの報告はパネル側が行う。
      .catch(() => undefined)
      .finally(() => {
        if (inFlightRef.current !== request) return;
        inFlightRef.current = undefined;
        abortRef.current = undefined;
        if (pendingRef.current) {
          pendingRef.current = false;
          refresh();
        }
      });
  }, []);

  // Declared before the refresh effect so a new session starts empty and
  // reads at once.
  // 更新用エフェクトより前に宣言しておくことで、新しいセッションでは表示を空にしてから即座に読み取る。
  // 【補足】React のエフェクトは宣言順に実行されるため、ここで lastStartRef を 0 に戻してから
  // 次のエフェクトの refresh() が動き、最小間隔の待ちに引っかからない。クリーンアップでは
  // 前のセッションのリクエスト中断・タイマー解除を行う。
  useEffect(() => {
    setStatus(null);
    lastStartRef.current = 0;
    return () => {
      abortRef.current?.abort();
      abortRef.current = undefined;
      inFlightRef.current = undefined;
      pendingRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, [sessionId]);

  // 【補足】セッション切替、refreshSignal の変化、実行状態の変化のたびに再取得する。
  useEffect(() => {
    refresh();
  }, [sessionId, refreshSignal, running, refresh]);

  // 【補足】実行中だけ 5 秒間隔でポーリングする（サブエージェント等の消費を拾うため）。
  useEffect(() => {
    if (!running) return undefined;
    const interval = window.setInterval(refresh, RUNNING_POLL_MS);
    return () => window.clearInterval(interval);
  }, [running, refresh]);

  // 【補足】タブが再表示された時に読み直す（非表示中は refresh 内で読み取りを止めている）。
  useEffect(() => {
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [refresh]);

  // 【補足】まだ統計が無い、別セッションの統計が残っている、または使用量 0 の場合は何も出さない。
  if (!status || status.sessionId !== sessionId) return null;
  const totals = summarizeSessionUsage(status);
  if (totals.total <= 0) return null;

  const speed = outputSpeed(totals.generation, totals.legacySpeed);
  const speedText =
    speed !== undefined
      ? t('tokenUsage.tokensPerSecond', { rate: formatSpeed(speed) })
      : undefined;
  const turnsText =
    status.promptCount > 0
      ? t('tokenUsage.bar.turns', { count: status.promptCount })
      : undefined;
  const cachePercent = status.cacheHitUnknown
    ? undefined
    : formatCacheHitPercent(totals.cached, totals.prompt);
  const cacheText =
    cachePercent !== undefined
      ? t('tokenUsage.bar.cacheHit', { percent: cachePercent })
      : undefined;
  const tokensText = t('tokenUsage.bar.tokens', {
    count: formatCompact(totals.total),
  });

  // 【補足】(part): part is string は型ガード付きの filter。undefined を除いた結果を
  // string[] 型として扱えるようにする（単なる filter(Boolean) では型が絞り込まれないため）。
  // activity（ターン数・速度）と usage（トークン数・キャッシュ率）の 2 グループに分けて表示する。
  const activity = [turnsText, speedText].filter(
    (part): part is string => !!part,
  );
  const usage = [tokensText, cacheText].filter(
    (part): part is string => !!part,
  );
  const reading = [...activity, ...usage].join(' · ');
  const detail = t('tokenUsage.bar.detailTokens', {
    total: formatCompact(totals.total),
    input: formatCompact(totals.prompt),
    cached: formatCompact(totals.cached),
    output: formatCompact(totals.output),
  });

  return (
    <div className={styles.bar} data-web-shell-composer-usage>
      <button
        type="button"
        className={styles.reading}
        onClick={onOpen}
        disabled={!onOpen}
        aria-label={`${reading}. ${t('tokenUsage.open')}`}
        title={status.cacheHitUnknown ? undefined : detail}
      >
        {activity.length > 0 && (
          <span className={styles.group} data-stat="activity">
            <GaugeIcon
              className={styles.icon}
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <Segments parts={activity} />
          </span>
        )}
        {activity.length > 0 && <span aria-hidden="true"> · </span>}
        <span className={styles.group} data-stat="usage">
          <DatabaseIcon
            className={styles.icon}
            strokeWidth={1.5}
            aria-hidden="true"
          />
          <Segments parts={usage} />
        </span>
      </button>
    </div>
  );
}

// 【補足】文字列の配列を「·」区切りで並べる小さな表示用コンポーネント。区切り記号は
// aria-hidden でスクリーンリーダーに読ませない。
function Segments({ parts }: { parts: string[] }) {
  return (
    <span className={styles.text}>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 && (
            <span className={styles.separator} aria-hidden="true">
              ·
            </span>
          )}
          {part}
        </span>
      ))}
    </span>
  );
}

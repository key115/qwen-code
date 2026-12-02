/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  InfoIcon,
  ListFilterIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type { TrajectoryFilter } from '../../trajectory/filterTrajectory';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';
import styles from './TrajectoryToolbar.module.css';

// 【補足】このファイルの役割: 軌跡（trajectory）パネル上部のツールバー。検索ボックス、種別・状態の
// 絞り込み（ポップオーバー内のラジオボタン）、選択中の時間範囲チップ、一致件数と前後移動ボタンを 1 行に並べる。
// このコンポーネントはフィルター値（TrajectoryFilter）を編集して onChange で親へ渡すだけで、
// 実際の一致判定は ../../trajectory/filterTrajectory.ts が行う。
// 主な呼び出し元: ./TrajectoryPanel.tsx（<TrajectoryToolbar ... /> を描画し、filter state を保持する）。

// 【補足】種別・状態の選択肢。`as const` でリテラル型の読み取り専用タプルにし、
// TrajectoryFilter['type'] / ['status'] と同じ文字列だけを扱えるようにしている（Java の enum に近い使い方）。
const TYPES = ['all', 'request', 'tool', 'user', 'message', 'other'] as const;
const STATUSES = [
  'all',
  'success',
  'error',
  'cancelled',
  'running',
  'unknown',
] as const;
// 【補足】検索文字列の最大長。入力時に slice で切り詰め、巨大な文字列で検索処理が重くなるのを防ぐ。
const QUERY_LIMIT = 256;

/**
 * Search, the type and status facets, and the selected time range, in one
 * row. Matching rules live in `filterTrajectory`; this only edits the filter.
 *
 * 日本語
 * 検索、種別（type）と状態（status）のファセット、選択中の時間範囲を 1 行にまとめる。
 * 一致判定のルールは `filterTrajectory` にあり、ここはフィルターを編集するだけ。
 *
 * 【補足】主な props:
 * - value / onChange: 現在のフィルターと変更通知。onClear は全条件のクリア。
 * - onNavigate: 一致行の前後移動（1=次, -1=前）。Enter 直後は state 反映前なので新しい filter も渡す。
 * - count / position: 一致件数と現在位置（position が 0 なら件数だけ表示）。
 * - truncatedCount: 検索インデックスで本文が切り詰められた行数（情報アイコンで知らせる）。
 */
export function TrajectoryToolbar({
  value,
  onChange,
  onNavigate,
  onClear,
  count,
  position,
  truncatedCount,
  range,
  onClearRange,
  status,
}: {
  value: TrajectoryFilter;
  onChange: (filter: TrajectoryFilter) => void;
  onNavigate: (direction: 1 | -1, filter?: TrajectoryFilter) => void;
  onClear: () => void;
  count: number;
  position: number;
  truncatedCount: number;
  /** Label of the selected time range, when there is one. （時間範囲が選択されているときのそのラベル） */
  range?: string;
  onClearRange: () => void;
  /** How many records the current filters leave visible; announced only. （現在のフィルターで表示される件数。スクリーンリーダーへの読み上げ専用） */
  status?: string;
}) {
  const { t } = useI18n();
  // 【補足】draft: 入力欄に表示している文字列。IME（日本語入力など）の変換中は確定前の文字列を
  // フィルターへ流さないため、適用済みの value.query とは別に持つ。composing: IME 変換中かどうか
  // （再描画を起こす必要がないので state でなく ref に持つ）。
  const [draft, setDraft] = useState(value.query);
  const composing = useRef(false);

  // 【補足】親側で query が変わった（クリアなど）ら入力欄にも反映する。ただし変換中は上書きしない。
  useEffect(() => {
    if (!composing.current) setDraft(value.query);
  }, [value.query]);

  // 【補足】facets: 「すべて」以外が選ばれているファセットの数（バッジ表示用）。
  // appliedActive: 何らかの絞り込みが有効か（件数表示・前後ボタンの表示条件）。
  const appliedQuery = value.query.trim().length > 0;
  const facets = Number(value.type !== 'all') + Number(value.status !== 'all');
  const appliedActive = appliedQuery || facets > 0;
  const coverageText =
    truncatedCount > 0
      ? t('trajectory.filter.truncated', { count: truncatedCount })
      : '';
  // 【補足】ファセット変更時に呼ぶ。変換中でなければ入力途中の draft も一緒に確定させる。
  // `Partial<T>` は T の全プロパティを省略可能にした型。
  const commit = (next: Partial<TrajectoryFilter>) =>
    onChange({
      ...value,
      query: composing.current ? value.query : draft,
      ...next,
    });

  // 【補足】下の JSX 内の英語コメントの訳: 「周囲のボックスが枠線とフォーカスリングを描くので、
  // 入力欄自身のものは外す」。
  // 【補足】入力欄のイベント処理:
  // - onChange: 変換中でなければ 1 文字ごとに即時フィルター適用（インクリメンタル検索）。
  // - onCompositionStart/End: IME 変換の開始・確定。確定時にまとめて適用する。
  // - onKeyDown: Enter で次の一致へ（Shift+Enter で前へ）。変換確定の Enter（isComposing や
  //   keyCode 229 は IME 処理中を示す）は移動として扱わない。
  return (
    <div className={styles.toolbar} data-trajectory-filters="">
      <div className={styles.search}>
        <SearchIcon size={14} aria-hidden="true" className={styles.icon} />
        {/* The box around it draws the border and focus ring, so the field
            itself sheds its own. */}
        <Input
          type="search"
          className={`h-full min-w-10 flex-1 rounded-none border-0 bg-transparent px-0 py-0 text-[13px] placeholder:text-[var(--traj-text-secondary)] focus-visible:ring-0 md:text-[13px] dark:bg-transparent ${styles.input}`}
          value={draft}
          maxLength={QUERY_LIMIT}
          aria-label={t('trajectory.filter.search')}
          placeholder={t('trajectory.filter.search')}
          onChange={(event) => {
            const query = event.currentTarget.value.slice(0, QUERY_LIMIT);
            setDraft(query);
            if (!composing.current) onChange({ ...value, query });
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            const query = event.currentTarget.value.slice(0, QUERY_LIMIT);
            setDraft(query);
            if (query !== value.query) onChange({ ...value, query });
          }}
          onKeyDown={(event) => {
            if (
              event.key !== 'Enter' ||
              composing.current ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            )
              return;
            event.preventDefault();
            const next = {
              ...value,
              query: event.currentTarget.value.slice(0, QUERY_LIMIT),
            };
            onChange(next);
            onNavigate(event.shiftKey ? -1 : 1, next);
          }}
        />
        {coverageText && (
          <span
            className={styles.coverage}
            title={coverageText}
            aria-label={coverageText}
            role="img"
          >
            <InfoIcon size={13} aria-hidden="true" />
          </span>
        )}
        <span className={styles.count} role="status">
          {appliedActive &&
            t(
              position > 0
                ? 'trajectory.filter.position'
                : 'trajectory.filter.count',
              { count, position },
            )}
        </span>
        {appliedActive && (
          <>
            <button
              type="button"
              className={styles.iconButton}
              disabled={count === 0}
              aria-label={t('trajectory.filter.previous')}
              title={t('trajectory.filter.previous')}
              onClick={() => onNavigate(-1)}
            >
              <ChevronUpIcon size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.iconButton}
              disabled={count === 0}
              aria-label={t('trajectory.filter.next')}
              title={t('trajectory.filter.next')}
              onClick={() => onNavigate(1)}
            >
              <ChevronDownIcon size={14} aria-hidden="true" />
            </button>
          </>
        )}
        {draft.length > 0 && (
          <button
            type="button"
            className={styles.iconButton}
            aria-label={t('trajectory.filter.clearSearch')}
            title={t('trajectory.filter.clearSearch')}
            onClick={() => {
              composing.current = false;
              setDraft('');
              if (value.query !== '') onChange({ ...value, query: '' });
            }}
          >
            <XIcon size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {range !== undefined && (
        <span className={styles.rangeChip}>
          <ClockIcon size={12} aria-hidden="true" />
          <span>{range}</span>
          <button
            type="button"
            className={styles.chipButton}
            aria-label={t('trajectory.range.clear')}
            title={t('trajectory.range.clear')}
            onClick={onClearRange}
            data-testid="trajectory-range-clear"
          >
            <XIcon size={12} aria-hidden="true" />
          </button>
        </span>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={styles.filterButton}
            aria-label={
              facets > 0
                ? `${t('trajectory.filter.button')} · ${t('trajectory.filter.active', { count: facets })}`
                : t('trajectory.filter.button')
            }
          >
            <ListFilterIcon size={14} aria-hidden="true" />
            <span className={styles.filterLabel}>
              {t('trajectory.filter.button')}
            </span>
            {facets > 0 && <span className={styles.badge}>{facets}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className={styles.popover}>
          <fieldset className={styles.group}>
            <legend>{t('trajectory.filter.type')}</legend>
            <RadioGroup
              value={value.type}
              onValueChange={(type) => {
                const selected = TYPES.find((item) => item === type);
                if (selected) commit({ type: selected });
              }}
              aria-label={t('trajectory.filter.type')}
            >
              {TYPES.map((type) => (
                <label key={type} className={styles.option}>
                  <RadioGroupItem value={type} />
                  {t(`trajectory.filter.type.${type}`)}
                </label>
              ))}
            </RadioGroup>
          </fieldset>
          <fieldset className={styles.group}>
            <legend>{t('trajectory.filter.status')}</legend>
            <RadioGroup
              value={value.status}
              onValueChange={(status) => {
                const selected = STATUSES.find((item) => item === status);
                if (selected) commit({ status: selected });
              }}
              aria-label={t('trajectory.filter.status')}
            >
              {STATUSES.map((item) => (
                <label key={item} className={styles.option}>
                  <RadioGroupItem value={item} />
                  {t(`trajectory.filter.status.${item}`)}
                </label>
              ))}
            </RadioGroup>
          </fieldset>
          <button
            type="button"
            className={styles.clear}
            disabled={!appliedActive && draft.length === 0}
            onClick={() => {
              composing.current = false;
              setDraft('');
              onClear();
            }}
          >
            {t('trajectory.filter.clear')}
          </button>
        </PopoverContent>
      </Popover>
      {status && (
        <span
          className={styles.srOnly}
          role="status"
          data-testid="trajectory-range-status"
        >
          {status}
        </span>
      )}
    </div>
  );
}

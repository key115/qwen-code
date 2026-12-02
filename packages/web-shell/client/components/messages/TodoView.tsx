// 【補足】このファイルの役割: エージェントの TODO リスト（todo_write ツール / ACP の plan メッセージ）を
// チャット画面に表示する React コンポーネント群。
// - TodoEventSummary: 折りたたみ時の表示。そのスナップショットで「完了した/開始した」項目だけを出す。
//   呼び出し元: ToolGroup.tsx（todo_write ツール行）、PlanMessage.tsx。
// - TodoFullList: 展開時の全項目リスト。完了済み項目はクリックで所要時間・トークン等の詳細を開閉できる。
//   呼び出し元: ToolGroup.tsx、PlanMessage.tsx、managed/ManagedSessionsPage.tsx。
// - 詳細データ（TodoDetail）は WebShellContexts.tsx の TodoDetailContext から受け取る
//   （計算は utils/todos.ts の computeTodoDetails()）。
// 【補足】`type ReactNode` のように import 内で `type` を付けると型専用の import になり、
// 実行時の JS からは消える（verbatimModuleSyntax 設定下での書き方）。
import { useContext, useState, type ReactNode } from 'react';
import type { TodoItem } from '../../adapters/types';
import {
  getTodoStatusIcon,
  todoStateKey,
  type TodoDetail,
  type TodoEvent,
} from '../../utils/todos';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { TodoDetailContext } from '../../WebShellContexts';
import { formatTimestamp } from '../MessageTimestamp';
import { formatDuration } from './StatsMessage';
import { useI18n } from '../../i18n';
import styles from './TodoView.module.css';

// 【補足】TODO の状態（'pending' | 'in_progress' | 'completed' のユニオン型）を CSS Modules のクラス名に変換する。
// `TodoItem['status']` はインデックスアクセス型で、TodoItem 型の status プロパティの型を取り出す。
// switch で全ケースを網羅しているので、TypeScript は戻り値が必ず string になると判断できる。
function statusClass(status: TodoItem['status']): string {
  switch (status) {
    case 'completed':
      return styles.completed;
    case 'in_progress':
      return styles.inProgress;
    case 'pending':
      return '';
  }
}

/**
 * Collapsed view: the change a single snapshot introduced — items that just
 * completed and items that just started. With no tracked change (an unchanged
 * re-emit, or a snapshot rendered without a timeline) it falls back to the
 * current focus item so the row is never empty.
 *
 * 日本語
 * 折りたたみ表示: 1 つのスナップショットがもたらした変化（直前に完了した項目と、直前に開始した項目）を表示する。
 * 追跡できる変化が無い場合（内容が変わらない再出力や、タイムライン無しで描画されたスナップショット）は、
 * 行が空にならないよう現在注目している項目にフォールバックする。
 *
 * 【補足】events は utils/todos.ts の computeTodoTimeline() が算出した差分（TodoEvent の配列）。
 * フォールバックの優先順位: 全項目完了なら「すべて完了」表示 → in_progress の項目 → pending の項目 → 何も出さない（null）。
 */
export function TodoEventSummary({
  todos,
  events,
}: {
  todos: TodoItem[];
  events: readonly TodoEvent[];
}) {
  // 【補足】t() は i18n（多言語化）の翻訳関数。キーから表示言語の文字列を引く。
  const { t } = useI18n();

  if (events.length === 0) {
    const allCompleted =
      todos.length > 0 && todos.every((td) => td.status === 'completed');
    if (allCompleted) {
      return (
        <div className={styles.summary}>
          <div className={`${styles.row} ${styles.completed}`}>
            <span className={styles.icon} aria-hidden="true">
              ✓
            </span>
            <span className={styles.text}>{t('todo.allDone')}</span>
          </div>
        </div>
      );
    }
    // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を評価する。
    // in_progress の項目が無ければ最初の pending 項目を使う。
    const current =
      todos.find((td) => td.status === 'in_progress') ??
      todos.find((td) => td.status === 'pending');
    if (!current) return null;
    return (
      <div className={styles.summary}>
        <div className={`${styles.row} ${statusClass(current.status)}`}>
          <span className={styles.icon} aria-hidden="true">
            {getTodoStatusIcon(current.status)}
          </span>
          <span className={styles.text}>{current.content}</span>
        </div>
      </div>
    );
  }

  // 【補足】変化があった場合は各イベントを 1 行ずつ表示する。key は種類と id の組み合わせで、
  // 同じ項目が同一スナップショット内で started と completed の両方になっても衝突しない。
  return (
    <div className={styles.summary}>
      {events.map((event) => (
        <div
          key={`${event.kind}-${event.id}`}
          className={`${styles.row} ${
            event.kind === 'completed' ? styles.completed : styles.inProgress
          }`}
        >
          <span className={styles.icon} aria-hidden="true">
            {getTodoStatusIcon(
              event.kind === 'completed' ? 'completed' : 'in_progress',
            )}
          </span>
          <span className={styles.text}>{event.content}</span>
        </div>
      ))}
    </div>
  );
}

function DetailRow({
  label,
  value,
  suffix,
}: {
  label: string;
  value: string;
  suffix?: ReactNode;
}) {
  // Two bare grid cells so every row's labels and values align in shared
  // columns within a section (see .detailRows).
  // 日本語
  // ラッパー要素を挟まず 2 つのグリッドセルだけを返すことで、セクション内の全行のラベルと値が
  // 共通の列に揃う（.detailRows の CSS グリッドを参照）。
  // 【補足】`<>...</>` は React Fragment。余計な DOM 要素を作らずに複数要素を返せる。
  return (
    <>
      <span className={styles.detailLabel}>{label}</span>
      <span className={styles.detailValue}>
        {value}
        {suffix}
      </span>
    </>
  );
}

// 【補足】詳細パネル内の 1 セクション（見出し + DetailRow を並べるグリッド）。
function DetailSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.detailSection}>
      <div className={styles.detailSectionTitle}>{title}</div>
      <div className={styles.detailRows}>{children}</div>
    </div>
  );
}

/**
 * Timing and resource breakdown for one finished task, grouped into Time /
 * Tokens / Time-spent sections. Start/end come from the transcript so they show
 * even on a restored session. Token and time-spent rows render only for the
 * fields that were measured (tokens absent without stamped snapshots, API time
 * absent on resume, tool time absent when no tools ran); when nothing was
 * measured a short hint explains the absence.
 *
 * 日本語
 * 完了した 1 タスクについての時間とリソースの内訳。「時刻」「トークン」「消費時間」のセクションに分けて表示する。
 * 開始/終了時刻はトランスクリプト（会話記録）から取るので、復元したセッションでも表示される。
 * トークン行と消費時間行は計測できた項目だけを描画する（スタンプ付きスナップショットが無ければトークンは無し、
 * 再開（resume）時は API 時間が無し、ツールが一度も実行されなければツール時間が無し）。
 * 何も計測できなかった場合は、無い理由を短いヒントで示す。
 *
 * 【補足】resources は「区間内に使われたトークン/時間」（utils/todos.ts の TodoResources）。
 * `resources?.inputTokens` のオプショナルチェーンは resources が undefined なら例外にせず undefined を返す。
 */
function TodoDetailBlock({ detail }: { detail: TodoDetail }) {
  const { t } = useI18n();
  const { startTs, endTs, resources } = detail;
  const hasTime = startTs !== undefined || endTs !== undefined;
  const hasTokens = resources?.inputTokens !== undefined;
  const hasSpent =
    resources?.apiTimeMs !== undefined || resources?.toolTimeMs !== undefined;
  // 【補足】終了時刻の行には、開始時刻もある場合に限り所要時間（終了 − 開始）を括弧書きで添える。
  // トークンセクションの有無は inputTokens だけで判定し、【推測】出力/キャッシュは同じ差分計算で
  // 揃って得られる前提のため、欠けた値は 0 として表示している。
  return (
    <div className={styles.detail}>
      {hasTime && (
        <DetailSection title={t('todo.detail.sectionTime')}>
          {startTs !== undefined && (
            <DetailRow
              label={t('todo.detail.start')}
              value={formatTimestamp(startTs)}
            />
          )}
          {endTs !== undefined && (
            <DetailRow
              label={t('todo.detail.end')}
              value={formatTimestamp(endTs)}
              suffix={
                startTs !== undefined ? (
                  <span className={styles.detailDuration}>
                    {' '}
                    ({formatDuration(endTs - startTs)})
                  </span>
                ) : undefined
              }
            />
          )}
        </DetailSection>
      )}
      {hasTokens && (
        <DetailSection title={t('todo.detail.sectionTokens')}>
          <DetailRow
            label={t('todo.detail.input')}
            value={(resources?.inputTokens ?? 0).toLocaleString()}
          />
          <DetailRow
            label={t('todo.detail.output')}
            value={(resources?.outputTokens ?? 0).toLocaleString()}
          />
          <DetailRow
            label={t('todo.detail.cached')}
            value={(resources?.cachedTokens ?? 0).toLocaleString()}
          />
        </DetailSection>
      )}
      {hasSpent && (
        <DetailSection title={t('todo.detail.sectionSpent')}>
          {resources?.apiTimeMs !== undefined && (
            <DetailRow
              label={t('todo.detail.api')}
              value={formatDuration(resources.apiTimeMs)}
            />
          )}
          {resources?.toolTimeMs !== undefined && (
            <DetailRow
              label={t('todo.detail.tool')}
              value={formatDuration(resources.toolTimeMs)}
            />
          )}
        </DetailSection>
      )}
      {!resources && (
        <div className={styles.detailHint}>{t('todo.detail.noResources')}</div>
      )}
    </div>
  );
}

/**
 * Only finished tasks are expandable — `endTs` and `resources` are both set on
 * the completed transition, so either marks completion. An in_progress item
 * (which carries just `startTs`) stays a plain row, matching the feature's
 * focus on completed tasks and avoiding a half-empty detail panel mid-run.
 *
 * 日本語
 * 展開できるのは完了したタスクだけ。`endTs` と `resources` はどちらも completed への遷移時に設定されるので、
 * どちらか一方があれば完了の印になる。in_progress の項目（`startTs` しか持たない）は通常の行のままにする。
 * これは完了タスクに焦点を当てるという機能の方針に合わせ、実行途中の半端に空の詳細パネルを避けるため。
 *
 * 【補足】戻り値の型 `detail is TodoDetail` は型ガード（type predicate）。true を返した分岐では
 * 呼び出し側で detail が undefined でない TodoDetail 型として扱われる（Java の instanceof 後のキャストを
 * コンパイラが自動で行うイメージ）。
 */
function hasTodoDetail(detail: TodoDetail | undefined): detail is TodoDetail {
  return (
    !!detail && (detail.endTs !== undefined || detail.resources !== undefined)
  );
}

/** Expanded view: the full list. `numbered` adds the 1. 2. 3. index column. （展開表示: 全項目のリスト。`numbered` を指定すると 1. 2. 3. の番号列が付く。） */
// 【補足】文書モード（transcriptRenderMode が 'document'。WebShellTranscript.tsx の印刷・文書向け表示）では
// 展開状態をボタンで切り替えず、詳細を持つ項目は常に開いた状態で描画する。
// 開閉状態は rowKey（todo.id、無ければ添字）の Set として各リストのローカル state に保持する。
export function TodoFullList({
  todos,
  numbered = false,
}: {
  todos: TodoItem[];
  numbered?: boolean;
}) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const details = useContext(TodoDetailContext);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Size the number column to the widest index so the markers stay aligned once
  // the list grows past 9 items.
  // 日本語
  // 番号列の幅を最大の番号の桁数に合わせ、項目が 9 個を超えても番号マーカーの位置が揃うようにする。
  // （`ch` は CSS の単位で、文字 "0" の幅。桁数 + 1（ピリオド分）を確保する。）
  const numColumnWidth = `${String(todos.length).length + 1}ch`;
  // 【補足】React の state は不変（immutable）に扱う必要があるため、Set を直接変更せず
  // コピーを作ってから追加/削除し、新しい Set をセットする（同じ参照だと再描画されない）。
  const toggle = (rowKey: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  return (
    <div className={styles.list}>
      {todos.map((todo, index) => {
        const rowKey = todo.id || String(index);
        // 【補足】詳細は id と content を組み合わせたキー（todoStateKey）で引く。id は計画をまたいで
        // 再利用されることがあるため、id 単独では別タスクの詳細を誤って表示しうる。
        const detail = details.get(todoStateKey(todo));
        const expandable = hasTodoDetail(detail);
        const isOpen = expandable && (documentMode || expanded.has(rowKey));
        const rowInner = (
          <>
            {numbered && (
              <span className={styles.num} style={{ minWidth: numColumnWidth }}>
                {index + 1}.
              </span>
            )}
            <span className={styles.icon} aria-hidden="true">
              {getTodoStatusIcon(todo.status)}
            </span>
            <span className={styles.text}>{todo.content}</span>
            {expandable && !documentMode && (
              <span className={styles.detailChevron} aria-hidden="true">
                {isOpen ? '▾' : '▸'}
              </span>
            )}
          </>
        );
        return (
          <div key={rowKey} className={styles.item}>
            {expandable && !documentMode ? (
              <button
                type="button"
                className={`${styles.row} ${styles.rowButton} ${statusClass(todo.status)}`}
                onClick={(e) => {
                  // This row toggles its own detail only — never bubble to a
                  // surrounding expandable container (e.g. the todo_write tool
                  // row, whose header would otherwise collapse the whole list).
                  // 日本語
                  // この行は自分の詳細だけを開閉する。外側の展開可能なコンテナ（例: todo_write の
                  // ツール行。伝播させるとそのヘッダーがリスト全体を折りたたんでしまう）へは
                  // クリックイベントを伝播（バブリング）させない。
                  e.stopPropagation();
                  toggle(rowKey);
                }}
                aria-expanded={isOpen}
                title={isOpen ? t('todo.detail.hide') : t('todo.detail.show')}
              >
                {rowInner}
              </button>
            ) : (
              <div className={`${styles.row} ${statusClass(todo.status)}`}>
                {rowInner}
              </div>
            )}
            {isOpen && detail && <TodoDetailBlock detail={detail} />}
          </div>
        );
      })}
    </div>
  );
}

import { memo } from 'react';
import type { CSSProperties } from 'react';
import type { TodoItem } from '../../adapters/types';
import type { WebShellBottomStatusItem } from '../../customization';
import { getTodoStatusIcon } from '../../utils/todos';
import { useI18n } from '../../i18n';
import styles from './TodoPanel.module.css';

// 【補足】このファイルの役割: 入力欄付近の下部ステータス行に出る ToDo 進捗表示。
// 「ステップ N / 全体」の文言と円形の進捗リング、ホスト側が追加したステータス項目（statusItems）を並べ、
// ホバー/フォーカス時に ToDo 一覧の詳細（ツールチップ）を表示する。
// - 呼び出し元: App.tsx（<TodoPanel ...>）。ToDo はエージェントの TodoWrite ツールが更新したもの。
// - ToDo も statusItems も無ければ何も描画しない。

// 【補足】props の意味:
// - todos: ToDo 項目の配列（状態は pending / in_progress / completed）
// - title: セクションのアクセシブル名（省略時は既定の文言）
// - statusItems: ホスト（埋め込み側）がカスタマイズで追加する下部ステータス項目
// - hasLiveActivity: エージェントが動作中か。false なら in_progress 項目でも回転アイコンを出さない
// - onOpen: 指定時は進捗部分をボタンにし、クリックで ToDo の詳細画面などを開く
interface TodoPanelProps {
  todos: TodoItem[];
  title?: string;
  statusItems?: readonly WebShellBottomStatusItem[];
  hasLiveActivity?: boolean;
  onOpen?: () => void;
}

// 【補足】ToDo の状態ごとの CSS クラス。
function getStatusClass(status: TodoItem['status']): string {
  switch (status) {
    case 'completed':
      return styles.completed;
    case 'in_progress':
      return styles.inProgress;
    case 'pending':
      return styles.pending;
  }
}

export const TodoPanel = memo(function TodoPanel({
  todos,
  title,
  statusItems = [],
  hasLiveActivity = true,
  onOpen,
}: TodoPanelProps) {
  const { t } = useI18n();
  if (todos.length === 0 && statusItems.length === 0) return null;

  // 【補足】現在のステップ番号の決め方:
  // 1. in_progress の最初の項目があればそれ
  // 2. 無ければ pending（未着手）の最初の項目
  // 3. どちらも無い（全完了）なら total（最後のステップ）
  // 例: [完了, 実行中, 未着手] → ステップ 2 / 3、進捗リングは 2/3 周。
  const total = todos.length;
  const hasTodos = total > 0;
  const inProgressIdx = todos.findIndex((td) => td.status === 'in_progress');
  const currentIdx =
    inProgressIdx >= 0
      ? inProgressIdx
      : todos.findIndex((td) => td.status === 'pending');
  const stepIndex = hasTodos ? (currentIdx >= 0 ? currentIdx + 1 : total) : 0;
  const progress = hasTodos ? stepIndex / total : 0;
  // 【補足】ToDo が無くステータス項目だけのときのアクセシブル名。各項目の ariaLabel → title →
  // 文字列の label の順で取り、カンマ区切りで連結する（全部空なら undefined）。
  const statusOnlyLabel =
    statusItems
      .map(
        (item) =>
          item.ariaLabel ??
          item.title ??
          (typeof item.label === 'string' ? item.label : undefined),
      )
      .filter(Boolean)
      .join(', ') || undefined;
  const summaryAriaLabel = hasTodos
    ? t('todo.stepProgress', {
        current: stepIndex,
        total,
      })
    : statusOnlyLabel;

  // 【補足】進捗リングは CSS カスタムプロパティ --todo-progress（0〜1）を style で渡し、
  // TodoPanel.module.css 側で conic-gradient の角度に変換して描く。独自の CSS 変数は
  // CSSProperties 型に無いので `as CSSProperties` で型アサーションしている。
  // 詳細一覧の key は id が無い場合に添字を使い、内容と組み合わせて一意にしている。
  return (
    <section
      className={styles.panel}
      aria-label={title ?? (hasTodos ? t('todo.title') : statusOnlyLabel)}
      tabIndex={0}
    >
      <div className={styles.summary} aria-label={summaryAriaLabel}>
        {hasTodos && onOpen ? (
          <button
            type="button"
            className={styles.progressButton}
            aria-label={summaryAriaLabel}
            onClick={onOpen}
          >
            <span
              className={styles.progressRing}
              style={{ '--todo-progress': String(progress) } as CSSProperties}
              aria-hidden="true"
            />
            <span className={styles.stepText}>
              <span className={styles.fullText}>
                {t('todo.stepProgress', { current: stepIndex, total })}
              </span>
              <span className={styles.compactText}>
                {t('todo.stepFraction', { current: stepIndex, total })}
              </span>
            </span>
          </button>
        ) : hasTodos ? (
          <>
            <span
              className={styles.progressRing}
              style={{ '--todo-progress': String(progress) } as CSSProperties}
              aria-hidden="true"
            />
            <span className={styles.stepText}>
              <span className={styles.fullText}>
                {t('todo.stepProgress', { current: stepIndex, total })}
              </span>
              <span className={styles.compactText}>
                {t('todo.stepFraction', { current: stepIndex, total })}
              </span>
            </span>
          </>
        ) : null}
        {statusItems.map((item, index) => (
          <span key={item.id} className={styles.statusSegmentWrap}>
            {(total > 0 || index > 0) && (
              <span className={styles.separator} aria-hidden="true">
                ·
              </span>
            )}
            {item.onClick ? (
              <button
                type="button"
                className={styles.statusSegmentButton}
                title={item.title}
                aria-label={item.ariaLabel}
                onClick={item.onClick}
              >
                {item.label}
              </button>
            ) : (
              <span className={styles.statusSegment} title={item.title}>
                {item.label}
              </span>
            )}
          </span>
        ))}
      </div>

      {total > 0 && (
        <div className={styles.detail} role="tooltip">
          {todos.map((todo, index) => (
            <div
              key={`${todo.id || index}:${todo.content}`}
              className={`${styles.item} ${getStatusClass(todo.status)}`}
            >
              <span className={styles.icon} aria-hidden="true">
                {todo.status === 'in_progress' && hasLiveActivity ? (
                  <span className={styles.loadingIcon} />
                ) : (
                  getTodoStatusIcon(todo.status)
                )}
              </span>
              <span className={styles.content} title={todo.content}>
                {todo.content}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
});

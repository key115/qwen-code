import { memo, useContext, useState } from 'react';
import type { TodoItem } from '../../adapters/types';
import { TodoTimelineContext } from '../../WebShellContexts';
import { TodoEventSummary, TodoFullList } from './TodoView';
import { useI18n } from '../../i18n';
import {
  useTranscriptDocumentExpanded,
  useTranscriptRenderMode,
} from '../../transcriptRenderMode';
import flashStyles from '../MessageLocateFlash.module.css';
import styles from './PlanMessage.module.css';

// 【補足】このファイルの役割: トランスクリプト（会話履歴）に表示される「計画（Plan）」メッセージ。
// - 見出し（タイトルと「完了数/総数」）をクリックすると、TODO の全リスト表示と、直近の変化の要約表示を切り替える。
// - document モード（`/export html` などの読み取り専用描画）では見出しはボタンではなく静的表示で、
//   全リストを出すかどうかはエクスポート時の「展開」設定（useTranscriptDocumentExpanded）に従う。
// - 呼び出し元: packages/web-shell/client/components/MessageItem.tsx が計画メッセージの描画に使う。
// - isLocateFlashing は、メッセージへジャンプしたときに一時的に強調表示（フラッシュ）するためのフラグ。

interface PlanMessageProps {
  id: string;
  todos: TodoItem[];
  isLocateFlashing?: boolean;
}

// Isolating the context read here (mirroring ToolGroup's TodoToolBody) keeps the
// memo-shielded PlanMessage from re-rendering when the timeline Map reference
// changes — only this small summary does.
// コンテキストの読み取りをここに分離する（ToolGroup の TodoToolBody と同じやり方）ことで、
// タイムラインの Map の参照が変わっても、memo で守られた PlanMessage は再描画されず、
// この小さな要約部分だけが再描画される。
// 【補足】React では useContext を呼んだコンポーネントは、コンテキスト値が変わると memo に関係なく再描画される。
// そのため読み取りを子コンポーネントに閉じ込めて、再描画の範囲を最小にしている。
function PlanEventSummary({ id, todos }: PlanMessageProps) {
  const timeline = useContext(TodoTimelineContext);
  const events = timeline.get(id)?.events ?? [];
  return <TodoEventSummary todos={todos} events={events} />;
}

// 【補足】memo で包むことで、props（id / todos / isLocateFlashing）が浅い比較で変わらない限り再描画しない。
// 長いトランスクリプトで各メッセージが毎回再描画されるのを防ぐための最適化。
export const PlanMessage = memo(function PlanMessage({
  id,
  todos,
  isLocateFlashing = false,
}: PlanMessageProps) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const [expanded, setExpanded] = useState(false);
  // 【補足】TODO が空なら何も描画しない（フック呼び出しの後で return している点に注意）。
  if (todos.length === 0) return null;
  const showFullList = documentMode ? documentExpanded : expanded;

  const total = todos.length;
  const completed = todos.filter((td) => td.status === 'completed').length;

  return (
    <div
      className={`${styles.message}${
        isLocateFlashing ? ` ${flashStyles.flash}` : ''
      }`}
    >
      {documentMode ? (
        <div className={styles.headerStatic}>
          <span className={styles.title}>{t('plan.title')}</span>
          <span className={styles.progress}>
            {completed}/{total}
          </span>
        </div>
      ) : (
        <button
          type="button"
          className={styles.header}
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          title={expanded ? t('todo.collapse') : t('todo.expand')}
        >
          <span className={styles.chevron} aria-hidden="true">
            {expanded ? '▾' : '▸'}
          </span>
          <span className={styles.title}>{t('plan.title')}</span>
          <span className={styles.progress}>
            {completed}/{total}
          </span>
        </button>
      )}
      {showFullList ? (
        <TodoFullList todos={todos} numbered />
      ) : (
        <PlanEventSummary id={id} todos={todos} />
      )}
    </div>
  );
});

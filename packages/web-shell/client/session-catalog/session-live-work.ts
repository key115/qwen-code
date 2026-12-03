// 【補足】このファイルの役割: 「このセッションは今まだ作業中か」「削除を拒否すべきか」という
// 判定を 1 か所に集約した純粋関数群。サイドバー（components/sidebar/WebShellSidebar.tsx）、
// 削除ダイアログ（components/dialogs/DeleteSessionDialog.tsx）などが共通で使い、
// 画面ごとに判定がずれて「作業中なのにアーカイブ/削除ボタンが出る」ことを防ぐ。
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

/**
 * Whether this session is known to be doing work that closing it would end.
 *
 * Archive and delete both tear the live session down, so background tasks
 * count alongside a turn: a row that advertises background work must not also
 * offer the action that kills it. The sidebar row and its menus, both sidebar
 * eligibility checks, the standalone archive handler, the recent rows, the
 * delete dialog, the Session Overview card actions and the Activity archive
 * confirmation all read this predicate, so they cannot disagree about what
 * "still working" means.
 *
 * Deliberately narrower than the side-task archive gate, which also fails
 * closed on the `unknown` and `unsupported` grades: this predicate answers
 * "is work known to be running", and an unreported grade is not knowledge of
 * work. Folding that rule in here would block archive and delete on every
 * session whose child has gone quiet — a different policy decision.
 *
 * `hasRunningBackgroundTasks` is cleared to undefined for any row missing from
 * live-state, so it is read as `=== true`. A `!== false` test would block the
 * action on every not-live row.
 *
 * 日本語
 * このセッションが「閉じると終わってしまう作業」を実行中だと分かっているかどうか。
 *
 * アーカイブも削除もライブセッションを破棄するので、ターン（turn: 1 回の応答処理）だけでなく
 * バックグラウンドタスクも作業中に数える。バックグラウンド作業中と表示している行が、
 * それを止めてしまう操作を同時に提示してはならない。サイドバーの行とそのメニュー、
 * サイドバーの 2 つの可否判定、単独アーカイブハンドラー、最近の行、削除ダイアログ、
 * Session Overview カードの操作、Activity のアーカイブ確認がすべてこの述語を読むので、
 * 「まだ作業中」の意味について互いに食い違うことがない。
 *
 * サイドタスクのアーカイブ判定よりも意図的に狭くしている。あちらは `unknown`・`unsupported`
 * の状態でも安全側（fail closed）に倒すが、この述語が答えるのは「作業の実行が分かっているか」
 * であり、報告されていない状態は作業中という知識ではない。その規則をここに混ぜると、
 * 子プロセスが静かになったすべてのセッションでアーカイブと削除が封じられてしまう
 * （これは別のポリシー判断である）。
 *
 * `hasRunningBackgroundTasks` は live-state に存在しない行では undefined にクリアされるため、
 * `=== true` で判定する。`!== false` で判定すると、ライブでない全行で操作がブロックされてしまう。
 */
export function hasLiveWork(session: DaemonSessionSummary): boolean {
  return (
    session.hasActivePrompt === true ||
    session.activeWorkState === 'active' ||
    session.hasRunningBackgroundTasks === true
  );
}

/**
 * Whether Delete must be refused for this session.
 *
 * Background work blocks any row: the delete route has no idle guard, so
 * confirming would kill work the row advertises. Other live work blocks only
 * the session this client is attached to, whose runtime the delete tears down
 * (#12619); a turn running in some other session stays deletable, which is the
 * policy the sidebar row already applies.
 *
 * `isCurrent` is supplied by the caller rather than derived here, because each
 * surface has its own notion of it: the sidebar compares workspace-qualified
 * identity and lets the recent/standalone adapters override it, while the
 * delete dialog compares session ids. Deriving it from an id here would
 * silently narrow the sidebar's comparison.
 *
 * 日本語
 * このセッションの削除（Delete）を拒否しなければならないかどうか。
 *
 * バックグラウンド作業はどの行でもブロックする。削除ルートにはアイドル確認が無いので、
 * 確定すると行が表示している作業を殺してしまうため。それ以外のライブ作業がブロックするのは、
 * このクライアントが接続中のセッション（削除でそのランタイムが破棄される、#12619）だけである。
 * 別のセッションで実行中のターンは削除可能のままで、これはサイドバー行が既に採用しているポリシーと同じ。
 *
 * `isCurrent` はここで導出せず呼び出し側から受け取る。画面ごとに「現在のセッション」の定義が
 * 異なるためで、サイドバーはワークスペース修飾付きの識別子で比較し、recent/standalone アダプターが
 * それを上書きできる。一方、削除ダイアログはセッション ID で比較する。ここで ID から導出すると、
 * サイドバーの比較を黙って狭めてしまう。
 */
export function sessionBlocksDelete(
  session: DaemonSessionSummary,
  isCurrent: boolean,
): boolean {
  return (
    session.hasRunningBackgroundTasks === true ||
    (isCurrent && hasLiveWork(session))
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useEffect,
  useReducer,
  useState,
  type RefObject,
} from 'react';
import type { DaemonModRow, DaemonModRowAnswer } from '@qwen-code/sdk/daemon';
import type { Message } from '../../adapters/types.js';

// 【補足】このファイルの役割: Mod（セッションに読み込まれた拡張。フックで表示を書き換えられる）に、
// クライアントが描画する「行」（主にアシスタント返信ブロック）の props をどう書き換えるか問い合わせる仕組み。
// - ModRowAsker: 問い合わせの直列化・重複排除・結果キャッシュを行うクラス。
//   生成は ../../daemon/session/DaemonSessionProvider.tsx（デーモンの POST /session/:id/mod-row を呼ぶ関数を渡す）。
// - ModRowAskerContext: その asker を React ツリーへ配るコンテキスト。
// - modReplyRows / useOnScreen / useModRow: ./ModAssistantMessage.tsx が使う補助関数・フック。
// 行は { component, props } の組（DaemonModRow）。回答（DaemonModRowAnswer）は
// unhooked（このセッションではフックなし。以後問い合わせ不要）/ unanswered（時間内に回答なし。後で再問い合わせ）/
// answered（props があれば書き換え後の props で描画）の 3 種類。

/** Asks a session's Mods for one row this client draws. （このクライアントが描画する 1 行について、セッションの Mod に問い合わせる関数の型） */
export type ModRowAsk = (row: DaemonModRow) => Promise<DaemonModRowAnswer>;

// Answers kept for rows scrolled away and back, per session.
// スクロールで画面外に出て戻ってくる行のために、セッションごとに保持しておく回答の件数。
const KEPT_ANSWERS = 500;
// 【補足】行の同一性キー: コンポーネント名と props の JSON を NUL 文字で連結したもの。
// 同じ props の行は 1 回だけ問い合わせればよい（「props ごとに 1 回」の根拠）。
const rowKey = (row: DaemonModRow) =>
  `${row.component}\0${JSON.stringify(row.props)}`;

/**
 * The Mod rows of one session that this client draws. A row is asked once
 * per props, one ask at a time, since the session's Mods render one row at a
 * time anyway. A row that is no longer shown leaves the queue before it is
 * asked. An ask that fails or goes unanswered is not kept, so the row is
 * asked again the next time it is shown.
 *
 * 日本語
 * このクライアントが描画する、1 セッション分の Mod 行。行は props ごとに 1 回だけ問い合わせ、
 * 同時に問い合わせるのは 1 件だけにする（セッションの Mod はどのみち 1 行ずつしか描画しないため）。
 * もう表示されていない行は、問い合わせる前にキューから外れる。失敗した、または回答が得られなかった
 * 問い合わせは保持しないので、その行は次に表示されたときに再び問い合わせられる。
 *
 * 【補足】内部状態:
 * - answers: rowKey → 回答 props（null は「元の props で描画」）。Map の挿入順で古いものから捨てる。
 * - unhooked: フックが無いと分かったコンポーネント名。以後そのコンポーネントの行は問い合わせない。
 * - waiting: 回答待ちの行と、回答時に呼ぶリスナー（再描画関数）の集合。キューとして順に処理される。
 * - asking: 現在問い合わせ中かどうか（同時 1 件に制限するためのフラグ）。
 * `constructor(private readonly ask: ...)` は TypeScript のパラメータプロパティ構文で、
 * 引数をそのまま同名の private フィールドとして宣言・代入する（Java なら明示的なフィールド定義 + 代入が必要）。
 */
export class ModRowAsker {
  private readonly answers = new Map<string, Record<string, unknown> | null>();
  private readonly unhooked = new Set<string>();
  private readonly waiting = new Map<
    string,
    { row: DaemonModRow; listeners: Set<() => void> }
  >();
  private asking = false;

  constructor(private readonly ask: ModRowAsk) {}

  /**
   * The props a row draws with: those its hooks rewrote, null to draw its
   * own, or undefined while it is not answered.
   *
   * 日本語
   * 行を描画するときの props。フックが書き換えた props、元の props で描画するなら null、
   * まだ回答が無い間は undefined を返す。
   */
  answer(row: DaemonModRow): Record<string, unknown> | null | undefined {
    return this.answers.get(rowKey(row));
  }

  /**
   * Shows a row until it is answered, calling `listener` once its answer is
   * known. Returns the release.
   *
   * 日本語
   * 回答が出るまで行を「表示中」として登録し、回答が判明したら `listener` を 1 回呼ぶ。
   * 戻り値は登録解除（release）関数。
   *
   * 【補足】すでに回答済み、またはそのコンポーネントがフックなし（unhooked）なら何もせず、
   * 空の解除関数を返す。登録後は pump() で問い合わせキューを進める。
   * 解除してリスナーが 0 件になった行は、pump() が問い合わせ前にキューから捨てる。
   */
  watch(row: DaemonModRow, listener: () => void): () => void {
    const key = rowKey(row);
    if (this.unhooked.has(row.component) || this.answers.has(key))
      return () => {};
    let entry = this.waiting.get(key);
    if (!entry) {
      entry = { row, listeners: new Set() };
      this.waiting.set(key, entry);
    }
    const listeners = entry.listeners;
    listeners.add(listener);
    this.pump();
    return () => {
      listeners.delete(listener);
    };
  }

  // 【補足】キュー処理: 問い合わせ中でなければ、waiting を挿入順に見て、
  // リスナーの居ない（もう表示されていない）行は捨て、最初の有効な行を 1 件だけ問い合わせる。
  // 応答（失敗時は unanswered 扱い）を settle() で処理し、finally で asking を戻して次の行へ再帰的に進む。
  // `void` は Promise を意図的に待たない（fire-and-forget）ことを示す書き方で、lint の警告を抑える。
  private pump(): void {
    if (this.asking) return;
    for (const [key, entry] of this.waiting) {
      if (!entry.listeners.size) {
        this.waiting.delete(key);
        continue;
      }
      this.asking = true;
      void this.ask(entry.row)
        .then(
          (answer) => this.settle(key, entry, answer),
          () => this.settle(key, entry, { status: 'unanswered' }),
        )
        .finally(() => {
          this.asking = false;
          this.pump();
        });
      return;
    }
  }

  // 【補足】回答の反映:
  // 1. unhooked → そのコンポーネントを記録し、同じコンポーネントの待ち行もすべて取り消す（リスナーは呼ばない）。
  // 2. unanswered → 何も保持しない（次に表示されたとき再問い合わせ）。
  // 3. answered → いったん delete してから set し直すことで Map の末尾（最新）に移し、
  //    上限 KEPT_ANSWERS を超えたら先頭（最古）を捨てる。最後に待っていたリスナーを呼んで再描画させる。
  private settle(
    key: string,
    entry: { row: DaemonModRow; listeners: Set<() => void> },
    answer: DaemonModRowAnswer,
  ): void {
    this.waiting.delete(key);
    if (answer.status === 'unhooked') {
      this.unhooked.add(entry.row.component);
      for (const [other, waiting] of this.waiting)
        if (waiting.row.component === entry.row.component)
          this.waiting.delete(other);
      return;
    }
    if (answer.status !== 'answered') return;
    this.answers.delete(key);
    this.answers.set(key, answer.props ?? null);
    if (this.answers.size > KEPT_ANSWERS)
      this.answers.delete(this.answers.keys().next().value!);
    for (const listener of entry.listeners) listener();
  }
}

export const ModRowAskerContext = createContext<ModRowAsker | undefined>(
  undefined,
);

/** Reply blocks and whether they open the reply. Ephemeral logs and thinking
 * are skipped so a row keeps its identity when the transcript is replayed.
 *
 * 日本語
 * 返信ブロック（メッセージ ID）と、それが返信の先頭かどうかの対応表を返す。
 * 一時的なログや思考（thinking）は飛ばすので、トランスクリプトを再生し直しても行の同一性が保たれる。
 *
 * 【補足】「返信」とみなすのは、通常（または background_notification_response）のアシスタント発言で、
 * ツール呼び出し配下でもエージェントメッセージでも他作者でもローカルコマンド結果でもないもの。
 * 連続する返信ブロックのうち最初のものだけ true（返信の開始）になる。 */
export function modReplyRows(
  messages: readonly Message[],
): Map<string, boolean> {
  const rows = new Map<string, boolean>();
  let previousIsReply = false;
  for (const message of messages) {
    if (
      message.role === 'thinking' ||
      (message.role === 'system' && message.source === 'mod_log')
    )
      continue;
    const isReply =
      message.role === 'assistant' &&
      (message.source === undefined ||
        message.source === 'background_notification_response') &&
      message.parentToolCallId === undefined &&
      message.agentMessage === undefined &&
      message.author === undefined &&
      message.localCommandId === undefined;
    if (isReply) rows.set(message.id, !previousIsReply);
    previousIsReply = isReply;
  }
  return rows;
}

/**
 * Whether the element intersects the viewport, watched only while `enabled`.
 * Without IntersectionObserver a mounted element counts as shown.
 *
 * 日本語
 * 要素がビューポート（画面の表示領域）と交差しているかどうか。監視するのは `enabled` の間だけ。
 * IntersectionObserver が無い環境では、マウントされた要素は表示中とみなす。
 *
 * 【補足】IntersectionObserver はブラウザ API で、要素の可視状態の変化をコールバックで通知する。
 * useEffect のクリーンアップ関数（return () => observer.disconnect()）で、アンマウント時や
 * 依存値変更時に監視を解除する（リソースリーク防止）。
 */
export function useOnScreen(
  ref: RefObject<Element | null>,
  enabled: boolean,
): boolean {
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) {
      setOnScreen(false);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setOnScreen(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setOnScreen(entry.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, enabled]);
  return enabled && onScreen;
}

/**
 * The props the session's Mods drew a row with, once answered: undefined
 * while `row` is unset, unanswered, or drawn as it is. The row is asked for
 * only while `shown`; its answer stays drawn after it scrolls away, so the
 * rows above the viewport keep their height.
 *
 * 日本語
 * 回答が得られた後の、セッションの Mod が行を描画した props。`row` が未設定、未回答、
 * またはそのまま描画する場合は undefined。行の問い合わせは `shown`（表示中）の間だけ行う。
 * 回答はスクロールで画面外に出ても描画に使い続けるので、ビューポートより上の行の高さが変わらない。
 *
 * 【補足】useReducer を「呼ぶたびに数値を 1 増やすだけ」の強制再描画（forceUpdate）として使っている。
 * asker.watch() に redraw を渡し、回答が届いたら再描画 → asker.answer(row) で最新の回答を読む。
 * 戻り値の `answer ?? undefined` は null（元の props で描画）を undefined に寄せている。
 */
export function useModRow(
  asker: ModRowAsker | undefined,
  row: DaemonModRow | undefined,
  shown: boolean,
): Record<string, unknown> | undefined {
  const key = row ? rowKey(row) : undefined;
  const answer = asker && row ? asker.answer(row) : undefined;
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!asker || !row || !shown) return;
    const release = asker.watch(row, redraw);
    // Answered for another view of the row since this one rendered.
    // この描画以降に、同じ行の別ビューに対して回答が届いていた場合（その場合は再描画する）。
    if (asker.answer(row) !== answer) redraw();
    return release;
    // The key stands for the row and its answer at render.
    // key が描画時点の行とその回答を代表している（そのため row / answer を依存配列に入れていない）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asker, key, shown]);
  return answer ?? undefined;
}

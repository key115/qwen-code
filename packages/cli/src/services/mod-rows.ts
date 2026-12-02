/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModRenderInput,
  ModRenderSite,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { stableJson } from '@qwen-code/qwen-code-core/services/execution-environment.js';

// 【補足】このファイルの役割: transcript（会話履歴）の各行を Mods の ui.render フックに描き直させる際の
// キューとキャッシュを管理する ModRows クラス。
// - 同じ入力の行は 1 度だけ描画し、結果（answer = 書き換え後の props）をキャッシュする。
// - 描画は同時に 1 行ずつ（running フラグ）。他の Mod ディスパッチを長く塞がないため。
// - 表示されなくなった行はキューから外れるが、再表示（remount）に備えて最大 KEPT_ROWS 件まで答えを残す。
// 呼び出し元: packages/cli/src/services/mod-session.ts（ModSession が `new ModRows(...)` で保持し、
// watchRow / rowProps / askRow（デスクトップ/ACP クライアント向け）から使う）。

/** Props to draw, undefined to keep the original, or null when skipped. （描画に使う props。undefined なら元のまま、null なら描画がスキップされた（失敗等）ことを表す。） */
// 【補足】wanted() は「この描画結果がまだ必要か」を描画側が途中で確認するための関数。
export type ModRowRender = (
  input: ModRowInput,
  wanted: () => boolean,
) => Promise<ModRenderInput['props'] | undefined | null>;

/** Remote authorization from the host, never part of the Mod render event. （ホストからのリモート認可。Mod に渡す描画イベントには決して含めない。） */
// 【補足】デスクトップクライアントが表示翻訳を許可しているかを表す。isCurrent() でその認可がまだ有効か、
// signal で認可の取り消しを知る。mod-session.ts の askRow() で使われる。
export interface ModRowAuthorization {
  isCurrent(): boolean;
  signal: AbortSignal;
}

// 【補足】描画入力に翻訳の認可情報を足した型（`&` は交差型 = 両方のプロパティを持つ型）。
// false は「翻訳を許可しない」を明示する値。
export type ModRowInput = ModRenderInput & {
  translationAuthorization?: false | ModRowAuthorization;
};

// 【補足】1 行分の状態。key は現在の入力の内容を表すキー、answerKey は answer を得たときの key。
// 両者が一致し stale でなければ、答えは最新（再描画不要）。listeners は描画結果の変化を聞く UI 側、
// settles は ask() が 1 回の描画完了を待つためのコールバック。
interface Row {
  input: ModRowInput;
  key: string;
  answerKey?: string;
  answer?: ModRenderInput['props'];
  // Its answer is drawn until the render asked for answers again.
  // 再描画が要求された（stale）状態でも、新しい答えが来るまでは古い答えで描画し続ける。
  stale?: boolean;
  queued: boolean;
  readonly listeners: Set<() => void>;
  // Hear each render of the row end, whatever it answered.
  // 行の描画が終わるたびに（答えの内容にかかわらず）通知を受ける。
  readonly settles: Set<(answered: boolean) => void>;
}

// Rows answered and no longer shown are kept for a remount up to this many.
// 答えが出て表示されなくなった行は、再マウントに備えて最大この件数まで保持する。
const KEPT_ROWS = 1_000;

// 【補足】rowId: 行の同一性（どの描画サイトの、どのリクエストの行か＋翻訳許可の有無）。
// rowKey: 行の入力内容を表すキー。stableJson（キー順を固定した JSON 化）で比較可能な文字列にする。
// viewport（表示領域の大きさ）はキーから除外し、リサイズだけでは再描画しないようにしている。
// 認可オブジェクト自体は分割代入で取り除き、許可の有無（boolean）だけをキーに含める。
const rowId = (input: ModRowInput) =>
  `${input.component}\0${input.requestId}\0${input.translationAuthorization !== false}`;

const rowKey = ({ translationAuthorization, ...input }: ModRowInput) =>
  stableJson({
    ...input,
    viewport: undefined,
    translationAllowed: translationAuthorization !== false,
  });

/**
 * The transcript rows a terminal asks the Mods to draw. Each row renders once
 * per input, one at a time. Installed Mod hooks hold the session's other
 * Mod dispatches up behind at most one row.
 * A row no longer shown leaves the queue; its answer is kept for a remount.
 *
 * 日本語
 * ターミナルが Mods に描画を依頼する transcript の行群。各行は入力ごとに 1 回ずつ、1 行ずつ順番に
 * 描画される。インストール済み Mod のフックは、セッションの他の Mod ディスパッチを最大 1 行分しか
 * 待たせない。表示されなくなった行はキューから外れるが、その答えは再マウントに備えて保持される。
 * 【補足】rows は Map の挿入順を「最近使った順」として利用している（watch で delete → set し直して末尾へ移動）。
 * prune() は先頭（古い順）から削除するので、簡易的な LRU キャッシュになっている。
 */
export class ModRows {
  private readonly rows = new Map<string, Row>();
  private readonly queue: string[] = [];
  private running = false;

  constructor(
    // Starts a task when no other row is rendering.
    // 他の行が描画中でないときにタスクを開始する。
    private readonly schedule: (task: () => Promise<void>) => void,
    private readonly render: ModRowRender,
  ) {}

  /**
   * Shows a row: renders it unless its answer for this input is known, and
   * calls `listener` when the answer changes. Returns the release.
   *
   * 日本語
   * 行を表示する。この入力に対する答えが既知でなければ描画をキューに積み、答えが変わったら
   * `listener` を呼ぶ。戻り値は登録解除関数。
   */
  watch(input: ModRowInput, listener: () => void): () => void {
    const id = rowId(input);
    const key = rowKey(input);
    let row = this.rows.get(id);
    if (row) {
      this.rows.delete(id);
      row.input = input;
      row.key = key;
    } else
      row = {
        input,
        key,
        queued: false,
        listeners: new Set<() => void>(),
        settles: new Set(),
      };
    this.rows.set(id, row);
    row.listeners.add(listener);
    if (this.due(row)) this.enqueue(id, row);
    this.prune();
    return () => {
      row.listeners.delete(listener);
      if (!this.running) this.prune();
    };
  }

  /**
   * Shows a row until its hooks answered its input, for a client that asks
   * once: resolves to the answer, `props` absent where the row keeps its own,
   * or to none if the render failed or did not finish.
   *
   * 日本語
   * 一度だけ問い合わせるクライアント向けに、フックがその入力に答えるまで行を表示する。
   * 答え（行が自分の props を保つ場合は `props` なし）で resolve し、描画が失敗したか完了しなかった
   * 場合は undefined で resolve する（reject はしない）。
   * 【補足】中断シグナル（signal）が発火しても undefined で終わる。終了時は必ず登録解除する。
   */
  ask(
    input: ModRowInput,
    signal: AbortSignal,
  ): Promise<{ props?: ModRenderInput['props'] } | undefined> {
    const id = rowId(input);
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(undefined);
      const release = this.watch(input, () => {});
      const row = this.rows.get(id)!;
      const finish = (answer?: { props?: ModRenderInput['props'] }) => {
        row.settles.delete(settled);
        signal.removeEventListener('abort', aborted);
        release();
        resolve(answer);
      };
      const answered = () => finish(row.answer ? { props: row.answer } : {});
      const settled = (completed: boolean) => {
        if (!completed) finish(undefined);
        else if (!this.due(row)) answered();
      };
      const aborted = () => finish(undefined);
      if (!this.due(row)) return answered();
      row.settles.add(settled);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  /** The props a row draws with, once its hooks answered its input. （フックが現在の入力に答えた後に、その行が描画に使う props。） */
  get(input: ModRowInput): ModRenderInput['props'] | undefined {
    const row = this.rows.get(rowId(input));
    return row?.answer && row.answerKey === rowKey(input)
      ? row.answer
      : undefined;
  }

  /**
   * Renders a site's rows again: each row shown now, the others once shown.
   * A row draws its answer until the new one arrives.
   *
   * 日本語
   * 描画サイトの行を再描画させる。いま表示中の行はすぐに、それ以外の行は次に表示されたときに描画する。
   * 新しい答えが届くまでは、行は今の答えで描画し続ける。
   */
  invalidate(component: ModRenderSite): void {
    for (const [id, row] of this.rows) {
      if (row.input.component !== component) continue;
      row.stale = true;
      if (row.listeners.size) this.enqueue(id, row);
    }
  }

  /** Drops the previous session's rows and their queued renders. （前のセッションの行と、キュー済みの描画を破棄する。） */
  // 【補足】ask() で待っている側には settled(false) で「未完了」を伝え、答えを持っていた行の
  // リスナーには変化（答えが消えた）を通知する。
  clear(): void {
    const rows = [...this.rows.values()];
    this.rows.clear();
    this.queue.length = 0;
    for (const row of rows) {
      for (const settled of [...row.settles]) settled(false);
      if (row.answer) for (const listener of row.listeners) listener();
    }
  }

  private enqueue(id: string, row: Row): void {
    if (row.queued) return;
    row.queued = true;
    this.queue.push(id);
    this.pump();
  }

  // 【補足】キューから次に描画すべき行（表示中かつ再描画が必要な行）を 1 つ取り出し、schedule で実行する。
  // 処理の流れ:
  // 1) 描画中（running）なら何もしない（同時実行は 1 行まで）。
  // 2) キューを先頭から見て、削除済み・非表示・最新の行は読み飛ばす。
  // 3) render を呼ぶ。失敗（例外）は null 扱い。
  // 4) 描画中に行が clear で消えていなければ結果を反映。null で、デスクトップ向けか非表示なら答えを
  //    残さず stale にして次の要求で再試行させる。それ以外は答えを保存し、待機者・リスナーに通知。
  // 5) finally で running を戻し、再帰的に pump() して次の行へ進む。
  private pump(): void {
    if (this.running) return;
    let id: string | undefined;
    let row: Row | undefined;
    while ((id = this.queue.shift()) !== undefined) {
      const next = this.rows.get(id);
      if (!next) continue;
      next.queued = false;
      if (next.listeners.size && this.due(next)) {
        row = next;
        break;
      }
    }
    this.prune();
    if (!row || id === undefined) return;
    const ready = row;
    const readyId = id;
    const wanted = () =>
      this.rows.get(readyId) === ready && ready.listeners.size > 0;
    this.running = true;
    this.schedule(async () => {
      try {
        // A row can be hidden or cleared while it waits.
        // 待っている間に行が非表示になったり消去されたりすることがある。
        if (!wanted()) return;
        const { input, key } = ready;
        // An invalidate while it renders asks for this row once more.
        // 描画中に invalidate されたら、この行をもう一度描画するよう求める（そのため先に stale を下ろしておく）。
        ready.stale = false;
        let result: Awaited<ReturnType<ModRowRender>>;
        try {
          result = await this.render(
            input,
            () => wanted() && ready.key === key,
          );
        } catch {
          result = null;
        }
        // A row cleared away while it rendered keeps no answer.
        // 描画中に消去された行は答えを保持しない。
        if (this.rows.get(readyId) === ready) {
          if (
            result === null &&
            (input.surface === 'desktop' || !ready.listeners.size)
          ) {
            // The next client request can retry, including after invalidation.
            // 次のクライアント要求で（invalidate の後も含めて）再試行できるようにする。
            ready.stale = true;
            for (const settled of [...ready.settles]) settled(false);
            return;
          }
          const answer = result ?? undefined;
          const changed = ready.answer !== answer;
          ready.answer = answer;
          ready.answerKey = key;
          if (this.due(ready) && ready.listeners.size)
            this.enqueue(readyId, ready);
          for (const settled of [...ready.settles]) settled(true);
          if (changed) for (const listener of ready.listeners) listener();
        }
      } finally {
        // The next row is queued even when a listener threw.
        // リスナーが例外を投げた場合でも、次の行の描画をキューから進める。
        this.running = false;
        this.pump();
      }
    });
  }

  // 【補足】再描画が必要か: stale か、答えを得たときの入力と現在の入力が異なるとき。
  private due(row: Row): boolean {
    return row.stale === true || row.answerKey !== row.key;
  }

  // 【補足】行数が KEPT_ROWS を超えたら、古い順に「非表示かつキュー外」の行を削除する。
  private prune(): void {
    if (this.rows.size <= KEPT_ROWS) return;
    for (const [id, row] of this.rows) {
      if (this.rows.size <= KEPT_ROWS) break;
      if (!row.listeners.size && !row.queued) this.rows.delete(id);
    }
  }
}

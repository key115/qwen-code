/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 同梱 Generated UI カードの「表示状態（view state）」— カード内で
// ユーザーが入力した値などの JSON — をデーモンに保存・読込するための調整ロジック。
// - generatedUiCardId(): ツール結果からカード ID を取り出す（revisions.ts / ToolGroup.tsx / McpApp.tsx が利用）
// - ViewStateCoordinator: マウント中の 1 枚のカードの保存状態を管理する。リビジョン番号による
//   楽観的排他制御（optimistic concurrency）で、古いリビジョンからの書き込みは 'stale' として拒否される。
//   components/messages/McpApp.tsx の McpAppRuntime が生成し、App からの load/save 要求を委ねる。
// ViewStateStore の実体は、instance-store.ts のリース検査付きラッパー、またはホストが提供するデーモン API。
import type {
  DaemonGeneratedUiState,
  DaemonGeneratedUiStateWriteResult,
} from '@qwen-code/sdk/daemon';

/** The App frame asks for these; the host answers for the card it mounted. （App のフレームがこれらを要求し、ホストは自分がマウントしたカードについて応答する） */
export const VIEW_STATE_CAPABILITY = 'qwen-code/generated-ui-state';
export const VIEW_STATE_LOAD = 'qwen-code/generated-ui-state/load';
export const VIEW_STATE_SAVE = 'qwen-code/generated-ui-state/save';

const MAX_STATE_BYTES = 16 * 1024;
const CARD_ID = /^gc_[A-Za-z0-9_-]{16,64}$/;

// 【補足】状態の保存先の抽象。get は現在の値とリビジョンを返し、set は baseRevision（書き込みの前提とする
// リビジョン）付きで保存し、結果 outcome（'saved' / 'stale' / サイズ超過）を返す。
export interface ViewStateStore {
  sessionId: string;
  get(cardId: string): Promise<DaemonGeneratedUiState>;
  set(
    cardId: string,
    write: { baseRevision: number; value: unknown },
  ): Promise<DaemonGeneratedUiStateWriteResult>;
  /** Admits a save now and binds its eventual write to the current owner. （保存を今の時点で受け付け、後で行われる書き込みを現在の所有者に結び付ける） */
  captureWrite?(): ViewStateStore['set'];
}

// 【補足】カードに表示する保存状態: 保存中／保存済み／古い（他で更新された）／大きすぎる／失敗／利用不可。
export type ViewStateStatus =
  | 'saving'
  | 'saved'
  | 'stale'
  | 'too_large'
  | 'failed'
  | 'unavailable';

/** The card id the bundled Generated UI server minted into its result. （同梱 Generated UI サーバーがツール結果に埋め込んだカード ID） */
export function generatedUiCardId(toolResult: unknown): string | undefined {
  const meta = (toolResult as { _meta?: Record<string, unknown> } | undefined)
    ?._meta?.['qwen/generated-ui'];
  const cardId = (meta as { cardId?: unknown } | undefined)?.cardId;
  return typeof cardId === 'string' && CARD_ID.test(cardId)
    ? cardId
    : undefined;
}

// A remounted card must not read its state while an earlier mount's write is
// still landing, or its first save would be rejected as stale.
// 再マウントされたカードは、以前のマウントの書き込みがまだ反映途中のあいだに状態を読んではならない。
// さもないと最初の保存が古い（stale）として拒否される。
// 【補足】モジュールレベル（全インスタンス共有）のマップで、キーは [セッション ID, カード ID]、
// 値は進行中の書き込みの Promise。
const writes = new Map<string, Promise<void>>();

// 【補足】同じキーの書き込みが無くなるまで待つ。待っている間に新しい書き込みが登録されることもあるので
// while でループする。signal が中断されたら throwIfAborted() で例外を投げて待機をやめる。
async function waitForWrites(key: string, signal?: AbortSignal): Promise<void> {
  while (writes.has(key)) {
    signal?.throwIfAborted();
    await writes.get(key);
  }
}

/**
 * One mounted card's saved state. Saves are sent as soon as the previous one
 * settles, so only changes made while a write is in flight are coalesced.
 *
 * 日本語
 * マウント中の 1 枚のカードの保存状態。保存は直前の保存が完了し次第すぐ送られるので、
 * 書き込みが進行中のあいだに行われた変更だけがまとめられる（coalesce: 最後の値だけが送られる）。
 * 【補足】フィールドの意味:
 * - revision: 最後に読込/保存したリビジョン（未読込なら undefined で、保存は無視される）
 * - saved: ストアにあると分かっている値の JSON
 * - pending: 次に送る保存（常に最新の 1 件だけ保持）
 * - stale: 他で更新されたと判明した、またはクリア中。以後このマウントでは保存しない
 * - last: 最後に通知した状態（同じ状態の重複通知を防ぐ）
 */
export class ViewStateCoordinator {
  private revision?: number;
  private saved?: string;
  private pending?: { json: string; set: ViewStateStore['set'] };
  // The value of the write in flight; `saved` changes only when it lands.
  // 進行中の書き込みの値。`saved` はそれが反映されたときだけ変わる。
  private inFlight?: string;
  private stale = false;
  // An older write can still finish after the latest save was refused.
  // 最新の保存が拒否された後でも、より古い書き込みが完了することがある（そのとき最新の失敗を優先して報告するため保持する）。
  private latestSaveFailure?: 'failed' | 'too_large';
  private last?: ViewStateStatus;
  private readonly key: string;

  constructor(
    private readonly store: ViewStateStore,
    private readonly cardId: string,
    private readonly onStatus: (status: ViewStateStatus) => void,
  ) {
    this.key = JSON.stringify([store.sessionId, cardId]);
  }

  // 【補足】状態を読み込む。進行中の書き込みを待ってから get し、リビジョンと保存済み値を記録する。
  // 中断や失敗時は 'unavailable' を通知して例外を再スローする。abort リスナーは finally で必ず外す。
  async load(signal?: AbortSignal): Promise<unknown> {
    const reportUnavailable = () => this.report('unavailable');
    signal?.addEventListener('abort', reportUnavailable, { once: true });
    try {
      await waitForWrites(this.key, signal);
      signal?.throwIfAborted();
      const state = await this.store.get(this.cardId);
      signal?.throwIfAborted();
      this.revision = state.revision;
      this.saved = JSON.stringify(state.value ?? null);
      return state.value ?? null;
    } catch (error) {
      reportUnavailable();
      throw error;
    } finally {
      signal?.removeEventListener('abort', reportUnavailable);
    }
  }

  // 【補足】保存を要求する（結果は onStatus で非同期に通知）。手順:
  // 1. 未読込または stale なら何もしない
  // 2. captureWrite で「今の所有者に紐づく書き込み関数」を確保（所有者が無効なら 'failed' で例外）
  // 3. JSON が 16KB を超えたら 'too_large'（進行中の書き込みが無ければ即通知）
  // 4. 反映予定の値（進行中の値、なければ保存済み値）と同じなら送らない
  // 5. それ以外は pending に入れて pump() で送信
  save(value: unknown): void {
    if (this.revision === undefined || this.stale) return;
    let set: ViewStateStore['set'];
    try {
      set = this.store.captureWrite?.() ?? this.store.set.bind(this.store);
    } catch (error) {
      this.latestSaveFailure = 'failed';
      this.report('failed');
      throw error;
    }
    const json = JSON.stringify(value ?? null);
    this.latestSaveFailure =
      new TextEncoder().encode(json).byteLength > MAX_STATE_BYTES
        ? 'too_large'
        : undefined;
    this.pending = undefined;
    if (this.inFlight !== undefined) this.report('saving');
    if (this.latestSaveFailure) {
      if (this.inFlight === undefined) this.report(this.latestSaveFailure);
      return;
    }
    // Compare with what the store will hold once the write in flight lands,
    // so changing a value back during a write is still sent.
    // 進行中の書き込みが反映された後にストアが持つ値と比較する。そうすれば、書き込み中に値を元へ戻した変更も送られる。
    if (json === (this.inFlight ?? this.saved)) {
      if (this.inFlight === undefined && this.last) this.report('saved');
      return;
    }
    this.pending = { json, set };
    this.pump();
  }

  /**
   * Clears the saved state for the host's reset. This mount saves nothing
   * afterwards; the reset mounts the card again. It reads the current
   * revision first, so it also works after a stale write or a failed load.
   *
   * 日本語
   * ホストのリセットのために保存状態を消去する。このマウントは以後何も保存しない。リセットによりカードは
   * 再マウントされる。最初に現在のリビジョンを読むので、stale な書き込みや読込失敗の後でも動作する。
   * 【補足】消去処理自体も writes に登録し、再マウント後の load() が消去完了を待つようにしている。
   * 戻り値 true は消去成功（instance-store.ts の runtime.reset(clear) がこれを見て作り直す）。
   */
  async clear(): Promise<boolean> {
    this.pending = undefined;
    this.stale = true;
    await waitForWrites(this.key);
    const clearing = (async () => {
      const state = await this.store.get(this.cardId);
      if (state.value === null) return true;
      const result = await this.store.set(this.cardId, {
        baseRevision: state.revision,
        value: null,
      });
      return result.outcome === 'saved';
    })().catch(() => false);
    const settled = clearing.then(() => {});
    writes.set(this.key, settled);
    const cleared = await clearing;
    if (writes.get(this.key) === settled) writes.delete(this.key);
    if (!cleared) this.report('failed');
    return cleared;
  }

  // 【補足】pending の保存を 1 件送信する（進行中があれば何もしない）。完了時（finally）に
  // 次の pending があれば再帰的に pump し、無ければ最終状態を通知する。
  // 'saved' ならリビジョン更新、'stale' なら以後保存停止、それ以外は 'too_large'。
  private pump(): void {
    if (this.inFlight !== undefined || this.pending === undefined) return;
    const { json, set } = this.pending;
    this.pending = undefined;
    this.inFlight = json;
    if (this.latestSaveFailure !== 'failed') this.report('saving');
    let status: ViewStateStatus = 'failed';
    let request: Promise<DaemonGeneratedUiStateWriteResult>;
    try {
      request = set(this.cardId, {
        baseRevision: this.revision!,
        value: JSON.parse(json) as unknown,
      });
    } catch (error) {
      request = Promise.reject(error);
    }
    const write = request
      .then(
        (result) => {
          if (result.outcome === 'saved') {
            this.revision = result.revision;
            this.saved = json;
            status = 'saved';
          } else if (result.outcome === 'stale') {
            this.stale = true;
            this.pending = undefined;
            status = 'stale';
          } else status = 'too_large';
        },
        () => {
          // The write may have landed even if its response didn't arrive.
          // 応答が届かなくても書き込み自体は反映されている可能性がある（だから saved を「不明」に戻す）。
          this.saved = undefined;
        },
      )
      .finally(() => {
        this.inFlight = undefined;
        if (writes.get(this.key) === write) writes.delete(this.key);
        if (this.pending !== undefined) this.pump();
        else
          this.report(
            status === 'stale' ? status : (this.latestSaveFailure ?? status),
          );
      });
    writes.set(this.key, write);
  }

  // 【補足】状態が前回と異なるときだけコールバックへ通知する。
  private report(status: ViewStateStatus): void {
    if (status === this.last) return;
    this.last = status;
    this.onStatus(status);
  }
}

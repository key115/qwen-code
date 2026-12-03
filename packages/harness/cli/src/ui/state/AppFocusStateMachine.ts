/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * AppFocusStateMachine — Centralized focus state management.
 *
 * Centralized state machine for base-view routing and overlay stacking.
 *
 * ## Design Principles
 *
 * 1. **Single source of truth**: All view-routing state lives here, not in scattered booleans.
 * 2. **Declarative transitions**: State changes via named events, not ad-hoc setState calls.
 * 3. **Derived context activation**: `getActiveContexts()` deterministically drives
 *    which keyboard contexts are active — no per-component guard expressions.
 * 4. **Overlay stack**: Modals and dialogs stack on top of a base view,
 *    and popping returns to the previous base.
 *
 * ## Architecture
 *
 * ```
 * ┌─────────────────────────────────────────────────┐
 * │  AppFocusStateMachine                            │
 * │                                                  │
 * │  baseFocus: Chat                                 │
 * │  overlayStack: [Fullscreen | Dialog]             │
 * │                                                  │
 * │  effectiveFocus = stack.top ?? baseFocus          │
 * │                                                  │
 * │  → drives KeyboardContextRegistry activations    │
 * │  → drives UI rendering (cursor, borders, etc.)   │
 * └─────────────────────────────────────────────────┘
 * ```
 */
// AppFocusStateMachine は、ベースビューの切り替えとオーバーレイの重なりを一元管理する。
// ビューの状態を複数の真偽値に分散させず、名前付きイベントで遷移させる。
// getActiveContexts() が現在の状態から有効なキーボードコンテキストを一意に決めるため、個々のコンポーネントに判定は要らない。
// モーダルとダイアログはベースビューに重ね、取り除けば元のビューに戻る。
// 図のとおり、最上段のオーバーレイ、またはベースビューが実際にフォーカスを持ち、キーボードコンテキストの有効化とカーソルや枠の描画に反映される。
//
// 【補足】このファイルの役割: TUI 全体の「いまどの画面がキー入力を受け取るか」を決める状態機械（state machine）。
// React に依存しない素の TypeScript クラスで、React からは state/AppFocusContext.tsx の
// AppFocusProvider / useAppFocus / useAppFocusMachine 経由で使う。
// 主な利用箇所:
//  - ui/state/AppFocusContext.tsx の useAppFocusContextSync(): subscribe で変更を監視し、
//    getActiveContexts() の結果を KeyboardContextRegistry に登録・解除する。
//  - ui/AppContainer.tsx: 全画面表示の有無に合わせて pushFullscreen() / popFullscreen() を呼ぶ。
// 例: Chat 画面でダイアログを開くと overlayStack が ['Dialog'] になり、有効なコンテキストは
// {Global, Dialog} となる（Chat のキー操作は止まる）。ダイアログを閉じると {Global, Chat} に戻る。

// ---------------------------------------------------------------------------
// Focus states
// ---------------------------------------------------------------------------
// フォーカスの状態。

/**
 * Base focus — the app always stays in Chat focus.
 */
// 常に Chat を基本のフォーカスとする。
export type BaseFocus = 'Chat';

/**
 * Overlay focus — stacks on top of base focus.
 * Can be layered (e.g. Dialog on top of Chat, Fullscreen on top of Dialog).
 */
// オーバーレイのフォーカスは基本のフォーカスの上に重なる。
// Chat の上に Dialog、さらにその上に Fullscreen のように重ねられる。
export type OverlayFocus = 'Fullscreen' | 'Dialog';

/**
 * The effective focus is either the top overlay or the base focus.
 */
// 実際のフォーカスは最上段のオーバーレイにあり、オーバーレイがなければ基本のフォーカスに戻る。
export type EffectiveFocus = BaseFocus | OverlayFocus;

// ---------------------------------------------------------------------------
// Events (state transitions)
// ---------------------------------------------------------------------------
// 状態遷移を表すイベント。

// 【補足】判別可能なユニオン型（discriminated union）。type プロパティの値で種類を区別し、
// send() の switch (event.type) で分岐すると、各 case 内で event の型が自動的に絞り込まれる
// （PUSH_OVERLAY の case では event.overlay が使える）。Java の sealed interface + パターンマッチに近い。
// 【注意: 実装との差異】下のコメントは「最上段の入れ替え（replace top）」にも触れているが、
// 実際に定義されているのは全解除の CLEAR_OVERLAYS だけで、入れ替え用のイベントはない。
export type AppFocusEvent =
  // Base focus transitions
  // 基本のフォーカスの遷移。
  | { type: 'FOCUS_CHAT' }
  // Overlay push/pop
  // オーバーレイを積む操作と取り除く操作。
  | { type: 'PUSH_OVERLAY'; overlay: OverlayFocus }
  | { type: 'POP_OVERLAY'; overlay: OverlayFocus }
  // Convenience: replace top or clear all overlays
  // 最上段の入れ替えと、すべてのオーバーレイの解除を行う補助操作。
  | { type: 'CLEAR_OVERLAYS' };

// ---------------------------------------------------------------------------
// State shape
// ---------------------------------------------------------------------------
// 状態を表すデータの構造。

export interface AppFocusSnapshot {
  /** Current base focus (main view). */
  // 現在の基本のフォーカス。
  // メインビューに対応する。
  readonly baseFocus: BaseFocus;
  /** Overlay stack — bottom to top. Empty means no overlay. */
  // オーバーレイを下から上の順に保持する。
  // 空ならオーバーレイはない。
  readonly overlayStack: readonly OverlayFocus[];
  /** Computed: the topmost focus (overlay or base). */
  // 最上段にある実際のフォーカスを求めた値。
  // オーバーレイかベースビューを指す。
  readonly effectiveFocus: EffectiveFocus;
}

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------
// 状態変化を受け取るリスナー。

export type FocusChangeListener = (
  snapshot: AppFocusSnapshot,
  prevSnapshot: AppFocusSnapshot,
) => void;

// ---------------------------------------------------------------------------
// State machine class
// ---------------------------------------------------------------------------
// 状態機械を実装するクラス。

export class AppFocusStateMachine {
  private _baseFocus: BaseFocus;
  private _overlayStack: OverlayFocus[];
  private _listeners = new Set<FocusChangeListener>();
  /**
   * Cached snapshot — must be referentially stable for useSyncExternalStore.
   * React calls getSnapshot() during AND after render; if the reference changes
   * between those calls (even with identical content), React assumes the store
   * changed and re-renders, causing an infinite loop.
   */
  // useSyncExternalStore 用のスナップショットはキャッシュし、同じ状態には同じ参照を返す。
  // React は描画中と描画後に getSnapshot() を呼ぶ。
  // その間に参照が変わると、内容が同一でもストアが変わったとみなし、再描画を繰り返してしまう。
  private _cachedSnapshot: AppFocusSnapshot;

  constructor(initialBase: BaseFocus = 'Chat') {
    this._baseFocus = initialBase;
    this._overlayStack = [];
    this._cachedSnapshot = {
      baseFocus: this._baseFocus,
      overlayStack: [],
      effectiveFocus: this._baseFocus,
    };
  }

  // ── Queries ──────────────────────────────────────────────────────────
  // 状態の照会。

  get baseFocus(): BaseFocus {
    return this._baseFocus;
  }

  get overlayStack(): readonly OverlayFocus[] {
    return this._overlayStack;
  }

  get effectiveFocus(): EffectiveFocus {
    return this._overlayStack.length > 0
      ? this._overlayStack[this._overlayStack.length - 1]
      : this._baseFocus;
  }

  /** Snapshot for immutable reads (React state sync). */
  // 状態を変更せずに読み取るスナップショット。
  // React の状態との同期に使う。
  getSnapshot(): AppFocusSnapshot {
    return this._cachedSnapshot;
  }

  /** Build a fresh snapshot from current state (internal use). */
  // 現在の状態から新しいスナップショットを作る内部処理。
  private _buildSnapshot(): AppFocusSnapshot {
    return {
      baseFocus: this._baseFocus,
      overlayStack: [...this._overlayStack],
      effectiveFocus: this.effectiveFocus,
    };
  }

  /**
   * Derive which keyboard contexts should be active from current focus.
   *
   * Deterministically derives active keyboard contexts from current state.
   * Replaces all per-component guard expressions.
   */
  // 現在のフォーカスの状態から有効なキーボードコンテキストを一意に求める。
  // 各コンポーネントが個別に行っていた判定をここで引き受ける。
  getActiveContexts(): Set<string> {
    const contexts = new Set<string>();

    // Global is ALWAYS active
    // Global は常に有効。
    contexts.add('Global');

    // Chat context is active when no blocking overlay is present
    // 入力を遮るオーバーレイがないときは Chat コンテキストが有効。
    // 【補足】Dialog はチャット入力をふさぐ（blocking）が、Fullscreen はふさがない。
    // そのため Fullscreen だけが積まれているときは Chat と Fullscreen の両方が有効になる。
    const hasBlockingOverlay = this._overlayStack.includes('Dialog');

    if (!hasBlockingOverlay) {
      contexts.add('Chat');
    }

    // Each overlay adds its context
    // オーバーレイごとに対応するコンテキストを追加する。
    for (const overlay of this._overlayStack) {
      contexts.add(overlay);
    }

    return contexts;
  }

  /** Check if a specific focus is the effective (topmost) focus. */
  // 指定のフォーカスが実際に最上段にあるか調べる。
  isEffective(focus: EffectiveFocus): boolean {
    return this.effectiveFocus === focus;
  }


  /** Check if a specific overlay is in the stack. */
  // 指定のオーバーレイがスタックにあるか調べる。
  hasOverlayOf(overlay: OverlayFocus): boolean {
    return this._overlayStack.includes(overlay);
  }

  // ── Transitions ──────────────────────────────────────────────────────
  // 状態遷移を行うメソッド群。

  /**
   * Send an event to the state machine.
   * Returns the new snapshot.
   */
  // 状態機械にイベントを送り、更新後のスナップショットを返す。
  // 【補足】処理の流れ:
  //  1. 変更前のスナップショット（キャッシュ）を prev として控える。
  //  2. イベントの種類に応じて _baseFocus / _overlayStack を書き換える。
  //  3. 新しいスナップショットを作り、prev と中身を比較する。
  //  4. 変化があったときだけキャッシュを差し替えてリスナーに通知する。変化がなければ
  //     キャッシュ（同じ参照）を返すので、React の不要な再描画が起きない。
  send(event: AppFocusEvent): AppFocusSnapshot {
    const prev = this._cachedSnapshot;

    switch (event.type) {
      case 'FOCUS_CHAT':
        this._baseFocus = 'Chat';
        break;

      case 'PUSH_OVERLAY': {
        // Deduplicate: don't push the same overlay twice
        // 同じオーバーレイを二重に積まない。
        if (!this._overlayStack.includes(event.overlay)) {
          this._overlayStack.push(event.overlay);
        }
        break;
      }

      case 'POP_OVERLAY': {
        // 【補足】最上段に限らず、指定した種類のオーバーレイをスタックの途中からでも取り除く。
        // 積んでいなければ何もしない。
        const idx = this._overlayStack.indexOf(event.overlay);
        if (idx !== -1) {
          this._overlayStack.splice(idx, 1);
        }
        break;
      }

      case 'CLEAR_OVERLAYS':
        this._overlayStack = [];
        break;

      default:
        break;
    }

    const next = this._buildSnapshot();

    // Only notify and update cache if state actually changed
    // 実際に状態が変わった場合にだけ通知し、キャッシュを更新する。
    if (
      prev.baseFocus !== next.baseFocus ||
      prev.effectiveFocus !== next.effectiveFocus ||
      prev.overlayStack.length !== next.overlayStack.length ||
      prev.overlayStack.some((o, i) => o !== next.overlayStack[i])
    ) {
      this._cachedSnapshot = next;
      this._notify(next, prev);
    }

    return this._cachedSnapshot;
  }

  // ── Convenience methods (typed wrappers around send) ──────────────
  // send を型付きで呼ぶための補助メソッド。

  focusChat(): void {
    this.send({ type: 'FOCUS_CHAT' });
  }

  pushFullscreen(): void {
    this.send({ type: 'PUSH_OVERLAY', overlay: 'Fullscreen' });
  }

  popFullscreen(): void {
    this.send({ type: 'POP_OVERLAY', overlay: 'Fullscreen' });
  }

  pushDialog(): void {
    this.send({ type: 'PUSH_OVERLAY', overlay: 'Dialog' });
  }

  popDialog(): void {
    this.send({ type: 'POP_OVERLAY', overlay: 'Dialog' });
  }

  // ── Subscription ──────────────────────────────────────────────────
  // 状態変化の購読。

  // 【補足】リスナーを登録し、登録解除用の関数を返す（React の useEffect のクリーンアップでそのまま使える形）。
  subscribe(listener: FocusChangeListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  private _notify(
    snapshot: AppFocusSnapshot,
    prevSnapshot: AppFocusSnapshot,
  ): void {
    for (const listener of this._listeners) {
      listener(snapshot, prevSnapshot);
    }
  }
}

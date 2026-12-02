// 【補足】このファイルの役割: タッチ端末でサイドバーの行を「長押し」したときにアクションシート
// （セッション操作メニュー）を開くためのカスタムフック。WebShellSidebar.tsx の行コンポーネントから呼ばれ、
// 戻り値の handlers を行要素の onPointerDown 等にそのまま渡す。
// 主な考慮点:
// - マウス操作では発火しない（マウスは右クリックメニュー/ホバーで操作するため）
// - 指が一定距離以上動いたり、スクロールやウィンドウのフォーカス喪失が起きたら長押しを取り消す
// - 長押し成立後、指を離したときに発生する合成クリックが、直後に開いたアクションシートのボタンを
//   誤って押さないよう「リリースガード」で抑止する
// `type MouseEvent as ReactMouseEvent` は型だけを別名で import する書き方（DOM の MouseEvent と名前が衝突するため）。
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

// 【補足】長押しと判定するまでの時間、取り消しとみなす移動距離、指を離した後に合成クリックを抑止する時間。
export const LONG_PRESS_DELAY_MS = 450;
export const LONG_PRESS_MOVE_THRESHOLD_PX = 10;
const RELEASE_CLICK_SUPPRESS_MS = 400;

// 【補足】これらの要素（ボタン・リンク・入力欄、または data-no-long-press 指定）の上で押し始めた場合は長押しを開始しない。
const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, textarea, select, [data-no-long-press]';

// 【補足】enabled: 長押しを有効にするか（タッチ端末判定などで切り替え）、onLongPress: 成立時に押された要素を渡して呼ぶ。
export interface UseLongPressOptions {
  enabled: boolean;
  onLongPress: (target: HTMLElement) => void;
  delayMs?: number;
  moveThresholdPx?: number;
}

export interface LongPressHandlers {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}

// 【補足】pressing: 押下中（長押し成立前）かどうか。行の見た目を押下状態にするのに使う。
export interface UseLongPressResult {
  pressing: boolean;
  handlers: LongPressHandlers;
}

export function useLongPress({
  enabled,
  onLongPress,
  delayMs = LONG_PRESS_DELAY_MS,
  moveThresholdPx = LONG_PRESS_MOVE_THRESHOLD_PX,
}: UseLongPressOptions): UseLongPressResult {
  // 【補足】状態の多くを useRef で持つのは、イベントハンドラ間で値を共有しつつ再描画を起こさないため。
  // 再描画が必要なのは pressing だけなので、それだけ useState にしている。
  // onLongPressRef は最新のコールバックを保持し、ハンドラを作り直さずに最新の onLongPress を呼べるようにする。
  const [pressing, setPressing] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);
  const suppressResetTimerRef = useRef<number | undefined>(undefined);
  const activePointerIdRef = useRef<number | null>(null);
  const pressedElementRef = useRef<HTMLElement | null>(null);
  const startPointRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const detachInterruptListenersRef = useRef<(() => void) | null>(null);
  const detachReleaseGuardRef = useRef<(() => void) | null>(null);
  const onLongPressRef = useRef(onLongPress);
  onLongPressRef.current = onLongPress;

  const clearSuppressTimer = useCallback(() => {
    window.clearTimeout(suppressResetTimerRef.current);
    suppressResetTimerRef.current = undefined;
  }, []);

  const detachInterruptListeners = useCallback(() => {
    detachInterruptListenersRef.current?.();
    detachInterruptListenersRef.current = null;
  }, []);

  // 【補足】リリースガードを解除する（抑止フラグを下ろし、タイマーと window のリスナーを外す）。
  const disarmReleaseGuard = useCallback(() => {
    suppressNextClickRef.current = false;
    clearSuppressTimer();
    detachReleaseGuardRef.current?.();
    detachReleaseGuardRef.current = null;
  }, [clearSuppressTimer]);

  const armReleaseGuard = useCallback(
    (pointerId: number) => {
      disarmReleaseGuard();
      suppressNextClickRef.current = true;

      // Keep the guard armed until the triggering finger releases (no matter
      // how long it stays held) and intercept the trailing synthetic click at
      // window capture so it cannot activate buttons inside a newly portaled
      // Action Sheet underneath the finger.
      // トリガーとなった指が離れるまで（どれだけ長く押し続けても）ガードを維持し、その後に続く
      // 合成クリックを window のキャプチャフェーズで横取りする。これにより、指の下に新しくポータル表示された
      // アクションシート内のボタンが誤って押されるのを防ぐ。
      // 【補足】指が離れた後 RELEASE_CLICK_SUPPRESS_MS だけ待ってガードを解除する。その間に別の pointerdown や
      // キー入力があれば、ユーザーの新しい操作とみなしてすぐ解除する。第 3 引数 true はキャプチャフェーズでの登録。
      const onWindowPointerRelease = (event: PointerEvent) => {
        if (event.pointerId !== pointerId) return;
        clearSuppressTimer();
        suppressResetTimerRef.current = window.setTimeout(() => {
          disarmReleaseGuard();
        }, RELEASE_CLICK_SUPPRESS_MS);
      };
      const onWindowPointerDown = () => {
        disarmReleaseGuard();
      };
      const onWindowKeyDown = () => {
        disarmReleaseGuard();
      };
      const onWindowClickCapture = (event: MouseEvent) => {
        if (!suppressNextClickRef.current) return;
        disarmReleaseGuard();
        event.preventDefault();
        event.stopPropagation();
      };
      const onWindowContextMenuCapture = (event: MouseEvent) => {
        if (!suppressNextClickRef.current) return;
        event.preventDefault();
      };

      window.addEventListener('pointerup', onWindowPointerRelease, true);
      window.addEventListener('pointercancel', onWindowPointerRelease, true);
      window.addEventListener('pointerdown', onWindowPointerDown, true);
      window.addEventListener('keydown', onWindowKeyDown, true);
      window.addEventListener('click', onWindowClickCapture, true);
      window.addEventListener('contextmenu', onWindowContextMenuCapture, true);
      detachReleaseGuardRef.current = () => {
        window.removeEventListener('pointerup', onWindowPointerRelease, true);
        window.removeEventListener(
          'pointercancel',
          onWindowPointerRelease,
          true,
        );
        window.removeEventListener('pointerdown', onWindowPointerDown, true);
        window.removeEventListener('keydown', onWindowKeyDown, true);
        window.removeEventListener('click', onWindowClickCapture, true);
        window.removeEventListener(
          'contextmenu',
          onWindowContextMenuCapture,
          true,
        );
      };
    },
    [clearSuppressTimer, disarmReleaseGuard],
  );

  // 【補足】進行中の長押しを取り消し、すべての一時状態をリセットする。
  const cancel = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    detachInterruptListeners();
    activePointerIdRef.current = null;
    pressedElementRef.current = null;
    startPointRef.current = null;
    setPressing(false);
  }, [detachInterruptListeners]);

  // 【補足】無効化されたら進行中の長押しとガードを破棄する。次のエフェクトはアンマウント時の後片付け専用。
  useEffect(() => {
    if (!enabled) {
      cancel();
      disarmReleaseGuard();
    }
  }, [cancel, disarmReleaseGuard, enabled]);

  useEffect(
    () => () => {
      window.clearTimeout(timerRef.current);
      detachInterruptListeners();
      disarmReleaseGuard();
    },
    [detachInterruptListeners, disarmReleaseGuard],
  );

  // 【補足】押し始め: 主ポインターかつマウス以外で、操作可能な子要素の上でなければ長押しを開始する。
  // 1. 開始位置と押下要素を記録し、pressing を true にする。
  // 2. ウィンドウの blur / scroll を監視して取り消せるようにする。
  // 3. delayMs 後に長押し成立: 状態をリセットし、リリースガードを張り、振動フィードバックを出して onLongPress を呼ぶ。
  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (!event.isPrimary) return;
      if (event.pointerType === 'mouse') return;
      if (
        event.target instanceof Element &&
        event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR) !== null
      ) {
        return;
      }
      disarmReleaseGuard();
      cancel();
      const pointerId = event.pointerId;
      const pressedEl = event.currentTarget;
      activePointerIdRef.current = pointerId;
      pressedElementRef.current = pressedEl;
      startPointRef.current = { x: event.clientX, y: event.clientY };
      setPressing(true);
      const handleBlur = () => cancel();
      // Cancel only when the window, document, or an ancestor of the pressed
      // row scrolls; sibling scrollers (e.g. a streaming transcript) must not
      // break a sidebar long press.
      // ウィンドウ・document・押された行の祖先がスクロールしたときだけ取り消す。兄弟のスクロール要素
      // （例: ストリーミング中のトランスクリプト）のスクロールでサイドバーの長押しが途切れてはならない。
      // 【補足】composedPath()[0] は Shadow DOM 内でも本当のイベント発生元を取得するため。
      const handleScroll = (scrollEvent: Event) => {
        const scrollTarget =
          (typeof scrollEvent.composedPath === 'function'
            ? scrollEvent.composedPath()[0]
            : undefined) ?? scrollEvent.target;
        const currentPressed = pressedElementRef.current;
        if (
          currentPressed &&
          scrollTarget instanceof Node &&
          scrollTarget !== document &&
          !scrollTarget.contains(currentPressed)
        ) {
          return;
        }
        cancel();
      };
      window.addEventListener('blur', handleBlur);
      window.addEventListener('scroll', handleScroll, true);
      detachInterruptListenersRef.current = () => {
        window.removeEventListener('blur', handleBlur);
        window.removeEventListener('scroll', handleScroll, true);
      };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        detachInterruptListeners();
        activePointerIdRef.current = null;
        pressedElementRef.current = null;
        startPointRef.current = null;
        setPressing(false);
        armReleaseGuard(pointerId);
        if (
          typeof navigator !== 'undefined' &&
          typeof navigator.vibrate === 'function'
        ) {
          try {
            navigator.vibrate(10);
          } catch {
            // Ignore blocked vibration attempts on browsers that restrict it.
            // 振動を制限しているブラウザでブロックされた場合は無視する。
          }
        }
        onLongPressRef.current(pressedEl);
      }, delayMs);
    },
    [
      armReleaseGuard,
      cancel,
      delayMs,
      detachInterruptListeners,
      disarmReleaseGuard,
      enabled,
    ],
  );

  // 【補足】同じ指が開始位置から moveThresholdPx を超えて動いたら（スクロールやドラッグの意図とみなし）取り消す。
  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        activePointerIdRef.current === null ||
        event.pointerId !== activePointerIdRef.current ||
        !startPointRef.current
      ) {
        return;
      }
      const dx = event.clientX - startPointRef.current.x;
      const dy = event.clientY - startPointRef.current.y;
      if (Math.hypot(dx, dy) > moveThresholdPx) {
        cancel();
      }
    },
    [cancel, moveThresholdPx],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        activePointerIdRef.current !== null &&
        event.pointerId === activePointerIdRef.current
      ) {
        cancel();
      }
    },
    [cancel],
  );

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        activePointerIdRef.current !== null &&
        event.pointerId === activePointerIdRef.current
      ) {
        cancel();
      }
    },
    [cancel],
  );

  // 【補足】行要素自身のクリック（キャプチャ）でも、ガード中なら長押し後の合成クリックとして打ち消す。
  const onClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!suppressNextClickRef.current) return;
      disarmReleaseGuard();
      event.preventDefault();
      event.stopPropagation();
    },
    [disarmReleaseGuard],
  );

  // 【補足】タッチ端末の長押しでブラウザ標準のコンテキストメニューが出ないよう、押下中/ガード中は抑止する。
  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!enabled) return;
      if (activePointerIdRef.current !== null || suppressNextClickRef.current) {
        event.preventDefault();
      }
    },
    [enabled],
  );

  return {
    pressing,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onClickCapture,
      onContextMenu,
    },
  };
}

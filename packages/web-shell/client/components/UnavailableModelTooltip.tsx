/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentRef,
  type ReactElement,
} from 'react';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipHandle,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
} from './ui/popover';
import styles from './UnavailableModelTooltip.module.css';

// 【補足】このファイルの役割: モデル選択メニューで「利用できないモデル」の行にホバー/フォーカスしたとき、
// 理由などを説明するポップオーバー（ツールチップ風カード）を表示する。
// - 表示内容は 2 通り: (a) ホストアプリが渡す mount 関数で任意の DOM を描画（埋め込み側のカスタム UI）、
//   (b) mount が無い/失敗した場合は model.tooltip の平文をフォールバック表示。
// - 型と mount の契約は client/unavailableModels.ts。呼び出し元は client/components/ChatEditor.tsx。
// - Radix UI の Popover（./ui/popover）を利用し、ホバー開閉の遅延・フォーカス管理を自前で制御する。

// 【補足】ホバーしてから開くまで/離れてから閉じるまでの遅延（ミリ秒）。カーソルが一瞬横切っただけで
// ちらつかないように、またカードへ移動する間に閉じないようにするため。
const OPEN_DELAY_MS = 300;
const CLOSE_DELAY_MS = 150;

// 【補足】引数: model=対象の利用不可モデル、mount=カスタム描画関数（任意）、enabled=表示の可否、
// side=ポップオーバーを出す方向、children=アンカーとなる要素（メニュー行）。
export function UnavailableModelTooltip({
  model,
  mount,
  enabled = true,
  side = 'right',
  children,
}: {
  model: WebShellUnavailableModel;
  mount?: WebShellUnavailableModelTooltipMount;
  enabled?: boolean;
  side?: ComponentProps<typeof PopoverContent>['side'];
  children: ReactElement;
}) {
  // 【補足】表示できる内容（mount か tooltip 文字列）が無ければ開かない。
  const canOpen = enabled && Boolean(mount || model.tooltip);
  const [open, setOpen] = useState(false);
  const isOpen = open && canOpen;
  const id = useId();
  const anchorRef = useRef<ComponentRef<typeof PopoverAnchor>>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  // 【補足】現在マウント中のカスタム描画（どの mount 関数で作ったか＋その handle）を保持する。
  // 同じ mount なら handle.update() で更新し、違えば dispose() して作り直すための判定に使う。
  const active = useRef<
    | {
        mount: WebShellUnavailableModelTooltipMount;
        handle: WebShellUnavailableModelTooltipHandle;
      }
    | undefined
  >(undefined);
  const [fallbackText, setFallbackText] = useState<string | null>(
    model.tooltip ?? null,
  );

  // 【補足】依存配列が空の effect が「関数を返す関数」を返しているので、アンマウント時にだけ
  // 開閉タイマーを解除する。
  useEffect(
    () => () => {
      clearTimeout(openTimer.current);
      clearTimeout(closeTimer.current);
    },
    [],
  );

  const cancelClose = () => clearTimeout(closeTimer.current);
  const cancelOpen = () => {
    clearTimeout(openTimer.current);
    openTimer.current = undefined;
  };
  const close = useCallback(() => {
    cancelOpen();
    cancelClose();
    setOpen(false);
  }, []);
  // 【補足】フォーカス先がアンカーかカード内にあるかを判定する。フォーカスがどちらかに残っている間は閉じない。
  // getActiveElement() は shadow DOM 内のフォーカスまで降りて実際のフォーカス要素を返す。
  const containsFocus = (target: EventTarget | null) =>
    target instanceof Node &&
    (anchorRef.current?.contains(target) ||
      contentRef.current?.contains(target));
  const getActiveElement = () => {
    let activeElement = anchorRef.current?.ownerDocument.activeElement ?? null;
    while (activeElement?.shadowRoot?.activeElement) {
      activeElement = activeElement.shadowRoot.activeElement;
    }
    return activeElement;
  };
  const closeAfterDelay = () => {
    cancelOpen();
    cancelClose();
    closeTimer.current = setTimeout(() => {
      if (!containsFocus(getActiveElement())) close();
    }, CLOSE_DELAY_MS);
  };

  // 【補足】カスタム描画の後始末。handle.dispose() が例外を投げても finally でホスト要素の
  // 子ノードを必ず空にし、古い DOM が残らないようにする。
  const disposeHost = useCallback(() => {
    const previous = active.current;
    active.current = undefined;
    if (!previous) return;
    try {
      previous.handle.dispose();
    } finally {
      hostRef.current?.replaceChildren();
    }
  }, []);

  // 【補足】カスタム描画のライフサイクル管理（描画前に同期実行される useLayoutEffect で、ちらつきを防ぐ）:
  // 1. 閉じている → 破棄。 2. ホスト要素がまだ無い → 何もしない。
  // 3. mount 無し → 破棄して tooltip 文字列を表示。
  // 4. 同じ mount で既に描画済み → handle.update() で内容だけ更新。
  // 5. それ以外 → 破棄してから mount() を呼び、null/undefined ならフォールバック、
  //    update/dispose を持たない不正な handle なら例外にしてフォールバック。
  // mount が例外を投げた場合も catch で平文フォールバックに戻す（ホスト側の不具合で UI を壊さない）。
  useLayoutEffect(() => {
    if (!isOpen) {
      disposeHost();
      return;
    }
    const container = hostEl;
    if (!container) return;
    if (!mount) {
      disposeHost();
      setFallbackText(model.tooltip ?? null);
      return;
    }
    try {
      const existing = active.current;
      if (existing && existing.mount === mount) {
        existing.handle.update({ model });
        setFallbackText(null);
        return;
      }
      disposeHost();
      const handle = mount(container, { model });
      if (handle == null) {
        setFallbackText(model.tooltip ?? null);
        return;
      }
      if (
        typeof handle.update !== 'function' ||
        typeof handle.dispose !== 'function'
      ) {
        if (typeof handle.dispose === 'function') handle.dispose();
        throw new Error(
          'Unavailable model tooltip mount must return update and dispose methods',
        );
      }
      active.current = { mount, handle };
      setFallbackText(null);
    } catch {
      disposeHost();
      setFallbackText(model.tooltip ?? null);
    }
  }, [disposeHost, hostEl, mount, model, isOpen]);

  // 【補足】アンマウント時にカスタム描画を破棄する（disposeHost をクリーンアップ関数として返す）。
  useLayoutEffect(() => disposeHost, [disposeHost]);

  const showFallback = fallbackText != null && fallbackText !== '';

  // 【補足】開閉の操作:
  // - マウスのホバー（pointermove）: OPEN_DELAY_MS 後に開く。タッチ操作やボタン押下中は無視。
  // - クリック/フォーカス: 即座に開く（キーボード操作・タッチ端末向け）。
  // - ポインタ離脱/ブラー: CLOSE_DELAY_MS 後、フォーカスがアンカー/カード内に無ければ閉じる。
  // カード側は自動フォーカスを抑止し、click/pointerdown の伝播を止めて、背後のメニュー行の
  // 選択処理が誤って走らないようにしている。
  return (
    <Popover
      open={isOpen}
      onOpenChange={(next) => (next && canOpen ? setOpen(true) : close())}
    >
      <PopoverAnchor
        asChild
        ref={anchorRef}
        aria-haspopup={canOpen ? 'dialog' : undefined}
        aria-expanded={canOpen ? isOpen : undefined}
        aria-controls={isOpen ? id : undefined}
        onPointerMove={(event) => {
          if (!canOpen) return;
          if (event.pointerType === 'touch') return;
          cancelClose();
          if (event.buttons !== 0 || open || openTimer.current !== undefined)
            return;
          openTimer.current = setTimeout(() => {
            openTimer.current = undefined;
            setOpen(true);
          }, OPEN_DELAY_MS);
        }}
        onPointerLeave={closeAfterDelay}
        onClickCapture={() => {
          if (!canOpen) return;
          cancelOpen();
          cancelClose();
          setOpen(true);
        }}
        onFocus={() => {
          if (!canOpen) return;
          cancelOpen();
          cancelClose();
          setOpen(true);
        }}
        onBlur={(event) => {
          if (!containsFocus(event.relatedTarget)) closeAfterDelay();
        }}
      >
        {children}
      </PopoverAnchor>
      <PopoverContent
        id={id}
        ref={contentRef}
        side={side}
        align="start"
        sideOffset={10}
        collisionPadding={8}
        className={styles.card}
        data-web-shell-unavailable-model-tooltip=""
        data-web-shell-toolbar-popover=""
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onFocusOutside={(event) => {
          // A PopoverAnchor has no trigger for Radix to exempt, so WebKit
          // re-focusing the tapped row would dismiss the hint as focus-outside.
          // （PopoverAnchor には Radix が除外対象とするトリガーが無いため、WebKit がタップされた行に
          // フォーカスを戻すと、それが「外側へのフォーカス」と判定されてヒントが閉じてしまう。）
          if (containsFocus(event.target)) event.preventDefault();
        }}
        onPointerEnter={cancelClose}
        onPointerLeave={closeAfterDelay}
        onFocus={cancelClose}
        onBlur={(event) => {
          if (!containsFocus(event.relatedTarget)) closeAfterDelay();
        }}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <PopoverHeader className={styles.header}>
          <PopoverTitle data-web-shell-unavailable-model-title="">
            {model.label ?? model.id}
          </PopoverTitle>
          {showFallback ? (
            <PopoverDescription>{fallbackText}</PopoverDescription>
          ) : null}
        </PopoverHeader>
        <div
          ref={(node) => {
            hostRef.current = node;
            setHostEl(node);
          }}
          className={styles.host}
          hidden={showFallback}
          data-web-shell-unavailable-model-host=""
        />
      </PopoverContent>
    </Popover>
  );
}

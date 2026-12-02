// 【補足】このファイルの役割: 入力欄のコンテキスト使用量インジケーター（children として渡される要素）を
// アンカーにして、ホバー/フォーカス/クリックで開くポップオーバーを表示するコンポーネント。
// 中身は「使用率 %、メーター、使用済み/コンテキストウィンドウ/残りトークン数」と、
// 「圧縮（compress）」「詳細を見る」ボタン、圧縮結果メッセージ（ContextCompressionFeedback）。
// Radix UI の Popover（ui/popover）を使い、ホバー時の開閉遅延・キーボード操作・Shadow DOM 内での
// フォーカス管理を細かく制御している。
// 呼び出し元: packages/web-shell/client/components/ChatEditor.tsx。
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentRef,
  type ReactElement,
} from 'react';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';
import { getContextUsageLevel } from '../utils/contextUsage';
import { ContextCompressionFeedback } from './ContextCompressionFeedback';
import { Button } from './ui/button';
import { Popover, PopoverAnchor, PopoverContent } from './ui/popover';
import styles from './ChatEditor.module.css';

export function ContextUsagePopover({
  tokenCount,
  contextWindow,
  known: observedKnown,
  controls,
  onOpenDetails,
  showSnapshotHint,
  children,
}: {
  tokenCount: number;
  contextWindow: number;
  known?: boolean;
  controls?: ContextCompressionControls;
  onOpenDetails?: () => void;
  showSnapshotHint: boolean;
  children: ReactElement;
}) {
  // 【補足】主な状態と ref:
  // - open: ポップオーバーの開閉。
  // - dismissedResult: 閉じた時点の圧縮結果。同じ結果を開き直すたびに再表示しないために覚えておく。
  // - id: useId() で生成した一意 ID。aria-controls / aria-describedby の紐付けに使う。
  // - openTimer / closeTimer: ホバーで開く（300ms）・離れて閉じる（150ms）ための遅延タイマー。
  // - focusOnOpen: 開いた時に中のボタンへフォーカスを移すか（キーボードで入った場合のみ）。
  // - restoreFocus: 閉じた時にアンカーへフォーカスを戻すか。
  // - suppressFocusOpen: フォーカスを戻す際に onFocus で再度開いてしまうのを抑止するフラグ。
  // - pointerDown: ポインター押下中か（クリック由来のフォーカスでは自動で開かない）。
  // known: 使用量が判明しているか。明示指定（observedKnown）が無ければトークン数と窓サイズが正かで判断。
  // ?? は null/undefined の時だけ右辺を使う演算子（false は左辺のまま採用される点が || と異なる）。
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [dismissedResult, setDismissedResult] = useState(controls?.result);
  const id = useId();
  const anchorRef = useRef<ComponentRef<typeof PopoverAnchor>>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const focusOnOpen = useRef(false);
  const restoreFocus = useRef(false);
  const suppressFocusOpen = useRef(false);
  const pointerDown = useRef(false);
  const known = observedKnown ?? (tokenCount > 0 && contextWindow > 0);
  const percentage = known ? (tokenCount / contextWindow) * 100 : 0;

  // 【補足】アンマウント時に遅延タイマーを必ず解除する（() => () => ... はクリーンアップだけを返すエフェクト）。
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
  // 【補足】閉じる時は、現在の圧縮結果を「確認済み」として記録し、次回開いた時に古い結果を出さない。
  const close = () => {
    cancelOpen();
    cancelClose();
    if (open) setDismissedResult(controls?.result);
    setOpen(false);
  };
  const containsFocus = (target: EventTarget | null) =>
    target instanceof Node &&
    (anchorRef.current?.contains(target) ||
      contentRef.current?.contains(target));
  // 【補足】Shadow DOM 内では document.activeElement がシャドウホストを指すため、
  // shadowRoot.activeElement を辿って本当にフォーカスされている要素を求める。
  const getActiveElement = () => {
    let active = anchorRef.current?.ownerDocument.activeElement ?? null;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  };
  // 【補足】少し待ってから、フォーカスがアンカーにもポップオーバーにも無ければ閉じる。
  // アンカーからポップオーバーへポインターを移動する間に閉じてしまわないための猶予。
  const closeAfterDelay = () => {
    cancelOpen();
    cancelClose();
    closeTimer.current = setTimeout(() => {
      if (!containsFocus(getActiveElement())) close();
    }, 150);
  };
  // 【補足】キーボードでポップオーバー内のボタン群へ入る。操作可能なボタンが無ければ false を返し、
  // 呼び出し側は既定のキー動作を止めない。まだ描画されていない場合は開いた後にフォーカスさせる。
  const enterActions = () => {
    if (!controls?.canCompress && !onOpenDetails) return false;
    cancelOpen();
    cancelClose();
    if (contentRef.current) {
      const first = contentRef.current.querySelector<HTMLButtonElement>(
        'button:not(:disabled)',
      );
      if (!first) return false;
      first.focus();
    } else {
      focusOnOpen.current = true;
    }
    setOpen(true);
    return true;
  };

  // 【補足】アンカー側のイベント:
  // - onPointerMove: マウス（タッチ以外）でホバーし続けたら 300ms 後に開く。ボタン押下中は開かない。
  // - onPointerLeave / onBlur: 遅延付きで閉じる。
  // - onFocus: キーボードでフォーカスされたら即座に開く（ポインター押下由来なら開かない）。
  // - onClick: 圧縮操作も詳細もヒントも無い「表示だけ」のモードではクリックで開き、それ以外は閉じる。
  // - onKeyDown: 下キー（または開いている時の Tab）でボタン群へ入る、Esc で閉じる。
  // コンテンツ側のイベント:
  // - onOpenAutoFocus: キーボードで入った時以外は自動フォーカスを止める（ホバーで開いて入力を奪わない）。
  // - onCloseAutoFocus: Radix の既定の復帰を止め、必要時（restoreFocus）だけアンカーへ戻す。
  // - onKeyDown: Tab / Enter / 矢印キーを入力欄へ伝播させず、Tab はボタン群内で循環（フォーカストラップ）させる。
  return (
    <Popover
      open={open}
      onOpenChange={(next) => (next ? setOpen(true) : close())}
    >
      <PopoverAnchor
        asChild
        ref={anchorRef}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-describedby={known ? `${id}-description` : undefined}
        onPointerMove={(event) => {
          if (event.pointerType === 'touch') return;
          cancelClose();
          if (event.buttons !== 0 || open || openTimer.current !== undefined)
            return;
          openTimer.current = setTimeout(() => {
            openTimer.current = undefined;
            setOpen(true);
          }, 300);
        }}
        onPointerLeave={closeAfterDelay}
        onPointerDown={() => {
          pointerDown.current = true;
          cancelOpen();
        }}
        onPointerCancel={() => {
          pointerDown.current = false;
        }}
        onFocus={() => {
          if (suppressFocusOpen.current) return;
          cancelOpen();
          cancelClose();
          if (!pointerDown.current) setOpen(true);
        }}
        onBlur={(event) => {
          pointerDown.current = false;
          if (!containsFocus(event.relatedTarget)) closeAfterDelay();
        }}
        onClick={() => {
          pointerDown.current = false;
          if (
            observedKnown !== undefined &&
            !controls &&
            !onOpenDetails &&
            !showSnapshotHint &&
            !open
          ) {
            cancelOpen();
            cancelClose();
            setOpen(true);
          } else close();
        }}
        onKeyDown={(event) => {
          if (
            event.key === 'ArrowDown' ||
            (open && event.key === 'Tab' && !event.shiftKey)
          ) {
            if (enterActions()) event.preventDefault();
          } else if (event.key === 'Escape') close();
        }}
      >
        {children}
      </PopoverAnchor>
      {known && (
        <span id={`${id}-description`} className="sr-only">
          {t('contextUsage.accessibleUsage', {
            used: tokenCount.toLocaleString(),
            total: contextWindow.toLocaleString(),
          })}
        </span>
      )}
      <PopoverContent
        id={id}
        ref={contentRef}
        side="top"
        sideOffset={4}
        collisionPadding={12}
        showArrow
        className={`${styles.contextTooltip} text-xs`}
        data-web-shell-context-popover
        aria-label={t('contextUsage.title')}
        onOpenAutoFocus={(event) => {
          if (!focusOnOpen.current) event.preventDefault();
          focusOnOpen.current = false;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (restoreFocus.current) {
            restoreFocus.current = false;
            const activeElement = getActiveElement();
            if (
              activeElement &&
              activeElement !== anchorRef.current?.ownerDocument.body
            )
              return;
            suppressFocusOpen.current = true;
            anchorRef.current?.focus({ preventScroll: true });
            suppressFocusOpen.current = false;
          }
        }}
        onEscapeKeyDown={() => {
          restoreFocus.current = Boolean(
            contentRef.current?.contains(getActiveElement()),
          );
        }}
        onFocusOutside={(event) => {
          if (containsFocus(event.target)) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (['Tab', 'Enter', ' ', 'ArrowUp', 'ArrowDown'].includes(event.key))
            event.stopPropagation();
          if (event.key === 'Tab') {
            const actions =
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                'button:not(:disabled)',
              );
            if (actions.length === 0) {
              event.preventDefault();
              restoreFocus.current = true;
              close();
              return;
            }
            const first = actions[0];
            const last = actions[actions.length - 1];
            // Radix sees the portal host as activeElement in a shadow root.
            // Shadow root 内では Radix はポータルのホスト要素を activeElement とみなしてしまう
            // （そのため getActiveElement() で実際のフォーカス要素を求める）。
            const active = getActiveElement();
            if (
              active === (event.shiftKey ? first : last) ||
              active === event.currentTarget
            ) {
              event.preventDefault();
              (event.shiftKey ? last : first).focus();
            }
          }
        }}
        onPointerEnter={cancelClose}
        onPointerLeave={closeAfterDelay}
        onFocus={cancelClose}
        onBlur={(event) => {
          if (!containsFocus(event.relatedTarget)) closeAfterDelay();
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className={styles.contextTooltipHeader}>
          <span>{t('contextUsage.title')}</span>
          {known && <strong>{percentage.toFixed(1)}%</strong>}
        </div>
        {known && (
          <>
            <div className={styles.contextTooltipMeter} aria-hidden="true">
              <span
                data-level={getContextUsageLevel(percentage)}
                style={{ width: `${Math.min(percentage, 100)}%` }}
              />
            </div>
            <dl className={styles.contextTooltipStats}>
              <dt>{t('contextUsage.used')}</dt>
              <dd>
                {tokenCount.toLocaleString()} {t('contextUsage.tokens')}
              </dd>
              <dt>{t('contextUsage.contextWindow')}</dt>
              <dd>
                {contextWindow.toLocaleString()} {t('contextUsage.tokens')}
              </dd>
              <dt>{t('contextUsage.remaining')}</dt>
              <dd>
                {Math.max(0, contextWindow - tokenCount).toLocaleString()}{' '}
                {t('contextUsage.tokens')}
              </dd>
            </dl>
          </>
        )}
        {observedKnown === false && (
          <p className="text-muted-foreground">{t('contextUsage.unknown')}</p>
        )}
        {(controls?.compressing || controls?.result !== dismissedResult) && (
          <ContextCompressionFeedback
            controls={controls}
            className="text-muted-foreground [&[role=alert]]:text-destructive"
          />
        )}
        {(controls || onOpenDetails) && (
          <div className="flex items-center gap-2 border-t pt-2">
            {controls && (
              <span
                title={
                  !controls.canCompress && !controls.compressing
                    ? t('contextUsage.compressUnavailable')
                    : undefined
                }
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!controls.canCompress}
                  onClick={() => {
                    if (contentRef.current?.contains(getActiveElement()))
                      contentRef.current.focus();
                    void controls.compress();
                  }}
                >
                  {t(
                    controls.compressing
                      ? 'contextUsage.compressing'
                      : 'contextUsage.compress',
                  )}
                </Button>
              </span>
            )}
            {onOpenDetails && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  restoreFocus.current = Boolean(
                    contentRef.current?.contains(getActiveElement()),
                  );
                  close();
                  onOpenDetails();
                }}
              >
                {t('contextUsage.viewDetails')}
              </Button>
            )}
          </div>
        )}
        {showSnapshotHint && (
          <div className={styles.contextTooltipHint}>
            {t('contextUsage.viewInConversation')}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

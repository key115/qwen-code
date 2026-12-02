import {
  createContext,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { ExpandIcon, ShrinkIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useTheme, WebShellThemeId } from '../../themeContext';
import { Button } from '../ui/button';
import { isFocusUnclaimed } from '../../utils/dom';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import styles from './DialogShell.module.css';

// 【補足】このファイルの役割: Web Shell のすべてのダイアログが共通で使う外枠（シェル）コンポーネント。
// shadcn/Radix の Dialog をラップし、タイトル・サブタイトル・全画面切替・閉じるボタン・サイズ指定、
// 背景クリックで閉じる判定、Escape キー処理（IME 変換中の Escape を保護）、フォーカス移動と復元を担う。
// GitDialog.tsx / GitLogDialog.tsx などが直接使うほか、App.tsx が DeleteSessionDialog.tsx などの中身を
// DialogShell で包んで表示する。hooks/useListboxKeyboard.ts は isTopDialogShellId() で「最前面のダイアログか」を判定する。
// 【補足】ダイアログが入れ子で開く場合に備え、モジュール内の shellStack で開いている順序を管理している。

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実行時は単なる文字列として扱われる。
type DialogSize = 'sm' | 'md' | 'lg' | 'xl' | 'auto';

// 【補足】DialogShell の props。dismissible=false だと Escape・背景クリック・閉じるボタンで閉じられない。
// modal=false は非モーダル表示（背後の画面も操作可能）で、modalRestoreFocusRef は
// 非モーダル→モーダルに戻ったときにフォーカスを戻す先の要素を指す。
interface DialogShellProps {
  title: string;
  subtitle?: string;
  size?: DialogSize;
  allowFullscreen?: boolean;
  dismissible?: boolean;
  modal?: boolean;
  modalRestoreFocusRef?: RefObject<HTMLElement | null>;
  'aria-busy'?: boolean;
  onClose: () => void;
  children: ReactNode;
}

const sizeClass: Record<DialogSize, string> = {
  sm: 'sm:max-w-[420px]',
  md: 'sm:max-w-[560px]',
  lg: 'sm:max-w-[720px]',
  xl: 'sm:max-w-[900px]',
  // Width follows the content instead of a fixed step, for bodies holding
  // something with a real intrinsic width — the plan DAG lays out fixed 240px
  // lanes, so a fixed panel scrolls it sideways while the screen still has
  // room. `w-max` wins over DialogContent's base `w-full` through
  // tailwind-merge. The floor keeps small graphs from collapsing to a narrow
  // panel; the ceiling keeps large ones from spanning a wide monitor.
  // The floor uses the same 2rem gutter the base ceiling
  // (`max-w-[calc(100%-2rem)]`) reserves: twMerge keeps both classes, and
  // below `sm:` a bare `min(100%,560px)` floor outranks that ceiling, so the
  // panel rendered flush to both screen edges on a phone while every fixed
  // size kept its gutter.
  //
  // 日本語
  // 固定段階の幅ではなく内容に合わせて幅を決める。実際の固有幅を持つ中身向け
  // — たとえばプラン DAG は 240px 固定のレーンを並べるため、固定幅パネルだと画面に余裕があっても
  // 横スクロールになってしまう。`w-max` は tailwind-merge により DialogContent の基本クラス `w-full` に勝つ。
  // 下限は小さなグラフで狭いパネルに潰れるのを防ぎ、上限は大きなグラフがワイドモニター全幅に広がるのを防ぐ。
  // 下限には基本の上限（`max-w-[calc(100%-2rem)]`）が確保するのと同じ 2rem の余白を使う。twMerge は
  // 両方のクラスを残すため、`sm:` 未満では素の `min(100%,560px)` 下限がその上限より優先され、
  // スマートフォンではパネルが画面の左右端にぴったり付いてしまっていた（固定サイズは余白を保っていたのに）。
  auto: 'w-max min-w-[min(calc(100%-2rem),560px)] sm:max-w-[min(calc(100vw-2rem),1120px)]',
};

// 【補足】フォーカス可能な要素を拾う CSS セレクター。ダイアログを開いたときの初期フォーカス先や、
// 閉じたあとに残ったダイアログへフォーカスを戻す先を探すのに使う。
const FOCUSABLE_SELECTOR = [
  'a[href]:not([hidden])',
  'button:not([disabled]):not([hidden])',
  'input:not([disabled]):not([hidden])',
  'select:not([disabled]):not([hidden])',
  'textarea:not([disabled]):not([hidden])',
  '[tabindex]:not([tabindex="-1"]):not([hidden])',
].join(',');

function getFocusable(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
}

// 【補足】開いている DialogShell の識別子を開いた順に積むスタック（モジュールスコープの共有状態）。
// 末尾が最前面のダイアログ。識別子は中身のない {} オブジェクトで、参照の同一性だけで比較する。
const shellStack: object[] = [];

export const DialogShellIdContext = createContext<object | null>(null);

// 【補足】渡された識別子が最前面のダイアログか判定する。null（DialogShell の外）は常に true 扱い。
// hooks/useListboxKeyboard.ts から呼ばれ、背後のダイアログがキー操作に反応しないようにする。
export function isTopDialogShellId(shellId: object | null): boolean {
  if (shellId === null) return true;
  return shellStack[shellStack.length - 1] === shellId;
}

export function DialogShell({
  title,
  subtitle,
  size = 'md',
  allowFullscreen = false,
  dismissible = true,
  modal = true,
  modalRestoreFocusRef,
  'aria-busy': ariaBusy,
  onClose,
  children,
}: DialogShellProps) {
  const { t } = useI18n();
  const theme = useTheme();
  const [fullscreen, setFullscreen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const scrollPositionRef = useRef({ top: 0, left: 0 });
  const restoreModalFocusRef = useRef(false);
  // 【補足】コールバック ref。本文の DOM 要素が差し替わる（全画面切替などで再マウントされる）際に、
  // 旧要素のスクロール位置を保存して新要素へ復元する。
  const setBodyRef = useCallback((node: HTMLDivElement | null) => {
    if (bodyRef.current) {
      scrollPositionRef.current = {
        top: bodyRef.current.scrollTop,
        left: bodyRef.current.scrollLeft,
      };
    }
    bodyRef.current = node;
    if (node) {
      node.scrollTop = scrollPositionRef.current.top;
      node.scrollLeft = scrollPositionRef.current.left;
    }
  }, []);
  // 【補足】最新の onClose を ref に保持し、古いクロージャーを呼んでしまうのを防ぐ。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // 【補足】開く直前にフォーカスしていた要素を初回レンダー時に一度だけ記録する（useState の遅延初期化）。
  // 全ダイアログが閉じたときにここへフォーカスを戻す。
  const [previouslyFocused] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined'
      ? (document.activeElement as HTMLElement | null)
      : null,
  );
  // 【補足】背景（オーバーレイ）上で押下と解放の両方が起きたときだけ閉じるためのフラグ。
  // ダイアログ内でドラッグ選択を始めて背景で離した場合に誤って閉じないようにする。
  const backdropPressStartedRef = useRef(false);
  const backdropPressEndedRef = useRef(false);
  const shellIdRef = useRef<object | null>(null);
  if (shellIdRef.current === null) shellIdRef.current = {};

  // 【補足】マウント時に shellStack へ登録し、IME 用の Escape 保護リスナーを付ける。
  // アンマウント時（クリーンアップ）にスタックから外し、最後のダイアログなら元の要素へ、
  // まだ他のダイアログが残っていれば最前面パネル内の要素へフォーカスを戻す。
  useEffect(() => {
    const shellId = shellIdRef.current!;
    shellStack.push(shellId);
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229) ||
        !isTopDialogShellId(shellId)
      ) {
        return;
      }
      // Radix handles Escape on document capture and otherwise prevents the
      // native IME cancellation. Mask it only for Radix, then restore it before
      // the event continues to the focused input.
      //
      // 日本語
      // Radix は document のキャプチャフェーズで Escape を処理し、そのままだとネイティブの IME 変換取り消しを
      // 妨げてしまう。Radix に対してだけ key を偽装し、イベントがフォーカス中の入力欄へ届く前に元に戻す。
      // 【補足】keyCode 229 は IME 変換中のキー入力を表す。window のキャプチャ → document のキャプチャの順に
      // 伝播するため、window で key を 'Process' に上書きし、document の once リスナーで上書きを削除する。
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });

    return () => {
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
      const index = shellStack.indexOf(shellId);
      if (index >= 0) shellStack.splice(index, 1);
      if (shellStack.length === 0) {
        previouslyFocused?.focus?.();
        return;
      }
      const scopes = Array.from(
        document.querySelectorAll<HTMLElement>('[data-keyboard-scope]'),
      );
      const topPanel = scopes[scopes.length - 1];
      const preferred = getFocusable(topPanel).find(
        (element) => !element.hasAttribute('data-dialog-close'),
      );
      (preferred ?? topPanel)?.focus();
    };
  }, [previouslyFocused]);

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    backdropPressStartedRef.current = event.target === event.currentTarget;
    backdropPressEndedRef.current = false;
  };

  const handleBackdropMouseUp = (event: ReactMouseEvent<HTMLDivElement>) => {
    backdropPressEndedRef.current = event.target === event.currentTarget;
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const shouldClose =
      backdropPressStartedRef.current &&
      backdropPressEndedRef.current &&
      event.target === event.currentTarget;
    backdropPressStartedRef.current = false;
    backdropPressEndedRef.current = false;
    if (shouldClose && dismissible) onClose();
  };

  // 【補足】ライト/ダークテーマに応じた CSS Modules のクラスを選ぶ。
  // 以下の JSX では onEscapeKeyDown で IME 変換中や最前面でない場合は閉じず、
  // onOpenAutoFocus で初期フォーカス先（非モーダル時はパネル自身、モーダル復帰時は modalRestoreFocusRef、
  // 通常は閉じるボタン以外の最初のフォーカス可能要素）を決めている。
  const themeClass =
    theme === WebShellThemeId.Light ? styles.themeLight : styles.themeDark;

  return (
    <Dialog
      open
      modal={modal}
      onOpenChange={(open) => {
        if (!open && dismissible) onClose();
      }}
    >
      <DialogShellIdContext.Provider value={shellIdRef.current}>
        <DialogContent
          ref={panelRef}
          showCloseButton={false}
          overlayProps={{
            onMouseDown: handleBackdropMouseDown,
            onMouseUp: handleBackdropMouseUp,
            onClick: handleBackdropClick,
          }}
          className={`${styles.viewportPanel} ${themeClass} ${
            theme === WebShellThemeId.Dark ? 'dark' : ''
          } flex flex-col gap-0 overflow-hidden p-0 font-mono text-sm ${
            fullscreen
              ? 'max-w-[calc(100vw-32px)] sm:max-w-[calc(100vw-32px)]'
              : sizeClass[size]
          }`}
          aria-label={title}
          aria-busy={ariaBusy}
          data-keyboard-scope
          data-web-shell-dialog
          data-fullscreen={fullscreen ? 'true' : undefined}
          data-web-shell-dialog-title={title}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.defaultPrevented) return;
            if (event.isComposing || event.keyCode === 229) {
              return;
            }
            if (!isTopDialogShellId(shellIdRef.current)) {
              return;
            }
            event.preventDefault();
            if (dismissible) onCloseRef.current();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (!modal) {
              restoreModalFocusRef.current = true;
              const panel = panelRef.current;
              if (panel && isFocusUnclaimed(panel.getRootNode())) {
                panel.focus({ preventScroll: true });
              }
              return;
            }
            if (restoreModalFocusRef.current) {
              restoreModalFocusRef.current = false;
              const target = modalRestoreFocusRef?.current;
              const focusTarget =
                target?.isConnected && !target.hasAttribute('disabled')
                  ? target
                  : panelRef.current;
              focusTarget?.focus({ preventScroll: true });
              return;
            }
            const preferred = getFocusable(panelRef.current).find(
              (element) => !element.hasAttribute('data-dialog-close'),
            );
            (preferred ?? panelRef.current)?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <DialogHeader className="flex-row items-center gap-2 border-b px-4 py-2.5 text-left">
            <div className="min-w-0 flex-1">
              <DialogTitle>{title}</DialogTitle>
              {subtitle && (
                <DialogDescription className="mt-0.5 text-xs">
                  {subtitle}
                </DialogDescription>
              )}
            </div>
            {allowFullscreen && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => setFullscreen((value) => !value)}
                aria-label={t(
                  fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
                )}
                aria-pressed={fullscreen}
                title={t(
                  fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
                )}
              >
                {fullscreen ? <ShrinkIcon /> : <ExpandIcon />}
              </Button>
            )}
            {dismissible && (
              <DialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  data-dialog-close
                >
                  <XIcon />
                </Button>
              </DialogClose>
            )}
          </DialogHeader>
          <div
            ref={setBodyRef}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
            data-dialog-fullscreen={fullscreen ? '' : undefined}
          >
            {children}
          </div>
        </DialogContent>
      </DialogShellIdContext.Provider>
    </Dialog>
  );
}

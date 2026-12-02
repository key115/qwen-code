import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { CopyIcon, FileCodeIcon } from 'lucide-react';
import { Button } from '../ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover';
import { useI18n } from '../../i18n';
import {
  writeClipboardText,
  warnClipboardWriteFailure,
} from '../../utils/clipboard';
import {
  getReplySelectionRange,
  getSelectedReplyContent,
} from '../../utils/selectionClipboard';

// 【補足】このファイルの役割: アシスタントの回答本文の一部をマウスで選択したとき、選択範囲の上に
// 「プレーンテキストでコピー」「Markdown でコピー」の小さなメニュー（Popover）を表示するコンポーネント。
// - 呼び出し元: packages/web-shell/client/components/messages/AssistantMessage.tsx が回答本文（Markdown）を
//   これで包む。enabled は「対話モードかつストリーミング完了後」のときだけ true。
// - 選択範囲の取得と Markdown 変換は ../../utils/selectionClipboard.ts（getReplySelectionRange /
//   getSelectedReplyContent。内部で turndown による HTML→Markdown 変換を行う）。
// - トランスクリプト用ビルドでは SelectionCopyMenu.transcript-stub.tsx に差し替えられる（vite.lib.config.ts）。
// - Shadow DOM 内に埋め込まれる場合も考慮し、getRootNode() / composedPath() を使って要素や選択範囲を扱う。

// 【補足】content は本文の文字列。変わったら（再生成・ストリーミング更新）表示中のメニューを閉じるために使う。
export interface SelectionCopyMenuProps {
  children: ReactNode;
  className: string;
  content: string;
  enabled: boolean;
}

export function SelectionCopyMenu({
  children,
  className,
  content,
  enabled,
}: SelectionCopyMenuProps) {
  const { t } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);
  // 【補足】メニュー表示中の選択内容。null ならメニューは閉じている。
  // text はプレーンテキスト、markdown は Markdown 変換結果、range は選択時点の Range の複製。
  const [selected, setSelected] = useState<{
    text: string;
    markdown: string;
    range: Range;
  } | null>(null);
  // 【補足】Popover の位置決めに使う「仮想アンカー」。DOM 要素の代わりに getBoundingClientRect だけを持つ
  // オブジェクトを渡し、選択範囲の矩形の位置にメニューを出す。
  const anchor = useRef({ getBoundingClientRect: () => new DOMRect() });
  const menuRef = useRef<HTMLDivElement>(null);

  // 【補足】本文が変わる・機能が無効になったらメニューを閉じる。
  useEffect(() => setSelected(null), [content, enabled]);
  // 【補足】メニュー表示中だけ「閉じる条件」を監視する:
  // - 選択範囲が変わった（開始・終了位置のどちらかが表示時と異なる、または選択が消えた）。
  //   ただしフォーカスがメニュー内にある間（ボタン操作中）は判定しない。
  // - 本文の大きさが変わった（ResizeObserver。レイアウトが変わるとメニュー位置がずれるため）。
  // - どこかがスクロールされた（第 3 引数 true = キャプチャフェーズで登録し、内側の要素のスクロールも拾う）。
  // - ウィンドウがリサイズされた。
  // クリーンアップで全リスナーと監視を解除する。
  useEffect(() => {
    if (!selected) return;
    const body = bodyRef.current!;
    const document = body.ownerDocument;
    const close = () => setSelected(null);
    const onSelectionChange = () => {
      const menu = menuRef.current;
      const root = menu?.getRootNode() as Document | ShadowRoot | undefined;
      if (menu?.contains(root?.activeElement ?? null)) return;
      const range = getReplySelectionRange(body);
      if (
        !range ||
        range.compareBoundaryPoints(Range.START_TO_START, selected.range) !==
          0 ||
        range.compareBoundaryPoints(Range.END_TO_END, selected.range) !== 0
      )
        close();
    };
    const rect = body.getBoundingClientRect();
    const observer = new ResizeObserver(() => {
      const next = body.getBoundingClientRect();
      if (next.width !== rect.width || next.height !== rect.height) close();
    });
    observer.observe(body);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('scroll', close, true);
    document.defaultView?.addEventListener('resize', close);
    return () => {
      observer.disconnect();
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', close, true);
      document.defaultView?.removeEventListener('resize', close);
    };
  }, [selected]);

  // 【補足】現在の選択範囲を読み取り、本文内の有効な選択ならメニューを表示する。
  // 選択範囲の矩形はこの時点で固定してアンカーに設定し、Range は後の比較用に cloneRange() で複製して保存する
  // （元の Range はブラウザ側で変化し得るため）。
  const showSelection = useCallback(() => {
    const body = bodyRef.current;
    const range = enabled && body ? getReplySelectionRange(body) : null;
    const value = range && body ? getSelectedReplyContent(body, range) : null;
    if (!range || !value) {
      setSelected(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    anchor.current = { getBoundingClientRect: () => rect };
    setSelected({ ...value, range: range.cloneRange() });
  }, [enabled]);
  // 【補足】マウスによる選択操作の検出（マウスの左ボタンのみ。タッチやペンは対象外）:
  // 1. pointerdown: 押下位置が本文内なら selecting=true。ただし表（data-selection-copy-table）や
  //    独自のドラッグ操作（data-selection-copy-gesture）の中なら selectingControl=true として除外する。
  //    composedPath() はイベントの伝播経路で、Shadow DOM の境界を越えた要素も含めて判定できる。
  // 2. pointerup: 除外対象の操作ならメニューを閉じる。本文内で始まった、または本文内で離した選択なら
  //    showSelection() でメニューを表示する（本文外から本文内へドラッグした選択も拾う）。
  // 3. pointercancel: 状態をリセットする。
  // document にキャプチャフェーズ（第 3 引数 true）で登録し、子要素が伝播を止めても確実に受け取る。
  useEffect(() => {
    if (!enabled) return;
    const body = bodyRef.current!;
    const document = body.ownerDocument;
    let selecting = false;
    let selectingControl = false;
    const onPointerDown = (event: PointerEvent) => {
      selecting = false;
      selectingControl = false;
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      const path = event.composedPath();
      selectingControl = path.some(
        (node) =>
          node instanceof Element &&
          (node.hasAttribute('data-selection-copy-table') ||
            node.hasAttribute('data-selection-copy-gesture')),
      );
      selecting = path.includes(body) && !selectingControl;
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      if (selectingControl) {
        selectingControl = false;
        setSelected(null);
        return;
      }
      const belongsToReply = selecting || event.composedPath().includes(body);
      selecting = false;
      if (belongsToReply) showSelection();
    };
    const cancel = () => {
      selecting = false;
      selectingControl = false;
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', cancel, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', cancel, true);
    };
  }, [enabled, showSelection]);
  // 【補足】クリップボードへのコピー処理:
  // 1. 押下前にフォーカスしていた要素を記録する（Shadow DOM の内側までたどって実際の要素を求める）。
  // 2. ボタンにフォーカスを移してから writeClipboardText（非同期）を呼ぶ。
  // 3. 成功: メニューを閉じ、元の要素がメニュー外ならフォーカスを戻す。
  // 4. 失敗: フォーカス移動で消えた選択範囲を、保存しておいた Range で復元し（ユーザーが手動でコピーし直せるように）、
  //    warnClipboardWriteFailure で警告する。
  // `void` は Promise の完了を待たないことを明示する書き方。
  const copy = (value: string, button: HTMLButtonElement) => {
    let previousFocus = button.ownerDocument.activeElement;
    while (previousFocus?.shadowRoot?.activeElement)
      previousFocus = previousFocus.shadowRoot.activeElement;
    button.focus({ preventScroll: true });
    void writeClipboardText(value)
      .then(() => {
        setSelected(null);
        if (
          previousFocus instanceof HTMLElement &&
          !menuRef.current?.contains(previousFocus)
        )
          previousFocus.focus({ preventScroll: true });
      })
      .catch((error: unknown) => {
        const body = bodyRef.current;
        if (body && menuRef.current && selected) {
          const root = body.getRootNode() as Document | ShadowRoot;
          const selection =
            (root as Document).getSelection?.() ??
            body.ownerDocument.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(selected.range);
        }
        warnClipboardWriteFailure(error);
      });
  };

  // 【補足】メニュー（Popover）の挙動:
  // - 開閉時の自動フォーカス（onOpenAutoFocus / onCloseAutoFocus）を止め、選択範囲がフォーカス移動で消えないようにする。
  // - メニュー上でのマウス押下は preventDefault し、クリックで本文の選択が解除されないようにする。
  // - プレーンテキストが空白だけの場合は「プレーンテキストでコピー」を無効化する。
  return (
    <div ref={bodyRef} className={className}>
      {children}
      <Popover
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <PopoverAnchor virtualRef={anchor} />
        {selected && (
          <PopoverContent
            ref={menuRef}
            className="w-auto gap-0.5 p-1"
            side="top"
            aria-label={t('assistant.selectionCopy')}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onPointerDown={(event) => {
              if (event.pointerType === 'mouse') event.preventDefault();
            }}
          >
            <Button
              variant="ghost"
              className="justify-start font-normal"
              disabled={!selected.text.trim()}
              onClick={(event) => copy(selected.text, event.currentTarget)}
            >
              <CopyIcon strokeWidth={1.5} />
              {t('assistant.copyPlainText')}
            </Button>
            <Button
              variant="ghost"
              className="justify-start font-normal"
              onClick={(event) => copy(selected.markdown, event.currentTarget)}
            >
              <FileCodeIcon strokeWidth={1.5} />
              {t('assistant.copyMarkdown')}
            </Button>
          </PopoverContent>
        )}
      </Popover>
    </div>
  );
}
